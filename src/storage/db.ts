import Database from 'better-sqlite3';
import path from 'node:path';
import { ensureDir } from '../utils/fsutil';

export type RouteStatus = 'pending' | 'in_progress' | 'done' | 'failed' | 'skipped';

export interface RouteRow {
  id: string;
  url: string;
  pathname: string;
  query: string;
  title: string | null;
  label: string | null;
  parent_id: string | null;
  depth: number;
  source: string;
  discovered_at: string;
  status: RouteStatus;
  http_status: number | null;
  auth_required: number;
  redirected_to: string | null;
  error: string | null;
  attempts: number;
  extracted_at: string | null;
  updated_at: string;
}

export interface RequestRow {
  id: number;
  route_id: string | null;
  state: string | null;
  method: string;
  url: string;
  resource_type: string;
  status: number | null;
  content_type: string | null;
  duration_ms: number | null;
  ts: string;
  kind: string;
  req_headers: string | null;
  req_body: string | null;
  res_headers: string | null;
  res_body: string | null;
  blocked: number;
}

export class Store {
  readonly db: Database.Database;

  constructor(file: string) {
    ensureDir(path.dirname(file));
    this.db = new Database(file);
    this.db.pragma('journal_mode = WAL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS routes (
        id TEXT PRIMARY KEY, url TEXT UNIQUE NOT NULL, pathname TEXT NOT NULL, query TEXT NOT NULL DEFAULT '',
        title TEXT, label TEXT, parent_id TEXT, depth INTEGER NOT NULL DEFAULT 0, source TEXT NOT NULL,
        discovered_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', http_status INTEGER,
        auth_required INTEGER NOT NULL DEFAULT 1, redirected_to TEXT, error TEXT, attempts INTEGER NOT NULL DEFAULT 0,
        extracted_at TEXT, updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_routes_status ON routes(status, depth);
      CREATE TABLE IF NOT EXISTS screenshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT, route_id TEXT NOT NULL, viewport TEXT NOT NULL, width INTEGER, height INTEGER,
        state TEXT NOT NULL, kind TEXT NOT NULL, filename TEXT NOT NULL, sha256 TEXT NOT NULL, ts TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS assets (
        url TEXT PRIMARY KEY, sha256 TEXT, filename TEXT, ext TEXT, mime TEXT, size INTEGER,
        status TEXT NOT NULL, error TEXT, routes TEXT NOT NULL DEFAULT '[]', category TEXT, source_map TEXT
      );
      CREATE TABLE IF NOT EXISTS endpoints (key TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT, route_id TEXT, state TEXT, method TEXT NOT NULL, url TEXT NOT NULL,
        resource_type TEXT NOT NULL, status INTEGER, content_type TEXT, duration_ms INTEGER, ts TEXT NOT NULL,
        kind TEXT NOT NULL, req_headers TEXT, req_body TEXT, res_headers TEXT, res_body TEXT, blocked INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_requests_route ON requests(route_id);
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
  }

  close(): void { this.db.close(); }

  // ---- meta
  getMeta(key: string): string | undefined {
    return (this.db.prepare('SELECT value FROM meta WHERE key=?').get(key) as { value: string } | undefined)?.value;
  }
  setMeta(key: string, value: string): void {
    this.db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value);
  }

  // ---- routes
  getRoute(id: string): RouteRow | undefined {
    return this.db.prepare('SELECT * FROM routes WHERE id=?').get(id) as RouteRow | undefined;
  }
  getRouteByUrl(url: string): RouteRow | undefined {
    return this.db.prepare('SELECT * FROM routes WHERE url=?').get(url) as RouteRow | undefined;
  }
  countRoutes(): number {
    return (this.db.prepare('SELECT COUNT(*) c FROM routes').get() as { c: number }).c;
  }
  /** Returns true if inserted (false when duplicate). */
  insertRoute(r: { id: string; url: string; pathname: string; query: string; label?: string | null; parentId?: string | null; depth: number; source: string; authRequired?: boolean }): boolean {
    const now = new Date().toISOString();
    const res = this.db.prepare(
      `INSERT OR IGNORE INTO routes(id,url,pathname,query,label,parent_id,depth,source,discovered_at,status,auth_required,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?, 'pending', ?, ?)`,
    ).run(r.id, r.url, r.pathname, r.query, r.label ?? null, r.parentId ?? null, r.depth, r.source, now, r.authRequired === false ? 0 : 1, now);
    return res.changes > 0;
  }
  updateRoute(id: string, patch: Partial<Omit<RouteRow, 'id'>>): void {
    const keys = Object.keys(patch);
    if (!keys.length) return;
    const sets = keys.map((k) => `${k}=@${k}`).join(',');
    this.db.prepare(`UPDATE routes SET ${sets}, updated_at=@__now WHERE id=@__id`).run({ ...patch, __now: new Date().toISOString(), __id: id });
  }
  /** Atomically claim the next pending route (shallowest first). */
  claimNext(): RouteRow | undefined {
    const tx = this.db.transaction(() => {
      const row = this.db.prepare(`SELECT * FROM routes WHERE status='pending' ORDER BY depth ASC, discovered_at ASC, rowid ASC LIMIT 1`).get() as RouteRow | undefined;
      if (row) this.updateRoute(row.id, { status: 'in_progress', attempts: row.attempts + 1 });
      return row;
    });
    return tx();
  }
  resetInProgress(): number {
    return this.db.prepare(`UPDATE routes SET status='pending' WHERE status='in_progress'`).run().changes;
  }
  /** Routes found by `discover` (no extraction yet) become pending again for a full `extract`. */
  requeueRoutesWithoutRequests(): number {
    return this.db.prepare(`UPDATE routes SET status='pending', extracted_at=NULL WHERE status='done' AND id NOT IN (SELECT DISTINCT route_id FROM requests WHERE route_id IS NOT NULL)`).run().changes;
  }
  requeueAllDone(): number {
    return this.db.prepare(`UPDATE routes SET status='pending' WHERE status='done'`).run().changes;
  }
  requeueDiscoveredOnly(): number {
    return this.db.prepare(`UPDATE routes SET status='pending' WHERE status='done' AND extracted_at IS NULL`).run().changes;
  }
  countRequestsForState(routeId: string, state: string): { total: number; blocked: number } {
    const r = this.db.prepare(`SELECT COUNT(*) total, COALESCE(SUM(blocked),0) blocked FROM requests WHERE route_id=? AND state=?`).get(routeId, state) as { total: number; blocked: number };
    return r;
  }
  resetFailed(): number {
    return this.db.prepare(`UPDATE routes SET status='pending', error=NULL WHERE status='failed'`).run().changes;
  }
  allRoutes(): RouteRow[] {
    return this.db.prepare('SELECT * FROM routes ORDER BY depth, discovered_at, rowid').all() as RouteRow[];
  }
  routeCounts(): Record<string, number> {
    const rows = this.db.prepare('SELECT status, COUNT(*) c FROM routes GROUP BY status').all() as Array<{ status: string; c: number }>;
    const out: Record<string, number> = { pending: 0, in_progress: 0, done: 0, failed: 0, skipped: 0 };
    for (const r of rows) out[r.status] = r.c;
    return out;
  }

  // ---- screenshots
  addScreenshot(s: { routeId: string; viewport: string; width: number; height: number; state: string; kind: string; filename: string; sha256: string }): void {
    this.db.prepare('INSERT INTO screenshots(route_id,viewport,width,height,state,kind,filename,sha256,ts) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(s.routeId, s.viewport, s.width, s.height, s.state, s.kind, s.filename, s.sha256, new Date().toISOString());
  }
  clearRouteScreenshots(routeId: string): void {
    this.db.prepare('DELETE FROM screenshots WHERE route_id=?').run(routeId);
  }
  screenshotsFor(routeId: string): Array<{ viewport: string; width: number; height: number; state: string; kind: string; filename: string; sha256: string; ts: string }> {
    return this.db.prepare('SELECT * FROM screenshots WHERE route_id=? ORDER BY id').all(routeId) as never;
  }
  screenshotCount(): number {
    return (this.db.prepare('SELECT COUNT(*) c FROM screenshots').get() as { c: number }).c;
  }

  // ---- requests / endpoints
  addRequest(r: Omit<RequestRow, 'id'>): void {
    this.db.prepare(
      `INSERT INTO requests(route_id,state,method,url,resource_type,status,content_type,duration_ms,ts,kind,req_headers,req_body,res_headers,res_body,blocked)
       VALUES(@route_id,@state,@method,@url,@resource_type,@status,@content_type,@duration_ms,@ts,@kind,@req_headers,@req_body,@res_headers,@res_body,@blocked)`,
    ).run(r);
  }
  requestCount(): number {
    return (this.db.prepare('SELECT COUNT(*) c FROM requests').get() as { c: number }).c;
  }
  requestsForRoute(routeId: string): RequestRow[] {
    return this.db.prepare('SELECT * FROM requests WHERE route_id=? ORDER BY id').all(routeId) as RequestRow[];
  }
  allRequests(): RequestRow[] {
    return this.db.prepare('SELECT * FROM requests ORDER BY id').all() as RequestRow[];
  }
  clearRouteRequests(routeId: string): void {
    this.db.prepare('DELETE FROM requests WHERE route_id=?').run(routeId);
  }
  upsertEndpoint(key: string, data: unknown): void {
    this.db.prepare('INSERT INTO endpoints(key,data) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET data=excluded.data').run(key, JSON.stringify(data));
  }
  getEndpoint<T>(key: string): T | undefined {
    const r = this.db.prepare('SELECT data FROM endpoints WHERE key=?').get(key) as { data: string } | undefined;
    return r ? (JSON.parse(r.data) as T) : undefined;
  }
  allEndpoints<T>(): T[] {
    return (this.db.prepare('SELECT data FROM endpoints ORDER BY key').all() as Array<{ data: string }>).map((r) => JSON.parse(r.data) as T);
  }
  endpointCount(): number {
    return (this.db.prepare('SELECT COUNT(*) c FROM endpoints').get() as { c: number }).c;
  }

  // ---- assets
  getAsset(url: string): { url: string; sha256: string | null; filename: string | null; status: string; routes: string } | undefined {
    return this.db.prepare('SELECT * FROM assets WHERE url=?').get(url) as never;
  }
  upsertAsset(a: { url: string; sha256?: string | null; filename?: string | null; ext?: string | null; mime?: string | null; size?: number | null; status: string; error?: string | null; routes: string[]; category?: string | null; sourceMap?: string | null }): void {
    this.db.prepare(
      `INSERT INTO assets(url,sha256,filename,ext,mime,size,status,error,routes,category,source_map)
       VALUES(?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(url) DO UPDATE SET sha256=excluded.sha256, filename=excluded.filename, ext=excluded.ext, mime=excluded.mime,
         size=excluded.size, status=excluded.status, error=excluded.error, routes=excluded.routes, category=excluded.category, source_map=excluded.source_map`,
    ).run(a.url, a.sha256 ?? null, a.filename ?? null, a.ext ?? null, a.mime ?? null, a.size ?? null, a.status, a.error ?? null, JSON.stringify(a.routes), a.category ?? null, a.sourceMap ?? null);
  }
  setAssetRoutes(url: string, routes: string[]): void {
    this.db.prepare('UPDATE assets SET routes=? WHERE url=?').run(JSON.stringify(routes), url);
  }
  allAssets(): Array<{ url: string; sha256: string | null; filename: string | null; ext: string | null; mime: string | null; size: number | null; status: string; error: string | null; routes: string; category: string | null; source_map: string | null }> {
    return this.db.prepare('SELECT * FROM assets ORDER BY url').all() as never;
  }
  assetCount(): number {
    return (this.db.prepare(`SELECT COUNT(*) c FROM assets WHERE status='downloaded'`).get() as { c: number }).c;
  }

  /** Wipe extraction data for a fresh (non-resume) run. */
  reset(): void {
    this.db.exec('DELETE FROM routes; DELETE FROM screenshots; DELETE FROM assets; DELETE FROM endpoints; DELETE FROM requests; DELETE FROM meta;');
  }
}
