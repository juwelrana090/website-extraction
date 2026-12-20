'use strict';
const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const STATE_LABEL = { running: 'Tracking', 'awaiting-login': 'Waiting for login', 'needs-login': 'Needs login', ready: 'Ready', completed: 'Completed', partial: 'Partial', failed: 'Stopped / failed' };
let S = null, view = 'overview', cur = null, tab = 'monitor';
let logSince = 0, logKey = null, routeQ = { status: 'all', q: '', page: 1, size: 50 };

async function api(url, method = 'GET', body) {
  const r = await fetch(url, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.ok === false) throw new Error(j.error || r.statusText);
  return j;
}
function toast(msg, err) { const d = document.createElement('div'); d.className = 'toast' + (err ? ' err' : ''); d.textContent = msg; $('#toast').appendChild(d); setTimeout(() => d.remove(), err ? 6000 : 3000); }
async function run(fn, ok) { try { await fn(); if (ok) toast(ok); await refresh(); } catch (e) { toast(e.message, true); } }
const fmtDur = (s) => { if (s == null) return '–'; const m = Math.floor(s / 60); return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : m ? `${m}m ${s % 60}s` : `${s}s`; };
const fmtSize = (n) => n > 1e9 ? (n / 1e9).toFixed(1) + ' GB' : n > 1e6 ? (n / 1e6).toFixed(1) + ' MB' : Math.ceil(n / 1e3) + ' KB';
const findPanel = (k) => S.sites.flatMap((s) => s.panels.map((p) => ({ ...p, site: s }))).find((p) => p.key === k);

const setHtml = (el, h) => { if (el && el.dataset.h !== h) { el.innerHTML = h; el.dataset.h = h; } };
function bar(p) {
  const t = p.total || 1;
  return `<div class="bar ${p.state === 'running' ? 'live' : ''}"><i class="d" style="width:${(p.counts.done || 0) / t * 100}%"></i><i class="f" style="width:${(p.counts.failed || 0) / t * 100}%"></i></div>
  <div class="nums">${p.finished}/${p.total} pages · ${p.pct}%${p.counts.failed ? ` · <span style="color:var(--bad)">${p.counts.failed} failed</span>` : ''}${p.rate ? ` · ${p.rate.toFixed(1)}/min` : ''}${p.eta ? ` · ETA ${fmtDur(p.eta)}` : ''}</div>`;
}
function actions(p) {
  const run_ = p.state === 'running' || p.state === 'awaiting-login';
  const b = [];
  if (p.state === 'awaiting-login') b.push(`<button class="btn sm primary" data-a="enter" data-k="${p.key}">✔ I'm logged in</button>`);
  if (run_) b.push(`<button class="btn sm danger" data-a="stop" data-k="${p.key}">■ Stop</button>`);
  else {
    if (p.state === 'needs-login') b.push(`<button class="btn sm primary" data-a="login" data-k="${p.key}">🔑 Connect / Login</button>`);
    b.push(`<button class="btn sm ${p.state === 'needs-login' ? '' : 'primary'}" data-a="start" data-k="${p.key}">▶ ${p.state === 'completed' ? 'Re-run' : p.total ? 'Resume' : 'Start'}</button>`);
  }
  b.push(`<button class="btn sm" data-open="${p.key}">Open</button>`);
  return b.join('');
}
function panelRow(p) {
  return `<div class="panel">
    <div><span class="nm" data-open="${p.key}">${esc(p.label)}</span> <span class="chip t-${p.siteType}">${p.siteType === 'public' ? 'public' : 'login'}</span><small>${esc(p.startPaths.join(', '))}</small></div>
    <div><span class="chip s-${p.state}">${STATE_LABEL[p.state]}</span></div>
    <div>${bar(p)}</div><div class="acts">${actions(p)}</div></div>`;
}
function renderOverview() {
  const t = S.totals;
  const k = (n, l) => `<div class="kpi"><b>${n}</b><span>${l}</span></div>`;
  const kp = `<div class="grid kpis">${k(t.sites, 'Websites')}${k(t.panels, 'Panels')}${k(t.running, 'Tracking now')}${k(t.needsLogin, 'Need login')}${k(t.routes, 'Pages found')}${k(t.done, 'Extracted')}${k(t.pending, 'Pending')}${k(t.failed, 'Failed')}${k(t.screenshots, 'Screenshots')}${k(t.endpoints, 'API endpoints')}</div>`;
  if (!S.sites.length) return kp + `<div class="card empty"><b>No websites yet</b>Add a website, connect each panel (admin / customer / public), and tracking starts.<br><br><button class="btn primary" onclick="addSite()">+ Add website</button></div>`;
  return kp + S.sites.map(siteCard).join('');
}
function siteCard(s) {
  return `<div class="card site"><div class="site-h"><div><h3>${esc(s.name)}</h3><small>${esc(s.baseUrl)}${s.notes ? ' · ' + esc(s.notes) : ''}</small></div>
    <div class="acts"><button class="btn sm" data-addpanel="${s.id}">+ Panel</button><button class="btn sm" data-editsite="${s.id}">Edit</button><button class="btn sm danger" data-delsite="${s.id}">Remove</button></div></div>
    ${s.panels.map(panelRow).join('') || '<div class="empty">No panels</div>'}</div>`;
}
function renderSites() { return S.sites.length ? S.sites.map(siteCard).join('') : renderOverview(); }

