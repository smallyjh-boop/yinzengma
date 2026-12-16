/**
 * PNG 编解码 —— 纯 TypeScript，零依赖。
 *
 * 解码：zlib inflate 走内置 DecompressionStream('deflate')（Node18+/现代浏览器均可用）。
 * 支持：bit depth 1/2/4/8/16，color type 0/2/3/4/6，Adam7 隔行，tRNS 透明。
 * 输出统一为 RGBA8。
 *
 * 编码：8bit RGBA/RGB + filter 0，用于中间图落盘与 fixture 生成。
 * 注意：压缩是异步的（CompressionStream 基于流）。
 */

import { concatBytes } from '../util/bytes.ts';

export interface DecodedImage {
  width: number;
  height: number;
  /** RGBA，长度 = width*height*4 */
  data: Uint8Array;
  hasAlpha: boolean;
}

type InflateFormat = 'deflate' | 'deflate-raw' | 'gzip';

/** 用内置流式 API 解压；浏览器与 Node 通用 */
export async function inflate(bytes: Uint8Array, format: InflateFormat = 'deflate'): Promise<Uint8Array> {
  const Ctor = (globalThis as { DecompressionStream?: new (f: string) => unknown }).DecompressionStream;
  if (!Ctor) throw new Error('DecompressionStream 不可用：当前运行时缺少 zlib 支持');
  const ds = new Ctor(format) as { writable: WritableStream; readable: ReadableStream };
  const writer = ds.writable.getWriter();
  // 不 await write 会与 close 竞争，必须按序
  const writePromise = (async () => {
    await writer.write(bytes as unknown as BufferSource);
    await writer.close();
  })();
  const readPromise = new Response(ds.readable as unknown as ReadableStream<Uint8Array>).arrayBuffer();
  await writePromise;
  return new Uint8Array(await readPromise);
}

export async function deflate(bytes: Uint8Array, format: InflateFormat = 'deflate'): Promise<Uint8Array> {
  const Ctor = (globalThis as { CompressionStream?: new (f: string) => unknown }).CompressionStream;
  if (!Ctor) throw new Error('CompressionStream 不可用');
  const cs = new Ctor(format) as { writable: WritableStream; readable: ReadableStream };
  const writer = cs.writable.getWriter();
  const writePromise = (async () => {
    await writer.write(bytes as unknown as BufferSource);
    await writer.close();
  })();
  const readPromise = new Response(cs.readable as unknown as ReadableStream<Uint8Array>).arrayBuffer();
  await writePromise;
  return new Uint8Array(await readPromise);
}

function u32(b: Uint8Array, o: number): number {
  return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}

