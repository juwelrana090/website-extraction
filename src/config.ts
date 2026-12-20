import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

const Viewport = z.object({ width: z.number().int().positive(), height: z.number().int().positive() });

export const DEFAULT_DENY_LABELS = [
  '\\b(delete|remove|discard|destroy|purge|drop|terminate|revoke|cancel\\s+(order|payment|request))\\b',
  '\\b(approve|reject|decline|authori[sz]e|verify|certify|finali[sz]e|publish|release|post|disburse|settle)\\b',
  '\\b(submit|save|send|pay|transfer|confirm|apply|update|create|add\\s+new|import|upload|sync|reset|assign|grant|deactivate|activate|lock|unlock)\\b',
  '\\b(log\\s?out|sign\\s?out|logout|signout)\\b',
  '\\b(permission|role\\s+assign)\\b',
];

export const DEFAULT_EXCLUDE_URLS = [
  // Logout/session-ending URLs on ANY stack (php, aspx, jsp, do, action, cgi, no extension, camelCase, prefixed/suffixed...):
  // /logout.php /Account/LogOff /user/sign_out /doLogout /auth/logout-all /signout-callback /cp/logout.do ...
  '(log|sign)[-_ ]?(out|off)',
  // session-ending path segments: /exit /disconnect /end-session /session/destroy /invalidate
  '/(exit|disconnect|end[-_]?session|session/(destroy|delete|end)|invalidate|deauth(enticate)?|revoke[-_]?session)(\\.[a-z0-9]+)?(/|$|\\?|#)',
  // impersonation / switch-user links swap the saved session for another account (e.g. Plesk "Log In as Customer", /impersonate/5)
  '/(impersonate|login[-_]?as|switch[-_]?user|su-login)(\\.[a-z0-9]+)?(/|$|\\?|#)',
  '/(delete|remove|approve|reject|publish|finali[sz]e|submit|pay|send|destroy)(/|$|\\?)',
  '\\.(pdf|zip|rar|7z|xlsx?|docx?|pptx?|csv|exe|msi|dmg|apk|mp4|mp3|iso)(\\?|$)',
];

