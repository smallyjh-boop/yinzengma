/**
 * HTTP 网关：REST + SSE + Prometheus /metrics + OpenAPI。
 * 零依赖（node:http），可单机跑也可作为 sidecar。
 */
import * as http from 'node:http';
import type { JobSpec } from '../core/types.ts';
import type { JobExecutor } from '../scheduler/executor.ts';
import type { PolicyStore } from '../config/policy.ts';
import type { SessionBroker } from '../identity/broker.ts';
import type { Metrics } from '../obs/metrics.ts';
import type { Logger } from '../obs/logger.ts';
import type { EventBus } from '../pipeline/sink.ts';
import type { ProxyPool } from '../proxy/provider.ts';
import { verifyHmac, checkBearer, canAccessTenant, tokenBookFromEnv, type TokenBook } from './auth.ts';
import { ulid } from '../util/rand.ts';
import { siteKeyOf } from '../pipeline/url.ts';
import { HealthReport } from './health.ts';
import { CONSOLE_HTML } from './ui.ts';

export interface GatewayOptions {
  host: string;
  port: number;
  token: string;
  /**
   * token → 租户 映射簿。不传则按单 token 模式（只认 opts.token，不做租户隔离）。
   * 多租户请用 `tokenBookFromEnv(token, process.env.CK_TOKENS)` 构造。
   */
  tokenBook?: TokenBook;
  hmacSecret: string;
  maxJobRequests: number;
  executor: JobExecutor;
  policies: PolicyStore;
  broker: SessionBroker;
  pool: ProxyPool;
  metrics: Metrics;
  bus: EventBus;
  log: Logger;
  health?: HealthReport;
  enableHmac?: boolean;
  /**
   * 是否允许用 ?token=<apiToken> 认证 SSE。
   * 默认关闭：query 会进访问日志与浏览器历史，等于把长期密钥写在 URL 里。
   * 默认走短期一次性 ticket（POST /v1/sse-ticket 领取），见 ticketTtlMs。
   */
  allowTokenInQuery?: boolean;
  /** SSE ticket 有效期（毫秒），默认 60s，且用一次即失效 */
  ticketTtlMs?: number;
}

export interface GatewayHandle {
  server: http.Server;
  url: string;
  close(): Promise<void>;
}

interface SseClient {
  id: string;
  jobId: string;
  res: http.ServerResponse;
}

