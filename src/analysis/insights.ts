import type { Store, RequestRow } from '../storage/db';
import { EndpointRegistry } from '../network/endpoints';
import { graphqlOpName } from './graphql';
import type { RouteBundle } from '../documentation/bundles';

export interface MetaField { name: string; label?: string; type?: string; required?: boolean; options?: string[] }
export interface DynamicFieldSource {
  endpoint: string; method: string; jsonPath: string; fieldCount: number; fields: MetaField[]; kind: 'field-definitions' | 'column-definitions' | 'schema-object'; usedByRoutes: string[];
}
export interface RouteInsight {
  routeId: string;
  rendering: 'metadata-driven' | 'partly-metadata-driven' | 'static-or-unknown';
  evidence: string[];
  metadataEndpoints: string[];
  columnMappings: Array<{ table: string; column: string; apiField: string | null; endpoint: string | null }>;
  formFieldMappings: Array<{ form: string; field: string; apiField: string | null; endpoint: string | null }>;
  lookups: Array<{ form: string; field: string; endpoint: string; optionCount: number }>;
  listEndpoints: string[];
}
export interface PollingEntry { endpoint: string; routeId: string; occurrences: number; intervalMs: number | null; regular: boolean }
export interface LiveUpdates {
  polling: PollingEntry[];
  websockets: Array<{ url: string; routeIds: string[] }>;
  serverSentEvents: Array<{ url: string; routeIds: string[] }>;
  interactionRefetch: Array<{ routeId: string; interaction: string; endpoints: string[] }>;
  notes: string[];
}
export interface Insights { generatedAt: string; dynamicFieldSources: DynamicFieldSource[]; routes: Record<string, RouteInsight>; liveUpdates: LiveUpdates; authStyle: { observed: string; details: string } }

const NAME_KEYS = ['name', 'field', 'fieldname', 'key', 'code', 'id', 'datafield', 'dataindex', 'accessor', 'accessorkey', 'property', 'prop', 'attribute'];
const LABEL_KEYS = ['label', 'title', 'caption', 'displayname', 'header', 'headername', 'text', 'description'];
const TYPE_KEYS = ['type', 'datatype', 'inputtype', 'fieldtype', 'controltype', 'component', 'widget', 'format'];
const REQ_KEYS = ['required', 'mandatory', 'isrequired', 'ismandatory'];
const CONTAINER_HINT = /(field|column|schema|layout|metadata|meta|form|definition|property|properties|attributes|config|control|element|header)/i;

const norm = (s: unknown): string => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
const lc = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k.toLowerCase(), v]));
const pick = (o: Record<string, unknown>, keys: string[]): unknown => { for (const k of keys) if (k in o && o[k] !== null && o[k] !== undefined && typeof o[k] !== 'object') return o[k]; return undefined; };

function parseJson(s: string | null): unknown {
  if (!s) return undefined;
  try { return JSON.parse(s); } catch { return undefined; }
}

/** GraphQL/CURA payloads often carry JSON inside strings (dataJson, fullschemajson). Expand them in place. */
function deepParse(value: unknown, depth = 0): unknown {
  if (depth > 6) return value;
  if (typeof value === 'string') {
    const t = value.trim();
    if (t.length > 1 && t.length < 3_000_000 && (t[0] === '{' || t[0] === '[')) {
      try { return deepParse(JSON.parse(t), depth + 1); } catch { return value; }
    }
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => deepParse(v, depth + 1));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, deepParse(v, depth + 1)]));
  return value;
}
const parseBody = (s: string | null): unknown => { const v = parseJson(s); return v === undefined ? undefined : deepParse(v); };

