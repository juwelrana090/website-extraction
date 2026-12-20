import fs from 'node:fs';
import path from 'node:path';
import type { ResolvedConfig } from '../config';
import type { Store } from '../storage/db';
import { ensureDir, writeJson, writeText } from '../utils/fsutil';
import { loadBundles, loadEndpoints, pascal, type RouteBundle, type ScreenType } from './bundles';
import type { EndpointRecord } from '../network/endpoints';
import { analyze } from '../analysis/insights';
import { buildGraphqlCatalog } from '../analysis/graphql';
import { buildBlueprint } from './blueprint';

const COMPONENT_MAP: Record<string, { component: string; note: string }> = {
  header: { component: 'AppHeader', note: 'Page title, breadcrumbs/back link, global actions and user/profile menu.' },
  sidebar: { component: 'SidebarNav', note: 'Hierarchical primary navigation; groups expand/collapse; highlight the active route.' },
  navigation: { component: 'NavMenu', note: 'Primary destinations; keep the same hierarchy and labels as observed.' },
  card: { component: 'Card / StatCard', note: 'Summary or KPI block with title, value and optional action link.' },
  table: { component: 'DataTable', note: 'Columns, sorting, paging and row actions as listed in the screen spec; preserve every data field.' },
  form: { component: 'Form + FormField', note: 'Labelled inputs with the observed types, required flags, options and validation; primary submit action.' },
  button: { component: 'Button / IconButton', note: 'Primary / secondary / destructive variants; destructive actions need confirmation.' },
  dialog: { component: 'Modal / ConfirmDialog', note: 'Short confirmations and secondary forms; focus trap and Esc to close.' },
  tabs: { component: 'Tabs', note: 'Each tab maps to its own sub-route or panel; keep tab order and labels.' },
  dropdown: { component: 'Select / Combobox', note: 'Searchable select for long option lists; options may come from a lookup API.' },
  pagination: { component: 'Pagination', note: 'Use the same page/pageSize (or cursor) parameters as the observed API.' },
  breadcrumb: { component: 'Breadcrumb', note: 'Reflect the route hierarchy shown in the navigation map.' },
  search: { component: 'SearchInput', note: 'Debounced search wired to the list endpoint query parameter.' },
  datepicker: { component: 'DatePicker', note: 'Keep the observed date format on the API boundary.' },
  'rich-text-editor': { component: 'RichTextEditor', note: 'WYSIWYG editor (e.g. CKEditor/Quill/TipTap); store the same HTML/markdown the web app sends.' },
  chart: { component: 'Chart', note: 'Line/bar/pie chart fed by the observed summary endpoint; make axes and legends configurable.' },
};

const rel = (from: string, to: string) => path.relative(from, to).replace(/\\/g, '/');

export interface GenerateOptions { mobile?: boolean /* legacy flag name: generate the full documentation set */ }

