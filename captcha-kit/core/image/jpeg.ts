/**
 * JPEG 解码器 —— 纯 TypeScript，零依赖。
 *
 * 统一架构：无论顺序还是渐进，解码过程中只往「块系数存储」里写数，
 * 所有扫描结束后再统一 反量化 → IDCT → 上采样 → 色彩变换。
 * 这样顺序/渐进只有一条出图路径，正确性容易验证。
 *
 * 支持：SOF0（基线）、SOF1（扩展顺序）、SOF2（渐进）、
 *       灰度/YCbCr/CMYK/YCCK、任意采样因子、DRI 重启。
 * 不支持：算术编码（SOF9-11）、无损（SOF3）、分层（SOF5-7）—— 抛明确错误。
 */

import type { DecodedImage } from './png.ts';

// ── 霍夫曼表 ──────────────────────────────────────────────────────────────
interface HuffTable {
  counts: Uint8Array;
  symbols: Uint8Array;
  /** 9bit 快表：符号值，-1 表示未命中 */
  fast: Int32Array;
  fastLen: Uint8Array;
  maxCode: Int32Array;
  minCode: Int32Array;
  valPtr: Int32Array;
}

function buildHuffTable(counts: Uint8Array, symbols: Uint8Array): HuffTable {
  const maxCode = new Int32Array(18).fill(-1);
  const minCode = new Int32Array(17).fill(0);
  const valPtr = new Int32Array(17).fill(0);

  let code = 0;
  let k = 0;
  for (let len = 1; len <= 16; len++) {
    const n = counts[len - 1];
    valPtr[len] = k;
    minCode[len] = code;
    if (n > 0) {
      maxCode[len] = code + n - 1;
    }
    code = (code + n) << 1;
    k += n;
  }

  const fast = new Int32Array(512).fill(-1);
  const fastLen = new Uint8Array(512);
  let c = 0;
  let si = 0;
  for (let len = 1; len <= 9; len++) {
    for (let i = 0; i < counts[len - 1]; i++) {
      const shift = 9 - len;
      const start = c << shift;
      const span = 1 << shift;
      for (let j = 0; j < span; j++) {
        fast[start + j] = symbols[si];
        fastLen[start + j] = len;
      }
      c++;
      si++;
    }
    c <<= 1;
  }
  return { counts, symbols, fast, fastLen, maxCode, minCode, valPtr };
}

// ── 比特读取 ──────────────────────────────────────────────────────────────
class BitReader {
  private data: Uint8Array;
  pos: number;
  private bitBuf = 0;
  private bitCnt = 0;
  /** 撞到标记时置位（RST/DNL/EOI 等） */
  hitMarker = false;
  marker = 0;

  constructor(data: Uint8Array, pos: number) {
    this.data = data;
    this.pos = pos;
  }

  private fill(): void {
    while (this.bitCnt <= 24 && !this.hitMarker) {
      let byte = 0;
      if (this.pos < this.data.length) {
        byte = this.data[this.pos];
        if (byte === 0xff) {
          const next = this.pos + 1 < this.data.length ? this.data[this.pos + 1] : 0xd9;
          if (next === 0x00) {
            this.pos += 2; // 跳过填充
          } else if (next === 0xff) {
            this.pos += 1; // 连续 0xFF
            byte = 0;
          } else {
            this.hitMarker = true;
            this.marker = next;
            byte = 0;
          }
        } else {
          this.pos += 1;
        }
      }
      this.bitBuf = (this.bitBuf << 8) | byte;
      this.bitCnt += 8;
    }
  }

  bits(n: number): number {
    if (n === 0) return 0;
    if (this.bitCnt < n) this.fill();
    if (this.bitCnt < n) return 0;
    this.bitCnt -= n;
    return (this.bitBuf >>> this.bitCnt) & ((1 << n) - 1);
  }