const LAYOUT_TYPES = new Set(['panel', 'container', 'columns', 'fieldset', 'tabs', 'well', 'table', 'content', 'htmlelement', 'datagrid', 'editgrid', 'tree']);
function flattenComponents(arr: unknown[], out: MetaField[], depth = 0): void {
  if (depth > 12) return;
  for (const c of arr) {
    if (!c || typeof c !== 'object') continue;
    const o = c as Record<string, unknown>;
    const kids: unknown[] = [];
    if (Array.isArray(o.components)) kids.push(...o.components);
    if (Array.isArray(o.columns)) for (const col of o.columns) { const cc = (col as Record<string, unknown>)?.components; if (Array.isArray(cc)) kids.push(...cc); }
    if (Array.isArray(o.rows)) for (const row of o.rows) if (Array.isArray(row)) for (const cell of row) { const cc = (cell as Record<string, unknown>)?.components; if (Array.isArray(cc)) kids.push(...cc); }
    const type = typeof o.type === 'string' ? o.type : undefined;
    if (typeof o.key === 'string' && type && !LAYOUT_TYPES.has(type) && type !== 'button') {
      const v = o.validate as Record<string, unknown> | undefined;
      const dv = (o.data as Record<string, unknown> | undefined)?.values ?? o.values;
      const options = Array.isArray(dv) ? dv.slice(0, 50).map((x) => String((x as Record<string, unknown>)?.label ?? (x as Record<string, unknown>)?.value ?? x)) : undefined;
      out.push({ name: o.key, label: typeof o.label === 'string' ? o.label : undefined, type, required: typeof v?.required === 'boolean' ? v.required : undefined, options });
    }
    if (kids.length) flattenComponents(kids, out, depth + 1);
  }
}
/** Find form.io style schemas ({components:[{key,type,label}...]}) anywhere in a value. */
function findFormSchemas(value: unknown, path = '$', depth = 0, out: Array<{ path: string; fields: MetaField[] }> = []): typeof out {
  if (depth > 12 || !value || typeof value !== 'object') return out;
  if (!Array.isArray(value)) {
    const comps = (value as Record<string, unknown>).components;
    if (Array.isArray(comps) && comps.some((c) => c && typeof c === 'object' && 'key' in (c as object))) {
      const fields: MetaField[] = []; flattenComponents(comps, fields);
      if (fields.length) { out.push({ path: `${path}.components`, fields }); return out; }
    }
  }
  const entries: Array<[string, unknown]> = Array.isArray(value) ? value.slice(0, 5).map((v, i) => [`[${i}]`, v]) : Object.entries(value as Record<string, unknown>);
  for (const [k, v] of entries) findFormSchemas(v, Array.isArray(value) ? `${path}${k}` : `${path}.${k}`, depth + 1, out);
  return out;
}

function keyOf(r: RequestRow): string | null {
  try { const k = EndpointRegistry.keyFor(r.method, r.url).key; const g = graphqlOpName(r); return g ? `${k}#${g}` : k; } catch { return null; }
}

/** Walk a JSON value looking for arrays of "field definition"-shaped objects. */
function findDefinitions(value: unknown, path = '$', depth = 0, out: Array<{ path: string; arr: Array<Record<string, unknown>>; hinted: boolean }> = []): typeof out {
  if (depth > 8 || value === null || typeof value !== 'object') return out;
  if (Array.isArray(value)) {
    const objs = value.filter((x) => x && typeof x === 'object' && !Array.isArray(x)) as Array<Record<string, unknown>>;
    if (objs.length >= 2) {
      const scored = objs.slice(0, 20).filter((o) => { const l = lc(o); return pick(l, NAME_KEYS) !== undefined && (pick(l, LABEL_KEYS) !== undefined || pick(l, TYPE_KEYS) !== undefined); });
      const withBoth = scored.filter((o) => { const l = lc(o); return pick(l, LABEL_KEYS) !== undefined && pick(l, TYPE_KEYS) !== undefined; });
      const hinted = CONTAINER_HINT.test(path);
      // data rows also have id+name+type-ish keys; demand label+type for un-hinted containers
      if ((hinted && scored.length >= Math.ceil(Math.min(objs.length, 20) * 0.7)) || withBoth.length >= Math.ceil(Math.min(objs.length, 20) * 0.7)) out.push({ path, arr: objs, hinted });
    }
    value.slice(0, 5).forEach((v, i) => findDefinitions(v, `${path}[${i}]`, depth + 1, out));
    return out;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) findDefinitions(v, `${path}.${k}`, depth + 1, out);
  return out;
}