export async function startGateway(opts: GatewayOptions): Promise<GatewayHandle> {
  const jobs = new Map<string, unknown>();
  // 单 token 模式：book 只认 opts.token，multiTenant=false，不做归属校验（向后兼容）
  const book: TokenBook = opts.tokenBook ?? tokenBookFromEnv(opts.token);
  const events: Array<{ jobId: string; payload: unknown }> = [];
  const sse: SseClient[] = [];
  // SSE ticket：短期、一次性、可绑定 jobId —— 避免把长期 API token 塞进 URL
  const tickets = new Map<string, { jobId?: string; tenant?: string; exp: number }>();
  const ticketTtlMs = opts.ticketTtlMs ?? 60_000;

  function issueTicket(jobId?: string, tenant?: string): { ticket: string; expiresIn: number } {
    const now = Date.now();
    for (const [k, v] of tickets) if (v.exp <= now) tickets.delete(k);
    const ticket = ulid();
    tickets.set(ticket, { jobId, tenant, exp: now + ticketTtlMs });
    return { ticket, expiresIn: Math.floor(ticketTtlMs / 1000) };
  }

  function consumeTicket(ticket: string, jobId: string): { ok: boolean; reason?: string; tenant?: string } {
    const rec = tickets.get(ticket);
    if (!rec) return { ok: false, reason: 'invalid or already used ticket' };
    if (rec.exp <= Date.now()) {
      tickets.delete(ticket);
      return { ok: false, reason: 'ticket expired' };
    }
    if (rec.jobId !== undefined && rec.jobId !== jobId) {
      return { ok: false, reason: 'ticket issued for another job' };
    }
    // 租户随 ticket 传递：订阅事件流时用来校验任务归属
    const tenant = rec.tenant;
    tickets.delete(ticket); // 一次性
    return { ok: true, tenant };
  }

  const busUnsub = opts.bus.on('job.event', (ev: any) => {
    events.push({ jobId: ev.jobId, payload: ev });
    if (events.length > 5000) events.shift();
    for (const c of sse.filter((x) => x.jobId === ev.jobId)) {
      c.res.write('data: ' + JSON.stringify(ev) + '\n\n');
      if (ev.status === 'done' || ev.status === 'blocked' || ev.status === 'failed') {
        c.res.end();
      }
    }
  });

  const server = http.createServer(async (req, res) => {
    const started = Date.now();
    const url = new URL(req.url ?? '/', 'http://' + (req.headers.host ?? 'localhost'));
    const path = url.pathname;

    const send = (status: number, body: unknown, extra: Record<string, string> = {}) => {
      const payload = typeof body === 'string' ? body : JSON.stringify(body);
      res.writeHead(status, {
        'content-type': typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(payload),
        ...extra,
      });
      res.end(payload);
      opts.log.info('http', { method: req.method, path, status, durMs: Date.now() - started });
    };

    try {
      // 健康检查（免鉴权）
      if (path === '/health' || path === '/healthz') {
        const report = opts.health ? await opts.health.collect() : { ok: true };
        return send(200, report);
      }
      if (path === '/metrics') {
        res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' });
        return res.end(opts.metrics.render());
      }
      if (path === '/openapi.json') {
        return send(200, openApiSpec());
      }
      if (path === '/' || path === '/index.html' || path === '/ui') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
        return res.end(CONSOLE_HTML);
      }

      // ── 鉴权 ──
      // 常规路径：Authorization: Bearer <apiToken>
      // SSE 路径额外接受短期 ticket：浏览器 EventSource 无法自定义请求头，
      //   而把长期 token 塞进 URL 会落进访问日志和浏览器历史，所以用一次性 ticket 代替。
      const isSse = /^\/v1\/jobs\/[^/]+\/events$/.test(path);
      const authHeader = req.headers['authorization'];
      let authorized = false;
      let authReason = 'missing authorization header';
      // 调用方租户：多租户模式下用于任务归属校验
      let callerTenant: string | undefined;

      if (authHeader) {
        const auth = checkBearer(authHeader, book);
        authorized = auth.ok;
        callerTenant = auth.tenant;
        authReason = auth.reason ?? 'unauthorized';
      } else if (isSse) {
        const sseJobId = path.split('/')[3];
        const ticket = url.searchParams.get('ticket');
        const queryToken = url.searchParams.get('token');
        if (ticket) {
          const t = consumeTicket(ticket, sseJobId);
          authorized = t.ok;
          // ticket 里带着签发时的租户，订阅时沿用
          callerTenant = t.tenant;
          authReason = t.reason ?? 'unauthorized';
        } else if (queryToken) {
          if (!opts.allowTokenInQuery) {
            authReason = 'query token disabled; POST /v1/sse-ticket to get a short-lived ticket, or send Authorization header';
          } else {
            opts.log.warn('sse authenticated via query token (allowTokenInQuery)', { jobId: sseJobId });
            const auth = checkBearer('Bearer ' + queryToken, book);
            authorized = auth.ok;
            callerTenant = auth.tenant;
            authReason = 'invalid token';
          }
        }
      }

      if (!authorized) return send(401, { error: 'unauthorized', detail: authReason });

      const hmac = opts.enableHmac ? verifyHmac(req.headers, opts.hmacSecret) : { ok: true };
      if (!hmac.ok) return send(401, { error: 'bad_signature', detail: hmac.reason });

      const body = await readJson(req);

      // 领取 SSE 短期票据（需要正常鉴权）
      if (path === '/v1/sse-ticket' && req.method === 'POST') {
        const b = (body ?? {}) as { jobId?: string };
        return send(200, issueTicket(b.jobId, callerTenant));
      }

      if (path === '/v1/sites' && req.method === 'GET') {
        return send(200, { sites: opts.policies.all() });
      }

      if (path.startsWith('/v1/sites/') && req.method === 'GET') {
        const site = decodeURIComponent(path.slice('/v1/sites/'.length));
        return send(200, opts.policies.get(site));
      }

      if (path === '/v1/identities' && req.method === 'GET') {
        const ns = url.searchParams.get('namespace') ?? undefined;
        const site = url.searchParams.get('site') ?? undefined;
        return send(200, { slots: opts.broker.list({ namespace: ns, siteKey: site }), stats: opts.broker.stats() });
      }

      if (path === '/v1/proxies' && req.method === 'GET') {
        return send(200, { health: await opts.pool.health(), total: opts.pool.totalSize(), providers: opts.pool.providerNames });
      }

      if (path === '/v1/jobs' && req.method === 'POST') {
        const spec = body as JobSpec;
        if (!spec || !Array.isArray(spec.requests)) return send(400, { error: 'invalid_job', detail: 'requests[] required' });
        if (spec.requests.length > opts.maxJobRequests) {
          return send(413, { error: 'too_many_requests', detail: 'max ' + opts.maxJobRequests });
        }
        // 租户以 token 为准，绝不采信客户端自称的 tenant：
        // 否则 A 只要在 body 里写 tenant=B 就能把任务塞到 B 名下。
        const jobTenant = book.multiTenant ? callerTenant! : spec.tenant;
        const jobId = spec.jobId ?? ulid();
        const siteKey = spec.siteKey ?? siteKeyOf(spec.requests[0]?.url ?? '');
        const site = opts.policies.get(siteKey);
        jobs.set(jobId, { spec: { ...spec, tenant: jobTenant }, status: 'running', siteKey, tenant: jobTenant });

        // 异步执行 + 事件推送
        opts.executor
          .run({ ...spec, jobId, tenant: jobTenant }, site, (ev) => {
            const cur: any = jobs.get(jobId) ?? { spec, siteKey };
            jobs.set(jobId, { ...cur, status: 'running', lastEventAt: Date.now() });
            opts.bus.emit('job.event', ev);
          })
          .then((results) => {
            jobs.set(jobId, {
              spec,
              status: results.some((r) => r.verdict !== 'ok') ? 'done' : 'done',
              siteKey,
              // tenant 必须一路带着：完成时重建对象最容易把它丢掉，
              // 丢了就会导致任务归属校验失败（本人查自己的任务也 404）
              tenant: jobTenant,
              count: results.length,
              finishedAt: Date.now(),
              results: results.map((r) => ({
                seq: r.seq,
                url: r.url,
                status: r.status,
                verdict: r.verdict,
                data: r.data,
                identity: r.identity,
                cost: r.cost,
                attempts: r.attempts,
                engine: r.engine,
                traceId: r.traceId,
                error: r.error,
              })),
            });
          })
          .catch((e) => {
            jobs.set(jobId, { spec, status: 'failed', siteKey, tenant: jobTenant, error: (e as Error).message });
            opts.bus.emit('job.event', { jobId, tenant: spec.tenant, status: 'failed', error: (e as Error).message, ts: Date.now(), traceId: '' });
          });

        return send(202, { job_id: jobId, accepted: true, events: '/v1/jobs/' + jobId + '/events' });
      }

      if (path.match(/^\/v1\/jobs\/[^/]+$/) && req.method === 'GET') {
        const id = path.split('/')[3];
        const job: any = jobs.get(id);
        // 归属不符一律 404（不是 403）：403 会泄露"该任务存在但不属于你"
        if (!job || !canAccessTenant(callerTenant, job.tenant, book.multiTenant)) {
          return send(404, { error: 'job_not_found' });
        }
        return send(200, job);
      }

      if (path.match(/^\/v1\/jobs\/[^/]+\/events$/) && req.method === 'GET') {
        const id = path.split('/')[3];
        // 不存在的任务必须先 404：否则会回 200 + 永不关闭的事件流，
        // 客户端以为订阅成功，实际永远等不到数据（踩过，会让调用方线程永久挂起）
        const job0: any = jobs.get(id);
        if (!job0 || !canAccessTenant(callerTenant, job0.tenant, book.multiTenant)) {
          return send(404, { error: 'job_not_found', jobId: id });
        }

        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        });
        const client: SseClient = { id: ulid(), jobId: id, res };
        sse.push(client);
        const past = events.filter((x) => x.jobId === id);
        for (const e of past) res.write('data: ' + JSON.stringify(e.payload) + '\n\n');
        const job: any = jobs.get(id);
        const finished = job && (job.status === 'done' || job.status === 'failed' || job.status === 'cancelled');

        // SSE 绕过 send()，不记日志的话"客户端收不到事件"这类问题会缺证据。
        // 连接时记一条（带补发条数与是否已结束），断开时记一条（带存活时长）。
        const sseStarted = Date.now();
        opts.log.info('sse open', {
          method: req.method,
          path,
          jobId: id,
          replayed: past.length,
          jobFinished: Boolean(finished),
        });

        // 心跳：注释帧（以 ':' 开头）不会被 EventSource 当事件派发，只用来保活。
        // 长任务在 Nginx/ELB 后面常因空闲 60s 被掐断，客户端会以为任务丢了。
        // 间隔可用 CK_SSE_HEARTBEAT_MS 调，0 表示关闭。
        const hbMs = Number(process.env.CK_SSE_HEARTBEAT_MS ?? 15_000);
        let heartbeat: ReturnType<typeof setInterval> | undefined;
        const stopHeartbeat = () => {
          if (heartbeat) {
            clearInterval(heartbeat);
            heartbeat = undefined;
          }
        };
        if (hbMs > 0) {
          heartbeat = setInterval(() => {
            try {
              res.write(': hb ' + Date.now() + '\n\n');
            } catch {
              stopHeartbeat();
            }
          }, hbMs);
          // 别让心跳定时器拖住进程退出
          if (typeof heartbeat.unref === 'function') heartbeat.unref();
        }

        if (finished) {
          // 任务已结束：补一个终止事件后立即关闭，避免客户端永久挂起
          stopHeartbeat();
          res.write('data: ' + JSON.stringify({ jobId: id, status: job.status, ts: Date.now(), traceId: '' }) + '\n\n');
          res.end();
          const idx = sse.findIndex((c) => c.id === client.id);
          if (idx >= 0) sse.splice(idx, 1);
          opts.log.info('sse close', { path, jobId: id, status: job.status, durMs: Date.now() - sseStarted });
          return;
        }
        req.on('close', () => {
          stopHeartbeat();
          const idx = sse.findIndex((c) => c.id === client.id);
          if (idx >= 0) sse.splice(idx, 1);
          opts.log.info('sse close', { path, jobId: id, durMs: Date.now() - sseStarted });
        });
        return;
      }

      if (path.match(/^\/v1\/jobs\/[^/]+\/cancel$/) && req.method === 'POST') {
        const id = path.split('/')[3];
        const job = jobs.get(id) as any;
        // 越权取消会打断别人的任务，必须挡；404 而非 403，避免泄露存在性
        if (!job || !canAccessTenant(callerTenant, job.tenant, book.multiTenant)) {
          return send(404, { error: 'job_not_found' });
        }
        job.status = 'cancelled';
        return send(200, { job_id: id, cancelled: true });
      }

      if (path === '/v1/identities:rotate' && req.method === 'POST') {
        const b = body as { slotId: string; siteKey: string };
        const site = opts.policies.get(b.siteKey);
        const next = await opts.broker.rotate(b.slotId, site);
        return send(200, { rotated: true, slot: next });
      }

      send(404, { error: 'not_found', path });
    } catch (e) {
      opts.log.error('gateway error', { path, error: (e as Error).message });
      send(500, { error: 'internal_error', detail: (e as Error).message });
    }
  });

  await new Promise<void>((resolve) => server.listen(opts.port, opts.host, resolve));
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : opts.port;
  const urlStr = 'http://' + opts.host + ':' + actualPort;
  opts.log.info('gateway listening', { url: urlStr });

  return {
    server,
    url: urlStr,
    async close() {
      busUnsub();
      for (const c of sse) c.res.end();
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    },
  };
}

