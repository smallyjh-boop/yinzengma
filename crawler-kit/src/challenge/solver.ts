/**
 * 验证码/挑战求解器抽象 + 三种实现：
 *  - HttpSolver：调用现成的人机验证模块（captcha-kit 三端服务的 /v1/solve*）
 *  - BrowserSolver：无头浏览器内点击（通过 CDP/page 回调注入）
 *  - NullSolver：禁用/兜底
 * 预算护栏内建：每站每日 USD 上限 + 单任务上限。
 */
import type { Verdict } from '../core/types.ts';
import { withTimeout } from '../util/async.ts';

export type CaptchaKind = 'image_text' | 'click_text' | 'icon_select' | 'slide_gap' | 'rotate' | 'turnstile' | 'recaptcha' | 'hcaptcha';

export interface CaptchaTask {
  kind: CaptchaKind;
  imageBase64?: string;
  auxImageBase64?: string;
  mime?: string;
  prompt?: string;
  labels?: string[];
  siteKey?: string;
  pageUrl?: string;
  extra?: Record<string, unknown>;
}

export interface CaptchaSolution {
  ok: boolean;
  kind: CaptchaKind;
  text?: string;
  points?: Array<{ x: number; y: number; label?: string }>;
  distance?: number;
  angle?: number;
  token?: string;
  confidence: number;
  provider: string;
  elapsedMs: number;
  costUsd: number;
  reason?: string;
}

export interface Solver {
  readonly name: string;
  supports(kind: CaptchaKind): boolean;
  solve(task: CaptchaTask, opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<CaptchaSolution>;
  health(): Promise<{ ok: boolean; detail: string }>;
}

/**
 * 接入现成 captcha-kit 服务（三端宿主之一，REST /v1/solve*）。
 *
 * @deprecated 生产路径已改用 `src/challenge/kit/client.ts` 的 `KitClient`
 *   （由 `HumanVerify` 持有）。本类保留仅为兼容既有调用与单测，**不要在新代码里使用**。
 *
 *   两者差异（照这类改会掉坑）：
 *   - 本类的 `mapSolution` 不读 `geometry` / `distanceOriginal`：
 *     `slide_gap` 的 `distance` 是"decodeImage(maxSide=340) 缩放后"的像素，
 *     直接拿去当滑块位移会系统性少拖，必须用 `originalWidth`/`scale` 换算。
 *   - 本类不产出 `plan`（人类轨迹），只有 Geometry 缺失的裸数值；
 *     回放需要 plan，见 `apply.ts` / `services/cdp-bridge/src/plan.ts`。
 *   - 本类不做大小写变体（`caseInsensitive` 透传）。
 */
export interface HttpSolverOptions {
  endpoint: string;
  apiKey?: string;
  costPerSolve?: number;
  timeoutMs?: number;
}

/** @deprecated 用 `KitClient`（`src/challenge/kit/client.ts`） */
export class HttpCaptchaSolver implements Solver {
  readonly name = 'captcha-kit';
  private endpoint: string;
  private apiKey?: string;
  private costPerSolve: number;
  private timeoutMs: number;

  constructor(opts: HttpSolverOptions) {
    this.endpoint = opts.endpoint.replace(/\/$/, '');
    this.apiKey = opts.apiKey;
    this.costPerSolve = opts.costPerSolve ?? 0.001;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
  }

  supports(kind: CaptchaKind): boolean {
    return ['image_text', 'click_text', 'icon_select', 'slide_gap', 'rotate'].includes(kind);
  }

  async solve(task: CaptchaTask, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<CaptchaSolution> {
    const started = Date.now();
    const route = routeFor(task.kind);
    const body: Record<string, unknown> = {};
    if (task.imageBase64) body.image = task.imageBase64;
    if (task.auxImageBase64) body.piece = task.auxImageBase64;
    if (task.prompt) body.prompt = task.prompt;
    if (task.labels) body.labels = task.labels;
    if (task.siteKey) body.sitekey = task.siteKey;
    if (task.pageUrl) body.pageUrl = task.pageUrl;
    if (task.kind === 'slide_gap') body.withPlan = true;
    if (task.kind === 'rotate') body.withPlan = true;

    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (this.apiKey) headers['authorization'] = 'Bearer ' + this.apiKey;

    const res = await withTimeout(
      fetch(this.endpoint + route, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: opts.signal,
      }),
      opts.timeoutMs ?? this.timeoutMs,
    );
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      return {
        ok: false,
        kind: task.kind,
        confidence: 0,
        provider: this.name,
        elapsedMs: Date.now() - started,
        costUsd: 0,
        reason: 'HTTP ' + res.status + ' ' + text.slice(0, 200),
      };
    }
    const json: any = await res.json();
    return mapSolution(json, task.kind, this.name, Date.now() - started, this.costPerSolve);
  }