async function renderHistory() {
  const h = await api('/api/history');
  const body = h.length ? `<table><tr><th>When</th><th>Panel</th><th>Run</th><th>Result</th><th>Pages</th><th>Time</th></tr>${h.map((x) => `<tr><td>${new Date(x.endedAt).toLocaleString()}</td><td>${esc(x.site)} · ${esc(x.panel)}</td><td>${esc(x.steps.join(' → '))}</td><td><span class="chip ${x.exitCode === 0 ? 's-completed' : x.exitCode === 3 ? 's-needs-login' : 's-failed'}">${x.exitCode === 0 ? 'OK' : x.exitCode === 3 ? 'Login needed' : 'Exit ' + x.exitCode}</span></td><td>${x.counts.done || 0} done / ${x.counts.failed || 0} failed</td><td>${fmtDur(x.seconds)}</td></tr>`).join('')}</table>` : '<div class="card empty"><b>No history yet</b></div>';
  $('#view').innerHTML = `<div class="filters"><button class="btn danger sm" id="clrHist">Clear all history</button></div>${body}`;
  const c = $('#clrHist'); if (c) c.onclick = () => confirm('Delete run history for all panels? (extracted data stays)') && run(() => api('/api/history', 'DELETE'), 'History cleared').then(renderHistory);
}

