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

const COMPONENT_MAP: Record<string, { mobile: string; note: string }> = {
  header: { mobile: 'AppHeader (stack header)', note: 'Title + back button + overflow actions; collapse user/profile menu into a header menu.' },
  sidebar: { mobile: 'NavigationDrawer', note: 'Slide-in drawer (react-navigation Drawer) mirroring the sidebar hierarchy with expandable groups.' },
  navigation: { mobile: 'NavigationDrawer / TabBar', note: 'Primary destinations → bottom tabs (max 5) or drawer; the rest inside the drawer.' },
  card: { mobile: 'DashboardCard / ListCard', note: 'Full-width cards stacked vertically; two-column grid only for small KPI cards.' },
  table: { mobile: 'MobileList (card per row) + detail view', note: 'Do not render the table as-is. Show the 2–3 most important columns per card; move the rest into an expandable section or detail screen.' },
  form: { mobile: 'FormScreen with FormField components', note: 'Single column, sticky primary action, native keyboards per input type, inline validation.' },
  button: { mobile: 'Button / IconButton / FAB', note: 'Primary action as bottom-fixed button or FAB; secondary actions in overflow menu.' },
  dialog: { mobile: 'Modal / BottomSheet', note: 'Short confirmations → modal; forms/filters → bottom sheet or full-screen modal.' },
  tabs: { mobile: 'TabNavigation (top tabs / segmented control)', note: 'Scrollable top tabs; each tab is its own lazy-loaded route.' },
  dropdown: { mobile: 'Picker / ActionSheet / SearchableSelect', note: 'Native picker for short lists, searchable full-screen select for long lists.' },
  pagination: { mobile: 'InfiniteScroll footer / Pagination', note: 'FlatList onEndReached with the same page/pageSize parameters as the web API.' },
  breadcrumb: { mobile: 'Stack back navigation', note: 'Replace breadcrumbs with header back button and subtitle.' },
  search: { mobile: 'SearchInput', note: 'Header search bar or collapsible search with debounce.' },
  datepicker: { mobile: 'DatePicker (native)', note: 'Use platform date picker; keep the same date format on the API.' },
  'rich-text-editor': { mobile: 'RichTextEditor (WebView-based)', note: 'CKEditor/Quill have no RN equivalent; use a WebView editor or restrict to plain text + formatting toolbar.' },
  chart: { mobile: 'Chart (victory-native / react-native-svg)', note: 'Re-layout for portrait; allow horizontal scroll for wide series.' },
};

const rel = (from: string, to: string) => path.relative(from, to).replace(/\\/g, '/');

export interface GenerateOptions { mobile?: boolean }

