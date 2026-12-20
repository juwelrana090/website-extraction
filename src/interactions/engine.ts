import path from 'node:path';
import type { Page } from 'playwright';
import type { ResolvedConfig } from '../config';
import type { Redactor } from '../security/redact';
import type { SafetyPolicy } from '../security/safety';
import type { NetworkRecorder } from '../network/recorder';
import type { Store } from '../storage/db';
import type { ScreenshotService } from '../extraction/screenshots';
import { extractDom } from '../extraction/dom';
import { extractForms, type FormInfo } from '../extraction/forms';
import { settle } from '../extraction/settle';
import { FIND_DIALOG_SCRIPT, FINGERPRINT_SCRIPT, INTERACTION_CANDIDATES_SCRIPT, TAG_BUTTON_SCRIPT, runScript } from '../browser/scripts';
import { writeJson } from '../utils/fsutil';
import { normalizeUrl } from '../utils/url';
import { getLogger } from '../utils/logger';

type Kind = 'tab' | 'accordion' | 'dropdown' | 'modal-opener' | 'pagination' | 'sort' | 'panel-toggle';

interface Candidate {
  kind: string; name: string; label: string; tag: string; role: string; selectorHint: string;
  expanded: string | null; selected: string | null; disabled: boolean; idx?: number;
}

interface Fingerprint { len: number; nodes: number; hash: number; dialogs: number; url: string }

export interface InteractionRecord {
  id: string;
  kind: string;
  element: { selectorHint: string; name: string; role: string; type: string };
  interactionType: 'click';
  initialState: { url: string; nodeCount: number; textLength: number; dialogsOpen: number };
  resultingState: { url: string; urlChanged: boolean; uiChanged: boolean; dialog?: { role: string; title: string; buttons: string[] } | null; nodeCount: number; textLength: number; dialogsOpen: number };
  screenshotBefore: string | null;
  screenshotAfter: string | null;
  domSnapshot: string | null;
  relatedRequests: number;
  blockedRequests: number;
  status: 'executed' | 'skipped' | 'failed';
  reason?: string;
  observation: 'observed';
}

export interface BlockedControl { name: string; kind: string; reason: string; observation: 'observed'; executed: false }

export interface InteractionOutcome {
  interactions: InteractionRecord[];
  blockedControls: BlockedControl[];
  forms: FormInfo[];
  discovered: Array<{ url: string; label: string; source: string }>;
}

const KIND_ORDER: Kind[] = ['tab', 'accordion', 'panel-toggle', 'dropdown', 'modal-opener', 'sort', 'pagination'];

export class InteractionEngine {
  private safety: SafetyPolicy;
  constructor(private cfg: ResolvedConfig, safety: SafetyPolicy, private redactor: Redactor, private shots: ScreenshotService, private recorder: NetworkRecorder, private store: Store) {
    this.safety = safety;
  }

