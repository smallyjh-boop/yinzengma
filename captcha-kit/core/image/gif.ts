/** GIF 解码 —— 纯 TS，支持 87a/89a、多帧取首帧、LZW、透明色、局部调色板 */

import type { DecodedImage } from './png.ts';

function lzwDecode(
  minCodeSize: number,
  data: Uint8Array,
  pixelCount: number,
): Uint8Array {
  const clearCode = 1 << minCodeSize;
  const eoiCode = clearCode + 1;
  const out = new Uint8Array(pixelCount);
  let outPos = 0;

  // 字典：最多 4096 项，每项用「前缀 + 字节」表示
  const prefix = new Int32Array(4096);
  const suffix = new Uint8Array(4096);
  const firstByte = new Uint8Array(4096);
  const length = new Int32Array(4096);

  const reset = (): void => {
    for (let i = 0; i < clearCode; i++) {
      prefix[i] = -1;
      suffix[i] = i;
      firstByte[i] = i;
      length[i] = 1;
    }
  };

  reset();
  let dictSize = eoiCode + 1;
  let nextCode = dictSize;
  let prevCode = -1;
  let bitBuf = 0;
  let bitCnt = 0;
  let pos = 0;
  let codeSize = minCodeSize + 1;

  const readCode = (): number => {
    while (bitCnt < codeSize) {
      if (pos >= data.length) return eoiCode;
      bitBuf |= data[pos++] << bitCnt;
      bitCnt += 8;
    }
    const code = bitBuf & ((1 << codeSize) - 1);
    bitBuf >>>= codeSize;
    bitCnt -= codeSize;
    return code;
  };

  // 串输出：从 code 反向找
  const tmp = new Uint8Array(4096);
  const emit = (code: number): void => {
    let n = 0;
    let c = code;
    while (c !== -1 && n < 4096) {
      tmp[n++] = suffix[c];
      c = prefix[c];
    }
    for (let i = n - 1; i >= 0 && outPos < pixelCount; i--) {
      out[outPos++] = tmp[i];
    }
  };

  while (outPos < pixelCount) {
    const code = readCode();
    if (code === eoiCode) break;
    if (code === clearCode) {
      reset();
      dictSize = eoiCode + 1;
      nextCode = dictSize;
      codeSize = minCodeSize + 1;
      prevCode = -1;
      continue;
    }

    if (prevCode === -1) {
      if (code < dictSize) {
        emit(code);
        prevCode = code;
      }
      continue;
    }

    let codeToEmit: number;
    if (code < nextCode) {
      codeToEmit = code;
    } else {
      // KwKwK 情形
      codeToEmit = nextCode;
      if (nextCode < 4096) {
        prefix[nextCode] = prevCode;
        suffix[nextCode] = firstByte[prevCode];
        firstByte[nextCode] = firstByte[prevCode];
        length[nextCode] = length[prevCode] + 1;
      }
    }

    emit(codeToEmit);

    if (nextCode < 4096) {
      prefix[nextCode] = prevCode;
      suffix[nextCode] = firstByte[codeToEmit];
      firstByte[nextCode] = firstByte[prevCode];
      length[nextCode] = length[prevCode] + 1;
      nextCode++;
      dictSize = nextCode;
      if (nextCode === 1 << codeSize && codeSize < 12) codeSize++;
    }
    prevCode = codeToEmit;
  }

  return out;
}

export function decodeGif(bytes: Uint8Array): DecodedImage {
  const b = bytes;
  if (!(b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46)) throw new Error('不是 GIF');
  const width = b[6] | (b[7] << 8);
  const height = b[8] | (b[9] << 8);
  const packed = b[10];
  const gctSize = 2 << (packed & 7);
  const hasGct = (packed & 0x80) !== 0;
  let p = 13;

  let gct: Uint8Array | undefined;
  if (hasGct) {
    gct = b.slice(p, p + gctSize * 3);
    p += gctSize * 3;
  }

  const out = new Uint8Array(width * height * 4);
  // 默认全透明（GIF 首帧未覆盖区域）
  let hasAlpha = false;

  const skipSubBlocks = (): void => {
    while (p < b.length) {
      const n = b[p++];
      if (n === 0) return;
      p += n;
    }
  };

  /** 图形控制扩展给出的透明色索引，-1 表示无 */
  let transparentIndex = -1;

  while (p < b.length) {
    const block = b[p++];
    if (block === 0x3b) break; // trailer
    if (block === 0x21) {
      const label = b[p++];
      if (label === 0xf9) {
        const size = b[p];
        const flags = b[p + 1];
        const tidx = b[p + 3];
        p += 1 + size;
        p += 1; // block terminator
        transparentIndex = flags & 1 ? tidx : -1;
      } else {
        skipSubBlocks();
      }
      continue;
    }
    if (block === 0x2c) {
      // Image descriptor
      const left = b[p] | (b[p + 1] << 8);
      const top = b[p + 2] | (b[p + 3] << 8);
      const iw = b[p + 4] | (b[p + 5] << 8);
      const ih = b[p + 6] | (b[p + 7] << 8);
      const ipacked = b[p + 8];
      p += 9;
      let palette = gct;
      if (ipacked & 0x80) {
        const lctSize = 2 << (ipacked & 7);
        palette = b.slice(p, p + lctSize * 3);
        p += lctSize * 3;
      }
      const interlaced = (ipacked & 0x40) !== 0;
      const minCodeSize = b[p++];
      const parts: Uint8Array[] = [];
      while (p < b.length) {
        const n = b[p++];
        if (n === 0) break;
        parts.push(b.subarray(p, p + n));
        p += n;
      }
      let total = 0;
      for (const x of parts) total += x.length;
      const lzwData = new Uint8Array(total);
      let o = 0;
      for (const x of parts) {
        lzwData.set(x, o);
        o += x.length;
      }

      const idx = lzwDecode(minCodeSize, lzwData, iw * ih);
      const trans = transparentIndex;
      const pal = palette ?? new Uint8Array(768);

      const rowOrder: number[] = [];
      if (interlaced) {
        const passes = [
          { start: 0, step: 8 },
          { start: 4, step: 8 },
          { start: 2, step: 4 },
          { start: 1, step: 2 },
        ];
        for (const ps of passes) {
          for (let y = ps.start; y < ih; y += ps.step) rowOrder.push(y);
        }
      } else {
        for (let y = 0; y < ih; y++) rowOrder.push(y);
      }

      for (let r = 0; r < rowOrder.length; r++) {
        const y = rowOrder[r];
        const dy = top + y;
        if (dy < 0 || dy >= height) continue;
        for (let x = 0; x < iw; x++) {
          const dx = left + x;
          if (dx < 0 || dx >= width) continue;
          const ci = idx[r * iw + x];
          const dof = (dy * width + dx) * 4;
          if (ci === trans) {
            continue; // 保持透明
          }
          const pi = Math.min(ci, ((pal.length / 3) | 0) - 1) * 3;
          out[dof] = pal[pi] ?? 0;
          out[dof + 1] = pal[pi + 1] ?? 0;
          out[dof + 2] = pal[pi + 2] ?? 0;
          out[dof + 3] = 255;
        }
      }
      // 首帧即返回
      break;
    }
    // 未知块，尝试跳过
    skipSubBlocks();
  }

  // 检查是否有未填充像素 → alpha
  for (let i = 3; i < out.length; i += 4) {
    if (out[i] !== 255) {
      hasAlpha = true;
      break;
    }
  }

  return { width, height, data: out, hasAlpha };
}
