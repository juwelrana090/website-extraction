import type { Page } from 'playwright';
import type { ResolvedConfig } from '../config';
import type { SafetyPolicy } from '../security/safety';
import type { NetworkRecorder } from '../network/recorder';
import { LINKS_SCRIPT, PROBE_CANDIDATES_SCRIPT, runScript } from '../browser/scripts';
import { settle } from '../extraction/settle';
import { normalizeUrl } from '../utils/url';
import { getLogger } from '../utils/logger';

export interface DiscoveredLink { url: string; label: string; source: string; }

interface ProbeCandidate { idx: number; name: string; tag: string; role: string; inNav: boolean; expanded: string | null; hasChevron: boolean; key: string }

export interface RawLink { href: string; text: string; source: string; download: boolean; target: string; visible: boolean }

export async function collectLinks(page: Page): Promise<RawLink[]> {
  return runScript<RawLink[]>(page, LINKS_SCRIPT);
}

/**
 * Click-based discovery for SPA navigation that has no <a href> (e.g. MUI list buttons, collapsible sidebar groups,
 * clickable tiles). Safe by construction: deny-listed labels are never clicked and mutating requests are blocked
 * (recorder interactionPhase) while probing.
 */
export class NavigationProber {
  /** keys of nav items already probed (nav is shared across routes → probe once). */
  private probedNav = new Set<string>();
  private expandPath: string[] = [];

  constructor(private cfg: ResolvedConfig, private safety: SafetyPolicy) {}

  async probe(page: Page, route: { id: string; url: string }, recorder: NetworkRecorder, mode: 'nav' | 'content', budget: number): Promise<DiscoveredLink[]> {
    const log = getLogger();
    const found: DiscoveredLink[] = [];
    const norm = (u: string) => normalizeUrl(u, undefined, { ignoreQueryParams: this.cfg.crawl.ignoreQueryParams }) ?? u;
    const contentProbed = new Set<string>();
    let used = 0;
    recorder.ctx = { routeId: route.id, state: `probe:${mode}`, interactionPhase: true };
    try {
      this.expandPath = [];
      for (let round = 0; round < budget * 2 && used < budget; round++) {
        const cands = await runScript<ProbeCandidate[]>(page, PROBE_CANDIDATES_SCRIPT, { mode });
        const next = cands.find((c) => {
          if (this.safety.deniedBy(c.name)) return false;
          if (mode === 'nav' && this.probedNav.has(c.key)) return false;
          if (mode === 'content' && contentProbed.has(c.key)) return false;
          return true;
        });
        if (!next) break;
        used++;
        if (mode === 'nav') this.probedNav.add(next.key); else contentProbed.add(next.key);
        const beforeUrl = norm(page.url());
        const beforeLinks = new Set((await collectLinks(page)).map((l) => l.href));
        try {
          await page.locator(`[data-wx-probe="${next.idx}"]`).first().click({ timeout: 2500 });
        } catch (e) {
          log.debug({ item: next.name, err: String(e).slice(0, 120) }, 'probe click failed');
          continue;
        }
        await settle(page, 350, 4000);
        await recorder.drain();
        const afterUrl = norm(page.url());
        if (afterUrl !== beforeUrl) {
          found.push({ url: page.url(), label: next.name, source: mode === 'nav' ? 'click-probe:navigation' : 'click-probe:content' });
          // return to the route and re-open any menus we had expanded
          await page.goto(route.url, { waitUntil: 'domcontentloaded' }).catch(() => undefined);
          await settle(page, this.cfg.crawl.settleMs);
          if (mode === 'nav') await this.reexpand(page);
        } else {
          // no URL change: probably expanded a menu group → harvest new links
          if (mode === 'nav') this.expandPath.push(next.name);
          for (const l of await collectLinks(page)) if (!beforeLinks.has(l.href)) found.push({ url: l.href, label: l.text, source: 'expanded-menu' });
        }
      }
    } finally {
      recorder.ctx = { routeId: route.id, state: null, interactionPhase: false };
      await page.evaluate(`document.querySelectorAll('[data-wx-probe]').forEach(e => e.removeAttribute('data-wx-probe'))`).catch(() => undefined);
    }
    return found;
  }

  private async reexpand(page: Page): Promise<void> {
    for (const name of this.expandPath) {
      const loc = page.locator('nav, aside, [role="navigation"], [class*="sidebar" i], [class*="drawer" i]').getByText(name, { exact: true }).first();
      await loc.click({ timeout: 1500 }).catch(() => undefined);
      await page.waitForTimeout(250).catch(() => undefined);
    }
  }
}
