import fs from 'node:fs';
import path from 'node:path';
import type { Page } from 'playwright';
import type { ResolvedConfig } from '../config';
import { Store, type RouteRow } from '../storage/db';
import { Redactor } from '../security/redact';
import { SafetyPolicy } from '../security/safety';
import { openSession, newPage, type BrowserSession } from '../browser/session';
import { AuthRequiredError, detectAuthRequired, interactiveLogin } from '../authentication/auth';
import { NetworkRecorder } from '../network/recorder';
import { EndpointRegistry } from '../network/endpoints';
import { AssetCollector } from '../assets/collector';
import { ScreenshotService, type ShotRef } from '../extraction/screenshots';
import { extractDom, snapshotHtml, writeDom, type DomExtraction } from '../extraction/dom';
import { extractForms, type FormInfo } from '../extraction/forms';
import { settle } from '../extraction/settle';
import { InteractionEngine, type InteractionOutcome } from '../interactions/engine';
import { NavigationProber, collectLinks, type RawLink } from '../discovery/probe';
import { ensureDir, sleep, writeJson, writeText } from '../utils/fsutil';
import { isSameOrigin, normalizeUrl, queryObject, routeIdFor } from '../utils/url';
import { getLogger } from '../utils/logger';
import { assetSourceMapProbe } from '../assets/sourcemaps';
import { renderPageNotes } from '../documentation/pageNotes';

export interface RunOptions {
  resume: boolean;
  discoverOnly?: boolean;
  modules: { screenshots: boolean; network: boolean; assets: boolean; dom: boolean; interactions: boolean };
  interactive: boolean;
  stopAfterRoutes?: number;
  say?: (msg: string) => void;
}

export interface RunSummary {
  status: 'completed' | 'auth-required' | 'interrupted';
  counts: Record<string, number>;
  routesProcessedThisRun: number;
  screenshots: number;
  endpoints: number;
  assets: number;
  warnings: string[];
}

interface Worker { page: Page; recorder: NetworkRecorder; prober: NavigationProber }
interface Registration { result: 'added' | 'duplicate' | 'excluded' | 'external' | 'limit' | 'depth' | 'invalid'; reason?: string }

export class Extractor {
  private store: Store;
  private redactor: Redactor;
  private safety: SafetyPolicy;
  private registry: EndpointRegistry;
  private shots: ScreenshotService;
  private assets: AssetCollector;
  private origins: string[];
  private stop = false;
  private authBlocked: AuthRequiredError | null = null;
  private processed = 0;
  private warnings: string[] = [];
  private sharedProber: NavigationProber;
  private session!: BrowserSession;
  private opts!: RunOptions;

  constructor(private cfg: ResolvedConfig, store?: Store) {
    this.store = store ?? new Store(cfg.abs.database);
    this.redactor = new Redactor(cfg.redaction);
    this.safety = new SafetyPolicy(cfg);
    this.registry = new EndpointRegistry(this.store, cfg.network.maxSamplesPerEndpoint);
    this.shots = new ScreenshotService(cfg, this.store);
    this.assets = new AssetCollector(cfg, this.store);
    this.origins = [new URL(cfg.baseUrl).origin, ...cfg.allowedOrigins.map((o) => new URL(o).origin)];
    this.sharedProber = new NavigationProber(cfg, this.safety);
  }

  get db(): Store { return this.store; }
  requestStop(): void { this.stop = true; }

  private say(msg: string): void { this.opts?.say?.(msg); getLogger().info(msg); }

  // ---------------------------------------------------------------- route registry
  private norm(url: string, base?: string): string | null {
    return normalizeUrl(url, base, { ignoreQueryParams: this.cfg.crawl.ignoreQueryParams });
  }

  private shapeCounts: Map<string, number> | null = null;

