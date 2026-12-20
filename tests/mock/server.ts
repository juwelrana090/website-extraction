import http from 'node:http';
import type { AddressInfo } from 'node:net';

export const TOKEN = 'mock-session-token-0123456789abcdef-SECRET';

export interface MockApp {
  url: string;
  port: number;
  stats: { deleteCalls: number; saveCalls: number; apiCalls: number; mutations: string[] };
  expire(): void;
  restore(): void;
  close(): Promise<void>;
}

const PAGE = (body: string, script = '') => `<!doctype html><html><head><meta charset="utf-8"><title>Mock CURA</title>
<link rel="icon" href="/static/icon.svg"><link rel="stylesheet" href="/static/app.css">
<style>body{font-family:sans-serif;margin:0;display:flex}nav{width:220px;background:#16324f;color:#fff;min-height:100vh;padding:8px}
nav .item{padding:8px;cursor:pointer}nav .sub{padding-left:16px}main{flex:1;padding:16px}table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:4px}
.modal{position:fixed;top:20%;left:30%;background:#fff;border:1px solid #333;padding:16px;z-index:9}.tile{display:inline-block;border:1px solid #999;padding:24px;margin:8px;cursor:pointer}</style></head>
<body>${body}<script>${script}</script></body></html>`;

const APP_SCRIPT = `
const state = { open: {} };
const MENU = [
  { label: 'Dashboard', path: '/app/home' },
  { label: 'Management', children: [ { label: 'Customers', path: '/app/customers' }, { label: 'Reports', path: '/app/reports' } ] },
  { label: 'Settings', children: [ { label: 'Profile', path: '/app/settings/profile' } ] },
];
function go(p){ history.pushState({}, '', p); render(); }
function nav(){
  return '<nav role="navigation"><div style="font-weight:bold;padding:8px">Mock Bank</div>' + MENU.map((m,i) => m.children
    ? '<div class="item" data-g="'+i+'">'+m.label+' ▾</div>' + (state.open[i] ? m.children.map(c => '<div class="item sub" data-p="'+c.path+'">'+c.label+'</div>').join('') : '')
    : '<div class="item" data-p="'+m.path+'">'+m.label+'</div>').join('') + '</nav>';
}
const ROWS = Array.from({length: 25}, (_, i) => ({ id: i+1, name: 'Customer ' + (i+1), balance: 1000 + i }));
let page = 1, tab = 'overview', q = '', META = [], poll = null;
function view(){
  const p = location.pathname;
  if (p === '/app/home') return '<h1>Dashboard</h1><div><div class="tile" data-p="/app/customers">Customers tile</div><div class="tile" data-p="/app/reports">Reports tile</div></div>';
  if (p === '/app/customers') {
    const rows = ROWS.filter(r => r.name.toLowerCase().includes(q)).slice((page-1)*10, page*10);
    return '<h1>Customers</h1><div role="tablist"><button role="tab" data-tab="overview" aria-selected="'+(tab==='overview')+'">Overview</button><button role="tab" data-tab="history" aria-selected="'+(tab==='history')+'">History</button></div>'
      + '<p id="tabbody">'+(tab==='overview'?'Overview content':'History content')+'</p>'
      + '<input type="search" placeholder="Search customers" id="q" value="'+q+'">'
      + '<table><thead><tr><th>ID</th><th>Name</th><th>Balance</th><th>Actions</th></tr></thead><tbody>'
      + rows.map(r => '<tr><td>'+r.id+'</td><td>'+r.name+'</td><td>'+r.balance+'</td><td><button class="del" data-id="'+r.id+'">Delete</button></td></tr>').join('') + '</tbody></table>'
      + '<div class="pagination"><button id="prev" aria-label="Previous page">Prev</button> <span>Page '+page+'</span> <button id="next" aria-label="Next page">Next</button></div>'
      + '<button id="add">Add Customer</button> <button id="approve">Approve All</button>';
  }
  if (p === '/app/reports') return '<h1>Reports</h1><div class="card"><h2>Monthly report</h2><p>Totals</p></div><div class="card"><h2>Annual report</h2></div>';
  if (p === '/app/settings/profile') return '<h1>Profile</h1><form id="pf"><label>Full name <input name="fullName" required></label><label>Email <input type="email" name="email"></label><label>Password <input type="password" name="pw"></label><button type="submit">Save</button></form>';
  return '<h1>Not found</h1>';
}
function render(){
  document.getElementById('root').innerHTML = nav() + '<main>' + view() + '</main>';
  const p = location.pathname;
  if (p === '/app/customers') fetch('/api/customers?page='+page+'&q='+encodeURIComponent(q)+'&sort=name&token=abc123supersecret').then(r => r.json()).catch(()=>{});
  if (p === '/app/customers') {
    fetch('/api/meta/customer-form').then(r => r.json()).then(m => { META = m.fields || []; }).catch(()=>{});
    if (!poll) poll = setInterval(() => fetch('/api/notifications').then(r => r.json()).catch(()=>{}), 1200);
  }
  if (p === '/app/reports') fetch('/api/reports/summary').then(r => r.json()).catch(()=>{});
}
document.addEventListener('click', (e) => {
  const t = e.target;
  const el = t.closest('[data-p],[data-g],[data-tab],#prev,#next,#add,#approve,.del,.close-modal');
  if (!el) return;
  if (el.dataset.g !== undefined) { state.open[el.dataset.g] = !state.open[el.dataset.g]; render(); return; }
  if (el.dataset.p) { go(el.dataset.p); return; }
  if (el.dataset.tab) { tab = el.dataset.tab; render(); return; }
  if (el.id === 'prev') { page = Math.max(1, page-1); render(); return; }
  if (el.id === 'next') { page = page+1; render(); return; }
  if (el.id === 'add') { const d = document.createElement('div'); d.className='modal'; d.setAttribute('role','dialog'); d.innerHTML='<h2>New customer</h2>'+META.map(f => '<label>'+f.label+' <input name="'+f.name+'" type="'+(f.type==='number'?'number':'text')+'"'+(f.required?' required':'')+'></label>').join('')+'<button class="close-modal">Cancel</button><button id="save" type="button">Save</button>'; document.body.appendChild(d); return; }
  if (el.classList.contains('close-modal')) { el.closest('.modal').remove(); return; }
  if (el.id === 'approve') { fetch('/api/customers/approve', {method:'POST'}); return; }
  if (el.classList.contains('del')) { if (confirm('Really delete?')) fetch('/api/customers/'+el.dataset.id, {method:'DELETE'}); return; }
});
document.addEventListener('input', (e) => { if (e.target.id === 'q') { q = e.target.value.toLowerCase(); render(); document.getElementById('q').focus(); } });
window.addEventListener('popstate', render);
render();
`;