  decodeHuff(t: HuffTable): number {
    if (this.bitCnt < 16) this.fill();
    if (this.bitCnt >= 9) {
      const peek = (this.bitBuf >>> (this.bitCnt - 9)) & 0x1ff;
      const len = t.fastLen[peek];
      if (len > 0 && this.bitCnt >= len) {
        this.bitCnt -= len;
        return t.fast[peek];
      }
    }
    let code = 0;
    for (let l = 1; l <= 16; l++) {
      if (this.bitCnt < 1) {
        this.fill();
        if (this.bitCnt < 1) return -1;
      }
      this.bitCnt -= 1;
      code = (code << 1) | ((this.bitBuf >>> this.bitCnt) & 1);
      const mx = t.maxCode[l];
      if (mx >= 0 && code <= mx) {
        const idx = t.valPtr[l] + (code - t.minCode[l]);
        return t.symbols[idx] ?? -1;
      }
    }
    return -1;
  }

  extend(v: number, n: number): number {
    return v < 1 << (n - 1) ? v - (1 << n) + 1 : v;
  }

  /** 丢弃剩余比特，跳到下一个标记并处理 RST */
  handleRestart(): void {
    this.bitCnt = 0;
    this.bitBuf = 0;
    this.hitMarker = false;
    this.marker = 0;
    // pos 可能停在 0xFF 或已越过，向前找 RSTn
    if (this.pos + 1 < this.data.length && this.data[this.pos] === 0xff) {
      const n = this.data[this.pos + 1];
      if (n >= 0xd0 && n <= 0xd7) this.pos += 2;
    }
  }
}

// ── 常量表 ────────────────────────────────────────────────────────────────
const ZIGZAG = new Int32Array([
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20,
  13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59,
  52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
]);

const IDCT_TABLE: Float64Array = (() => {
  const t = new Float64Array(64);
  for (let x = 0; x < 8; x++) {
    for (let u = 0; u < 8; u++) {
      const cu = u === 0 ? Math.SQRT1_2 : 1;
      t[x * 8 + u] = 0.5 * cu * Math.cos(((2 * x + 1) * u * Math.PI) / 16);
    }
  }
  return t;
})();

/** 分离式 2D IDCT：输入反量化后的系数块，输出 8x8 像素（写入 out 的 offset） */
function idct8x8(block: Float64Array, out: Uint8Array, offset: number, stride: number): void {
  const tmp = new Float64Array(64);
  for (let y = 0; y < 8; y++) {
    const base = y * 8;
    for (let x = 0; x < 8; x++) {
      let sum = 0;
      for (let u = 0; u < 8; u++) sum += block[base + u] * IDCT_TABLE[x * 8 + u];
      tmp[base + x] = sum;
    }
  }
  for (let x = 0; x < 8; x++) {
    for (let y = 0; y < 8; y++) {
      let sum = 0;
      for (let v = 0; v < 8; v++) sum += tmp[v * 8 + x] * IDCT_TABLE[y * 8 + v];
      const val = Math.round(sum) + 128;
      out[offset + y * stride + x] = val < 0 ? 0 : val > 255 ? 255 : val;
    }
  }
}

// ── 分量 ──────────────────────────────────────────────────────────────────
interface Component {
  id: number;
  h: number;
  v: number;
  tq: number;
  quant: Int32Array;
  bw: number; // 块列数
  bh: number; // 块行数
  /** 每块 64 个系数，长度 bw*bh*64 */
  coef: Float64Array;
  pred: number;
  /** 解码平面：宽 bw*8，高 bh*8，单通道 */
  plane: Uint8Array;
  stride: number;
  /** 每个块已做过 DC 首扫（渐进式用） */
  dcSeen: Uint8Array;
  /** 每个块的 AC 首扫 eobrun 状态 */
  eobrun: number;
}

interface FrameInfo {
  progressive: boolean;
  width: number;
  height: number;
  comps: Component[];
  maxH: number;
  maxV: number;
  mcusX: number;
  mcusY: number;
}