  async health(): Promise<{ ok: boolean; detail: string }> {
    try {
      const res = await withTimeout(fetch(this.endpoint + '/health'), 3000);
      return { ok: res.ok, detail: 'captcha-kit ' + res.status };
    } catch (e) {
      return { ok: false, detail: (e as Error).message };
    }
  }
}

function routeFor(kind: CaptchaKind): string {
  switch (kind) {
    case 'slide_gap':
      return '/v1/solve/slide_gap';
    case 'rotate':
      return '/v1/solve/rotate';
    case 'click_text':
    case 'icon_select':
      return '/v1/solve/click';
    default:
      return '/v1/solve';
  }
}

function mapSolution(json: any, kind: CaptchaKind, provider: string, elapsedMs: number, cost: number): CaptchaSolution {
  const r = json.result ?? json;
  const result: CaptchaSolution = {
    ok: Boolean(r.ok ?? r.text ?? r.distance ?? r.distancePx ?? r.angle),
    kind,
    confidence: Number(r.confidence ?? 0.8),
    provider,
    elapsedMs,
    costUsd: cost,
  };
  if (r.text) result.text = String(r.text);
  if (Array.isArray(r.points)) {
    result.points = r.points.map((p: any) => ({ x: Number(p.x), y: Number(p.y), label: p.label }));
  }
  const dist = r.distance ?? r.distancePx ?? r.slide_distance;
  if (dist !== undefined) result.distance = Number(dist);
  if (r.angle !== undefined) result.angle = Number(r.angle);
  if (r.token) result.token = String(r.token);
  if (r.reason) result.reason = String(r.reason);
  return result;
}

export interface BudgetState {
  spentUsd: number;
  solves: number;
  day: string;
}

export class BudgetGuard {
  private perSite = new Map<string, BudgetState>();
  private perJob = new Map<string, { count: number; usd: number }>();

  private today(): string {
    return new Date().toISOString().slice(0, 10);
  }

  canSpend(siteKey: string, jobId: string, costUsd: number, siteBudget: number, jobMaxSolves: number): { ok: boolean; reason?: string } {
    const day = this.today();
    const st = this.perSite.get(siteKey);
    if (st && st.day === day && siteBudget > 0 && st.spentUsd + costUsd > siteBudget) {
      return { ok: false, reason: 'daily captcha budget exceeded for ' + siteKey };
    }
    const job = this.perJob.get(jobId) ?? { count: 0, usd: 0 };
    if (jobMaxSolves > 0 && job.count >= jobMaxSolves) {
      return { ok: false, reason: 'per-job captcha limit reached' };
    }
    return { ok: true };
  }

  record(siteKey: string, jobId: string, costUsd: number): void {
    const day = this.today();
    const st = this.perSite.get(siteKey);
    if (!st || st.day !== day) this.perSite.set(siteKey, { spentUsd: costUsd, solves: 1, day });
    else {
      st.spentUsd += costUsd;
      st.solves += 1;
    }
    const job = this.perJob.get(jobId) ?? { count: 0, usd: 0 };
    job.count += 1;
    job.usd += costUsd;
    this.perJob.set(jobId, job);
  }

  snapshot(): { sites: Record<string, BudgetState>; jobs: Record<string, { count: number; usd: number }> } {
    return { sites: Object.fromEntries(this.perSite), jobs: Object.fromEntries(this.perJob) };
  }

  resetJob(jobId: string): void {
    this.perJob.delete(jobId);
  }
}

export class NullSolver implements Solver {
  readonly name = 'null';
  supports(): boolean {
    return false;
  }
  async solve(task: CaptchaTask): Promise<CaptchaSolution> {
    return { ok: false, kind: task.kind, confidence: 0, provider: this.name, elapsedMs: 0, costUsd: 0, reason: 'solver disabled' };
  }
  async health() {
    return { ok: true, detail: 'disabled' };
  }
}

/** 求解链：按支持度与健康度依次尝试。 */
export class SolverChain {
  private solvers: Solver[];
  constructor(solvers: Solver[]) {
    this.solvers = solvers.filter((s) => !(s instanceof NullSolver));
  }
  get usable(): boolean {
    return this.solvers.length > 0;
  }
  list(): Solver[] {
    return [...this.solvers];
  }
  async solve(task: CaptchaTask, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<CaptchaSolution> {
    const attempts: string[] = [];
    for (const s of this.solvers) {
      if (!s.supports(task.kind)) continue;
      try {
        const res = await s.solve(task, opts);
        if (res.ok) return res;
        attempts.push(s.name + ': ' + (res.reason ?? 'not ok'));
      } catch (e) {
        attempts.push(s.name + ': ' + (e as Error).message);
      }
    }
    return {
      ok: false,
      kind: task.kind,
      confidence: 0,
      provider: 'chain',
      elapsedMs: 0,
      costUsd: 0,
      reason: attempts.join(' | ') || 'no solver supports ' + task.kind,
    };
  }
}

export function verdictFromChallenge(sol: CaptchaSolution): Verdict {
  return sol.ok ? 'ok' : 'captcha';
}
