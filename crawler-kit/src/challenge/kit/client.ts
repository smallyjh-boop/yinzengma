/**
 * captcha-kit 桌面宿主的契约精确客户端（零依赖，Node 原生 fetch）。
 *
 * 契约来自 captcha-kit/hosts/desktop/main.ts（实测，非照抄文档）：
 *   GET  /health
 *   GET  /v1/providers
 *   POST /v1/solve                 { image, mime?, prompt?, length?, charset?, withPlan?, seed? }
 *   POST /v1/solve/slide_gap       { bg, piece?, maxSide?, minXRatio?, withPlan?, seed? }
 *   POST /v1/solve/rotate          { image, withPlan?, seed?, radius? }
 *   POST /v1/solve/click           { image, prompt?, labels?, withPlan?, seed? }
 *   GET  /v1/usage
 *
 * 鉴权：未配 .data/apikeys.json 时全放行；配了则要 Bearer ck_xxx 或 X-API-Key。
 * 错误：HTTP 400 BAD_REQUEST / 404 NOT_FOUND / 429 配额限流 / 503 NO_PROVIDER。
 *
 * 坐标契约（关键，踩过坑）：
 *   - slide_gap 的 x/y/w/h/distance 是「decodeImage(maxSide=340 缩放后)」像素。
 *     客户端必须用响应里的 scale / originalWidth 换算回原始像素，否则大图会系统性少拖。
 *   - withPlan=true 时，plan 里的 track / targetPoint.px 已经在「原图像素」空间。
 *   - click 的 points 是 0~1 归一化值，换像素要乘渲染框宽高。
 *   - rotate 的 angle 正=顺时针，负=逆时针。
 */

export type KitKind = 'image_text' | 'click_text' | 'icon_select' | 'slide_gap' | 'rotate';

/** captcha-kit 返回的 plan（ActionPlan）——轨迹坐标在原图像素空间。 */
export interface KitPlan {
  kind: 'slide' | 'click' | 'rotate' | 'type' | 'icon';
  steps: KitPlanStep[];
  confidence: number;
  raw: Record<string, unknown>;
}

export type KitPlanStep =
  | { action: 'drag'; startPoint: KitCoord; track: Array<{ x: number; y: number; t: number }>; totalDx: number; durationMs: number; targetPoint: KitCoord; confidence: number }
  | { action: 'click_sequence'; clicks: Array<{ point: KitCoord; holdMs: number; pressMs: number; label?: string }>; track?: Array<{ x: number; y: number; t: number }>; confidence: number }
  | { action: 'rotate'; angle: number; direction: 'clockwise' | 'counter_clockwise'; track?: Array<{ x: number; y: number; t: number }>; center?: KitCoord; radius?: number; dragDistance: number; confidence: number }
  | { action: 'type'; text: string; perChar?: Array<{ ch: string; confidence: number }>; confidence: number; keystrokeDelayMs?: number[] };

export interface KitCoord {
  nx: number;
  ny: number;
  px?: number;
  py?: number;
}

export interface KitGeometry {
  imageWidth: number;
  imageHeight: number;
  originalWidth: number;
  originalHeight: number;
  /** original -> detection 缩放比；>1 表示服务端为了检测把图缩小了 */
  scale: number;
}

export interface KitSolveResult {
  ok: boolean;
  kind: KitKind;
  /** image_text */
  text?: string;
  /** click / icon_select：归一化 0~1 */
  points?: Array<{ x: number; y: number; label?: string; confidence?: number; area?: number }>;
  /** slide_gap：检测坐标系像素 */
  distance?: number;
  /** slide_gap：原图像素 */
  distanceOriginal?: number;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  /** rotate */
  angle?: number;
  geometry: KitGeometry | null;
  plan?: KitPlan;
  confidence: number;
  provider?: string;
  source?: string;
  cached?: boolean;
  elapsedMs: number;
  costUsd: number;
  /** 原始 candidates 数（click 纯算法分支） */
  candidates?: number;
  /**
   * 识别结果大小写不敏感（captcha-kit 的 text_beta 模型按小写输出）。
   * true 时调用方若遇到区分大小写的站点，应自行尝试大小写变体，别当识别错误处理。
   */
  caseInsensitive?: boolean;
  error?: KitError;
}

export interface KitError {
  code: string;
  message: string;
  httpStatus: number;
}

export interface KitSolveOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  seed?: number;
  withPlan?: boolean;
  /** slide_gap：检测时最大边长；传 0 禁用缩放（大图会慢，但坐标=原图像素） */
  maxSide?: number;
  length?: number;
  charset?: string;
  labels?: string[];
  prompt?: string;
  radius?: number;
  minXRatio?: number;
}

export interface KitClientOptions {
  endpoint: string;
  apiKey?: string;
  costPerSolve?: number;
  timeoutMs?: number;
}