/** Regenerate every derived artefact (manifest, API docs, workflows, documentation, application specification). */
export function generateAll(cfg: ResolvedConfig, store: Store, _opts: GenerateOptions = {}): { files: string[] } {
  const root = cfg.abs.exportDir;
  const docDir = path.join(root, 'documentation');
  ensureDir(docDir);
  const files: string[] = [];
  const out = (rp: string, content: string | object) => {
    const f = path.join(root, rp);
    if (typeof content === 'string') writeText(f, content); else writeJson(f, content);
    files.push(rp);
  };
  const bundles = loadBundles(cfg, store);
  const endpoints = loadEndpoints(store);
  const byId = new Map(bundles.map((b) => [b.row.id, b]));
  const counts = store.routeCounts();
  const insights = analyze(store, bundles);
  out('insights.json', insights);
  const gql = buildGraphqlCatalog(store.allRequests());
  out('api/graphql-operations.json', gql);

  // ---- project-info / manifest / sitemap
  out('project-info.json', {
    project: cfg.projectName, baseUrl: cfg.baseUrl, generatedAt: new Date().toISOString(), generator: 'website-extraction 1.0.0',
    startedAt: store.getMeta('startedAt') ?? null, finishedAt: store.getMeta('finishedAt') ?? null,
    routeCounts: counts, screenshots: store.screenshotCount(), endpoints: endpoints.length, assets: store.assetCount(),
    viewports: cfg.viewports, safety: { destructiveActionsExecuted: false, mutatingRequestsBlockedDuringInteractions: cfg.interactions.blockMutatingRequests, authSecretsExported: false },
    notes: ['Exports may still contain confidential business data (screenshots, DOM text, API samples). Handle per your data-classification policy.'],
  });
  out('route-manifest.json', {
    project: cfg.projectName, generatedAt: new Date().toISOString(),
    routes: bundles.map((b) => ({
      id: b.row.id, url: b.row.url, pathname: b.row.pathname, query: b.route?.query ?? {}, title: b.row.title, label: b.row.label, parentId: b.row.parent_id,
      depth: b.row.depth, discoverySource: b.row.source, discoveredAt: b.row.discovered_at, authenticationRequired: !!b.row.auth_required,
      httpStatus: b.row.http_status, status: b.row.status, error: b.row.error, redirectedTo: b.row.redirected_to,
      screenshots: store.screenshotsFor(b.row.id).map((s) => `routes/${b.row.id}/${s.filename}`),
      dom: b.dom ? `routes/${b.row.id}/dom.json` : null, apiRequests: `routes/${b.row.id}/api-requests.json`, interactions: `routes/${b.row.id}/interactions.json`,
      screenType: b.screenType, screenName: b.screenName,
    })),
  });
  const tree = (parent: string | null): any[] => bundles.filter((b) => b.row.parent_id === parent && b.row.id !== parent).map((b) => ({ id: b.row.id, url: b.row.url, label: b.row.label || b.row.title, children: tree(b.row.id) }));
  const roots = bundles.filter((b) => !b.row.parent_id || !byId.has(b.row.parent_id));
  out('sitemap.json', { project: cfg.projectName, baseUrl: cfg.baseUrl, roots: roots.map((b) => ({ id: b.row.id, url: b.row.url, label: b.row.label || b.row.title, children: tree(b.row.id) })) });

  // ---- assets manifest
  const assets = store.allAssets();
  out('assets/asset-manifest.json', {
    generatedAt: new Date().toISOString(),
    totalDownloaded: assets.filter((a) => a.status === 'downloaded').length,
    uniqueContent: new Set(assets.filter((a) => a.sha256).map((a) => a.sha256)).size,
    assets: assets.map((a) => ({ url: a.url, filename: a.filename, extension: a.ext, mimeType: a.mime, size: a.size, sha256: a.sha256, category: a.category, status: a.status, error: a.error, routes: JSON.parse(a.routes), sourceMap: a.source_map })),
  });

  // ---- API
  writeApi(root, endpoints, byId, out);

  // ---- workflows
  const navEdges = bundles.filter((b) => b.row.parent_id).map((b) => ({ from: b.row.parent_id, to: b.row.id, label: b.row.label, via: b.row.source }));
  out('workflows/navigation.json', { nodes: bundles.map((b) => ({ id: b.row.id, url: b.row.url, label: b.row.label || b.row.title, depth: b.row.depth, source: b.row.source })), edges: navEdges });
  out('workflows/interactions.json', { generatedAt: new Date().toISOString(), routes: bundles.filter((b) => b.interactions.length || b.blocked.length).map((b) => ({ routeId: b.row.id, interactions: b.interactions, notExecuted: b.blocked })) });
  const workflows = buildWorkflows(bundles);
  out('workflows/business-workflows.json', { generatedAt: new Date().toISOString(), legend: { observed: 'seen directly in the UI/network during authorized extraction', inferred: 'derived from observed data; verify with the owner', unverified: 'cannot be known from browser observation alone' }, workflows });

  // ---- documentation
  out('documentation/route-catalog.md', routeCatalog(cfg, bundles, store));
  out('documentation/ui-components.md', uiComponents(bundles));
  out('documentation/api-documentation.md', apiDoc(endpoints, byId));
  out('documentation/business-logic.md', businessLogic(bundles, workflows, endpoints));
  out('documentation/navigation-map.md', navigationMap(bundles, cfg));
  out('documentation/component-inventory.md', componentInventory(bundles));
  out('documentation/api-integration-map.md', apiIntegration(bundles, endpoints));
  out('documentation/application-specification.md', appSpec(cfg, bundles, endpoints, store));
  for (const b of bundles) out(`documentation/screen-specifications/${b.row.id}.md`, screenSpec(b, endpoints, store));
  out('documentation/screen-specifications/README.md', `# Screen specifications\n\n${bundles.map((b) => `- [${b.screenName}](${b.row.id}.md) – \`${b.row.pathname}\` (${b.screenType})`).join('\n')}\n`);
  void docDir;
  const bp = buildBlueprint({ cfg, store, bundles, endpoints, insights, gql, componentMap: COMPONENT_MAP });
  out('AI_README.md', aiReadme(cfg, bundles, endpoints, counts, store.screenshotCount()));
  out('APP_BLUEPRINT.md', bp.markdown);
  out('blueprint.json', bp.json);
  out('documentation/APP_BLUEPRINT.md', bp.markdown);

  return { files };
}

// ---------------------------------------------------------------------------- API outputs
function writeApi(root: string, endpoints: EndpointRecord[], byId: Map<string, RouteBundle>, out: (rp: string, c: string | object) => void): void {
  out('api/endpoints.json', {
    generatedAt: new Date().toISOString(), count: endpoints.length,
    endpoints: endpoints.map((e) => ({ key: e.key, method: e.method, origin: e.origin, path: e.path, flags: e.flags, callCount: e.count, statuses: e.statuses, queryParams: e.queryParams, contentTypes: e.contentTypes, entityGuess: e.entityGuess ?? null, pagination: e.pagination ?? null, sorting: e.sorting ?? null, filtering: e.filtering ?? null, graphqlOperations: e.graphqlOperations, avgDurationMs: e.avgDurationMs, routes: e.routes, firstSeen: e.firstSeen, lastSeen: e.lastSeen })),
  });
  for (const e of endpoints) {
    if (e.requestSchema) out(`api/request-schemas/${e.slug}.json`, { endpoint: e.key, schema: e.requestSchema });
    if (e.responseSamples.length || e.requestSamples.length) out(`api/response-samples/${e.slug}.json`, { endpoint: e.key, note: 'Redacted; arrays truncated; real values may be confidential.', requestSamples: e.requestSamples, responseSamples: e.responseSamples, responseSchema: e.responseSchema ?? null });
  }
  out('api/api-documentation.md', apiDoc(endpoints, byId));
}

function routeLabel(id: string, byId: Map<string, RouteBundle>): string {
  const b = byId.get(id);
  return b ? `${b.screenName}` : id;
}

function apiDoc(endpoints: EndpointRecord[], byId: Map<string, RouteBundle>): string {
  const L = ['# API documentation (observed)', '', `Generated ${new Date().toISOString()}. Everything below was **observed** in browser traffic; schemas are **inferred** from sampled payloads (all secrets redacted).`, '', `Total distinct endpoints: **${endpoints.length}**`, ''];
  const groups: Record<string, EndpointRecord[]> = {};
  for (const e of endpoints) for (const f of (e.flags.length ? [e.flags.find((x) => ['graphql', 'auth', 'upload', 'download', 'websocket'].includes(x)) ?? 'rest'] : ['rest'])) (groups[f] ??= []).push(e);
  L.push('| Kind | Count |', '|---|---|', ...Object.entries(groups).map(([k, v]) => `| ${k} | ${v.length} |`), '');
  for (const e of endpoints) {
    L.push(`## \`${e.method} ${e.path}\``, '', `- Origin: ${e.origin}`, `- Flags: ${e.flags.join(', ') || '—'}`, `- Calls: ${e.count} · statuses: ${Object.entries(e.statuses).map(([s, n]) => `${s}×${n}`).join(', ') || '—'} · avg ${e.avgDurationMs} ms`);
    if (e.queryParams.length) L.push(`- Query params: ${e.queryParams.map((q) => `\`${q}\``).join(', ')}`);
    if (e.pagination) L.push(`- Pagination params: ${e.pagination.params.join(', ')}`);
    if (e.sorting) L.push(`- Sorting params: ${e.sorting.params.join(', ')}`);
    if (e.filtering) L.push(`- Filtering params: ${e.filtering.params.join(', ')}`);
    if (e.graphqlOperations.length) L.push(`- GraphQL operations: ${e.graphqlOperations.join(', ')}`);
    if (e.entityGuess) L.push(`- Entity (inferred from path): \`${e.entityGuess}\``);
    L.push(`- Used by screens: ${e.routes.map((r) => routeLabel(r, byId)).join(', ') || '—'}`);
    if (e.requestSchema) L.push('', '**Request schema (inferred)**', '```json', JSON.stringify(compact(e.requestSchema), null, 2), '```');
    if (e.responseSchema) L.push('', '**Response schema (inferred)**', '```json', JSON.stringify(compact(e.responseSchema), null, 2).slice(0, 6000), '```');
    L.push('');
  }
  if (!endpoints.length) L.push('_No API calls were captured. Run `extract --network` while authenticated._');
  return L.join('\n') + '\n';
}