function u16(b: Uint8Array, o: number): number {
  return (b[o] << 8) | b[o + 1];
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

interface PngHeader {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  interlace: number;
  palette?: Uint8Array; // RGB triplets
  paletteAlpha?: Uint8Array;
}

const CRC_TABLE: Uint32Array = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** 采样单通道像素值（按 bitDepth 展开到 0~255） */
function sampleGray(
  raw: Uint8Array,
  rowStart: number,
  x: number,
  bitDepth: number,
): number {
  if (bitDepth === 8) return raw[rowStart + x];
  if (bitDepth === 16) return raw[rowStart + x * 2];
  const perByte = 8 / bitDepth;
  const byte = raw[rowStart + Math.floor(x / perByte)];
  const shift = 8 - bitDepth * ((x % perByte) + 1);
  const v = (byte >> shift) & ((1 << bitDepth) - 1);
  // 扩展到 0~255
  return Math.round((v * 255) / ((1 << bitDepth) - 1));
}

/** 采样调色板索引（原始值，不缩放） */
function sampleIndex(
  raw: Uint8Array,
  rowStart: number,
  x: number,
  bitDepth: number,
): number {
  if (bitDepth === 8) return raw[rowStart + x];
  if (bitDepth === 16) return raw[rowStart + x * 2];
  const perByte = 8 / bitDepth;
  const byte = raw[rowStart + Math.floor(x / perByte)];
  const shift = 8 - bitDepth * ((x % perByte) + 1);
  return (byte >> shift) & ((1 << bitDepth) - 1);
}

function channelsOf(colorType: number): number {
  switch (colorType) {
    case 0:
      return 1;
    case 2:
      return 3;
    case 3:
      return 1;
    case 4:
      return 2;
    case 6:
      return 4;
    default:
      throw new Error(`不支持的 PNG colorType=${colorType}`);
  }
}

export async function decodePng(bytes: Uint8Array): Promise<DecodedImage> {
  if (!(bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47)) {
    throw new Error('不是 PNG：魔数不匹配');
  }
  let off = 8;
  let header: PngHeader | undefined;
  const idatParts: Uint8Array[] = [];
  let sawIend = false;

  while (off + 8 <= bytes.length) {
    const len = u32(bytes, off);
    const type = String.fromCharCode(bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7]);
    const dataStart = off + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > bytes.length) break;
    const data = bytes.subarray(dataStart, dataEnd);

    if (type === 'IHDR') {
      header = {
        width: u32(data, 0),
        height: u32(data, 4),
        bitDepth: data[8],
        colorType: data[9],
        interlace: data[12],
      };
    } else if (type === 'PLTE') {
      if (header) header.palette = data.slice();
    } else if (type === 'tRNS') {
      if (header) header.paletteAlpha = data.slice();
    } else if (type === 'IDAT') {
      idatParts.push(data.slice());
    } else if (type === 'IEND') {
      sawIend = true;
      break;
    }
    off = dataEnd + 4; // 跳过 CRC
  }

  if (!header) throw new Error('PNG 缺少 IHDR');
  const { width, height, bitDepth, colorType, interlace, palette, paletteAlpha } = header;

  const compressed = concatBytes(idatParts);
  const raw = await inflate(compressed, 'deflate');

  const ch = channelsOf(colorType);
  const bitsPerPixel = ch * bitDepth;
  const bytesPerPixel = Math.max(1, bitsPerPixel >> 3);
  const bytesPerRow = Math.ceil((width * bitsPerPixel) / 8);

  const out = new Uint8Array(width * height * 4);
  let hasAlpha = colorType === 4 || colorType === 6 || !!paletteAlpha;

  // 复原一行（含反滤波），返回该行去滤波后的字节
  const reconstruct = (src: Uint8Array, pos: number, prevRow: Uint8Array | null): { row: Uint8Array; next: number } => {
    const filter = src[pos];
    const row = new Uint8Array(bytesPerRow);
    const start = pos + 1;
    const bpp = bytesPerPixel;
    for (let i = 0; i < bytesPerRow; i++) {
      const x = src[start + i];
      const a = i >= bpp ? row[i - bpp] : 0;
      const b = prevRow ? prevRow[i] : 0;
      const c = prevRow && i >= bpp ? prevRow[i - bpp] : 0;
      let v: number;
      switch (filter) {
        case 0:
          v = x;
          break;
        case 1:
          v = x + a;
          break;
        case 2:
          v = x + b;
          break;
        case 3:
          v = x + ((a + b) >> 1);
          break;
        case 4:
          v = x + paeth(a, b, c);
          break;
        default:
          throw new Error(`PNG 滤波类型非法: ${filter}`);
      }
      row[i] = v & 0xff;
    }
    return { row, next: start + bytesPerRow };
  };

  const writePixel = (row: Uint8Array, x: number, outIdx: number): void => {
    if (colorType === 0) {
      const g = sampleGray(row, 0, x, bitDepth) & 0xff;
      out[outIdx] = g;
      out[outIdx + 1] = g;
      out[outIdx + 2] = g;
      out[outIdx + 3] = 255;
    } else if (colorType === 2) {
      const step = bitDepth === 16 ? 2 : 1;
      const base = x * 3 * step;
      out[outIdx] = row[base];
      out[outIdx + 1] = row[base + step];
      out[outIdx + 2] = row[base + 2 * step];
      out[outIdx + 3] = 255;
    } else if (colorType === 3) {
      const idx = sampleIndex(row, 0, x, bitDepth);
      const p = palette ? palette : new Uint8Array(768);
      const pi = Math.min(idx, (p.length / 3 - 1) | 0) * 3;
      out[outIdx] = p[pi] ?? 0;
      out[outIdx + 1] = p[pi + 1] ?? 0;
      out[outIdx + 2] = p[pi + 2] ?? 0;
      const a = paletteAlpha && idx < paletteAlpha.length ? paletteAlpha[idx] : 255;
      out[outIdx + 3] = a;
      if (a !== 255) hasAlpha = true;
    } else if (colorType === 4) {
      const step = bitDepth === 16 ? 2 : 1;
      const base = x * 2 * step;
      const g = row[base];
      out[outIdx] = g;
      out[outIdx + 1] = g;
      out[outIdx + 2] = g;
      out[outIdx + 3] = row[base + step];
    } else {
      const step = bitDepth === 16 ? 2 : 1;
      const base = x * 4 * step;
      out[outIdx] = row[base];
      out[outIdx + 1] = row[base + step];
      out[outIdx + 2] = row[base + 2 * step];
      out[outIdx + 3] = row[base + 3 * step];
    }
  };

  if (interlace === 0) {
    let pos = 0;
    let prev: Uint8Array | null = null;
    for (let y = 0; y < height; y++) {
      const { row, next } = reconstruct(raw, pos, prev);
      pos = next;
      prev = row;
      for (let x = 0; x < width; x++) writePixel(row, x, (y * width + x) * 4);
    }
  } else {
    // Adam7
    const passes: Array<[number, number, number, number]> = [
      [0, 0, 8, 8],
      [4, 0, 8, 8],
      [0, 4, 4, 8],
      [2, 0, 4, 4],
      [0, 2, 2, 4],
      [1, 0, 2, 2],
      [0, 1, 1, 2],
    ];
    let pos = 0;
    for (const [x0, y0, dx, dy] of passes) {
      const pw = Math.ceil((width - x0) / dx);
      const ph = Math.ceil((height - y0) / dy);
      if (pw <= 0 || ph <= 0) continue;
      const passRowBytes = Math.ceil((pw * bitsPerPixel) / 8);
      let prev: Uint8Array | null = null;
      for (let py = 0; py < ph; py++) {
        const filter = raw[pos];
        const row = new Uint8Array(passRowBytes);
        const start = pos + 1;
        const bpp = bytesPerPixel;
        for (let i = 0; i < passRowBytes; i++) {
          const x = raw[start + i];
          const a = i >= bpp ? row[i - bpp] : 0;
          const b = prev ? prev[i] : 0;
          const c = prev && i >= bpp ? prev[i - bpp] : 0;
          let v: number;
          switch (filter) {
            case 0:
              v = x;
              break;
            case 1:
              v = x + a;
              break;
            case 2:
              v = x + b;
              break;
            case 3:
              v = x + ((a + b) >> 1);
              break;
            case 4:
              v = x + paeth(a, b, c);
              break;
            default:
              throw new Error(`PNG 滤波类型非法: ${filter}`);
          }
          row[i] = v & 0xff;
        }
        pos = start + passRowBytes;
        prev = row;
        const oy = y0 + py * dy;
        for (let px = 0; px < pw; px++) {
          const ox = x0 + px * dx;
          if (ox >= width || oy >= height) continue;
          writePixel(row, px, (oy * width + ox) * 4);
        }
      }
    }
  }

  if (!sawIend) {
    // 缺 IEND 但数据完整，仍返回（很多截图流会这样）
  }
  return { width, height, data: out, hasAlpha };
}

