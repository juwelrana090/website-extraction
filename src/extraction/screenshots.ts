import fs from 'node:fs';
import path from 'node:path';
import type { Page } from 'playwright';
import type { ResolvedConfig } from '../config';
import type { Store } from '../storage/db';
import { EXPAND_SCROLL_SCRIPT, RESTORE_SCROLL_SCRIPT, runScript } from '../browser/scripts';
import { ensureDir, sha256 } from '../utils/fsutil';
import { settle } from './settle';
import { getLogger } from '../utils/logger';

type VpName = 'desktop' | 'tablet' | 'mobile';

export interface ShotRef { file: string; viewport: string; width: number; height: number; state: string; kind: string; sha256: string; duplicateOf?: string }

export class ScreenshotService {
  constructor(private cfg: ResolvedConfig, private store: Store) {}

  private async shot(page: Page, file: string, fullPage: boolean): Promise<Buffer> {
    const masks = this.cfg.screenshots.maskSelectors.map((s) => page.locator(s));
    let expanded = false;
    if (fullPage && this.cfg.screenshots.expandScrollContainers) {
      try { expanded = (await runScript<{ expanded: boolean }>(page, EXPAND_SCROLL_SCRIPT)).expanded; } catch { /* best effort */ }
    }
    try {
      return await page.screenshot({ fullPage, mask: masks, animations: 'disabled', caret: 'hide', type: 'png', timeout: 30000 });
    } finally {
      if (expanded) await runScript(page, RESTORE_SCROLL_SCRIPT).catch(() => undefined);
    }
  }

  /** Writes desktop/tablet/mobile screenshots for the route; duplicates (same pixels) are referenced, not stored twice. */
  async captureRoute(page: Page, routeId: string, routeDir: string): Promise<ShotRef[]> {
    const refs: ShotRef[] = [];
    const seen = new Map<string, string>();
    this.store.clearRouteScreenshots(routeId);
    for (const name of this.cfg.screenshots.viewports as VpName[]) {
      const vp = this.cfg.viewports[name];
      await page.setViewportSize(vp);
      await settle(page, 400);
      const variants: Array<{ file: string; full: boolean; kind: string }> = [
        { file: `screenshot-${name}.png`, full: this.cfg.screenshots.fullPage, kind: this.cfg.screenshots.fullPage ? 'full-page' : 'viewport' },
      ];
      if (this.cfg.screenshots.fullPage) variants.push({ file: `screenshot-${name}-viewport.png`, full: false, kind: 'viewport' });
      for (const v of variants) {
        try {
          const buf = await this.shot(page, v.file, v.full);
          const hash = sha256(buf);
          const dup = seen.get(hash);
          if (dup) { refs.push({ file: dup, viewport: name, width: vp.width, height: vp.height, state: 'initial', kind: v.kind, sha256: hash, duplicateOf: dup }); continue; }
          seen.set(hash, v.file);
          fs.writeFileSync(path.join(routeDir, v.file), buf);
          const ref: ShotRef = { file: v.file, viewport: name, width: vp.width, height: vp.height, state: 'initial', kind: v.kind, sha256: hash };
          refs.push(ref);
          this.store.addScreenshot({ routeId, viewport: name, width: vp.width, height: vp.height, state: 'initial', kind: v.kind, filename: v.file, sha256: hash });
        } catch (e) {
          getLogger().warn({ routeId, viewport: name, err: String(e) }, 'screenshot failed');
        }
      }
    }
    await page.setViewportSize(this.cfg.viewports.desktop);
    await settle(page, 200);
    return refs;
  }

  /** Viewport-only screenshot of an interaction state (desktop). */
  async captureState(page: Page, routeId: string, routeDir: string, stateId: string, kind: 'before' | 'after'): Promise<string | null> {
    try {
      const rel = path.join('states', `${stateId}-${kind}.png`);
      ensureDir(path.join(routeDir, 'states'));
      const buf = await page.screenshot({ type: 'png', animations: 'disabled', caret: 'hide', mask: this.cfg.screenshots.maskSelectors.map((s) => page.locator(s)), timeout: 15000 });
      fs.writeFileSync(path.join(routeDir, rel), buf);
      const vp = this.cfg.viewports.desktop;
      this.store.addScreenshot({ routeId, viewport: 'desktop', width: vp.width, height: vp.height, state: stateId, kind, filename: rel.replace(/\\/g, '/'), sha256: sha256(buf) });
      return rel.replace(/\\/g, '/');
    } catch (e) {
      getLogger().warn({ routeId, stateId, err: String(e) }, 'state screenshot failed');
      return null;
    }
  }
}