const u16 = (b: Uint8Array, o: number): number => (b[o] << 8) | b[o + 1];

export async function decodeJpeg(bytes: Uint8Array): Promise<DecodedImage> {
  const b = bytes;
  if (!(b[0] === 0xff && b[1] === 0xd8)) throw new Error('不是 JPEG：缺少 SOI');

  let pos = 2;
  const quantTables: Int32Array[] = [];
  const dcTables: (HuffTable | undefined)[] = [];
  const acTables: (HuffTable | undefined)[] = [];
  let frame: FrameInfo | undefined;
  let restartInterval = 0;
  let adobeTransform = -1;

  while (pos + 1 < b.length) {
    if (b[pos] !== 0xff) {
      pos++;
      continue;
    }
    let marker = b[pos + 1];
    while (marker === 0xff && pos + 2 < b.length) {
      pos++;
      marker = b[pos + 1];
    }
    pos += 2;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd9) break;
    if (pos + 2 > b.length) break;
    const segLen = u16(b, pos);
    if (segLen < 2) break;
    const segStart = pos + 2;
    const segEnd = Math.min(pos + segLen, b.length);

    if (marker === 0xdb) {
      let p = segStart;
      while (p < segEnd) {
        const pq = b[p] >> 4;
        const tq = b[p] & 15;
        p++;
        const table = new Int32Array(64);
        for (let i = 0; i < 64; i++) {
          if (pq === 0) {
            table[ZIGZAG[i]] = b[p++];
          } else {
            table[ZIGZAG[i]] = u16(b, p);
            p += 2;
          }
        }
        quantTables[tq] = table;
      }
    } else if (marker === 0xc4) {
      let p = segStart;
      while (p < segEnd) {
        const tc = b[p] >> 4;
        const th = b[p] & 15;
        p++;
        const counts = new Uint8Array(16);
        let total = 0;
        for (let i = 0; i < 16; i++) {
          counts[i] = b[p++];
          total += counts[i];
        }
        const symbols = b.slice(p, p + total);
        p += total;
        const t = buildHuffTable(counts, symbols);
        if (tc === 0) dcTables[th] = t;
        else acTables[th] = t;
      }
    } else if (marker === 0xdd) {
      restartInterval = u16(b, segStart);
    } else if (marker === 0xee) {
      const sig = String.fromCharCode(b[segStart], b[segStart + 1], b[segStart + 2], b[segStart + 3], b[segStart + 4]);
      if (sig === 'Adobe' && segStart + 11 < b.length) adobeTransform = b[segStart + 11];
    } else if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      const progressive = marker === 0xc2;
      const height = u16(b, segStart + 1);
      const width = u16(b, segStart + 3);
      const nComp = b[segStart + 5];
      let maxH = 1;
      let maxV = 1;
      const comps: Component[] = [];
      let p = segStart + 6;
      for (let i = 0; i < nComp; i++) {
        const id = b[p];
        const hv = b[p + 1];
        const tq = b[p + 2];
        const h = hv >> 4 || 1;
        const v = hv & 15 || 1;
        p += 3;
        maxH = Math.max(maxH, h);
        maxV = Math.max(maxV, v);
        comps.push({
          id,
          h,
          v,
          tq,
          quant: quantTables[tq] ?? new Int32Array(64).fill(1),
          bw: 0,
          bh: 0,
          coef: new Float64Array(0),
          pred: 0,
          plane: new Uint8Array(0),
          stride: 0,
          dcSeen: new Uint8Array(0),
          eobrun: 0,
        });
      }
      const mcusX = Math.ceil(width / (8 * maxH));
      const mcusY = Math.ceil(height / (8 * maxV));
      for (const c of comps) {
        // 关键：块网格必须等于「MCU 数 × 每 MCU 的块数」。
        // 用 ceil(width/8) 会漏掉填充块，导致比特流错位。
        c.bw = mcusX * c.h;
        c.bh = mcusY * c.v;
        c.stride = c.bw * 8;
        c.plane = new Uint8Array(c.stride * c.bh * 8);
        c.coef = new Float64Array(c.bw * c.bh * 64);
        c.dcSeen = new Uint8Array(c.bw * c.bh);
      }
      frame = { progressive, width, height, comps, maxH, maxV, mcusX, mcusY };
    } else if (marker >= 0xc3 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (marker !== 0xc0 && marker !== 0xc1 && marker !== 0xc2) {
        throw new Error(`不支持的 JPEG 帧类型（SOF${marker - 0xc0}）：仅支持基准/扩展顺序/渐进`);
      }
    } else if (marker === 0xda) {
      if (!frame) throw new Error('JPEG 在 SOS 前缺少 SOF');
      const ns = b[segStart];
      const scanComps: Array<{ c: Component; td: number; ta: number }> = [];
      let p = segStart + 1;
      for (let i = 0; i < ns; i++) {
        const cs = b[p];
        const t = b[p + 1];
        p += 2;
        const comp = frame.comps.find((c) => c.id === cs) ?? frame.comps[i];
        if (!comp) throw new Error(`JPEG SOS 分量 ${cs} 不存在`);
        scanComps.push({ c: comp, td: t >> 4, ta: t & 15 });
      }
      const ss = b[p];
      const se = b[p + 1];
      const ah = b[p + 2] >> 4;
      const al = b[p + 2] & 15;
      const next = decodeScan(frame, b, segEnd, dcTables, acTables, restartInterval, {
        comps: scanComps,
        ss,
        se,
        ah,
        al,
      });
      pos = next;
      continue;
    }
    pos = segEnd;
  }

  if (!frame) throw new Error('JPEG 未找到 SOF 帧头');
  return renderFrame(frame, adobeTransform);
}

