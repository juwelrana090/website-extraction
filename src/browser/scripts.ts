/**
 * Browser-side scripts, kept as plain JS strings (no TS transpile artefacts inside page.evaluate).
 * Each is a function expression; invoke through runScript().
 */
import type { Page } from 'playwright';

export async function runScript<T>(page: Page, script: string, arg?: unknown): Promise<T> {
  return (await page.evaluate(`(${script})(${JSON.stringify(arg ?? null)})`)) as T;
}

const HELPERS = String.raw`
  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const isVisible = (el) => {
    if (!el || !el.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && cs.opacity !== '0';
  };
  const hint = (el) => {
    let s = el.tagName.toLowerCase();
    if (el.id && !/\d{3,}/.test(el.id)) s += '#' + el.id;
    const cls = (typeof el.className === 'string' ? el.className : '').split(/\s+/).filter((c) => c && !/^css-/.test(c)).slice(0, 3);
    if (cls.length) s += '.' + cls.join('.');
    return s;
  };
  const accName = (el) => {
    const aria = el.getAttribute('aria-label');
    if (aria) return norm(aria);
    const lb = el.getAttribute('aria-labelledby');
    if (lb) {
      const t = lb.split(/\s+/).map((id) => { const n = document.getElementById(id); return n ? n.textContent : ''; }).join(' ');
      if (norm(t)) return norm(t);
    }
    if (el.id) { const l = document.querySelector('label[for="' + CSS.escape(el.id) + '"]'); if (l && norm(l.textContent)) return norm(l.textContent); }
    const wrap = el.closest('label'); if (wrap && norm(wrap.textContent)) return norm(wrap.textContent).slice(0, 120);
    const t = norm(el.innerText || el.textContent);
    if (t) return t.slice(0, 120);
    return norm(el.getAttribute('title') || el.getAttribute('alt') || el.getAttribute('placeholder') || el.getAttribute('name') || '');
  };
  const implicitRole = (el) => {
    const r = el.getAttribute('role'); if (r) return r;
    const t = el.tagName.toLowerCase();
    if (t === 'a' && el.hasAttribute('href')) return 'link';
    if (t === 'button') return 'button';
    if (t === 'select') return 'combobox';
    if (t === 'textarea') return 'textbox';
    if (t === 'input') { const ty = (el.type || 'text').toLowerCase(); return ({checkbox:'checkbox',radio:'radio',button:'button',submit:'button',range:'slider',search:'searchbox'})[ty] || 'textbox'; }
    return ({nav:'navigation',main:'main',header:'banner',footer:'contentinfo',aside:'complementary',table:'table',form:'form',dialog:'dialog',ul:'list',ol:'list',li:'listitem',h1:'heading',h2:'heading',h3:'heading',h4:'heading',h5:'heading',h6:'heading'})[t] || '';
  };
`;

/** Collect every navigable link-like reference on the page. */
export const LINKS_SCRIPT = String.raw`(opts) => {
  ${HELPERS}
  const out = [];
  const seen = new Set();
  const sourceOf = (el) => {
    if (el.closest('[aria-label*="breadcrumb" i], .breadcrumb, .MuiBreadcrumbs-root, [class*="breadcrumb" i]')) return 'breadcrumb';
    if (el.closest('[role="tablist"], .nav-tabs, .MuiTabs-root')) return 'tab';
    if (el.closest('nav, aside, [role="navigation"], [class*="sidebar" i], [class*="drawer" i], [class*="menu" i]')) return 'navigation';
    if (el.closest('[class*="pagination" i], [aria-label*="pagination" i]')) return 'pagination';
    return 'anchor';
  };
  const push = (href, el, kind) => {
    if (!href) return;
    href = href.trim();
    if (!href || /^(javascript:|mailto:|tel:|data:|blob:)/i.test(href)) return;
    if (href === '#') return;
    let abs;
    try { abs = new URL(href, document.baseURI).href; } catch (e) { return; }
    const key = abs + '|' + kind;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ href: abs, text: norm(el.innerText || el.textContent || el.getAttribute('aria-label') || el.getAttribute('title')).slice(0, 120), source: kind || sourceOf(el), download: el.hasAttribute('download'), target: el.getAttribute('target') || '', visible: isVisible(el) });
  };
  document.querySelectorAll('a[href]').forEach((a) => push(a.getAttribute('href'), a, null));
  document.querySelectorAll('[data-href],[data-url],[data-link],[routerlink],[ng-reflect-router-link]').forEach((el) => {
    push(el.getAttribute('data-href') || el.getAttribute('data-url') || el.getAttribute('data-link') || el.getAttribute('routerlink') || el.getAttribute('ng-reflect-router-link'), el, null);
  });
  document.querySelectorAll('area[href]').forEach((a) => push(a.getAttribute('href'), a, 'anchor'));
  return out;
}`;

