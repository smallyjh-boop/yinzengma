/**
 * 人机验证模块适配层 —— 把 captcha-kit 接进爬虫的身份槽流程。
 *
 * 契约由 src/challenge/kit/client.ts 精确描述（实测自 captcha-kit 源码与运行态），
 * 本层负责三件爬虫侧才关心的事：
 *   1. 从挑战页 HTML 里把「素材」抠出来（背景图/拼图块/待识别图），
 *      并且必须用当前身份槽去拉图（同 Cookie/UA/代理），否则 token 绑不上会话。
 *   2. 把 captcha-kit 的 plan 换算到页面渲染像素，产出可直接回放的鼠标动作。
 *   3. 预算护栏：纯算法题型零成本，AI 题型按 costPerSolve 记成本。
 */
import type { CaptchaKind, CaptchaTask, SolveAction as LegacyAction } from '../solver.ts';
import { KitClient, rescalePlan, type KitPlan, type KitSolveResult } from '../kit/client.ts';
import { extractCaptchaAssets, type ImageFetcher, type CaptchaAssets } from '../kit/page-captcha.ts';

export interface SolveAction {
  type: 'click' | 'drag' | 'type' | 'rotate';
  points?: Array<{ x: number; y: number; label?: string }>;
  distance?: number;
  angle?: number;
  text?: string;
  /** 本层自算的简化轨迹（captcha-kit 不可用/无 plan 时的兜底） */
  track?: Array<{ dx: number; dt: number }>;
  /** captcha-kit 返回的真实人类轨迹（原图像素空间，已换算到渲染像素的可直接用） */
  plan?: KitPlan;
  /** 页面渲染像素 / 原图像素 */
  pageScale?: number;
  /** 素材与识别结果的原始信息，便于审计与复盘 */
  assets?: { kind: CaptchaKind; sources: Record<string, string>; notes: string[] };
}

export interface HumanVerifyOptions {
  endpoint?: string;
  apiKey?: string;
  costPerSolve?: number;
  timeoutMs?: number;
  /** 纯算法能解的优先本地，不消耗额度（captcha-kit 侧已是本地优先） */
  preferLocal?: boolean;
  /** slide_gap 检测时的最大边长；0 = 不缩放（大图准确但慢） */
  maxSide?: number;
  seed?: number;
}

export interface SolveFromPageOptions {
  /** 挑战页 HTML */
  html: string;
  /** 页面 URL（同时也是拉图的 referer） */
  url: string;
  /** 用当前身份槽取图；不传则只能处理 data: 内联图 */
  fetcher?: ImageFetcher;
  /**
   * 元素截图回调（canvas 绘制型验证码用）。
   * 传选择器、返回 PNG base64；通常接到 cdp-bridge 的 POST /ck/capture。
   */
  capture?: (selector: string) => Promise<string | undefined>;
  /** 策略里显式指定的选择器 */
  selectors?: { bg?: string; piece?: string; primary?: string; question?: string };
  /** 强制题型（策略已知时最可靠） */
  kind?: CaptchaKind;
}

export interface PageSolveOutcome {
  ok: boolean;
  kind: CaptchaKind;
  action?: SolveAction;
  solution?: KitSolveResult;
  costUsd: number;
  provider: string;
  reason?: string;
}

export class HumanVerify {
  private client?: KitClient;
  private opts: HumanVerifyOptions;

  constructor(opts: HumanVerifyOptions = {}) {
    this.opts = opts;
    if (opts.endpoint) {
      this.client = new KitClient({
        endpoint: opts.endpoint,
        apiKey: opts.apiKey,
        costPerSolve: opts.costPerSolve,
        timeoutMs: opts.timeoutMs,
      });
    }
  }

  get enabled(): boolean {
    return Boolean(this.client);
  }

  /** 单次求解单价（AI 题型预扣预算用；纯算法题型调用方按 0 计） */
  get unitCost(): number {
    return this.opts.costPerSolve ?? 0;
  }

  get kit(): KitClient | undefined {
    return this.client;
  }

