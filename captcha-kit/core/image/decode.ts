/**
 * 图像解码分发 + 基础几何操作（缩放/裁切/合成/灰度）。
 * 所有函数纯 TS，桌面/Web/App 三端共用。
 */

import { b64ToBytes, bytesToB64, sniffMime } from '../util/bytes.ts';
import { decodePng, encodePng } from './png.ts';
import type { DecodedImage } from './png.ts';
import { decodeJpeg } from './jpeg.ts';
import { decodeBmp } from './bmp.ts';
import { decodeGif } from './gif.ts';

export type { DecodedImage } from './png.ts';

export interface DecodeOptions {
  /** 目标最大边长，超出的等比缩小（0 = 不缩放） */
  maxSide?: number;
}

export async function decodeImage(bytes: Uint8Array, opts: DecodeOptions = {}): Promise<DecodedImage> {
  const mime = sniffMime(bytes);
  let img: DecodedImage;
  switch (mime) {
    case 'image/png':
      img = await decodePng(bytes);
      break;
    case 'image/jpeg':
      img = await decodeJpeg(bytes);
      break;
    case 'image/bmp':
      img = decodeBmp(bytes);
      break;
    case 'image/gif':
      img = decodeGif(bytes);
      break;
    default:
      throw new Error(`无法识别的图像格式（魔数=${mime ?? '未知'}）`);
  }
  const maxSide = opts.maxSide ?? 0;
  if (maxSide > 0) {
    const longest = Math.max(img.width, img.height);
    if (longest > maxSide) {
      const scale = maxSide / longest;
      img = resize(img, Math.max(1, Math.round(img.width * scale)), Math.max(1, Math.round(img.height * scale)));
    }
  }
  return img;
}

export async function decodeImageB64(
  base64: string,
  opts: DecodeOptions = {},
): Promise<DecodedImage> {
  return decodeImage(b64ToBytes(base64), opts);
}

export async function toPngB64(img: DecodedImage): Promise<string> {
  const png = await encodePng(img.data, img.width, img.height, { alpha: img.hasAlpha });
  return bytesToB64(png);
}

/** 双线性重采样缩放 */
export function resize(img: DecodedImage, w: number, h: number): DecodedImage {
  if (w === img.width && h === img.height) return img;
  const out = new Uint8Array(w * h * 4);
  const sx = img.width / w;
  const sy = img.height / h;
  for (let y = 0; y < h; y++) {
    const fy = Math.min(img.height - 1.001, (y + 0.5) * sy - 0.5);
    const y0 = Math.max(0, Math.floor(fy));
    const y1 = Math.min(img.height - 1, y0 + 1);
    const wy = fy - y0;
    for (let x = 0; x < w; x++) {
      const fx = Math.min(img.width - 1.001, (x + 0.5) * sx - 0.5);
      const x0 = Math.max(0, Math.floor(fx));
      const x1 = Math.min(img.width - 1, x0 + 1);
      const wx = fx - x0;
      const o = (y * w + x) * 4;
      for (let c = 0; c < 4; c++) {
        const p00 = img.data[(y0 * img.width + x0) * 4 + c];
        const p10 = img.data[(y0 * img.width + x1) * 4 + c];
        const p01 = img.data[(y1 * img.width + x0) * 4 + c];
        const p11 = img.data[(y1 * img.width + x1) * 4 + c];
        const top = p00 + (p10 - p00) * wx;
        const bot = p01 + (p11 - p01) * wx;
        out[o + c] = Math.round(top + (bot - top) * wy);
      }
    }
  }
  return { width: w, height: h, data: out, hasAlpha: img.hasAlpha };
}

/** 最近邻放大（用于把二值图放大给人看） */
export function resizeNearest(img: DecodedImage, w: number, h: number): DecodedImage {
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const sy = Math.min(img.height - 1, Math.floor((y * img.height) / h));
    for (let x = 0; x < w; x++) {
      const sx = Math.min(img.width - 1, Math.floor((x * img.width) / w));
      const s = (sy * img.width + sx) * 4;
      const o = (y * w + x) * 4;
      out[o] = img.data[s];
      out[o + 1] = img.data[s + 1];
      out[o + 2] = img.data[s + 2];
      out[o + 3] = img.data[s + 3];
    }
  }
  return { width: w, height: h, data: out, hasAlpha: img.hasAlpha };
}

export function crop(img: DecodedImage, x: number, y: number, w: number, h: number): DecodedImage {
  const sx = Math.max(0, Math.min(img.width - 1, Math.round(x)));
  const sy = Math.max(0, Math.min(img.height - 1, Math.round(y)));
  const sw = Math.max(1, Math.min(img.width - sx, Math.round(w)));
  const sh = Math.max(1, Math.min(img.height - sy, Math.round(h)));
  const out = new Uint8Array(sw * sh * 4);
  for (let r = 0; r < sh; r++) {
    const src = ((sy + r) * img.width + sx) * 4;
    out.set(img.data.subarray(src, src + sw * 4), r * sw * 4);
  }
  return { width: sw, height: sh, data: out, hasAlpha: img.hasAlpha };
}

