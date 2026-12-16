/**
 * 文字码处理：预处理 → 切分 → 逐字符产出小图。
 *
 * 用途：
 *  1. 把长条验证码切成单字符，分别送 AI 识别，准确率远高于整图
 *  2. 给点选类验证码定位候选目标
 *  3. 无 AI 时做形态特征粗分类
 */

import type { DecodedImage } from './png.ts';
import { toGray, crop, grayToImage, maskToImage, resizeNearest } from './decode.ts';
import {
  binarize,
  otsu,
  stretch,
  median3,
  denoiseByArea,
  removeInterferenceLines,
  splitByColumns,
  splitByRows,
  foregroundRatio,
  connectedComponents,
  invertMask,
  open,
  close,
  type ConnectedComponent,
} from './preprocess.ts';

export interface TextPreprocessOptions {
  /** 强制前景方向：'dark'=深色字符，'light'=浅色字符，'auto'=自动 */
  foreground?: 'dark' | 'light' | 'auto';
  /** 是否做中值滤波去噪 */
  denoise?: boolean;
  /** 是否移除干扰线 */
  removeLines?: boolean;
  /** 是否对比度拉伸 */
  stretchContrast?: boolean;
  /** 是否输出二值化图 */
  returnBinary?: boolean;
}

export interface TextPreprocessResult {
  /** 预处理后的灰度（可能是拉伸/滤波后的） */
  gray: Uint8Array;
  /** 二值掩码 */
  mask: Uint8Array;
  threshold: number;
  /** 二值图（黑字白底） */
  binaryImage: DecodedImage;
  width: number;
  height: number;
}

/** 文字验证码预处理流水线 */
export function preprocessText(img: DecodedImage, opts: TextPreprocessOptions = {}): TextPreprocessResult {
  const { width: w, height: h } = img;
  let gray = toGray(img);

  if (opts.stretchContrast !== false) gray = stretch(gray, 0.02, 0.98);
  if (opts.denoise !== false) gray = median3(gray, w, h);

  const fg =
    opts.foreground === 'dark' ? true : opts.foreground === 'light' ? false : undefined;
  let { mask, threshold } = binarize(gray, w, h, { foregroundDark: fg, autoInvert: true });

  // 自动判断方向：若前景占比 > 55%，说明判反了
  if (fg === undefined && foregroundRatio(mask) > 0.55) {
    mask = invertMask(mask);
  }

  if (opts.removeLines !== false) {
    mask = removeInterferenceLines(mask, w, h);
  }
  // 去小噪点：面积阈值按图面积自适应
  const minArea = Math.max(3, Math.floor((w * h) / 4000));
  mask = denoiseByArea(mask, w, h, { minArea });

  return {
    gray,
    mask,
    threshold,
    binaryImage: maskToImage(mask, w, h),
    width: w,
    height: h,
  };
}

export interface CharSegment {
  /** 在原图中的像素框 */
  box: { x: number; y: number; w: number; h: number };
  /** 裁好的单字符图（保留原始色彩，供 AI 看） */
  image: DecodedImage;
  /** 二值化后的字符图（供规则分类） */
  binary: DecodedImage;
  /** 连通域信息 */
  component?: ConnectedComponent;
  /** 该字符在序列中的次序 */
  order: number;
}

export interface SegmentOptions {
  /** 切分策略 */
  mode?: 'auto' | 'columns' | 'components';
  /** 目标字符数（知道验证码位数时传入，可显著提升切分质量） */
  expectedCount?: number;
  /** 字符间距（用于 columns 模式的合并容差） */
  minGap?: number;
  /** 垂直方向裁边留白 */
  padding?: number;
}

/**
 * 切分字符。
 *
 * auto 策略（按可靠性排序，取第一个「段数 == expectedCount」的结果）：
 *  1. 连通域聚类：天然把断裂笔画合并，最稳
 *  2. 列投影：字符间距明确时精确
 *  3. 列投影 + 强制合并到目标数量
 * 若无 expectedCount，则优先列投影（不做臆测合并）。
 */
