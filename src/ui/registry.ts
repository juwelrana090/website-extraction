import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../config';

/**
 * Sites registry for the dashboard.
 * A *site* (one website) has one or more *panels* (e.g. "Admin", "Customer", "Public pages"). Every panel is an independent
 * extraction target: own saved login, own database and own exports/<project>/ folder, so roles never mix.
 */
export interface Panel {
  id: string;
  label: string;
  siteType: 'authenticated' | 'public';
  startPaths: string[];
  /** only when this panel lives on a different origin than the site (e.g. admin.example.com) */
  baseUrl?: string;
  loginUrlPatterns?: string[];
  maxRoutes?: number;
  maxDepth?: number;
  /** user-defined URL patterns (regex or plain text, case-insensitive) that are never opened/scraped */
  skipPatterns?: string[];
  /** legacy overrides (used to adopt data created before the dashboard had sites) */
  projectName?: string;
  databasePath?: string;
  storageStatePath?: string;
  createdAt: string;
}
export interface Site { id: string; name: string; baseUrl: string; notes?: string; createdAt: string; panels: Panel[] }
export interface Registry { version: 1; sites: Site[] }

export interface Target {
  key: string;            // == project name, unique
  site: Site;
  panel: Panel;
  baseUrl: string;
  project: string;
  databasePath: string;   // relative to root
  storageStatePath: string;
}

export const registryFile = (root: string) => path.join(root, 'data', 'sites.json');

export function slug(s: string, fallback = 'item'): string {
  const v = s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return v || fallback;
}

export function uniqueId(base: string, taken: Iterable<string>): string {
  const set = new Set(taken);
  if (!set.has(base)) return base;
  for (let i = 2; i < 1000; i++) if (!set.has(`${base}-${i}`)) return `${base}-${i}`;
  return `${base}-${Date.now()}`;
}

export function cleanBaseUrl(v: string): string {
  let u: URL;
  try { u = new URL(v.trim()); } catch { throw new Error(`Invalid URL: ${v}`); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('URL must start with http:// or https://');
  return u.origin + (u.pathname === '/' ? '' : u.pathname.replace(/\/$/, ''));
}

/** Accepts "/path", "path" or a full URL. A full URL on another origin returns that origin as `origin`. */
export function parseStartPath(input: string, siteBase: string): { path: string; origin?: string } {
  const t = input.trim();
  if (!t) throw new Error('Empty start path');
  if (/^https?:\/\//i.test(t)) {
    const u = new URL(t);
    const origin = u.origin !== new URL(siteBase).origin ? u.origin : undefined;
    return { path: (u.pathname || '/') + u.search + u.hash, origin };
  }
  return { path: t.startsWith('/') ? t : `/${t}` };
}

export function loadRegistry(root: string): Registry {
  const f = registryFile(root);
  if (fs.existsSync(f)) {
    try {
      const j = JSON.parse(fs.readFileSync(f, 'utf8')) as Registry;
      if (Array.isArray(j.sites)) return { version: 1, sites: j.sites };
    } catch { /* fall through to a clear error */ }
    throw new Error(`data/sites.json is not valid JSON – fix or delete it (${f})`);
  }
  return seedRegistry(root);
}

/** First start: adopt the project that is already configured in config/default.config.json so existing data is not orphaned. */
function seedRegistry(root: string): Registry {
  const reg: Registry = { version: 1, sites: [] };
  try {
    const c = loadConfig(undefined, root, { WX_PROFILE: '', WX_BASE_URL: '', WX_START_PATHS: '', WX_PROJECT_NAME: '' });
    const hasData = fs.existsSync(c.abs.database) || fs.existsSync(c.abs.exportDir);
    if (hasData || !/CHANGE-ME/.test(c.baseUrl)) {
      const now = new Date().toISOString();
      const rel = (p: string) => path.relative(root, p).split(path.sep).join('/');
      reg.sites.push({
        id: slug(c.projectName), name: c.projectName, baseUrl: cleanBaseUrl(c.baseUrl), createdAt: now,
        panels: [{
          id: 'main', label: 'Main', siteType: c.siteType, startPaths: c.startPaths, createdAt: now,
          projectName: c.projectName, databasePath: rel(c.abs.database), storageStatePath: rel(c.abs.storageState),
          loginUrlPatterns: c.auth.loginUrlPatterns,
        }],
      });
    }
  } catch { /* no usable default config – start empty */ }
  saveRegistry(root, reg);
  return reg;
}

export function saveRegistry(root: string, reg: Registry): void {
  const f = registryFile(root);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(reg, null, 2) + '\n');
  fs.renameSync(tmp, f);
}

export function targetOf(site: Site, panel: Panel): Target {
  const project = panel.projectName ?? `${site.id}-${panel.id}`;
  return {
    key: project, site, panel, project,
    baseUrl: panel.baseUrl ?? site.baseUrl,
    databasePath: panel.databasePath ?? `database/${project}.sqlite`,
    storageStatePath: panel.storageStatePath ?? `auth/storage-state.${project}.json`,
  };
}

export function allTargets(reg: Registry): Target[] {
  return reg.sites.flatMap((s) => s.panels.map((p) => targetOf(s, p)));
}

/** Environment passed to the CLI child process / loadConfig for one target (shell values beat .env). */
export function targetEnv(t: Target): Record<string, string> {
  const e: Record<string, string> = {
    WX_PROFILE: '',
    WX_BASE_URL: t.baseUrl,
    WX_START_PATHS: t.panel.startPaths.join(','),
    WX_PROJECT_NAME: t.project,
    WX_SITE_TYPE: t.panel.siteType,
    WX_STORAGE_STATE: t.storageStatePath,
    WX_DATABASE: t.databasePath,
  };
  if (t.panel.loginUrlPatterns?.length) e.WX_LOGIN_URL_PATTERNS = t.panel.loginUrlPatterns.join(',');
  if (t.panel.skipPatterns?.length) e.WX_EXCLUDE_PATTERNS = t.panel.skipPatterns.join(',');
  if (t.panel.maxRoutes) e.WX_MAX_ROUTES = String(t.panel.maxRoutes);
  if (t.panel.maxDepth !== undefined) e.WX_MAX_DEPTH = String(t.panel.maxDepth);
  return e;
}