  registerRoute(rawUrl: string, parent: { id: string; depth: number } | null, label: string | null, source: string, base?: string): Registration {
    const url = this.norm(rawUrl, base);
    if (!url) return { result: 'invalid' };
    if (!isSameOrigin(url, this.origins)) return { result: 'external' };
    const allowed = this.safety.urlAllowed(url);
    if (!allowed.ok) return { result: 'excluded', reason: allowed.reason };
    if (this.store.getRouteByUrl(url)) return { result: 'duplicate' };
    const depth = parent ? parent.depth + 1 : 0;
    if (depth > this.cfg.crawl.maxDepth) return { result: 'depth' };
    if (this.store.countRoutes() >= this.cfg.crawl.maxRoutes) return { result: 'limit' };
    const u = new URL(url);
    // cap routes sharing one URL shape (e.g. /x/list/3/-1/2/45 vs /x/list/3/-1/2/20) so ID-style routes cannot explode the crawl
    const shape = u.pathname.replace(/\/-?\d+(?=\/|$)/g, '/N');
    if (!this.shapeCounts) { this.shapeCounts = new Map(); for (const r of this.store.allRoutes()) { const k = r.pathname.replace(/\/-?\d+(?=\/|$)/g, '/N'); this.shapeCounts.set(k, (this.shapeCounts.get(k) ?? 0) + 1); } }
    if ((this.shapeCounts.get(shape) ?? 0) >= this.cfg.crawl.maxPerPattern) return { result: 'limit' };
    const added = this.store.insertRoute({ id: routeIdFor(url), url, pathname: u.pathname + (/^#!?\//.test(u.hash) ? u.hash : ''), query: u.search, label, parentId: parent?.id ?? null, depth, source });
    if (added) this.shapeCounts.set(shape, (this.shapeCounts.get(shape) ?? 0) + 1);
    return { result: added ? 'added' : 'duplicate' };
  }

  // ---------------------------------------------------------------- run
  async run(opts: RunOptions): Promise<RunSummary> {
    this.opts = opts;
    const { exportDir } = this.cfg.abs;
    if (!opts.resume) {
      this.store.reset();
      for (const d of ['routes', 'assets', 'api', 'workflows', 'network', 'documentation']) fs.rmSync(path.join(exportDir, d), { recursive: true, force: true });
    } else {
      const n = this.store.resetInProgress();
      if (n) this.say(`Resuming: ${n} interrupted route(s) re-queued.`);
      const capsNow = `${this.cfg.crawl.maxRoutes}/${this.cfg.crawl.maxPerPattern}/${this.cfg.crawl.maxDepth}`;
      const capsThen = this.store.getMeta('caps');
      if (opts.discoverOnly && capsThen !== capsNow) {
        // Limits changed since the last run: links that were previously dropped by the caps are only found by re-scanning pages.
        const q = this.store.requeueAllDone();
        if (q) this.say(`Crawl limits changed (${capsThen ?? 'unknown'} -> ${capsNow}): re-scanning ${q} known route(s) for links that were previously capped. Extracted data is kept.`);
      }
      if (!opts.discoverOnly) {
        const lost = this.store.requeueRoutesWithoutRequests();
        if (lost) this.say(`${lost} route(s) have no captured network data and will be extracted again.`);
        const q = this.store.requeueDiscoveredOnly();
        if (q) this.say(`${q} route(s) found by "discover" queued for full extraction.`);
      }
    }
    ensureDir(exportDir);
    if (opts.discoverOnly) this.store.setMeta('caps', `${this.cfg.crawl.maxRoutes}/${this.cfg.crawl.maxPerPattern}/${this.cfg.crawl.maxDepth}`);
    this.store.setMeta('startedAt', this.store.getMeta('startedAt') ?? new Date().toISOString());
    for (const sp of this.cfg.startPaths) this.registerRoute(new URL(sp, this.cfg.baseUrl).toString(), null, null, 'seed');

    this.session = await openSession(this.cfg);
    try {
      for (let attempt = 0; attempt < 5; attempt++) {
        this.authBlocked = null;
        await this.runWorkers();
        if (!this.authBlocked) break;
        const blocked: AuthRequiredError = this.authBlocked;
        if (!(await this.reauthenticate(blocked))) {
          this.registry.flush();
          return this.summary('auth-required');
        }
      }
      if (!this.opts.discoverOnly && this.opts.modules.assets) await this.checkSourceMaps().catch(() => undefined);
    } finally {
      this.registry.flush();
      await this.session.close();
    }
    const requeued = this.store.resetInProgress();
    const counts = this.store.routeCounts();
    this.store.setMeta('finishedAt', new Date().toISOString());
    return this.summary(this.stop || (requeued > 0 || counts.pending > 0) ? 'interrupted' : 'completed');
  }

  private summary(status: RunSummary['status']): RunSummary {
    return {
      status, counts: this.store.routeCounts(), routesProcessedThisRun: this.processed, screenshots: this.store.screenshotCount(),
      endpoints: this.store.endpointCount(), assets: this.store.assetCount(), warnings: this.warnings,
    };
  }

  private async reauthenticate(err: AuthRequiredError): Promise<boolean> {
    this.say(`⚠ Authentication required: ${err.reason} at ${err.url}`);
    if (!this.opts.interactive || !process.stdin.isTTY) {
      this.say('Run `npm start -- login` and then `npm start -- extract --resume` to continue.');
      return false;
    }
    if (this.cfg.auth.mode === 'persistent') {
      await this.session.close();
      await interactiveLogin(this.cfg, (s) => this.say(s));
      this.session = await openSession(this.cfg);
    } else {
      this.say('Log in again in your Chrome window, then press ENTER.');
      const { waitForEnter } = await import('../authentication/auth.js');
      await waitForEnter('Press ENTER when logged in… ');
    }
    return true;
  }

  // ---------------------------------------------------------------- workers
  private async makeWorker(): Promise<Worker> {
    const page = await newPage(this.session, this.cfg);
    page.on('dialog', (d) => { d.dismiss().catch(() => undefined); }); // never accept confirm()/alert() side effects
    page.on('popup', (p) => { p.close().catch(() => undefined); });
    page.on('download', (d) => { d.cancel().catch(() => undefined); });
    const recorder = new NetworkRecorder(page, this.cfg, this.redactor, this.store, this.registry, this.opts.modules.assets ? this.assets : null, {
      captureNetwork: this.opts.modules.network && !this.opts.discoverOnly,
      blockMutations: this.cfg.interactions.blockMutatingRequests,
    });
    await recorder.attach();
    return { page, recorder, prober: this.sharedProber };
  }

  private async runWorkers(): Promise<void> {
    const n = this.cfg.crawl.concurrency;
    let active = 0;
    const loop = async (): Promise<void> => {
      let worker = await this.makeWorker();
      try {
        for (;;) {
          if (this.stop || this.authBlocked) return;
          if (this.opts.stopAfterRoutes !== undefined && this.processed >= this.opts.stopAfterRoutes) return;
          const row = this.store.claimNext();
          if (!row) {
            if (active === 0) return;
            await sleep(300);
            continue;
          }
          active++;
          try {
            const ok = await this.handleRoute(worker, row);
            if (!ok) { await worker.page.close().catch(() => undefined); worker = await this.makeWorker(); }
          } finally { active--; }
        }
      } finally {
        await worker.page.close().catch(() => undefined);
      }
    };
    await Promise.all(Array.from({ length: n }, () => loop()));
  }

  /** Returns false when the page should be recycled. */
  private async handleRoute(w: Worker, row: RouteRow): Promise<boolean> {
    const log = getLogger();
    const t0 = Date.now();
    try {
      const result = await withTimeout(this.processRoute(w, row), this.cfg.crawl.routeTimeoutMs, `route timeout (${this.cfg.crawl.routeTimeoutMs}ms)`);
      this.processed++;
      const c = this.store.routeCounts();
      this.say(`[${c.done}/${this.store.countRoutes()} done · ${c.pending} pending · ${c.failed} failed] ${result.status === 'skipped' ? '↪' : '✔'} ${row.pathname}${row.query}  (${((Date.now() - t0) / 1000).toFixed(1)}s, +${result.newRoutes} routes, ${result.shots} screenshots, ${result.apis} api calls)`);
      return true;
    } catch (e) {
      w.recorder.ctx = { routeId: null, state: null, interactionPhase: false };
      if (e instanceof AuthRequiredError) {
        this.authBlocked = e;
        this.store.updateRoute(row.id, { status: 'pending', attempts: Math.max(0, row.attempts), auth_required: 1, error: null });
        return false;
      }
      const msg = e instanceof Error ? e.message : String(e);
      const attempts = (this.store.getRoute(row.id)?.attempts ?? 1);
      log.warn({ route: row.id, url: row.url, err: msg, attempts }, 'route failed');
      if (attempts <= this.cfg.crawl.retries) {
        this.store.updateRoute(row.id, { status: 'pending', error: msg.slice(0, 500) });
        this.say(`↻ retry ${attempts}/${this.cfg.crawl.retries} ${row.pathname}: ${msg.slice(0, 100)}`);
        await sleep(500 * attempts);
      } else {
        this.store.updateRoute(row.id, { status: 'failed', error: msg.slice(0, 500) });
        this.warnings.push(`FAILED ${row.url}: ${msg.slice(0, 200)}`);
        this.say(`✖ ${row.pathname} failed: ${msg.slice(0, 120)}`);
        this.processed++;
      }
      return false;
    }
  }

  // ---------------------------------------------------------------- single route
  private async processRoute(w: Worker, row: RouteRow): Promise<{ status: string; newRoutes: number; shots: number; apis: number }> {
    const { page, recorder } = w;
    // Safety net: routes already queued (older runs / other discovery paths) must never open a logout-style URL, it kills the saved session.
    const guard = this.safety.urlAllowed(row.url);
    if (!guard.ok) {
      this.store.updateRoute(row.id, { status: 'skipped', error: `auto-skipped (${guard.reason})` });
      return { status: 'skipped', newRoutes: 0, shots: 0, apis: 0 };
    }
    const m = this.opts.modules;
    const full = !this.opts.discoverOnly;
    const routeDir = path.join(this.cfg.abs.exportDir, 'routes', row.id);
    ensureDir(routeDir);
    if (full) this.store.clearRouteRequests(row.id); // discover-only never captures network, so it must not wipe earlier captures
    recorder.ctx = { routeId: row.id, state: 'load', interactionPhase: false };
    await page.setViewportSize(this.cfg.viewports.desktop);

    const resp = await page.goto(row.url, { waitUntil: 'domcontentloaded', timeout: this.cfg.crawl.navigationTimeoutMs });
    await settle(page, this.cfg.crawl.settleMs);
    const httpStatus = resp?.status() ?? null;
    const auth = await detectAuthRequired(page, this.cfg, httpStatus);
    if (auth) {
      // public site: a login wall is not a reason to pause for login – record the route as failed and carry on
      if (this.cfg.siteType === 'public') throw new Error(`login wall (${auth}) – this page needs authentication but siteType=public`);
      throw new AuthRequiredError(page.url(), auth);
    }
    if (httpStatus !== null && httpStatus >= 400) throw new Error(`HTTP ${httpStatus}`);
    if (full && m.network && this.cfg.crawl.observeMs > 0) {
      // idle dwell: lets polling timers, websockets and background refreshes show up in the traffic log
      recorder.ctx = { routeId: row.id, state: "observe", interactionPhase: false };
      await page.waitForTimeout(this.cfg.crawl.observeMs).catch(() => undefined);
      recorder.ctx = { routeId: row.id, state: "load", interactionPhase: false };
    }

    const finalUrl = this.norm(page.url()) ?? page.url();
    const parent = { id: row.id, depth: row.depth };
    let newRoutes = 0;
    const excluded: Array<{ url: string; reason: string }> = [];
    const external: string[] = [];
    const count = (r: Registration, url: string) => {
      if (r.result === 'added') newRoutes++;
      else if (r.result === 'excluded') excluded.push({ url, reason: r.reason ?? 'excluded' });
      else if (r.result === 'external') { if (!external.includes(url)) external.push(url); }
      else if (r.result === 'limit' || r.result === 'depth') this.noteLimit(r.result);
    };

    let redirectedTo: string | null = null;
    if (finalUrl !== row.url) {
      redirectedTo = finalUrl;
      count(this.registerRoute(finalUrl, parent, row.label, 'redirect'), finalUrl);
      if (new URL(finalUrl).pathname !== new URL(row.url).pathname && this.store.getRouteByUrl(finalUrl)) {
        this.store.updateRoute(row.id, { status: 'skipped', redirected_to: finalUrl, http_status: httpStatus, error: `redirected to ${finalUrl}` });
        return { status: 'skipped', newRoutes, shots: 0, apis: 0 };
      }
    }

    const title = await page.title();
    const label = row.label || title || null;

    // ---- link discovery (anchors, nav, breadcrumbs, tabs, data-href …)
    const links: RawLink[] = await collectLinks(page);
    const linkRefs: Array<{ url: string; label: string; source: string }> = [];
    for (const l of links) {
      if (l.download) { excluded.push({ url: l.href, reason: 'download-link' }); continue; }
      const r = this.registerRoute(l.href, parent, l.text || null, l.source, page.url());
      count(r, l.href);
      linkRefs.push({ url: l.href, label: l.text, source: l.source });
    }

    // ---- DOM + forms (desktop viewport, before any interaction)
    let dom: DomExtraction | null = null;
    let forms: FormInfo[] = [];
    if (full && m.dom) {
      const html = await snapshotHtml(page, this.redactor);
      dom = await extractDom(page, this.cfg, this.redactor);
      if (dom) writeDom(routeDir, html, dom);
      forms = await extractForms(page, this.redactor, { state: 'initial' });
    }

    // ---- screenshots at all viewports
    let shotRefs: ShotRef[] = [];
    if (full && m.screenshots && this.cfg.screenshots.enabled) {
      shotRefs = await this.shots.captureRoute(page, row.id, routeDir);
    }

    // ---- click-based discovery of non-anchor navigation
    const probeBudget = this.cfg.crawl.maxClickProbesPerRoute;
    if (probeBudget > 0) {
      const found = [] as Array<{ url: string; label: string; source: string }>;
      if (this.cfg.crawl.probeNavigation) found.push(...(await w.prober.probe(page, { id: row.id, url: row.url }, recorder, 'nav', probeBudget)));
      if (this.cfg.crawl.probeContentClickables) found.push(...(await w.prober.probe(page, { id: row.id, url: row.url }, recorder, 'content', Math.min(probeBudget, 30))));
      for (const f of found) { count(this.registerRoute(f.url, parent, f.label || null, f.source, page.url()), f.url); linkRefs.push(f); }
      if (this.norm(page.url()) !== this.norm(row.url)) {
        await page.goto(row.url, { waitUntil: 'domcontentloaded' }).catch(() => undefined);
        await settle(page, this.cfg.crawl.settleMs);
      }
    }

    // ---- UI-state interactions (tabs, accordions, modals …) – safe subset only
    let outcome: InteractionOutcome = { interactions: [], blockedControls: [], forms: [], discovered: [] };
    if (full && m.interactions && this.cfg.interactions.enabled) {
      recorder.ctx = { routeId: row.id, state: 'interactions', interactionPhase: true };
      const engine = new InteractionEngine(this.cfg, this.safety, this.redactor, this.shots, recorder, this.store);
      outcome = await engine.run(page, { id: row.id, url: row.url, dir: routeDir });
      for (const d of outcome.discovered) count(this.registerRoute(d.url, parent, d.label, d.source, page.url()), d.url);
      forms.push(...outcome.forms);
    }
    recorder.ctx = { routeId: row.id, state: null, interactionPhase: false };
    await recorder.drain();
    this.registry.flush();

    // ---- write route files
    const reqs = this.store.requestsForRoute(row.id).filter((r) => !['image', 'font', 'stylesheet', 'script', 'media'].includes(r.resource_type));
    const apiRecords = reqs.map((r) => ({
      method: r.method, url: r.url, resourceType: r.resource_type, status: r.status, contentType: r.content_type, durationMs: r.duration_ms,
      timestamp: r.ts, kind: r.kind, state: r.state, blocked: !!r.blocked,
      requestHeaders: r.req_headers ? JSON.parse(r.req_headers) : null, requestBody: r.req_body ? JSON.parse(r.req_body) : null,
      responseHeaders: r.res_headers ? JSON.parse(r.res_headers) : null, responseBody: r.res_body ? JSON.parse(r.res_body) : null,
    }));
    writeJson(path.join(routeDir, 'api-requests.json'), { routeId: row.id, count: apiRecords.length, requests: apiRecords });
    writeJson(path.join(routeDir, 'forms.json'), { routeId: row.id, forms });
    writeJson(path.join(routeDir, 'interactions.json'), { routeId: row.id, interactions: outcome.interactions, blockedControls: outcome.blockedControls });

    const screenshotsFor = this.store.screenshotsFor(row.id);
    const routeJson = {
      id: row.id, url: row.url, pathname: row.pathname, query: queryObject(row.url), title, label, parentId: row.parent_id,
      depth: row.depth, discoverySource: row.source, discoveredAt: row.discovered_at, authenticationRequired: true,
      httpStatus, redirectedTo, extractionStatus: full ? 'done' : 'discovered-only',
      extractedAt: full ? new Date().toISOString() : null,
      screenshots: shotRefs, stateScreenshots: screenshotsFor.filter((s) => s.state !== 'initial').map((s) => s.filename),
      files: { dom: dom ? { html: 'dom.html', json: 'dom.json' } : null, forms: 'forms.json', interactions: 'interactions.json', apiRequests: 'api-requests.json', notes: 'page-notes.md' },
      apiEndpoints: [...new Set(apiRecords.filter((r) => !r.blocked && ['xhr', 'fetch'].includes(r.resourceType)).map((r) => `${r.method} ${new URL(r.url).pathname}`))],
      blockedMutatingRequests: recorder.blocked.filter((b) => b.routeId === row.id),
      links: { discovered: linkRefs.length, newRoutes, excluded: excluded.slice(0, 50), external: external.slice(0, 50) },
      uiSignals: dom?.uiSignals ?? [],
    };
    writeJson(path.join(routeDir, 'route.json'), routeJson);
    writeText(path.join(routeDir, 'page-notes.md'), renderPageNotes(routeJson, dom, forms, outcome));

    this.store.updateRoute(row.id, { status: 'done', title, label, http_status: httpStatus, redirected_to: redirectedTo, error: null, extracted_at: full ? new Date().toISOString() : (row.extracted_at ?? null) });
    return { status: 'done', newRoutes, shots: shotRefs.length, apis: apiRecords.filter((r) => ['xhr', 'fetch'].includes(r.resourceType)).length };
  }

  private noteLimit(kind: string): void {
    const msg = kind === 'depth' ? `crawl.maxDepth (${this.cfg.crawl.maxDepth}) reached – deeper routes were not queued` : `crawl.maxRoutes (${this.cfg.crawl.maxRoutes}) reached – more routes exist but were not queued`;
    if (!this.warnings.includes(msg)) this.warnings.push(msg);
  }

  /** After a full run, probe which discovered JS/CSS bundles expose source maps (status only, nothing downloaded). */
  async checkSourceMaps(): Promise<void> {
    await assetSourceMapProbe(this.cfg, this.store, this.session?.context);
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, msg: string): Promise<T> {
  let t: NodeJS.Timeout;
  return Promise.race([p, new Promise<T>((_, rej) => { t = setTimeout(() => rej(new Error(msg)), ms); })]).finally(() => clearTimeout(t));
}
