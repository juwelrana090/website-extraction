import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyEnv, loadDotEnv, resolveConfig, parseSiteType } from '../src/config';

const base = { projectName: 'flex', baseUrl: 'https://default.example.com', startPaths: ['/'] };

describe('env configuration', () => {
  it('applies customer / admin profiles with separate session, db and project', () => {
    const env = { WX_PROFILE: 'customer', WX_CUSTOMER_BASE_URL: 'https://c.example.com', WX_CUSTOMER_START_PATHS: '/home, /loans', WX_CUSTOMER_PROJECT_NAME: 'flex-customer' };
    const c = resolveConfig(applyEnv(base, env), '/tmp/x');
    expect(c.baseUrl).toBe('https://c.example.com');
    expect(c.startPaths).toEqual(['/home', '/loans']);
    expect(c.projectName).toBe('flex-customer');
    const a = resolveConfig(applyEnv(base, { WX_PROFILE: 'admin', WX_ADMIN_BASE_URL: 'https://a.example.com' }), '/tmp/x');
    expect(a.projectName).toBe('flex-admin');
    expect(c.abs.storageState).not.toBe(a.abs.storageState);
    expect(c.abs.database).not.toBe(a.abs.database);
    expect(c.abs.exportDir).not.toBe(a.abs.exportDir);
  });
  it('errors clearly when profile URL missing', () => {
    expect(() => applyEnv(base, { WX_PROFILE: 'admin' })).toThrow(/WX_ADMIN_BASE_URL/);
  });
  it('generic overrides win and file config untouched without env', () => {
    expect(applyEnv(base, {})).toEqual(expect.objectContaining({ baseUrl: base.baseUrl }));
    const o = resolveConfig(applyEnv(base, { WX_BASE_URL: 'https://z.example.com', WX_MAX_ROUTES: '50', WX_HEADLESS: 'false', WX_DENY_LABELS: '\\bdisburse2\\b' }), '/tmp/x');
    expect(o.baseUrl).toBe('https://z.example.com');
    expect(o.crawl.maxRoutes).toBe(50);
    expect(o.browser.headless).toBe(false);
    expect(o.interactions.denyLabelPatterns).toContain('\\bdisburse2\\b');
    expect(o.interactions.denyLabelPatterns.length).toBeGreaterThan(5);
  });
  it('parses .env without overriding shell vars', () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'wxenv-'));
    fs.writeFileSync(path.join(d, '.env'), '# c\nA=1\nB="two words"\nC=3 # note\nexport D=4\nA2=x\n');
    const env: NodeJS.ProcessEnv = { A2: 'shell' };
    loadDotEnv(d, env);
    expect(env).toMatchObject({ A: '1', B: 'two words', C: '3', D: '4', A2: 'shell' });
  });
  it('site type: default authenticated, env + profile override, aliases, invalid rejected', () => {
    expect(resolveConfig(applyEnv(base, {}), '/tmp/x').siteType).toBe('authenticated');
    expect(resolveConfig(applyEnv(base, { WX_SITE_TYPE: 'public' }), '/tmp/x').siteType).toBe('public');
    const p = resolveConfig(applyEnv(base, { WX_PROFILE: 'customer', WX_CUSTOMER_BASE_URL: 'https://c.example.com', WX_CUSTOMER_SITE_TYPE: 'Anonymous' }), '/tmp/x');
    expect(p.siteType).toBe('public');
    expect(parseSiteType('private')).toBe('authenticated');
    expect(() => parseSiteType('maybe')).toThrow(/Invalid site type/);
  });
});