function toMetaField(o: Record<string, unknown>): MetaField {
  const l = lc(o);
  const opts = (l.options ?? l.values ?? l.items ?? l.choices) as unknown;
  const options = Array.isArray(opts) ? opts.slice(0, 50).map((x) => (typeof x === 'object' && x ? String(pick(lc(x as Record<string, unknown>), [...LABEL_KEYS, 'value', ...NAME_KEYS]) ?? '') : String(x))).filter(Boolean) : undefined;
  const req = pick(l, REQ_KEYS);
  return { name: String(pick(l, NAME_KEYS)), label: pick(l, LABEL_KEYS) !== undefined ? String(pick(l, LABEL_KEYS)) : undefined, type: pick(l, TYPE_KEYS) !== undefined ? String(pick(l, TYPE_KEYS)) : undefined, required: typeof req === 'boolean' ? req : undefined, options };
}

/** Rows of the first array-of-objects found in a list-like response. */
function firstRows(value: unknown, depth = 0): Array<Record<string, unknown>> | undefined {
  if (depth > 4 || value === null || typeof value !== 'object') return undefined;
  if (Array.isArray(value)) return value.length && typeof value[0] === 'object' && value[0] && !Array.isArray(value[0]) ? (value as Array<Record<string, unknown>>) : undefined;
  for (const v of Object.values(value as Record<string, unknown>)) { const r = firstRows(v, depth + 1); if (r) return r; }
  return undefined;
}

function collectStrings(value: unknown, out: Set<string>, depth = 0): void {
  if (depth > 6 || value === null) return;
  if (typeof value === 'string') { if (value.length < 80) out.add(norm(value)); return; }
  if (Array.isArray(value)) { value.slice(0, 200).forEach((v) => collectStrings(v, out, depth + 1)); return; }
  if (typeof value === 'object') Object.values(value as Record<string, unknown>).forEach((v) => collectStrings(v, out, depth + 1));
}

function median(a: number[]): number { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)] ?? 0; }