/**
 * Tag clickable candidates with data-wx-probe="<n>" and return metadata.
 * mode "nav": non-anchor items in navigation containers (incl. collapsed menu parents).
 * mode "content": cursor:pointer, non-anchor items in the main content.
 */
export const PROBE_CANDIDATES_SCRIPT = String.raw`(opts) => {
  ${HELPERS}
  document.querySelectorAll('[data-wx-probe]').forEach((e) => e.removeAttribute('data-wx-probe'));
  const NAV = 'nav, aside, [role="navigation"], [class*="sidebar" i], [class*="drawer" i], [class*="side-nav" i], [class*="sidenav" i], [class*="menu" i]';
  const sel = 'a, button, [role="button"], [role="menuitem"], [role="treeitem"], [role="link"], li, [class*="ListItemButton"], [tabindex="0"], summary, div, span, p, td';
  const out = [];
  let n = 0;
  const cands = document.querySelectorAll(sel);
  for (const el of cands) {
    if (n >= 400) break;
    if (!isVisible(el)) continue;
    const navHost = el.closest(NAV);
    const inNav = !!navHost;
    if (opts.mode === 'nav' && !inNav) continue;
    if (opts.mode === 'content' && inNav) continue;
    if (el.closest('[role="dialog"], .modal, [class*="MuiDialog"], [class*="MuiPopover"], [class*="MuiMenu-"], header [class*="avatar" i]')) continue;
    if (el.closest('table, [role="grid"], [role="row"]') && opts.mode === 'content') continue;
    const tag = el.tagName.toLowerCase();
    if (tag === 'a' && el.hasAttribute('href') && el.getAttribute('href') !== '#') continue;
    if (['input', 'select', 'textarea', 'option', 'form'].includes(tag)) continue;
    const cs = getComputedStyle(el);
    const role = el.getAttribute('role') || '';
    const clickable = cs.cursor === 'pointer' || ['button', 'menuitem', 'treeitem', 'link'].includes(role) || tag === 'button' || tag === 'summary';
    if (!clickable) continue;
    // innermost clickable only: skip when a clickable descendant carries the same label
    const text = norm(el.innerText || '').split('\n')[0] || accName(el);
    const name = norm(text || accName(el));
    if (!name || name.length > 60) continue;
    if (opts.mode === 'content' && (tag === 'button' || role === 'button')) continue;
    const r = el.getBoundingClientRect();
    if (r.width > window.innerWidth * 0.9 && r.height > 200) continue;
    let dup = false;
    for (const c of el.children) { if (isVisible(c) && getComputedStyle(c).cursor === 'pointer' && norm(c.innerText || '') === norm(el.innerText || '')) { dup = true; break; } }
    if (dup) continue;
    const idx = n++;
    el.setAttribute('data-wx-probe', String(idx));
    const navSig = navHost ? hint(navHost) : 'content';
    out.push({
      idx, name, tag, role, inNav, expanded: el.getAttribute('aria-expanded'), hasChevron: !!el.querySelector('svg'),
      key: navSig + '|' + name + '|' + (el.getAttribute('aria-label') || ''), x: Math.round(r.x), y: Math.round(r.y),
    });
  }
  return out;
}`;

