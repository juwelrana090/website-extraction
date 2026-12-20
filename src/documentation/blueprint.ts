import type { ResolvedConfig } from '../config';
import type { Store } from '../storage/db';
import type { EndpointRecord } from '../network/endpoints';
import type { Schema } from '../network/schema';
import type { RouteBundle } from './bundles';
import type { Insights } from '../analysis/insights';
import type { GraphqlOperation } from '../analysis/graphql';

const rows = (cells: string[][]) => cells.map((c) => `| ${c.map((x) => String(x ?? '').replace(/\|/g, '/').replace(/\n/g, ' ')).join(' | ')} |`);
const tsName = (s: string) => s.replace(/[^A-Za-z0-9]+/g, ' ').trim().split(/\s+/).map((w) => w[0]!.toUpperCase() + w.slice(1)).join('') || 'Model';

function tsType(s: Schema | undefined, indent = 0, depth = 0): string {
  if (!s) return 'unknown';
  const t = Array.isArray(s.type) ? s.type : [s.type];
  const parts = t.map((x) => {
    if (x === 'integer' || x === 'number') return 'number';
    if (x === 'string' || x === 'boolean' || x === 'null') return x;
    if (x === 'array') return `Array<${tsType(s.items, indent, depth + 1)}>`;
    if (x === 'object') {
      if (!s.properties || !Object.keys(s.properties).length) return 'Record<string, unknown>';
      if (depth > 4) return 'Record<string, unknown>';
      const pad = '  '.repeat(indent + 1);
      const req = new Set(s.required ?? []);
      const body = Object.entries(s.properties).map(([k, v]) => `${pad}${/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k)}${req.has(k) ? '' : '?'}: ${tsType(v, indent + 1, depth + 1)};`).join('\n');
      return `{\n${body}\n${'  '.repeat(indent)}}`;
    }
    return 'unknown';
  });
  return [...new Set(parts)].join(' | ');
}

function responseRoot(s: Schema | undefined): Schema | undefined {
  if (!s || s.type !== 'object' || !s.properties) return s;
  // unwrap { data: [...] } / { items: [...] } / { result: ... } envelopes
  for (const k of ['data', 'items', 'results', 'result', 'records', 'rows', 'content', 'value']) if (s.properties[k] && Object.keys(s.properties).length <= 6) return s.properties[k];
  return s;
}

export interface BlueprintInput { cfg: ResolvedConfig; store: Store; bundles: RouteBundle[]; endpoints: EndpointRecord[]; insights: Insights; gql: GraphqlOperation[]; componentMap: Record<string, { mobile: string; note: string }> }

