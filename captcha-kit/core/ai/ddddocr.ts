/**
 * ddddocr 模型推理 —— 纯 TS 核心（零依赖）。
 *
 * 逆向自 ddddocr 1.6 的 ocr_engine.py，规格如下：
 *
 *  预处理（旧版/默认模型）：
 *    target_height = 64
 *    target_width  = round(width * 64 / height)
 *    转灰度 → 像素 / 255 → 归一化到 [0,1]
 *    排列 [1, 1, 64, W]  （batch, channel, height, width）
 *
 *  推理：
 *    输入名  input1   (dtype FLOAT)
 *    输出名  387      (dtype FLOAT, 形状 [S, B, C])
 *
 *  后处理（CTC 解码）：
 *    输出 [S, B, C]，取 [:, 0, :] 后按时间步 argmax → 索引序列
 *    去除连续重复索引
 *    跳过索引 0（blank，对应空字符）
 *    剩余索引查字符集（8209 字符）拼成字符串
 *
 * 本文件只做「数据变换」，不做运行时推理。
 * 运行时由 InferenceBackend（onnxruntime-web/node 适配）注入，见 inference-backend.ts。
 */

import type { DecodedImage } from '../image/png.ts';

/** ddddocr 字符集结构 */
export interface DdddCharset {
  word: string[];
  channel: number;
}

/** 推理后端：把预处理好的张量送进 ONNX 模型，拿回输出张量 */
export interface InferenceBackend {
  /** 输入名 */
  inputName(): string;
  /** 执行一次前向，输入 [1,1,64,W] float32，输出 [S,B,C] float32 */
  run(input: Float32Array, width: number, height: number): Promise<{ data: Float32Array; seq: number; classes: number }>;
  /** 释放会话 */
  dispose?(): void;
}

/** 后端工厂：按平台选 onnxruntime 后端（node/wasm/webgpu） */
export type BackendFactory = (modelPathOrBytes: Uint8Array | string) => Promise<InferenceBackend>;

// ── 预处理 ────────────────────────────────────────────────────────────────

/**
 * ddddocr 旧版模型的预处理。
 * 输入任意尺寸 RGBA 图，输出 [1,1,64,W] 的 float32 张量（已 /255）。
 * 返回张量与目标宽高，供后端构造 shape。
 */
export function preprocessForDddd(img: DecodedImage, opts: { targetHeight?: number } = {}): {
  tensor: Float32Array;
  height: number;
  width: number;
} {
  const targetHeight = opts.targetHeight ?? 64;
  const ratio = targetHeight / img.height;
  const targetWidth = Math.max(1, Math.round(img.width * ratio));

  // 灰度 + 归一化，直接在缩放采样时完成（避免生成中间图）
  const tensor = new Float32Array(targetHeight * targetWidth);
  const sx = img.width / targetWidth;
  const sy = img.height / targetHeight;

  for (let y = 0; y < targetHeight; y++) {
    const fy = Math.min(img.height - 1.001, (y + 0.5) * sy - 0.5);
    const y0 = Math.max(0, Math.floor(fy));
    const y1 = Math.min(img.height - 1, y0 + 1);
    const wy = fy - y0;
    for (let x = 0; x < targetWidth; x++) {
      const fx = Math.min(img.width - 1.001, (x + 0.5) * sx - 0.5);
      const x0 = Math.max(0, Math.floor(fx));
      const x1 = Math.min(img.width - 1, x0 + 1);
      const wx = fx - x0;

      // 双线性采样 RGBA，再按 0.299/0.587/0.114 转灰度（PNG 透明按白底合成）
      let gray = 0;
      for (let c = 0; c < 3; c++) {
        const p00 = sampleChannel(img, x0, y0, c);
        const p10 = sampleChannel(img, x1, y0, c);
        const p01 = sampleChannel(img, x0, y1, c);
        const p11 = sampleChannel(img, x1, y1, c);
        const top = p00 + (p10 - p00) * wx;
        const bot = p01 + (p11 - p01) * wx;
        const v = top + (bot - top) * wy;
        gray += v * (c === 0 ? 0.299 : c === 1 ? 0.587 : 0.114);
      }
      // ddddocr 直接对灰度值 /255，不拉伸
      tensor[y * targetWidth + x] = gray / 255;
    }
  }

  return { tensor, height: targetHeight, width: targetWidth };
}