/** Interactive UI candidates (tabs, accordions, dropdowns, pagination, sort, openers) + control inventory. */
export const INTERACTION_CANDIDATES_SCRIPT = String.raw`(opts) => {
  ${HELPERS}
  document.querySelectorAll('[data-wx-int]').forEach((e) => e.removeAttribute('data-wx-int'));
  const NAVHOST = 'nav, aside, [role="navigation"], [class*="sidebar" i], [class*="drawer" i]';
  const candidates = [];
  const controls = [];
  let n = 0;
  const seen = new Set();
  const all = document.querySelectorAll('button, [role="button"], [role="tab"], [aria-expanded], [aria-haspopup], summary, a, th, [role="columnheader"], [class*="Tab-root"], [class*="AccordionSummary"], input[type="button"], input[type="submit"]');
  for (const el of all) {
    if (seen.has(el)) continue; seen.add(el);
    if (!isVisible(el)) continue;
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role') || implicitRole(el);
    const name = accName(el);
    const label = norm([name, el.getAttribute('title'), el.getAttribute('aria-label')].filter(Boolean).join(' '));
    const inNav = !!el.closest(NAVHOST);
    let kind = null;
    if (role === 'tab' || /Tab-root/.test(el.className || '')) kind = 'tab';
    else if (tag === 'summary' || /AccordionSummary/.test(el.className || '') || (el.hasAttribute('aria-expanded') && el.closest('[class*="accordion" i], details, [class*="collapse" i], [class*="Accordion"]'))) kind = 'accordion';
    else if (el.hasAttribute('aria-haspopup') && el.getAttribute('aria-haspopup') !== 'false') kind = 'dropdown';
    else if (el.closest('[class*="pagination" i], [aria-label*="pagination" i], nav[aria-label*="page" i]') && (tag === 'button' || tag === 'a' || role === 'button')) kind = 'pagination';
    else if (tag === 'th' || role === 'columnheader') { if (el.hasAttribute('aria-sort') || el.querySelector('button, [class*="sort" i]') || /sort/i.test(el.className || '')) kind = 'sort'; }
    else if (el.hasAttribute('aria-expanded')) kind = 'panel-toggle';
    else if (tag === 'button' || role === 'button' || tag === 'input') kind = 'button';
    else if (tag === 'a' && !el.getAttribute('href')) kind = 'button';
    if (!kind) continue;
    if (inNav && kind !== 'tab') continue;
    const r = el.getBoundingClientRect();
    const meta = {
      kind, name, label, tag, role, type: el.getAttribute('type') || '', selectorHint: hint(el),
      expanded: el.getAttribute('aria-expanded'), selected: el.getAttribute('aria-selected'), disabled: el.disabled === true || el.getAttribute('aria-disabled') === 'true',
      x: Math.round(r.x), y: Math.round(r.y), href: el.getAttribute('href') || '',
    };
    if (kind === 'button' || tag === 'input') { controls.push(meta); if (!meta.name) continue; }
    if (meta.disabled) continue;
    if (kind === 'button') continue; // plain buttons are documented, opener buttons are decided in TS
    const idx = n++;
    el.setAttribute('data-wx-int', String(idx));
    meta.idx = idx;
    candidates.push(meta);
    if (n >= 200) break;
  }
  // opener-capable plain buttons get tagged as candidates of kind "button" so TS can apply opener/deny rules
  const buttons = controls.slice(0, 400);
  return { candidates, buttons };
}`;

/** Tag specific plain buttons by index in the controls list (for opener buttons selected in TS). */
export const TAG_BUTTON_SCRIPT = String.raw`(opts) => {
  ${HELPERS}
  document.querySelectorAll('[data-wx-int-b]').forEach((e) => e.removeAttribute('data-wx-int-b'));
  const wanted = new Set(opts.names);
  let n = 0; const out = [];
  document.querySelectorAll('button, [role="button"], input[type="button"]').forEach((el) => {
    if (!isVisible(el) || el.disabled) return;
    if (el.closest('nav, aside, [role="navigation"], [class*="sidebar" i]')) return;
    const nm = accName(el); const label = norm([nm, el.getAttribute('title'), el.getAttribute('aria-label')].filter(Boolean).join(' '));
    if (!nm || !wanted.has(label)) return;
    const idx = n++; el.setAttribute('data-wx-int-b', String(idx)); out.push({ idx, label, name: nm, role: implicitRole(el), selectorHint: hint(el) });
  });
  return out;
}`;

/** Fingerprint of the visible page state, used to detect UI change after an interaction. */
export const FINGERPRINT_SCRIPT = String.raw`() => {
  const t = (document.body.innerText || '');
  let h = 0; const s = t.slice(0, 20000);
  for (let i = 0; i < s.length; i++) { h = (h * 31 + s.charCodeAt(i)) | 0; }
  const dlg = document.querySelectorAll('[role="dialog"], [aria-modal="true"], .modal.show, [class*="MuiDialog-container"], [class*="MuiDrawer-paper"][class*="Temporary"], [class*="MuiPopover-paper"], [role="menu"], [role="listbox"]');
  let visibleDialogs = 0; dlg.forEach((d) => { const r = d.getBoundingClientRect(); if (r.width > 0 && r.height > 0 && getComputedStyle(d).visibility !== 'hidden') visibleDialogs++; });
  return { len: t.length, nodes: document.getElementsByTagName('*').length, hash: h, dialogs: visibleDialogs, url: location.href };
}`;

