import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { slug, uniqueId, cleanBaseUrl, parseStartPath, targetOf, targetEnv } from '../src/ui/registry';
import { createDashboard } from '../src/ui/server';

describe('registry helpers', () => {
  it('slug / uniqueId', () => {
    expect(slug('My Flex!! Admin')).toBe('my-flex-admin');
    expect(uniqueId('a', ['a', 'a-2'])).toBe('a-3');
  });
  it('cleanBaseUrl / parseStartPath', () => {
    expect(cleanBaseUrl('https://x.com/path/?q=1')).toBe('https://x.com/path');
    expect(cleanBaseUrl('https://x.com/')).toBe('https://x.com');
    expect(() => cleanBaseUrl('ftp://x')).toThrow();
    expect(parseStartPath('/admin', 'https://x.com')).toEqual({ path: '/admin' });
    expect(parseStartPath('https://other.com/a', 'https://x.com').origin).toBe('https://other.com');
  });
  it('targetEnv gives isolated per-panel env', () => {
    const site = { id: 's', name: 'S', baseUrl: 'https://x.com', createdAt: '', panels: [] };
    const a = targetEnv(targetOf(site as any, { id: 'admin', label: 'A', siteType: 'authenticated', startPaths: ['/a'], createdAt: '' }));
    const b = targetEnv(targetOf(site as any, { id: 'cust', label: 'C', siteType: 'public', startPaths: ['/c', '/d'], createdAt: '' }));
    expect(a.WX_PROJECT_NAME).toBe('s-admin');
    expect(b.WX_PROJECT_NAME).toBe('s-cust');
    expect(a.WX_STORAGE_STATE).not.toBe(b.WX_STORAGE_STATE);
    expect(b.WX_START_PATHS).toBe('/c,/d');
    expect(b.WX_SITE_TYPE).toBe('public');
  });
});

describe('dashboard API', () => {
  let root: string, base: string, close: () => void;
  const call = async (m: string, u: string, b?: unknown) => {
    const r = await fetch(base + u, { method: m, headers: b ? { 'content-type': 'application/json' } : {}, body: b ? JSON.stringify(b) : undefined });
    return { status: r.status, body: await r.json().catch(() => ({})) as any };
  };
  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-dash-'));
    fs.mkdirSync(path.join(root, 'config'));
    fs.copyFileSync(path.resolve(__dirname, '../config/default.config.json'), path.join(root, 'config/default.config.json'));
    const d = createDashboard(root, { port: 0 });
    await new Promise<void>((ok) => d.server.listen(0, '127.0.0.1', ok));
    const port = (d.server.address() as AddressInfo).port;
    base = `http://127.0.0.1:${port}`;
    close = () => { d.shutdown(); d.server.close(); };
  });
  afterAll(() => { close(); fs.rmSync(root, { recursive: true, force: true }); });

  it('creates a site with two panels and lists them', async () => {
    const r = await call('POST', '/api/sites', { name: 'Flex', baseUrl: 'https://flex.example.com/x', panels: [{ label: 'Admin', siteType: 'authenticated', startPaths: '/admin' }, { label: 'Customer', siteType: 'public', startPaths: '/' }] });
    expect(r.status).toBe(201);
    expect(r.body.keys).toEqual(['flex-admin', 'flex-customer']);
    const s = (await call('GET', '/api/state')).body;
    const flex = s.sites.find((x: any) => x.id === 'flex');
    expect(flex.baseUrl).toBe('https://flex.example.com/x');
    expect(flex.panels.map((p: any) => p.state)).toEqual(['needs-login', 'ready']);
  });
  it('validates input', async () => {
    expect((await call('POST', '/api/sites', { name: '', baseUrl: 'https://a.com' })).status).toBe(400);
    expect((await call('POST', '/api/sites', { name: 'X', baseUrl: 'nope' })).status).toBe(400);
    expect((await call('POST', '/api/targets/nope/action', { action: 'start' })).status).toBe(404);
  });
  it('refuses login on public panels and unknown actions', async () => {
    expect((await call('POST', '/api/targets/flex-customer/action', { action: 'login' })).status).toBe(400);
    expect((await call('POST', '/api/targets/flex-customer/action', { action: 'wat' })).status).toBe(400);
  });
  it('archive refuses when empty; clear is safe; files route blocks traversal', async () => {
    expect((await call('POST', '/api/targets/flex-admin/archive')).status).toBe(400);
    expect((await call('POST', '/api/targets/flex-admin/clear', {})).status).toBe(200);
    expect((await fetch(base + '/files/..%2Fdata%2Fsites.json')).status).toBe(404);
    expect((await fetch(base + '/files/x/auth/storage-state.json')).status).toBe(404);
  });
  it('archives and clears real data', async () => {
    const exp = path.join(root, 'exports', 'flex-admin');
    fs.mkdirSync(exp, { recursive: true });
    fs.writeFileSync(path.join(exp, 'a.txt'), 'hi');
    const a = await call('POST', '/api/targets/flex-admin/archive');
    expect(a.status).toBe(200);
    expect(fs.existsSync(exp)).toBe(false);
    const list = (await call('GET', '/api/targets/flex-admin/archives')).body;
    expect(list).toHaveLength(1);
    expect(fs.existsSync(path.join(root, 'archive', 'flex-admin', list[0].id, 'exports', 'a.txt'))).toBe(true);
    expect((await call('DELETE', `/api/targets/flex-admin/archives/${list[0].id}`)).status).toBe(200);
    expect((await call('DELETE', '/api/targets/flex-admin/archives/not-an-id')).status).toBe(400);
  });
  it('imports a login session and rejects junk', async () => {
    expect((await call('POST', '/api/targets/flex-admin/session', { state: '{"x":1}' })).status).toBe(400);
    const r = await call('POST', '/api/targets/flex-admin/session', { state: JSON.stringify({ cookies: [{ name: 'a' }], origins: [] }) });
    expect(r.status).toBe(200);
    expect(fs.existsSync(path.join(root, 'auth', 'storage-state.flex-admin.json'))).toBe(true);
    expect((await call('GET', '/api/state')).body.sites.find((x: any) => x.id === 'flex').panels[0].sessionSaved).toBe(true);
  });
  it('rejects cross-origin writes and serves the UI', async () => {
    const r = await fetch(base + '/api/sites', { method: 'POST', headers: { origin: 'http://evil.com', 'content-type': 'application/json' }, body: '{}' });
    expect(r.status).toBe(403);
    expect((await fetch(base + '/')).status).toBe(200);
  });
  it('edits panel and removes site', async () => {
    expect((await call('PATCH', '/api/sites/flex/panels/admin', { label: 'Admin', siteType: 'public', startPaths: 'https://admin.example.com/home' })).status).toBe(200);
    const p = (await call('GET', '/api/state')).body.sites.find((x: any) => x.id === 'flex').panels[0];
    expect(p.siteType).toBe('public');
    expect(p.baseUrl).toBe('https://admin.example.com');
    expect((await call('DELETE', '/api/sites/flex?data=delete')).status).toBe(200);
    expect((await call('GET', '/api/state')).body.sites.find((x: any) => x.id === 'flex')).toBeUndefined();
  });
});
