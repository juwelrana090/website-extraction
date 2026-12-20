import fs from 'node:fs';
import path from 'node:path';
import type { ResolvedConfig } from '../config';
import type { Store } from '../storage/db';
import { ensureDir, sha256, slugify } from '../utils/fsutil';
import { getLogger } from '../utils/logger';

const MIME_EXT: Record<string, string> = {
  'image/svg+xml': 'svg', 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/x-icon': 'ico',
  'image/vnd.microsoft.icon': 'ico', 'font/woff2': 'woff2', 'font/woff': 'woff', 'font/ttf': 'ttf', 'font/otf': 'otf',
  'application/font-woff': 'woff', 'application/font-woff2': 'woff2', 'text/css': 'css', 'application/javascript': 'js', 'text/javascript': 'js',
};

export type AssetCategory = 'images' | 'icons' | 'fonts' | 'css' | 'js' | 'other';

export function categorize(url: string, mime: string, resourceType: string): AssetCategory {
  const p = new URL(url).pathname.toLowerCase();
  if (resourceType === 'font' || /\.(woff2?|ttf|otf|eot)$/.test(p)) return 'fonts';
  if (resourceType === 'stylesheet' || p.endsWith('.css')) return 'css';
  if (resourceType === 'script' || /\.(m?js)$/.test(p)) return 'js';
  if (/(favicon|icon|sprite)/.test(p) || p.endsWith('.ico') || (mime === 'image/svg+xml' && /icon|logo/.test(p))) return 'icons';
  if (resourceType === 'image' || mime.startsWith('image/')) return 'images';
  return 'other';
}

export class AssetCollector {
  private outDir: string;
  private origins: Set<string>;
  private hosts: string[];
  /** sha256 -> filename already written (content deduplication) */
  private byHash = new Map<string, string>();

  constructor(private cfg: ResolvedConfig, private store: Store) {
    this.outDir = path.join(cfg.abs.exportDir, 'assets');
    this.origins = new Set([new URL(cfg.baseUrl).origin, ...cfg.allowedOrigins.map((o) => new URL(o).origin)]);
    this.hosts = cfg.assets.allowedHosts;
    for (const a of store.allAssets()) if (a.sha256 && a.filename) this.byHash.set(a.sha256, a.filename);
  }

  private allowed(url: string): boolean {
    const u = new URL(url);
    return this.origins.has(u.origin) || this.hosts.some((h) => u.hostname === h || u.hostname.endsWith('.' + h));
  }

  async handle(a: { url: string; status: number; contentType?: string; body: Buffer | null; routeId: string; resourceType: string }): Promise<void> {
    if (!this.cfg.assets.enabled) return;
    let url: string;
    try { url = new URL(a.url).toString(); } catch { return; }
    if (!this.allowed(url)) return;
    const existing = this.store.getAsset(url);
    const routes: string[] = existing ? (JSON.parse(existing.routes) as string[]) : [];
    if (!routes.includes(a.routeId)) routes.push(a.routeId);
    if (existing && existing.status === 'downloaded') {
      this.store.setAssetRoutes(url, routes);
      return;
    }
    const mime = (a.contentType ?? '').split(';')[0]!.trim().toLowerCase();
    const ext = extOf(url, mime);
    const category = categorize(url, mime, a.resourceType);
    if (a.status < 200 || a.status >= 300 || !a.body) {
      this.store.upsertAsset({ url, status: 'failed', error: `HTTP ${a.status}${a.body ? '' : ' (no body)'}`, routes, ext, mime, category });
      return;
    }
    if (a.body.length > this.cfg.assets.maxBytes) {
      this.store.upsertAsset({ url, status: 'skipped', error: `larger than ${this.cfg.assets.maxBytes} bytes`, size: a.body.length, routes, ext, mime, category });
      return;
    }
    const hash = sha256(a.body);
    let filename = this.byHash.get(hash);
    if (!filename) {
      const dir = path.join(this.outDir, category);
      ensureDir(dir);
      const base = slugify(path.basename(new URL(url).pathname, path.extname(new URL(url).pathname)), 40);
      filename = `${category}/${hash.slice(0, 10)}-${base}.${ext}`;
      fs.writeFileSync(path.join(this.outDir, filename), a.body);
      this.byHash.set(hash, filename);
    }
    const sourceMap = category === 'js' || category === 'css' ? findSourceMapRef(a.body) : null;
    this.store.upsertAsset({ url, sha256: hash, filename, ext, mime, size: a.body.length, status: 'downloaded', routes, category, sourceMap });
    getLogger().debug({ url, filename }, 'asset stored');
  }
}

function extOf(url: string, mime: string): string {
  const e = path.extname(new URL(url).pathname).replace('.', '').toLowerCase();
  if (e && e.length <= 5) return e;
  return MIME_EXT[mime] ?? 'bin';
}

function findSourceMapRef(body: Buffer): string | null {
  const tail = body.subarray(Math.max(0, body.length - 400)).toString('utf8');
  const m = /[#@]\s*sourceMappingURL=([^\s*]+)/.exec(tail);
  return m ? m[1]! : null;
}
