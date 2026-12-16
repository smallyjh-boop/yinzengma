/**
 * AI Provider 抽象层 —— 通用接口。
 *
 * 设计原则：
 *  1. 只约定两件事：solve() 和 capabilities，其余全部是实现细节
 *  2. 所有实现返回统一的 AiAnswer 结构，屏蔽厂商差异
 *  3. 配置全部可通过环境变量或构造参数注入，不硬编码厂商
 *  4. 失败必须抛 CaptchaError 并带 code，便于降级链判断
 */

import type { AiCapabilities, ImageMime, ProviderInfo } from '../types.ts';
import { CaptchaError, ErrorCode } from '../errors.ts';

/** 一次图片问询 */
export interface AiImageRequest {
  /** base64（无前缀） */
  base64: string;
  mime: ImageMime;
  /** 可选尺寸提示（部分厂商需要） */
  width?: number;
  height?: number;
}

export interface AiSolveRequest {
  /** 系统指令 */
  system: string;
  /** 用户问题（文字部分） */
  prompt: string;
  /** 附带图片，可为 0~N 张 */
  images: AiImageRequest[];
  /** 期望的 JSON Schema（简化描述，用于提示词与校验） */
  jsonSchema?: string;
  /** 温度，默认 0 */
  temperature?: number;
  /** 最大输出 token */
  maxTokens?: number;
  /** 超时 ms */
  timeoutMs?: number;
  /** 幂等键，用于缓存 */
  cacheKey?: string;
}

export interface AiAnswer {
  /** 模型返回的原始文本 */
  text: string;
  /** 已解析的 JSON（若 jsonSchema 生效且解析成功） */
  json?: unknown;
  /** 使用的模型标识 */
  model: string;
  providerId: string;
  /** token 用量（若厂商返回） */
  usage?: { promptTokens?: number; completionTokens?: number };
  /** 耗时 ms */
  elapsedMs: number;
  /** 是否命中缓存 */
  cached?: boolean;
}

export interface AiProvider {
  /** 形如 openai-compat:gpt-4o-mini */
  readonly id: string;
  readonly label: string;
  readonly capabilities: AiCapabilities;
  /** 是否可立即使用（key/baseURL 齐备） */
  isReady(): boolean;
  /** 不可用原因 */
  unavailableReason(): string | undefined;
  /** 执行一次视觉问询 */
  solve(req: AiSolveRequest): Promise<AiAnswer>;
  /** 健康检查（不消耗额度，通常只验证配置） */
  info(): ProviderInfo;
}

// ── 通用工具：HTTP 请求 + 重试 + 超时 ────────────────────────────────────

export interface HttpRetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  timeoutMs?: number;
  /** 哪些状态码值得重试（其余直接失败） */
  retryStatuses?: number[];
  /** 外部取消信号 */
  signal?: AbortSignal;
}

export interface HttpResult {
  status: number;
  headers: Headers;
  text: string;
  attempts: number;
  elapsedMs: number;
}

/**
 * 带指数退避 + 抖动的 POST。
 *
 * 重试策略：
 *  - 网络错误 / 超时：重试
 *  - 429 / 500 / 502 / 503 / 504：重试，并优先尊重 Retry-After
 *  - 其他 4xx：不重试（参数或鉴权问题，重试无意义）
 */