/** Tag the top-most visible dialog/popup and return info. */
export const FIND_DIALOG_SCRIPT = String.raw`() => {
  ${HELPERS}
  document.querySelectorAll('[data-wx-root]').forEach((e) => e.removeAttribute('data-wx-root'));
  const sel = '[role="dialog"], [aria-modal="true"], .modal.show, [class*="MuiDialog-paper"], [class*="MuiDrawer-paper"], [role="menu"], [role="listbox"], [class*="MuiPopover-paper"]';
  const list = [...document.querySelectorAll(sel)].filter(isVisible);
  if (!list.length) return null;
  const el = list[list.length - 1];
  el.setAttribute('data-wx-root', '1');
  const closers = [...el.querySelectorAll('button, [role="button"], a')].filter(isVisible).map((b) => accName(b)).filter(Boolean).slice(0, 20);
  const heading = el.querySelector('h1,h2,h3,h4,h5,h6,[class*="title" i]');
  return { role: implicitRole(el), title: heading ? norm(heading.textContent).slice(0, 120) : '', buttons: closers, selectorHint: hint(el) };
}`;

/** Build structured DOM tree + UI patterns + tables. opts: {rootSelector, maxNodes, maxDepth, tableSampleRows} */
export const DOM_SCRIPT = String.raw`(opts) => {
  ${HELPERS}
  const root = opts.rootSelector ? document.querySelector(opts.rootSelector) : document.body;
  if (!root) return null;
  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'LINK', 'META', 'TEMPLATE', 'HEAD']);
  const KEEP = ['id','name','type','role','href','src','alt','title','placeholder','for','aria-label','aria-labelledby','aria-expanded','aria-selected','aria-haspopup','aria-current','aria-controls','aria-describedby','aria-disabled','aria-hidden','aria-modal','aria-sort','aria-checked','disabled','required','readonly','multiple','min','max','minlength','maxlength','pattern','target','rel','data-testid','tabindex','autocomplete','colspan','rowspan','action','method'];
  let count = 0; let truncated = false;
  const walk = (el, depth) => {
    if (count >= opts.maxNodes) { truncated = true; return null; }
    if (SKIP.has(el.tagName)) return null;
    count++;
    const node = { tag: el.tagName.toLowerCase() };
    const role = implicitRole(el); if (role) node.role = role;
    const attrs = {};
    for (const a of KEEP) { if (el.hasAttribute(a)) { let v = el.getAttribute(a); if (/^data:/i.test(v)) v = 'data:…'; attrs[a] = v.slice(0, 300); } }
    if (Object.keys(attrs).length) node.attrs = attrs;
    const cls = typeof el.className === 'string' ? el.className.split(/\s+/).filter(Boolean) : [];
    if (cls.length) node.classes = cls.slice(0, 14);
    const name = ['button','a','input','select','textarea'].includes(node.tag) || role ? accName(el) : '';
    if (name) node.name = name.slice(0, 120);
    let own = ''; for (const c of el.childNodes) if (c.nodeType === 3) own += c.nodeValue;
    own = norm(own); if (own) node.text = own.slice(0, 200);
    if (node.tag === 'input' || node.tag === 'textarea' || node.tag === 'select') { node.inputType = (el.type || node.tag); }
    node.visible = isVisible(el);
    if (depth < opts.maxDepth) {
      const kids = [];
      for (const c of el.children) { const k = walk(c, depth + 1); if (k) kids.push(k); }
      if (kids.length) node.children = kids;
    }
    return node;
  };
  const tree = walk(root, 0);

  const ex = (el) => ({ selector: hint(el), name: accName(el).slice(0, 80) });
  const q = (s) => [...root.querySelectorAll(s)].filter(isVisible);
  const pat = (type, els) => ({ type, count: els.length, examples: els.slice(0, 5).map(ex) });
  const patterns = [
    pat('header', q('header, [role="banner"], [class*="appbar" i], [class*="topbar" i], [class*="navbar" i]')),
    pat('sidebar', q('aside, [class*="sidebar" i], [class*="MuiDrawer-root"]')),
    pat('navigation', q('nav, [role="navigation"]')),
    pat('card', q('[class*="card" i], [class*="MuiPaper-root"], [class*="panel" i]')),
    pat('table', q('table, [role="grid"], [role="table"], [class*="MuiDataGrid-root"], [class*="ag-root"]')),
    pat('form', q('form')),
    pat('button', q('button, [role="button"], input[type="button"], input[type="submit"]')),
    pat('dialog', q('[role="dialog"], [aria-modal="true"], .modal')),
    pat('tabs', q('[role="tablist"], .nav-tabs, [class*="MuiTabs-root"]')),
    pat('dropdown', q('select, [aria-haspopup]:not([aria-haspopup="false"]), [role="combobox"]')),
    pat('pagination', q('[class*="pagination" i], [aria-label*="pagination" i]')),
    pat('breadcrumb', q('[aria-label*="breadcrumb" i], [class*="breadcrumb" i]')),
    pat('search', q('input[type="search"], [role="searchbox"], input[placeholder*="search" i]')),
    pat('datepicker', q('input[type="date"], [class*="datepicker" i], [class*="DatePicker" i]')),
    pat('rich-text-editor', q('.ql-editor, .ck-editor, [class*="ck-content"], [contenteditable="true"]')),
    pat('chart', q('canvas, svg[class*="chart" i], [class*="recharts" i], [class*="highcharts" i]')),
  ].filter((p) => p.count > 0);

  const tables = [];
  for (const t of q('table')) {
    const headers = [...t.querySelectorAll('thead th, thead td')].map((h) => norm(h.textContent)).filter((x, i, a) => true);
    const firstHeaderRow = headers.length ? headers : [...t.querySelectorAll('tr:first-child th, tr:first-child td')].map((h) => norm(h.textContent));
    const rows = t.querySelectorAll('tbody tr').length || Math.max(t.querySelectorAll('tr').length - 1, 0);
    const sample = [];
    if (opts.tableSampleRows > 0) { [...t.querySelectorAll('tbody tr')].slice(0, opts.tableSampleRows).forEach((tr) => sample.push([...tr.children].map((c) => norm(c.textContent).slice(0, 80)))); }
    tables.push({ kind: 'table', selector: hint(t), caption: norm((t.querySelector('caption') || {}).textContent), headers: firstHeaderRow, columnCount: firstHeaderRow.length, rowCount: rows, sampleRows: sample });
  }
  for (const g of q('[role="grid"], [role="table"], [class*="MuiDataGrid-root"], [class*="ag-root-wrapper"]')) {
    if (g.tagName === 'TABLE') continue;
    const headers = [...g.querySelectorAll('[role="columnheader"]')].map((h) => norm(h.textContent)).filter(Boolean);
    const rows = g.querySelectorAll('[role="row"]').length;
    tables.push({ kind: 'grid', selector: hint(g), caption: '', headers, columnCount: headers.length, rowCount: Math.max(rows - 1, 0), sampleRows: [] });
  }
  const headings = q('h1,h2,h3,h4,h5,h6').slice(0, 40).map((h) => ({ level: Number(h.tagName[1]), text: norm(h.textContent).slice(0, 120) }));
  const landmarks = q('header, nav, main, aside, footer, [role="banner"], [role="navigation"], [role="main"], [role="complementary"]').map((l) => ({ role: implicitRole(l), ...ex(l) }));
  const buttons = q('button, [role="button"], input[type="button"], input[type="submit"]').map((b) => accName(b)).filter(Boolean).slice(0, 80);
  const fw = [];
  if (document.querySelector('[data-reactroot], #root')) fw.push('react-root');
  if (window.__REACT_DEVTOOLS_GLOBAL_HOOK__) fw.push('react-devtools-hook');
  if (document.querySelector('[ng-version]')) fw.push('angular');
  if (document.querySelector('[data-v-app], [data-server-rendered]')) fw.push('vue');
  if ([...document.querySelectorAll('[class]')].some((e) => typeof e.className === 'string' && /\bMui[A-Z]/.test(e.className))) fw.push('material-ui');
  if ([...document.querySelectorAll('[class]')].some((e) => typeof e.className === 'string' && /\bcss-[a-z0-9]+/.test(e.className))) fw.push('emotion-like-css-in-js');
  return { title: document.title, url: location.href, truncated, nodeCount: count, tree, patterns, tables, headings, landmarks, buttons, uiSignals: fw };
}`;