  async health(): Promise<Array<{ name: string; ok: boolean; detail: string }>> {
    if (!this.client) return [{ name: 'captcha-kit', ok: false, detail: 'endpoint 未配置' }];
    const h = await this.client.health();
    return [{ name: 'captcha-kit', ok: h.ok, detail: h.detail }];
  }

  /** 直连题型：调用方已经拿到 base64（浏览器引擎/mobile 桥等场景）。 */
  async solve(kind: CaptchaKind, task: Partial<CaptchaTask>): Promise<{
    ok: boolean;
    action?: SolveAction;
    costUsd: number;
    provider: string;
    reason?: string;
  }> {
    const c = this.client;
    if (!c) return { ok: false, costUsd: 0, provider: 'captcha-kit', reason: 'solver disabled' };

    let sol: KitSolveResult;
    switch (kind) {
      case 'slide_gap':
        sol = await c.solveSlideGap(task.imageBase64 ?? '', task.auxImageBase64, this.kitOpts());
        break;
      case 'rotate':
        sol = await c.solveRotate(task.imageBase64 ?? '', this.kitOpts({ radius: Number(task.extra?.radius) || undefined }));
        break;
      case 'click_text':
      case 'icon_select':
        sol = await c.solveClick(task.imageBase64 ?? '', this.kitOpts({ prompt: task.prompt, labels: task.labels }));
        break;
      default:
        sol = await c.solveText(task.imageBase64 ?? '', this.kitOpts({
          length: Number(task.extra?.length) || undefined,
          charset: String(task.extra?.charset ?? '') || undefined,
          prompt: task.prompt,
        }));
    }

    if (!sol.ok) {
      return {
        ok: false,
        costUsd: 0,
        provider: 'captcha-kit',
        reason: sol.error ? sol.error.code + ' ' + sol.error.message : 'not ok',
      };
    }
    return { ok: true, action: actionFromSolution(kind, sol), costUsd: sol.costUsd, provider: sol.provider ?? 'captcha-kit' };
  }

  /**
   * 挑战页全流程：抠素材 → 调 captcha-kit → 产出可回放动作。
   * 这是 executor 在收到 challenge/captcha 判定后应该走的入口。
   */
  async solveFromPage(opts: SolveFromPageOptions): Promise<PageSolveOutcome> {
    const c = this.client;
    if (!c) return { ok: false, kind: opts.kind ?? 'image_text', costUsd: 0, provider: 'captcha-kit', reason: 'solver disabled' };

    const noFetch: ImageFetcher = async (url) => (url.startsWith('data:') ? url : undefined);
    const fetcher = opts.fetcher ?? noFetch;

    const assets: CaptchaAssets = await extractCaptchaAssets(opts.html, fetcher, {
      url: opts.url,
      selectors: opts.selectors,
      kind: opts.kind,
    });

    if (!assets.primary && !assets.aux) {
      // canvas 绘制型：DOM 里没有图，只能让浏览器把这块画出来（bridge /ck/capture）。
      // 没给 capture 回调就如实失败，不要假装有素材。
      if (assets.needsScreenshot && assets.canvasSelector && opts.capture) {
        const shot = await opts.capture(assets.canvasSelector).catch(() => undefined);
        if (shot) {
          assets.primary = shot;
          assets.needsScreenshot = false;
          assets.sources.canvas = assets.canvasSelector;
          assets.notes.push('canvas 截图兜底成功：' + assets.canvasSelector);
        } else {
          assets.notes.push('canvas 截图兜底失败：' + assets.canvasSelector);
        }
      }
      if (!assets.primary && !assets.aux) {
        return {
          ok: false,
          kind: assets.kind,
          costUsd: 0,
          provider: 'captcha-kit',
          reason: 'no image asset found' + (assets.needsScreenshot ? '（需元素截图兜底）' : ''),
        };
      }
    }

    const ko = this.kitOpts({ prompt: assets.question });
    let sol: KitSolveResult;
    switch (assets.kind) {
      case 'slide_gap':
        sol = await c.solveSlideGap(assets.primary ?? '', assets.aux, ko);
        break;
      case 'rotate':
        sol = await c.solveRotate(assets.primary ?? '', ko);
        break;
      case 'click_text':
      case 'icon_select':
        sol = await c.solveClick(assets.primary ?? '', ko);
        break;
      default:
        sol = await c.solveText(assets.primary ?? '', ko);
    }

    if (!sol.ok) {
      return {
        ok: false,
        kind: assets.kind,
        solution: sol,
        costUsd: 0,
        provider: 'captcha-kit',
        reason: sol.error ? sol.error.code + ' ' + sol.error.message : 'not ok',
      };
    }

    const action = actionFromSolution(assets.kind, sol);
    action.assets = { kind: assets.kind, sources: assets.sources, notes: assets.notes };
    return { ok: true, kind: assets.kind, action, solution: sol, costUsd: sol.costUsd, provider: sol.provider ?? 'captcha-kit' };
  }