export class KitClient {
  readonly name = 'captcha-kit';
  private endpoint: string;
  private apiKey?: string;
  private costPerSolve: number;
  private timeoutMs: number;

  constructor(opts: KitClientOptions) {
    this.endpoint = opts.endpoint.replace(/\/+$/, '');
    this.apiKey = opts.apiKey;
    this.costPerSolve = opts.costPerSolve ?? 0;
    this.timeoutMs = opts.timeoutMs ?? 20_000;
  }

  get baseUrl(): string {
    return this.endpoint;
  }

  headers(extra?: Record<string, string>): Record<string, string> {
    const h: Record<string, string> = { 'content-type': 'application/json', ...extra };
    if (this.apiKey) {
      // 两种都带：老版本宿主只认 X-API-Key，新版本只认 Authorization
      h['authorization'] = 'Bearer ' + this.apiKey;
      h['x-api-key'] = this.apiKey;
    }
    return h;
  }

  async health(): Promise<{ ok: boolean; status: number; detail: string; providers?: unknown[] }> {
    const started = Date.now();
    try {
      const res = await fetch(this.endpoint + '/health', { signal: AbortSignal.timeout(Math.min(5000, this.timeoutMs)) });
      const json: any = await res.json().catch(() => ({}));
      return {
        ok: res.ok,
        status: res.status,
        detail: 'captcha-kit ' + res.status + ' v' + (json.version ?? '?') + ' auth=' + String(json.authEnabled ?? false),
        providers: json.providers,
      };
    } catch (e) {
      return { ok: false, status: 0, detail: (e as Error).message };
    } finally {
      void started;
    }
  }

  async providers(): Promise<unknown[]> {
    const res = await this.rawGet('/v1/providers');
    return (res.body as any)?.providers ?? [];
  }

  async usage(): Promise<unknown> {
    const res = await this.rawGet('/v1/usage');
    return (res.body as any)?.usage ?? null;
  }

  /** 图片文字码。 */
  async solveText(imageBase64: string, opts: KitSolveOptions = {}): Promise<KitSolveResult> {
    return this.solve('image_text', '/v1/solve', {
      image: imageBase64,
      length: opts.length,
      charset: opts.charset,
      prompt: opts.prompt,
      withPlan: opts.withPlan ?? true,
      seed: opts.seed,
    }, opts);
  }

  /** 滑块缺口。bg 为背景图（含缺口），piece 为拼图块（可选，给了精度更高）。 */
  async solveSlideGap(bgBase64: string, pieceBase64?: string, opts: KitSolveOptions = {}): Promise<KitSolveResult> {
    return this.solve('slide_gap', '/v1/solve/slide_gap', {
      bg: bgBase64,
      piece: pieceBase64,
      withPlan: opts.withPlan ?? true,
      seed: opts.seed,
      maxSide: opts.maxSide,
      minXRatio: opts.minXRatio,
    }, opts);
  }

  /** 旋转角度。 */
  async solveRotate(imageBase64: string, opts: KitSolveOptions = {}): Promise<KitSolveResult> {
    return this.solve('rotate', '/v1/solve/rotate', {
      image: imageBase64,
      withPlan: opts.withPlan ?? true,
      seed: opts.seed,
      radius: opts.radius,
    }, opts);
  }

  /** 点选 / 图标选择。 */
  async solveClick(imageBase64: string, opts: KitSolveOptions = {}): Promise<KitSolveResult> {
    return this.solve('click_text', '/v1/solve/click', {
      image: imageBase64,
      prompt: opts.prompt,
      labels: opts.labels,
      withPlan: opts.withPlan ?? true,
      seed: opts.seed,
    }, opts);
  }

  private async solve(kind: KitKind, route: string, body: Record<string, unknown>, opts: KitSolveOptions): Promise<KitSolveResult> {
    const started = Date.now();
    // 剔掉 undefined，避免发出字面量 null
    for (const k of Object.keys(body)) if (body[k] === undefined) delete body[k];

    let res: Response;
    try {
      res = await fetch(this.endpoint + route, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(body),
        signal: opts.signal ?? AbortSignal.timeout(opts.timeoutMs ?? this.timeoutMs),
      });
    } catch (e) {
      return fail(kind, started, this.costPerSolve, {
        code: 'TRANSPORT',
        message: 'captcha-kit unreachable: ' + (e as Error).message,
        httpStatus: 0,
      });
    }

    const json: any = await res.json().catch(() => ({}));

    if (!res.ok) {
      const err = (json && (json.error ?? json)) as any;
      return fail(kind, started, this.costPerSolve, {
        code: String(err?.code ?? 'HTTP_' + res.status),
        message: String(err?.message ?? JSON.stringify(json).slice(0, 300)),
        httpStatus: res.status,
      });
    }

