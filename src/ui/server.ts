import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { loadConfig, loadDotEnv, parseSiteType, type ResolvedConfig } from '../config';
import { Store, type RouteRow } from '../storage/db';
import { RemoteLoginManager } from './remoteLogin';
import {
  allTargets, cleanBaseUrl, loadRegistry, parseStartPath, saveRegistry, slug, targetEnv, targetOf, uniqueId,
  type Panel, type Registry, type Site, type Target,
} from './registry';

/* ------------------------------------------------------------------ types */
type StepName = 'login' | 'inspect' | 'discover' | 'extract' | 'report' | 'export';
interface Step { name: StepName; args: string[] }
interface Job {
  key: string; label: string; started: number; startedAt: string; exitCode: number | null;
  current: Step; remaining: Step[]; proc: ChildProcess | null; doneAtStart: number; stopped: boolean; ranSteps: string[];
}
interface HistoryEntry {
  id: string; key: string; site: string; panel: string; label: string; startedAt: string; endedAt: string; seconds: number;
  exitCode: number; steps: string[]; counts: Record<string, number>; screenshots: number; endpoints: number;
}
interface LogLine { n: number; t: number; s: string }
interface Stats { counts: Record<string, number>; screenshots: number; endpoints: number; assets: number; requests: number }

const MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.json': 'application/json', '.md': 'text/plain; charset=utf-8',
  '.html': 'text/plain; charset=utf-8', '.zip': 'application/zip', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml',
};
const STATIC: Record<string, string> = { '/': 'index.html', '/index.html': 'index.html', '/app.js': 'app.js', '/style.css': 'style.css' };

class HttpError extends Error { constructor(public status: number, msg: string) { super(msg); } }

