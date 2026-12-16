/**
 * JobExecutor：一次抓取的完整闭环（这是"防封"真正发生的地方）。
 * 阶梯：同 slot 退避 → 换 slot → 升引擎 → 挑战求解 → 换 tier → 失败上报
 */
import type { JobEvent, JobSpec, RequestResult, RequestSpec, Verdict } from '../core/types.ts';
import type { SitePolicy } from '../config/policy.ts';
import type { SessionBroker } from '../identity/broker.ts';
import type { Gate } from '../proxy/gate.ts';
import type { ProxyPool } from '../proxy/provider.ts';
import type { IdentitySlot } from '../core/identity.ts';
import type { EngineRouter } from '../router/engine-select.ts';
import { routeEngine } from '../router/engine-select.ts';
import type { Sink, EventBus, RawStore } from '../pipeline/sink.ts';
import type { Metrics } from '../obs/metrics.ts';
import type { Logger } from '../obs/logger.ts';
import type { Tracer } from '../obs/trace.ts';
import type { UrlDeduper, IdempotencyStore } from '../pipeline/dedup.ts';
import { runExtractors } from '../pipeline/extract.ts';
import { validateRecord } from '../pipeline/validate.ts';
import { normalizeUrl } from '../pipeline/url.ts';
import { HumanVerify } from '../challenge/solvers/human-verify.ts';
import { BudgetGuard } from '../challenge/solver.ts';
import { buildSubmitRequest, caseVariants, hasCaseVariants } from '../challenge/kit/submit.ts';
import { detectVerdict } from '../challenge/detect.ts';
import { sleep } from '../util/async.ts';
import { ulid } from '../util/rand.ts';

export interface ExecutorDeps {
  broker: SessionBroker;
  gate: Gate;
  pool: ProxyPool;
  router: EngineRouter;
  sink: Sink;
  bus: EventBus;
  metrics: Metrics;
  log: Logger;
  tracer: Tracer;
  raw?: RawStore;
  humanVerify?: HumanVerify;
  dedup?: UrlDeduper;
  idempotency?: IdempotencyStore;
  workerId: string;
  maxAttempts?: number;
  solverBudgetUsdPerDay?: number;
  /** 每个 job 生成专属 Sink（用于带 jobId/tenant/siteKey 的落盘）。 */
  jobSinkFactory?: (ctx: { jobId: string; tenant: string; siteKey: string }) => Sink;
  /** 验证码素材取图器（走当前身份槽）；通常由 app.ts 用 HttpEngine.fetchBinary 提供 */
  assetFetcher?: (slot: IdentitySlot, url: string, referer: string) => Promise<string | undefined>;
  /**
   * 元素截图器（canvas 绘制型验证码）；通常由 app.ts 接到 cdp-bridge 的 /ck/capture。
   * 传选择器、返回 PNG base64。
   */
  elementCapture?: (selector: string) => Promise<string | undefined>;
}

export interface ExecutorOptions {
  /** 允许的最长单请求耗时 */
  timeoutMs?: number;
  /** 每请求之间的人类化最小间隔 */
  minDelayMs?: number;
  /** 是否在挑战页自动尝试求解 */
  autoSolve?: boolean;
}

export class JobExecutor {
  private deps: ExecutorDeps;
  private opts: ExecutorOptions;
  private solvedThisJob = 0;
  private spentThisJob = 0;
  /** 每站每日 + 每 job 的求解预算护栏（防止验证码无限烧钱） */
  private budget = new BudgetGuard();
  /** 最近一次成功求解产出的回放动作（浏览器引擎/上层可读走） */
  lastAction?: import('../challenge/solvers/human-verify.ts').SolveAction;
  private runningJobs = 0;

  constructor(deps: ExecutorDeps, opts: ExecutorOptions = {}) {
    this.deps = deps;
    this.opts = opts;
  }

  get active(): number {
    return this.runningJobs;
  }