/** 写一个 PNG chunk */
function chunk(type: string, data: Uint8Array): Uint8Array {
  const len = new Uint8Array(4);
  const dv = new DataView(len.buffer);
  dv.setUint32(0, data.length);
  const typeBytes = new Uint8Array(4);
  for (let i = 0; i < 4; i++) typeBytes[i] = type.charCodeAt(i);
  const body = concatBytes([typeBytes, data]);
  const crc = new Uint8Array(4);
  new DataView(crc.buffer).setUint32(0, crc32(body));
  return concatBytes([len, body, crc]);
}

export interface EncodeOptions {
  /** true 输出 RGBA，false 输出 RGB（丢弃 alpha） */
  alpha?: boolean;
  /** 0~9，仅作为提示（内置 deflate 用默认级别） */
  level?: number;
}

/** RGBA8 → PNG（异步，因为压缩是流式的） */
export async function encodePng(
  rgba: Uint8Array,
  width: number,
  height: number,
  opts: EncodeOptions = {},
): Promise<Uint8Array> {
  const alpha = opts.alpha !== false;
  const ch = alpha ? 4 : 3;
  const stride = width * ch;
  const raw = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const dst = y * (stride + 1);
    raw[dst] = 0; // filter none
    const src = y * width * 4;
    if (alpha) {
      raw.set(rgba.subarray(src, src + width * 4), dst + 1);
    } else {
      for (let x = 0; x < width; x++) {
        const s = src + x * 4;
        const d = dst + 1 + x * 3;
        raw[d] = rgba[s];
        raw[d + 1] = rgba[s + 1];
        raw[d + 2] = rgba[s + 2];
      }
    }
  }

  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = alpha ? 6 : 2; // color type
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const idat = await deflate(raw, 'deflate');
  return concatBytes([
    sig,
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', new Uint8Array(0)),
  ]);
}