interface ScanInfo {
  comps: Array<{ c: Component; td: number; ta: number }>;
  ss: number;
  se: number;
  ah: number;
  al: number;
}

/** 解码一个扫描；返回消费到的字节位置 */
function decodeScan(
  frame: FrameInfo,
  data: Uint8Array,
  start: number,
  dcTables: (HuffTable | undefined)[],
  acTables: (HuffTable | undefined)[],
  restartInterval: number,
  scan: ScanInfo,
): number {
  const { comps, mcusX, mcusY, progressive } = frame;
  const reader = new BitReader(data, start);
  const { ss, se, ah, al } = scan;

  for (const s of scan.comps) s.c.pred = 0;
  for (const s of scan.comps) s.c.eobrun = 0;

  let restartCounter = restartInterval;
  const self = { eob: 0 };

  const decodeBlock = (comp: Component, td: number, ta: number, bx: number, by: number): void => {
    const blockIdx = by * comp.bw + bx;
    const coefBase = blockIdx * 64;

    if (ss === 0) {
      // DC 段
      const dcTable = dcTables[td];
      if (!dcTable) throw new Error('JPEG 缺少 DC 霍夫曼表');
      const t = reader.decodeHuff(dcTable);
      if (t < 0) return;
      let diff = 0;
      if (t > 0) diff = reader.extend(reader.bits(t), t);
      comp.pred += diff;
      if (ah === 0) {
        comp.coef[coefBase] = comp.pred * (1 << al);
        comp.dcSeen[blockIdx] = 1;
      } else {
        // DC 精化：在原值上叠加 al 位
        comp.coef[coefBase] += (comp.pred & 1) * (1 << al);
      }
      if (!progressive && se === 0) return;
      if (progressive) return; // 渐进式 DC 扫描只处理 DC
    }

    if (!progressive) {
      // 顺序模式 AC：k=1..63
      const acTable = acTables[ta];
      if (!acTable) return;
      let k = 1;
      while (k <= 63) {
        const rs = reader.decodeHuff(acTable);
        if (rs < 0) return;
        const r = rs >> 4;
        const s = rs & 15;
        if (s === 0) {
          if (r === 15) {
            k += 16;
            continue;
          }
          break; // EOB
        }
        k += r;
        if (k > 63) break;
        const val = reader.extend(reader.bits(s), s);
        comp.coef[coefBase + ZIGZAG[k]] = val;
        k++;
      }
      return;
    }

    // 渐进式 AC
    if (ss === 0) return;
    const acTable = acTables[ta];
    if (!acTable) return;

    if (ah === 0) {
      // AC 首扫：带 EOBRUN
      if (comp.eobrun > 0) {
        comp.eobrun--;
        return;
      }
      let k = ss;
      while (k <= se) {
        const rs = reader.decodeHuff(acTable);
        if (rs < 0) return;
        const r = rs >> 4;
        const s = rs & 15;
        if (s === 0) {
          if (r === 15) {
            k += 16;
            continue;
          }
          // EOBRUN
          comp.eobrun = (1 << r) + reader.bits(r) - 1;
          break;
        }
        k += r;
        if (k > se) break;
        const val = reader.extend(reader.bits(s), s);
        comp.coef[coefBase + ZIGZAG[k]] = val * (1 << al);
        k++;
      }
    } else {
      // AC 精化扫描：标准算法
      let k = ss;
      let eobrun = comp.eobrun;
      const p1 = 1 << al;
      const m1 = -1 << al;
      while (k <= se) {
        const rs = reader.decodeHuff(acTable);
        if (rs < 0) return;
        let r = rs >> 4;
        let s = rs & 15;
        let coefVal = 0;
        if (s === 0) {
          if (r !== 15) {
            eobrun = (1 << r) + (r > 0 ? reader.bits(r) : 0);
            break;
          }
          // ZRL
        } else {
          coefVal = reader.bits(1) === 1 ? p1 : m1;
          s = 1;
        }

        // 跳过 r 个零系数，同时精化非零系数
        while (k <= se) {
          const z = comp.coef[coefBase + ZIGZAG[k]];
          if (z !== 0) {
            if (reader.bits(1) === 1) {
              comp.coef[coefBase + ZIGZAG[k]] = z >= 0 ? z + p1 : z + m1;
            }
          } else {
            if (r === 0) break;
            r--;
          }
          k++;
        }
        if (coefVal !== 0 && k <= se) {
          comp.coef[coefBase + ZIGZAG[k]] = coefVal;
        }
        k++;
      }
      comp.eobrun = eobrun;
      if (eobrun > 0) {
        // 剩余块继续减
        comp.eobrun--;
      }
    }
  };

  for (let my = 0; my < mcusY; my++) {
    for (let mx = 0; mx < mcusX; mx++) {
      if (restartInterval > 0 && restartCounter === 0) {
        reader.handleRestart();
        for (const s of scan.comps) s.c.pred = 0;
        for (const s of scan.comps) s.c.eobrun = 0;
        restartCounter = restartInterval;
      }

      for (const s of scan.comps) {
        const comp = s.c;
        for (let vy = 0; vy < comp.v; vy++) {
          for (let hx = 0; hx < comp.h; hx++) {
            const bx = mx * comp.h + hx;
            const by = my * comp.v + vy;
            if (bx >= comp.bw || by >= comp.bh) continue;
            decodeBlock(comp, s.td, s.ta, bx, by);
          }
        }
      }
      if (restartInterval > 0) restartCounter--;
    }
  }

  void self;
  void comps;
  void al;
  return reader.pos;
}

