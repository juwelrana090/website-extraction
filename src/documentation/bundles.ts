import fs from 'node:fs';
import path from 'node:path';
import type { ResolvedConfig } from '../config';
import type { Store, RouteRow } from '../storage/db';
import type { DomExtraction } from '../extraction/dom';
import type { FormInfo } from '../extraction/forms';
import type { InteractionRecord, BlockedControl } from '../interactions/engine';
import { readJsonIfExists } from '../utils/fsutil';
import type { EndpointRecord } from '../network/endpoints';

export interface RouteBundle {
  row: RouteRow;
  dir: string;
  route: any | undefined;
  dom: DomExtraction | undefined;
  forms: FormInfo[];
  interactions: InteractionRecord[];
  blocked: BlockedControl[];
  screenName: string;
  screenType: ScreenType;
}

export type ScreenType = 'hub' | 'list' | 'form' | 'dashboard' | 'detail' | 'auth';

export function pascal(s: string): string {
  const out = s.replace(/[^A-Za-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean).map((w) => w[0]!.toUpperCase() + w.slice(1)).join('');
  return /^[0-9]/.test(out) ? 'Screen' + out : out || 'Home';
}

export function classifyScreen(dom: DomExtraction | undefined, forms: FormInfo[], linkCount: number): ScreenType {
  if (!dom) return 'detail';
  const pc = (t: string) => dom.patterns.find((p) => p.type === t)?.count ?? 0;
  const dataFields = forms.filter((f) => f.kind !== 'search-or-filter').reduce((n, f) => n + f.fields.filter((x) => x.visible && !['button', 'submit', 'search'].includes(x.type) && x.purpose !== 'search').length, 0);
  if (pc('form') > 0 && dom.patterns.some((p) => p.type === 'form') && forms.some((f) => f.fields.some((x) => x.type === 'password')) && pc('navigation') === 0) return 'auth';
  if (dataFields >= 3 && dom.tables.length === 0) return 'form';
  if (dom.tables.length > 0) return 'list';
  if (pc('chart') > 0) return 'dashboard';
  if (linkCount >= 6) return 'hub';
  if (dataFields >= 3) return 'form';
  return 'detail';
}

export function loadBundles(cfg: ResolvedConfig, store: Store): RouteBundle[] {
  const used = new Map<string, number>();
  return store.allRoutes().map((row) => {
    const dir = path.join(cfg.abs.exportDir, 'routes', row.id);
    const route = readJsonIfExists<any>(path.join(dir, 'route.json'));
    const dom = readJsonIfExists<DomExtraction>(path.join(dir, 'dom.json'));
    const forms = readJsonIfExists<{ forms: FormInfo[] }>(path.join(dir, 'forms.json'))?.forms ?? [];
    const inter = readJsonIfExists<{ interactions: InteractionRecord[]; blockedControls: BlockedControl[] }>(path.join(dir, 'interactions.json'));
    const cleanLabel = (row.label ?? '').replace(/\s*\b\d+\s*(s|m|h|d|w|mo|y)\s*ago\b/gi, '').replace(/\b(just now|yesterday)\b/gi, '').trim();
    const base = pascal(cleanLabel || row.title || row.pathname.split('/').filter(Boolean).slice(-2).join(' ') || 'Home');
    const n = (used.get(base) ?? 0) + 1;
    used.set(base, n);
    return {
      row, dir, route, dom, forms, interactions: inter?.interactions ?? [], blocked: inter?.blockedControls ?? [],
      screenName: `${base}${n > 1 ? n : ''}Screen`,
      screenType: classifyScreen(dom, forms, route?.links?.discovered ?? 0),
    };
  });
}

export function loadEndpoints(store: Store): EndpointRecord[] {
  return store.allEndpoints<EndpointRecord>();
}

export function exists(p: string): boolean { return fs.existsSync(p); }