function compact(s: any, depth = 0): any {
  if (!s || typeof s !== 'object') return s;
  const o: any = { type: s.type };
  if (s.properties && depth < 4) { o.properties = {}; for (const [k, v] of Object.entries(s.properties)) o.properties[k] = compact(v, depth + 1); if (s.required?.length) o.required = s.required; }
  if (s.items) o.items = compact(s.items, depth + 1);
  return o;
}

// ---------------------------------------------------------------------------- workflows
function buildWorkflows(bundles: RouteBundle[]): any[] {
  const wf: any[] = [];
  for (const b of bundles) {
    const rId = b.row.id;
    for (const f of b.forms.filter((x) => x.fields.length >= 1 && x.kind !== 'search-or-filter')) {
      wf.push({
        id: `${rId}:form:${f.name}`.slice(0, 120), type: 'form', startingRoute: b.row.pathname, startingRouteId: rId,
        initialUiState: f.state ?? 'initial', formName: f.name,
        requiredInputs: f.fields.filter((x) => x.required).map((x) => x.label || x.name), optionalInputs: f.fields.filter((x) => !x.required).map((x) => x.label || x.name),
        userInteraction: `Fill the fields and press: ${f.buttons.map((x) => x.label).join(' / ') || '(no visible button)'}  — NOT executed by the extractor`,
        visibleStateChanges: [], navigationChanges: [], relatedApiCalls: b.route?.apiEndpoints ?? [],
        expectedNextScreen: null,
        observed: { fields: f.fields.length, validationMessagesVisible: f.visibleValidationMessages },
        unverified: ['Result of submitting', 'Server-side validation', 'Conditional / dependent fields', 'Next screen after success'],
      });
    }
    for (const i of b.interactions.filter((x) => x.status === 'executed' && (x.resultingState.uiChanged || x.resultingState.urlChanged))) {
      wf.push({
        id: `${rId}:${i.id}`, type: 'ui-state', startingRoute: b.row.pathname, startingRouteId: rId, initialUiState: `url=${i.initialState.url}`,
        requiredInputs: [], userInteraction: `${i.interactionType} ${i.kind} “${i.element.name}”`,
        visibleStateChanges: [i.resultingState.dialog ? `Opens ${i.resultingState.dialog.role || 'dialog'} “${i.resultingState.dialog.title}” with buttons: ${i.resultingState.dialog.buttons.join(', ')}` : 'In-page UI content changed'],
        navigationChanges: i.resultingState.urlChanged ? [i.resultingState.url] : [], relatedApiCalls: i.relatedRequests ? [`${i.relatedRequests} request(s) during this interaction (see api-requests.json, state interaction:${i.id})`] : [],
        expectedNextScreen: i.resultingState.urlChanged ? i.resultingState.url : null, screenshots: { before: i.screenshotBefore, after: i.screenshotAfter }, unverified: [],
      });
    }
    for (const c of b.blocked) {
      wf.push({ id: `${rId}:blocked:${c.name}`.slice(0, 120), type: 'not-executed-control', startingRoute: b.row.pathname, startingRouteId: rId, initialUiState: 'initial', requiredInputs: [], userInteraction: `Button “${c.name}” exists – ${c.reason}`, visibleStateChanges: [], navigationChanges: [], relatedApiCalls: [], expectedNextScreen: null, unverified: ['Behaviour of this action was intentionally not exercised'] });
    }
  }
  return wf;
}

