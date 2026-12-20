import type { DomExtraction } from '../extraction/dom';
import type { FormInfo } from '../extraction/forms';
import type { InteractionOutcome } from '../interactions/engine';

export function renderPageNotes(route: any, dom: DomExtraction | null, forms: FormInfo[], outcome: InteractionOutcome): string {
  const L: string[] = [];
  L.push(`# ${route.label || route.title || route.pathname}`);
  L.push('', `- **Route ID:** \`${route.id}\``, `- **URL:** ${route.url}`, `- **Title:** ${route.title || '(none)'}`, `- **Discovered via:** ${route.discoverySource}${route.parentId ? ` (parent \`${route.parentId}\`)` : ''}`, `- **HTTP status:** ${route.httpStatus ?? 'n/a'}`);
  if (route.redirectedTo) L.push(`- **Redirected to:** ${route.redirectedTo}`);
  if (dom) {
    L.push('', '## Observed UI');
    if (dom.headings.length) L.push('', '**Headings:** ' + dom.headings.slice(0, 12).map((h) => `h${h.level} “${h.text}”`).join(', '));
    if (dom.patterns.length) L.push('', '**Patterns:** ' + dom.patterns.map((p) => `${p.type}×${p.count}`).join(', '));
    if (dom.uiSignals.length) L.push('', '**UI signals:** ' + dom.uiSignals.join(', '));
    for (const t of dom.tables) L.push('', `**Table** (${t.kind}, ${t.rowCount} rows visible): ${t.headers.filter(Boolean).join(' | ') || '(no headers)'}`);
  }
  if (forms.length) {
    L.push('', '## Forms (documented, never submitted)');
    for (const f of forms) L.push(`- **${f.name}** [${f.kind}${f.state && f.state !== 'initial' ? `, state ${f.state}` : ''}]: ${f.fields.map((x) => `${x.label || x.name || x.type}${x.required ? '*' : ''} (${x.type})`).join(', ') || 'no fields'}; buttons: ${f.buttons.map((b) => b.label).join(', ') || 'none'}`);
  }
  if (outcome.interactions.length) {
    L.push('', '## Interactions executed (safe subset)');
    for (const i of outcome.interactions) L.push(`- \`${i.id}\` ${i.kind} “${i.element.name}” → ${i.status}${i.status === 'executed' ? `; ui changed: ${i.resultingState.uiChanged}; url changed: ${i.resultingState.urlChanged}${i.resultingState.dialog ? `; opened ${i.resultingState.dialog.role || 'dialog'} “${i.resultingState.dialog.title}”` : ''}` : ` (${i.reason})`}`);
  }
  if (outcome.blockedControls.length) {
    L.push('', '## Controls NOT executed (potentially destructive / business-critical)');
    for (const b of outcome.blockedControls) L.push(`- “${b.name}” (${b.kind}) – ${b.reason}`);
  }
  if (route.apiEndpoints?.length) L.push('', '## API calls observed on this route', ...route.apiEndpoints.map((e: string) => `- ${e}`));
  if (route.blockedMutatingRequests?.length) L.push('', '## Mutating requests blocked by the safety net', ...route.blockedMutatingRequests.map((b: any) => `- ${b.method} ${b.url} (${b.reason})`));
  L.push('', '## Unknown / unverified', '- Backend-only validation and business rules.', '- Conditional fields and role-dependent UI (only the admin view was observed).', '- Results of actions that were intentionally not executed.');
  return L.join('\n') + '\n';
}
