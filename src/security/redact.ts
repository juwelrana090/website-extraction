import type { Config } from '../config';

function luhn(digits: string): boolean {
  let sum = 0; let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = Number(digits[i]);
    if (alt) { n *= 2; if (n > 9) n -= 9; }
    sum += n; alt = !alt;
  }
  return sum % 10 === 0;
}

export class Redactor {
  private keyRe: RegExp;
  private headerSet: Set<string>;
  private valueRes: RegExp[];
  private emailRe = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
  private cardRe = /\b(?:\d[ -]?){13,19}\b/g;
  readonly mask: string;

  constructor(private cfg: Config['redaction']) {
    this.mask = cfg.replacement;
    this.keyRe = new RegExp(`(^|[^a-z])(${cfg.sensitiveKeyPatterns.join('|')})([^a-z]|$)`, 'i');
    this.headerSet = new Set(cfg.sensitiveHeaders.map((h) => h.toLowerCase()));
    this.valueRes = [
      /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi, /\bBasic\s+[A-Za-z0-9+/=]{16,}/g,
      ...cfg.valuePatterns.map((p) => new RegExp(p, "g")),
    ];
  }

  isSensitiveKey(key: string): boolean {
    // split camelCase so "accessToken" matches "token"
    const spaced = key.replace(/([a-z0-9])([A-Z])/g, '$1_$2');
    return this.keyRe.test(spaced);
  }

  redactString(s: string): string {
    let out = s;
    for (const re of this.valueRes) out = out.replace(re, this.mask);
    if (this.cfg.redactEmails) out = out.replace(this.emailRe, this.mask);
    if (this.cfg.redactCardNumbers) {
      out = out.replace(this.cardRe, (m) => {
        const d = m.replace(/[ -]/g, '');
        return d.length >= 13 && d.length <= 19 && luhn(d) ? this.mask : m;
      });
    }
    return out;
  }

  redactHeaders(headers: Record<string, string>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) {
      out[k.toLowerCase()] = this.headerSet.has(k.toLowerCase()) || this.isSensitiveKey(k) ? this.mask : this.redactString(v);
    }
    return out;
  }

  redactUrl(url: string): string {
    try {
      const u = new URL(url);
      if (u.username) u.username = 'user';
      if (u.password) u.password = 'redacted';
      for (const k of [...u.searchParams.keys()]) {
        if (this.isSensitiveKey(k)) u.searchParams.set(k, this.mask);
        else u.searchParams.set(k, this.redactString(u.searchParams.get(k) ?? ''));
      }
      return u.toString().replace(/%5BREDACTED%5D/g, this.mask);
    } catch {
      return this.redactString(url);
    }
  }

  /** Redact an absolute or relative URL-ish attribute value while preserving its original shape. */
  redactUrlLike(v: string): string {
    if (/^(data:|javascript:|mailto:|tel:|#)/i.test(v)) return v.startsWith('data:') ? 'data:…' : v;
    try {
      const probe = new URL(v, 'http://x.invalid');
      if (probe.origin !== 'http://x.invalid') return this.redactUrl(v);
      const red = new URL(this.redactUrl(probe.toString()));
      return red.pathname + red.search + red.hash;
    } catch { return this.redactString(v); }
  }

  redactJson(value: unknown, depth = 0): unknown {
    if (depth > 30) return this.mask;
    if (value === null || value === undefined) return value;
    if (typeof value === 'string') return this.redactString(value);
    if (Array.isArray(value)) return value.map((v) => this.redactJson(v, depth + 1));
    if (typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[k] = this.isSensitiveKey(k) && (typeof v !== 'object' || v === null) ? this.mask : this.redactJson(v, depth + 1);
      }
      return out;
    }
    return value;
  }

  /** Redact a raw body (JSON, urlencoded or text). Returns parsed JSON where possible. */
  redactBody(contentType: string | undefined, raw: string | null | undefined, maxBytes: number): unknown {
    if (!raw) return null;
    const ct = (contentType ?? '').toLowerCase();
    const text = raw.length > maxBytes ? raw.slice(0, maxBytes) : raw;
    const truncated = raw.length > maxBytes;
    if (ct.includes('json') || /^\s*[[{]/.test(text)) {
      try { return this.redactJson(JSON.parse(text)); } catch { /* fall through (maybe truncated) */ }
    }
    if (ct.includes('x-www-form-urlencoded')) {
      const obj: Record<string, string> = {};
      for (const [k, v] of new URLSearchParams(text)) obj[k] = this.isSensitiveKey(k) ? this.mask : this.redactString(v);
      return obj;
    }
    if (ct.includes('multipart/form-data')) return '[multipart body omitted]';
    return this.redactString(text) + (truncated ? '\n…[truncated]' : '');
  }

  /** For HTML / generic text artefacts. */
  redactText(s: string): string {
    return this.redactString(s);
  }
}