// ---------------------------------------------------------------------------- markdown docs
function routeCatalog(cfg: ResolvedConfig, bundles: RouteBundle[], store: Store): string {
  const L = [`# Route catalog – ${cfg.projectName}`, '', `Base URL: ${cfg.baseUrl} · routes: ${bundles.length}`, '', '| # | Route | Label / title | Type | Parent | Discovered via | Status | Screenshot |', '|---|---|---|---|---|---|---|---|'];
  bundles.forEach((b, i) => {
    const shot = store.screenshotsFor(b.row.id).find((s) => s.viewport === 'desktop' && s.state === 'initial');
    L.push(`| ${i + 1} | \`${b.row.pathname}${b.row.query}\` | ${(b.row.label || b.row.title || '').replace(/\|/g, '/')} | ${b.screenType} | ${b.row.parent_id ?? '—'} | ${b.row.source} | ${b.row.status}${b.row.error ? ` (${b.row.error.slice(0, 60).replace(/\|/g, '/')})` : ''} | ${shot ? `[desktop](../routes/${b.row.id}/${shot.filename})` : '—'} |`);
  });
  const failed = bundles.filter((b) => b.row.status === 'failed');
  if (failed.length) L.push('', '## Failed routes', ...failed.map((b) => `- \`${b.row.url}\`: ${b.row.error}`));
  return L.join('\n') + '\n';
}