/** Regenerate every derived artefact (manifest, API docs, workflows, documentation, mobile specification). */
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
      screenType: b.screenType, mobileScreen: b.screenName,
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
  out('documentation/mobile-app-specification.md', mobileSpec(cfg, bundles, endpoints, store));
  for (const b of bundles) out(`documentation/screen-specifications/${b.row.id}.md`, screenSpec(b, endpoints, store));
  out('documentation/screen-specifications/README.md', `# Screen specifications\n\n${bundles.map((b) => `- [${b.screenName}](${b.row.id}.md) – \`${b.row.pathname}\` (${b.screenType})`).join('\n')}\n`);
  void docDir;
  const bp = buildBlueprint({ cfg, store, bundles, endpoints, insights, gql, componentMap: COMPONENT_MAP });
  out('MOBILE_APP_BLUEPRINT.md', bp.markdown);
  out('blueprint.json', bp.json);
  out('documentation/MOBILE_APP_BLUEPRINT.md', bp.markdown);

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
  const L = ['# Mobile component inventory', '', '| Web pattern | Mobile component | Used on screens | Guidance |', '|---|---|---|---|'];
  for (const [t, screens] of [...agg.entries()].sort((a, b) => b[1].size - a[1].size)) {
    const m = COMPONENT_MAP[t] ?? { mobile: pascal(t), note: '' };
    L.push(`| ${t} | **${m.mobile}** | ${[...screens].slice(0, 6).join(', ')}${screens.size > 6 ? ` +${screens.size - 6}` : ''} | ${m.note} |`);
  }
  L.push('', '## Additional shared components to build', '- `AppHeader`, `NavigationDrawer`, `FormField` (text/select/date/checkbox with validation), `DataCard`, `FilterBottomSheet`, `ConfirmDialog`, `EmptyState`, `ErrorState`, `LoadingSkeleton`.');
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
  list: { title: 'List / data screen', layout: ['Header with title + search icon', 'Filter button → bottom sheet', 'FlatList of cards (2–3 key columns each), pull-to-refresh', 'Infinite scroll in place of pagination', 'Tap card → detail screen (remaining columns)'] },
  form: { title: 'Form screen', layout: ['ScrollView + KeyboardAvoidingView, single column', 'Group fields into collapsible sections / stepper if the web form has steps', 'Native pickers for select/date; sticky primary action at bottom', 'Inline validation under each field'] },
  dashboard: { title: 'Dashboard', layout: ['Horizontal KPI cards row', 'Vertical stack of chart/summary cards', 'Pull-to-refresh'] },
  hub: { title: 'Hub / menu screen', layout: ['SectionList: one section per web card/heading', 'Each link rendered as a list row with chevron (grid if icons exist)'] },
  detail: { title: 'Content / detail screen', layout: ['Scrollable stack of sections', 'Actions in header overflow menu or bottom bar'] },
  auth: { title: 'Authentication screen', layout: ['Centered form; secure text entry; biometric option (native)'] },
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
  L.push(b.dom?.patterns.length ? b.dom.patterns.map((p) => `- ${p.type} ×${p.count} → mobile: **${COMPONENT_MAP[p.type]?.mobile ?? p.type}**`).join('\n') : '- n/a');
  L.push('', '## Layout structure (recommended for mobile)', ...lay.layout.map((x) => `1. ${x}`));
  if (b.dom?.tables.length) {
    L.push('', '## Data tables → mobile lists');
    for (const t of b.dom.tables) L.push(`- Columns (${t.columnCount}): ${t.headers.filter(Boolean).join(' · ') || 'n/a'}. Recommendation: show first 2–3 columns on the card, keep the rest in the detail screen; **preserve all data fields**.`);
  }
  if (b.forms.length) {
    L.push('', '## Forms');
    for (const f of b.forms) L.push(`- **${f.name}** (${f.kind}): ${f.fields.map((x) => `${x.label || x.name} [${x.type}${x.required ? ', required' : ''}]`).join('; ') || 'no fields'}`);
  }
  L.push('', '## Data / API dependencies', ...(es.length ? es.map((e) => `- \`${e.method} ${e.path}\` (${e.flags.join(', ')})`) : ['- none observed (static or server-rendered content)']));
  L.push('', '## Navigation behaviour', `- Outgoing links discovered: ${b.route?.links?.discovered ?? 0}`, ...(b.interactions.filter((i) => i.resultingState.urlChanged).map((i) => `- “${i.element.name}” → ${i.resultingState.url}`)));
  L.push('', '## User interactions (observed, safe subset)', ...(b.interactions.length ? b.interactions.map((i) => `- ${i.kind}: “${i.element.name}” → ${i.status === 'executed' ? (i.resultingState.dialog ? `opens ${i.resultingState.dialog.role || 'dialog'} “${i.resultingState.dialog.title}”` : i.resultingState.uiChanged ? 'content changes in place' : 'no visible change') : i.status}`) : ['- none']));
  if (b.blocked.length) L.push('', '## Actions present but NOT executed', ...b.blocked.map((c) => `- “${c.name}” – requires confirmation flow design; behaviour unverified`));
  L.push('', '## States', '- **Loading:** skeleton/spinner while the API calls above resolve.', `- **Empty:** ${b.screenType === 'list' ? 'show EmptyState with the search/filter reset action' : 'n/a'} (empty state itself not observed unless data was absent).`, '- **Error:** inline retry banner; 401 → re-authentication; other failures → toast + retry.', '', '## Mobile adaptation requirements', ...lay.layout.map((x) => `- ${x}`));
  if (b.route?.uiSignals?.length) L.push('', `_Web UI signals: ${b.route.uiSignals.join(', ')}_`);
  return L.join('\n') + '\n';
}