    return mapReply(kind, json, Date.now() - started, this.costPerSolve);
  }

  private async rawGet(path: string): Promise<{ status: number; body: any }> {
    const res = await fetch(this.endpoint + path, {
      headers: this.headers(),
      signal: AbortSignal.timeout(Math.min(8000, this.timeoutMs)),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  }
}

function fail(kind: KitKind, started: number, cost: number, err: KitError): KitSolveResult {
  return {
    ok: false,
    kind,
    confidence: 0,
    elapsedMs: Date.now() - started,
    costUsd: cost,
    geometry: null,
    error: err,
  };
}

function mapReply(kind: KitKind, rawJson: any, elapsedMs: number, costUsd: number): KitSolveResult {
  // captcha-kit 桌面宿主返回扁平结构；某些自建/旧版封装会包一层 {result:{...}}。
  // 两种都吃掉，免得换个部署形态就整条链失效。
  const json: any = rawJson && typeof rawJson.result === 'object' && rawJson.result !== null
    ? { ...rawJson, ...rawJson.result, plan: rawJson.result.plan ?? rawJson.plan }
    : rawJson;

  const hasGeometry =
    typeof json.imageWidth === 'number' || typeof json.originalWidth === 'number';
  const geometry: KitGeometry | null = hasGeometry
    ? {
        imageWidth: Number(json.imageWidth ?? json.originalWidth ?? 0),
        imageHeight: Number(json.imageHeight ?? json.originalHeight ?? 0),
        originalWidth: Number(json.originalWidth ?? json.imageWidth ?? 0),
        originalHeight: Number(json.originalHeight ?? json.imageHeight ?? 0),
        scale: Number(json.scale ?? 1),
      }
    : null;

  const dist = typeof json.distance === 'number' ? Number(json.distance) : undefined;
  const distOrig = typeof json.distanceOriginal === 'number'
    ? Number(json.distanceOriginal)
    : (dist !== undefined && geometry && geometry.scale > 0 ? Math.round(dist / geometry.scale) : undefined);

  const positive =
    Boolean(json.text && String(json.text).length > 0) ||
    Array.isArray(json.points) && json.points.length > 0 ||
    dist !== undefined ||
    typeof json.angle === 'number';

  const out: KitSolveResult = {
    ok: positive,
    kind,
    confidence: Number(json.confidence ?? 0),
    provider: json.provider,
    source: json.source,
    cached: json.cached,
    elapsedMs,
    costUsd,
    geometry,
    plan: (json.plan as KitPlan | undefined) ?? undefined,
    candidates: json.candidates,
    caseInsensitive: json.caseInsensitive === true,
  };

  if (json.text !== undefined) out.text = String(json.text);
  if (Array.isArray(json.points)) {
    out.points = json.points.map((p: any) => ({
      x: Number(p.x),
      y: Number(p.y),
      label: p.label,
      confidence: p.confidence,
      area: p.area,
    }));
  }
  if (dist !== undefined) out.distance = dist;
  if (distOrig !== undefined) out.distanceOriginal = distOrig;
  if (json.x !== undefined) out.x = Number(json.x);
  if (json.y !== undefined) out.y = Number(json.y);
  if (json.w !== undefined) out.w = Number(json.w);
  if (json.h !== undefined) out.h = Number(json.h);
  if (json.angle !== undefined) out.angle = Number(json.angle);

  return out;
}

/**
 * 把 plan 里的「原图像素」坐标整体缩放到「页面上实际渲染」的像素空间。
 * 典型场景：验证码图 320px 宽，页面上用 CSS 拉伸到 640px 渲染，滑块轨道长 640。
 * 线性变换：px_rendered = px_original * (renderedWidth / originalWidth)。
 */
export function rescalePlan(plan: KitPlan, factor: number): KitPlan {
  const s = (v: number | undefined): number | undefined => (v === undefined ? undefined : v * factor);
  const scaleCoord = (c: KitCoord | undefined): KitCoord | undefined =>
    c ? { nx: c.nx, ny: c.ny, px: s(c.px), py: s(c.py) } : c;

  const steps = plan.steps.map((st) => {
    switch (st.action) {
      case 'drag':
        return {
          ...st,
          startPoint: scaleCoord(st.startPoint)!,
          targetPoint: scaleCoord(st.targetPoint)!,
          track: st.track.map((p) => ({ x: p.x * factor, y: p.y * factor, t: p.t })),
          totalDx: st.totalDx * factor,
        };
      case 'click_sequence':
        return {
          ...st,
          clicks: st.clicks.map((c) => ({ ...c, point: scaleCoord(c.point)! })),
          track: st.track?.map((p) => ({ x: p.x * factor, y: p.y * factor, t: p.t })),
        };
      case 'rotate':
        return {
          ...st,
          center: scaleCoord(st.center),
          radius: s(st.radius),
          dragDistance: st.dragDistance * factor,
          track: st.track?.map((p) => ({ x: p.x * factor, y: p.y * factor, t: p.t })),
        };
      default:
        return st;
    }
  });
  return { ...plan, steps };
}