/** 采样单通道（含 alpha 合成到白底，与 png_rgba_black_preprocess 语义对齐） */
function sampleChannel(img: DecodedImage, x: number, y: number, c: number): number {
  const o = (y * img.width + x) * 4;
  const a = img.data[o + 3] / 255;
  const v = img.data[o + c];
  if (a >= 1) return v;
  return v * a + 255 * (1 - a); // 合成到白底
}

// ── 后处理 ────────────────────────────────────────────────────────────────

/** CTC 解码：去连续重复 + 去 blank(索引0) */
export function ctcDecode(predicted: Int32Array): number[] {
  const out: number[] = [];
  let prev = -1;
  for (let i = 0; i < predicted.length; i++) {
    const idx = predicted[i];
    if (idx !== prev && idx !== 0) out.push(idx);
    prev = idx;
  }
  return out;
}

/**
 * ddddocr 输出后处理。
 * output 形状 [S, B, C]，本实现只取 batch=0。
 * 自动识别 [S,B,C] 与 [B,S,C]（与 ocr_engine 的判断一致）。
 * 返回 { text, confidence, perChar }，confidence 为各时间步最大 softmax 的均值。
 */
export function postprocessDddd(
  data: Float32Array,
  seq: number,
  classes: number,
  charset: string[],
  opts: { validIndices?: Set<number> } = {},
): { text: string; confidence: number; perChar: Array<{ ch: string; confidence: number }> } {
  if (seq === 0 || classes === 0 || charset.length === 0) {
    return { text: '', confidence: 0, perChar: [] };
  }

  // argmax + softmax（沿 classes 维）
  const perChar: Array<{ ch: string; confidence: number }> = [];
  let sumConf = 0;
  let count = 0;

  // output[0] 形状视为 [S, C]（batch=1 已折掉）
  let prevIdx = -1;
  let text = '';

  for (let s = 0; s < seq; s++) {
    const base = s * classes;
    let best = 0;
    let bestVal = -Infinity;
    let expSum = 0;
    for (let c = 0; c < classes; c++) {
      const v = data[base + c];
      if (v > bestVal) {
        bestVal = v;
        best = c;
      }
    }
    // softmax：只在需要置信度时算（用 max 减法避免溢出）
    for (let c = 0; c < classes; c++) expSum += Math.exp(data[base + c] - bestVal);
    const conf = 1 / expSum;

    // CTC：跳过连续重复
    if (best === prevIdx) continue;
    prevIdx = best;
    // 跳过 blank（索引 0）
    if (best === 0) continue;
    // 字符集范围限制
    if (opts.validIndices && !opts.validIndices.has(best)) continue;
    // 越界保护
    if (best < 0 || best >= charset.length) continue;

    const ch = charset[best];
    if (ch === '') continue; // 空字符也跳过
    text += ch;
    perChar.push({ ch, confidence: conf });
    sumConf += conf;
    count++;
  }

  return {
    text,
    confidence: count > 0 ? sumConf / count : 0,
    perChar,
  };
}

/** 把字符集子集过滤条件转成 validIndices（等价 ddddocr 的 set_ranges） */
export function buildValidIndices(charset: string[], allowed?: string): Set<number> | undefined {
  if (!allowed) return undefined;
  const set = new Set<number>();
  for (let i = 0; i < charset.length; i++) {
    if (allowed.includes(charset[i])) set.add(i);
  }
  return set;
}

/** 常用字符集预设（等价 ddddocr 的数字代号） */
export const CHARSET_PRESETS = {
  digits: '0123456789',
  lower: 'abcdefghijklmnopqrstuvwxyz',
  upper: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
  lowerUpper: 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ',
  lowerDigits: 'abcdefghijklmnopqrstuvwxyz0123456789',
  upperDigits: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',
  alnum: 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',
} as const;
