import fs from 'node:fs';
import readline from 'node:readline';
import type { Page } from 'playwright';
import type { ResolvedConfig } from '../config';
import { openSession, newPage } from '../browser/session';
import { ensureDir, restrictFile } from '../utils/fsutil';
import { compilePatterns } from '../utils/url';
import { getLogger } from '../utils/logger';
import path from 'node:path';

export class AuthRequiredError extends Error {
  constructor(public readonly url: string, public readonly reason: string) {
    super(`Authentication required at ${url} (${reason})`);
    this.name = 'AuthRequiredError';
  }
}

/** Heuristics for "this page is a login screen / session expired". */
export async function detectAuthRequired(page: Page, cfg: ResolvedConfig, mainStatus?: number | null): Promise<string | null> {
  const url = page.url();
  if (mainStatus === 401) return 'http-401';
  const patterns = compilePatterns(cfg.auth.loginUrlPatterns.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  let u: URL | null = null;
  try { u = new URL(url); } catch { /* ignore */ }
  const target = u ? u.host + u.pathname : url;
  if (patterns.some((re) => re.test(target))) return 'login-url';
  if (cfg.auth.loggedInSelector) {
    const ok = await page.locator(cfg.auth.loggedInSelector).first().isVisible().catch(() => false);
    return ok ? null : 'logged-in-selector-missing';
  }
  const pw = await page.locator(cfg.auth.loginFormSelector).first().isVisible().catch(() => false);
  if (pw) {
    // A password field alone is also present on e.g. "change password" dialogs inside an app; require no navigation landmarks.
    const hasNav = await page.locator('nav, aside, [role="navigation"]').first().isVisible().catch(() => false);
    if (!hasNav) return 'password-form';
  }
  return null;
}

export function waitForEnter(message: string): Promise<void> {
  if (!process.stdin.isTTY && process.env.WX_UI !== '1') return Promise.reject(new Error('Interactive terminal required for this step.'));
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(message, () => { rl.close(); resolve(); }));
}

/** Mode A: headed browser, operator logs in manually (MFA included), state saved afterwards. */
export async function interactiveLogin(cfg: ResolvedConfig, say: (s: string) => void): Promise<string> {
  const log = getLogger();
  if (cfg.siteType === 'public') {
    say('siteType is "public": no login is needed (anonymous crawl). Skipping login.');
    return '';
  }
  if (cfg.auth.mode === 'cdp') {
    say('auth.mode is "cdp": log in inside your own Chrome (started with --remote-debugging-port); nothing to save.');
    return cfg.auth.cdpUrl;
  }
  const session = await openSession(cfg, { headless: false, useStoredState: false });
  try {
    const page = await newPage(session, cfg);
    const start = new URL(cfg.startPaths[0] ?? '/', cfg.baseUrl).toString();
    await page.goto(start, { waitUntil: 'domcontentloaded' }).catch((e) => log.warn({ err: String(e) }, 'initial navigation warning'));
    say(`A browser window is open at ${start}.`);
    say('Log in manually (admin account, MFA/SSO are fine). Do NOT close the window.');
    await waitForEnter('When the application is fully loaded and you are logged in, press ENTER here to save the session… ');
    ensureDir(path.dirname(cfg.abs.storageState));
    await session.context.storageState({ path: cfg.abs.storageState });
    restrictFile(cfg.abs.storageState);
    say(`Session saved to ${cfg.abs.storageState} (user-only permissions where supported).`);
    return cfg.abs.storageState;
  } finally {
    await session.close();
  }
}

export function hasStoredState(cfg: ResolvedConfig): boolean {
  return fs.existsSync(cfg.abs.storageState);
}

/** Delete local authentication data (storage state). */
export function clearAuth(cfg: ResolvedConfig): string[] {
  const removed: string[] = [];
  if (fs.existsSync(cfg.abs.storageState)) {
    // best-effort overwrite before unlink
    try { fs.writeFileSync(cfg.abs.storageState, '{}'); } catch { /* ignore */ }
    fs.unlinkSync(cfg.abs.storageState);
    removed.push(cfg.abs.storageState);
  }
  return removed;
}

/** Collect every secret value (cookie values, localStorage values, tokens) so exports can be scanned for leaks. */
export function loadSecretValues(cfg: ResolvedConfig): string[] {
  if (!fs.existsSync(cfg.abs.storageState)) return [];
  try {
    const st = JSON.parse(fs.readFileSync(cfg.abs.storageState, 'utf8')) as {
      cookies?: Array<{ value: string }>; origins?: Array<{ localStorage?: Array<{ value: string }> }>;
    };
    const vals = new Set<string>();
    for (const c of st.cookies ?? []) if (c.value && c.value.length >= 12) vals.add(c.value);
    for (const o of st.origins ?? []) for (const l of o.localStorage ?? []) if (l.value && l.value.length >= 16 && l.value.length < 4096) vals.add(l.value);
    return [...vals];
  } catch {
    return [];
  }
}
