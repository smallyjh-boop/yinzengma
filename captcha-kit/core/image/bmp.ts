/** BMP 解码 —— 纯 TS，支持 1/4/8/16/24/32bpp、BI_RGB 与 BI_BITFIELDS、自底向上/自顶向下 */
import type { DecodedImage } from './png.ts';

export function decodeBmp(bytes: Uint8Array): DecodedImage {
  const b = bytes;
  if (!(b[0] === 0x42 && b[1] === 0x4d)) throw new Error('不是 BMP：魔数不匹配');
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);

  const pixelOffset = dv.getUint32(10, true);
  const headerSize = dv.getUint32(14, true);
  let width: number;
  let height: number;
  let bpp: number;
  let compression = 0;
  let paletteCount = 0;

  if (headerSize === 12) {
    // BITMAPCOREHEADER
    width = dv.getUint16(18, true);
    height = dv.getUint16(20, true);
    bpp = dv.getUint16(24, true);
  } else {
    width = dv.getInt32(18, true);
    height = dv.getInt32(22, true);
    bpp = dv.getUint16(28, true);
    compression = dv.getUint32(30, true);
    paletteCount = dv.getUint32(46, true);
  }

  const topDown = height < 0;
  height = Math.abs(height);
  if (width <= 0 || height <= 0) throw new Error('BMP 尺寸非法');
  if (bpp !== 1 && bpp !== 4 && bpp !== 8 && bpp !== 16 && bpp !== 24 && bpp !== 32) {
    throw new Error(`不支持的 BMP 位深度: ${bpp}`);
  }

  const out = new Uint8Array(width * height * 4);
  const rowBytes = Math.floor((bpp * width + 31) / 32) * 4;

  // 调色板
  let palette: Uint8Array | undefined;
  if (bpp <= 8) {
    const entrySize = headerSize === 12 ? 3 : 4;
    const count = paletteCount || 1 << bpp;
    const palStart = 14 + headerSize;
    palette = new Uint8Array(count * 3);
    for (let i = 0; i < count; i++) {
      const s = palStart + i * entrySize;
      if (s + 2 >= b.length) break;
      palette[i * 3] = b[s + 2]; // R
      palette[i * 3 + 1] = b[s + 1]; // G
      palette[i * 3 + 2] = b[s]; // B
    }
  }

  // 16/32bpp 的掩码
  let rMask = 0x7c00;
  let gMask = 0x03e0;
  let bMask = 0x001f;
  let aMask = 0;
  if (compression === 3 || compression === 6) {
    const mo = 14 + headerSize;
    rMask = dv.getUint32(mo, true);
    gMask = dv.getUint32(mo + 4, true);
    bMask = dv.getUint32(mo + 8, true);
    if (compression === 6 && mo + 12 + 4 <= b.length) aMask = dv.getUint32(mo + 12, true);
  } else if (bpp === 32) {
    rMask = 0x00ff0000;
    gMask = 0x0000ff00;
    bMask = 0x000000ff;
    aMask = 0xff000000;
  }

  const maskInfo = (mask: number): { shift: number; max: number } => {
    if (mask === 0) return { shift: 0, max: 0 };
    let shift = 0;
    while (((mask >> shift) & 1) === 0) shift++;
    const max = mask >>> shift;
    return { shift, max };
  };
  const ri = maskInfo(rMask);
  const gi = maskInfo(gMask);
  const bi = maskInfo(bMask);
  const ai = maskInfo(aMask);

  const pick = (v: number, m: { shift: number; max: number }): number => {
    if (m.max === 0) return 255;
    return Math.round((((v & (m.max << m.shift)) >>> m.shift) * 255) / m.max);
  };

  let hasAlpha = false;

  for (let y = 0; y < height; y++) {
    const srcY = topDown ? y : height - 1 - y;
    const rowStart = pixelOffset + srcY * rowBytes;
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      if (bpp === 1 || bpp === 4 || bpp === 8) {
        let idx: number;
        if (bpp === 8) idx = b[rowStart + x];
        else if (bpp === 4) {
          const byte = b[rowStart + (x >> 1)];
          idx = x & 1 ? byte & 15 : byte >> 4;
        } else {
          const byte = b[rowStart + (x >> 3)];
          idx = (byte >> (7 - (x & 7))) & 1;
        }
        const p = palette ?? new Uint8Array(768);
        const pi = Math.min(idx, ((p.length / 3) | 0) - 1) * 3;
        out[o] = p[pi] ?? 0;
        out[o + 1] = p[pi + 1] ?? 0;
        out[o + 2] = p[pi + 2] ?? 0;
        out[o + 3] = 255;
      } else if (bpp === 16) {
        const v = b[rowStart + x * 2] | (b[rowStart + x * 2 + 1] << 8);
        out[o] = pick(v, ri);
        out[o + 1] = pick(v, gi);
        out[o + 2] = pick(v, bi);
        out[o + 3] = 255;
      } else if (bpp === 24) {
        const s = rowStart + x * 3;
        out[o] = b[s + 2];
        out[o + 1] = b[s + 1];
        out[o + 2] = b[s];
        out[o + 3] = 255;
      } else {
        const s = rowStart + x * 4;
        const v = b[s] | (b[s + 1] << 8) | (b[s + 2] << 16) | (b[s + 3] << 24);
        out[o] = pick(v >>> 0, ri);
        out[o + 1] = pick(v >>> 0, gi);
        out[o + 2] = pick(v >>> 0, bi);
        const a = ai.max ? pick(v >>> 0, ai) : 255;
        out[o + 3] = a;
        if (a !== 255) hasAlpha = true;
      }
    }
  }

  return { width, height, data: out, hasAlpha };
}
