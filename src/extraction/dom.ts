import path from 'node:path';
import * as cheerio from 'cheerio';
import type { Page } from 'playwright';
import type { ResolvedConfig } from '../config';
import type { Redactor } from '../security/redact';
import { DOM_SCRIPT, runScript } from '../browser/scripts';
import { writeJson, writeText } from '../utils/fsutil';

export interface DomExtraction {
  title: string;
  url: string;
  truncated: boolean;
  nodeCount: number;
  tree: DomNode | null;
  patterns: Array<{ type: string; count: number; examples: Array<{ selector: string; name: string }> }>;
  tables: Array<{ kind: string; selector: string; caption: string; headers: string[]; columnCount: number; rowCount: number; sampleRows: string[][] }>;
  headings: Array<{ level: number; text: string }>;
  landmarks: Array<{ role: string; selector: string; name: string }>;
  buttons: string[];
  uiSignals: string[];
}

export interface DomNode {
  tag: string; role?: string; attrs?: Record<string, string>; classes?: string[]; name?: string; text?: string;
  inputType?: string; visible: boolean; children?: DomNode[];
}

function sanitizeTree(node: DomNode, r: Redactor): void {
  if (node.attrs) {
    for (const k of ['href', 'src', 'action']) if (node.attrs[k]) node.attrs[k] = r.redactUrlLike(node.attrs[k]!);
    for (const [k, v] of Object.entries(node.attrs)) node.attrs[k] = r.redactString(v);
  }
  if (node.text) node.text = r.redactString(node.text);
  if (node.name) node.name = r.redactString(node.name);
  node.children?.forEach((c) => sanitizeTree(c, r));
}

export async function extractDom(page: Page, cfg: ResolvedConfig, r: Redactor, rootSelector?: string): Promise<DomExtraction | null> {
  const res = await runScript<DomExtraction | null>(page, DOM_SCRIPT, {
    rootSelector: rootSelector ?? null, maxNodes: cfg.dom.maxNodes, maxDepth: cfg.dom.maxDepth, tableSampleRows: cfg.dom.tableSampleRows,
  });
  if (!res) return null;
  if (res.tree) sanitizeTree(res.tree, r);
  for (const t of res.tables) t.sampleRows = t.sampleRows.map((row) => row.map((c) => r.redactString(c)));
  return res;
}

/** HTML snapshot: scripts/styles bodies stripped, secrets & password values removed. */
export async function snapshotHtml(page: Page, r: Redactor): Promise<string> {
  const raw = await page.content();
  const $ = cheerio.load(raw);
  $('script').each((_, el) => {
    const $el = $(el);
    if ($el.attr('src')) $el.text(''); else $el.text('/* inline script removed */');
  });
  $('input[type=password]').attr('value', '');
  $('input[type=hidden]').each((_, el) => {
    const $el = $(el);
    const n = ($el.attr('name') ?? '') + ' ' + ($el.attr('id') ?? '');
    if (r.isSensitiveKey(n)) $el.attr('value', r.mask);
  });
  $('[data-wx-probe],[data-wx-int],[data-wx-int-b],[data-wx-root]').each((_, el) => {
    for (const a of ['data-wx-probe', 'data-wx-int', 'data-wx-int-b', 'data-wx-root']) $(el).removeAttr(a);
  });
  $('meta[name=csrf-token],meta[name=_csrf]').attr('content', r.mask);
  return r.redactText($.html());
}

export function writeDom(routeDir: string, html: string, dom: DomExtraction): void {
  writeText(path.join(routeDir, 'dom.html'), html);
  writeJson(path.join(routeDir, 'dom.json'), dom);
}
