import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveConfig, type ResolvedConfig } from '../../src/config';
import { initLogger } from '../../src/utils/logger';
import { TOKEN } from '../mock/server';

export interface TestEnv { root: string; cfg: ResolvedConfig; cleanup(): void }

export function makeEnv(baseUrl: string, override: Record<string, unknown> = {}): TestEnv {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-test-'));
  const host = new URL(baseUrl).hostname;
  fs.mkdirSync(path.join(root, 'auth'), { recursive: true });
  fs.writeFileSync(path.join(root, 'auth', 'storage-state.json'), JSON.stringify({
    cookies: [{ name: 'sid', value: TOKEN, domain: host, path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' }], origins: [],
  }));
  const base = {
    projectName: 'mock', baseUrl, startPaths: ['/app/home'],
    browser: { headless: true },
    crawl: { maxDepth: 4, maxRoutes: 30, settleMs: 150, observeMs: 4000, navigationTimeoutMs: 15000, retries: 1, concurrency: 1, maxClickProbesPerRoute: 15 },
    screenshots: { dedupe: true },
    ...override,
  };
  if (override.crawl) base.crawl = { ...base.crawl, ...override.crawl };
  const cfg = resolveConfig(base, root);
  initLogger(cfg.abs.logDir, 'silent');
  return { root, cfg, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}