/* ---- panel detail */
function renderDetail() {
  const p = findPanel(cur);
  if (!p) { cur = null; return setView('overview'); }
  const st = p.state, active = st === 'running' || st === 'awaiting-login';
  $('#title').textContent = `${p.site.name} · ${p.label}`;
  const cnt = p.counts;
  if (!$('#dhead') || $('#view').dataset.k !== p.key) {
    $('#view').dataset.k = p.key; $('#view').dataset.h = '';
    $('#view').innerHTML = '<a class="back" id="back">← All websites</a><div class="card" id="dhead"></div><div class="tabs" id="dtabs"></div><div id="tabbody"></div>';
    $('#back').onclick = () => { $('#view').dataset.k = ''; setView('sites'); };
  }
  setHtml($('#dhead'), `<div style="display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;align-items:center">
    <div><span class="chip s-${st}">${STATE_LABEL[st]}</span> <span class="chip t-${p.siteType}">${p.siteType}</span> <span class="mut">${esc(p.baseUrl)}</span></div>
    <div class="acts">${actions(p).replace(/<button class="btn sm" data-open[^>]*>Open<\/button>/, '')}
      <button class="btn sm" data-editpanel="${p.key}">Settings</button></div></div>
    <div style="margin-top:12px">${bar(p)}</div>
    <div class="stats"><div><b>${p.total}</b><span>Pages found</span></div><div><b>${cnt.done || 0}</b><span>Extracted</span></div><div><b>${(cnt.pending || 0) + (cnt.in_progress || 0)}</b><span>Pending</span></div><div><b>${cnt.failed || 0}</b><span>Failed</span></div><div><b>${cnt.skipped || 0}</b><span>Skipped</span></div><div><b>${p.screenshots}</b><span>Screenshots</span></div><div><b>${p.endpoints}</b><span>API endpoints</span></div><div><b>${p.requests}</b><span>Requests</span></div></div>
    ${p.job ? `<div class="mut">Job: ${esc(p.job.label)} · step <b>${p.job.step}</b>${p.job.queued.length ? ' → ' + p.job.queued.join(' → ') : ''} · ${fmtDur(p.job.elapsed)}</div>` : ''}`);
  setHtml($('#dtabs'), ['monitor', 'routes', 'outputs', 'archives'].map((x) => `<a data-tab="${x}" class="${tab === x ? 'on' : ''}">${{ monitor: 'Live monitor', routes: `Pages (${p.total})`, outputs: 'Outputs', archives: `Archives (${p.archives})` }[x]}</a>`).join(''));
  renderTab(p).catch((e) => toast(e.message, true));
}
async function renderTab(p) {
  const el = $('#tabbody');
  if (el.dataset.tab !== tab) { el.dataset.tab = tab; el.dataset.h = ''; el.innerHTML = ''; }
  if (tab === 'monitor') {
    if (!$('#log')) { el.innerHTML = '<div class="log" id="log"></div>'; logSince = 0; }
    if (logKey !== p.key) { logKey = p.key; logSince = 0; $('#log').textContent = ''; }
    const l = await api(`/api/targets/${p.key}/log?since=${logSince}`);
    if (l.reset) { logSince = 0; $('#log').textContent = ''; return; }
    const lg = $('#log'), atEnd = lg.scrollTop + lg.clientHeight >= lg.scrollHeight - 30;
    for (const x of l.lines) lg.append(`${new Date(x.t).toLocaleTimeString()}  ${x.s}\n`);
    logSince = l.last; if (atEnd) lg.scrollTop = lg.scrollHeight;
  } else if (tab === 'routes') {
    const r = await api(`/api/targets/${p.key}/routes?` + new URLSearchParams(routeQ));
    const sc = r.statusCounts;
    if (document.activeElement && document.activeElement.id === 'rq') return;
    setHtml(el, `<div class="filters">${['all', 'done', 'pending', 'in_progress', 'failed', 'skipped'].filter((s) => s === 'all' || sc[s]).map((s) => `<span class="pill ${routeQ.status === s ? 'on' : ''}" data-st="${s}">${s} ${sc[s] || 0}</span>`).join('')}<input id="rq" placeholder="Search path or title…" value="${esc(routeQ.q)}"></div>
    ${r.items.length ? `<table><tr><th></th><th>Path</th><th>Label</th><th>Status</th><th>Depth</th></tr>${r.items.map((i) => `<tr class="row" data-rid="${esc(i.id)}"><td>${i.thumb ? `<img class="th" loading="lazy" src="${i.thumb}">` : ''}</td><td>${esc(i.pathname)}</td><td>${esc(i.label)}${i.error ? `<div class="mut" style="color:var(--bad)">${esc(i.error.slice(0, 90))}</div>` : ''}</td><td><span class="chip s-${i.status}">${i.status}</span></td><td>${i.depth}</td></tr>`).join('')}</table>` : '<div class="card empty">No pages match.</div>'}
    <div class="pager"><button class="btn sm" id="pgp" ${r.page <= 1 ? 'disabled' : ''}>‹ Prev</button><span>Page ${r.page} / ${r.pages} · ${r.total} pages</span><button class="btn sm" id="pgn" ${r.page >= r.pages ? 'disabled' : ''}>Next ›</button></div>`);
    const q = $('#rq'); if (!q) return; q.onkeydown = (e) => { if (e.key === 'Enter') { routeQ.q = q.value; routeQ.page = 1; renderTab(p); } };
    $('#pgp').onclick = () => { routeQ.page--; renderTab(p); }; $('#pgn').onclick = () => { routeQ.page++; renderTab(p); };
  } else if (tab === 'outputs') {
    const o = p.outputs;
    setHtml(el, `<div class="card"><p>Hand these to your AI to build the panel.</p><div class="acts" style="justify-content:flex-start">
      ${o.zip ? `<a class="btn primary" href="${o.zipUrl}">⬇ Download ZIP</a>` : '<span class="mut">ZIP not built yet.</span>'}
      ${o.blueprint ? `<a class="btn" target="_blank" href="${o.blueprintUrl}">Open blueprint</a>` : ''}
      <button class="btn" data-a="report" data-k="${p.key}">Regenerate docs</button><button class="btn" data-a="export" data-k="${p.key}">Rebuild ZIP</button></div>
      <hr style="border:0;border-top:1px solid var(--line);margin:16px 0"><div class="acts" style="justify-content:flex-start">
      <button class="btn" data-a="extract-fresh" data-k="${p.key}">Re-extract everything</button>
      <button class="btn" data-a="inspect" data-k="${p.key}">Check connection</button>
      ${p.siteType === 'authenticated' ? `<button class="btn" data-a="clear-login" data-k="${p.key}" ${p.sessionSaved ? '' : 'disabled'}>Forget saved login</button>` : ''}
      ${p.siteType === 'authenticated' ? `<button class="btn primary" data-remote="${p.key}">🖥 Remote login</button><button class="btn" data-import="${p.key}">⬆ Import login session</button>` : ''}
      <button class="btn" data-archive="${p.key}" ${o.hasData ? '' : 'disabled'}>📦 Archive current data</button>
      <button class="btn danger" data-clear="${p.key}" ${o.hasData ? '' : 'disabled'}>🗑 Delete data</button></div></div>`);
  } else if (tab === 'archives') {
    const a = await api(`/api/targets/${p.key}/archives`);
    setHtml(el, a.length ? `<table><tr><th>Archived</th><th>Pages</th><th>Screenshots</th><th>Size</th><th></th></tr>${a.map((x) => `<tr><td>${x.archivedAt ? new Date(x.archivedAt).toLocaleString() : x.id}</td><td>${x.counts ? (x.counts.done || 0) + ' done / ' + Object.values(x.counts).reduce((s, n) => s + n, 0) : '–'}</td><td>${x.screenshots}</td><td>${fmtSize(x.size)}</td><td><button class="btn sm danger" data-delarc="${x.id}" data-k="${p.key}">Delete</button></td></tr>`).join('')}</table><p class="mut">Archives are stored in <code>archive/${esc(p.project)}/</code> on disk.</p>` : '<div class="card empty"><b>No archives</b>Archive current data to keep it separate before a fresh run.</div>');
  }
}

