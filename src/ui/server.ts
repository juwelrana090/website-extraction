import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { loadConfig, parseSiteType } from '../config';
import { Store } from '../storage/db';

const PORT = Number(process.env.PORT ?? 4173);
const root = process.cwd();
const cli = path.resolve(__dirname, '../cli/index.js');

let job: { name: string; proc: ChildProcess; startedAt: string; exitCode: number | null } | null = null;
const logBuf: string[] = [];
const push = (s: string) => { for (const l of s.split(/\r?\n/)) if (l.trim()) logBuf.push(l); while (logBuf.length > 400) logBuf.shift(); };

function cfg() { return loadConfig(undefined, root); }

/** The site type is "locked" when an env var (WX_SITE_TYPE or WX_<PROFILE>_SITE_TYPE) sets it – env beats the dashboard toggle. */
function siteTypeLock(): string | null {
  cfg();
  const prof = process.env.WX_PROFILE?.trim().toUpperCase().replace(/-/g, '_');
  if (process.env.WX_SITE_TYPE?.trim()) return 'WX_SITE_TYPE';
  if (prof && process.env[`WX_${prof}_SITE_TYPE`]?.trim()) return `WX_${prof}_SITE_TYPE`;
  return null;
}

function saveSiteType(v: string): void {
  const type = parseSiteType(v);
  const file = path.join(root, 'config', 'local.config.json');
  let j: any = {};
  try { j = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* new file */ }
  j.siteType = type;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(j, null, 2) + '\n');
}

function status() {
  const c = cfg();
  const hasDb = fs.existsSync(c.abs.database);
  let data: any = { routes: [], counts: {}, screenshots: 0, endpoints: 0, assets: 0, requests: 0 };
  if (hasDb) {
    const s = new Store(c.abs.database);
    try {
      data = {
        counts: s.routeCounts(), screenshots: s.screenshotCount(), endpoints: s.endpointCount(), assets: s.assetCount(), requests: s.requestCount(),
        routes: s.allRoutes().map((r) => ({ id: r.id, pathname: r.pathname + r.query, label: r.label || r.title, status: r.status, depth: r.depth, source: r.source, error: r.error,
          shot: (s.screenshotsFor(r.id).find((x) => x.viewport === 'desktop' && x.kind !== 'viewport') ?? s.screenshotsFor(r.id)[0])?.filename ?? null })),
      };
    } finally { s.db.close(); }
  }
  return {
    project: c.projectName, baseUrl: c.baseUrl, siteType: c.siteType, siteTypeLockedBy: siteTypeLock(), profile: process.env.WX_PROFILE || null, sessionSaved: fs.existsSync(c.abs.storageState),
    blueprint: fs.existsSync(path.join(c.abs.exportDir, 'MOBILE_APP_BLUEPRINT.md')), blueprintPath: path.relative(c.abs.outputRoot, c.abs.exportDir).split(path.sep).join('/'),
    chain: chain.map((x) => x.name),
    zip: fs.existsSync(path.join(c.abs.outputRoot, `${c.projectName}.zip`)),
    job: job ? { name: job.name, running: job.exitCode === null, exitCode: job.exitCode, startedAt: job.startedAt } : null,
    log: logBuf.slice(-120), ...data,
  };
}

type Step = { name: string; args: string[] };
let chain: Step[] = [];

function run(args: string[], name: string): string | null {
  if (job && job.exitCode === null) return 'Another job is running';
  logBuf.length = 0;
  push(`$ ${name}`);
  const proc = spawn(process.execPath, [cli, ...args], { cwd: root, env: { ...process.env, WX_UI: '1', FORCE_COLOR: '0' }, stdio: ['pipe', 'pipe', 'pipe'] });
  job = { name, proc, startedAt: new Date().toISOString(), exitCode: null };
  proc.stdout.on('data', (d) => push(String(d)));
  proc.stderr.on('data', (d) => push(String(d)));
  proc.on('close', (code) => {
    if (job) job.exitCode = code ?? 0;
    push(`— finished (exit ${code}) —`);
    if (code === 0 && chain.length) { const n = chain.shift()!; setTimeout(() => run(n.args, n.name), 300); }
    else if (chain.length) { push(`Pipeline stopped (exit ${code}); fix the problem then use "Run everything" again – extraction resumes where it stopped.`); chain = []; }
  });
  return null;
}