function mobileSpec(cfg: ResolvedConfig, bundles: RouteBundle[], endpoints: EndpointRecord[], store: Store): string {
  const L = [`# Mobile application specification – ${cfg.projectName}`, '', `Generated ${new Date().toISOString()} from **${bundles.length}** routes, **${endpoints.length}** API endpoints and **${store.screenshotCount()}** screenshots.`, '', '> Observed facts are marked as such; anything about backend-only behaviour is **unverified** and must be confirmed with API/back-end documentation.', ''];
  L.push('## A. Route → screen mapping', '', '| Web route | Mobile screen | Type | Spec |', '|---|---|---|---|');
  for (const b of bundles) L.push(`| \`${b.row.pathname}${b.row.query}\` | ${b.screenName} | ${b.screenType} | [spec](screen-specifications/${b.row.id}.md) |`);

  L.push('', '## B. Screen specifications', '', 'One document per screen in `screen-specifications/` (UI components, layout, data & API dependencies, navigation, interactions, loading/empty/error states, mobile adaptation, screenshots).');
  const typeCounts = bundles.reduce<Record<string, number>>((a, b) => ((a[b.screenType] = (a[b.screenType] ?? 0) + 1), a), {});
  L.push('', 'Screen-type distribution: ' + Object.entries(typeCounts).map(([k, v]) => `${k}: ${v}`).join(', '));

  L.push('', '## C. Component inventory', '', 'See [component-inventory.md](component-inventory.md).');
  L.push('', '## D. API integration', '', 'See [api-integration-map.md](api-integration-map.md) and [api-documentation.md](api-documentation.md).');

  L.push('', '## E. Suggested React Navigation structure', '');
  const navItems = bundles.filter((b) => /navigation|expanded-menu/.test(b.row.source));
  const drawer = (navItems.length ? navItems : bundles.filter((b) => b.row.depth <= 1)).slice(0, 40);
  const stackRest = bundles.filter((b) => !drawer.includes(b));
  L.push('```tsx', "import { createDrawerNavigator } from '@react-navigation/drawer';", "import { createNativeStackNavigator } from '@react-navigation/native-stack';", '',
    'export type RootStackParamList = {', ...bundles.slice(0, 200).map((b) => `  ${b.screenName.replace(/Screen$/, '')}: undefined; // ${b.row.pathname}`), '};', '',
    'const Drawer = createDrawerNavigator();', 'const Stack = createNativeStackNavigator<RootStackParamList>();', '',
    'function Main() {', '  return (', '    <Drawer.Navigator>', ...drawer.map((b) => `      <Drawer.Screen name="${b.screenName.replace(/Screen$/, '')}" component={${b.screenName}} options={{ title: ${JSON.stringify(b.row.label || b.row.title || b.screenName)} }} />`), '    </Drawer.Navigator>', '  );', '}', '',
    'export function RootNavigator() {', '  return (', '    <Stack.Navigator>', '      <Stack.Screen name="Main" component={Main} options={{ headerShown: false }} />', ...stackRest.slice(0, 150).map((b) => `      <Stack.Screen name="${b.screenName.replace(/Screen$/, '')}" component={${b.screenName}} />`), '    </Stack.Navigator>', '  );', '}', '```');
  L.push('', 'Tabs found inside screens should become top-tab navigators nested in the owning screen.');

  L.push('', '## F. Functional requirements', '', `- Authentication: web uses an authenticated session (admin role observed). Mobile needs login (+MFA/SSO handling) and secure token storage – **verify the auth API with the backend team**.`, '- Observable workflows: see `workflows/business-workflows.json` and [business-logic.md](business-logic.md).', `- Forms catalogued: ${bundles.reduce((n, b) => n + b.forms.length, 0)}; controls intentionally not exercised: ${bundles.reduce((n, b) => n + b.blocked.length, 0)}.`);
  L.push('', '## G. UI reference', '', 'Each screen spec links to its desktop/tablet/mobile screenshots under `routes/<route-id>/`.');
  L.push('', '## Known limitations', '- Only routes reachable with the authenticated admin account were observed.', '- DOM analysis does not reveal original React components or source code.', '- Server-side business rules are unverified; use API documentation / backend access to complete them.');
  return L.join('\n') + '\n';
}