/* ---- routes drawer */
async function openRoute(id) {
  const d = await api(`/api/targets/${cur}/routes/${encodeURIComponent(id)}`);
  const dr = $('#drawer'); dr.classList.remove('hidden');
  dr.innerHTML = `<div class="box"><button class="btn sm" id="dx" style="float:right">Close</button><h2 style="margin-top:0">${esc(d.pathname)}</h2><div class="mut">${esc(d.label)} · <span class="chip s-${d.status}">${d.status}</span></div><div class="mut">${esc(d.url)}</div>
  ${d.error ? `<p style="color:var(--bad)">${esc(d.error)}</p>` : ''}
  <div class="shots">${d.shots.filter((s) => s.kind !== 'full' || true).map((s) => `<figure><a target="_blank" href="${s.url}"><img loading="lazy" src="${s.url}"></a><figcaption>${esc(s.viewport)} ${esc(s.state || '')}</figcaption></figure>`).join('')}</div>
  <h3>Page notes</h3><pre class="notes">${esc(d.notes || 'No notes yet.')}</pre></div>`;
  $('#dx').onclick = () => dr.classList.add('hidden'); dr.onclick = (e) => { if (e.target === dr) dr.classList.add('hidden'); };
}

/* ---- modals */
function modal(html) { const m = $('#modal'); m.innerHTML = `<div class="box">${html}</div>`; m.classList.remove('hidden'); m.onclick = (e) => { if (e.target === m) closeModal(); }; }
function closeModal() { $('#modal').classList.add('hidden'); }
function panelForm(p = {}, i = 0) {
  return `<div class="pbox" data-pf><div class="r"><div><label>Panel name</label><input name="label" value="${esc(p.label || '')}" placeholder="Admin / Customer / Public"></div>
  <div><label>Type</label><select name="siteType"><option value="authenticated" ${p.siteType !== 'public' ? 'selected' : ''}>Needs login (authenticated)</option><option value="public" ${p.siteType === 'public' ? 'selected' : ''}>Public (no login)</option></select></div></div>
  <label>Start paths or full URLs (one per line)</label><textarea name="startPaths" rows="2" placeholder="/dashboard">${esc((p.startPaths || ['/']).join('\n'))}</textarea>
  ${p.__full ? `<div class="r"><div><label>Max pages</label><input name="maxRoutes" type="number" value="${p.maxRoutes ?? ''}" placeholder="default"></div><div><label>Max depth</label><input name="maxDepth" type="number" value="${p.maxDepth ?? ''}" placeholder="default"></div></div><label>Login URL patterns (comma separated, optional)</label><input name="loginUrlPatterns" value="${esc((p.loginUrlPatterns || []).join(', '))}"><label>Skip URLs — never scrape these (one per line; text or regex, e.g. /logout, /customer/login/, \\.pdf)</label><textarea name="skipPatterns" rows="3" placeholder="/logout&#10;/admin/customer/login/">${esc((p.skipPatterns || []).join('\n'))}</textarea>` : ''}</div>`;
}
const readPanel = (el) => { const o = {}; el.querySelectorAll('[name]').forEach((f) => { o[f.name] = f.value; }); return o; };
window.addSite = () => {
  modal(`<h2>Add website</h2><label>Name</label><input id="sn" placeholder="My Flex"><label>Base URL</label><input id="su" placeholder="https://app.example.com"><label>Notes (optional)</label><input id="sno">
  <div style="margin-top:14px"><b>Panels</b> <span class="mut">— one per login (e.g. Admin and Customer)</span></div><div id="pf">${panelForm({ label: 'Admin' })}</div>
  <button class="btn sm" id="apf">+ Another panel</button><div class="foot"><button class="btn" onclick="closeModal()">Cancel</button><button class="btn primary" id="ssv">Add &amp; connect</button></div>`);
  $('#apf').onclick = () => $('#pf').insertAdjacentHTML('beforeend', panelForm({ label: '' }));
  $('#ssv').onclick = () => run(async () => {
    const panels = [...document.querySelectorAll('[data-pf]')].map(readPanel).filter((p) => p.label.trim());
    await api('/api/sites', 'POST', { name: $('#sn').value, baseUrl: $('#su').value, notes: $('#sno').value, panels });
    closeModal(); setView('sites');
  }, 'Website added — press “Connect / Login” on each panel');
};
function editSite(id) {
  const s = S.sites.find((x) => x.id === id);
  modal(`<h2>Edit website</h2><label>Name</label><input id="sn" value="${esc(s.name)}"><label>Base URL</label><input id="su" value="${esc(s.baseUrl)}"><label>Notes</label><input id="sno" value="${esc(s.notes)}"><div class="foot"><button class="btn" onclick="closeModal()">Cancel</button><button class="btn primary" id="ssv">Save</button></div>`);
  $('#ssv').onclick = () => run(async () => { await api('/api/sites/' + id, 'PATCH', { name: $('#sn').value, baseUrl: $('#su').value, notes: $('#sno').value }); closeModal(); }, 'Saved');
}
function addPanel(id) {
  modal(`<h2>Add panel</h2>${panelForm({ label: '' })}<div class="foot"><button class="btn" onclick="closeModal()">Cancel</button><button class="btn primary" id="ssv">Add</button></div>`);
  $('#ssv').onclick = () => run(async () => { await api(`/api/sites/${id}/panels`, 'POST', readPanel($('[data-pf]'))); closeModal(); }, 'Panel added');
}
function editPanel(key) {
  const p = findPanel(key);
  modal(`<h2>Panel settings</h2>${panelForm({ ...p, ...p.settings, __full: true })}<div class="foot"><button class="btn danger" id="dp" style="margin-right:auto">Remove panel</button><button class="btn" onclick="closeModal()">Cancel</button><button class="btn primary" id="ssv">Save</button></div>`);
  $('#ssv').onclick = () => run(async () => { await api(`/api/sites/${p.siteId}/panels/${p.panelId}`, 'PATCH', readPanel($('[data-pf]'))); closeModal(); }, 'Saved');
  $('#dp').onclick = () => confirm('Remove this panel? Extracted data stays on disk.') && run(async () => { await api(`/api/sites/${p.siteId}/panels/${p.panelId}`, 'DELETE'); closeModal(); cur = null; setView('sites'); }, 'Panel removed');
}