function uiComponents(bundles: RouteBundle[]): string {
  const agg = new Map<string, { routes: Set<string>; total: number; examples: Set<string> }>();
  for (const b of bundles) for (const p of b.dom?.patterns ?? []) {
    const a = agg.get(p.type) ?? { routes: new Set(), total: 0, examples: new Set() };
    a.routes.add(b.row.id); a.total += p.count; p.examples.slice(0, 2).forEach((e) => a.examples.add(e.selector)); agg.set(p.type, a);
  }
  const L = ['# Observed UI patterns', '', 'Derived from DOM structure (class names, roles, semantics). This is **not** the original React component tree or TSX source.', '', '| Pattern | Routes using it | Total instances | Example selectors |', '|---|---|---|---|'];
  for (const [t, a] of [...agg.entries()].sort((x, y) => y[1].routes.size - x[1].routes.size)) L.push(`| ${t} | ${a.routes.size} | ${a.total} | ${[...a.examples].slice(0, 3).map((e) => `\`${e}\``).join(', ')} |`);
  const signals = new Map<string, number>();
  bundles.forEach((b) => b.dom?.uiSignals.forEach((s) => signals.set(s, (signals.get(s) ?? 0) + 1)));
  if (signals.size) L.push('', '## Technology signals', ...[...signals.entries()].map(([s, n]) => `- ${s} (${n} routes)`));
  return L.join('\n') + '\n';
}

function businessLogic(bundles: RouteBundle[], workflows: any[], endpoints: EndpointRecord[]): string {
  const L = ['# Business logic (observed vs inferred)', '', '> **Observed** = seen in the UI/network. **Inferred** = derived, verify with the product owner. **Unverified** = not knowable from the browser.', ''];
  L.push('## Observed: forms and validation');
  for (const b of bundles) for (const f of b.forms.filter((x) => x.kind !== 'search-or-filter' && x.fields.length)) {
    L.push('', `### ${b.screenName} → ${f.name}`, `Route \`${b.row.pathname}\`${f.state && f.state !== 'initial' ? ` (state ${f.state})` : ''}`, '', '| Field | Type | Required | Notes |', '|---|---|---|---|');
    for (const x of f.fields) L.push(`| ${x.label || x.name} | ${x.type} | ${x.required ? 'yes' : 'no'} | ${[x.maxlength && `maxlength ${x.maxlength}`, x.pattern && `pattern ${x.pattern}`, x.options?.length && `${x.options.length} options`, x.customSelect && 'custom select', x.helpText].filter(Boolean).join('; ')} |`);
    if (f.visibleValidationMessages.length) L.push('', 'Visible validation messages: ' + f.visibleValidationMessages.map((m) => `“${m}”`).join(', '));
  }
  L.push('', '## Observed: controls deliberately not executed');
  for (const b of bundles) for (const c of b.blocked) L.push(`- ${b.screenName}: “${c.name}” (${c.reason})`);
  L.push('', '## Inferred: data entities (from API paths)');
  const ents = [...new Set(endpoints.map((e) => e.entityGuess).filter(Boolean))];
  L.push(ents.length ? ents.map((e) => `- \`${e}\``).join('\n') : '- none captured');
  L.push('', '## Unverified (needs backend / owner confirmation)', '- Authorization rules per role (only the admin view was observed).', '- Approval / status-transition rules behind buttons that were not executed.', '- Server-side validation beyond the messages visible in the UI.', '- Calculated fields and background jobs.');
  L.push('', `Workflows catalogued: ${workflows.length} (see \`workflows/business-workflows.json\`).`);
  return L.join('\n') + '\n';
}

function navigationMap(bundles: RouteBundle[], cfg: ResolvedConfig): string {
  const L = ['# Navigation map', '', `Hierarchy follows the discovery graph (the route from which each screen was first reached).`, ''];
  const ids = new Set(bundles.map((b) => b.row.id));
  const kids = new Map<string | null, RouteBundle[]>();
  for (const b of bundles) { const p = b.row.parent_id && ids.has(b.row.parent_id) && b.row.parent_id !== b.row.id ? b.row.parent_id : null; (kids.get(p) ?? kids.set(p, []).get(p)!).push(b); }
  const walk = (p: string | null, d: number): void => {
    for (const b of kids.get(p) ?? []) { L.push(`${'  '.repeat(d)}- **${b.row.label || b.row.title || b.row.pathname}** — \`${b.row.pathname}\` _(via ${b.row.source})_ → ${b.screenName}`); if (d < 6) walk(b.row.id, d + 1); }
  };
  walk(null, 0);
  L.push('', '## Primary navigation items (sidebar / menu)');
  const nav = bundles.filter((b) => /navigation|expanded-menu/.test(b.row.source));
  L.push(nav.length ? nav.map((b) => `- ${b.row.label || b.row.title} → \`${b.row.pathname}\``).join('\n') : '- none detected');
  void cfg;
  return L.join('\n') + '\n';
}

function componentInventory(bundles: RouteBundle[]): string {
  const agg = new Map<string, Set<string>>();
  for (const b of bundles) for (const p of b.dom?.patterns ?? []) (agg.get(p.type) ?? agg.set(p.type, new Set()).get(p.type)!).add(b.screenName);
  const L = ['# UI component inventory', '', '| Observed pattern | Suggested component | Used on screens | Guidance |', '|---|---|---|---|'];
  for (const [t, screens] of [...agg.entries()].sort((a, b) => b[1].size - a[1].size)) {
    const m = COMPONENT_MAP[t] ?? { component: pascal(t), note: '' };
    L.push(`| ${t} | **${m.component}** | ${[...screens].slice(0, 6).join(', ')}${screens.size > 6 ? ` +${screens.size - 6}` : ''} | ${m.note} |`);
  }
  L.push('', '## Additional shared components to build', '- `AppHeader`, `SidebarNav`, `FormField` (text/select/date/checkbox with validation), `DataTable`, `FilterPanel`, `ConfirmDialog`, `EmptyState`, `ErrorState`, `LoadingSkeleton`.');
  return L.join('\n') + '\n';
}

