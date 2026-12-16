/**
 * OpenAI 兼容 Provider —— 默认实现，覆盖绝大多数厂商与中转网关。
 *
 * 协议面：POST {baseURL}/chat/completions，多模态 content 数组。
 * 可切换项全部走配置：baseURL / model / apiKey / 额外 headers / 路径前缀。
 */

import type { AiCapabilities, ImageMime, ProviderInfo } from '../types.ts';
import type { AiAnswer, AiProvider, AiSolveRequest } from './provider.ts';
import { extractJson, postJsonWithRetry } from './provider.ts';
import { CaptchaError, ErrorCode } from '../errors.ts';

export interface OpenAICompatConfig {
  /** 例如 https://api.openai.com/v1 ；也支持任何兼容网关 */
  baseURL: string;
  apiKey: string;
  model: string;
  /** 额外请求头（中转站常需要） */
  headers?: Record<string, string>;
  /** 组织标识 */
  organization?: string;
  /** 最大重试次数 */
  maxRetries?: number;
  /** 单次请求超时 */
  timeoutMs?: number;
  /** 明确声明该端点不支持 JSON mode 时置 false */
  supportsJsonMode?: boolean;
  /** 单图最大边长（超出时由调用方降采样） */
  maxImageSide?: number;
  /** 自定义模型名上报（用于 provider id） */
  label?: string;
}

interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string | Array<{ type: string; text?: string; image_url?: { url: string; detail?: string } }>;
}

/** 各厂商对"图太大"的容忍度不同，这里给一套保守上限 */
const DEFAULT_MAX_SIDE = 1568;

export class OpenAICompatProvider implements AiProvider {
  readonly id: string;
  readonly label: string;
  readonly capabilities: AiCapabilities;
  private cfg: OpenAICompatConfig;

  constructor(cfg: OpenAICompatConfig) {
    this.cfg = { ...cfg };
    this.label = cfg.label ?? 'OpenAI 兼容';
    this.id = `openai-compat:${cfg.model}`;
    const maxSide = cfg.maxImageSide ?? DEFAULT_MAX_SIDE;
    this.capabilities = {
      vision: true,
      mimes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
      jsonMode: cfg.supportsJsonMode !== false,
      maxImageSide: maxSide,
      multiImage: true,
    };
  }

  isReady(): boolean {
    return Boolean(this.cfg.baseURL && this.cfg.model && this.cfg.apiKey);
  }

  unavailableReason(): string | undefined {
    if (!this.cfg.baseURL) return '未配置 baseURL';
    if (!this.cfg.model) return '未配置 model';
    if (!this.cfg.apiKey) return '未配置 apiKey';
    return undefined;
  }

  info(): ProviderInfo {
    const reason = this.unavailableReason();
    return {
      id: this.id,
      label: this.label,
      capabilities: this.capabilities,
      ready: reason === undefined,
      reason,
    };
  }

  /** 允许运行时改配置（热切换模型/网关） */
  reconfigure(patch: Partial<OpenAICompatConfig>): void {
    this.cfg = { ...this.cfg, ...patch };
  }

  private endpoint(): string {
    const base = this.cfg.baseURL.replace(/\/+$/, '');
    // 允许用户直接给到 /chat/completions
    if (/\/chat\/completions$/.test(base)) return base;
    return `${base}/chat/completions`;
  }

  async solve(req: AiSolveRequest): Promise<AiAnswer> {
    const started = Date.now();
    const reason = this.unavailableReason();
    if (reason) {
      throw new CaptchaError(ErrorCode.NoProvider, `Provider 未就绪：${reason}`, undefined, 503);
    }

    const userContent: Array<{ type: string; text?: string; image_url?: { url: string; detail?: string } }> = [];
    for (const img of req.images) {
      userContent.push({
        type: 'image_url',
        image_url: { url: `data:${img.mime};base64,${img.base64}`, detail: 'high' },
      });
    }
    userContent.push({ type: 'text', text: req.prompt });

    const messages: ChatMessage[] = [
      { role: 'system', content: req.system },
      { role: 'user', content: userContent },
    ];

    const body: Record<string, unknown> = {
      model: this.cfg.model,
      messages,
      temperature: req.temperature ?? 0,
      max_tokens: req.maxTokens ?? 512,
      stream: false,
    };
    if (this.capabilities.jsonMode && req.jsonSchema) {
      body.response_format = { type: 'json_object' };
    }

    const headers: Record<string, string> = {
      authorization: `Bearer ${this.cfg.apiKey}`,
      ...(this.cfg.organization ? { 'OpenAI-Organization': this.cfg.organization } : {}),
      ...(this.cfg.headers ?? {}),
    };

    const res = await postJsonWithRetry(this.endpoint(), body, headers, {
      maxRetries: this.cfg.maxRetries ?? 3,
      timeoutMs: req.timeoutMs ?? this.cfg.timeoutMs ?? 45000,
    });

    let parsed: unknown;
    try {
      parsed = JSON.parse(res.text);
    } catch {
      throw new CaptchaError(ErrorCode.ProviderParse, 'AI 返回不是合法 JSON', { body: res.text.slice(0, 600) }, 502);
    }

    const obj = parsed as {
      choices?: Array<{ message?: { content?: string | Array<{ text?: string }> } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
      model?: string;
      error?: { message?: string; type?: string };
    };

    if (obj.error) {
      throw new CaptchaError(
        ErrorCode.ProviderHttp,
        `AI 服务报错：${obj.error.message ?? obj.error.type ?? '未知'}`,
        obj.error,
        502,
      );
    }

    const msg = obj.choices?.[0]?.message?.content;
    let text = '';
    if (typeof msg === 'string') text = msg;
    else if (Array.isArray(msg)) text = msg.map((p) => p.text ?? '').join('');

    if (!text) {
      throw new CaptchaError(ErrorCode.ProviderParse, 'AI 返回内容为空', { body: res.text.slice(0, 600) }, 502);
    }

    const answer: AiAnswer = {
      text,
      model: obj.model ?? this.cfg.model,
      providerId: this.id,
      usage: {
        promptTokens: obj.usage?.prompt_tokens,
        completionTokens: obj.usage?.completion_tokens,
      },
      elapsedMs: Date.now() - started,
    };

    if (req.jsonSchema) {
      const j = extractJson(text);
      if (j !== undefined) answer.json = j;
    }
    return answer;
  }
}

/** 从环境变量构造（三端通用的默认路径） */
export function openAICompatFromEnv(env: Record<string, string | undefined> = readEnv()): OpenAICompatProvider | undefined {
  const baseURL = env.CAPTCHA_AI_BASE_URL ?? env.OPENAI_BASE_URL ?? '';
  const apiKey = env.CAPTCHA_AI_API_KEY ?? env.OPENAI_API_KEY ?? '';
  const model = env.CAPTCHA_AI_MODEL ?? env.OPENAI_MODEL ?? '';
  if (!baseURL || !apiKey || !model) return undefined;
  return new OpenAICompatProvider({
    baseURL,
    apiKey,
    model,
    organization: env.OPENAI_ORG,
    supportsJsonMode: env.CAPTCHA_AI_JSON_MODE !== '0',
    maxImageSide: env.CAPTCHA_AI_MAX_IMAGE_SIDE ? Number(env.CAPTCHA_AI_MAX_IMAGE_SIDE) : undefined,
  });
}

function readEnv(): Record<string, string | undefined> {
  const g = globalThis as { process?: { env?: Record<string, string | undefined> } };
  return g.process?.env ?? {};
}

export type { ImageMime };