const ALLOWED: Record<string, (b: any) => string[]> = {
  login: () => ['login'],
  inspect: () => ['inspect'],
  discover: (b) => ['discover', ...(b.fresh ? [] : ['--resume']), ...(b.limit ? ['--limit', String(Number(b.limit))] : [])],
  extract: (b) => ['extract', ...(b.fresh ? [] : ['--resume']), ...(b.limit ? ['--limit', String(Number(b.limit))] : [])],
  report: () => ['report'],
  export: () => ['export', '--format', 'zip'],
  'clean-auth': () => ['clean', '--auth'],
};

const MIME: Record<string, string> = { '.png': 'image/png', '.json': 'application/json', '.md': 'text/plain; charset=utf-8', '.html': 'text/plain; charset=utf-8', '.zip': 'application/zip' };

function body(req: http.IncomingMessage): Promise<any> {
  return new Promise((res) => { let d = ''; req.on('data', (c) => (d += c)); req.on('end', () => { try { res(d ? JSON.parse(d) : {}); } catch { res({}); } }); });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');
  const send = (code: number, type: string, b: string | Buffer) => { res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' }); res.end(b); };
  try {
    // CSRF guard: only same-origin local requests may trigger actions
    if (req.method === 'POST') {
      const o = req.headers.origin;
      if (o && o !== `http://127.0.0.1:${PORT}` && o !== `http://localhost:${PORT}`) return send(403, 'text/plain', 'forbidden');
    }
    if (url.pathname === '/') return send(200, 'text/html; charset=utf-8', PAGE);
    if (url.pathname === '/api/status') return send(200, 'application/json', JSON.stringify(status()));
    if (url.pathname === '/api/run' && req.method === 'POST') {
      const b = await body(req);
      if (b.cmd === 'all') {
        const isPublic = cfg().siteType === 'public';
        chain = [{ name: 'report', args: ['report'] }, { name: 'export', args: ['export', '--format', 'zip'] }];
        if (!isPublic) chain.unshift({ name: 'extract --resume', args: ['extract', '--resume'] });
        const err = isPublic ? run(['extract', '--resume'], 'extract (public site, no login) → report → export') : run(['login'], 'login (then pipeline: extract → report → export)');
        if (err) chain = [];
        return send(err ? 409 : 200, 'application/json', JSON.stringify({ ok: !err, error: err }));
      }
      const mk = ALLOWED[b.cmd];
      if (!mk) return send(400, 'application/json', JSON.stringify({ error: 'unknown command' }));
      const err = run(mk(b), `${b.cmd}${b.fresh ? ' (FRESH START)' : ' --resume'}`);
      return send(err ? 409 : 200, 'application/json', JSON.stringify({ ok: !err, error: err }));
    }
    if (url.pathname === '/api/site-type' && req.method === 'POST') {
      const b = await body(req);
      if (job && job.exitCode === null) return send(409, 'application/json', JSON.stringify({ ok: false, error: 'Stop the running job first' }));
      const lock = siteTypeLock();
      if (lock) return send(409, 'application/json', JSON.stringify({ ok: false, error: `Locked by ${lock} in .env/shell – change it there` }));
      try { saveSiteType(String(b.siteType ?? '')); } catch (e) { return send(400, 'application/json', JSON.stringify({ ok: false, error: String((e as Error).message) })); }
      return send(200, 'application/json', '{"ok":true}');
    }
    if (url.pathname === '/api/enter' && req.method === 'POST') { job?.proc.stdin?.write('\n'); return send(200, 'application/json', '{"ok":true}'); }
    if (url.pathname === '/api/stop' && req.method === 'POST') { chain = []; job?.proc.kill('SIGINT'); return send(200, 'application/json', '{"ok":true}'); }
    if (url.pathname.startsWith('/files/')) {
      const c = cfg();
      const base = path.resolve(c.abs.outputRoot);
      const f = path.resolve(base, decodeURIComponent(url.pathname.slice(7)));
      if (!f.startsWith(base + path.sep) || /storage-state/i.test(f) || !fs.existsSync(f) || !fs.statSync(f).isFile()) return send(404, 'text/plain', 'not found');
      return send(200, MIME[path.extname(f).toLowerCase()] ?? 'application/octet-stream', fs.readFileSync(f));
    }
    send(404, 'text/plain', 'not found');
  } catch (e) { send(500, 'text/plain', String(e)); }
});