export async function postJsonWithRetry(
  url: string,
  body: unknown,
  headers: Record<string, string>,
  opts: HttpRetryOptions = {},
): Promise<HttpResult> {
  const maxRetries = opts.maxRetries ?? 3;
  const baseDelay = opts.baseDelayMs ?? 400;
  const maxDelay = opts.maxDelayMs ?? 8000;
  const timeoutMs = opts.timeoutMs ?? 30000;
  const retryStatuses = opts.retryStatuses ?? [408, 409, 425, 429, 500, 502, 503, 504];
  const started = Date.now();

  let lastErr: unknown;
  let attempts = 0;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    attempts = attempt + 1;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    // 外部信号联动
    const onAbort = (): void => controller.abort();
    opts.signal?.addEventListener('abort', onAbort);

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      const text = await res.text();

      if (res.ok) {
        return { status: res.status, headers: res.headers, text, attempts, elapsedMs: Date.now() - started };
      }

      if (!retryStatuses.includes(res.status) || attempt === maxRetries) {
        throw new CaptchaError(
          ErrorCode.ProviderHttp,
          `AI 服务返回 ${res.status}`,
          { status: res.status, body: text.slice(0, 800) },
          res.status >= 500 ? 502 : 400,
        );
      }

      // 尊重 Retry-After
      let wait = Math.min(maxDelay, baseDelay * 2 ** attempt) * (0.7 + Math.random() * 0.6);
      const ra = res.headers.get('retry-after');
      if (ra) {
        const sec = Number(ra);
        if (Number.isFinite(sec) && sec > 0) wait = Math.min(maxDelay, sec * 1000);
        else {
          const at = Date.parse(ra);
          if (Number.isFinite(at)) wait = Math.min(maxDelay, Math.max(0, at - Date.now()));
        }
      }
      await sleep(wait, opts.signal);
      lastErr = new CaptchaError(ErrorCode.RateLimited, `AI 服务限流或不可用：${res.status}`, { status: res.status });
      continue;
    } catch (e) {
      if (e instanceof CaptchaError) {
        if (e.code === ErrorCode.ProviderHttp && attempt === maxRetries) throw e;
        lastErr = e;
        if (attempt === maxRetries) throw e;
        await sleep(Math.min(maxDelay, baseDelay * 2 ** attempt) * (0.7 + Math.random() * 0.6), opts.signal);
        continue;
      }
      const err = e as Error;
      const isAbort = err.name === 'AbortError';
      lastErr = new CaptchaError(
        isAbort ? ErrorCode.ProviderTimeout : ErrorCode.ProviderHttp,
        isAbort ? `AI 请求超时（${timeoutMs}ms）` : `AI 请求失败：${err.message}`,
        undefined,
        504,
      );
      if (attempt === maxRetries) throw lastErr;
      await sleep(Math.min(maxDelay, baseDelay * 2 ** attempt) * (0.7 + Math.random() * 0.6), opts.signal);
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
    }
  }

  throw lastErr instanceof CaptchaError
    ? lastErr
    : new CaptchaError(ErrorCode.ProviderHttp, 'AI 请求在重试后仍然失败');
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(t);
      reject(new CaptchaError(ErrorCode.ProviderTimeout, '请求被取消', undefined, 499));
    };
    if (signal) {
      if (signal.aborted) {
        clearTimeout(t);
        reject(new CaptchaError(ErrorCode.ProviderTimeout, '请求被取消', undefined, 499));
        return;
      }
      signal.addEventListener('abort', onAbort);
    }
  });
}

/**
 * 从模型输出里稳健地抠出 JSON。
 *
 * 模型常见的脏输出形式：
 *  - ```json ... ``` 代码围栏
 *  - 前置一句"好的，结果如下："
 *  - 尾随解释
 *  - 单引号 / 尾逗号 / 未转义换行
 * 这里按「从第一个 { 或 [ 到最后一个 } 或 ]」做括号配对，再尝试修复常见问题。
 */
export function extractJson(text: string): unknown {
  const attempts: string[] = [];

  // 1. 代码围栏
  const fence = /```(?:json)?\s*([\s\S]*?)```/gi;
  let m: RegExpExecArray | null;
  while ((m = fence.exec(text)) !== null) attempts.push(m[1].trim());

  // 2. 裸文本
  attempts.push(text.trim());

  // 3. 括号区间
  const firstBrace = text.search(/[{[]/);
  if (firstBrace >= 0) {
    const openCh = text[firstBrace];
    const closeCh = openCh === '{' ? '}' : ']';
    const lastClose = text.lastIndexOf(closeCh);
    if (lastClose > firstBrace) attempts.push(text.slice(firstBrace, lastClose + 1));
  }

  for (const raw of attempts) {
    if (!raw) continue;
    const direct = tryParse(raw);
    if (direct !== undefined) return direct;

    // 修复：去掉尾逗号、把单引号键改双引号
    const fixed = raw
      .replace(/,\s*([}\]])/g, '$1')
      .replace(/([{,]\s*)'([^']*)'(\s*:)/g, '$1"$2"$3')
      .replace(/:\s*'([^']*)'/g, ': "$1"');
    const afterFix = tryParse(fixed);
    if (afterFix !== undefined) return afterFix;
  }
  return undefined;
}

function tryParse(s: string): unknown {
  try {
    return JSON.parse(s) as unknown;
  } catch {
    return undefined;
  }
}

/** 统一图片 mime 归一化 */
export function normalizeMime(mime: string | undefined, fallback: ImageMime = 'image/png'): ImageMime {
  if (!mime) return fallback;
  const m = mime.toLowerCase();
  if (m === 'image/jpg') return 'image/jpeg';
  if (m.startsWith('image/')) return m as ImageMime;
  return fallback;
}