function apiIntegration(bundles: RouteBundle[], endpoints: EndpointRecord[]): string {
  const byId = new Map(bundles.map((b) => [b.row.id, b]));
  const L = ['# API ↔ screen integration map', '', '## By screen', ''];
  for (const b of bundles) {
    const es = endpoints.filter((e) => e.routes.includes(b.row.id));
    if (!es.length) continue;
    L.push(`### ${b.screenName} (\`${b.row.pathname}\`)`, ...es.map((e) => `- \`${e.method} ${e.path}\` — ${e.flags.join(', ')}${e.pagination ? ` · paging: ${e.pagination.params.join('/')}` : ''}`), '');
  }
  L.push('## By endpoint', '', '| Endpoint | Entity | Flags | Screens |', '|---|---|---|---|');
  for (const e of endpoints) L.push(`| \`${e.method} ${e.path}\` | ${e.entityGuess ?? ''} | ${e.flags.join(', ')} | ${e.routes.map((r) => byId.get(r)?.screenName ?? r).join(', ')} |`);
  return L.join('\n') + '\n';
}

const LAYOUT: Record<ScreenType, { title: string; layout: string[] }> = {
  list: { title: 'List / data screen', layout: ['Page header with title and primary action (e.g. Add)', 'Search + filter bar above the table', 'Data table with the observed columns, sorting and row actions', 'Pagination using the same paging parameters as the API', 'Row click → detail/edit screen'] },
  form: { title: 'Form screen', layout: ['Single form, fields grouped into sections (or steps if the original has steps)', 'Field types, required flags and options exactly as listed in Forms', 'Primary submit + cancel actions; inline validation under each field'] },
  dashboard: { title: 'Dashboard', layout: ['Row of KPI/stat cards', 'Chart and summary widgets below', 'Auto-refresh at the observed polling interval, if any'] },
  hub: { title: 'Hub / menu screen', layout: ['Sections matching the original headings', 'Each link rendered as a card or list row'] },
  detail: { title: 'Content / detail screen', layout: ['Sections stacked in the observed order', 'Actions in the page header'] },
  auth: { title: 'Authentication screen', layout: ['Centered login form; password field masked', 'Error state for invalid credentials; redirect back to the requested page after login'] },
};

function screenSpec(b: RouteBundle, endpoints: EndpointRecord[], store: Store): string {
  const dir = `documentation/screen-specifications`;
  const toRoot = '../../';
  void dir;
  const es = endpoints.filter((e) => e.routes.includes(b.row.id));
  const shots = store.screenshotsFor(b.row.id);
  const lay = LAYOUT[b.screenType];
  const L = [`# ${b.screenName}`, '', `- **Original web route:** \`${b.row.pathname}${b.row.query}\` (route id \`${b.row.id}\`)`, `- **Screen type:** ${lay.title}`, `- **Title:** ${b.row.title ?? ''}`, `- **Reached from:** ${b.row.parent_id ?? 'entry point'} via ${b.row.source}${b.row.label ? ` (“${b.row.label}”)` : ''}`, `- **Purpose (inferred):** ${b.dom?.headings[0]?.text || b.row.label || b.row.title || 'n/a'}`, ''];
  L.push('## UI reference (screenshots)');
  const seen = new Set<string>();
  for (const s of shots) { if (seen.has(s.filename)) continue; seen.add(s.filename); L.push(`- ${s.viewport} · ${s.state} · ${s.kind}: ![${s.filename}](${toRoot}routes/${b.row.id}/${s.filename})`); }
  if (!shots.length) L.push('- (no screenshots captured)');
  L.push('', '## UI components (observed on web)');
  L.push(b.dom?.patterns.length ? b.dom.patterns.map((p) => `- ${p.type} ×${p.count} → suggested: **${COMPONENT_MAP[p.type]?.component ?? p.type}**`).join('\n') : '- n/a');
  L.push('', '## Layout structure (recommended)', ...lay.layout.map((x) => `1. ${x}`));
  if (b.dom?.tables.length) {
    L.push('', '## Data tables');
    for (const t of b.dom.tables) L.push(`- Columns (${t.columnCount}): ${t.headers.filter(Boolean).join(' · ') || 'n/a'}. Reproduce every column; **preserve all data fields**.`);
  }
  if (b.forms.length) {
    L.push('', '## Forms');
    for (const f of b.forms) L.push(`- **${f.name}** (${f.kind}): ${f.fields.map((x) => `${x.label || x.name} [${x.type}${x.required ? ', required' : ''}]`).join('; ') || 'no fields'}`);
  }
  L.push('', '## Data / API dependencies', ...(es.length ? es.map((e) => `- \`${e.method} ${e.path}\` (${e.flags.join(', ')})`) : ['- none observed (static or server-rendered content)']));
  L.push('', '## Navigation behaviour', `- Outgoing links discovered: ${b.route?.links?.discovered ?? 0}`, ...(b.interactions.filter((i) => i.resultingState.urlChanged).map((i) => `- “${i.element.name}” → ${i.resultingState.url}`)));
  L.push('', '## User interactions (observed, safe subset)', ...(b.interactions.length ? b.interactions.map((i) => `- ${i.kind}: “${i.element.name}” → ${i.status === 'executed' ? (i.resultingState.dialog ? `opens ${i.resultingState.dialog.role || 'dialog'} “${i.resultingState.dialog.title}”` : i.resultingState.uiChanged ? 'content changes in place' : 'no visible change') : i.status}`) : ['- none']));
  if (b.blocked.length) L.push('', '## Actions present but NOT executed', ...b.blocked.map((c) => `- “${c.name}” – requires confirmation flow design; behaviour unverified`));
  L.push('', '## States', '- **Loading:** skeleton/spinner while the API calls above resolve.', `- **Empty:** ${b.screenType === 'list' ? 'show an empty state with a search/filter reset action' : 'n/a'} (empty state itself not observed unless data was absent).`, '- **Error:** inline retry banner; 401 → re-authentication; other failures → toast + retry.', '', '## Implementation requirements', ...lay.layout.map((x) => `- ${x}`));
  if (b.route?.uiSignals?.length) L.push('', `_Web UI signals: ${b.route.uiSignals.join(', ')}_`);
  return L.join('\n') + '\n';
}

