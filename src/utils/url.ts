import crypto from 'node:crypto';
import { slugify } from './fsutil';

export interface NormalizeOptions {
  ignoreQueryParams?: string[];
}

const DEFAULT_PORTS: Record<string, string> = { 'http:': '80', 'https:': '443' };

/**
 * Canonical form used for duplicate detection:
 * lowercase host, no default port, no trailing slash (except root), sorted query,
 * ignorable tracking params dropped, fragment dropped unless it is a hash-route (#/ or #!/).
 */
export function normalizeUrl(input: string, base?: string, opts: NormalizeOptions = {}): string | null {
  let u: URL;
  try { u = new URL(input, base); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  u.hostname = u.hostname.toLowerCase();
  if (DEFAULT_PORTS[u.protocol] === u.port) u.port = '';
  const ignore = new Set((opts.ignoreQueryParams ?? []).map((s) => s.toLowerCase()));
  const params = [...u.searchParams.entries()].filter(([k]) => !ignore.has(k.toLowerCase()));
  params.sort(([a, av], [b, bv]) => (a === b ? av.localeCompare(bv) : a.localeCompare(b)));
  u.search = '';
  for (const [k, v] of params) u.searchParams.append(k, v);
  let pathname = u.pathname.replace(/\/{2,}/g, '/');
  if (pathname.length > 1 && pathname.endsWith('/')) pathname = pathname.slice(0, -1);
  u.pathname = pathname;
  const isHashRoute = /^#!?\//.test(u.hash);
  if (!isHashRoute) u.hash = '';
  return u.toString();
}

export function isSameOrigin(url: string, allowedOrigins: string[]): boolean {
  try { return allowedOrigins.includes(new URL(url).origin); } catch { return false; }
}

export function routeIdFor(url: string): string {
  const u = new URL(url);
  const hash = crypto.createHash('sha1').update(url).digest('hex').slice(0, 6);
  const slug = slugify(u.pathname + (u.hash || ''), 48);
  return `${slug}-${hash}`;
}

export function queryObject(url: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [k, v] of new URL(url).searchParams.entries()) (out[k] ??= []).push(v);
  return out;
}

/** Replace id-like path segments so /users/17 and /users/18 map to one endpoint. */
export function normalizeEndpointPath(pathname: string): string {
  return pathname
    .split('/')
    .map((seg) => {
      if (!seg) return seg;
      if (/^\d+$/.test(seg)) return '{id}';
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(seg)) return '{uuid}';
      if (/^[0-9a-f]{16,}$/i.test(seg)) return '{hash}';
      if (/^[A-Za-z0-9_-]{24,}$/.test(seg)) return '{token}';
      return seg;
    })
    .join('/');
}

export function compilePatterns(patterns: string[]): RegExp[] {
  return patterns.map((p) => new RegExp(p, 'i'));
}
