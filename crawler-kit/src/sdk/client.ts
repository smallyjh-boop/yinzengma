/**
 * 进程内 SDK：嵌入式用法（宿主后端直接调用，零网络开销）。
 * 与 REST 网关语义一致，可随时切换。
 */
import { createApp, type AppOptions, type AppComponents } from '../app.ts';
import type { JobEvent, JobSpec, RequestResult, RequestSpec } from '../core/types.ts';
import { siteKeyOf } from '../pipeline/url.ts';
import { ulid } from '../util/rand.ts';

export interface FetchOptions {
  url: string;
  siteKey?: string;
  tier?: RequestSpec['tier'];
  headers?: Record<string, string>;
  extract?: RequestSpec['extract'];
  capture?: RequestSpec['capture'];
  wait?: RequestSpec['wait'];
  method?: string;
  body?: string;
  tenant?: string;
}

export class Client {
  private app: AppComponents;
  private defaultTenant: string;

  private constructor(app: AppComponents, tenant: string) {
    this.app = app;
    this.defaultTenant = tenant;
  }

  static create(opts: AppOptions & { tenant?: string } = {}): Client {
    const app = createApp(opts);
    return new Client(app, opts.tenant ?? 'default');
  }

  get components(): AppComponents {
    return this.app;
  }

  /** 单个请求的便捷方法。 */
  async fetch(opts: FetchOptions): Promise<RequestResult> {
    const siteKey = opts.siteKey ?? siteKeyOf(opts.url);
    const site = this.app.policies.get(siteKey);
    const job: JobSpec = {
      jobId: ulid(),
      tenant: opts.tenant ?? this.defaultTenant,
      siteKey,
      requests: [
        {
          url: opts.url,
          method: opts.method,
          headers: opts.headers,
          body: opts.body,
          tier: opts.tier,
          extract: opts.extract,
          capture: opts.capture,
          wait: opts.wait,
        },
      ],
      policy: { maxAttempts: 3 },
    };
    const results = await this.app.executor.run(job, site);
    return results[0] ?? {
      seq: 0,
      url: opts.url,
      status: 0,
      verdict: 'error',
      data: {},
      identity: { slotId: '', proxyId: '', proxyHost: '', proxyTier: 'C', proxyCountry: '', fpId: '', ua: '', tz: '', lang: '' },
      cost: { proxyBytes: 0, captchaUsd: 0, ms: 0 },
      attempts: 0,
      engine: 'http',
      traceId: '',
      error: 'no result',
    };
  }

  /** 批量任务 + 事件流。 */
  async runJob(job: JobSpec, onEvent?: (ev: JobEvent) => void): Promise<RequestResult[]> {
    const siteKey = job.siteKey ?? siteKeyOf(job.requests[0]?.url ?? '');
    const site = this.app.policies.get(siteKey);
    return this.app.executor.run(job, site, onEvent);
  }

  stats(): Record<string, unknown> {
    return {
      slots: this.app.broker.stats(),
      proxies: this.app.pool.providerNames,
      policies: this.app.policies.size,
      metrics: this.app.metrics.requestsTotal.snapshot(),
      isolationIssues: this.app.broker.assertIsolation(),
    };
  }

  async close(): Promise<void> {
    await this.app.sink.close?.();
    for (const e of this.app.router.list()) await e.close?.();
  }
}

/** 结果质检：把"抓到了但不对"这种情况显式化。 */
export function inspectResult(r: RequestResult): { ok: boolean; problems: string[] } {
  const problems: string[] = [];
  if (r.verdict !== 'ok') problems.push('verdict=' + r.verdict);
  if (r.status !== 200) problems.push('status=' + r.status);
  if (Object.keys(r.data).length === 0) problems.push('empty data');
  for (const [k, v] of Object.entries(r.data)) {
    if (v === undefined || v === null || v === '') problems.push('field empty: ' + k);
  }
  return { ok: problems.length === 0, problems };
}