  /** 执行一个 Job，逐条请求发事件；结束后返回全部结果。 */
  async run(job: JobSpec, site: SitePolicy, onEvent?: (ev: JobEvent) => void): Promise<RequestResult[]> {
    this.runningJobs++;
    const jobId = job.jobId ?? ulid();
    const results: RequestResult[] = [];
    const maxAttempts = job.policy?.maxAttempts ?? this.deps.maxAttempts ?? 3;
    // 本次 job 专属 Sink（带 jobId/tenant/siteKey，用于 SQLite/ClickHouse 落盘）
    const jobSink: Sink = this.deps.jobSinkFactory
      ? this.deps.jobSinkFactory({ jobId, tenant: job.tenant, siteKey: site.siteKey })
      : this.deps.sink;
    const traceRoot = this.deps.tracer.start('job', undefined, undefined, { jobId, tenant: job.tenant, site: site.siteKey });

    try {
      for (let i = 0; i < job.requests.length; i++) {
        const spec = job.requests[i];
        if (spec.idempotencyKey && this.deps.idempotency && !this.deps.idempotency.claim(job.tenant + ':' + spec.idempotencyKey)) {
          this.emit(jobId, job.tenant, spec, 'done', onEvent, undefined, { skipped: true, reason: 'duplicate idempotency_key' });
          continue;
        }
        const result = await this.executeOne(jobId, job.tenant, spec, site, maxAttempts, traceRoot.spanId, jobSink);
        results.push(result);
        onEvent?.({
          jobId,
          tenant: job.tenant,
          seq: spec.seq ?? i,
          status: result.verdict === 'ok' ? 'done' : result.verdict === 'blocked' ? 'blocked' : 'failed',
          http: result.status,
          verdict: result.verdict,
          identity: result.identity,
          data: result.data,
          cost: result.cost,
          traceId: result.traceId,
          ts: Date.now(),
          error: result.error,
        });
      }
      this.deps.bus.emit('job.done', { jobId, tenant: job.tenant, count: results.length });
    } finally {
      this.runningJobs--;
      this.deps.tracer.end(traceRoot, { requests: results.length });
    }
    return results;
  }

