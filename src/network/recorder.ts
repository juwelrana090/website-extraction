import path from 'node:path';
import type { Page, Request, Response, WebSocket } from 'playwright';
import type { ResolvedConfig } from '../config';
import type { Redactor } from '../security/redact';
import type { Store } from '../storage/db';
import { isGraphqlMutation, isGraphqlQuery, isMutatingMethod } from '../security/safety';
import { EndpointRegistry, classify } from './endpoints';
import { getLogger } from '../utils/logger';
import type { AssetCollector } from '../assets/collector';

export interface RecorderContext { routeId: string | null; state: string | null; interactionPhase: boolean }

const ASSET_TYPES = new Set(['image', 'font', 'stylesheet', 'script', 'media']);

/**
 * Per-page network recorder. Collects sanitised request/response data, feeds the endpoint registry and the
 * asset collector, and blocks mutating requests while the extractor is clicking around (safety net).
 */
export class NetworkRecorder {
  ctx: RecorderContext = { routeId: null, state: null, interactionPhase: false };
  private starts = new WeakMap<Request, number>();
  private pending = new Set<Promise<void>>();
  readonly blocked: Array<{ method: string; url: string; routeId: string | null; state: string | null; reason: string }> = [];
  private stored = 0;

  constructor(
    private page: Page,
    private cfg: ResolvedConfig,
    private redactor: Redactor,
    private store: Store,
    private registry: EndpointRegistry,
    private assets: AssetCollector | null,
    private opts: { captureNetwork: boolean; blockMutations: boolean },
  ) {}

  async attach(): Promise<void> {
    const origins = new Set([new URL(this.cfg.baseUrl).origin, ...this.cfg.allowedOrigins.map((o) => new URL(o).origin)]);
    // Safety net: never let a mutating call out while we are only exploring UI states.
    await this.page.route('**/*', async (route) => {
      const req = route.request();
      const method = req.method();
      const body = req.postData();
      let reason: string | null = null;
      if (isGraphqlMutation(body)) reason = 'graphql-mutation';
      else if (this.opts.blockMutations && this.ctx.interactionPhase && isMutatingMethod(method) && origins.has(new URL(req.url()).origin)
        && !isGraphqlQuery(body) && !/(search|query|list|filter|grid|fetch|get|find|load|read|report)/i.test(new URL(req.url()).pathname)) {
        reason = 'mutating-request-during-interaction';
      }
      if (reason) {
        this.blocked.push({ method, url: this.redactor.redactUrl(req.url()), routeId: this.ctx.routeId, state: this.ctx.state, reason });
        this.persist(req, null, null, null, true, reason);
        await route.abort('blockedbyclient').catch(() => undefined);
        return;
      }
      await route.continue().catch(() => undefined);
    });
    this.page.on('request', (r) => this.starts.set(r, Date.now()));
    this.page.on('requestfinished', (r) => this.track(this.onFinished(r)));
    this.page.on('requestfailed', (r) => { if (!this.blocked.some((b) => b.url === this.redactor.redactUrl(r.url()))) this.track(this.onFailed(r)); });
    this.page.on('websocket', (ws) => this.onWebSocket(ws));
  }

  private track(p: Promise<void>): void {
    this.pending.add(p);
    p.catch((e) => getLogger().debug({ err: String(e) }, 'recorder task failed')).finally(() => this.pending.delete(p));
  }

  async drain(): Promise<void> {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }

  private ignored(url: string): boolean {
    try { const h = new URL(url).hostname; return this.cfg.network.ignoreHosts.some((x) => h === x || h.endsWith('.' + x)); } catch { return true; }
  }

  private async onFailed(req: Request): Promise<void> {
    if (!this.opts.captureNetwork || this.ignored(req.url())) return;
    this.persist(req, null, null, null, false, req.failure()?.errorText ?? 'failed');
  }

