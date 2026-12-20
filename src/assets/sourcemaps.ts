import type { BrowserContext } from 'playwright';
import type { ResolvedConfig } from '../config';
import type { Store } from '../storage/db';

/** Records whether declared source maps are reachable with the operator's own session. Never stores their content. */
export async function assetSourceMapProbe(cfg: ResolvedConfig, store: Store, context: BrowserContext | undefined): Promise<void> {
  if (!context) return;
  const origin = new URL(cfg.baseUrl).origin;
  for (const a of store.allAssets()) {
    if (!a.source_map || a.source_map.startsWith('data:')) continue;
    let mapUrl: string;
    try { mapUrl = new URL(a.source_map, a.url).toString(); } catch { continue; }
    if (new URL(mapUrl).origin !== origin) continue;
    try {
      const res = await context.request.head(mapUrl, { timeout: 8000 });
      store.db.prepare('UPDATE assets SET source_map=? WHERE url=?').run(`${a.source_map} [${res.status() < 400 ? 'accessible' : 'HTTP ' + res.status()}]`, a.url);
    } catch { /* leave as-is */ }
  }
}
