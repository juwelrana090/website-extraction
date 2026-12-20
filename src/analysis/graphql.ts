import type { RequestRow } from '../storage/db';
import { inferSchema, mergeSchemas, type Schema } from '../network/schema';

export interface GraphqlOperation {
  name: string; type: 'query' | 'mutation'; calls: number; executedByCrawler: boolean; routeIds: string[];
  exampleQuery: string; exampleVariables: unknown; responseSchema?: Schema; payloadSchema?: Schema; payloadIsJsonString: boolean; notes: string[];
}

const strip = (q: string) => q.replace(/"""[\s\S]*?"""/g, '""').replace(/"(?:\\.|[^"\\])*"/g, '""');

/** Identify "Root.field" style operation names, e.g. Helper.getUserNotifications. */
export function parseGraphql(body: string | null): { name: string; type: 'query' | 'mutation'; query: string; variables: unknown } | null {
  if (!body) return null;
  let j: { query?: string; variables?: unknown; operationName?: string };
  try { j = JSON.parse(body); } catch { return null; }
  if (!j || typeof j.query !== 'string') return null;
  const q = strip(j.query);
  const type = /^\s*mutation\b/.test(q) ? 'mutation' : 'query';
  let depth = 0; let paren = 0; let root = ''; let op = '';
  const re = /[{}()]|[A-Za-z_]\w*/g; let m: RegExpExecArray | null;
  while ((m = re.exec(q))) {
    const t = m[0];
    if (t === '(') paren++; else if (t === ')') paren--;
    else if (paren > 0) continue;
    else if (t === '{') depth++; else if (t === '}') depth--;
    else if (depth === 1 && !root && !/^(query|mutation|subscription)$/.test(t)) root = t;
    else if (depth === 2 && !op) op = t;
    if (root && op) break;
  }
  const names = [root, op].filter(Boolean);
  const name = j.operationName || names.join('.') || 'anonymous';
  return { name, type, query: j.query, variables: j.variables };
}

export function graphqlOpName(r: RequestRow): string | null {
  if (!/\/graphql/i.test(r.url) || r.method !== 'POST') return null;
  const p = parseGraphql(r.req_body); return p ? p.name : null;
}

function tryJson(s: unknown): unknown { if (typeof s !== 'string') return undefined; try { return JSON.parse(s); } catch { return undefined; } }

export function buildGraphqlCatalog(all: RequestRow[]): GraphqlOperation[] {
  const ops = new Map<string, GraphqlOperation>();
  for (const r of all) {
    if (!/\/graphql/i.test(r.url) || r.method !== 'POST') continue;
    const p = parseGraphql(r.req_body); if (!p) continue;
    let o = ops.get(p.name);
    if (!o) { o = { name: p.name, type: p.type, calls: 0, executedByCrawler: false, routeIds: [], exampleQuery: p.query.length > 1500 ? p.query.slice(0, 1500) + ' …' : p.query, exampleVariables: p.variables, payloadIsJsonString: false, notes: [] }; ops.set(p.name, o); }
    if (r.blocked) { o.notes.push('Request was blocked (not sent) by the safety layer.'); continue; }
    o.calls++; o.executedByCrawler = true;
    if (r.route_id && !o.routeIds.includes(r.route_id)) o.routeIds.push(r.route_id);
    const body = tryJson(r.res_body) as { data?: Record<string, unknown> } | undefined;
    if (!body?.data) continue;
    // unwrap data.<Root>.<op>
    let v: unknown = body.data;
    const parts = p.name.split('.');
    for (const part of parts) { if (v && typeof v === 'object' && part in (v as object)) v = (v as Record<string, unknown>)[part]; }
    const s = inferSchema(v);
    o.responseSchema = o.responseSchema ? mergeSchemas(o.responseSchema, s) : s;
    // many CURA ops return { dataJson: "<json string>" } or a raw JSON string – parse and describe the inner payload
    const inner = v && typeof v === 'object' ? tryJson((v as Record<string, unknown>).dataJson) : tryJson(v);
    if (inner !== undefined && inner !== null && typeof inner === 'object') { o.payloadIsJsonString = true; const ps = inferSchema(inner); o.payloadSchema = o.payloadSchema ? mergeSchemas(o.payloadSchema, ps) : ps; }
  }
  for (const o of ops.values()) if (o.type === 'mutation') o.notes.push(o.executedByCrawler ? 'MUTATION that reached the server (fired by the app itself). Never replay without a sandbox.' : 'MUTATION the app tried to send; BLOCKED by the safety layer, so it never reached the server and its response is unverified.');
  return [...ops.values()].sort((a, b) => b.calls - a.calls);
}