  async run(page: Page, route: { id: string; url: string; dir: string }): Promise<InteractionOutcome> {
    const log = getLogger();
    const outcome: InteractionOutcome = { interactions: [], blockedControls: [], forms: [], discovered: [] };
    const scan = await runScript<{ candidates: Candidate[]; buttons: Candidate[] }>(page, INTERACTION_CANDIDATES_SCRIPT);

    // 1. Document (never execute) destructive / business-critical controls.
    const seenBlocked = new Set<string>();
    for (const b of [...scan.buttons, ...scan.candidates]) {
      const reason = this.safety.deniedBy(b.label, b.name);
      if (reason && b.name && !seenBlocked.has(b.name)) {
        seenBlocked.add(b.name);
        outcome.blockedControls.push({ name: b.name, kind: b.kind, reason: `matches deny pattern ${reason}`, observation: 'observed', executed: false });
      }
    }

    // 2. Select safe candidates.
    const picked: Array<Candidate & { tagAttr: string }> = [];
    for (const c of scan.candidates) {
      if (this.safety.deniedBy(c.label, c.name)) continue;
      if (!this.cfg.interactions.allowedKinds.includes(c.kind as Kind)) continue;
      picked.push({ ...c, tagAttr: `[data-wx-int="${c.idx}"]` });
    }
    if (this.cfg.interactions.allowedKinds.includes('modal-opener')) {
      const openerNames = [...new Set(scan.buttons.filter((b) => b.name && !this.safety.deniedBy(b.label, b.name) && this.safety.isOpenerLabel(b.label)).map((b) => b.label))].slice(0, 12);
      if (openerNames.length) {
        const tagged = await runScript<Array<{ idx: number; label: string; name: string; role: string; selectorHint: string }>>(page, TAG_BUTTON_SCRIPT, { names: openerNames });
        for (const t of tagged) picked.push({ kind: 'modal-opener', name: t.name, label: t.label, tag: 'button', role: t.role, selectorHint: t.selectorHint, expanded: null, selected: null, disabled: false, tagAttr: `[data-wx-int-b="${t.idx}"]` });
      }
    }
    picked.sort((a, b) => KIND_ORDER.indexOf(a.kind as Kind) - KIND_ORDER.indexOf(b.kind as Kind));
    // pagination / sort: at most one probe each (they only re-query data)
    const limited: typeof picked = [];
    const kindCount: Record<string, number> = {};
    for (const p of picked) {
      kindCount[p.kind] = (kindCount[p.kind] ?? 0) + 1;
      if ((p.kind === 'pagination' || p.kind === 'sort') && kindCount[p.kind]! > 1) continue;
      if (p.kind === 'pagination' && (p.selected === 'true' || /^(1|prev|previous|first|«|‹|<)$/i.test(p.name))) { kindCount[p.kind] = 0; continue; }
      limited.push(p);
    }
    const initialTab = picked.find((p) => p.kind === 'tab' && p.selected === 'true');
    let n = 0;
    for (const cand of limited.slice(0, this.cfg.interactions.maxPerRoute)) {
      n++;
      const id = `s${String(n).padStart(2, '0')}`;
      try {
        const rec = await this.runOne(page, route, cand, id, outcome);
        outcome.interactions.push(rec);
      } catch (e) {
        log.warn({ route: route.id, cand: cand.name, err: String(e) }, 'interaction failed');
        outcome.interactions.push({
          id, kind: cand.kind, element: { selectorHint: cand.selectorHint, name: cand.name, role: cand.role, type: '' }, interactionType: 'click',
          initialState: { url: page.url(), nodeCount: 0, textLength: 0, dialogsOpen: 0 }, resultingState: { url: page.url(), urlChanged: false, uiChanged: false, nodeCount: 0, textLength: 0, dialogsOpen: 0 },
          screenshotBefore: null, screenshotAfter: null, domSnapshot: null, relatedRequests: 0, blockedRequests: 0, status: 'failed', reason: String(e).slice(0, 200), observation: 'observed',
        });
        await this.recover(page, route.url);
      } finally {
        this.recorder.ctx = { routeId: route.id, state: null, interactionPhase: false };
      }
    }
    if (initialTab) await page.locator(initialTab.tagAttr).first().click({ timeout: 2000 }).catch(() => undefined);
    return outcome;
  }

  private async fingerprint(page: Page): Promise<Fingerprint> {
    return runScript<Fingerprint>(page, FINGERPRINT_SCRIPT);
  }

  private async recover(page: Page, url: string): Promise<void> {
    await page.keyboard.press('Escape').catch(() => undefined);
    if (normalizeUrl(page.url(), undefined, { ignoreQueryParams: this.cfg.crawl.ignoreQueryParams }) !== normalizeUrl(url, undefined, { ignoreQueryParams: this.cfg.crawl.ignoreQueryParams })) {
      await page.goto(url, { waitUntil: 'domcontentloaded' }).catch(() => undefined);
      await settle(page, this.cfg.crawl.settleMs);
    }
  }

