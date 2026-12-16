/**
 * Web 端入口 —— 网站客户端专用。
 *
 * 设计前提：网站客户端默认「不跑本地 54MB 模型」。
 * 端内只做轻量预处理（解码/切分/缩放），识别请求发给后台服务。
 * 这样网站秒开、不占用户带宽、模型迭代只改后台一处。
 *
 * 两种用法：
 *   A. 调后台 API（推荐）：CaptchaClient.solve(base64, 'image_text')
 *   B. 端内纯算法（离线兜底）：CaptchaClient.detectSlideGap(bg, piece)
 *
 * 打包：node build.mts --target=web
 * 产物：dist/web/（ESM，浏览器直接 import）
 */

// ── 后台客户端 ────────────────────────────────────────────────────────────
export interface CaptchaClientOptions {
  /** 后台服务地址 */
  baseUrl: string;
  /** 请求超时 ms */
  timeoutMs?: number;
  /** 可选 API key（若后台开启了鉴权） */
  apiKey?: string;
  /** 失败重试次数 */
  retries?: number;
}

export interface SolveResult {
  text?: string;
  points?: Array<{ x: number; y: number; label?: string }>;
  angle?: number;
  confidence?: number;
  provider?: string;
  cached?: boolean;
  elapsedMs?: number;
  source?: 'ai' | 'algorithm';
}

/** 网站客户端 —— 调后台服务 */
export class CaptchaClient {
  private opts: Required<CaptchaClientOptions>;

  constructor(opts: CaptchaClientOptions) {
    this.opts = {
      timeoutMs: opts.timeoutMs ?? 45000,
      retries: opts.retries ?? 2,
      apiKey: opts.apiKey ?? '',
      ...opts,
    } as Required<CaptchaClientOptions>;
  }

  /** 图片文字码识别 */
  async solveImageText(base64: string, opts: { length?: number; charset?: string } = {}): Promise<SolveResult> {
    return this.post('/solve', { image: stripPrefix(base64), ...opts });
  }

  /** 滑块缺口（端内算法，不经后台，零延迟） */
  async detectSlideGap(
    bgBase64: string,
    pieceBase64?: string,
  ): Promise<{ x: number; y: number; w: number; h: number; distance: number; confidence: number }> {
    // 优先端内计算（快、免费、离线）
    try {
      const { decodeImage } = await import('../../core/image/decode.ts');
      const { detectSlideGap } = await import('../../core/image/slide.ts');
      const bg = await decodeImage(base64ToBytes(bgBase64), { maxSide: 340 });
      const piece = pieceBase64 ? await decodeImage(base64ToBytes(pieceBase64)) : undefined;
      const det = detectSlideGap(bg, { piece });
      return { ...det, distance: det.distance };
    } catch {
      // 端内失败（如 CORS/内存）退回后台
      return this.post('/solve/slide_gap', { bg: stripPrefix(bgBase64), piece: pieceBase64 ? stripPrefix(pieceBase64) : undefined });
    }
  }

  /** 旋转角度（端内算法） */
  async detectRotate(base64: string): Promise<{ angle: number; confidence: number }> {
    try {
      const { decodeImage } = await import('../../core/image/decode.ts');
      const { detectRotationAngle } = await import('../../core/image/rotate-detect.ts');
      const img = await decodeImage(base64ToBytes(base64));
      return detectRotationAngle(img, { targetAngle: 0 });
    } catch {
      return this.post('/solve/rotate', { image: stripPrefix(base64) });
    }
  }

  /** 点选候选 */
  async solveClick(base64: string, labels?: string[]): Promise<SolveResult> {
    return this.post('/solve/click', { image: stripPrefix(base64), labels });
  }

  /** 健康检查 */
  async health(): Promise<{ status: string; providers: unknown[] }> {
    const res = await fetch(`${this.opts.baseUrl}/health`);
    return res.json();
  }

  private async post(path: string, body: unknown): Promise<SolveResult> {
    let lastErr: unknown;
    for (let i = 0; i <= this.opts.retries; i++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.opts.timeoutMs);
      try {
        const res = await fetch(`${this.opts.baseUrl}${path}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(this.opts.apiKey ? { authorization: `Bearer ${this.opts.apiKey}` } : {}),
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        clearTimeout(timer);
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          throw new Error(`HTTP ${res.status}: ${(err as { error?: { message?: string } }).error?.message ?? '未知错误'}`);
        }
        return (await res.json()) as SolveResult;
      } catch (e) {
        clearTimeout(timer);
        lastErr = e;
        if (i < this.opts.retries) {
          await new Promise((r) => setTimeout(r, 400 * 2 ** i));
        }
      }
    }
    throw lastErr;
  }
}

// ── 工具 ──────────────────────────────────────────────────────────────────
function stripPrefix(s: string): string {
  const comma = s.indexOf(',');
  return s.startsWith('data:') && comma >= 0 ? s.slice(comma + 1) : s.trim();
}

function base64ToBytes(input: string): Uint8Array {
  const s = stripPrefix(input).replace(/[\s=]/g, '');
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** 浏览器全局挂载（UMD 场景） */
export function installGlobal(): void {
  (globalThis as { __CaptchaClient__?: unknown }).__CaptchaClient__ = CaptchaClient;
}