/* ---- events */
document.addEventListener('click', (e) => {
  const t = e.target.closest('[data-a],[data-open],[data-tab],[data-st],[data-rid],[data-addpanel],[data-editsite],[data-delsite],[data-editpanel],[data-archive],[data-clear],[data-delarc],[data-import],[data-remote]');
  if (!t) return; const d = t.dataset;
  if (d.a) {
    let a = d.a, body = {};
    if (a === 'extract-fresh') { if (!confirm('Re-extract every page from scratch?')) return; a = 'extract'; body.fresh = true; }
    if (a === 'clear-login' && !confirm('Forget the saved login for this panel?')) return;
    return run(() => api(`/api/targets/${d.k}/action`, 'POST', { action: a, ...body }), a === 'start' ? 'Tracking started' : a === 'login' ? 'Browser opened — log in, then click “I’m logged in”' : '');
  }
  if (d.open) { cur = d.open; tab = 'monitor'; logKey = null; routeQ = { status: 'all', q: '', page: 1, size: 50 }; return setView('detail'); }
  if (d.tab) { tab = d.tab; return renderDetail(); }
  if (d.st) { routeQ.status = d.st; routeQ.page = 1; return renderTab(findPanel(cur)); }
  if (d.rid) return openRoute(d.rid).catch((x) => toast(x.message, true));
  if (d.remote) return remoteLogin(d.remote);
  if (d.import) {
    modal(`<h2>Import login session</h2><p class="mut">Log in on your own computer (run this tool locally, press “Connect / Login”), then upload <code>auth/storage-state.${esc(findPanel(d.import).project)}.json</code> here. It contains your session cookies — treat it like a password.</p><input type="file" id="sf" accept=".json,application/json"><div class="foot"><button class="btn" onclick="closeModal()">Cancel</button><button class="btn primary" id="ssv">Import</button></div>`);
    $('#ssv').onclick = () => run(async () => { const f = $('#sf').files[0]; if (!f) throw new Error('Choose the JSON file first'); const r = await api(`/api/targets/${d.import}/session`, 'POST', { state: await f.text() }); closeModal(); toast(`Imported ${r.cookies} cookies — press Start`); });
    return;
  }
  if (d.addpanel) return addPanel(d.addpanel);
  if (d.editsite) return editSite(d.editsite);
  if (d.editpanel) return editPanel(d.editpanel);
  if (d.delsite) { const s = S.sites.find((x) => x.id === d.delsite); const wipe = confirm(`Remove “${s.name}”?\n\nOK = also delete its extracted data & saved logins.\nCancel = go back.`); if (!wipe) return; return run(() => api(`/api/sites/${d.delsite}?data=delete`, 'DELETE'), 'Website removed'); }
  if (d.archive) return run(() => api(`/api/targets/${d.archive}/archive`, 'POST'), 'Archived — panel is now clean');
  if (d.clear) { if (!confirm('Permanently delete extracted pages, screenshots and ZIP for this panel? This cannot be undone.\n(Archive first to keep a copy.)')) return; return run(() => api(`/api/targets/${d.clear}/clear`, 'POST', {}), 'Data deleted'); }
  if (d.delarc) return confirm('Delete this archive permanently?') && run(() => api(`/api/targets/${d.k}/archives/${d.delarc}`, 'DELETE'), 'Archive deleted');
});
$('#nav').onclick = (e) => { const a = e.target.closest('[data-view]'); if (a) { cur = null; setView(a.dataset.view); } };
$('#btnAddSite').onclick = () => addSite();
$('#btnStartAll').onclick = () => run(async () => { const r = await api('/api/bulk', 'POST', { action: 'start-all' }); toast(`Started ${r.started.length}` + (r.needsLogin.length ? ` · ${r.needsLogin.length} need login first` : '')); });
$('#btnStopAll').onclick = () => run(() => api('/api/bulk', 'POST', { action: 'stop-all' }), 'Stop requested');