  private async runOne(page: Page, route: { id: string; url: string; dir: string }, cand: Candidate & { tagAttr: string }, id: string, outcome: InteractionOutcome): Promise<InteractionRecord> {
    const loc = page.locator(cand.tagAttr).first();
    if ((await loc.count()) === 0) throw new Error('element detached before interaction');
    const norm = (u: string) => normalizeUrl(u, undefined, { ignoreQueryParams: this.cfg.crawl.ignoreQueryParams }) ?? u;
    const before = await this.fingerprint(page);
    const beforeShot = this.cfg.screenshots.stateScreenshots ? await this.shots.captureState(page, route.id, route.dir, id, 'before') : null;

    this.recorder.ctx = { routeId: route.id, state: `interaction:${id}`, interactionPhase: true };
    await loc.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => undefined);
    await loc.click({ timeout: 3000 });
    await settle(page, 400, 3000);
    await this.recorder.drain();
    const after = await this.fingerprint(page);
    const dialog = await runScript<{ role: string; title: string; buttons: string[]; selectorHint: string } | null>(page, FIND_DIALOG_SCRIPT);
    const urlChanged = norm(after.url) !== norm(before.url);
    const uiChanged = after.hash !== before.hash || after.nodes !== before.nodes || after.dialogs !== before.dialogs || after.len !== before.len;

    let afterShot: string | null = null;
    let domRef: string | null = null;
    if ((uiChanged || urlChanged) && this.cfg.screenshots.stateScreenshots) afterShot = await this.shots.captureState(page, route.id, route.dir, id, 'after');
    if (urlChanged) {
      outcome.discovered.push({ url: after.url, label: cand.name, source: `interaction:${cand.kind}` });
    } else if (uiChanged) {
      const compactCfg = { ...this.cfg, dom: { ...this.cfg.dom, maxNodes: 1500 } } as ResolvedConfig;
      const dom = await extractDom(page, compactCfg, this.redactor, dialog ? '[data-wx-root="1"]' : undefined);
      if (dom) { domRef = `states/${id}.dom.json`; writeJson(path.join(route.dir, domRef), dom); }
      if (dialog) {
        const forms = await extractForms(page, this.redactor, { rootSelector: '[data-wx-root="1"]', state: `${id}:${cand.name}` });
        outcome.forms.push(...forms);
      }
    }
    const reqs = this.store.countRequestsForState(route.id, `interaction:${id}`);

    // restore original UI state
    if (urlChanged) {
      await page.goto(route.url, { waitUntil: 'domcontentloaded' }).catch(() => undefined);
      await settle(page, this.cfg.crawl.settleMs);
    } else if (dialog) {
      await page.keyboard.press('Escape').catch(() => undefined);
      await page.waitForTimeout(250);
      const still = await runScript<unknown>(page, FIND_DIALOG_SCRIPT);
      if (still) {
        const closer = page.locator('[data-wx-root="1"]').getByRole('button', { name: /^(close|cancel|dismiss|back|×|x|ok|no)$/i }).first();
        if (await closer.count()) await closer.click({ timeout: 1500 }).catch(() => undefined);
        else await page.mouse.click(2, 2).catch(() => undefined);
      }
    } else if (['accordion', 'panel-toggle', 'dropdown'].includes(cand.kind)) {
      if (cand.kind === 'dropdown') await page.keyboard.press('Escape').catch(() => undefined);
      else if ((await loc.getAttribute('aria-expanded').catch(() => null)) === 'true' && cand.expanded !== 'true') await loc.click({ timeout: 1500 }).catch(() => undefined);
    }
    return {
      id, kind: cand.kind,
      element: { selectorHint: cand.selectorHint, name: cand.name, role: cand.role, type: cand.tag },
      interactionType: 'click',
      initialState: { url: before.url, nodeCount: before.nodes, textLength: before.len, dialogsOpen: before.dialogs },
      resultingState: { url: after.url, urlChanged, uiChanged, dialog: dialog ? { role: dialog.role, title: dialog.title, buttons: dialog.buttons } : null, nodeCount: after.nodes, textLength: after.len, dialogsOpen: after.dialogs },
      screenshotBefore: beforeShot, screenshotAfter: afterShot, domSnapshot: domRef,
      relatedRequests: reqs.total, blockedRequests: reqs.blocked,
      status: 'executed', observation: 'observed',
    };
  }
}