function readJson(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > 32 * 1024 * 1024) {
        reject(new Error('payload too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        reject(new Error('invalid json: ' + (e as Error).message));
      }
    });
    req.on('error', reject);
  });
}

function openApiSpec(): unknown {
  return {
    openapi: '3.0.3',
    info: {
      title: 'CrawlerKit API',
      version: '1.0.0',
      description: '防封采集中间件。除下列路径外，GET / 返回浏览器控制台。鉴权统一用 Authorization: Bearer <token>；唯一例外是 SSE 事件流，浏览器 EventSource 无法自定义请求头，因此允许 ?token=<token> 传参。',
    },
    paths: {
      '/health': { get: { summary: 'health check', security: [] } },
      '/metrics': { get: { summary: 'prometheus metrics', security: [] } },
      '/v1/jobs': {
        post: {
          summary: 'submit job',
          requestBody: {
            content: { 'application/json': { schema: { type: 'object', required: ['tenant', 'requests'], properties: {
              tenant: { type: 'string' },
              siteKey: { type: 'string' },
              requests: { type: 'array', items: { type: 'object', properties: {
                seq: { type: 'integer' },
                url: { type: 'string' },
                extract: { type: 'array' },
                idempotencyKey: { type: 'string' },
              } } },
              policy: { type: 'object', properties: { maxAttempts: { type: 'integer' } } },
            } } } },
          },
          responses: { '202': { description: 'accepted, poll /v1/jobs/{id} or subscribe /v1/jobs/{id}/events' } },
        },
      },
      '/v1/jobs/{id}': { get: { summary: 'job status + final results' } },
      '/v1/jobs/{id}/events': { get: { summary: 'SSE event stream (auth: Bearer header or ?ticket= from POST /v1/sse-ticket)', 'x-sse': true } },
      '/v1/sse-ticket': {
        post: {
          summary: 'issue short-lived single-use SSE ticket',
          requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { jobId: { type: 'string' } } } } } },
          responses: { '200': { description: '{ ticket, expiresIn } — 用一次即失效，60s 过期' } },
        },
      },
      '/v1/jobs/{id}/cancel': { post: { summary: 'cancel job' } },
      '/v1/sites': { get: { summary: 'list site policies' } },
      '/v1/sites/{site}': { get: { summary: 'get site policy' } },
      '/v1/identities': { get: { summary: 'list identity slots' } },
      '/v1/identities:rotate': { post: { summary: 'rotate identity slot' } },
      '/v1/proxies': { get: { summary: 'proxy pool health' } },
    },
  };
}