/** 把 src 叠加到 base 的 (x,y) 处，按 alpha 混合 */
export function blendAt(base: DecodedImage, src: DecodedImage, x: number, y: number): DecodedImage {
  const out = base.data.slice();
  for (let r = 0; r < src.height; r++) {
    const dy = y + r;
    if (dy < 0 || dy >= base.height) continue;
    for (let c = 0; c < src.width; c++) {
      const dx = x + c;
      if (dx < 0 || dx >= base.width) continue;
      const s = (r * src.width + c) * 4;
      const d = (dy * base.width + dx) * 4;
      const a = src.data[s + 3] / 255;
      if (a === 0) continue;
      out[d] = Math.round(src.data[s] * a + out[d] * (1 - a));
      out[d + 1] = Math.round(src.data[s + 1] * a + out[d + 1] * (1 - a));
      out[d + 2] = Math.round(src.data[s + 2] * a + out[d + 2] * (1 - a));
      out[d + 3] = Math.max(out[d + 3], src.data[s + 3]);
    }
  }
  return { width: base.width, height: base.height, data: out, hasAlpha: true };
}

/** 从 RGBA 提取亮度平面（0~255），带 alpha 合成到白底 */
export function toGray(img: DecodedImage, whiteBackground = true): Uint8Array {
  const n = img.width * img.height;
  const g = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const a = img.data[o + 3] / 255;
    let r = img.data[o];
    let gg = img.data[o + 1];
    let b = img.data[o + 2];
    if (a < 1 && whiteBackground) {
      r = Math.round(r * a + 255 * (1 - a));
      gg = Math.round(gg * a + 255 * (1 - a));
      b = Math.round(b * a + 255 * (1 - a));
    }
    g[i] = Math.round(0.299 * r + 0.587 * gg + 0.114 * b);
  }
  return g;
}

/** 灰度数组 → RGBA 图（用于 debug 输出） */
export function grayToImage(gray: Uint8Array, w: number, h: number): DecodedImage {
  const out = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const v = gray[i];
    const o = i * 4;
    out[o] = v;
    out[o + 1] = v;
    out[o + 2] = v;
    out[o + 3] = 255;
  }
  return { width: w, height: h, data: out, hasAlpha: false };
}

/** 二值掩码（0/1）→ 黑白图 */
export function maskToImage(mask: Uint8Array, w: number, h: number): DecodedImage {
  const out = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const v = mask[i] ? 0 : 255;
    const o = i * 4;
    out[o] = v;
    out[o + 1] = v;
    out[o + 2] = v;
    out[o + 3] = 255;
  }
  return { width: w, height: h, data: out, hasAlpha: false };
}

/** 旋转 90° 的整数倍，仅用于校正 */
export function rotate90(img: DecodedImage, turns: number): DecodedImage {
  const t = ((turns % 4) + 4) % 4;
  if (t === 0) return img;
  if (t === 2) {
    const out = new Uint8Array(img.data.length);
    const n = img.width * img.height;
    for (let i = 0; i < n; i++) {
      const s = (n - 1 - i) * 4;
      out.set(img.data.subarray(s, s + 4), i * 4);
    }
    return { width: img.width, height: img.height, data: out, hasAlpha: img.hasAlpha };
  }
  const w = img.height;
  const h = img.width;
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < img.height; y++) {
    for (let x = 0; x < img.width; x++) {
      const s = (y * img.width + x) * 4;
      const dx = t === 1 ? img.height - 1 - y : y;
      const dy = t === 1 ? x : img.width - 1 - x;
      const d = (dy * w + dx) * 4;
      out[d] = img.data[s];
      out[d + 1] = img.data[s + 1];
      out[d + 2] = img.data[s + 2];
      out[d + 3] = img.data[s + 3];
    }
  }
  return { width: w, height: h, data: out, hasAlpha: img.hasAlpha };
}

/** 任意角度旋转（双线性），用于旋转类验证码的角度搜索 */
export function rotate(img: DecodedImage, degrees: number): DecodedImage {
  const rad = (degrees * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const w = img.width;
  const h = img.height;
  const cx = (w - 1) / 2;
  const cy = (h - 1) / 2;
  const out = new Uint8Array(w * h * 4);
  const src = img.data;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      // 反向映射
      const dx = x - cx;
      const dy = y - cy;
      const sx = cos * dx + sin * dy + cx;
      const sy = -sin * dx + cos * dy + cy;
      const o = (y * w + x) * 4;
      if (sx < 0 || sy < 0 || sx > w - 1 || sy > h - 1) {
        out[o + 3] = 0;
        continue;
      }
      const x0 = Math.floor(sx);
      const y0 = Math.floor(sy);
      const x1 = Math.min(w - 1, x0 + 1);
      const y1 = Math.min(h - 1, y0 + 1);
      const wx = sx - x0;
      const wy = sy - y0;
      for (let c = 0; c < 4; c++) {
        const p00 = src[(y0 * w + x0) * 4 + c];
        const p10 = src[(y0 * w + x1) * 4 + c];
        const p01 = src[(y1 * w + x0) * 4 + c];
        const p11 = src[(y1 * w + x1) * 4 + c];
        const top = p00 + (p10 - p00) * wx;
        const bot = p01 + (p11 - p01) * wx;
        out[o + c] = Math.round(top + (bot - top) * wy);
      }
    }
  }
  return { width: w, height: h, data: out, hasAlpha: img.hasAlpha };
}