export function analyze(store: Store, bundles: RouteBundle[]): Insights {
  const all = store.allRequests().filter((r) => !r.blocked && r.resource_type !== 'websocket');
  const byRoute = new Map<string, RequestRow[]>();
  for (const r of all) if (r.route_id) (byRoute.get(r.route_id) ?? byRoute.set(r.route_id, []).get(r.route_id)!).push(r);

  // ---- dynamic field sources
  const sources = new Map<string, DynamicFieldSource>();
  const sourceIdx = new Map<string, { src: DynamicFieldSource; labels: Map<string, MetaField> }>();
  for (const r of all) {
    if (r.method !== 'GET' && r.method !== 'POST') continue;
    const k = keyOf(r); if (!k) continue;
    const body = parseBody(r.res_body); if (!body) continue;
    for (const fs of findFormSchemas(body)) {
      const id = `${k}@${fs.path.replace(/\[\d+\]/g, '[]')}`;
      let e = sourceIdx.get(id);
      if (!e) {
        const src: DynamicFieldSource = { endpoint: k, method: r.method, jsonPath: fs.path, fieldCount: fs.fields.length, fields: fs.fields.slice(0, 300), kind: 'schema-object', usedByRoutes: [] };
        e = { src, labels: new Map() };
        for (const f of fs.fields) { e.labels.set(norm(f.label ?? f.name), f); e.labels.set(norm(f.name), f); }
        sourceIdx.set(id, e); sources.set(id, src);
      }
      if (r.route_id && !e.src.usedByRoutes.includes(r.route_id)) e.src.usedByRoutes.push(r.route_id);
    }
    for (const d of findDefinitions(body)) {
      const id = `${k}@${d.path.replace(/\[\d+\]/g, '[]')}`;
      let e = sourceIdx.get(id);
      if (!e) {
        const fields = d.arr.slice(0, 200).map(toMetaField).filter((f) => f.name && f.name !== 'undefined');
        const kind: DynamicFieldSource['kind'] = /column|header/i.test(d.path) ? 'column-definitions' : /schema|propert/i.test(d.path) ? 'schema-object' : 'field-definitions';
        const src: DynamicFieldSource = { endpoint: k, method: r.method, jsonPath: d.path, fieldCount: fields.length, fields, kind, usedByRoutes: [] };
        e = { src, labels: new Map() };
        for (const f of fields) { e.labels.set(norm(f.label ?? f.name), f); e.labels.set(norm(f.name), f); }
        sourceIdx.set(id, e); sources.set(id, src);
      }
      if (r.route_id && !e.src.usedByRoutes.includes(r.route_id)) e.src.usedByRoutes.push(r.route_id);
    }
  }

  // ---- per-route insight
  const routes: Record<string, RouteInsight> = {};
  for (const b of bundles) {
    const reqs = byRoute.get(b.row.id) ?? [];
    const listEndpoints: string[] = [];
    const rowsByEndpoint = new Map<string, Array<Record<string, unknown>>>();
    const stringsByEndpoint = new Map<string, Set<string>>();
    for (const r of reqs) {
      const k = keyOf(r); if (!k) continue;
      const body = parseBody(r.res_body); if (!body) continue;
      const rows = firstRows(body);
      if (rows && !rowsByEndpoint.has(k)) { rowsByEndpoint.set(k, rows); listEndpoints.push(k); }
      if (!stringsByEndpoint.has(k)) { const s = new Set<string>(); collectStrings(body, s); stringsByEndpoint.set(k, s); }
    }
    const metas = [...sourceIdx.values()].filter((e) => e.src.usedByRoutes.includes(b.row.id));
    const evidence: string[] = [];
    const colMaps: RouteInsight['columnMappings'] = [];
    const formMaps: RouteInsight['formFieldMappings'] = [];
    const lookups: RouteInsight['lookups'] = [];
    let matched = 0; let total = 0;

    for (const t of b.dom?.tables ?? []) {
      for (const h of t.headers.filter(Boolean)) {
        total++;
        const nh = norm(h);
        let apiField: string | null = null; let ep: string | null = null;
        for (const m of metas) { const f = m.labels.get(nh); if (f) { apiField = f.name; ep = m.src.endpoint; matched++; break; } }
        if (!apiField) for (const [k, rows] of rowsByEndpoint) { const key = Object.keys(rows[0] ?? {}).find((x) => norm(x) === nh); if (key) { apiField = key; ep = k; break; } }
        colMaps.push({ table: t.caption || t.selector, column: h, apiField, endpoint: ep });
      }
    }
    for (const f of b.forms) for (const x of f.fields.filter((y) => y.visible)) {
      total++;
      const nl = norm(x.label || x.name);
      let apiField: string | null = null; let ep: string | null = null;
      for (const m of metas) { const mf = m.labels.get(nl) ?? m.labels.get(norm(x.name)); if (mf) { apiField = mf.name; ep = m.src.endpoint; matched++; break; } }
      formMaps.push({ form: f.name, field: x.label || x.name, apiField, endpoint: ep });
      const opts = (x.options ?? []).map((o) => norm(o.label)).filter((o) => o && !/^(select|choose|none)/.test(o));
      if (opts.length >= 3) for (const [k, set] of stringsByEndpoint) if (opts.every((o) => set.has(o))) { lookups.push({ form: f.name, field: x.label || x.name, endpoint: k, optionCount: opts.length }); break; }
    }
    if (metas.length) evidence.push(`Route loads ${metas.length} field/column-definition payload(s): ${metas.map((m) => m.src.endpoint).join(', ')}`);
    if (total) evidence.push(`${matched}/${total} visible form fields and table headers match labels from definition payloads`);
    if (lookups.length) evidence.push(`${lookups.length} dropdown(s) are populated from API lookups`);
    const ratio = total ? matched / total : 0;
    const rendering: RouteInsight['rendering'] = metas.length && ratio >= 0.5 ? 'metadata-driven' : metas.length && ratio > 0 ? 'partly-metadata-driven' : 'static-or-unknown';
    routes[b.row.id] = { routeId: b.row.id, rendering, evidence, metadataEndpoints: metas.map((m) => m.src.endpoint), columnMappings: colMaps, formFieldMappings: formMaps, lookups, listEndpoints };
  }

  // ---- live updates
  const polling: PollingEntry[] = [];
  const interactionRefetch: LiveUpdates['interactionRefetch'] = [];
  for (const [routeId, reqs] of byRoute) {
    const grp = new Map<string, number[]>();
    for (const r of reqs) {
      if (r.state && r.state.startsWith('interaction')) continue;
      if (!/json|graphql|text\/plain/i.test(r.content_type ?? '') && r.resource_type !== 'fetch' && r.resource_type !== 'xhr') continue;
      const k = keyOf(r); if (!k) continue;
      (grp.get(k) ?? grp.set(k, []).get(k)!).push(Date.parse(r.ts));
    }
    for (const [k, ts] of grp) {
      if (ts.length < 2) continue;
      ts.sort((a, b) => a - b);
      const gaps = ts.slice(1).map((t, i) => t - ts[i]!);
      const med = median(gaps);
      const regular = ts.length >= 3 && med > 500 && gaps.every((g) => Math.abs(g - med) <= med * 0.5);
      if (regular) polling.push({ endpoint: k, routeId, occurrences: ts.length, intervalMs: med || null, regular });
    }
    const byState = new Map<string, Set<string>>();
    for (const r of reqs) if (r.state && r.state.startsWith('interaction')) { const k = keyOf(r); if (k) (byState.get(r.state) ?? byState.set(r.state, new Set()).get(r.state)!).add(k); }
    for (const [st, set] of byState) interactionRefetch.push({ routeId, interaction: st, endpoints: [...set] });
  }
  const wsAll = store.allRequests().filter((r) => r.resource_type === 'websocket');
  const wsMap = new Map<string, Set<string>>();
  for (const r of wsAll) (wsMap.get(r.url) ?? wsMap.set(r.url, new Set()).get(r.url)!).add(r.route_id ?? '');
  const sseMap = new Map<string, Set<string>>();
  for (const r of store.allRequests().filter((x) => x.resource_type === 'eventsource' || /text\/event-stream/.test(x.content_type ?? ''))) (sseMap.get(r.url) ?? sseMap.set(r.url, new Set()).get(r.url)!).add(r.route_id ?? '');

  // ---- auth style (header names only; values are never stored)
  const hasAuthHeader = all.some((r) => { const h = parseJson(r.req_headers) as Record<string, string> | undefined; return !!h && Object.keys(h).some((k) => k.toLowerCase() === 'authorization'); });
  const authStyle = hasAuthHeader
    ? { observed: 'authorization-header', details: 'API calls carry an Authorization header (value redacted). A rebuilt client must obtain the token via the backend login/token endpoint – the extraction cannot see credentials.' }
    : { observed: 'cookie-or-unknown', details: 'No Authorization header observed on API calls (likely cookie-based session, or headers were stripped). Confirm the real login/token mechanism with the backend team.' };

  return {
    generatedAt: new Date().toISOString(),
    dynamicFieldSources: [...sources.values()],
    routes,
    liveUpdates: {
      polling, websockets: [...wsMap].map(([url, s]) => ({ url, routeIds: [...s].filter(Boolean) })), serverSentEvents: [...sseMap].map(([url, s]) => ({ url, routeIds: [...s].filter(Boolean) })), interactionRefetch,
      notes: [
        'Polling is inferred from repeated identical API calls while a route sat idle (crawl.observeMs). Intervals longer than the observation window cannot be detected.',
        'How the UI reacts to row insert/delete on the server is only visible through these refetch/poll/socket signals; the extractor never creates, edits or deletes records.',
        'Behaviour after mutations (e.g. list refresh after Save) was not exercised – implement as "invalidate and refetch the list query" unless the backend team says otherwise.',
      ],
    },
    authStyle,
  };
}