function appSpec(cfg: ResolvedConfig, bundles: RouteBundle[], endpoints: EndpointRecord[], store: Store): string {
  const L = [`# Application specification – ${cfg.projectName}`, '', `Generated ${new Date().toISOString()} from **${bundles.length}** routes, **${endpoints.length}** API endpoints and **${store.screenshotCount()}** screenshots.`, '', '> Observed facts are marked as such; anything about backend-only behaviour is **unverified** and must be confirmed with API/back-end documentation.', ''];
  L.push('## A. Route → screen mapping', '', '| Route | Screen | Type | Spec |', '|---|---|---|---|');
  for (const b of bundles) L.push(`| \`${b.row.pathname}${b.row.query}\` | ${b.screenName} | ${b.screenType} | [spec](screen-specifications/${b.row.id}.md) |`);

  L.push('', '## B. Screen specifications', '', 'One document per screen in `screen-specifications/` (UI components, layout, data & API dependencies, navigation, interactions, loading/empty/error states, implementation requirements, screenshots).');
  const typeCounts = bundles.reduce<Record<string, number>>((a, b) => ((a[b.screenType] = (a[b.screenType] ?? 0) + 1), a), {});
  L.push('', 'Screen-type distribution: ' + Object.entries(typeCounts).map(([k, v]) => `${k}: ${v}`).join(', '));

  L.push('', '## C. Component inventory', '', 'See [component-inventory.md](component-inventory.md).');
  L.push('', '## D. API integration', '', 'See [api-integration-map.md](api-integration-map.md) and [api-documentation.md](api-documentation.md).');

  L.push('', '## E. Navigation structure', '');
  const navItems = bundles.filter((b) => /navigation|expanded-menu/.test(b.row.source));
  const primary = (navItems.length ? navItems : bundles.filter((b) => b.row.depth <= 1)).slice(0, 60);
  L.push('Primary menu items (framework-neutral):', '', '| Menu label | Route | Screen |', '|---|---|---|', ...primary.map((b) => `| ${b.row.label || b.row.title || b.screenName} | \`${b.row.pathname}\` | ${b.screenName} |`));
  L.push('', 'Tabs found inside screens should become sub-routes or tab panels of the owning screen.');

  L.push('', '## F. Functional requirements', '', `- Authentication: web uses an authenticated session (admin role observed). A rebuild needs the same login flow (+MFA/SSO handling) and secure session/token storage – **verify the auth API with the backend team**.`, '- Observable workflows: see `workflows/business-workflows.json` and [business-logic.md](business-logic.md).', `- Forms catalogued: ${bundles.reduce((n, b) => n + b.forms.length, 0)}; controls intentionally not exercised: ${bundles.reduce((n, b) => n + b.blocked.length, 0)}.`);
  L.push('', '## G. UI reference', '', 'Each screen spec links to its screenshots (desktop; tablet/mobile when captured) under `routes/<route-id>/`.');
  L.push('', '## Known limitations', '- Only routes reachable with the authenticated admin account were observed.', '- DOM analysis does not reveal original React components or source code.', '- Server-side business rules are unverified; use API documentation / backend access to complete them.');
  return L.join('\n') + '\n';
}