export async function startMockApp(): Promise<MockApp> {
  let expired = false;
  const stats = { deleteCalls: 0, saveCalls: 0, apiCalls: 0, mutations: [] as string[] };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const cookie = req.headers.cookie ?? '';
    const authed = !expired && cookie.includes(`sid=${TOKEN}`);
    const json = (code: number, body: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };

    if (url.pathname === '/static/app.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end('body{background:#fff}'); }
    if (url.pathname === '/static/icon.svg') { res.writeHead(200, { 'content-type': 'image/svg+xml' }); return res.end('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8"/></svg>'); }
    if (url.pathname === '/static/icon-copy.svg') { res.writeHead(200, { 'content-type': 'image/svg+xml' }); return res.end('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8"/></svg>'); }
    if (url.pathname === '/login') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(PAGE('<main><h1>Sign in</h1><form><input name="user"><input type="password" name="password"><button>Login</button></form></main>')); }

    if (url.pathname.startsWith('/api/')) {
      stats.apiCalls++;
      if (!authed) return json(401, { error: 'unauthorized' });
      if (req.method !== 'GET') {
        stats.mutations.push(`${req.method} ${url.pathname}`);
        if (req.method === 'DELETE') stats.deleteCalls++; else stats.saveCalls++;
        return json(200, { ok: true });
      }
      if (url.pathname === '/api/customers') return json(200, { data: Array.from({ length: 10 }, (_, i) => ({ id: i + 1, name: `Customer ${i + 1}`, email: `c${i + 1}@example.com`, balance: 1000 + i, createdAt: '2024-01-01T00:00:00Z' })), page: Number(url.searchParams.get('page') ?? 1), total: 25, authToken: TOKEN });
      if (url.pathname === '/api/meta/customer-form') return json(200, { fields: [{ name: 'fullName', label: 'Full name', type: 'text', required: true }, { name: 'creditLimit', label: 'Credit limit', type: 'number', required: false }, { name: 'segment', label: 'Segment', type: 'select', required: true, options: ['Retail', 'SME'] }] });
      if (url.pathname === '/api/notifications') return json(200, { unread: 3 });
      if (url.pathname === '/api/reports/summary') return json(200, { total: 5, byMonth: [1, 2, 3] });
      return json(404, { error: 'nf' });
    }

    if (url.pathname.startsWith('/app')) {
      if (!authed) { res.writeHead(302, { location: '/login' }); return res.end(); }
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end(PAGE('<div id="root"></div><img src="/static/icon.svg" width="1" height="1" alt=""><img src="/static/icon-copy.svg" width="1" height="1" alt="">', APP_SCRIPT));
    }
    if (url.pathname === '/') { res.writeHead(302, { location: '/app/home' }); return res.end(); }
    res.writeHead(404); res.end('not found');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`, port, stats,
    expire: () => { expired = true; }, restore: () => { expired = false; },
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
  };
}