/** 反量化 → IDCT → 上采样 → 色彩变换 → RGBA */
function renderFrame(frame: FrameInfo, adobeTransform: number): DecodedImage {
  const { width, height, comps, maxH, maxV } = frame;

  // 逐块 IDCT 到平面
  for (const comp of comps) {
    for (let by = 0; by < comp.bh; by++) {
      for (let bx = 0; bx < comp.bw; bx++) {
        const blockIdx = by * comp.bw + bx;
        const src = comp.coef.subarray(blockIdx * 64, blockIdx * 64 + 64);
        // 反量化（在临时副本上做，保留原始系数以便多次 IDCT 幂等）
        const deq = new Float64Array(64);
        for (let i = 0; i < 64; i++) deq[i] = src[i] * comp.quant[i];
        idct8x8(deq, comp.plane, by * 8 * comp.stride + bx * 8, comp.stride);
      }
    }
  }

  const out = new Uint8Array(width * height * 4);
  const nc = comps.length;

  // 中心对齐双线性上采样（等价 libjpeg 的 fancy upsampling 三角滤波）：
  //   sx = (x + 0.5) / ratio - 0.5
  // 最近邻会让 4:2:0 的色度边缘错位半个块，MAE 明显偏高。
  const sampleAt = (comp: Component, x: number, y: number): number => {
    const ratioX = maxH / comp.h;
    const ratioY = maxV / comp.v;
    const maxX = comp.bw * 8 - 1;
    const maxY = comp.bh * 8 - 1;

    let sx = (x + 0.5) / ratioX - 0.5;
    let sy = (y + 0.5) / ratioY - 0.5;
    if (sx < 0) sx = 0;
    if (sy < 0) sy = 0;
    if (sx > maxX) sx = maxX;
    if (sy > maxY) sy = maxY;

    if (ratioX === 1 && ratioY === 1) {
      return comp.plane[sy * comp.stride + sx];
    }

    const x0 = sx | 0;
    const y0 = sy | 0;
    const x1 = x0 + 1 > maxX ? maxX : x0 + 1;
    const y1 = y0 + 1 > maxY ? maxY : y0 + 1;
    const wx = sx - x0;
    const wy = sy - y0;
    const s = comp.stride;
    const p00 = comp.plane[y0 * s + x0];
    const p10 = comp.plane[y0 * s + x1];
    const p01 = comp.plane[y1 * s + x0];
    const p11 = comp.plane[y1 * s + x1];
    const top = p00 + (p10 - p00) * wx;
    const bot = p01 + (p11 - p01) * wx;
    return Math.round(top + (bot - top) * wy);
  };

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      if (nc === 1) {
        const g = sampleAt(comps[0], x, y);
        out[o] = g;
        out[o + 1] = g;
        out[o + 2] = g;
        out[o + 3] = 255;
      } else if (nc === 3) {
        const Y = sampleAt(comps[0], x, y);
        const Cb = sampleAt(comps[1], x, y) - 128;
        const Cr = sampleAt(comps[2], x, y) - 128;
        out[o] = clamp8(Y + 1.402 * Cr);
        out[o + 1] = clamp8(Y - 0.344136 * Cb - 0.714136 * Cr);
        out[o + 2] = clamp8(Y + 1.772 * Cb);
        out[o + 3] = 255;
      } else {
        const c0 = sampleAt(comps[0], x, y);
        const c1 = sampleAt(comps[1], x, y);
        const c2 = sampleAt(comps[2], x, y);
        const K = comps[3] ? sampleAt(comps[3], x, y) : 255;
        const kk = 1 - K / 255;
        if (adobeTransform === 2) {
          const Cb = c1 - 128;
          const Cr = c2 - 128;
          const r = c0 + 1.402 * Cr;
          const g = c0 - 0.344136 * Cb - 0.714136 * Cr;
          const b = c0 + 1.772 * Cb;
          out[o] = clamp8(255 - (255 - r) * kk);
          out[o + 1] = clamp8(255 - (255 - g) * kk);
          out[o + 2] = clamp8(255 - (255 - b) * kk);
        } else {
          out[o] = clamp8(c0 * kk);
          out[o + 1] = clamp8(c1 * kk);
          out[o + 2] = clamp8(c2 * kk);
        }
        out[o + 3] = 255;
      }
    }
  }
  return { width, height, data: out, hasAlpha: false };
}

function clamp8(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : v | 0;
}