  private kitOpts(extra: { prompt?: string; labels?: string[]; length?: number; charset?: string; radius?: number } = {}) {
    return {
      withPlan: true,
      seed: this.opts.seed,
      maxSide: this.opts.maxSide,
      timeoutMs: this.opts.timeoutMs,
      ...extra,
    };
  }
}

/** 把 captcha-kit 结果转成回放动作；有 plan 就用 plan，没有才退回本地简化轨迹。 */
function actionFromSolution(kind: CaptchaKind, sol: KitSolveResult): SolveAction {
  switch (kind) {
    case 'slide_gap': {
      const distance = sol.distanceOriginal ?? sol.distance ?? 0;
      const a: SolveAction = {
        type: 'drag',
        distance,
        track: buildSlideTrack(distance),
      };
      if (sol.plan) a.plan = sol.plan;
      return a;
    }
    case 'rotate': {
      const a: SolveAction = { type: 'rotate', angle: sol.angle ?? 0 };
      if (sol.plan) a.plan = sol.plan;
      return a;
    }
    case 'click_text':
    case 'icon_select': {
      const a: SolveAction = {
        type: 'click',
        points: (sol.points ?? []).map((p) => ({ x: p.x, y: p.y, label: p.label })),
      };
      if (sol.plan) a.plan = sol.plan;
      return a;
    }
    default: {
      const a: SolveAction = { type: 'type', text: sol.text ?? '' };
      // 文字码也要带 plan：里面有逐字延迟，回放时按它节流才像人打字
      if (sol.plan) a.plan = sol.plan;
      return a;
    }
  }
}

/** 滑块轨迹：先快后慢 + 微回拉，接近人手（captcha-kit 无 plan 时的兜底）。 */
export function buildSlideTrack(distance: number, steps = 28, seed = Date.now()): Array<{ dx: number; dt: number }> {
  let s = seed >>> 0;
  const rnd = () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
  const track: Array<{ dx: number; dt: number }> = [];
  let moved = 0;
  const totalMs = 600 + distance * 3;
  for (let i = 0; i < steps; i++) {
    const t = (i + 1) / steps;
    const eased = 1 - Math.pow(1 - t, 3);
    const target = distance * eased;
    let dx = Math.max(0, Math.round(target - moved + (rnd() - 0.5) * 2));
    if (i === steps - 1) dx = Math.max(0, Math.round(distance - moved));
    if (i > steps - 4) dx = Math.max(0, dx - Math.round(rnd() * 2));
    moved += dx;
    track.push({ dx, dt: Math.max(4, Math.round((totalMs / steps) * (0.7 + rnd() * 0.6))) });
  }
  return track;
}

/** 把 plan 从原图像素换算到页面渲染像素（调用方拿到元素渲染宽后使用）。 */
export function toPagePlan(plan: KitPlan, renderedWidth: number, originalWidth: number): KitPlan {
  if (!renderedWidth || !originalWidth) return plan;
  return rescalePlan(plan, renderedWidth / originalWidth);
}

export type { LegacyAction };