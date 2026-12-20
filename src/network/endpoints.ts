import type { Store } from '../storage/db';
import { normalizeEndpointPath } from '../utils/url';
import { inferSchema, mergeSchemas, sampleOf, type Schema } from './schema';
import { slugify } from '../utils/fsutil';

export type EndpointFlag = 'rest' | 'graphql' | 'auth' | 'upload' | 'download' | 'search' | 'pagination' | 'sorting' | 'filtering' | 'websocket' | 'json';

export interface EndpointRecord {
  key: string;
  slug: string;
  method: string;
  origin: string;
  path: string;
  flags: EndpointFlag[];
  count: number;
  statuses: Record<string, number>;
  routes: string[];
  queryParams: string[];
  contentTypes: string[];
  firstSeen: string;
  lastSeen: string;
  avgDurationMs: number;
  requestSchema?: Schema;
  responseSchema?: Schema;
  requestSamples: unknown[];
  responseSamples: unknown[];
  graphqlOperations: string[];
  pagination?: { params: string[] };
  sorting?: { params: string[] };
  filtering?: { params: string[] };
  entityGuess?: string;
}

const PAGING = /^(page|pageno|page_number|pagenumber|pagesize|page_size|limit|offset|skip|take|top|cursor|per_?page|start|length)$/i;
const SORT = /^(sort|sortby|sort_by|orderby|order_by|order|dir|direction|sortorder)$/i;
const FILTER = /^(q|query|search|filter|filters|keyword|term|status|type|from|to|fromdate|todate|startdate|enddate)$/i;

export function classify(method: string, url: URL, reqCt: string | undefined, resCt: string | undefined, resHeaders: Record<string, string>, body: unknown): EndpointFlag[] {
  const flags = new Set<EndpointFlag>();
  const p = url.pathname.toLowerCase();
  const reqBodyObj = body && typeof body === 'object' ? (body as Record<string, unknown>) : undefined;
  if (/graphql/.test(p) || (reqBodyObj && ('query' in reqBodyObj) && ('variables' in reqBodyObj || 'operationName' in reqBodyObj))) flags.add('graphql');
  else flags.add('rest');
  if ((resCt ?? '').includes('json')) flags.add('json');
  if (/(\/|^)(login|logout|signin|signout|token|oauth|auth|session|refresh|sso)(\/|$|\.)/.test(p)) flags.add('auth');
  if ((reqCt ?? '').includes('multipart/form-data') || /upload/.test(p)) flags.add('upload');
  const cd = (resHeaders['content-disposition'] ?? '').toLowerCase();
  if (cd.includes('attachment') || /(octet-stream|pdf|spreadsheet|ms-excel|zip|csv)/.test(resCt ?? '') || /download|export/.test(p)) flags.add('download');
  if (/search|find|lookup|autocomplete/.test(p)) flags.add('search');
  const keys = [...url.searchParams.keys(), ...Object.keys(reqBodyObj ?? {})];
  const vars = reqBodyObj && typeof reqBodyObj.variables === 'object' && reqBodyObj.variables ? Object.keys(reqBodyObj.variables as object) : [];
  for (const k of [...keys, ...vars]) {
    if (PAGING.test(k)) flags.add('pagination');
    if (SORT.test(k)) flags.add('sorting');
    if (FILTER.test(k)) flags.add('filtering');
    if (/^(q|query|search|keyword|term)$/i.test(k) && method === 'GET') flags.add('search');
  }
  return [...flags];
}

export class EndpointRegistry {
  private cache = new Map<string, EndpointRecord>();
  private dirty = new Set<string>();
  constructor(private store: Store, private maxSamples: number) {}

  static keyFor(method: string, url: string): { key: string; origin: string; path: string } {
    const u = new URL(url);
    const path = normalizeEndpointPath(u.pathname);
    return { key: `${method.toUpperCase()} ${u.origin}${path}`, origin: u.origin, path };
  }

  add(input: {
    method: string; url: string; status: number | null; durationMs: number | null; routeId: string | null; ts: string;
    reqContentType?: string; resContentType?: string; resHeaders: Record<string, string>;
    reqBody: unknown; resBody: unknown; graphqlOp?: string;
  }): EndpointRecord {
    const { key, origin, path } = EndpointRegistry.keyFor(input.method, input.url);
    let rec = this.cache.get(key) ?? this.store.getEndpoint<EndpointRecord>(key);
    const u = new URL(input.url);
    if (!rec) {
      rec = { key, slug: slugify(`${input.method}-${path}`, 80), method: input.method.toUpperCase(), origin, path, flags: [], count: 0, statuses: {}, routes: [], queryParams: [], contentTypes: [], firstSeen: input.ts, lastSeen: input.ts, avgDurationMs: 0, requestSamples: [], responseSamples: [], graphqlOperations: [] };
    }
    rec.count++;
    rec.lastSeen = input.ts;
    if (input.status !== null) rec.statuses[String(input.status)] = (rec.statuses[String(input.status)] ?? 0) + 1;
    if (input.routeId && !rec.routes.includes(input.routeId)) rec.routes.push(input.routeId);
    for (const k of u.searchParams.keys()) if (!rec.queryParams.includes(k)) rec.queryParams.push(k);
    for (const ct of [input.reqContentType, input.resContentType]) { const c = ct?.split(';')[0]?.trim(); if (c && !rec.contentTypes.includes(c)) rec.contentTypes.push(c); }
    if (input.durationMs !== null) rec.avgDurationMs = Math.round((rec.avgDurationMs * (rec.count - 1) + input.durationMs) / rec.count);
    const flags = classify(input.method, u, input.reqContentType, input.resContentType, input.resHeaders, input.reqBody);
    for (const f of flags) if (!rec.flags.includes(f)) rec.flags.push(f);
    if (input.graphqlOp && !rec.graphqlOperations.includes(input.graphqlOp)) rec.graphqlOperations.push(input.graphqlOp);
    const allKeys = [...u.searchParams.keys(), ...(input.reqBody && typeof input.reqBody === 'object' ? Object.keys(input.reqBody as object) : [])];
    const pick = (re: RegExp) => allKeys.filter((k) => re.test(k));
    for (const [prop, re] of [['pagination', PAGING], ['sorting', SORT], ['filtering', FILTER]] as const) {
      const ps = pick(re);
      if (ps.length) { const cur = rec[prop]?.params ?? []; rec[prop] = { params: [...new Set([...cur, ...ps])] }; }
    }
    if (input.reqBody && typeof input.reqBody === 'object') {
      const s = inferSchema(input.reqBody);
      rec.requestSchema = rec.requestSchema ? mergeSchemas(rec.requestSchema, s) : s;
      if (rec.requestSamples.length < this.maxSamples) rec.requestSamples.push(sampleOf(input.reqBody));
    }
    if (input.resBody && typeof input.resBody === 'object') {
      const s = inferSchema(input.resBody);
      rec.responseSchema = rec.responseSchema ? mergeSchemas(rec.responseSchema, s) : s;
      if (rec.responseSamples.length < this.maxSamples) rec.responseSamples.push(sampleOf(input.resBody));
    }
    const seg = path.split('/').filter((s) => s && !s.startsWith('{') && !/^(api|v\d+|rest|odata)$/i.test(s));
    if (seg.length) rec.entityGuess = seg[seg.length - 1];
    this.cache.set(key, rec);
    this.dirty.add(key);
    return rec;
  }

  flush(): void {
    for (const k of this.dirty) { const r = this.cache.get(k); if (r) this.store.upsertEndpoint(k, r); }
    this.dirty.clear();
  }
}