/** Single entry point for an AI assistant: what this package is, how to read it, and the rules to follow. */
function aiReadme(cfg: ResolvedConfig, bundles: RouteBundle[], endpoints: EndpointRecord[], counts: Record<string, number>, shots: number): string {
  const nav = bundles.filter((b) => /navigation|expanded-menu/.test(b.row.source));
  const menu = (nav.length ? nav : bundles.filter((b) => b.row.depth <= 1)).slice(0, 80);
  const L = [
    `# AI README – ${cfg.projectName}`, '',
    `Generated ${new Date().toISOString()} from a read-only crawl of ${cfg.baseUrl}. **Read this file first**, then do the task the user gives you.`, '',
    '## What this package is',
    `A machine-and-human readable snapshot of the web application at ${cfg.baseUrl}: **${bundles.length}** pages (${counts.done ?? 0} fully extracted, ${counts.skipped ?? 0} skipped, ${counts.failed ?? 0} failed), **${endpoints.length}** API endpoints and **${shots}** screenshots. ` +
    'It describes what the application looks like and how it behaves so you can document, extend, test or recreate it in any technology the user asks for. It is **not** source code of the app.', '',
    '## How to use it (follow this order)',
    '1. Read `APP_BLUEPRINT.md` – the complete overview: navigation, API catalog, data models, dynamic fields, live updates, and a spec for every screen.',
    '2. For the menu / feature list: section 3 (Navigation) and section 2 (Route inventory) of the blueprint, or `documentation/navigation-map.md`.',
    '3. For one specific page: `documentation/screen-specifications/<route-id>.md` (route ids are in the blueprint route table) and the screenshots in `routes/<route-id>/`.',
    '4. For API work: `api/endpoints.json`, `api/graphql-operations.json`, `documentation/api-integration-map.md`; real sample responses are in `api/response-samples/` when present.',
    '5. For structured/programmatic use: `blueprint.json`, `route-manifest.json`, `sitemap.json`, `workflows/*.json`.',
    '6. Do what the user asks. If the user did not name a target stack, ask once; otherwise stay framework-neutral.', '',
    '## Folder map',
    '| Path | Contents |', '|---|---|',
    '| `AI_README.md` | this file |', '| `APP_BLUEPRINT.md` / `blueprint.json` | full overview (readable / structured) |',
    '| `documentation/` | route catalog, navigation map, UI components, component inventory, API docs, business logic, `application-specification.md`, `screen-specifications/` |',
    '| `routes/<route-id>/` | per-page data: screenshots, DOM summary, forms, interactions |', '| `api/` | endpoint catalog, GraphQL operations, response samples |',
    '| `workflows/` | navigation graph, safe interactions, inferred business workflows |', '| `assets/` | asset manifest (and downloaded assets if enabled) |',
    '| `insights.json` | derived findings: auth style, dynamic fields, polling, column→API mappings |', '',
    '## Conventions',
    '- Claims are tagged **[observed]** (seen in UI/network), **[inferred]** (derived – verify) or **[unverified]** (not knowable from a browser). Never present [inferred]/[unverified] items as facts.',
    '- Placeholders like `{id}` / `{uuid}` stand for identifiers; route ids (8-char strings) are stable keys across files.',
    '- All values in the package are redacted: no passwords, tokens or session cookies exist here and you must never ask for or invent them.', '',
    '## Safety and limits',
    '- The crawl was read-only: destructive buttons (delete/approve/submit/pay/logout…), impersonation links and logout URLs were **never** executed. Their outcomes are unknown.',
    '- Server-side rules (validation, permissions, calculations) are not visible; say so instead of guessing.',
    '- Only pages reachable by the crawled account were captured; other roles may see other menus.',
    '- The skipped/failed pages are listed in `route-manifest.json`; do not assume they do not exist.', '',
    '## Top-level menu (observed)', '', '| Menu label | Route |', '|---|---|',
    ...menu.map((b) => `| ${(b.row.label || b.row.title || b.screenName).replace(/\|/g, '/')} | \`${b.row.pathname}\` |`), '',
    '## When answering the user',
    '- Cite the file you took each fact from (e.g. `documentation/screen-specifications/ab12cd34.md`).',
    '- Prefer the exact labels, field names and endpoint paths found here over invented ones.',
    '- If the package lacks what is needed, list what is missing and suggest re-crawling that page (e.g. after logging in again) instead of guessing.', '',
  ];
  return L.join('\n');
}
