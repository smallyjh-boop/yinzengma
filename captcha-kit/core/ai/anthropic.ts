/**
 * Anthropic Provider —— /v1/messages 协议。
 *
 * 差异点（与 OpenAI 兼容相比）：
 *  - 图片走 content block：{type:'image', source:{type:'base64', media_type, data}}
 *  - system 是顶层字段，不在 messages 里
 *  - max_tokens 必填
 *  - 鉴权头是 x-api-key + anthropic-version
 *  - 支持 prefill（assistant 预填）强制 JSON 起手，提高解析成功率
 */

import type { AiCapabilities, ImageMime, ProviderInfo } from '../types.ts';
import type { AiAnswer, AiProvider, AiSolveRequest } from './provider.ts';
import { extractJson, postJsonWithRetry } from './provider.ts';
import { CaptchaError, ErrorCode } from '../errors.ts';

export interface AnthropicConfig {
  baseURL: string;
  apiKey: string;
  model: string;
  /** 默认 2023-06-01；新版本可用 2024-06-01 等 */
  anthropicVersion?: string;
  maxRetries?: number;
  timeoutMs?: number;
  maxImageSide?: number;
  label?: string;
  /**
   * 是否用 assistant 预填 "{" 强制模型进入 JSON 输出。
   * 对 Claude 系列显著提高纯 JSON 成功率，但会少一个 token 的解析边界。
   */
  prefillJson?: boolean;
}

type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } };

const ANTHROPIC_SUPPORTED_MIMES: ImageMime[] = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];

export class AnthropicProvider implements AiProvider {
  readonly id: string;
  readonly label: string;
  readonly capabilities: AiCapabilities;
  private cfg: AnthropicConfig;

  constructor(cfg: AnthropicConfig) {
    this.cfg = { ...cfg };
    this.label = cfg.label ?? 'Anthropic';
    this.id = `anthropic:${cfg.model}`;
    this.capabilities = {
      vision: true,
      mimes: ANTHROPIC_SUPPORTED_MIMES,
      // Anthropic 没有严格的 json_object 模式，靠提示词 + prefill
      jsonMode: false,
      maxImageSide: cfg.maxImageSide ?? 1568,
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

  reconfigure(patch: Partial<AnthropicConfig>): void {
    this.cfg = { ...this.cfg, ...patch };
  }

  private endpoint(): string {
    const base = this.cfg.baseURL.replace(/\/+$/, '');
    if (/\/messages$/.test(base)) return base;
    return `${base}/messages`;
  }

  async solve(req: AiSolveRequest): Promise<AiAnswer> {
    const started = Date.now();
    const reason = this.unavailableReason();
    if (reason) {
      throw new CaptchaError(ErrorCode.NoProvider, `Provider 未就绪：${reason}`, undefined, 503);
    }

    // Anthropic 要求图片在前、文字在后更稳定
    const content: ContentBlock[] = [];
    for (const img of req.images) {
      const mime = ANTHROPIC_SUPPORTED_MIMES.includes(img.mime) ? img.mime : 'image/png';
      content.push({ type: 'image', source: { type: 'base64', media_type: mime, data: img.base64 } });
    }
    content.push({ type: 'text', text: req.prompt });

    const wantJson = Boolean(req.jsonSchema);
    const prefill = wantJson && this.cfg.prefillJson !== false;

    const messages: Array<{ role: 'user' | 'assistant'; content: unknown }> = [
      { role: 'user', content },
    ];
    if (prefill) messages.push({ role: 'assistant', content: '{"' });

    const body: Record<string, unknown> = {
      model: this.cfg.model,
      max_tokens: req.maxTokens ?? 512,
      temperature: req.temperature ?? 0,
      system: req.system,
      messages,
    };
    if (req.jsonSchema) {
      // 结构化输出：用工具描述约束（新版 API 支持），失败则退回纯提示词
      body.tools = [
        {
          name: 'submit_answer',
          description: '提交验证码识别结果，必须严格符合输入 schema',
          input_schema: {
            type: 'object',
            properties: {
              result: { type: 'object', description: req.jsonSchema },
            },
            required: ['result'],
          },
        },
      ];
      body.tool_choice = { type: 'tool', name: 'submit_answer' };
    }

    const headers: Record<string, string> = {
      'x-api-key': this.cfg.apiKey,
      'anthropic-version': this.cfg.anthropicVersion ?? '2023-06-01',
    };

    const res = await postJsonWithRetry(this.endpoint(), body, headers, {
      maxRetries: this.cfg.maxRetries ?? 3,
      timeoutMs: req.timeoutMs ?? this.cfg.timeoutMs ?? 45000,
    });

    let parsed: unknown;
    try {
      parsed = JSON.parse(res.text);
    } catch {
      throw new CaptchaError(ErrorCode.ProviderParse, 'Anthropic 返回不是合法 JSON', { body: res.text.slice(0, 600) }, 502);
    }

    const obj = parsed as {
      content?: Array<{ type: string; text?: string; input?: unknown }>;
      usage?: { input_tokens?: number; output_tokens?: number };
      model?: string;
      error?: { message?: string; type?: string };
      stop_reason?: string;
    };

    if (obj.error) {
      throw new CaptchaError(
        ErrorCode.ProviderHttp,
        `Anthropic 报错：${obj.error.message ?? obj.error.type ?? '未知'}`,
        obj.error,
        502,
      );
    }

    const blocks = obj.content ?? [];
    let text = '';
    let toolInput: unknown;
    for (const b of blocks) {
      if (b.type === 'text' && b.text) text += b.text;
      if (b.type === 'tool_use' && b.input) toolInput = b.input;
    }
    if (prefill && text.startsWith('"')) text = '{"' + text.slice(1);

    const answer: AiAnswer = {
      text: text || JSON.stringify(toolInput ?? {}),
      model: obj.model ?? this.cfg.model,
      providerId: this.id,
      usage: {
        promptTokens: obj.usage?.input_tokens,
        completionTokens: obj.usage?.output_tokens,
      },
      elapsedMs: Date.now() - started,
    };

    if (toolInput) {
      const t = toolInput as { result?: unknown };
      answer.json = t.result ?? t;
    } else if (req.jsonSchema) {
      const j = extractJson(answer.text);
      if (j !== undefined) answer.json = j;
    }

    return answer;
  }
}

export function anthropicFromEnv(env: Record<string, string | undefined> = readEnv()): AnthropicProvider | undefined {
  const apiKey = env.CAPTCHA_ANTHROPIC_API_KEY ?? env.ANTHROPIC_API_KEY ?? '';
  const model = env.CAPTCHA_ANTHROPIC_MODEL ?? env.ANTHROPIC_MODEL ?? '';
  const baseURL = env.CAPTCHA_ANTHROPIC_BASE_URL ?? env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com/v1';
  if (!apiKey || !model) return undefined;
  return new AnthropicProvider({
    baseURL,
    apiKey,
    model,
    anthropicVersion: env.ANTHROPIC_VERSION,
    prefillJson: env.CAPTCHA_ANTHROPIC_PREFILL !== '0',
  });
}

function readEnv(): Record<string, string | undefined> {
  const g = globalThis as { process?: { env?: Record<string, string | undefined> } };
  return g.process?.env ?? {};
}
