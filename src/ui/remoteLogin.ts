import path from 'node:path';
import fs from 'node:fs';
import type { Page } from 'playwright';
import type { ResolvedConfig } from '../config';
import { openSession, newPage, type BrowserSession } from '../browser/session';
import { restrictFile } from '../utils/fsutil';

/**
 * "Remote login": the dashboard shows the SERVER's own headless browser as a live image and relays clicks / keys to it.
 * This lets you log in from any device and any browser (Firefox, Safari, Edge, phone) even when the server has no display
 * (e.g. Plesk hosting). The session is created from the server itself, so IP / user-agent bound sessions stay valid.
 */
interface Remote { session: BrowserSession; page: Page; cfg: ResolvedConfig; timer: NodeJS.Timeout }
const IDLE_MS = 15 * 60_000;

export class RemoteLoginManager {
  private active = new Map<string, Remote>();

  has(key: string): boolean { return this.active.has(key); }

  async start(key: string, cfg: ResolvedConfig): Promise<{ width: number; height: number; url: string }> {
    await this.stop(key);
    // headless + stored state ignored: we want a clean login, rendered remotely
    const session = await openSession({ ...cfg, auth: { ...cfg.auth, mode: 'persistent' } } as ResolvedConfig, { headless: true, useStoredState: false });
    const page = await newPage(session, cfg);
    await page.setViewportSize({ width: 1366, height: 800 });
    const start = new URL(cfg.startPaths[0] ?? '/', cfg.baseUrl).toString();
    await page.goto(start, { waitUntil: 'domcontentloaded' }).catch(() => undefined);
    const r: Remote = { session, page, cfg, timer: setTimeout(() => void this.stop(key), IDLE_MS) };
    this.active.set(key, r);
    const vp = page.viewportSize() ?? cfg.viewports.desktop;
    return { width: vp.width, height: vp.height, url: page.url() };
  }

  private get(key: string): Remote {
    const r = this.active.get(key);
    if (!r) throw new Error('No remote login is open – click "Remote login" first');
    r.timer.refresh();
    return r;
  }

  async frame(key: string): Promise<{ jpeg: Buffer; url: string }> {
    const { page } = this.get(key);
    const jpeg = await page.screenshot({ type: 'jpeg', quality: 60, animations: 'disabled', timeout: 8000 });
    return { jpeg, url: page.url() };
  }

  async event(key: string, e: any): Promise<void> {
    const { page } = this.get(key);
    const num = (v: unknown) => Math.max(0, Math.min(5000, Number(v) || 0));
    switch (e?.type) {
      case 'click': await page.mouse.click(num(e.x), num(e.y), { clickCount: e.dbl ? 2 : 1 }); break;
      case 'move': await page.mouse.move(num(e.x), num(e.y)); break;
      case 'wheel': await page.mouse.move(num(e.x), num(e.y)); await page.mouse.wheel(0, Math.max(-3000, Math.min(3000, Number(e.dy) || 0))); break;
      case 'text': if (typeof e.text === 'string') await page.keyboard.insertText(e.text.slice(0, 2000)); break;
      case 'key': if (typeof e.key === 'string' && /^[A-Za-z0-9+_]{1,30}$/.test(e.key)) await page.keyboard.press(e.key); break;
      case 'goto': {
        const u = new URL(String(e.url), page.url());
        if (!/^https?:$/.test(u.protocol)) throw new Error('Only http(s) URLs');
        await page.goto(u.toString(), { waitUntil: 'domcontentloaded' }).catch(() => undefined);
        break;
      }
      case 'back': await page.goBack().catch(() => undefined); break;
      case 'reload': await page.reload().catch(() => undefined); break;
      default: throw new Error('unknown event');
    }
  }

  /** Persist the logged-in session for the crawler and close the remote browser. */
  async save(key: string, storagePath: string): Promise<{ cookies: number }> {
    const r = this.get(key);
    fs.mkdirSync(path.dirname(storagePath), { recursive: true });
    const st = await r.session.context.storageState({ path: storagePath });
    restrictFile(storagePath);
    await this.stop(key);
    return { cookies: st.cookies.length };
  }

  async stop(key: string): Promise<void> {
    const r = this.active.get(key);
    if (!r) return;
    this.active.delete(key);
    clearTimeout(r.timer);
    await r.session.close().catch(() => undefined);
  }

  async stopAll(): Promise<void> { await Promise.all([...this.active.keys()].map((k) => this.stop(k))); }
}