  private async onFinished(req: Request): Promise<void> {
    const url = req.url();
    if (this.ignored(url) || url.startsWith('data:') || url.startsWith('blob:')) return;
    const res = await req.response();
    if (!res) return;
    const type = req.resourceType();
    const ct = res.headers()['content-type'];
    const isAsset = ASSET_TYPES.has(type) || (type === 'other' && /\.(woff2?|ttf|otf|svg|ico|png|jpe?g|gif|webp)(\?|$)/i.test(url));
    if (isAsset) {
      if (this.assets && this.ctx.routeId) {
        const body = await res.body().catch(() => null);
        await this.assets.handle({ url, status: res.status(), contentType: ct, body, routeId: this.ctx.routeId, resourceType: type });
      }
      if (this.opts.captureNetwork) this.persist(req, res, null, null, false);
      return;
    }
    if (!this.opts.captureNetwork) return;
    let bodyText: string | null = null;
    const isTextual = /json|text|xml|javascript|x-www-form-urlencoded|graphql/i.test(ct ?? '');
    if (isTextual && this.cfg.network.maxBodyBytes > 0 && (type === 'xhr' || type === 'fetch' || type === 'document' || type === 'other')) {
      const buf = await res.body().catch(() => null);
      if (buf && buf.length <= this.cfg.network.maxBodyBytes * 5) bodyText = buf.toString('utf8');
    }
    this.persist(req, res, bodyText, ct ?? null, false);
  }

  private persist(req: Request, res: Response | null, resText: string | null, _ct: string | null, blocked: boolean, note?: string): void {
    if (!this.opts.captureNetwork && !blocked) return;
    if (this.stored >= this.cfg.network.maxStoredRequests) return;
    this.stored++;
    const url = req.url();
    const method = req.method();
    const type = req.resourceType();
    const rHeaders = res ? res.headers() : {};
    const resCt = rHeaders['content-type'];
    const reqHeadersRaw = req.headers();
    const reqCt = reqHeadersRaw['content-type'];
    const postData = req.postData();
    const max = this.cfg.network.maxBodyBytes;
    const reqBody = this.redactor.redactBody(reqCt, postData, max);
    const resBody = resText ? this.redactor.redactBody(resCt, resText, max) : null;
    const timing = this.starts.get(req);
    const duration = timing ? Date.now() - timing : null;
    let kind = 'rest';
    try { kind = classify(method, new URL(url), reqCt, resCt, rHeaders, reqBody).join(','); } catch { /* ignore */ }
    const ts = new Date().toISOString();
    this.store.addRequest({
      route_id: this.ctx.routeId, state: this.ctx.state, method, url: this.redactor.redactUrl(url), resource_type: type,
      status: res ? res.status() : null, content_type: resCt ?? null, duration_ms: duration, ts, kind: note && !res ? `${kind};${blocked ? 'blocked' : 'failed'}:${note}` : kind,
      req_headers: JSON.stringify(this.redactor.redactHeaders(reqHeadersRaw)),
      req_body: reqBody === null ? null : JSON.stringify(reqBody),
      res_headers: JSON.stringify(this.redactor.redactHeaders(rHeaders)),
      res_body: resBody === null ? null : JSON.stringify(resBody),
      blocked: blocked ? 1 : 0,
    });
    if (!blocked && (type === 'xhr' || type === 'fetch' || (type === 'document' && (resCt ?? '').includes('json')) || (type === 'other' && (resCt ?? '').includes('json')) || method !== 'GET')) {
      let gql: string | undefined;
      if (reqBody && typeof reqBody === 'object') {
        const b = reqBody as Record<string, unknown>;
        gql = typeof b.operationName === 'string' ? b.operationName : undefined;
      }
      this.registry.add({
        method, url: this.redactor.redactUrl(url), status: res ? res.status() : null, durationMs: duration, routeId: this.ctx.routeId, ts,
        reqContentType: reqCt, resContentType: resCt, resHeaders: rHeaders, reqBody, resBody, graphqlOp: gql,
      });
    }
  }

  private onWebSocket(ws: WebSocket): void {
    if (!this.opts.captureNetwork) return;
    const url = this.redactor.redactUrl(ws.url());
    const ts = new Date().toISOString();
    this.store.addRequest({
      route_id: this.ctx.routeId, state: this.ctx.state, method: 'GET', url, resource_type: 'websocket', status: 101, content_type: null,
      duration_ms: null, ts, kind: 'websocket', req_headers: null, req_body: null, res_headers: null, res_body: null, blocked: 0,
    });
    try {
      const u = new URL(url);
      this.registry.add({ method: 'WS', url: u.toString(), status: 101, durationMs: null, routeId: this.ctx.routeId, ts, resHeaders: {}, reqBody: null, resBody: null });
    } catch { /* ignore malformed */ }
  }
}

export function recorderOutputPath(exportDir: string, routeId: string): string {
  return path.join(exportDir, 'routes', routeId, 'api-requests.json');
}
