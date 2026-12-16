/**
 * OnnxLocalProvider —— 把 ddddocr 本地模型包装成标准 AiProvider。
 *
 * 与远程 Provider 同接口，可直接插入 ProviderChain 降级链：
 *   OnnxLocalProvider（免费/离线/低延迟/隐私）
 *     → OpenAI 兼容（复杂图）
 *     → Anthropic（复杂图）
 *     → 纯算法兜底
 *
 * 关键点：
 *  - solve() 只做「拿图 → 预处理 → run 后端 → CTC 解码 → 字符集映射」
 *  - 后端注入式：core 不 import onnxruntime，由调用方传 ort 模块
 *  - capabilities.maxImageSide 设小值，让 Chain 在派发前自动降采样
 */

import type { AiAnswer, AiProvider, AiSolveRequest } from './provider.ts';
import type { AiCapabilities, ProviderInfo, ImageMime } from '../types.ts';
import { CaptchaError, ErrorCode } from '../errors.ts';
import {
  type DdddCharset,
  type InferenceBackend,
  type BackendFactory,
  preprocessForDddd,
  postprocessDddd,
  buildValidIndices,
  CHARSET_PRESETS,
} from './ddddocr.ts';

export interface OnnxLocalConfig {
  /** 模型来源：路径（Node）或字节（浏览器，需调用方读取） */
  model: string | Uint8Array;
  charset: DdddCharset;
  /** 后端工厂（见 inference-backend.ts） */
  createBackend: BackendFactory;
  /** 模型类型，用于 provider id 与路由 */
  variant?: 'old' | 'beta';
  maxImageSide?: number;
  label?: string;
}

export class OnnxLocalProvider implements AiProvider {
  readonly id: string;
  readonly label: string;
  readonly capabilities: AiCapabilities;
  private cfg: OnnxLocalConfig;
  private backend: InferenceBackend | undefined;
  private loading: Promise<InferenceBackend> | undefined;
  private validIndices: Set<number> | undefined;

  constructor(cfg: OnnxLocalConfig) {
    this.cfg = cfg;
    this.label = cfg.label ?? `ddddocr 本地模型${cfg.variant === 'beta' ? ' (beta)' : ''}`;
    this.id = `onnx-local:${cfg.variant ?? 'old'}`;
    const maxSide = cfg.maxImageSide ?? 512; // 本地模型处理小图，降采样可提速
    this.capabilities = {
      vision: true,
      mimes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
      jsonMode: false,
      maxImageSide: maxSide,
      multiImage: false,
    };
    // 预热：不阻塞构造
    void this.ensureBackend();
  }

  /** 懒加载后端（只加载一次，并发安全） */
  private async ensureBackend(): Promise<InferenceBackend> {
    if (this.backend) return this.backend;
    if (!this.loading) {
      this.loading = this.cfg.createBackend(this.cfg.model).then((b) => {
        this.backend = b;
        return b;
      });
    }
    return this.loading;
  }

  isReady(): boolean {
    return Boolean(this.cfg.model && this.cfg.charset?.word?.length && this.cfg.createBackend);
  }