export function segmentChars(img: DecodedImage, opts: SegmentOptions = {}): CharSegment[] {
  const pre = preprocessText(img);
  const { width: w, height: h, mask } = pre;
  const pad = opts.padding ?? 1;
  const expected = opts.expectedCount ?? 0;
  const mode = opts.mode ?? 'auto';

  const toSeg = (x0: number, y0: number, x1: number, y1: number, i: number): CharSegment => {
    const bw = Math.max(1, x1 - x0);
    const bh = Math.max(1, y1 - y0);
    const srcBox = {
      x: Math.max(0, x0 - pad),
      y: Math.max(0, y0 - pad),
      w: Math.min(w - Math.max(0, x0 - pad), bw + pad * 2),
      h: Math.min(h - Math.max(0, y0 - pad), bh + pad * 2),
    };
    const charMask = new Uint8Array(bw * bh);
    for (let y = 0; y < bh; y++) {
      for (let x = 0; x < bw; x++) {
        const sx = x0 + x;
        const sy = y0 + y;
        if (sx >= 0 && sy >= 0 && sx < w && sy < h) charMask[y * bw + x] = mask[sy * w + sx];
      }
    }
    return {
      box: srcBox,
      image: crop(img, srcBox.x, srcBox.y, srcBox.w, srcBox.h),
      binary: maskToImage(charMask, bw, bh),
      order: i,
    };
  };

  const byColumns = (): CharSegment[] => {
    const rows = splitByRows(mask, w, h, { minGap: 1, minHeight: 5 });
    const useRows = rows.length > 1 ? rows : [{ y0: 0, y1: h }];
    const segs: CharSegment[] = [];
    for (const row of useRows) {
      const rowMask = new Uint8Array(w * (row.y1 - row.y0));
      for (let y = row.y0; y < row.y1; y++) {
        for (let x = 0; x < w; x++) rowMask[(y - row.y0) * w + x] = mask[y * w + x];
      }
      const cols = splitByColumns(rowMask, w, row.y1 - row.y0, {
        minGap: opts.minGap ?? 1,
        minWidth: 3,
      });
      for (const c of cols) {
        segs.push(toSeg(c.x0, row.y0 + c.y0, c.x1, row.y0 + c.y1, segs.length));
      }
    }
    return segs;
  };

  const byComponents = (): CharSegment[] => {
    const comps = connectedComponents(mask, w, h, 8).filter((c) => c.area >= 4);
    if (comps.length === 0) return [];
    const sorted = [...comps].sort((a, b) => a.minX - b.minX);

    interface Cluster {
      minX: number;
      maxX: number;
      minY: number;
      maxY: number;
      comps: ConnectedComponent[];
    }
    const clusters: Cluster[] = [];
    // 字符间距容差：用「最大连通域高度」的比例，比图高更稳
    const maxCompH = Math.max(...comps.map((c) => c.height));
    const gapTol = Math.max(2, Math.round(maxCompH * 0.28));

    for (const c of sorted) {
      const last = clusters[clusters.length - 1];
      if (last && c.minX - last.maxX <= gapTol) {
        last.minX = Math.min(last.minX, c.minX);
        last.maxX = Math.max(last.maxX, c.maxX);
        last.minY = Math.min(last.minY, c.minY);
        last.maxY = Math.max(last.maxY, c.maxY);
        last.comps.push(c);
      } else {
        clusters.push({ minX: c.minX, maxX: c.maxX, minY: c.minY, maxY: c.maxY, comps: [c] });
      }
    }

    return clusters.map((cl, i) => {
      const seg = toSeg(cl.minX, cl.minY, cl.maxX + 1, cl.maxY + 1, i);
      seg.component = cl.comps[0];
      return seg;
    });
  };

  if (mode === 'columns') return byColumns();
  if (mode === 'components') {
    let segs = byComponents();
    if (expected > 0 && segs.length > expected) segs = mergeToCount(segs, expected);
    return segs;
  }

  // auto
  const compSegs = byComponents();
  const colSegs = byColumns();

  if (expected > 0) {
    // 完全匹配优先
    if (colSegs.length === expected) return colSegs;
    if (compSegs.length === expected) return compSegs;
    // 都在目标数量以上：优先用连通域（断裂合并能力更强），再强制合并
    if (compSegs.length > expected) return mergeToCount(compSegs, expected);
    if (colSegs.length > expected) return mergeToCount(colSegs, expected);
    // 都比目标少：返回段数更多的那个（信息更多，AI 侧还能纠正）
    return compSegs.length >= colSegs.length ? compSegs : colSegs;
  }

  // 无目标数量：列投影更保守（不会把紧邻字符强行合并）
  return colSegs.length > 0 ? colSegs : compSegs;
}