export const ConfigSchema = z.object({
  projectName: z.string().regex(/^[A-Za-z0-9._-]+$/, 'letters, digits, . _ - only').default('web-app'),
  baseUrl: z.string().url(),
  startPaths: z.array(z.string()).min(1).default(['/']),
  allowedOrigins: z.array(z.string().url()).default([]),
  /** 'authenticated' = login required (you log in manually, session saved). 'public' = no login: anonymous crawl, no session used or saved. */
  siteType: z.enum(['authenticated', 'public']).default('authenticated'),
  auth: z.object({
    mode: z.enum(['persistent', 'cdp']).default('persistent'),
    storageStatePath: z.string().default('auth/storage-state.json'),
    cdpUrl: z.string().default('http://127.0.0.1:9222'),
    loginUrlPatterns: z.array(z.string()).default(['/login', '/signin', '/sign-in', '/sso']),
    loginFormSelector: z.string().default('input[type=password]'),
    loggedInSelector: z.string().nullable().default(null),
  }).prefault({}),
  browser: z.object({
    headless: z.boolean().default(true),
    channel: z.enum(['chromium', 'chrome', 'msedge']).default('chromium'),
    slowMo: z.number().int().min(0).default(0),
  }).prefault({}),
  viewports: z.object({
    desktop: Viewport.default({ width: 1920, height: 1080 }),
    tablet: Viewport.default({ width: 768, height: 1024 }),
    mobile: Viewport.default({ width: 390, height: 844 }),
  }).prefault({}),
  crawl: z.object({
    maxDepth: z.number().int().min(0).default(6),
    maxRoutes: z.number().int().min(1).default(300),
    navigationTimeoutMs: z.number().int().min(1000).default(45000),
    requestTimeoutMs: z.number().int().min(1000).default(30000),
    routeTimeoutMs: z.number().int().min(5000).default(240000),
    retries: z.number().int().min(0).max(10).default(2),
    concurrency: z.number().int().min(1).max(8).default(1),
    settleMs: z.number().int().min(0).default(800),
    observeMs: z.number().int().min(0).default(6000),
    includePatterns: z.array(z.string()).default([]),
    excludePatterns: z.array(z.string()).default([]),
    ignoreQueryParams: z.array(z.string()).default(['utm_source', 'utm_medium', 'utm_campaign', '_ts', 'timestamp', 'nocache']),
    maxPerPattern: z.number().int().min(1).default(5),
    probeNavigation: z.boolean().default(true),
    probeContentClickables: z.boolean().default(true),
    maxClickProbesPerRoute: z.number().int().min(0).default(40),
  }).prefault({}),
  screenshots: z.object({
    enabled: z.boolean().default(true),
    viewports: z.array(z.enum(['desktop', 'tablet', 'mobile'])).default(['desktop', 'tablet', 'mobile']),
    fullPage: z.boolean().default(true),
    expandScrollContainers: z.boolean().default(true),
    stateScreenshots: z.boolean().default(true),
    maskSelectors: z.array(z.string()).default(['input[type=password]']),
  }).prefault({}),
  interactions: z.object({
    enabled: z.boolean().default(true),
    maxPerRoute: z.number().int().min(0).default(30),
    allowedKinds: z.array(z.enum(['tab', 'accordion', 'dropdown', 'modal-opener', 'pagination', 'sort', 'panel-toggle'])).default(['tab', 'accordion', 'dropdown', 'modal-opener', 'pagination', 'sort', 'panel-toggle']),
    denyLabelPatterns: z.array(z.string()).default(DEFAULT_DENY_LABELS),
    openerLabelPatterns: z.array(z.string()).default(['\\b(view|details?|detail|info|information|more|open|show|preview|filter|filters|search|columns?|advanced|options|help|history|comments?|attachments?)\\b']),
    blockMutatingRequests: z.boolean().default(true),
  }).prefault({}),
  network: z.object({
    enabled: z.boolean().default(true),
    maxBodyBytes: z.number().int().min(0).default(200000),
    maxSamplesPerEndpoint: z.number().int().min(1).default(3),
    maxStoredRequests: z.number().int().min(100).default(20000),
    ignoreHosts: z.array(z.string()).default(['google-analytics.com', 'googletagmanager.com', 'doubleclick.net']),
  }).prefault({}),
  assets: z.object({
    enabled: z.boolean().default(true),
    maxBytes: z.number().int().min(1024).default(10 * 1024 * 1024),
    allowedHosts: z.array(z.string()).default([]),
  }).prefault({}),
  dom: z.object({
    maxNodes: z.number().int().min(100).default(6000),
    maxDepth: z.number().int().min(5).default(40),
    tableSampleRows: z.number().int().min(0).default(0),
  }).prefault({}),
  redaction: z.object({
    sensitiveKeyPatterns: z.array(z.string()).default(['pass(word|wd)?', 'secret', 'token', 'authorization', 'cookie', 'session', 'api[-_]?key', 'otp', 'cvv', 'ssn', 'csrf']),
    sensitiveHeaders: z.array(z.string()).default(['authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'x-csrf-token', 'x-xsrf-token', 'x-api-key']),
    valuePatterns: z.array(z.string()).default([]),
    redactEmails: z.boolean().default(false),
    redactCardNumbers: z.boolean().default(true),
    replacement: z.string().default('[REDACTED]'),
  }).prefault({}),
  export: z.object({ includeHar: z.boolean().default(true) }).prefault({}),
  paths: z.object({
    outputRoot: z.string().default('exports'),
    database: z.string().default('database/extraction.sqlite'),
    logDir: z.string().default('logs'),
  }).prefault({}),
});

export type Config = z.infer<typeof ConfigSchema>;

export interface ResolvedConfig extends Config {
  rootDir: string;
  abs: { storageState: string; database: string; exportDir: string; outputRoot: string; logDir: string };
}

export function deepMerge<T>(base: T, over: unknown): T {
  if (over === null || over === undefined) return base;
  if (Array.isArray(base) || typeof base !== 'object' || base === null || typeof over !== 'object' || Array.isArray(over)) {
    return over as T;
  }
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(over as Record<string, unknown>)) {
    out[k] = k in out ? deepMerge(out[k], v) : v;
  }
  return out as T;
}

function readJson(file: string): unknown {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function resolveConfig(raw: unknown, rootDir: string): ResolvedConfig {
  const parsed = ConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`).join('\n');
    throw new Error(`Invalid configuration:\n${msg}`);
  }
  const cfg = parsed.data;
  const outputRoot = path.resolve(rootDir, cfg.paths.outputRoot);
  return {
    ...cfg,
    rootDir,
    abs: {
      storageState: path.resolve(rootDir, cfg.auth.storageStatePath),
      database: path.resolve(rootDir, cfg.paths.database),
      outputRoot,
      exportDir: path.join(outputRoot, cfg.projectName),
      logDir: path.resolve(rootDir, cfg.paths.logDir),
    },
  };
}

/** Minimal .env loader (KEY=VALUE, # comments, optional quotes). Never overrides variables already set in the shell. */
export function loadDotEnv(rootDir: string, env: NodeJS.ProcessEnv = process.env): void {
  const file = path.join(rootDir, '.env');
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m || m[0].trimStart().startsWith('#')) continue;
    let v = m[2];
    if (/^(['"]).*\1$/.test(v)) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, '');
    if (env[m[1]] === undefined) env[m[1]] = v;
  }
}

export function parseSiteType(v: string): 'authenticated' | 'public' {
  const s = v.trim().toLowerCase();
  if (['public', 'unauthenticated', 'anonymous', 'anon', 'guest', 'open'].includes(s)) return 'public';
  if (['authenticated', 'private', 'auth', 'login', 'protected'].includes(s)) return 'authenticated';
  throw new Error(`Invalid site type "${v}" – use "authenticated" or "public"`);
}

const list = (s: string): string[] => s.split(',').map((x) => x.trim()).filter(Boolean);
const bool = (s: string): boolean => /^(1|true|yes|on)$/i.test(s.trim());

/**
 * Apply environment overrides on top of the file config.
 *
 * Profiles (e.g. a customer portal and an admin portal of the same product):
 *   WX_PROFILE=customer  → reads WX_CUSTOMER_BASE_URL / WX_CUSTOMER_START_PATHS
 *   WX_PROFILE=admin     → reads WX_ADMIN_BASE_URL    / WX_ADMIN_START_PATHS
 * Each profile gets its own project name, saved login and database so the two roles never mix.
 * Generic overrides (WX_BASE_URL, WX_START_PATHS, WX_PROJECT_NAME, …) are applied last and win.
 */
export function applyEnv(raw: any, env: NodeJS.ProcessEnv = process.env): any {
  const out = deepMerge({}, raw) as any;
  out.auth ??= {}; out.crawl ??= {}; out.browser ??= {}; out.paths ??= {}; out.interactions ??= {};
  const set = (k: string): string | undefined => (env[k] && env[k]!.trim() !== '' ? env[k]!.trim() : undefined);

  const profile = set('WX_PROFILE')?.toLowerCase();
  if (profile) {
    if (!/^[a-z0-9_-]+$/.test(profile)) throw new Error(`WX_PROFILE "${profile}" must be letters, digits, - or _`);
    const P = profile.toUpperCase().replace(/-/g, '_');
    const base = set(`WX_${P}_BASE_URL`);
    if (!base) throw new Error(`WX_PROFILE=${profile} but WX_${P}_BASE_URL is not set (put it in .env)`);
    out.baseUrl = base;
    out.startPaths = list(set(`WX_${P}_START_PATHS`) ?? '/');
    const name = set(`WX_${P}_PROJECT_NAME`) ?? `${raw.projectName ?? 'web-app'}-${profile}`;
    out.projectName = name;
    out.auth.storageStatePath = `auth/storage-state.${name}.json`;
    out.paths.database = `database/${name}.sqlite`;
    const st = set(`WX_${P}_SITE_TYPE`); if (st) out.siteType = parseSiteType(st);
    const lp = set(`WX_${P}_LOGIN_URL_PATTERNS`); if (lp) out.auth.loginUrlPatterns = list(lp);
  }

  const m: Array<[string, (v: string) => void]> = [
    ['WX_BASE_URL', (v) => { out.baseUrl = v; }],
    ['WX_START_PATHS', (v) => { out.startPaths = list(v); }],
    ['WX_SITE_TYPE', (v) => { out.siteType = parseSiteType(v); }],
    ['WX_PROJECT_NAME', (v) => { out.projectName = v; }],
    ['WX_ALLOWED_ORIGINS', (v) => { out.allowedOrigins = list(v); }],
    ['WX_AUTH_MODE', (v) => { out.auth.mode = v; }],
    ['WX_CDP_URL', (v) => { out.auth.cdpUrl = v; }],
    ['WX_STORAGE_STATE', (v) => { out.auth.storageStatePath = v; }],
    ['WX_LOGIN_URL_PATTERNS', (v) => { out.auth.loginUrlPatterns = list(v); }],
    ['WX_HEADLESS', (v) => { out.browser.headless = bool(v); }],
    ['WX_MAX_ROUTES', (v) => { out.crawl.maxRoutes = Number(v); }],
    ['WX_MAX_DEPTH', (v) => { out.crawl.maxDepth = Number(v); }],
    ['WX_INCLUDE_PATTERNS', (v) => { out.crawl.includePatterns = list(v); }],
    ['WX_EXCLUDE_PATTERNS', (v) => { out.crawl.excludePatterns = [...(out.crawl.excludePatterns ?? []), ...list(v)]; }],
    ['WX_DENY_LABELS', (v) => { out.interactions.denyLabelPatterns = [...(out.interactions.denyLabelPatterns ?? DEFAULT_DENY_LABELS), ...list(v)]; }],
    ['WX_DATABASE', (v) => { out.paths.database = v; }],
    ['WX_OUTPUT_ROOT', (v) => { out.paths.outputRoot = v; }],
  ];
  for (const [k, fn] of m) { const v = set(k); if (v !== undefined) fn(v); }
  return out;
}

/** Load config: default.config.json (or --config), + optional config/local.config.json override + .env/env overrides + redaction.config.json */
export function loadConfig(configPath?: string, rootDir = process.cwd(), extraEnv?: Record<string, string>): ResolvedConfig {
  const file = path.resolve(rootDir, configPath ?? 'config/default.config.json');
  if (!fs.existsSync(file)) throw new Error(`Config file not found: ${file}`);
  let raw: any = readJson(file);
  const local = path.resolve(rootDir, 'config/local.config.json');
  if (!configPath && fs.existsSync(local)) raw = deepMerge(raw, readJson(local));
  loadDotEnv(rootDir);
  raw = applyEnv(raw, extraEnv ? { ...process.env, ...extraEnv } : process.env);
  const redactionFile = path.resolve(rootDir, 'config/redaction.config.json');
  if (fs.existsSync(redactionFile)) raw.redaction = deepMerge(readJson(redactionFile) as object, raw.redaction ?? {});
  return resolveConfig(raw, rootDir);
}