function setView(v) {
  view = v; $('#view').dataset.h = ''; document.querySelectorAll('#nav a').forEach((a) => a.classList.toggle('on', a.dataset.view === (v === 'detail' ? 'sites' : v)));
  $('#title').textContent = { overview: 'Overview', sites: 'Websites', history: 'History', detail: '' }[v];
  render();
}
async function render() {
  if (!S) return;
  $('#parallel').textContent = `Parallel limit: ${S.maxParallel} · running ${S.totals.running}`;
  if (view === 'overview' || view === 'sites') { const h = view === 'overview' ? renderOverview() : renderSites(); const v = $('#view'); if (v.dataset.h !== h) { v.innerHTML = h; v.dataset.h = h; } }
  else if (view === 'history') await renderHistory();
  else if (view === 'detail') renderDetail();
}
let busy = false;
async function refresh() { if (busy) return; busy = true; try { S = await api('/api/state'); if (!document.querySelector('.modal:not(.hidden)')) await render(); } catch (e) { /* offline */ } finally { busy = false; } }
refresh(); setInterval(() => { if (view !== 'history') refresh(); }, 2000);

/* ---- screenshot lightbox (slideshow) */
(() => {
  let items = [], idx = 0;
  const lb = document.createElement('div'); lb.id = 'lb'; lb.className = 'lb hidden';
  lb.innerHTML = '<button class="lb-x" aria-label="Close">×</button><button class="lb-n lb-prev" aria-label="Previous">‹</button><div class="lb-stage"><img alt=""><div class="lb-cap"></div></div><button class="lb-n lb-next" aria-label="Next">›</button>';
  document.body.appendChild(lb);
  const img = lb.querySelector('img'), cap = lb.querySelector('.lb-cap');
  const show = (i) => { idx = (i + items.length) % items.length; const it = items[idx]; img.src = it.src; cap.textContent = `${idx + 1} / ${items.length}${it.cap ? ' · ' + it.cap : ''}`; };
  const open = (i) => { lb.classList.remove('hidden'); show(i); };
  const close = () => { lb.classList.add('hidden'); img.removeAttribute('src'); };
  document.addEventListener('click', (e) => {
    const a = e.target.closest('.shots figure a');
    if (!a) return;
    e.preventDefault(); e.stopPropagation();
    const figs = [...a.closest('.shots').querySelectorAll('figure')];
    items = figs.map((f) => ({ src: f.querySelector('a').getAttribute('href'), cap: f.querySelector('figcaption')?.textContent.trim() || '' }));
    open(figs.indexOf(a.closest('figure')));
  }, true);
  lb.addEventListener('click', (e) => {
    if (e.target.closest('.lb-prev')) show(idx - 1);
    else if (e.target.closest('.lb-next')) show(idx + 1);
    else if (!e.target.closest('img')) close();
  });
  document.addEventListener('keydown', (e) => {
    if (lb.classList.contains('hidden')) return;
    if (e.key === 'Escape') close(); else if (e.key === 'ArrowLeft') show(idx - 1); else if (e.key === 'ArrowRight') show(idx + 1);
  });
})();