  private async executeOne(
    jobId: string,
    tenant: string,
    spec: RequestSpec,
    site: SitePolicy,
    maxAttempts: number,
    parentSpanId: string,
    jobSink: Sink,
  ): Promise<RequestResult> {
    const start = Date.now();
    const traceId = ulid();
    let attempt = 0;
    // 初值必须是 error：一次都没拿到响应就终止时，报 ok 等于把失败说成成功
    let lastVerdict: Verdict = 'error';
    let lastStatus = 0;
    let lastError: string | undefined;
    let slotId = '';
    // 文字码解出后要用「带答案的请求」重放，这里保存当前实际请求
    let activeSpec: RequestSpec = spec;
    // 单请求最多尝试求解 N 次，防止"解了又挑战"的死循环
    const maxSolveAttempts = 2;
    let solveAttempts = 0;
    // 文字码大小写变体重试：本地 OCR 只出小写，站点区分大小写时会一直失败。
    // 这是"答案已经知道、只是写法不对"，成本远低于重新求解，所以单独计数、不吃 attempt 配额。
    let answerText: string | undefined;
    let answerCaseInsensitive = false;
    let caseRetries = 0;
    const MAX_CASE_RETRIES = 2;

    while (attempt < maxAttempts) {
      const decision = routeEngine({ site, attempt, lastVerdict, hasSolver: Boolean(this.deps.humanVerify?.enabled) });
      // 频率闸门（比换 IP 更有效的防封手段）
      let slot;
      try {
        slot = await this.deps.broker.acquire(site, {
          namespace: tenant,
          siteKey: site.siteKey,
          workerId: this.deps.workerId,
          forceNew: attempt > 0 && lastVerdict === 'blocked',
        });
      } catch (e) {
        // 代理池耗尽 / tier 不足：这是"配额问题"不是"站点封禁"，直接终止本次请求
        lastError = 'identity allocation failed: ' + (e as Error).message;
        break;
      }
      slotId = slot.id;
      const proxyHost = slot.proxy.host;

      try {
        await this.deps.gate.waitFor(proxyHost, site.siteKey, tenant, {
          perIpRpm: site.rate.perIpRpm,
          siteRpm: site.rate.siteRpm,
          tenantRpm: 1200,
        });
      } catch (e) {
        lastError = (e as Error).message;
        // 闸门拒绝/超时：这是"我们主动限速"，不是站点封禁，必须单独计数，
        // 否则会被误读成被封率上升
        this.deps.metrics.gateRejected.inc({ site: site.siteKey, reason: /timeout/i.test(lastError) ? 'timeout' : 'rejected' });
        this.deps.gate.done(proxyHost, site.siteKey);
        attempt++;
        continue;
      }

      const span = this.deps.tracer.start('request', traceId, parentSpanId, {
        url: spec.url,
        engine: decision.tier,
        attempt,
        slot: slot.id,
        proxy: proxyHost,
      });

      try {
        const engine = this.deps.router.resolve(decision);
        this.deps.metrics.proxyLeases.inc({ provider: slot.proxy.provider });
        const outcome = await engine.fetch(activeSpec, slot, { timeoutMs: this.opts.timeoutMs });

        this.deps.gate.done(proxyHost, site.siteKey);
        this.deps.broker.report(slot.id, { verdict: outcome.verdict, latencyMs: outcome.response.latencyMs });
        this.deps.metrics.requestsTotal.inc({ site: site.siteKey, engine: engine.name, verdict: outcome.verdict });
        this.deps.metrics.latency.observe(outcome.response.latencyMs);

        lastVerdict = outcome.verdict;
        lastStatus = outcome.response.status;

        if (outcome.verdict === 'ok') {
          const data = this.extract(spec, outcome.response, site);
          const validation = validateRecord(data, spec.validate ?? []);
          if (!validation.ok && validation.issues.some((x) => x.onFail === 'retry')) {
            lastError = 'validation: ' + validation.issues.map((i) => i.message).join('; ');
            attempt++;
            this.deps.tracer.end(span, { result: 'validate_fail' });
            continue;
          }

          this.deps.raw?.put({
            url: spec.url,
            siteKey: site.siteKey,
            status: outcome.response.status,
            headers: outcome.response.headers,
            body: outcome.response.body,
            slotId: slot.id,
            fpId: slot.fingerprint.fpId,
          });

          const result: RequestResult = {
            seq: spec.seq ?? 0,
            url: spec.url,
            status: outcome.response.status,
            verdict: 'ok',
            data,
            raw: spec.capture?.html ? { html: outcome.response.body } : undefined,
            identity: {
              slotId: slot.id,
              proxyId: slot.proxy.id,
              proxyHost: slot.proxy.host,
              proxyTier: slot.proxy.tier,
              proxyCountry: slot.proxy.country,
              fpId: slot.fingerprint.fpId,
              ua: slot.fingerprint.ua,
              tz: slot.geo.tz,
              lang: slot.geo.lang,
            },
            cost: {
              proxyBytes: outcome.response.bytes,
              captchaUsd: this.spentThisJob,
              ms: Date.now() - start,
            },
            attempts: attempt + 1,
            engine: decision.tier,
            traceId,
          };
          await jobSink.write(result);
          this.deps.tracer.end(span, { result: 'ok' });
          return result;
        }

        // 被封 / 挑战：走阶梯
        // 注意：求解成功 ≠ 请求成功。这里只把槽标记为"挑战已过"，
        // 结果判定仍以本次请求的 verdict 为准，否则会误报为 ok/error。
        if (outcome.verdict === 'challenge' || outcome.verdict === 'captcha') {
          // ① 答案已知、只是大小写写法不对 → 直接换变体重放，不重新求解
          if (answerText && answerCaseInsensitive && caseRetries < MAX_CASE_RETRIES && hasCaseVariants(answerText)) {
            const variants = caseVariants(answerText);
            const next = variants[1 + caseRetries]; // variants[0] 是原文，首次已用过
            if (next) {
              const submit = buildSubmitRequest(outcome.response.body, outcome.response.url, { text: next });
              if (submit) {
                caseRetries++;
            this.deps.metrics.captchaCaseRetries.inc({ site: site.siteKey, kind });
                this.deps.log.info('captcha resubmit with case variant', {
                  site: site.siteKey,
                  variant: next,
                  retry: caseRetries,
                });
                activeSpec = {
                  ...spec,
                  url: submit.url,
                  method: submit.method,
                  headers: { ...(spec.headers ?? {}), ...submit.headers },
                  body: submit.body,
                };
                this.deps.tracer.end(span, { result: 'case_variant_retry' });
                await sleep(150 + Math.random() * 250);
                continue; // 不吃 attempt 配额
              }
            }
          }

          if (solveAttempts < maxSolveAttempts) {
            solveAttempts++;
            const solved = await this.trySolve(jobId, site, outcome.response, slot);
            if (solved.ok) {
              this.deps.broker.report(slot.id, { verdict: 'ok', solvedChallenge: true });
              this.deps.tracer.end(span, { result: 'challenge_solved_retry' });
              // 记下答案，供后续大小写变体重试
              if (solved.text) {
                answerText = solved.text;
                answerCaseInsensitive = solved.caseInsensitive === true;
              }
              // 文字码解出来后要带着答案重放表单；浏览器题则靠 plan 回放，不换请求
              if (solved.submit) {
                activeSpec = {
                  ...spec,
                  url: solved.submit.url,
                  method: solved.submit.method,
                  headers: { ...(spec.headers ?? {}), ...solved.submit.headers },
                  body: solved.submit.body,
                };
                this.deps.log.info('captcha resubmit', {
                  site: site.siteKey,
                  url: solved.submit.url,
                  method: solved.submit.method,
                  field: solved.submit.form.captchaField,
                });
              }
              attempt++;
              await sleep(200 + Math.random() * 400);
              continue;
            }
            lastError = 'captcha unsolved: ' + (solved.detail ?? 'unknown');
          }
        }

        if (outcome.verdict === 'rate_limited') {
          await sleep(1000 * Math.min(2 ** attempt, 8));
          this.deps.metrics.banTotal.inc({ site: site.siteKey, kind: 'rate_limited' });
        } else if (outcome.verdict === 'blocked' || outcome.verdict === 'challenge') {
          this.deps.metrics.banTotal.inc({ site: site.siteKey, kind: outcome.verdict });
        }

        // 站内轮换：错误达阈值直接换身份
        if (slot.errorCount >= site.rotation.onError) {
          await this.deps.broker.rotate(slot.id, site, this.deps.workerId);
        }

        lastError = outcome.reason;
        this.deps.tracer.end(span, { result: outcome.verdict });
        attempt++;
        await sleep(150 + Math.random() * 350);
      } catch (e) {
        this.deps.gate.done(proxyHost, site.siteKey);
        lastError = (e as Error).message;
        this.deps.metrics.requestsTotal.inc({ site: site.siteKey, engine: decision.tier, verdict: 'error' });
        this.deps.tracer.end(span, { result: 'error', error: lastError });
        attempt++;
      }
    }

    const failed: RequestResult = {
      seq: spec.seq ?? 0,
      url: spec.url,
      // 保留最后一次真实响应的状态码（403/503 与被封原因强相关）；一次都没拿到响应才是 0
      status: lastStatus,
      verdict: lastVerdict,
      data: {},
      identity: {
        slotId,
        proxyId: '',
        proxyHost: '',
        proxyTier: 'C',
        proxyCountry: '',
        fpId: '',
        ua: '',
        tz: '',
        lang: '',
      },
      cost: { proxyBytes: 0, captchaUsd: this.spentThisJob, ms: Date.now() - start },
      attempts: attempt,
      engine: site.enginePreference[0] ?? 'http',
      traceId,
      error: lastError,
    };
    await jobSink.write(failed);
    return failed;
  }

