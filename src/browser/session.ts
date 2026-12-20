import fs from 'node:fs';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import type { ResolvedConfig } from '../config';
import { NAV_HOOK_INIT } from './scripts';
import { getLogger } from '../utils/logger';

export interface BrowserSession {
  browser: Browser;
  context: BrowserContext;
  mode: 'persistent' | 'cdp';
  headless: boolean;
  close(): Promise<void>;
}

export interface LaunchOptions {
  headless?: boolean;
  useStoredState?: boolean;
}

function launchChannel(cfg: ResolvedConfig): { channel?: string } {
  return cfg.browser.channel === 'chromium' ? {} : { channel: cfg.browser.channel };
}

/**
 * Mode A (persistent): dedicated Playwright Chromium, authenticated state restored from auth/storage-state.json.
 * Mode B (cdp): attach to an explicitly started Chrome (--remote-debugging-port). We never close that browser.
 */
export async function openSession(cfg: ResolvedConfig, opts: LaunchOptions = {}): Promise<BrowserSession> {
  const log = getLogger();
  if (cfg.auth.mode === 'cdp') {
    log.info({ cdp: cfg.auth.cdpUrl }, 'connecting to Chrome over CDP');
    const browser = await chromium.connectOverCDP(cfg.auth.cdpUrl);
    const context = browser.contexts()[0] ?? (await browser.newContext());
    await context.addInitScript(NAV_HOOK_INIT);
    return { browser, context, mode: 'cdp', headless: false, close: async () => { await browser.close().catch(() => undefined); } };
  }
  const headless = opts.headless ?? cfg.browser.headless;
  const browser = await chromium.launch({ headless, slowMo: cfg.browser.slowMo, ...launchChannel(cfg) });
  const useState = cfg.siteType === 'authenticated' && (opts.useStoredState ?? true) && fs.existsSync(cfg.abs.storageState);
  const context = await browser.newContext({
    storageState: useState ? cfg.abs.storageState : undefined,
    viewport: cfg.viewports.desktop,
    ignoreHTTPSErrors: false,
    acceptDownloads: false,
  });
  context.setDefaultTimeout(cfg.crawl.requestTimeoutMs);
  context.setDefaultNavigationTimeout(cfg.crawl.navigationTimeoutMs);
  await context.addInitScript(NAV_HOOK_INIT);
  return {
    browser, context, mode: 'persistent', headless,
    close: async () => { await context.close().catch(() => undefined); await browser.close().catch(() => undefined); },
  };
}

export async function newPage(session: BrowserSession, cfg: ResolvedConfig): Promise<Page> {
  const page = await session.context.newPage();
  page.setDefaultTimeout(cfg.crawl.requestTimeoutMs);
  page.setDefaultNavigationTimeout(cfg.crawl.navigationTimeoutMs);
  await page.setViewportSize(cfg.viewports.desktop);
  return page;
}
