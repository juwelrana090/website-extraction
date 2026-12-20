/** Tiny JSON-schema-like inference + merge, used for request/response documentation. */
export interface Schema {
  type: string | string[];
  properties?: Record<string, Schema>;
  required?: string[];
  items?: Schema;
  example?: unknown;
}

export function inferSchema(v: unknown, depth = 0): Schema {
  if (v === null) return { type: 'null' };
  if (Array.isArray(v)) {
    const s: Schema = { type: 'array' };
    if (v.length && depth < 8) s.items = v.map((x) => inferSchema(x, depth + 1)).reduce(mergeSchemas);
    return s;
  }
  switch (typeof v) {
    case 'string': return { type: 'string', example: v.length > 40 ? v.slice(0, 40) + '…' : v };
    case 'number': return { type: Number.isInteger(v) ? 'integer' : 'number', example: v };
    case 'boolean': return { type: 'boolean', example: v };
    case 'object': {
      const props: Record<string, Schema> = {};
      if (depth < 8) for (const [k, x] of Object.entries(v as Record<string, unknown>)) props[k] = inferSchema(x, depth + 1);
      return { type: 'object', properties: props, required: Object.keys(props) };
    }
    default: return { type: 'unknown' };
  }
}

const types = (s: Schema): string[] => (Array.isArray(s.type) ? s.type : [s.type]);

export function mergeSchemas(a: Schema, b: Schema): Schema {
  const t = [...new Set([...types(a), ...types(b)])];
  // integer ∪ number collapses to number
  const tt = t.includes('integer') && t.includes('number') ? t.filter((x) => x !== 'integer') : t;
  const out: Schema = { type: tt.length === 1 ? tt[0]! : tt };
  if (a.example !== undefined) out.example = a.example; else if (b.example !== undefined) out.example = b.example;
  if (a.properties || b.properties) {
    const keys = new Set([...Object.keys(a.properties ?? {}), ...Object.keys(b.properties ?? {})]);
    out.properties = {};
    for (const k of keys) {
      const pa = a.properties?.[k]; const pb = b.properties?.[k];
      out.properties[k] = pa && pb ? mergeSchemas(pa, pb) : (pa ?? pb)!;
    }
    const ra = new Set(a.required ?? []); const rb = new Set(b.required ?? []);
    const aObj = !!a.properties; const bObj = !!b.properties;
    out.required = [...keys].filter((k) => (aObj ? ra.has(k) : true) && (bObj ? rb.has(k) : true));
  }
  if (a.items || b.items) out.items = a.items && b.items ? mergeSchemas(a.items, b.items) : (a.items ?? b.items);
  return out;
}

/** Shrink a response for storing as a sample: cap array length and string size. */
export function sampleOf(v: unknown, maxItems = 3, depth = 0): unknown {
  if (depth > 10) return '…';
  if (Array.isArray(v)) return v.slice(0, maxItems).map((x) => sampleOf(x, maxItems, depth + 1));
  if (v && typeof v === 'object') {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) o[k] = sampleOf(x, maxItems, depth + 1);
    return o;
  }
  if (typeof v === 'string' && v.length > 300) return v.slice(0, 300) + '…';
  return v;
}