  private extract(spec: RequestSpec, response: { body: string; url: string; xhr: unknown[] }, site: SitePolicy): Record<string, unknown> {
    const rules = spec.extract ?? (site.extractors ?? []).map((e) => ({
      name: e.name,
      kind: { type: e.type as 'css', expr: e.expr },
      transform: e.transform,
    }));
    if (rules.length === 0) return {};
    const data = runExtractors(rules as any, {
      html: response.body,
      url: response.url,
      xhr: response.xhr as any,
    });
    for (const r of rules as any[]) {
      this.deps.metrics.extractHitRate.set(data[r.name] !== undefined ? 1 : 0, { site: site.siteKey, field: r.name });
    }
    return data;
  }

  private async trySolve(
    jobId: string,
    site: SitePolicy,
    response: { body: string; url: string },
    slot: { fingerprint: { ua: string } },
  ): Promise<{
    ok: boolean;
    costUsd: number;
    detail?: string;
    submit?: ReturnType<typeof buildSubmitRequest>;
    /** 文字码答案（供大小写变体重试） */
    text?: string;
    /** 该答案是大小写不敏感模型给出的（只出小写） */
    caseInsensitive?: boolean;
  }> {
    if (!this.opts.autoSolve || !this.deps.humanVerify?.enabled) return { ok: false, costUsd: 0, detail: 'solver disabled' };

    // 预算护栏：站点每日上限（策略配置）→ 兜底用全局配置 → 单 job 上限
    const siteBudget = site.captcha.budgetUsdPerDay > 0
      ? site.captcha.budgetUsdPerDay
      : (this.deps.solverBudgetUsdPerDay ?? 0);
    const jobMaxSolves = 3;
    // 单次求解成本：纯算法题型为 0（slide/rotate/click 走本地算法，不烧钱），
    // AI 题型按配置的 costPerSolve 预扣，超预算直接拒绝求解
    const kind0 = site.captcha.kind;
    const algorithmic = kind0 === 'slide_gap' || kind0 === 'rotate' || kind0 === 'click_text' || kind0 === 'icon_select';
    const unitCost = algorithmic ? 0 : this.deps.humanVerify.unitCost;
    const budgetCheck = this.budget.canSpend(site.siteKey, jobId, unitCost, siteBudget, jobMaxSolves);
    if (!budgetCheck.ok) {
      return { ok: false, costUsd: 0, detail: budgetCheck.reason };
    }

    // 题型已知就用策略配置，否则由页面内容推断
    const detected = detectVerdict({ status: 200, headers: {}, body: response.body, rules: [] });
    const kind = site.captcha.kind ?? (detected.verdict === 'captcha' ? 'image_text' : 'slide_gap');

    // 求解计时：光有 challenge_total 看不出"哪类题慢"，按 kind 打 histogram
    const solveStarted = Date.now();
    const outcome = await this.deps.humanVerify.solveFromPage({
      html: response.body,
      url: response.url,
      kind: kind as any,
      selectors: site.captcha.selectors,
      fetcher: this.deps.assetFetcher
        ? (u, referer) => this.deps.assetFetcher!(slot as IdentitySlot, u, referer)
        : undefined,
      // canvas 绘制型验证码：DOM 里没有图，让浏览器把元素画出来
      capture: this.deps.elementCapture,
    });
    const solveMs = Date.now() - solveStarted;

    this.deps.metrics.challengeTotal.inc({ site: site.siteKey, kind, ok: String(outcome.ok) });
    this.deps.metrics.captchaSolves.inc({ kind, provider: outcome.provider, ok: String(outcome.ok) });
    this.deps.metrics.captchaSolveMs.observe(solveMs, { kind });
    if (!outcome.ok) {
      // 失败原因分桶：区分"没素材 / 模型没给结果 / 过载"，否则排障只能翻日志
      this.deps.metrics.captchaUnsolved.inc({ kind, reason: classifyUnsolved(outcome.reason) });
    }
    if (outcome.ok) {
      this.budget.record(site.siteKey, jobId, outcome.costUsd);
      this.spentThisJob += outcome.costUsd;
      if (outcome.costUsd > 0) {
        this.deps.metrics.costUsd.inc({ site: site.siteKey }, Math.round(outcome.costUsd * 1000));
      }
    }

    let submit: ReturnType<typeof buildSubmitRequest> | undefined;
    if (outcome.ok && outcome.action) {
      this.lastAction = outcome.action;
      this.deps.log.info('captcha solved', {
        site: site.siteKey,
        kind: outcome.kind,
        provider: outcome.provider,
        action: outcome.action.type,
        distance: outcome.action.distance,
        angle: outcome.action.angle,
        points: outcome.action.points?.length,
        text: outcome.action.text,
        hasPlan: Boolean(outcome.action.plan),
      });

      // 文字码：把答案回填进表单，产出可重放的请求；浏览器题型不换请求
      if (outcome.action.type === 'type' && outcome.action.text) {
        submit = buildSubmitRequest(
          response.body,
          response.url,
          { text: outcome.action.text, token: outcome.solution?.text },
        );
        if (!submit) {
          this.deps.log.warn('captcha solved but no form to submit', { site: site.siteKey, kind: outcome.kind });
        }
      }
    }
    void slot;
    return {
      ok: outcome.ok,
      costUsd: outcome.costUsd,
      detail: outcome.reason,
      submit,
      // 大小写信息要透传出去：本地 OCR 只出小写，区分大小写的站点需要变体重试
      text: outcome.action?.type === 'type' ? outcome.action.text : undefined,
      caseInsensitive: outcome.solution?.caseInsensitive === true,
    };
  }