export function buildBlueprint(inp: BlueprintInput): { markdown: string; json: object } {
  const { cfg, store, bundles, endpoints: allEndpoints, insights, gql, componentMap } = inp;
  const isApi = (e: EndpointRecord) => /\/api\//i.test(e.path) || e.flags.includes('graphql') || e.method === 'WS';
  const endpoints = allEndpoints.filter(isApi);
  const noise = allEndpoints.filter((e) => !isApi(e));
  // headings that appear on many screens are app chrome (chat widget, header), not page content
  const hc = new Map<string, number>();
  for (const b of bundles) for (const t of new Set((b.dom?.headings ?? []).map((x) => x.text))) hc.set(t, (hc.get(t) ?? 0) + 1);
  const chrome = new Set([...hc].filter(([, n]) => n > Math.max(3, bundles.length * 0.25)).map(([t]) => t));
  const purposeOf = (b: RouteBundle) => b.row.label || b.row.title || b.dom?.headings.find((x) => !chrome.has(x.text))?.text || '';
  const byId = new Map(bundles.map((b) => [b.row.id, b]));
  const counts = store.routeCounts();
  const forms = bundles.flatMap((b) => b.forms.filter((f) => f.kind !== 'search-or-filter' && f.fields.length).map((f) => ({ b, f })));
  const tables = bundles.flatMap((b) => (b.dom?.tables ?? []).map((t) => ({ b, t })));
  const typeCount = bundles.reduce<Record<string, number>>((a, b) => ((a[b.screenType] = (a[b.screenType] ?? 0) + 1), a), {});
  const L: string[] = [];
  const h = (s: string) => L.push('', s, '');

  L.push(`# ${cfg.projectName} – React Native Mobile App Blueprint`, '',
    `Generated ${new Date().toISOString()} by website-extraction from an authorized, read-only crawl of ${cfg.baseUrl}.`, '',
    '> **How to use this file (for a developer or an AI coding assistant):** it is the single source of truth for rebuilding the web app as a React Native app that talks to the *same* HTTP APIs. ' +
    'Build the navigation (section 3), the typed API client (section 4–5), then each screen (section 8). Every claim is tagged **[observed]** (seen in UI/network), **[inferred]** (derived – verify) or **[unverified]** (not knowable from a browser).');

  h('## 1. At a glance');
  L.push(...rows([['Metric', 'Value'], ['---', '---'], ['Routes/screens', String(bundles.length)], ['Screen types', Object.entries(typeCount).map(([k, v]) => `${k}: ${v}`).join(', ')], ['Forms (excl. search/filter)', String(forms.length)], ['Data tables', String(tables.length)], ['API endpoints', String(endpoints.length)], ['Metadata-driven screens', String(Object.values(insights.routes).filter((r) => r.rendering !== 'static-or-unknown').length)], ['Polling endpoints', String(insights.liveUpdates.polling.length)], ['WebSockets', String(insights.liveUpdates.websockets.length)], ['Route status', JSON.stringify(counts)], ['Screenshots', String(store.screenshotCount())]]));
  L.push('', `Auth style: **${insights.authStyle.observed}** – ${insights.authStyle.details}`);

  h('## 2. Route inventory (all screens)');
  L.push(...rows([['#', 'Route', 'Screen', 'Type', 'Purpose', 'Forms', 'Tables', 'Rendering', 'APIs'], ['---', '---', '---', '---', '---', '---', '---', '---', '---'],
    ...bundles.map((b, i) => [String(i + 1), `\`${b.row.pathname}${b.row.query}\``, b.screenName, b.screenType, purposeOf(b), String(b.forms.filter((f) => f.kind !== 'search-or-filter' && f.fields.length).length), String(b.dom?.tables.length ?? 0), insights.routes[b.row.id]?.rendering ?? '', String(endpoints.filter((e) => e.routes.includes(b.row.id)).length)])]));

  h('## 3. Navigation');
  const ids = new Set(bundles.map((b) => b.row.id));
  const kids = new Map<string | null, RouteBundle[]>();
  for (const b of bundles) { const p = b.row.parent_id && ids.has(b.row.parent_id) && b.row.parent_id !== b.row.id ? b.row.parent_id : null; (kids.get(p) ?? kids.set(p, []).get(p)!).push(b); }
  const walk = (p: string | null, d: number): void => { for (const b of kids.get(p) ?? []) { L.push(`${'  '.repeat(d)}- **${b.row.label || b.row.title || b.row.pathname}** \`${b.row.pathname}\` → \`${b.screenName}\``); if (d < 6) walk(b.row.id, d + 1); } };
  walk(null, 0);
  const navItems = bundles.filter((b) => /navigation|expanded-menu/.test(b.row.source));
  const drawer = (navItems.length ? navItems : bundles.filter((b) => b.row.depth <= 1)).slice(0, 60);
  L.push('', 'Suggested structure: **Drawer** (primary menu items below) containing **native stacks**; tabs inside screens become top tabs.', '', '```tsx');
  L.push("const Drawer = createDrawerNavigator();", 'const Stack = createNativeStackNavigator();', '',
    'export const DRAWER_ITEMS = [', ...drawer.map((b) => `  { name: '${b.screenName.replace(/Screen$/, '')}', title: ${JSON.stringify(b.row.label || b.row.title || b.screenName)}, webPath: ${JSON.stringify(b.row.pathname)} },`), '];', '```');

  h('## 4. API client');
  L.push(`Base URL (web): \`${cfg.baseUrl}\`. Endpoint paths below use \`{id}\`/\`{uuid}\` placeholders where the web app used identifiers.`, '',
    '```ts', '// api/client.ts – single fetch wrapper; attach auth per section 1 (confirm token flow with backend team)', 'export async function api<T>(method: string, path: string, opts: { query?: Record<string, string | number>; body?: unknown } = {}): Promise<T> {',
    "  const url = new URL(path, BASE_URL); Object.entries(opts.query ?? {}).forEach(([k, v]) => url.searchParams.set(k, String(v)));",
    "  const res = await fetch(url, { method, headers: { 'Content-Type': 'application/json', ...authHeaders() }, body: opts.body ? JSON.stringify(opts.body) : undefined });",
    '  if (res.status === 401) throw new AuthExpiredError();', '  if (!res.ok) throw new ApiError(res.status, await res.text());', '  return res.json() as Promise<T>;', '}', '```', '');
  L.push(...rows([['Method', 'Path', 'Kind', 'Query params', 'Entity', 'Used by screens'], ['---', '---', '---', '---', '---', '---'],
    ...endpoints.map((e) => [e.method, `\`${e.path}\``, e.flags.join(', '), e.queryParams.join(', '), e.entityGuess ?? '', e.routes.map((r) => byId.get(r)?.screenName ?? r).slice(0, 5).join(', ')])]));
  if (noise.length) L.push('', `Static / third-party resources (not part of the app API, omitted): ${noise.length} (i18n language files, icon sets, etc.).`);
  L.push('', '### 4.1 GraphQL operations (the main data API) [observed]', '', 'All data calls go through one URL (`POST /ngxapi/api/graphql`). Each operation below is a separate query/mutation; many return `{ dataJson: "<JSON string>" }` – JSON.parse the string to get the payload (its shape is shown in section 5.1).', '');
  if (gql.length) {
    L.push(...rows([['Operation', 'Kind', 'Calls', 'Screens', 'Payload'], ['---', '---', '---', '---', '---'], ...gql.map((o) => [`\`${o.name}\``, o.type, String(o.calls), String(o.routeIds.length), o.payloadIsJsonString ? 'JSON string (dataJson)' : 'plain'])]), '');
    for (const o of gql) {
      L.push(`#### \`${o.name}\` (${o.type})`, '```graphql', o.exampleQuery.trim(), '```');
      if (o.exampleVariables && Object.keys(o.exampleVariables as object).length) L.push('variables: `' + JSON.stringify(o.exampleVariables).slice(0, 300) + '`');
      if (o.type === 'mutation') L.push(`> ⚠ ${o.notes[o.notes.length - 1] ?? 'Mutation.'}`);
      L.push('');
    }
  } else L.push('_No GraphQL calls captured._');
  if (!endpoints.length) L.push('', '_No API traffic captured – re-run extraction with network capture enabled while logged in._');

  h('## 5. Data models (TypeScript, inferred from real responses) [inferred]');
  L.push('Inferred from sampled payloads – optional (`?`) means the field was absent in some samples. Verify against backend contracts.', '', '```ts');
  const seenModels = new Set<string>();
  for (const e of endpoints) {
    if (!e.responseSchema) continue;
    const name = tsName(e.entityGuess ?? e.path.split('/').filter((x) => !x.startsWith('{')).slice(-2).join(' '));
    const id = `${name}${e.method}`;
    if (seenModels.has(id)) continue; seenModels.add(id);
    L.push(`// ${e.method} ${e.path}`, `export type ${name}${e.method === 'GET' ? 'Response' : e.method[0] + e.method.slice(1).toLowerCase() + 'Response'} = ${tsType(responseRoot(e.responseSchema))};`);
    if (e.requestSchema) L.push(`export type ${name}${e.method[0] + e.method.slice(1).toLowerCase()}Request = ${tsType(e.requestSchema)};`);
    L.push('');
  }
  L.push('```', '');
  L.push('### 5.1 GraphQL payload types (inferred from real responses) [inferred]', '', '```ts');
  for (const o of gql) {
    const sch = o.payloadSchema ?? o.responseSchema; if (!sch) continue;
    L.push(`// ${o.type} ${o.name}${o.payloadIsJsonString ? ' – JSON.parse(data.' + o.name.split('.')[0] + '.' + o.name.split('.')[1] + '.dataJson)' : ''}`, `export type ${tsName(o.name)}Result = ${tsType(sch)};`, '');
  }
  L.push('```');

  h('## 6. Dynamic (metadata-driven) fields');
  L.push('Some enterprise UIs build forms and grids from definitions returned by an API. The extractor looks for responses that are arrays of {name + label/type} objects and links them to what is rendered.', '');
  if (insights.dynamicFieldSources.length) {
    for (const s of insights.dynamicFieldSources) {
      L.push(`### ${s.method} \`${s.endpoint.replace(/^\w+ /, '')}\` → \`${s.jsonPath}\` (${s.kind}, ${s.fieldCount} fields)`, `Used by: ${s.usedByRoutes.map((r) => byId.get(r)?.screenName ?? r).join(', ') || '—'}`, '');
      L.push(...rows([['name', 'label', 'type', 'required', 'options'], ['---', '---', '---', '---', '---'], ...s.fields.slice(0, 25).map((f) => [f.name, f.label ?? '', f.type ?? '', f.required === undefined ? '' : String(f.required), (f.options ?? []).slice(0, 6).join(', ')])]), '');
    }
    L.push('**Mobile implementation:** fetch the definition endpoint, then render with a `DynamicForm` / `DynamicGrid` component that maps `type` → native input (text, number, date picker, select/lookup, checkbox) and honours `required`/`options`. Do **not** hard-code these fields.');
  } else L.push('No definition payloads were detected. Either the screens are statically coded (fields are in the DOM only) or definitions arrive in a shape the detector does not recognise – inspect `api/response-samples/` manually. [unverified]');
  const dyn = Object.values(insights.routes).filter((r) => r.rendering !== 'static-or-unknown');
  if (dyn.length) L.push('', '**Screens affected:** ' + dyn.map((r) => `${byId.get(r.routeId)?.screenName} (${r.rendering})`).join(', '));

  h('## 7. Live updates and refresh behaviour');
  const lu = insights.liveUpdates;
  L.push('How the web UI stays in sync with server data (row added / removed) – observed from traffic only.', '');
  L.push('**Polling [observed/inferred]**');
  L.push(...(lu.polling.length ? rows([['Endpoint', 'Screen', 'Calls', 'Interval', 'Regular'], ['---', '---', '---', '---', '---'], ...lu.polling.map((p) => [`\`${p.endpoint}\``, byId.get(p.routeId)?.screenName ?? p.routeId, String(p.occurrences), p.intervalMs ? `${Math.round(p.intervalMs / 100) / 10}s` : '', String(p.regular)])]) : ['- none detected']));
  L.push('', '**WebSocket / SSE [observed]**', ...(lu.websockets.length || lu.serverSentEvents.length ? [...lu.websockets.map((w) => `- WS \`${w.url}\``), ...lu.serverSentEvents.map((w) => `- SSE \`${w.url}\``)] : ['- none detected']));
  L.push('', '**Refetch after safe UI interactions [observed]** (search, sort, paging, tabs)');
  L.push(...(lu.interactionRefetch.length ? lu.interactionRefetch.slice(0, 40).map((x) => `- ${byId.get(x.routeId)?.screenName}: ${x.interaction} → ${x.endpoints.map((e) => '`' + e + '`').join(', ')}`) : ['- none']));
  L.push('', '**Mobile implementation:** use TanStack Query: `refetchInterval` equal to the observed polling interval, `useFocusEffect` refetch on screen focus, pull-to-refresh, and `invalidateQueries(listKey)` after any create/update/delete. Add a WebSocket hook only if a socket was observed.', '', ...lu.notes.map((n) => `> ${n}`));

  h('## 8. Screen specifications');
  for (const b of bundles) {
    const ins = insights.routes[b.row.id];
    const es = endpoints.filter((e) => e.routes.includes(b.row.id));
    const shots = store.screenshotsFor(b.row.id);
    const shot = shots.find((s) => s.viewport === 'mobile' && s.kind !== 'viewport') ?? shots.find((s) => s.viewport === 'desktop' && s.kind !== 'viewport') ?? shots[0];
    L.push(`### 8.${bundles.indexOf(b) + 1} ${b.screenName}`, '', `- Web route: \`${b.row.pathname}${b.row.query}\` · type **${b.screenType}** · rendering **${ins?.rendering ?? 'n/a'}**`, `- Purpose [inferred]: ${purposeOf(b) || 'n/a'}`, `- Reached from: ${b.row.parent_id ? (byId.get(b.row.parent_id)?.screenName ?? b.row.parent_id) : 'entry point'} (${b.row.source}${b.row.label ? `: “${b.row.label}”` : ''})`);
    if (shot) L.push(`- Reference screenshot: \`routes/${b.row.id}/${shot.filename}\``);
    const secs = (b.dom?.headings ?? []).filter((x) => !chrome.has(x.text)).slice(0, 10);
    if (secs.length) L.push(`- Sections: ${secs.map((x) => x.text).join(' · ')}`);
    const comps = (b.dom?.patterns ?? []).map((p) => `${p.type}×${p.count}→${componentMap[p.type]?.mobile ?? p.type}`);
    if (comps.length) L.push(`- Components: ${comps.join(', ')}`);
    for (const t of b.dom?.tables ?? []) {
      L.push('', `**Table “${t.caption || t.selector}”** – ${t.columnCount} columns, ${t.rowCount} rows seen`);
      const maps = ins?.columnMappings.filter((m) => m.table === (t.caption || t.selector)) ?? [];
      L.push(...rows([['Column', 'API field', 'Source endpoint'], ['---', '---', '---'], ...t.headers.filter(Boolean).map((hh) => { const m = maps.find((x) => x.column === hh); return [hh, m?.apiField ?? '?', m?.endpoint ? `\`${m.endpoint}\`` : '']; })]));
      L.push('Mobile: card list; first 2–3 columns on the card, rest in detail view.');
    }
    for (const f of b.forms.filter((x) => x.fields.length)) {
      L.push('', `**Form “${f.name}”** (${f.kind}${f.state && f.state !== 'initial' ? `, state ${f.state}` : ''}) – submit buttons: ${f.buttons.map((x) => x.label).join(' / ') || 'none'} (**not executed**)`);
      const maps = ins?.formFieldMappings.filter((m) => m.form === f.name) ?? [];
      L.push(...rows([['Field', 'Type', 'Required', 'Options / constraints', 'API field'], ['---', '---', '---', '---', '---'],
        ...f.fields.filter((x) => x.visible).map((x) => { const lk = ins?.lookups.find((l) => l.form === f.name && l.field === (x.label || x.name)); const m = maps.find((y) => y.field === (x.label || x.name));
          return [x.label || x.name, x.type, x.required ? 'yes' : 'no', [x.options?.length ? `${x.options.length} options: ${x.options.slice(0, 5).map((o) => o.label).join(', ')}` : '', lk ? `lookup from \`${lk.endpoint}\`` : '', x.maxlength ? `max ${x.maxlength}` : '', x.pattern ? `pattern ${x.pattern}` : ''].filter(Boolean).join('; '), m?.apiField ?? ''];
        })]));
    }
    const ui = b.interactions.filter((i) => i.status === 'executed' && (i.resultingState.uiChanged || i.resultingState.urlChanged));
    if (ui.length) L.push('', '**UI behaviours [observed]**', ...ui.slice(0, 15).map((i) => `- ${i.kind} “${i.element.name}” → ${i.resultingState.dialog ? `opens ${i.resultingState.dialog.role || 'dialog'} “${i.resultingState.dialog.title}” (${i.resultingState.dialog.buttons.join(', ')})` : i.resultingState.urlChanged ? `navigates to ${i.resultingState.url}` : 'changes content in place'}`));
    if (b.blocked.length) L.push('', '**Actions present but NOT executed [unverified outcome]**', ...b.blocked.map((c) => `- “${c.name}” (${c.kind}) – implement behind a confirmation dialog; check backend rules/permissions`));
    if (es.length) L.push('', '**APIs**', ...es.map((e) => `- \`${e.method} ${e.path}\` ${e.flags.join(',')}${e.pagination ? ` · paging: ${e.pagination.params.join('/')}` : ''}${e.sorting ? ` · sort: ${e.sorting.params.join('/')}` : ''}${e.filtering ? ` · filter: ${e.filtering.params.join('/')}` : ''}`));
    if (ins?.evidence.length) L.push('', ...ins.evidence.map((x) => `- ${x}`));
    L.push('', `States: loading skeleton · empty state · error + retry · 401 → re-login. Full spec: \`documentation/screen-specifications/${b.row.id}.md\``, '');
  }

  h('## 9. Safety, gaps and things to confirm with the backend team');
  L.push('- Buttons matching Delete/Approve/Reject/Submit/Save/Pay/Logout etc. were **never clicked**; mutating network calls were aborted during interactions. All create/update/delete payloads and responses are therefore **[unverified]** – obtain API docs or test in a sandbox.', '- Role/permission differences, server-side validation, calculations and workflow/approval rules are not observable here.', '- Only routes reachable by the crawled account were captured; hidden menus for other roles are missing.', '- DOM structure ≠ original React components; rebuild components natively using section 8 and screenshots.', '- Screenshots/DOM/API samples may contain confidential business data – protect this export.');

  h('## 10. Suggested build order');
  L.push('1. Project setup: Expo/React Native + TypeScript, React Navigation, TanStack Query, secure storage.', '2. Auth flow + API client (section 4) – confirm token mechanism first.', '3. Navigation shell (section 3).', '4. Shared components: `DynamicForm`, `DataCard`/list, `FilterSheet`, `ConfirmDialog`, states.', '5. Screens in order of API usage: list screens → detail → forms → hubs/dashboards.', '6. Refresh/polling behaviour (section 7).', '7. QA against screenshots and the web app side by side.');

  const json = {
    project: cfg.projectName, baseUrl: cfg.baseUrl, generatedAt: new Date().toISOString(), auth: insights.authStyle,
    screens: bundles.map((b) => ({ id: b.row.id, name: b.screenName, webPath: b.row.pathname + b.row.query, type: b.screenType, label: b.row.label || b.row.title, parent: b.row.parent_id, rendering: insights.routes[b.row.id]?.rendering,
      forms: b.forms.filter((f) => f.fields.length).map((f) => ({ name: f.name, kind: f.kind, fields: f.fields.filter((x) => x.visible).map((x) => ({ name: x.name, label: x.label, type: x.type, required: x.required, options: x.options?.map((o) => o.label) })), submitLabels: f.buttons.map((x) => x.label), submitted: false })),
      tables: (b.dom?.tables ?? []).map((t) => ({ headers: t.headers, columnMappings: insights.routes[b.row.id]?.columnMappings.filter((m) => m.table === (t.caption || t.selector)) })),
      apis: endpoints.filter((e) => e.routes.includes(b.row.id)).map((e) => `${e.method} ${e.path}`), notExecutedActions: b.blocked.map((c) => c.name) })),
    endpoints: endpoints.map((e) => ({ method: e.method, path: e.path, flags: e.flags, queryParams: e.queryParams, entity: e.entityGuess, pagination: e.pagination, sorting: e.sorting, filtering: e.filtering, requestSchema: e.requestSchema, responseSchema: e.responseSchema })),
    graphqlOperations: gql.map((o) => ({ name: o.name, type: o.type, calls: o.calls, screens: o.routeIds.length, query: o.exampleQuery, variables: o.exampleVariables, payloadIsJsonString: o.payloadIsJsonString, payloadSchema: o.payloadSchema, responseSchema: o.responseSchema })),
    dynamicFieldSources: insights.dynamicFieldSources, liveUpdates: insights.liveUpdates,
  };
  return { markdown: L.join('\n') + '\n', json };
}