server.listen(PORT, '127.0.0.1', () => {
  const u = `http://127.0.0.1:${PORT}`;
  console.log(`Dashboard running at ${u}  (Ctrl+C to quit)`);
  if (process.env.NO_OPEN !== '1') {
    const [cmd, args] = process.platform === 'darwin' ? ['open', [u]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', u]] : ['xdg-open', [u]];
    try { spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => undefined).unref(); } catch { /* ignore */ }
  }
});
process.on('SIGINT', () => { job?.proc.kill('SIGINT'); setTimeout(() => process.exit(0), 500); });

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>website-extraction</title>
<style>
body{font-family:system-ui,sans-serif;margin:0;background:#f4f6f9;color:#1b2430}
header{background:#16324f;color:#fff;padding:12px 20px;display:flex;justify-content:space-between;align-items:center}
.wrap{padding:16px 20px;max-width:1300px;margin:auto}
.card{background:#fff;border:1px solid #dde3ea;border-radius:8px;padding:14px;margin-bottom:14px}
button{padding:7px 14px;border:1px solid #16324f;background:#16324f;color:#fff;border-radius:6px;cursor:pointer;margin:2px}
button.sec{background:#fff;color:#16324f} button:disabled{opacity:.4;cursor:not-allowed}
.stat{display:inline-block;margin-right:22px}.stat b{font-size:22px;display:block}
table{border-collapse:collapse;width:100%;font-size:13px}td,th{border-bottom:1px solid #eef1f5;padding:5px 8px;text-align:left}
.pill{padding:1px 8px;border-radius:10px;font-size:12px}.done{background:#d6f5df}.failed{background:#fbd5d5}.pending,.in_progress{background:#fff0c2}.skipped{background:#e5e7eb}
pre{background:#0f1720;color:#cde;padding:10px;border-radius:6px;max-height:300px;overflow:auto;font-size:12px;margin:0}
.step{display:inline-block;padding:2px 10px;margin-right:6px;border-radius:12px;background:#e5e7eb}.ok{background:#d6f5df}
img.th{height:34px;border:1px solid #ccc;cursor:zoom-in}
#modal{display:none;position:fixed;inset:0;background:#000b;align-items:center;justify-content:center;overflow:auto}#modal img{max-width:92%;max-height:92%}
</style></head><body>
<header><b>website-extraction</b><span id="proj"></span></header>
<div class="wrap" style="padding-bottom:0"><div class="card"><b>Site type</b>&nbsp;
 <select id="stype" onchange="setType(this.value)"><option value="authenticated">🔒 Authenticated (login required)</option><option value="public">🌐 Public (no login)</option></select>
 <span id="stypeNote" style="font-size:12px;color:#555;margin-left:8px"></span></div></div>
<div class="wrap">
 <div class="card"><b>Steps</b><br>
  <span class="step" id="s1">1 Session</span><span class="step" id="s2">2 Routes</span><span class="step" id="s3">3 Extraction</span><span class="step" id="s4">4 Export</span>
  <p style="margin:10px 0 4px">
   <button style="background:#0a7d3b" onclick="run('all')" id="runAll">▶ Run everything (login → extract → blueprint → ZIP)</button><br>
   <span id="authBtns"><button onclick="run('login')">1. Login (opens browser)</button>
   <button class="sec" id="enter" onclick="post('/api/enter')">✔ I'm logged in — save session</button></span>
   <button class="sec" onclick="run('inspect')">Check site</button>
   <button onclick="run('discover')">2. Discover (continues where it stopped)</button>
   <button onclick="run('extract')">3. Extract (continues where it stopped)</button>
   <button class="sec" onclick="if(confirm('This ERASES all saved progress and starts from zero. Continue?'))run('discover',{fresh:true})">⟲ Start over (erases progress)</button>
   <button class="sec" onclick="run('report')">Regenerate docs</button>
   <button onclick="run('export')">4. Export ZIP</button>
   <button class="sec" onclick="post('/api/stop')">■ Stop</button>
   <button class="sec" id="clearAuth" onclick="if(confirm('Delete saved login?'))run('clean-auth')">Clear saved login</button>
   <a id="bp" href="#" style="display:none">⬇ MOBILE_APP_BLUEPRINT.md</a>
   <a id="zip" href="/files/__PROJECT__.zip" style="display:none">⬇ download zip</a>
  </p><div id="banner" style="color:#b00020;font-weight:600;margin-top:6px"></div><div id="job" style="font-size:13px;color:#555"></div></div>
 <div class="card" id="stats"></div>
 <div class="card"><b>Live log</b><pre id="log"></pre></div>
 <div class="card"><b>Routes</b><table><thead><tr><th>Screen</th><th>Route</th><th>Label</th><th>Status</th><th>Depth</th><th>Found via</th></tr></thead><tbody id="routes"></tbody></table></div>
</div>
<div id="modal" onclick="this.style.display='none'"><img id="big"></div>
<script>
const esc=s=>String(s??'').replace(/[&<>]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]));
async function post(u,b){return fetch(u,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b||{})}).then(r=>r.json())}
async function setType(v){const r=await post('/api/site-type',{siteType:v});const b=document.getElementById('banner');b.textContent=r.ok?'':'⚠ '+(r.error||'failed');refresh()}
async function run(cmd,o){const r=await post('/api/run',Object.assign({cmd},o||{}));const b=document.getElementById('banner');b.textContent=r.ok?'':'⚠ '+(r.error||'failed')+' — press ■ Stop first if the current job is stuck.';refresh()}
function show(f){document.getElementById('big').src='/files/'+f;document.getElementById('modal').style.display='flex'}
let proj='';
async function refresh(){
 const s=await fetch('/api/status').then(r=>r.json());
 proj=s.project;document.getElementById('proj').textContent=s.project+' · '+s.baseUrl+(s.profile?' · profile: '+s.profile:'');
 const pub=s.siteType==='public';
 const sel=document.getElementById('stype');sel.value=s.siteType;sel.disabled=!!s.siteTypeLockedBy;
 document.getElementById('stypeNote').textContent=s.siteTypeLockedBy?'locked by '+s.siteTypeLockedBy+' (change it in .env)':(pub?'anonymous crawl – no login, no saved session':'you log in manually; session is saved locally');
 document.getElementById('authBtns').style.display=pub?'none':'inline';document.getElementById('clearAuth').style.display=pub?'none':'inline';
 document.getElementById('runAll').textContent=pub?'▶ Run everything (extract → blueprint → ZIP)':'▶ Run everything (login → extract → blueprint → ZIP)';
 const c=s.counts||{},tot=Object.values(c).reduce((a,b)=>a+b,0);
 document.getElementById('s1').className='step'+((pub||s.sessionSaved)?' ok':'');document.getElementById('s1').textContent=pub?'1 Public (no login)':'1 Session';
 document.getElementById('s2').className='step'+(tot?' ok':'');
 document.getElementById('s3').className='step'+(tot&&!(c.pending||c.in_progress)?' ok':'');
 document.getElementById('s4').className='step'+(s.zip?' ok':'');
 const run=s.job&&s.job.running;
 document.getElementById('job').textContent=s.job?(run?'Running: '+s.job.name:'Last job: '+s.job.name+' (exit '+s.job.exitCode+')'):'Idle';
 document.getElementById('enter').disabled=!(run&&s.job.name.startsWith('login'));
 const z=document.getElementById('zip');z.style.display=s.zip?'inline':'none';z.href='/files/'+s.project+'.zip';
 const bp=document.getElementById('bp');bp.style.display=s.blueprint?'inline':'none';bp.href='/files/'+s.blueprintPath+'/MOBILE_APP_BLUEPRINT.md';
 document.getElementById('stats').innerHTML=['routes:'+tot,'done:'+(c.done||0),'pending:'+((c.pending||0)+(c.in_progress||0)),'failed:'+(c.failed||0),'screenshots:'+s.screenshots,'API endpoints:'+s.endpoints,'assets:'+s.assets,'requests:'+s.requests].map(x=>{const[k,v]=x.split(':');return '<span class="stat"><b>'+v+'</b>'+k+'</span>'}).join('');
 const L=document.getElementById('log');const atBottom=L.scrollTop+L.clientHeight>=L.scrollHeight-20;L.textContent=(s.log||[]).join('\\n');if(atBottom)L.scrollTop=L.scrollHeight;
 document.getElementById('routes').innerHTML=(s.routes||[]).map(r=>'<tr><td>'+(r.shot?'<img class="th" src="/files/'+esc(s.project)+'/routes/'+esc(r.id)+'/'+esc(r.shot)+'" onclick="show(\\''+encodeURIComponent(s.project+'/routes/'+r.id+'/'+r.shot)+'\\')">':'')+'</td><td>'+esc(r.pathname)+'</td><td>'+esc(r.label)+'</td><td><span class="pill '+r.status+'">'+r.status+'</span>'+(r.error?' <small title="'+esc(r.error)+'">⚠</small>':'')+'</td><td>'+r.depth+'</td><td>'+esc(r.source)+'</td></tr>').join('');
}
refresh();setInterval(refresh,2000);
</script></body></html>`.replace('__PROJECT__', 'x');
