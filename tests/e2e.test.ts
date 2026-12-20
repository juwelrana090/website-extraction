import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { startMockApp, TOKEN, type MockApp } from './mock/server';
import { makeEnv, type TestEnv } from './helpers/env';
import { Extractor, type RunOptions } from '../src/crawler/extractor';
import { runExport, scanForSecrets } from '../src/exporters/exporter';
import { generateAll } from '../src/documentation/generate';
import { listFilesRecursive, sha256 } from '../src/utils/fsutil';

const MODS: RunOptions['modules'] = { screenshots: true, network: true, assets: true, dom: true, interactions: true };
const read = (p: string) => JSON.parse(fs.readFileSync(p, 'utf8'));

let app: MockApp;
let env: TestEnv;
let ex: Extractor;
let summary: Awaited<ReturnType<Extractor['run']>>;

beforeAll(async () => {
  app = await startMockApp();
  env = makeEnv(app.url);
  ex = new Extractor(env.cfg);
  summary = await ex.run({ resume: false, modules: MODS, interactive: false });
}, 180000);

afterAll(async () => {
  try { ex.db.db.close(); } catch { /* */ }
  await app.close();
  env.cleanup();
});

describe('full extraction against mock app', () => {
  it('completes and discovers click-only sidebar routes, tiles and nested menus', () => {
    expect(summary.status).toBe('completed');
    const paths = ex.db.allRoutes().map((r) => r.pathname);
    expect(paths).toEqual(expect.arrayContaining(['/app/home', '/app/customers', '/app/reports', '/app/settings/profile']));
  });

  it('dedupes routes', () => {
    const urls = ex.db.allRoutes().map((r) => r.url);
    expect(new Set(urls).size).toBe(urls.length);
  });

  it('never executes destructive or mutating actions', () => {
    expect(app.stats.deleteCalls).toBe(0);
    expect(app.stats.saveCalls).toBe(0);
    expect(app.stats.mutations).toEqual([]);
  });

  it('captures screenshots in all three viewports and dedupes', () => {
    const r = ex.db.allRoutes().find((x) => x.pathname === '/app/customers')!;
    const shots = ex.db.screenshotsFor(r.id);
    const vps = new Set(shots.map((s) => s.viewport));
    expect(vps).toEqual(new Set(['desktop', 'tablet', 'mobile']));
    const d = shots.find((s) => s.viewport === 'desktop')!;
    expect(d.width).toBe(1920);
    const file = path.join(env.cfg.abs.exportDir, 'routes', r.id, d.filename);
    expect(fs.existsSync(file)).toBe(true);
    expect(fs.statSync(file).size).toBeGreaterThan(1000);
  });

  it('extracts DOM, tables and forms (documented, not submitted)', () => {
    const cust = ex.db.allRoutes().find((x) => x.pathname === '/app/customers')!;
    const dom = read(path.join(env.cfg.abs.exportDir, 'routes', cust.id, 'dom.json'));
    expect(dom.tables.length).toBeGreaterThan(0);
    expect(dom.tables[0].headers).toEqual(expect.arrayContaining(['Name', 'Balance']));
    expect(fs.existsSync(path.join(env.cfg.abs.exportDir, 'routes', cust.id, 'dom.html'))).toBe(true);
    const prof = ex.db.allRoutes().find((x) => x.pathname === '/app/settings/profile')!;
    const forms = read(path.join(env.cfg.abs.exportDir, 'routes', prof.id, 'forms.json')).forms;
    expect(forms.length).toBeGreaterThan(0);
    const names = forms.flatMap((f: any) => f.fields.map((x: any) => x.name));
    expect(names).toEqual(expect.arrayContaining(['fullName', 'email']));
  });

  it('records API endpoints with normalized paths, schemas and redacted secrets', () => {
    const eps = ex.db.allEndpoints<any>();
    const cust = eps.find((e) => e.method === 'GET' && e.path === '/api/customers');
    expect(cust).toBeTruthy();
    expect(cust.flags).toEqual(expect.arrayContaining(['pagination', 'search']));
    const blob = JSON.stringify(eps);
    expect(blob).not.toContain(TOKEN);
    expect(blob).not.toContain('abc123supersecret');
  });

  it('records UI-state interactions (tab / modal) without clicking denied buttons', () => {
    const cust = ex.db.allRoutes().find((x) => x.pathname === '/app/customers')!;
    const inter = read(path.join(env.cfg.abs.exportDir, 'routes', cust.id, 'interactions.json'));
    expect(inter.interactions.length).toBeGreaterThan(0);
    const blockedNames = inter.blockedControls.map((c: any) => c.name.toLowerCase()).join('|');
    expect(blockedNames).toMatch(/delete/);
    expect(blockedNames).toMatch(/approve/);
  });

  it('dedupes identical assets by content hash', () => {
    const a = ex.db.allAssets().filter((x) => x.status === 'downloaded' && x.category !== 'js');
    const svgs = a.filter((x) => x.url.endsWith('.svg'));
    expect(svgs.length).toBeGreaterThanOrEqual(2);
    expect(new Set(svgs.map((s) => s.filename)).size).toBe(1);
  });

  it('generates docs, application specification and a secret-free zip export', async () => {
    const { files } = generateAll(env.cfg, ex.db, { mobile: true });
    for (const f of ['application-specification', 'component-inventory', 'navigation-map', 'api-integration-map']) {
      expect(fs.existsSync(path.join(env.cfg.abs.exportDir, 'documentation', `${f}.md`))).toBe(true);
    }
    expect(files.some((f) => f.startsWith('documentation/screen-specifications/'))).toBe(true);
    const res = await runExport(env.cfg, ex.db, { format: 'zip', mobile: true });
    expect(res.findings).toEqual([]);
    expect(res.zip && fs.existsSync(res.zip)).toBe(true);
    for (const f of listFilesRecursive(env.cfg.abs.exportDir)) {
      if (/\.(json|md|html|har)$/.test(f)) expect(fs.readFileSync(f, 'utf8')).not.toContain(TOKEN);
    }
    expect(fs.existsSync(path.join(env.cfg.abs.exportDir, 'network', 'network.har'))).toBe(true);
  });

  it('export scanner flags a planted secret and aborts', async () => {
    const planted = path.join(env.cfg.abs.exportDir, 'documentation', 'leak.md');
    fs.writeFileSync(planted, `oops ${TOKEN}`);
    try {
      expect(scanForSecrets(env.cfg, env.cfg.abs.exportDir).some((f) => f.file.endsWith('leak.md'))).toBe(true);
      const r = await runExport(env.cfg, ex.db, { format: 'zip' });
      expect(r.findings.length).toBeGreaterThan(0);
    } finally { fs.rmSync(planted); }
  });

  it('detects metadata-driven fields, polling and writes the English blueprint', () => {
    generateAll(env.cfg, ex.db, { mobile: true });
    const root = env.cfg.abs.exportDir;
    const ins = JSON.parse(fs.readFileSync(path.join(root, 'insights.json'), 'utf8'));
    expect(ins.dynamicFieldSources.some((d: { endpoint: string; fieldCount: number }) => d.endpoint.includes('/api/meta/customer-form') && d.fieldCount === 3)).toBe(true);
    expect(ins.liveUpdates.polling.some((p: { endpoint: string }) => p.endpoint.includes('/api/notifications'))).toBe(true);
    const md = fs.readFileSync(path.join(root, 'APP_BLUEPRINT.md'), 'utf8');
    expect(md).toContain('Route inventory');
    expect(md).toContain('/api/notifications');
    expect(md).not.toContain(TOKEN);
    const ai = fs.readFileSync(path.join(root, 'AI_README.md'), 'utf8');
    expect(ai).toContain('How to use it');
    expect(ai).not.toContain(TOKEN);
    const bp = JSON.parse(fs.readFileSync(path.join(root, 'blueprint.json'), 'utf8'));
    expect(bp.screens.length).toBe(ex.db.routeCounts().done ?? bp.screens.length);
    expect(bp.endpoints.length).toBeGreaterThan(0);
  });

  it('storage state is not part of the export tree', () => {
    expect(listFilesRecursive(env.cfg.abs.exportDir).some((f) => /storage-state/.test(f))).toBe(false);
    expect(sha256('x')).toHaveLength(64);
  });
});