/* ---- remote login: drive the server's own browser from this page (works with any browser/device, no display on server needed) */
async function remoteLogin(key) {
  let alive = true, busy = false, vp = { width: 1280, height: 800 };
  modal('<h2>Remote login</h2><p class="mut">This is the <b>server\'s</b> browser. Log in here (MFA/SSO are fine), then press “Save session”. Click on the page to focus it, then type normally.</p><div style="display:flex;gap:6px;margin-bottom:8px"><button class="btn sm" id="rb">‹</button><button class="btn sm" id="rr">⟳</button><input id="ru" placeholder="https://… (press Enter)" style="flex:1"></div><div id="rbox" tabindex="0" style="outline:none;border:1px solid var(--line);border-radius:8px;overflow:hidden;background:#111;min-height:200px;position:relative"><img id="rimg" style="display:block;width:100%;user-select:none" draggable="false"><div id="rmsg" class="mut" style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:#cbd5e1">Opening browser…</div></div><div class="foot"><button class="btn" id="rx">Close</button><button class="btn primary" id="rs">✔ I\'m logged in – Save session</button></div>');
  const box = $('#rbox'), img = $('#rimg'), msg = $('#rmsg');
  const send = (e) => api(`/api/targets/${key}/remote/event`, 'POST', e).catch((x) => toast(x.message, true));
  const close = async () => { alive = false; await api(`/api/targets/${key}/remote/stop`, 'POST', {}).catch(() => undefined); closeModal(); };
  $('#rx').onclick = close;
  try { vp = await api(`/api/targets/${key}/remote/start`, 'POST', {}); } catch (e) { toast(e.message, true); closeModal(); return; }
  const pos = (e) => { const r = img.getBoundingClientRect(); return { x: Math.round((e.clientX - r.left) * vp.width / r.width), y: Math.round((e.clientY - r.top) * vp.height / r.height) }; };
  box.addEventListener('click', (e) => { box.focus(); send({ type: 'click', ...pos(e) }); });
  box.addEventListener('dblclick', (e) => send({ type: 'click', dbl: true, ...pos(e) }));
  box.addEventListener('wheel', (e) => { e.preventDefault(); send({ type: 'wheel', dy: e.deltaY, ...pos(e) }); }, { passive: false });
  box.addEventListener('paste', (e) => { e.preventDefault(); send({ type: 'text', text: e.clipboardData.getData('text') }); });
  box.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey) { if (e.key.toLowerCase() === 'v') return; }
    e.preventDefault();
    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey) return void send({ type: 'text', text: e.key });
    const map = { ArrowLeft: 'ArrowLeft', ArrowRight: 'ArrowRight', ArrowUp: 'ArrowUp', ArrowDown: 'ArrowDown', Enter: 'Enter', Backspace: 'Backspace', Tab: 'Tab', Escape: 'Escape', Delete: 'Delete', Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown' };
    if (map[e.key]) send({ type: 'key', key: (e.shiftKey && e.key === 'Tab' ? 'Shift+Tab' : map[e.key]) });
  });
  $('#rb').onclick = () => send({ type: 'back' }); $('#rr').onclick = () => send({ type: 'reload' });
  $('#ru').onkeydown = (e) => { if (e.key === 'Enter') send({ type: 'goto', url: e.target.value }); };
  $('#rs').onclick = async () => { try { const r = await api(`/api/targets/${key}/remote/save`, 'POST', {}); alive = false; closeModal(); toast(`Session saved (${r.cookies} cookies). Now press Start / Resume.`); if (typeof refresh === 'function') refresh(); } catch (e) { toast(e.message, true); } };
  while (alive) {
    if (!busy) {
      busy = true;
      try {
        const r = await fetch(`/api/targets/${key}/remote/frame?_=${Date.now()}`);
        if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || r.statusText);
        const u = r.headers.get('x-url'); if (u && document.activeElement !== $('#ru')) $('#ru').value = decodeURIComponent(u);
        const old = img.src; img.src = URL.createObjectURL(await r.blob()); if (old.startsWith('blob:')) URL.revokeObjectURL(old); msg.style.display = 'none';
      } catch (e) { if (alive) { msg.style.display = 'flex'; msg.textContent = e.message; } }
      busy = false;
    }
    await new Promise((ok) => setTimeout(ok, 350));
  }
}