  private emit(jobId: string, tenant: string, spec: RequestSpec, status: JobEvent['status'], onEvent?: (ev: JobEvent) => void, data?: Record<string, unknown>, extra?: Record<string, unknown>): void {
    onEvent?.({
      jobId,
      tenant,
      seq: spec.seq ?? 0,
      status,
      data,
      traceId: '',
      ts: Date.now(),
      ...(extra as any),
    });
  }
}

/** 简单并发队列（可替换为 Redis Stream / Kafka 消费者）。 */
export class MemoryQueue<T> {
  private items: Array<{ id: string; payload: T }> = [];
  private inflight = new Set<string>();
  private maxInflight: number;

  constructor(maxInflight = 8) {
    this.maxInflight = maxInflight;
  }

  push(id: string, payload: T): void {
    this.items.push({ id, payload });
  }

  get depth(): number {
    return this.items.length;
  }

  get running(): number {
    return this.inflight.size;
  }

  async drain(handler: (payload: T, id: string) => Promise<void>): Promise<number> {
    let processed = 0;
    const workers: Promise<void>[] = [];
    const runOne = async () => {
      for (;;) {
        const next = this.items.shift();
        if (!next) return;
        this.inflight.add(next.id);
        try {
          await handler(next.payload, next.id);
          processed++;
        } finally {
          this.inflight.delete(next.id);
        }
      }
    };
    for (let i = 0; i < Math.max(1, Math.min(this.maxInflight, this.items.length || 1)); i++) workers.push(runOne());
    await Promise.all(workers);
    return processed;
  }

  clear(): void {
    this.items.length = 0;
    this.inflight.clear();
  }
}

/**
 * 求解失败原因分桶。
 *
 * 不分类的话 `ck_captcha_unsolved_total` 只是个数字，看不出"是没素材、模型没出结果、
 * 还是服务过载"。这三类的处置完全不同：补选择器 / 换 provider / 扩容。
 */
export function classifyUnsolved(reason: string | undefined): string {
  const r = String(reason ?? '').toLowerCase();
  if (!r) return 'unknown';
  if (/no image asset|needscreenshot|需元素截图|canvas/.test(r)) return 'no_asset';
  if (/overloaded|队列已满|并发已满|503/.test(r)) return 'overloaded';
  if (/no_provider|provider/.test(r)) return 'no_provider';
  if (/timeout|超时/.test(r)) return 'timeout';
  if (/decode|解码|unsupported/.test(r)) return 'decode_failed';
  if (/no solver supports|solver disabled/.test(r)) return 'solver_disabled';
  return 'other';
}