/** 把过多的段合并到目标数量（合并间距最小的相邻段） */
function mergeToCount(segs: CharSegment[], target: number): CharSegment[] {
  let list = segs.slice();
  while (list.length > target) {
    let bestIdx = 0;
    let bestGap = Infinity;
    for (let i = 0; i < list.length - 1; i++) {
      const gap = list[i + 1].box.x - (list[i].box.x + list[i].box.w);
      if (gap < bestGap) {
        bestGap = gap;
        bestIdx = i;
      }
    }
    const a = list[bestIdx];
    const b = list[bestIdx + 1];
    const x = Math.min(a.box.x, b.box.x);
    const y = Math.min(a.box.y, b.box.y);
    const r = Math.max(a.box.x + a.box.w, b.box.x + b.box.w);
    const bo = Math.max(a.box.y + a.box.h, b.box.y + b.box.h);
    const w = r - x;
    const h = bo - y;
    // 合并图像：取两者宽度的并集，高度对齐
    const merged = new Uint8Array(w * h * 4);
    const put = (src: DecodedImage, ox: number, oy: number): void => {
      for (let yy = 0; yy < src.height; yy++) {
        for (let xx = 0; xx < src.width; xx++) {
          const s = (yy * src.width + xx) * 4;
          const dx = ox + xx;
          const dy = oy + yy;
          if (dx < 0 || dy < 0 || dx >= w || dy >= h) continue;
          const d = (dy * w + dx) * 4;
          merged[d] = src.data[s];
          merged[d + 1] = src.data[s + 1];
          merged[d + 2] = src.data[s + 2];
          merged[d + 3] = src.data[s + 3];
        }
      }
    };
    put(a.image, a.box.x - x, a.box.y - y);
    put(b.image, b.box.x - x, b.box.y - y);
    list.splice(bestIdx, 2, {
      box: { x, y, w, h },
      image: { width: w, height: h, data: merged, hasAlpha: false },
      binary: a.binary,
      order: bestIdx,
    });
  }
  return list.map((s, i) => ({ ...s, order: i }));
}

/** 把字符图拼成一张横向长条，加分隔，方便一次 AI 调用识别整串 */
export function buildStrip(segs: CharSegment[], gap = 6, bg: [number, number, number] = [255, 255, 255]): DecodedImage {
  if (segs.length === 0) {
    return { width: 1, height: 1, data: new Uint8Array([255, 255, 255, 255]), hasAlpha: false };
  }
  const h = Math.max(...segs.map((s) => s.image.height));
  const widths = segs.map((s) => s.image.width);
  const w = widths.reduce((a, b) => a + b, 0) + gap * (segs.length - 1);
  const out = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    out[i * 4] = bg[0];
    out[i * 4 + 1] = bg[1];
    out[i * 4 + 2] = bg[2];
    out[i * 4 + 3] = 255;
  }
  let ox = 0;
  for (const s of segs) {
    const oy = Math.floor((h - s.image.height) / 2);
    for (let y = 0; y < s.image.height; y++) {
      for (let x = 0; x < s.image.width; x++) {
        const sp = (y * s.image.width + x) * 4;
        const a = s.image.data[sp + 3] / 255;
        if (a === 0) continue;
        const dp = ((oy + y) * w + ox + x) * 4;
        out[dp] = Math.round(s.image.data[sp] * a + out[dp] * (1 - a));
        out[dp + 1] = Math.round(s.image.data[sp + 1] * a + out[dp + 1] * (1 - a));
        out[dp + 2] = Math.round(s.image.data[sp + 2] * a + out[dp + 2] * (1 - a));
      }
    }
    ox += s.image.width + gap;
  }
  return { width: w, height: h, data: out, hasAlpha: false };
}

/** 放大单字符小图（AI 对小图识别差，放大到 64px 高更稳） */
export function upscaleChar(img: DecodedImage, targetH = 64): DecodedImage {
  if (img.height >= targetH) return img;
  const k = targetH / img.height;
  return resizeNearest(img, Math.max(1, Math.round(img.width * k)), targetH);
}