/** Extract forms and form-like control groups. opts: {rootSelector} */
export const FORMS_SCRIPT = String.raw`(opts) => {
  ${HELPERS}
  const root = opts.rootSelector ? document.querySelector(opts.rootSelector) : document;
  if (!root) return [];
  const CONTROL = 'input, select, textarea, [role="combobox"], [role="textbox"], [role="searchbox"], [role="checkbox"], [role="radio"], [role="switch"], [contenteditable="true"]';
  const labelFor = (el) => {
    const n = accName(el);
    if (n && n !== norm(el.innerText || '')) return n;
    const g = el.closest('[class*="form-group" i], [class*="FormControl"], [class*="field" i], .row, div');
    if (g) { const l = g.querySelector('label, legend, [class*="label" i]'); if (l && !l.contains(el)) return norm(l.textContent).slice(0, 120); }
    return n;
  };
  const describe = (el) => {
    const tag = el.tagName.toLowerCase();
    const type = tag === 'input' ? (el.type || 'text') : tag === 'select' ? (el.multiple ? 'select-multiple' : 'select') : tag === 'textarea' ? 'textarea' : (el.getAttribute('role') || tag);
    const f = {
      name: el.getAttribute('name') || el.id || '', label: labelFor(el), type, role: implicitRole(el), selectorHint: hint(el),
      required: el.required === true || el.getAttribute('aria-required') === 'true',
      placeholder: el.getAttribute('placeholder') || '', disabled: el.disabled === true || el.getAttribute('aria-disabled') === 'true',
      readOnly: el.readOnly === true, visible: isVisible(el),
    };
    for (const a of ['pattern', 'min', 'max', 'minlength', 'maxlength', 'step', 'accept', 'autocomplete']) if (el.getAttribute(a)) f[a] = el.getAttribute(a);
    if (el.getAttribute('aria-invalid') === 'true') f.invalid = true;
    if (el.validationMessage) f.nativeValidationMessage = el.validationMessage;
    if (type === 'password') f.defaultValue = null;
    else if (type === 'checkbox' || type === 'radio') f.defaultValue = el.checked;
    else if (tag === 'input' || tag === 'textarea' || tag === 'select') f.defaultValue = el.value || '';
    if (tag === 'select') f.options = [...el.options].slice(0, 100).map((o) => ({ value: o.value, label: norm(o.textContent), selected: o.selected }));
    if (el.getAttribute('aria-haspopup') === 'listbox' || el.getAttribute('role') === 'combobox') f.customSelect = true;
    const desc = el.getAttribute('aria-describedby');
    if (desc) f.helpText = desc.split(/\s+/).map((id) => { const d = document.getElementById(id); return d ? norm(d.textContent) : ''; }).filter(Boolean).join(' ').slice(0, 200);
    if (/search/i.test(type + ' ' + f.placeholder + ' ' + f.label)) f.purpose = 'search';
    if (type === 'date' || /date/i.test(f.name + ' ' + f.placeholder)) f.purpose = f.purpose || 'date';
    return f;
  };
  const messages = (scope) => [...scope.querySelectorAll('[role="alert"], [class*="error" i], [class*="invalid" i], [class*="Mui-error"], .help-block, [class*="helper" i], [aria-live="assertive"]')].filter(isVisible).map((m) => norm(m.textContent)).filter((t) => t && t.length < 200);
  const buttonsOf = (scope) => [...scope.querySelectorAll('button, input[type="submit"], input[type="button"], [role="button"]')].filter(isVisible).map((b) => ({ label: accName(b), type: b.getAttribute('type') || '', disabled: b.disabled === true })).filter((b) => b.label);
  const forms = [];
  const claimed = new Set();
  root.querySelectorAll('form').forEach((form, i) => {
    const controls = [...form.querySelectorAll(CONTROL)].filter((c) => c.type !== 'hidden' || true);
    controls.forEach((c) => claimed.add(c));
    const fields = controls.filter((c) => c.type !== 'hidden').map(describe);
    const hidden = controls.filter((c) => c.type === 'hidden').length;
    forms.push({ name: form.getAttribute('name') || form.getAttribute('aria-label') || form.id || ('form-' + (i + 1)), kind: 'form', selectorHint: hint(form), action: form.getAttribute('action') || '', method: (form.getAttribute('method') || 'get').toLowerCase(), fields, hiddenFieldCount: hidden, buttons: buttonsOf(form), visibleValidationMessages: messages(form), steps: [...form.querySelectorAll('[class*="step" i], [role="tab"], .MuiStepLabel-root')].filter(isVisible).map((s) => norm(s.textContent)).slice(0, 20) });
  });
  const orphans = [...root.querySelectorAll(CONTROL)].filter((c) => !claimed.has(c) && c.type !== 'hidden' && isVisible(c));
  const groups = new Map();
  for (const c of orphans) {
    const host = c.closest('[role="dialog"], .modal, [class*="card" i], [class*="panel" i], [class*="MuiPaper-root"], section, main, body') || document.body;
    if (!groups.has(host)) groups.set(host, []);
    groups.get(host).push(c);
  }
  let gi = 0;
  groups.forEach((controls, host) => {
    gi++;
    const heading = host.querySelector('h1,h2,h3,h4,h5,[class*="title" i]');
    const fields = controls.map(describe);
    const onlySearch = fields.every((f) => f.purpose === 'search');
    forms.push({ name: (heading ? norm(heading.textContent).slice(0, 80) : '') || ('controls-' + gi), kind: onlySearch ? 'search-or-filter' : 'formless-controls', selectorHint: hint(host), action: '', method: '', fields, hiddenFieldCount: 0, buttons: buttonsOf(host), visibleValidationMessages: messages(host), steps: [] });
  });
  return forms;
}`;