/* ------------------------------------------------------------------ app */
export function createDashboard(root: string, opts: { port?: number; cliPath?: string; maxParallel?: number } = {}) {
  loadDotEnv(root);
  const port = opts.port ?? Number(process.env.PORT ?? 4173);
  const cli = opts.cliPath ?? path.resolve(__dirname, '../cli/index.js');
  const publicDir = path.resolve(__dirname, '../../src/ui/public');
  const maxParallel = opts.maxParallel ?? Number(process.env.WX_MAX_PARALLEL ?? 4);
  const jobs = new Map<string, Job>();
  const logs = new Map<string, { seq: number; lines: LogLine[] }>();
  const statsCache = new Map<string, { at: number; v: Stats }>();
  const authUser = process.env.WX_UI_USER ?? '', authPass = process.env.WX_UI_PASSWORD ?? '';
  const hosted = !!process.env.PASSENGER_APP_ENV || process.env.WX_HOSTED === '1' || (process.env.WX_UI_HOST ?? '127.0.0.1') !== '127.0.0.1';
  const safeEq = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
  const historyFile = path.join(root, 'data', 'history.json');

  /* ---------- registry helpers */
  const reg = (): Registry => loadRegistry(root);
  const target = (key: string): Target => {
    const t = allTargets(reg()).find((x) => x.key === key);
    if (!t) throw new HttpError(404, 'Unknown panel');
    return t;
  };
  const cfgOf = (t: Target): ResolvedConfig => loadConfig(undefined, root, targetEnv(t));
  const inside = (p: string): string => {
    const abs = path.resolve(p);
    if (abs !== root && !abs.startsWith(root + path.sep)) throw new HttpError(400, 'Path outside project');
    return abs;
  };

  /* ---------- logs */
  const push = (key: string, text: string) => {
    let l = logs.get(key);
    if (!l) logs.set(key, (l = { seq: 0, lines: [] }));
    for (const s of text.split(/\r?\n/)) if (s.trim()) l.lines.push({ n: ++l.seq, t: Date.now(), s });
    if (l.lines.length > 800) l.lines.splice(0, l.lines.length - 800);
  };

  /* ---------- history */
  const readHistory = (): HistoryEntry[] => { try { return JSON.parse(fs.readFileSync(historyFile, 'utf8')); } catch { return []; } };
  const writeHistory = (h: HistoryEntry[]) => { fs.mkdirSync(path.dirname(historyFile), { recursive: true }); fs.writeFileSync(historyFile, JSON.stringify(h.slice(0, 300), null, 1)); };

  /* ---------- stats (cached read of a target's sqlite) */
  const EMPTY: Stats = { counts: { pending: 0, in_progress: 0, done: 0, failed: 0, skipped: 0 }, screenshots: 0, endpoints: 0, assets: 0, requests: 0 };
  const withStore = <T>(t: Target, fn: (s: Store) => T, fallback: T): T => {
    const file = inside(path.resolve(root, t.databasePath));
    if (!fs.existsSync(file)) return fallback;
    let s: Store | null = null;
    try { s = new Store(file); return fn(s); } catch (e) { if (e instanceof HttpError) throw e; return fallback; } finally { try { s?.db.close(); } catch { /* ignore */ } }
  };
  const statsOf = (t: Target, fresh = false): Stats => {
    const c = statsCache.get(t.key);
    if (!fresh && c && Date.now() - c.at < 1500) return c.v;
    const v = withStore(t, (s) => ({ counts: s.routeCounts(), screenshots: s.screenshotCount(), endpoints: s.endpointCount(), assets: s.assetCount(), requests: s.requestCount() }), c?.v ?? EMPTY);
    statsCache.set(t.key, { at: Date.now(), v });
    return v;
  };

  /* ---------- filesystem paths of a target */
  const pathsOf = (t: Target) => {
    const c = cfgOf(t);
    return {
      cfg: c, exportDir: inside(c.abs.exportDir), zip: inside(path.join(c.abs.outputRoot, `${t.project}.zip`)),
      db: inside(c.abs.database), storage: inside(c.abs.storageState),
      archiveDir: inside(path.join(root, 'archive', t.project)),
    };
  };
  const dbFiles = (db: string) => [db, `${db}-wal`, `${db}-shm`];

  /* ---------- target summary */
  const lastHistory = (key: string, hist = readHistory()) => hist.find((h) => h.key === key) ?? null;
  const archiveCount = (dir: string) => { try { return fs.readdirSync(dir).length; } catch { return 0; } };

  function summarize(t: Target, hist = readHistory()) {
    const p = pathsOf(t);
    const st = statsOf(t);
    const c = st.counts;
    const total = Object.values(c).reduce((a, b) => a + b, 0);
    const finished = (c.done ?? 0) + (c.failed ?? 0) + (c.skipped ?? 0);
    const job = jobs.get(t.key) ?? null;
    const running = !!job && job.exitCode === null;
    const last = lastHistory(t.key, hist);
    const sessionSaved = fs.existsSync(p.storage);
    const lastExit = job ? job.exitCode : last?.exitCode ?? null;
    let state: string;
    if (running) state = job!.current.name === 'login' ? 'awaiting-login' : 'running';
    else if (t.panel.siteType === 'authenticated' && (!sessionSaved || lastExit === 3)) state = 'needs-login';
    else if (total === 0) state = 'ready';
    else if (c.pending + c.in_progress === 0) state = 'completed';
    else if (lastExit !== null && lastExit !== 0) state = 'failed';
    else state = 'partial';
    const minutes = job ? (Date.now() - job.started) / 60000 : 0;
    const rate = running && minutes > 0.2 ? Math.max(0, finished - job!.doneAtStart) / minutes : null;
    return {
      key: t.key, siteId: t.site.id, panelId: t.panel.id, label: t.panel.label, siteType: t.panel.siteType, baseUrl: t.baseUrl, startPaths: t.panel.startPaths,
      project: t.project, sessionSaved, state, total, finished, pct: total ? Math.round((finished / total) * 100) : 0, counts: c,
      screenshots: st.screenshots, endpoints: st.endpoints, assets: st.assets, requests: st.requests,
      rate, eta: rate && rate > 0 ? Math.round(((c.pending ?? 0) + (c.in_progress ?? 0)) / rate * 60) : null,
      job: job ? { running, step: job.current.name, label: job.label, startedAt: job.startedAt, elapsed: Math.round(((running ? Date.now() : job.started) - job.started) / 1000), exitCode: job.exitCode, queued: job.remaining.map((s) => s.name) } : null,
      lastRun: last ? { endedAt: last.endedAt, exitCode: last.exitCode, label: last.label } : null,
      outputs: {
        blueprint: fs.existsSync(path.join(p.exportDir, 'APP_BLUEPRINT.md')), blueprintUrl: `/files/${t.project}/APP_BLUEPRINT.md`,
        zip: fs.existsSync(p.zip), zipUrl: `/files/${t.project}.zip`, hasData: fs.existsSync(p.exportDir) || fs.existsSync(p.db),
      },
      archives: archiveCount(p.archiveDir),
      settings: { maxRoutes: t.panel.maxRoutes ?? null, maxDepth: t.panel.maxDepth ?? null, loginUrlPatterns: t.panel.loginUrlPatterns ?? [], skipPatterns: t.panel.skipPatterns ?? [] },
    };
  }

  function state() {
    const r = reg();
    const hist = readHistory();
    const sites = r.sites.map((s) => ({ id: s.id, name: s.name, baseUrl: s.baseUrl, notes: s.notes ?? '', createdAt: s.createdAt, panels: s.panels.map((p) => summarize(targetOf(s, p), hist)) }));
    const panels = sites.flatMap((s) => s.panels);
    const sum = (f: (p: (typeof panels)[number]) => number) => panels.reduce((a, p) => a + f(p), 0);
    return {
      sites, now: Date.now(),
      totals: {
        sites: sites.length, panels: panels.length, running: panels.filter((p) => p.state === 'running' || p.state === 'awaiting-login').length,
        needsLogin: panels.filter((p) => p.state === 'needs-login').length, completed: panels.filter((p) => p.state === 'completed').length,
        routes: sum((p) => p.total), done: sum((p) => p.counts.done ?? 0), failed: sum((p) => p.counts.failed ?? 0), pending: sum((p) => (p.counts.pending ?? 0) + (p.counts.in_progress ?? 0)),
        screenshots: sum((p) => p.screenshots), endpoints: sum((p) => p.endpoints), assets: sum((p) => p.assets),
      },
      maxParallel,
    };
  }

  /* ---------- jobs */
  const activeCount = () => [...jobs.values()].filter((j) => j.exitCode === null && j.current.name !== 'login').length;

  function stepArgs(name: StepName, o: { fresh?: boolean; limit?: number } = {}): Step {
    const lim = o.limit ? ['--limit', String(Math.max(1, Math.floor(o.limit)))] : [];
    switch (name) {
      case 'login': return { name, args: ['login'] };
      case 'inspect': return { name, args: ['inspect'] };
      case 'discover': return { name, args: ['discover', ...(o.fresh ? [] : ['--resume']), ...lim] };
      case 'extract': return { name, args: ['extract', ...(o.fresh ? [] : ['--resume']), ...lim] };
      case 'report': return { name, args: ['report'] };
      case 'export': return { name, args: ['export', '--format', 'zip'] };
    }
  }

  function startPipeline(t: Target, steps: Step[], label: string): void {
    const cur = jobs.get(t.key);
    if (cur && cur.exitCode === null) throw new HttpError(409, 'A job is already running for this panel');
    if (!steps.some((s) => s.name === 'login') && activeCount() >= maxParallel) throw new HttpError(429, `Maximum ${maxParallel} extractions can run in parallel – wait for one to finish`);
    const st = statsOf(t, true);
    const job: Job = {
      key: t.key, label, started: Date.now(), startedAt: new Date().toISOString(), exitCode: null, current: steps[0], remaining: steps.slice(1),
      proc: null, doneAtStart: (st.counts.done ?? 0) + (st.counts.failed ?? 0) + (st.counts.skipped ?? 0), stopped: false, ranSteps: [],
    };
    jobs.set(t.key, job);
    logs.set(t.key, { seq: 0, lines: [] });
    push(t.key, `▶ ${label}`);
    spawnStep(t, job);
  }

  function spawnStep(t: Target, job: Job): void {
    push(t.key, `$ ${job.current.args.join(' ')}`);
    job.ranSteps.push(job.current.name);
    const proc = spawn(process.execPath, [cli, ...job.current.args], {
      cwd: root, env: { ...process.env, ...targetEnv(t), WX_UI: '1', FORCE_COLOR: '0' }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    job.proc = proc;
    let finished = false;
    const finish = (code: number | null) => {
      if (finished) return; finished = true;
      statsCache.delete(t.key);
      push(t.key, `— ${job.current.name} finished (exit ${code}) —`);
      if (code === 0 && !job.stopped && job.remaining.length) { job.current = job.remaining.shift()!; setTimeout(() => spawnStep(t, job), 300); return; }
      if (code !== 0 && job.remaining.length && !job.stopped) push(t.key, `Pipeline stopped (exit ${code}). ${code === 3 ? 'Login required – click “Login”, then “Start”.' : 'Fix the problem, then press Start – extraction resumes where it stopped.'}`);
      job.exitCode = code ?? 1;
      job.remaining = [];
      const st = statsOf(t, true);
      const h = readHistory();
      h.unshift({
        id: Date.now().toString(36), key: t.key, site: t.site.name, panel: t.panel.label, label: job.label, startedAt: job.startedAt, endedAt: new Date().toISOString(),
        seconds: Math.round((Date.now() - job.started) / 1000), exitCode: job.exitCode, steps: job.ranSteps, counts: st.counts, screenshots: st.screenshots, endpoints: st.endpoints,
      });
      writeHistory(h);
    };
    proc.stdout!.on('data', (d) => push(t.key, String(d)));
    proc.stderr!.on('data', (d) => push(t.key, String(d)));
    proc.on('error', (e) => { push(t.key, `✖ could not start: ${e.message}`); finish(1); });
    proc.on('close', (code) => finish(code));
  }

  function planStart(t: Target): Step[] {
    const p = pathsOf(t);
    const s = summarize(t);
    const steps: Step[] = [];
    if (t.panel.siteType === 'authenticated' && (!fs.existsSync(p.storage) || s.state === 'needs-login') && p.cfg.auth.mode === 'persistent') steps.push(stepArgs('login'));
    steps.push(stepArgs('extract'), stepArgs('report'), stepArgs('export'));
    return steps;
  }

  function noScreenCheck(): void {
    if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) throw new HttpError(400, 'This server has no screen, so a login browser cannot open here. Log in on your own computer, then use “Import login session” in the panel’s Outputs tab.');
  }

  function action(t: Target, a: string, b: Record<string, unknown>): void {
    const job = jobs.get(t.key);
    const running = !!job && job.exitCode === null;
    const label = (x: string) => `${t.site.name} · ${t.panel.label} — ${x}`;
    switch (a) {
      case 'start': { const pl = planStart(t); if (pl[0].name === 'login') noScreenCheck(); return startPipeline(t, pl, label('Start tracking')); }
      case 'login':
        if (t.panel.siteType === 'public') throw new HttpError(400, 'This panel is “public” – no login needed');
        noScreenCheck();
        return startPipeline(t, [stepArgs('login')], label('Login'));
      case 'enter':
        if (!running) throw new HttpError(409, 'Nothing is waiting for you');
        job!.proc?.stdin?.write('\n');
        return;
      case 'stop':
        if (!running) return;
        job!.stopped = true; job!.remaining = [];
        job!.proc?.kill('SIGINT');
        setTimeout(() => { if (job!.exitCode === null) job!.proc?.kill('SIGKILL'); }, 20000).unref();
        return;
      case 'inspect': return startPipeline(t, [stepArgs('inspect')], label('Check connection'));
      case 'discover': return startPipeline(t, [stepArgs('discover', { fresh: !!b.fresh, limit: Number(b.limit) || undefined })], label(b.fresh ? 'Discover (fresh)' : 'Discover'));
      case 'extract': return startPipeline(t, [stepArgs('extract', { fresh: !!b.fresh, limit: Number(b.limit) || undefined })], label(b.fresh ? 'Extract (fresh)' : 'Extract'));
      case 'report': return startPipeline(t, [stepArgs('report')], label('Regenerate docs'));
      case 'export': return startPipeline(t, [stepArgs('export')], label('Export ZIP'));
      case 'clear-login': {
        if (running) throw new HttpError(409, 'Stop the running job first');
        const p = pathsOf(t);
        if (fs.existsSync(p.storage)) { try { fs.writeFileSync(p.storage, '{}'); } catch { /* ignore */ } fs.rmSync(p.storage, { force: true }); }
        return;
      }
      default: throw new HttpError(400, `Unknown action: ${a}`);
    }
  }

  /* ---------- archive / delete */
  const stamp = () => { const d = new Date(); const z = (n: number) => String(n).padStart(2, '0'); return `${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}`; };
  const dirSize = (d: string): number => {
    let n = 0;
    try { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); n += e.isDirectory() ? dirSize(f) : fs.statSync(f).size; } } catch { /* ignore */ }
    return n;
  };
  const remote = new RemoteLoginManager();
  const wrap2 = async <T>(fn: () => Promise<T>): Promise<T> => { try { return await fn(); } catch (e) { if (e instanceof HttpError) throw e; throw new HttpError(400, (e as Error).message); } };
  const assertIdle = (t: Target) => { const j = jobs.get(t.key); if (j && j.exitCode === null) throw new HttpError(409, 'Stop the running job first'); };

  function archive(t: Target): { id: string } {
    assertIdle(t);
    const p = pathsOf(t);
    const hasExport = fs.existsSync(p.exportDir), hasZip = fs.existsSync(p.zip), hasDb = dbFiles(p.db).some((f) => fs.existsSync(f));
    if (!hasExport && !hasZip && !hasDb) throw new HttpError(400, 'Nothing to archive yet');
    let id = stamp();
    while (fs.existsSync(path.join(p.archiveDir, id))) id += 'x';
    const dest = path.join(p.archiveDir, id);
    fs.mkdirSync(path.join(dest, 'database'), { recursive: true });
    const st = statsOf(t, true);
    if (hasExport) fs.renameSync(p.exportDir, path.join(dest, 'exports'));
    if (hasZip) fs.renameSync(p.zip, path.join(dest, `${t.project}.zip`));
    for (const f of dbFiles(p.db)) if (fs.existsSync(f)) fs.renameSync(f, path.join(dest, 'database', path.basename(f)));
    fs.writeFileSync(path.join(dest, 'meta.json'), JSON.stringify({ archivedAt: new Date().toISOString(), site: t.site.name, panel: t.panel.label, baseUrl: t.baseUrl, counts: st.counts, screenshots: st.screenshots, endpoints: st.endpoints }, null, 2));
    statsCache.delete(t.key); jobs.delete(t.key); logs.delete(t.key);
    return { id };
  }

  function clearData(t: Target, withLogin: boolean): void {
    assertIdle(t);
    const p = pathsOf(t);
    fs.rmSync(p.exportDir, { recursive: true, force: true });
    fs.rmSync(p.zip, { force: true });
    for (const f of dbFiles(p.db)) fs.rmSync(f, { force: true });
    if (withLogin) fs.rmSync(p.storage, { force: true });
    jobs.delete(t.key); logs.delete(t.key); statsCache.delete(t.key);
  }

  function listArchives(t: Target) {
    const dir = pathsOf(t).archiveDir;
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter((n) => /^\d{8}-\d{6}x*$/.test(n)).sort().reverse().map((id) => {
      let meta: any = {};
      try { meta = JSON.parse(fs.readFileSync(path.join(dir, id, 'meta.json'), 'utf8')); } catch { /* ignore */ }
      return { id, archivedAt: meta.archivedAt ?? null, counts: meta.counts ?? null, screenshots: meta.screenshots ?? 0, size: dirSize(path.join(dir, id)), zip: fs.existsSync(path.join(dir, id, `${t.project}.zip`)) };
    });
  }

  /* ---------- sites CRUD */
  const str = (v: unknown, name: string, max = 120): string => {
    if (typeof v !== 'string' || !v.trim()) throw new HttpError(400, `${name} is required`);
    return v.trim().slice(0, max);
  };
  const wrap = <T>(fn: () => T): T => { try { return fn(); } catch (e) { if (e instanceof HttpError) throw e; throw new HttpError(400, (e as Error).message); } };

  function buildPanel(site: Site, b: any, existing: Panel[], prev?: Panel): Panel {
    const label = str(b.label ?? prev?.label ?? 'Main', 'Panel name', 60);
    const siteType = parseSiteType(String(b.siteType ?? prev?.siteType ?? 'authenticated'));
    const rawPaths: string[] = (Array.isArray(b.startPaths) ? b.startPaths : String(b.startPaths ?? (prev?.startPaths ?? ['/']).join('\n')).split(/[\n,]+/)).map((x: unknown) => String(x).trim()).filter(Boolean);
    const paths: string[] = []; let origin: string | undefined = prev?.baseUrl;
    for (const r of rawPaths.length ? rawPaths : ['/']) { const sp = parseStartPath(r, site.baseUrl); paths.push(sp.path); if (sp.origin) origin = sp.origin; }
    const num = (v: unknown, min: number, max: number): number | undefined => { if (v === '' || v === null || v === undefined) return undefined; const n = Number(v); if (!Number.isFinite(n)) throw new HttpError(400, 'Invalid number'); return Math.min(max, Math.max(min, Math.floor(n))); };
    const login: string[] | undefined = typeof b.loginUrlPatterns === 'string' ? b.loginUrlPatterns.split(/[\n,]+/).map((x: string) => x.trim()).filter(Boolean) : Array.isArray(b.loginUrlPatterns) ? b.loginUrlPatterns : prev?.loginUrlPatterns;
    const skipRaw: string[] | undefined = typeof b.skipPatterns === 'string' ? b.skipPatterns.split(/[\n,]+/).map((x: string) => x.trim()).filter(Boolean) : Array.isArray(b.skipPatterns) ? b.skipPatterns : prev?.skipPatterns;
    for (const sp of skipRaw ?? []) { try { new RegExp(sp, 'i'); } catch { throw new HttpError(400, `Invalid skip pattern: ${sp}`); } }
    const id = prev?.id ?? uniqueId(slug(label, 'panel'), existing.map((p) => p.id));
    const p: Panel = {
      ...(prev ?? {}), id, label, siteType, startPaths: [...new Set(paths)], baseUrl: origin, loginUrlPatterns: login?.length ? login : undefined, skipPatterns: skipRaw?.length ? skipRaw : undefined,
      maxRoutes: 'maxRoutes' in b ? num(b.maxRoutes, 1, 5000) : prev?.maxRoutes, maxDepth: 'maxDepth' in b ? num(b.maxDepth, 0, 20) : prev?.maxDepth,
      createdAt: prev?.createdAt ?? new Date().toISOString(),
    };
    if (!p.baseUrl) delete p.baseUrl;
    return p;
  }

  /* ---------- routes API */
  function routesPage(t: Target, q: URLSearchParams) {
    const status = q.get('status') ?? 'all';
    const text = (q.get('q') ?? '').trim().toLowerCase();
    const size = Math.min(200, Math.max(10, Number(q.get('size')) || 50));
    const page = Math.max(1, Number(q.get('page')) || 1);
    return withStore(t, (s) => {
      const all = s.allRoutes();
      const statusCounts: Record<string, number> = { all: all.length };
      for (const r of all) statusCounts[r.status] = (statusCounts[r.status] ?? 0) + 1;
      const filtered = all.filter((r: RouteRow) => (status === 'all' || r.status === status) && (!text || `${r.pathname}${r.query} ${r.label ?? ''} ${r.title ?? ''}`.toLowerCase().includes(text)));
      const pages = Math.max(1, Math.ceil(filtered.length / size));
      const cur = Math.min(page, pages);
      const items = filtered.slice((cur - 1) * size, cur * size).map((r) => {
        const shots = s.screenshotsFor(r.id);
        const shot = shots.find((x) => x.viewport === 'desktop' && x.kind !== 'viewport') ?? shots[0];
        return { id: r.id, pathname: r.pathname + r.query, label: r.label || r.title || '', status: r.status, depth: r.depth, source: r.source, error: r.error, thumb: shot ? `/files/${t.project}/routes/${r.id}/${shot.filename}` : null };
      });
      return { total: filtered.length, page: cur, pages, size, items, statusCounts };
    }, { total: 0, page: 1, pages: 1, size, items: [], statusCounts: { all: 0 } });
  }

  function routeDetail(t: Target, id: string) {
    if (!/^[A-Za-z0-9._-]+$/.test(id)) throw new HttpError(400, 'bad id');
    const p = pathsOf(t);
    return withStore(t, (s) => {
      const r = s.getRoute(id);
      if (!r) throw new HttpError(404, 'Unknown route');
      const shots = s.screenshotsFor(id).map((x) => ({ viewport: x.viewport, state: x.state, kind: x.kind, width: x.width, height: x.height, url: `/files/${t.project}/routes/${id}/${x.filename}` }));
      let notes = '';
      try { notes = fs.readFileSync(path.join(p.exportDir, 'routes', id, 'page-notes.md'), 'utf8').slice(0, 40000); } catch { /* none yet */ }
      return { id, url: r.url, pathname: r.pathname + r.query, label: r.label || r.title || '', status: r.status, error: r.error, depth: r.depth, source: r.source, title: r.title ?? '', shots, notes };
    }, null as any);
  }

  /* ---------- http */
  const json = (res: http.ServerResponse, code: number, v: unknown) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(v)); };
  const readBody = (req: http.IncomingMessage): Promise<any> => new Promise((ok) => { let d = ''; req.on('data', (c) => { d += c; if (d.length > 1e6) req.destroy(); }); req.on('end', () => { try { ok(d ? JSON.parse(d) : {}); } catch { ok({}); } }); });

  function serveFile(res: http.ServerResponse, rel: string): void {
    const base = path.resolve(root, 'exports');
    const f = path.resolve(base, rel);
    if (!f.startsWith(base + path.sep) || /storage-state/i.test(f) || !fs.existsSync(f) || !fs.statSync(f).isFile()) throw new HttpError(404, 'not found');
    const ext = path.extname(f).toLowerCase();
    res.writeHead(200, { 'content-type': MIME[ext] ?? 'application/octet-stream', 'content-length': fs.statSync(f).size, 'cache-control': 'no-store', ...(ext === '.zip' ? { 'content-disposition': `attachment; filename="${path.basename(f)}"` } : {}) });
    fs.createReadStream(f).pipe(res);
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const method = req.method ?? 'GET';
    try {
      if (authUser && authPass) { // optional HTTP Basic auth (required when hosted publicly, e.g. behind Plesk/Passenger)
        const m = /^Basic (.+)$/.exec(String(req.headers.authorization ?? ''));
        const [u = '', ...rest] = m ? Buffer.from(m[1], 'base64').toString().split(':') : [];
        if (!safeEq(u, authUser) || !safeEq(rest.join(':'), authPass)) {
          res.writeHead(401, { 'www-authenticate': 'Basic realm="Extractor", charset="UTF-8"' });
          return void res.end('Authentication required');
        }
      } else if (hosted) {
        res.writeHead(503, { 'content-type': 'text/plain' });
        return void res.end('Dashboard disabled: set WX_UI_USER and WX_UI_PASSWORD in the app environment to expose it publicly.');
      }
      if (method !== 'GET') { // CSRF guard: only same-origin pages may change anything
        const o = req.headers.origin;
        if (o) { let h = ''; try { h = new URL(o).host; } catch { /* bad */ } if (h !== req.headers.host) throw new HttpError(403, 'forbidden'); }
      }
      const P = url.pathname;
      if (method === 'GET' && STATIC[P]) {
        const f = path.join(publicDir, STATIC[P]);
        res.writeHead(200, { 'content-type': MIME[path.extname(f)] === undefined ? 'text/html; charset=utf-8' : (path.extname(f) === '.html' ? 'text/html; charset=utf-8' : MIME[path.extname(f)]), 'cache-control': 'no-store' });
        return void res.end(fs.readFileSync(f));
      }
      if (P.startsWith('/files/') && method === 'GET') return serveFile(res, decodeURIComponent(P.slice(7)));

      if (P === '/api/state' && method === 'GET') return json(res, 200, state());
      if (P === '/api/history' && method === 'GET') { const k = url.searchParams.get('key'); return json(res, 200, readHistory().filter((h) => !k || h.key === k)); }
      if (P === '/api/history' && method === 'DELETE') {
        const k = url.searchParams.get('key');
        writeHistory(k ? readHistory().filter((h) => h.key !== k) : []);
        return json(res, 200, { ok: true });
      }

      if (P === '/api/bulk' && method === 'POST') {
        const b = await readBody(req);
        const started: string[] = [], needsLogin: string[] = [], skipped: string[] = [];
        for (const t of allTargets(reg())) {
          const j = jobs.get(t.key);
          if (b.action === 'stop-all') { if (j && j.exitCode === null) { action(t, 'stop', {}); started.push(t.key); } continue; }
          if (j && j.exitCode === null) { skipped.push(t.key); continue; }
          const s = summarize(t);
          if (s.state === 'needs-login') { needsLogin.push(t.key); continue; }
          if (s.state === 'completed') { skipped.push(t.key); continue; }
          try { action(t, 'start', {}); started.push(t.key); } catch (e) { skipped.push(t.key); if (e instanceof HttpError && e.status === 429) break; }
        }
        return json(res, 200, { ok: true, started, needsLogin, skipped });
      }

      if (P === '/api/sites' && method === 'POST') {
        const b = await readBody(req);
        const r = reg();
        const name = str(b.name, 'Website name', 80);
        const baseUrl = wrap(() => cleanBaseUrl(str(b.baseUrl, 'Website URL', 400)));
        const site: Site = { id: uniqueId(slug(name, 'site'), r.sites.map((s) => s.id)), name, baseUrl, notes: typeof b.notes === 'string' ? b.notes.slice(0, 500) : '', createdAt: new Date().toISOString(), panels: [] };
        const specs: any[] = Array.isArray(b.panels) && b.panels.length ? b.panels : [{ label: 'Main', siteType: 'authenticated', startPaths: ['/'] }];
        for (const sp of specs) site.panels.push(wrap(() => buildPanel(site, sp, site.panels)));
        r.sites.push(site); saveRegistry(root, r);
        return json(res, 201, { ok: true, id: site.id, keys: site.panels.map((p) => targetOf(site, p).key) });
      }
      let m = /^\/api\/sites\/([^/]+)$/.exec(P);
      if (m) {
        const r = reg(); const site = r.sites.find((s) => s.id === m![1]);
        if (!site) throw new HttpError(404, 'Unknown website');
        if (method === 'PATCH') {
          const b = await readBody(req);
          if (b.name !== undefined) site.name = str(b.name, 'Website name', 80);
          if (b.baseUrl !== undefined) site.baseUrl = wrap(() => cleanBaseUrl(str(b.baseUrl, 'Website URL', 400)));
          if (b.notes !== undefined) site.notes = String(b.notes).slice(0, 500);
          saveRegistry(root, r); return json(res, 200, { ok: true });
        }
        if (method === 'DELETE') {
          for (const p of site.panels) assertIdle(targetOf(site, p));
          if (url.searchParams.get('data') === 'delete') for (const p of site.panels) clearData(targetOf(site, p), true);
          r.sites = r.sites.filter((s) => s !== site); saveRegistry(root, r);
          return json(res, 200, { ok: true });
        }
      }
      m = /^\/api\/sites\/([^/]+)\/panels$/.exec(P);
      if (m && method === 'POST') {
        const r = reg(); const site = r.sites.find((s) => s.id === m![1]);
        if (!site) throw new HttpError(404, 'Unknown website');
        const b = await readBody(req);
        const p = wrap(() => buildPanel(site, b, site.panels));
        site.panels.push(p); saveRegistry(root, r);
        return json(res, 201, { ok: true, key: targetOf(site, p).key });
      }
      m = /^\/api\/sites\/([^/]+)\/panels\/([^/]+)$/.exec(P);
      if (m) {
        const r = reg(); const site = r.sites.find((s) => s.id === m![1]);
        const panel = site?.panels.find((p) => p.id === m![2]);
        if (!site || !panel) throw new HttpError(404, 'Unknown panel');
        const t = targetOf(site, panel);
        if (method === 'PATCH') {
          assertIdle(t);
          const b = await readBody(req);
          site.panels[site.panels.indexOf(panel)] = wrap(() => buildPanel(site, b, site.panels, panel));
          saveRegistry(root, r); statsCache.delete(t.key); return json(res, 200, { ok: true });
        }
        if (method === 'DELETE') {
          assertIdle(t);
          if (url.searchParams.get('data') === 'delete') clearData(t, true);
          site.panels = site.panels.filter((p) => p !== panel); saveRegistry(root, r);
          return json(res, 200, { ok: true });
        }
      }

      m = /^\/api\/targets\/([^/]+)\/([a-z-]+)(?:\/([^/]+))?$/.exec(P);
      if (m) {
        const t = target(decodeURIComponent(m[1])); const what = m[2]; const arg = m[3];
        if (what === 'action' && method === 'POST') { const b = await readBody(req); action(t, String(b.action), b); return json(res, 200, { ok: true }); }
        if (what === 'log' && method === 'GET') {
          const since = Number(url.searchParams.get('since')) || 0; const l = logs.get(t.key); const j = jobs.get(t.key);
          return json(res, 200, { lines: (l?.lines ?? []).filter((x) => x.n > since), last: l?.seq ?? 0, running: !!j && j.exitCode === null, reset: since > (l?.seq ?? 0) });
        }
        if (what === 'summary' && method === 'GET') return json(res, 200, summarize(t));
        if (what === 'routes' && method === 'GET') return json(res, 200, arg ? routeDetail(t, decodeURIComponent(arg)) : routesPage(t, url.searchParams));
        if (what === 'session' && method === 'POST') {
          const b = await readBody(req);
          let st: any = b.state;
          if (typeof st === 'string') { try { st = JSON.parse(st); } catch { throw new HttpError(400, 'Not valid JSON'); } }
          if (!st || typeof st !== 'object' || !Array.isArray(st.cookies) || (st.origins !== undefined && !Array.isArray(st.origins))) throw new HttpError(400, 'Not a Playwright storage-state file (needs a "cookies" array)');
          assertIdle(t);
          const f = pathsOf(t).storage;
          fs.mkdirSync(path.dirname(f), { recursive: true });
          fs.writeFileSync(f, JSON.stringify({ cookies: st.cookies, origins: st.origins ?? [] }), { mode: 0o600 });
          statsCache.delete(t.key);
          return json(res, 200, { ok: true, cookies: st.cookies.length });
        }
        if (what === 'remote') {
          if (arg === 'frame' && method === 'GET') {
            const f = await remote.frame(t.key);
            res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'no-store', 'x-url': encodeURIComponent(f.url) });
            return void res.end(f.jpeg);
          }
          if (method !== 'POST') throw new HttpError(405, 'POST required');
          if (arg === 'start') { assertIdle(t); if (t.panel.siteType === 'public') throw new HttpError(400, 'Public panel – no login needed'); return json(res, 200, { ok: true, ...(await wrap2(() => remote.start(t.key, pathsOf(t).cfg))) }); }
          if (arg === 'event') { const eb = await readBody(req); await wrap2(() => remote.event(t.key, eb)); return json(res, 200, { ok: true }); }
          if (arg === 'save') { const r = await wrap2(() => remote.save(t.key, pathsOf(t).storage)); statsCache.delete(t.key); return json(res, 200, { ok: true, ...r }); }
          if (arg === 'stop') { await remote.stop(t.key); return json(res, 200, { ok: true }); }
          throw new HttpError(404, 'not found');
        }
        if (what === 'archive' && method === 'POST') return json(res, 200, { ok: true, ...archive(t) });
        if (what === 'archives' && method === 'GET') return json(res, 200, listArchives(t));
        if (what === 'archives' && method === 'DELETE' && arg) {
          if (!/^\d{8}-\d{6}x*$/.test(arg)) throw new HttpError(400, 'bad archive id');
          fs.rmSync(path.join(pathsOf(t).archiveDir, arg), { recursive: true, force: true });
          return json(res, 200, { ok: true });
        }
        if (what === 'clear' && method === 'POST') { const b = await readBody(req); clearData(t, !!b.login); return json(res, 200, { ok: true }); }
      }
      throw new HttpError(404, 'not found');
    } catch (e) {
      const he = e instanceof HttpError ? e : new HttpError(500, String((e as Error).message ?? e));
      json(res, he.status, { ok: false, error: he.message });
    }
  });

  const shutdown = () => { void remote.stopAll(); for (const j of jobs.values()) if (j.exitCode === null) j.proc?.kill('SIGINT'); };
  return { server, port, shutdown, jobs };
}

/* ------------------------------------------------------------------ main */
if (require.main === module) {
  const { server, port, shutdown } = createDashboard(process.cwd());
  server.listen(port, process.env.WX_UI_HOST ?? '127.0.0.1', () => {
    const u = `http://127.0.0.1:${port}`;
    console.log(`Dashboard running at ${u}  (Ctrl+C to quit)`);
    if (process.env.NO_OPEN !== '1') {
      const [cmd, args] = process.platform === 'darwin' ? ['open', [u]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', u]] : ['xdg-open', [u]];
      try { spawn(cmd, args as string[], { stdio: 'ignore', detached: true }).on('error', () => undefined).unref(); } catch { /* ignore */ }
    }
  });
  process.on('SIGINT', () => { shutdown(); setTimeout(() => process.exit(0), 500); });
  process.on('SIGTERM', () => { shutdown(); setTimeout(() => process.exit(0), 500); });
}