/** 基于形态特征的粗分类（无 AI 时的兜底，只认数字与常见大写字母） */
export function shapeClassify(binary: DecodedImage): { ch: string; confidence: number } {
  const { width: w, height: h, data } = binary;
  const at = (x: number, y: number): number => (x < 0 || y < 0 || x >= w || y >= h ? 0 : data[(y * w + x) * 4] ? 0 : 1);

  let area = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) area += at(x, y);
  const boxArea = w * h;
  const fill = area / Math.max(1, boxArea);

  // 空洞数（欧拉数相关）：对背景做连通域，数量 > 1 说明有内洞
  const bgMask = new Uint8Array(boxArea);
  for (let i = 0; i < boxArea; i++) bgMask[i] = data[i * 4] ? 0 : 1;
  // 只统计不接触边框的背景连通域 = 洞
  const seen = new Uint8Array(boxArea);
  let holes = 0;
  const stack: number[] = [];
  for (let start = 0; start < boxArea; start++) {
    if (!bgMask[start] || seen[start]) continue;
    seen[start] = 1;
    stack.length = 0;
    stack.push(start);
    let touchesBorder = false;
    while (stack.length > 0) {
      const p = stack.pop() as number;
      const x = p % w;
      const y = (p - x) / w;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1) touchesBorder = true;
      for (const [dx, dy] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ]) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const np = ny * w + nx;
        if (bgMask[np] && !seen[np]) {
          seen[np] = 1;
          stack.push(np);
        }
      }
    }
    if (!touchesBorder) holes++;
  }

  // 投影特征
  const colTop: number[] = [];
  const colBot: number[] = [];
  for (let x = 0; x < w; x++) {
    let t = -1;
    let b = -1;
    for (let y = 0; y < h; y++) {
      if (at(x, y)) {
        if (t < 0) t = y;
        b = y;
      }
    }
    colTop.push(t < 0 ? -1 : t);
    colBot.push(b);
  }
  const hasLeftBar = colTop[0] >= 0 && colTop[0] < h * 0.2 && colBot[0] > h * 0.8;
  const aspect = w / Math.max(1, h);

  // 极简规则表
  if (holes >= 2) return { ch: '8', confidence: 0.5 };
  if (holes === 1) {
    if (fill > 0.55) return { ch: '0', confidence: 0.45 };
    if (aspect > 0.9) return { ch: 'D', confidence: 0.35 };
    return { ch: '4', confidence: 0.3 };
  }
  if (fill < 0.18) return { ch: '1', confidence: 0.35 };
  if (hasLeftBar && aspect < 0.7) return { ch: 'E', confidence: 0.3 };
  return { ch: '?', confidence: 0.15 };
}

/** 为点选类验证码生成候选目标框（每个候选 = 一个"可点击对象"） */
export interface ClickCandidate {
  box: { x: number; y: number; w: number; h: number };
  /** 归一化中心点 */
  center: { x: number; y: number };
  image: DecodedImage;
  area: number;
}

export function findClickCandidates(
  img: DecodedImage,
  opts: { minArea?: number; maxCandidates?: number; mergeDistance?: number } = {},
): ClickCandidate[] {
  const { width: w, height: h } = img;
  const gray = toGray(img);
  // 不要显式传 foregroundDark：binarize 的 autoInvert 只在 foregroundDark === undefined 时
  // 才按前景占比自动选极性。写死 true 会让"浅色字压在深底"的验证码把背景当成前景，
  // 整张图塌成一个连通域（实测 recall 直接归零）。交给自动判定，深字压白底的结果不变。
  const edgeLike = binarize(gray, w, h, { autoInvert: true });
  let mask = edgeLike.mask;
  mask = open(mask, w, h, 1);
  mask = close(mask, w, h, 1);

  const minArea = opts.minArea ?? Math.max(20, Math.floor((w * h) / 3000));
  const comps = connectedComponents(mask, w, h, 8).filter((c) => c.area >= minArea);
  const maxN = opts.maxCandidates ?? 12;

  const cands: ClickCandidate[] = comps.slice(0, maxN).map((c) => ({
    box: { x: c.minX, y: c.minY, w: c.width, h: c.height },
    center: { x: (c.minX + c.width / 2) / w, y: (c.minY + c.height / 2) / h },
    image: crop(img, c.minX, c.minY, c.width, c.height),
    area: c.area,
  }));
  return cands;
}

export { otsu, grayToImage };
