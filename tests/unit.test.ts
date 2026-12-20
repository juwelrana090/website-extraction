import { describe, it, expect } from 'vitest';
import { normalizeUrl, isSameOrigin, routeIdFor, normalizeEndpointPath } from '../src/utils/url';
import { Redactor } from '../src/security/redact';
import { resolveConfig } from '../src/config';
import { inferSchema, mergeSchemas } from '../src/network/schema';
import { SafetyPolicy, isGraphqlMutation } from '../src/security/safety';
import { classify } from '../src/network/endpoints';
import { Store } from '../src/storage/db';
import { categorize } from '../src/assets/collector';

const cfg = () => resolveConfig({ projectName: 'u', baseUrl: 'https://example.com' }, '/tmp/x');

describe('url normalization', () => {
  it('strips tracking, sorts query, drops fragments and default ports', () => {
    const a = normalizeUrl('https://Example.com:443/a/b/?z=1&a=2#frag');
    const b = normalizeUrl('https://example.com/a/b?a=2&z=1');
    expect(a).toBe(b);
  });
  it('keeps hash-routes', () => {
    expect(normalizeUrl('https://example.com/app#/users/1')).toContain('#/users/1');
  });
  it('resolves relative and rejects non-http', () => {
    expect(normalizeUrl('../x', 'https://example.com/a/b/c')).toBe('https://example.com/a/x');
    expect(normalizeUrl('javascript:alert(1)')).toBeNull();
    expect(normalizeUrl('mailto:a@b.c')).toBeNull();
  });
  it('same-origin check and stable route ids', () => {
    expect(isSameOrigin('https://example.com/x', ['https://example.com'])).toBe(true);
    expect(isSameOrigin('https://evil.com/x', ['https://example.com'])).toBe(false);
    expect(routeIdFor('https://example.com/x')).toBe(routeIdFor('https://example.com/x'));
    expect(routeIdFor('https://example.com/x')).not.toBe(routeIdFor('https://example.com/y'));
  });
  it('normalizes ids in endpoint paths', () => {
    expect(normalizeEndpointPath('/api/users/123/orders/550e8400-e29b-41d4-a716-446655440000')).toBe('/api/users/{id}/orders/{uuid}');
  });
});

describe('redaction', () => {
  const r = new Redactor(cfg().redaction);
  it('redacts sensitive keys, nested and camelCase', () => {
    const out = r.redactJson({ user: 'a', password: 'x', nested: { accessToken: 'abc', ok: 1 }, list: [{ apiKey: 'k' }] }) as any;
    expect(out.password).toBe('[REDACTED]');
    expect(out.nested.accessToken).toBe('[REDACTED]');
    expect(out.nested.ok).toBe(1);
    expect(out.list[0].apiKey).toBe('[REDACTED]');
    expect(out.user).toBe('a');
  });
  it('redacts JWTs, bearer tokens and card numbers in strings', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop';
    expect(r.redactString(`x ${jwt} y`)).not.toContain(jwt);
    expect(r.redactString('Bearer abcdefghijklmnopqrstuvwxyz0123')).not.toContain('abcdefghijklmnop');
    expect(r.redactString('card 4111 1111 1111 1111')).not.toContain('4111 1111 1111 1111');
  });
  it('redacts URL query secrets', () => {
    expect(r.redactUrlLike('https://a.com/x?token=abc&page=2')).not.toContain('abc');
    expect(r.redactUrlLike('https://a.com/x?token=abc&page=2')).toContain('page=2');
  });
  it('drops sensitive headers', () => {
    expect(r.isSensitiveKey('Authorization')).toBe(true);
    expect(r.isSensitiveKey('content-type')).toBe(false);
  });
});

describe('config validation', () => {
  it('applies defaults', () => {
    const c = cfg();
    expect(c.viewports.desktop).toEqual({ width: 1920, height: 1080 });
    expect(c.viewports.mobile).toEqual({ width: 390, height: 844 });
  });
  it('rejects invalid config with readable error', () => {
    expect(() => resolveConfig({ projectName: 'x', baseUrl: 'not a url' }, '/tmp')).toThrow(/Invalid configuration/);
    expect(() => resolveConfig({ baseUrl: 'https://a.com', crawl: { maxDepth: -1 } }, '/tmp')).toThrow(/Invalid configuration/);
  });
});

describe('schema inference', () => {
  it('infers and merges', () => {
    const a = inferSchema({ id: 1, name: 'x' });
    const b = inferSchema({ id: 2, extra: true });
    const m: any = mergeSchemas(a, b);
    expect(Object.keys(m.properties).sort()).toEqual(['extra', 'id', 'name']);
  });
});

describe('safety policy', () => {
  const s = new SafetyPolicy(cfg());
  it('denies destructive labels', () => {
    for (const l of ['Delete', 'Approve', 'Submit', 'Save', 'Pay now', 'Logout', 'Reject']) expect(s.deniedBy(l)).toBeTruthy();
    for (const l of ['Next', 'Customers', 'Overview']) expect(s.deniedBy(l)).toBeFalsy();
  });
  it('detects graphql mutations', () => {
    expect(isGraphqlMutation(JSON.stringify({ query: 'mutation X { a }' }))).toBe(true);
    expect(isGraphqlMutation(JSON.stringify({ query: 'query X { a }' }))).toBe(false);
  });
  it('excludes logout/download urls', () => {
    expect(s.urlAllowed('https://example.com/logout').ok).toBe(false);
    expect(s.urlAllowed('https://example.com/file.pdf').ok).toBe(false);
    expect(s.urlAllowed('https://example.com/app/home').ok).toBe(true);
  });
});

describe('endpoint classification', () => {
  it('flags pagination/search/graphql', () => {
    const f = classify('GET', new URL('https://a.com/api/x?page=1&q=a&sort=name'), undefined, 'application/json', {}, null);
    expect(f).toEqual(expect.arrayContaining(['pagination', 'search', 'sorting']));
    expect(classify('POST', new URL('https://a.com/graphql'), 'application/json', 'application/json', {}, { query: 'query A{a}' })).toContain('graphql');
  });
});

describe('store: route dedupe and resume', () => {
  it('dedupes routes and requeues interrupted ones', () => {
    const s = new Store(':memory:');
    expect(s.insertRoute({ id: 'a', url: 'https://x/a', pathname: '/a', query: '', depth: 0, source: 'seed' })).toBe(true);
    expect(s.insertRoute({ id: 'a', url: 'https://x/a', pathname: '/a', query: '', depth: 0, source: 'seed' })).toBe(false);
    const c = s.claimNext()!;
    expect(c.id).toBe('a');
    expect(s.claimNext()).toBeUndefined();
    expect(s.resetInProgress()).toBe(1);
    expect(s.claimNext()?.id).toBe('a');
  });
});

describe('asset categorisation', () => {
  it('categorizes', () => {
    expect(categorize('https://a/x.woff2', 'font/woff2', 'font')).toBe('fonts');
    expect(categorize('https://a/x.css', 'text/css', 'stylesheet')).toBe('css');
    expect(categorize('https://a/x.js', 'text/javascript', 'script')).toBe('js');
    expect(categorize('https://a/favicon.ico', 'image/x-icon', 'image')).toBe('icons');
    expect(categorize('https://a/x.png', 'image/png', 'image')).toBe('images');
  });
});