/** Temporarily expand the largest inner scroll container so a full-page screenshot captures all content. */
export const EXPAND_SCROLL_SCRIPT = String.raw`() => {
  const saved = [];
  const save = (el) => { saved.push([el, el.getAttribute('style')]); };
  let best = null; let bestArea = 0;
  for (const el of document.querySelectorAll('body *')) {
    const cs = getComputedStyle(el);
    if (!/(auto|scroll)/.test(cs.overflowY)) continue;
    if (el.scrollHeight <= el.clientHeight + 40) continue;
    const area = el.clientWidth * el.clientHeight;
    if (area > bestArea) { best = el; bestArea = area; }
  }
  window.__wxRestore = saved;
  if (!best) return { expanded: false, height: document.documentElement.scrollHeight };
  const full = best.scrollHeight;
  let cur = best;
  while (cur && cur !== document.documentElement) {
    save(cur);
    cur.style.setProperty('height', 'auto', 'important');
    cur.style.setProperty('max-height', 'none', 'important');
    cur.style.setProperty('overflow', 'visible', 'important');
    cur.style.setProperty('min-height', '0', 'important');
    cur = cur.parentElement;
  }
  save(document.documentElement);
  document.documentElement.style.setProperty('height', 'auto', 'important');
  document.documentElement.style.setProperty('overflow', 'visible', 'important');
  return { expanded: true, height: full };
}`;

export const RESTORE_SCROLL_SCRIPT = String.raw`() => {
  const saved = window.__wxRestore || [];
  for (const [el, style] of saved) { if (style === null) el.removeAttribute('style'); else el.setAttribute('style', style); }
  window.__wxRestore = [];
  return true;
}`;

/** Install History API / hashchange hooks so SPA navigations are observable. */
export const NAV_HOOK_INIT = String.raw`(() => {
  if (window.__wxNavLog) return;
  window.__wxNavLog = [];
  const log = (type) => window.__wxNavLog.push({ type, url: location.href, ts: Date.now() });
  for (const m of ['pushState', 'replaceState']) {
    const orig = history[m];
    history[m] = function () { const r = orig.apply(this, arguments); log(m); return r; };
  }
  window.addEventListener('popstate', () => log('popstate'));
  window.addEventListener('hashchange', () => log('hashchange'));
})();`;

export const SETTLE_SCRIPT = String.raw`() => {
  const sel = '[role="progressbar"], [class*="MuiCircularProgress"], [class*="spinner" i], [class*="loading" i], [class*="skeleton" i], [class*="MuiSkeleton"], .loader';
  return ![...document.querySelectorAll(sel)].some((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; });
}`;
