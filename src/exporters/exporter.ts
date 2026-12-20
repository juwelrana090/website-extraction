import fs from 'node:fs';
import path from 'node:path';
import archiver from 'archiver';
import type { ResolvedConfig } from '../config';
import type { Store } from '../storage/db';
import { Redactor } from '../security/redact';
import { loadSecretValues } from '../authentication/auth';
import { ensureDir, listFilesRecursive, writeJson } from '../utils/fsutil';
import { generateAll } from '../documentation/generate';

const TEXT_EXT = /\.(json|md|html|txt|har|csv|svg|css|js|map)$/i;
const JWT = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/;
const BEARER = /Bearer\s+[A-Za-z0-9._~+/=-]{20,}/;
const SKIP_PATTERN_SCAN = /^assets\//; // downloaded app bundles may legitimately contain sample tokens

export interface ScanFinding { file: string; reason: string }

/** Sanitized HAR 1.2 built from the already-redacted request table. */
export function buildHar(cfg: ResolvedConfig, store: Store): object {
  const red = new Redactor(cfg.redaction);
  const entries = store.allRequests().filter((r) => !r.blocked).map((r) => {
    const parse = (s: string | null): Record<string, string> => { try { return s ? JSON.parse(s) : {}; } catch { return {}; } };
    const hdr = (o: Record<string, string>) => Object.entries(o).filter(([k]) => !red.isSensitiveKey(k)).map(([name, value]) => ({ name, value: red.redactString(String(value)) }));
    let queryString: Array<{ name: string; value: string }> = [];
    let url = r.url;
    try { const u = new URL(r.url); queryString = [...u.searchParams].map(([name, value]) => ({ name, value })); url = red.redactUrlLike(r.url); } catch { /* keep */ }
    return {
      startedDateTime: r.ts, time: r.duration_ms ?? 0,
      request: { method: r.method, url, httpVersion: 'HTTP/1.1', cookies: [], headers: hdr(parse(r.req_headers)), queryString, headersSize: -1, bodySize: -1, ...(r.req_body ? { postData: { mimeType: 'application/json', text: r.req_body } } : {}) },
      response: { status: r.status ?? 0, statusText: '', httpVersion: 'HTTP/1.1', cookies: [], headers: hdr(parse(r.res_headers)), content: { size: r.res_body?.length ?? 0, mimeType: r.content_type ?? '', ...(r.res_body ? { text: r.res_body } : {}) }, redirectURL: '', headersSize: -1, bodySize: -1 },
      cache: {}, timings: { send: 0, wait: r.duration_ms ?? 0, receive: 0 },
      _routeId: r.route_id, _state: r.state, _resourceType: r.resource_type,
    };
  });
  return { log: { version: '1.2', creator: { name: 'website-extraction', version: '1.0.0' }, comment: 'Sanitized: auth headers, cookies, tokens and sensitive fields removed/redacted.', entries } };
}

/** Scan the export tree for known session secrets and token patterns. */
export function scanForSecrets(cfg: ResolvedConfig, dir: string): ScanFinding[] {
  const secrets = loadSecretValues(cfg);
  const findings: ScanFinding[] = [];
  for (const f of listFilesRecursive(dir)) {
    const rp = path.relative(dir, f).replace(/\\/g, '/');
    if (/storage-state/i.test(rp)) { findings.push({ file: rp, reason: 'auth state file in export' }); continue; }
    if (!TEXT_EXT.test(f)) continue;
    let txt: string;
    try { if (fs.statSync(f).size > 30_000_000) continue; txt = fs.readFileSync(f, 'utf8'); } catch { continue; }
    for (const s of secrets) if (txt.includes(s)) { findings.push({ file: rp, reason: 'contains a stored session secret value' }); break; }
    if (!SKIP_PATTERN_SCAN.test(rp)) {
      if (JWT.test(txt)) findings.push({ file: rp, reason: 'JWT-like token' });
      else if (BEARER.test(txt)) findings.push({ file: rp, reason: 'Bearer token' });
    }
  }
  return findings;
}

export interface ExportResult { dir: string; zip?: string; files: number; findings: ScanFinding[] }

export async function runExport(cfg: ResolvedConfig, store: Store, opts: { format: 'zip' | 'dir'; mobile?: boolean; say?: (s: string) => void }): Promise<ExportResult> {
  const say = opts.say ?? (() => undefined);
  const dir = cfg.abs.exportDir;
  ensureDir(dir);
  say('Generating documentation and manifests…');
  generateAll(cfg, store, { mobile: opts.mobile });
  if (cfg.export.includeHar) { ensureDir(path.join(dir, 'network')); writeJson(path.join(dir, 'network', 'network.har'), buildHar(cfg, store)); }
  say('Scanning export for secrets…');
  const findings = scanForSecrets(cfg, dir);
  if (findings.length) return { dir, files: 0, findings };
  const files = listFilesRecursive(dir).length;
  if (opts.format !== 'zip') return { dir, files, findings };
  const zipPath = path.join(cfg.abs.outputRoot, `${cfg.projectName}.zip`);
  fs.rmSync(zipPath, { force: true });
  await new Promise<void>((resolve, reject) => {
    const out = fs.createWriteStream(zipPath);
    const ar = archiver('zip', { zlib: { level: 9 } });
    out.on('close', () => resolve());
    ar.on('error', reject);
    ar.pipe(out);
    ar.directory(dir, cfg.projectName);
    void ar.finalize();
  });
  return { dir, zip: zipPath, files, findings };
}