describe('auth expiry and resume', () => {
  it('pauses with auth-required on expiry, then resumes to completion', async () => {
    const a = await startMockApp();
    const e = makeEnv(a.url, { crawl: { observeMs: 0 } });
    const x = new Extractor(e.cfg);
    try {
      a.expire();
      const s1 = await x.run({ resume: false, modules: { ...MODS, screenshots: false, assets: false }, interactive: false });
      expect(s1.status).toBe('auth-required');
      a.restore();
      const s2 = await x.run({ resume: true, modules: { ...MODS, screenshots: false, assets: false }, interactive: false });
      expect(s2.status).toBe('completed');
      expect(x.db.allRoutes().length).toBeGreaterThanOrEqual(4);
    } finally { x.db.db.close(); await a.close(); e.cleanup(); }
  });

  it('resumes after being interrupted and does not re-process finished routes', async () => {
    const a = await startMockApp();
    const e = makeEnv(a.url, { crawl: { observeMs: 0 } });
    const x = new Extractor(e.cfg);
    try {
      const m = { ...MODS, screenshots: false, assets: false, interactions: false };
      const s1 = await x.run({ resume: false, modules: m, interactive: false, stopAfterRoutes: 1 });
      expect(s1.status).toBe('interrupted');
      const doneBefore = x.db.routeCounts().done ?? 0;
      expect(doneBefore).toBeGreaterThanOrEqual(1);
      const s2 = await x.run({ resume: true, modules: m, interactive: false });
      expect(s2.status).toBe('completed');
      expect(s2.routesProcessedThisRun).toBeGreaterThan(0);
      expect(x.db.routeCounts().pending ?? 0).toBe(0);
      expect(x.db.allRoutes().length).toBeGreaterThanOrEqual(4);
    } finally { x.db.db.close(); await a.close(); e.cleanup(); }
  });
});

describe('siteType=public', () => {
  it('ignores the saved login and never pauses for authentication; login walls are recorded as failed routes', async () => {
    const a = await startMockApp();
    const e = makeEnv(a.url, { siteType: 'public', crawl: { observeMs: 0, retries: 0 } });
    const x = new Extractor(e.cfg);
    try {
      expect(fs.existsSync(e.cfg.abs.storageState)).toBe(true); // a valid session exists on disk…
      const s = await x.run({ resume: false, modules: { ...MODS, screenshots: false, assets: false }, interactive: false });
      expect(s.status).not.toBe('auth-required'); // …but public mode must not use it nor pause
      const r = x.db.allRoutes().find((q) => q.pathname === '/app/home')!;
      expect(r.status).toBe('failed');
      expect(r.error ?? '').toMatch(/login wall/);
    } finally { x.db.db.close(); await a.close(); e.cleanup(); }
  }, 120000);
});