  unavailableReason(): string | undefined {
    if (!this.cfg.model) return '未配置模型来源';
    if (!this.cfg.charset?.word?.length) return '未配置字符集';
    if (!this.cfg.createBackend) return '未配置推理后端';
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

  /** 限定字符集范围（等价 ddddocr 的 set_ranges） */
  restrictCharset(allowed: string): void {
    this.validIndices = buildValidIndices(this.cfg.charset.word, allowed);
  }

  /** 预设字符集（数字/字母） */
  restrictToPreset(preset: keyof typeof CHARSET_PRESETS): void {
    this.restrictCharset(CHARSET_PRESETS[preset]);
  }

  /** 解除字符集限制 */
  clearCharsetRestriction(): void {
    this.validIndices = undefined;
  }

  async solve(req: AiSolveRequest): Promise<AiAnswer> {
    const started = Date.now();
    const reason = this.unavailableReason();
    if (reason) {
      throw new CaptchaError(ErrorCode.NoProvider, `本地模型未就绪：${reason}`, undefined, 503);
    }

    // 本地模型只支持「单图 → 文字」，多图或需要 JSON 时让给远程 Provider
    if (req.images.length === 0) {
      throw new CaptchaError(ErrorCode.BadRequest, '本地模型需要图片输入', undefined, 400);
    }
    if (req.images.length > 1) {
      throw new CaptchaError(ErrorCode.BadRequest, '本地模型不支持多图，请交给远程 Provider', undefined, 400);
    }

    const img = req.images[0];
    // 本地模型输出纯文本，不能保证 JSON 结构
    if (req.jsonSchema) {
      throw new CaptchaError(ErrorCode.BadRequest, '本地模型不支持 JSON 结构化输出', undefined, 400);
    }

    let backend: InferenceBackend;
    try {
      backend = await this.ensureBackend();
    } catch (e) {
      throw new CaptchaError(
        ErrorCode.ProviderHttp,
        `本地模型后端加载失败：${(e as Error).message}`,
        undefined,
        503,
      );
    }

    // 预处理：从 base64 解出图 → [1,1,64,W] 张量
    let tensor: Float32Array;
    let height: number;
    let width: number;
    try {
      const bytes = decodeBase64(img.base64);
      const decoded = await decodeImage(bytes);
      const pre = preprocessForDddd(decoded, { targetHeight: 64 });
      tensor = pre.tensor;
      height = pre.height;
      width = pre.width;
    } catch (e) {
      throw new CaptchaError(ErrorCode.UnsupportedImage, `图片预处理失败：${(e as Error).message}`, undefined, 422);
    }

    // 推理
    let output: { data: Float32Array; seq: number; classes: number };
    try {
      output = await backend.run(tensor, width, height);
    } catch (e) {
      throw new CaptchaError(ErrorCode.ProviderHttp, `本地推理失败：${(e as Error).message}`, undefined, 502);
    }

    // 后处理：CTC 解码 + 字符集映射
    const result = postprocessDddd(
      output.data,
      output.seq,
      output.classes,
      this.cfg.charset.word,
      { validIndices: this.validIndices },
    );

    // 把文本结果包装成 AiAnswer，并尽力解析成 JSON（让上层无需感知来源差异）
    const answer: AiAnswer = {
      text: result.text,
      model: `ddddocr-${this.cfg.variant ?? 'old'}`,
      providerId: this.id,
      elapsedMs: Date.now() - started,
      usage: undefined,
    };

    // 若上层期望 JSON（如 {"text": "...", "confidence": 0.9}），包一层
    if (req.prompt.includes('"text"')) {
      answer.json = { text: result.text, confidence: result.confidence };
    }

    return answer;
  }
}

// ── 工具：base64 解码（三端通用） ──────────────────────────────────────────

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_LOOKUP: Int16Array = (() => {
  const t = new Int16Array(256).fill(-1);
  for (let i = 0; i < B64_ALPHABET.length; i++) t[B64_ALPHABET.charCodeAt(i)] = i;
  t['-'.charCodeAt(0)] = 62;
  t['_'.charCodeAt(0)] = 63;
  return t;
})();

export function decodeBase64(input: string): Uint8Array {
  let s = input.trim();
  const comma = s.indexOf(',');
  if (s.startsWith('data:') && comma >= 0) s = s.slice(comma + 1);
  s = s.replace(/[\s\r\n\t]/g, '').replace(/=+$/, '');
  const out = new Uint8Array((s.length * 3) >> 2);
  let o = 0;
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < s.length; i++) {
    const v = B64_LOOKUP[s.charCodeAt(i)];
    if (v < 0) continue;
    buffer = (buffer << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (buffer >> bits) & 0xff;
    }
  }
  return o === out.length ? out : out.subarray(0, o);
}

/** 图片解码：复用 core/image 的 decodeImage，避免重复实现 */
async function decodeImage(bytes: Uint8Array): Promise<import('../image/png.ts').DecodedImage> {
  const { decodeImage } = await import('../image/decode.ts');
  return decodeImage(bytes, { maxSide: 0 });
}

export type { ImageMime };
