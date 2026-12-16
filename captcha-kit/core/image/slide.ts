/**
 * 滑块缺口定位 —— 纯算法，不依赖 AI。
 *
 * 核心思路（重写版）：
 *   缺口本质上是一个「有明确矩形边界的区域」，所以主通道用
 *   **矩形周长边缘积分**：在边缘图上滑动一个 pieceW×pieceH 的方框，
 *   累计四条边上的梯度幅值。真实缺口的四条边都强，分值显著高于背景纹理。
 *   这比单纯列投影稳健得多——列投影会被背景里的强竖边带偏。
 *
 * 辅助通道：
 *   1. 模板匹配（有拼图块时最可靠，NCC）
 *   2. 内外亮度差（缺口常被压暗/压亮，配合周长得分做加权）
 *   3. 列能量双峰（老办法，低权重兜底）
 */

import type { DecodedImage } from './png.ts';
import { toGray, resize } from './decode.ts';
import { sobel } from './preprocess.ts';

export interface GapDetection {
  /** 缺口在背景图中的像素框 */
  x: number;
  y: number;
  w: number;
  h: number;
  /** 滑块需要移动的水平距离（缺口左边 x） */
  distance: number;
  confidence: number;
  /** 各通道得分，便于调试 */
  channelScores: Record<string, number>;
}

/** 列能量曲线：每列梯度幅值之和（归一化到 0~1） */
export function columnEnergy(edgeImg: Uint8Array, w: number, h: number): Float32Array {
  const e = new Float32Array(w);
  let max = 0;
  for (let x = 0; x < w; x++) {
    let s = 0;
    for (let y = 0; y < h; y++) s += edgeImg[y * w + x];
    e[x] = s;
    if (s > max) max = s;
  }
  if (max > 0) for (let x = 0; x < w; x++) e[x] /= max;
  return e;
}

/** 行能量曲线 */
export function rowEnergy(edgeImg: Uint8Array, w: number, h: number): Float32Array {
  const e = new Float32Array(h);
  let max = 0;
  for (let y = 0; y < h; y++) {
    let s = 0;
    for (let x = 0; x < w; x++) s += edgeImg[y * w + x];
    e[y] = s;
    if (s > max) max = s;
  }
  if (max > 0) for (let y = 0; y < h; y++) e[y] /= max;
  return e;
}

/**
 * 矩形周长得分图：对每个左上角 (x,y)，
 * 统计方框四条边（含 1px 内邻域）上的梯度幅值。
 * 用积分图（summed-area table）把单点计算降到 O(1)。
 */
function rectanglePerimeterScore(
  edge: Uint8Array,
  w: number,
  h: number,
  bw: number,
  bh: number,
): { score: Float32Array; sw: number; sh: number } {
  // 积分图
  const iw = w + 1;
  const sat = new Float64Array(iw * (h + 1));
  for (let y = 0; y < h; y++) {
    let rowSum = 0;
    for (let x = 0; x < w; x++) {
      rowSum += edge[y * w + x];
      sat[(y + 1) * iw + (x + 1)] = sat[y * iw + (x + 1)] + rowSum;
    }
  }
  const rectSum = (x0: number, y0: number, x1: number, y1: number): number => {
    // 含边界，[x0,x1) × [y0,y1)
    if (x1 <= x0 || y1 <= y0) return 0;
    const a = sat[y0 * iw + x0];
    const b = sat[y0 * iw + x1];
    const c = sat[y1 * iw + x0];
    const d = sat[y1 * iw + x1];
    return d - b - c + a;
  };

  const sw = w - bw + 1;
  const sh = h - bh + 1;
  const score = new Float32Array(Math.max(0, sw * sh));
  const t = 2; // 边带厚度

  for (let y = 0; y < sh; y++) {
    for (let x = 0; x < sw; x++) {
      const x1 = x + bw;
      const y1 = y + bh;
      // 上下边
      const top = rectSum(x, y, x1, Math.min(y + t, y1));
      const bottom = rectSum(x, Math.max(y1 - t, y), x1, y1);
      // 左右边（去掉已计入的角）
      const left = rectSum(x, y + t, Math.min(x + t, x1), Math.max(y1 - t, y + t));
      const right = rectSum(Math.max(x1 - t, x + t), y + t, x1, Math.max(y1 - t, y + t));
      // 归一化：按周长像素数
      const perim = 2 * (bw + bh);
      score[y * sw + x] = (top + bottom + left + right) / perim;
    }
  }
  return { score, sw, sh };
}

/** 在得分图上取 top-N 局部极大 */
function topPeaks(
  score: Float32Array,
  sw: number,
  sh: number,
  n: number,
  suppressRadius: number,
): Array<{ x: number; y: number; s: number }> {
  const idx: number[] = [];
  for (let i = 0; i < score.length; i++) if (score[i] > 0) idx.push(i);
  idx.sort((a, b) => score[b] - score[a]);

  const out: Array<{ x: number; y: number; s: number }> = [];
  for (const i of idx) {
    const x = i % sw;
    const y = (i - x) / sw;
    if (out.some((o) => Math.abs(o.x - x) <= suppressRadius && Math.abs(o.y - y) <= suppressRadius)) continue;
    out.push({ x, y, s: score[i] });
    if (out.length >= n) break;
  }
  return out;
}

/**
 * 归一化互相关模板匹配（灰度）。
 */
function matchTemplate(
  hay: Uint8Array,
  hayW: number,
  hayH: number,
  needle: Uint8Array,
  nW: number,
  nH: number,
  searchY: number,
  searchRangeY: number,
): { x: number; y: number; score: number } {
  const maxY = Math.min(hayH - nH, searchY + searchRangeY);
  const minY = Math.max(0, searchY - searchRangeY);
  let best = { x: 0, y: 0, score: -2 };
  if (maxY < minY || nW > hayW || nH > hayH) return best;

  const nn = nW * nH;
  let tSum = 0;
  for (let i = 0; i < nn; i++) tSum += needle[i];
  const tMean = tSum / nn;
  let tVar = 0;
  for (let i = 0; i < nn; i++) {
    const d = needle[i] - tMean;
    tVar += d * d;
  }
  const tNorm = Math.sqrt(tVar);
  if (tNorm < 1e-6) return { x: 0, y: 0, score: 0 };

  for (let y = minY; y <= maxY; y++) {
    for (let x = 0; x + nW <= hayW; x++) {
      let sSum = 0;
      let sSqSum = 0;
      let cross = 0;
      for (let r = 0; r < nH; r++) {
        const hrow = (y + r) * hayW + x;
        const trow = r * nW;
        for (let c = 0; c < nW; c++) {
          const hv = hay[hrow + c];
          sSum += hv;
          sSqSum += hv * hv;
          cross += hv * needle[trow + c];
        }
      }
      const sMean = sSum / nn;
      const sVar2 = sSqSum - nn * sMean * sMean;
      if (sVar2 < 1e-6) continue;
      const num = cross - nn * sMean * tMean;
      const sc = num / (Math.sqrt(sVar2) * tNorm);
      if (sc > best.score) best = { x, y, score: sc };
    }
  }
  return best;
}

/** 估计拼图块宽度：滑块验证码通常是 40~60px，按图高自适应 */
export function estimatePieceWidth(imgW: number, imgH: number): number {
  const guess = Math.round(imgH * 0.24);
  return Math.max(30, Math.min(Math.round(imgW * 0.2), guess));
}

export interface DetectOptions {
  /** 拼图块图（可选）。给了就优先用模板匹配 */
  piece?: DecodedImage;
  pieceW?: number;
  pieceH?: number;
  pieceY?: number;
  /** 排除贴边位置（滑块起点通常 x≈0，真缺口不会紧贴左边） */
  minX?: number;
  /** 是否只在水平方向搜索（大多数滑块验证码的拼图 y 固定） */
  fixedY?: number;
}

export function detectSlideGap(background: DecodedImage, opts: DetectOptions = {}): GapDetection {
  const w = background.width;
  const h = background.height;
  const gray = toGray(background);

  // 拼图块优先：裁掉透明/白边后，实际尺寸就是最可靠的 pieces 尺寸
  const trimmed = opts.piece ? trimPiece(opts.piece) : undefined;
  const pieceW = opts.pieceW ?? trimmed?.width ?? estimatePieceWidth(w, h);
  const pieceH = opts.pieceH ?? trimmed?.height ?? pieceW;
  const minX = opts.minX ?? Math.floor(w * 0.06);

  const channelScores: Record<string, number> = {};
  const edge = sobel(gray, w, h);

  // ── 通道 1：模板匹配（最可靠） ──
  let templateBest: { x: number; y: number; score: number } | undefined;
  if (trimmed) {
    const pg = toGray(trimmed);
    const cy = opts.pieceY ?? Math.floor((h - trimmed.height) / 2);
    templateBest = matchTemplate(gray, w, h, pg, trimmed.width, trimmed.height, cy, Math.floor(h * 0.35));
    channelScores['template'] = templateBest.score;
  }

  // ── 通道 2：矩形周长边缘积分 ──
  // 没有拼图块时无法预知缺口宽度，必须在宽度维度上一起搜索：
  // 尺寸不对的框只能贴上 3 条边（或贴到内壁），四边对齐的真正缺口得分最高。
  let bestRect = { x: 0, y: 0, s: -1, bw: pieceW, bh: pieceH };
  let bestScoreMap = { score: new Float32Array(0), sw: 0, sh: 0 };

  if (trimmed) {
    const r = rectanglePerimeterScore(edge, w, h, pieceW, pieceH);
    bestScoreMap = r;
    const peaks0 = topPeaks(r.score, r.sw, r.sh, 1, 0);
    bestRect = { x: peaks0[0]?.x ?? 0, y: peaks0[0]?.y ?? 0, s: peaks0[0]?.s ?? 0, bw: pieceW, bh: pieceH };
  } else {
    // 宽度搜索范围：图宽的 10%~35%，限制在 28~110px
    const minW = Math.max(24, Math.round(w * 0.1));
    const maxW = Math.min(110, Math.round(w * 0.35));
    const stepW = Math.max(2, Math.round((maxW - minW) / 20));
    for (let bw = minW; bw <= maxW; bw += stepW) {
      for (let bhRatio = 0; bhRatio < 2; bhRatio++) {
        const bh = bhRatio === 0 ? bw : Math.max(24, Math.round(bw * 0.78));
        if (bw > w - 4 || bh > h - 4) continue;
        const r = rectanglePerimeterScore(edge, w, h, bw, bh);
        // 归一化：用该图的最大值，使不同尺寸可比
        let mx = 0;
        for (let i = 0; i < r.score.length; i++) if (r.score[i] > mx) mx = r.score[i];
        if (mx <= 0) continue;
        const peaks0 = topPeaks(r.score, r.sw, r.sh, 1, 0);
        if (peaks0.length === 0) continue;
        const normalized = peaks0[0].s / mx;
        // 综合分：绝对强度 + 相对突出度
        const sc = peaks0[0].s * 0.6 + normalized * mx * 0.4;
        void sc;
        const quality = peaks0[0].s;
        if (quality > bestRect.s) {
          bestRect = { x: peaks0[0].x, y: peaks0[0].y, s: quality, bw, bh };
          bestScoreMap = r;
        }
      }
    }
    // 用选中的尺寸重算 pieceW/pieceH 供后续使用
    if (bestRect.s > 0) {
      // bestRect 的 bw/bh 即最终尺寸
    }
  }

  const w_piece = bestRect.bw;
  const h_piece = bestRect.bh;
  const score = bestScoreMap.score;
  const sw = bestScoreMap.sw;
  const sh = bestScoreMap.sh;

  // 归一化得分图
  let maxS = 0;
  for (let i = 0; i < score.length; i++) if (score[i] > maxS) maxS = score[i];
  if (maxS > 0) for (let i = 0; i < score.length; i++) score[i] /= maxS;

  // 按最终尺寸重新取候选峰
  const peaks = topPeaks(score, sw, sh, 8, Math.max(6, Math.floor(w_piece / 3)))
    .filter((p) => p.x >= minX && p.x + w_piece <= w);
  // 兜底：若过滤后为空（缺口贴左边），退回不过滤
  const usablePeaks = peaks.length > 0 ? peaks : topPeaks(score, sw, sh, 8, Math.max(6, Math.floor(w_piece / 3)));
  channelScores['rect'] = usablePeaks.length > 0 ? usablePeaks[0].s : 0;
  channelScores['rect_w'] = w_piece;

  // ── 通道 3：内外亮度差（辅助加权） ──
  const innerOuterScore = (x: number, y: number): number => {
    let inSum = 0;
    let inN = 0;
    for (let r = 2; r < h_piece - 2; r++) {
      for (let c = 2; c < w_piece - 2; c++) {
        inSum += gray[(y + r) * w + x + c];
        inN++;
      }
    }
    const inMean = inN > 0 ? inSum / inN : 0;
    // 外环
    let outSum = 0;
    let outN = 0;
    const ring = 6;
    for (let r = -ring; r < h_piece + ring; r++) {
      const yy = y + r;
      if (yy < 0 || yy >= h) continue;
      for (let c = -ring; c < w_piece + ring; c++) {
        const xx = x + c;
        if (xx < 0 || xx >= w) continue;
        if (r >= 0 && r < h_piece && c >= 0 && c < w_piece) continue;
        outSum += gray[yy * w + xx];
        outN++;
      }
    }
    const outMean = outN > 0 ? outSum / outN : inMean;
    return Math.abs(inMean - outMean);
  };

  // ── 融合打分 ──
  const candidates: Array<{ x: number; y: number; total: number; parts: string }> = [];
  for (const p of usablePeaks) {
    let total = 2.0 * p.s;
    const parts = [`rect=${p.s.toFixed(2)}`];

    if (templateBest) {
      const dx = Math.abs(p.x - templateBest.x);
      const dy = Math.abs(p.y - templateBest.y);
      // 与模板结果一致则大幅加权
      const agree = Math.max(0, 1 - (dx / (w_piece * 0.5) + dy / (h_piece * 0.5)));
      total += 3.0 * templateBest.score * agree;
      parts.push(`tpl_agree=${agree.toFixed(2)}`);
    }

    const io = innerOuterScore(p.x, p.y);
    const ioScaled = Math.min(1, io / 40);
    total += 0.8 * ioScaled;
    parts.push(`io=${io.toFixed(1)}`);

    candidates.push({ x: p.x, y: p.y, total, parts: parts.join(' ') });
  }

  // 有模板且模板得分很高时，直接以模板为准
  let bestX: number;
  let bestY: number;
  let confidence: number;

  // 精修：在候选位置附近做 ±6px 的逐点重算（去掉叠加时的取整误差）
  const refine = (x0: number, y0: number, radius = 6): { x: number; y: number; s: number } => {
    let bx = x0;
    let by = y0;
    let bs = -1;
    for (let dy = -radius; dy <= radius; dy++) {
      const y = Math.min(sh - 1, Math.max(0, y0 + dy));
      for (let dx = -radius; dx <= radius; dx++) {
        const x = Math.min(sw - 1, Math.max(0, x0 + dx));
        const s = score[y * sw + x];
        // 轻微惩罚偏离原候选的距离，避免在得分平台上乱漂
        const penal = 1 - 0.01 * (Math.abs(dx) + Math.abs(dy));
        const v = s * penal;
        if (v > bs) {
          bs = v;
          bx = x;
          by = y;
        }
      }
    }
    return { x: bx, y: by, s: bs };
  };

  if (templateBest && templateBest.score > 0.55 && templateBest.x >= minX) {
    const r = refine(templateBest.x, templateBest.y, 3);
    bestX = r.x;
    bestY = r.y;
    confidence = Math.min(1, templateBest.score);
    channelScores['winner'] = 1;
  } else if (candidates.length > 0) {
    candidates.sort((a, b) => b.total - a.total);
    const r = refine(candidates[0].x, candidates[0].y, 6);
    bestX = r.x;
    bestY = r.y;
    const second = candidates[1]?.total ?? 0;
    const lead = candidates[0].total > 0 ? (candidates[0].total - second) / candidates[0].total : 0;
    confidence = Math.max(0, Math.min(1, 0.5 * (candidates[0].total / 3) + 0.5 * lead));
    channelScores['winner'] = 0;
  } else {
    bestX = minX;
    bestY = Math.floor((h - h_piece) / 2);
    confidence = 0;
  }

  return {
    x: bestX,
    y: bestY,
    w: w_piece,
    h: h_piece,
    distance: bestX,
    confidence,
    channelScores,
  };
}

/**
 * 裁剪拼图块的有效区域。
 *
 * 关键：拼图块的外描边（常见纯白/纯黑 2px）**必须保留**——
 * 它和背景缺口的描边是同一套视觉边界，裁掉会导致宽度偏小、匹配位置右移。
 * 只有当外围是「透明」或「大面积同色留白（≥3px）」时才裁。
 */
export function trimPiece(piece: DecodedImage): DecodedImage {
  const { width: w, height: h, data } = piece;

  // 透明图：按 alpha 裁
  if (piece.hasAlpha) {
    let minX = w;
    let minY = h;
    let maxX = -1;
    let maxY = -1;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (data[(y * w + x) * 4 + 3] > 24) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (maxX < minX || maxY < minY) return piece;
    return cropPiece(piece, minX, minY, maxX - minX + 1, maxY - minY + 1);
  }

  // 不透明图：只检测「连续 >=3px 的同色留白带」
  const pad = Math.max(3, Math.round(Math.min(w, h) * 0.06));
  const px = (x: number, y: number): [number, number, number] => {
    const o = (y * w + x) * 4;
    return [data[o], data[o + 1], data[o + 2]];
  };
  const same = (a: [number, number, number], b: [number, number, number], tol = 6): boolean =>
    Math.abs(a[0] - b[0]) <= tol && Math.abs(a[1] - b[1]) <= tol && Math.abs(a[2] - b[2]) <= tol;

  const corner = px(0, 0);
  let top = 0;
  while (top < Math.floor(h / 3) && Array.from({ length: w }, (_, x) => px(x, top)).every((c) => same(c, corner))) top++;
  let bottom = h - 1;
  while (bottom > Math.floor((2 * h) / 3) && Array.from({ length: w }, (_, x) => px(x, bottom)).every((c) => same(c, corner))) bottom--;
  let left = 0;
  while (left < Math.floor(w / 3) && Array.from({ length: h }, (_, y) => px(left, y)).every((c) => same(c, corner))) left++;
  let right = w - 1;
  while (right > Math.floor((2 * w) / 3) && Array.from({ length: h }, (_, y) => px(right, y)).every((c) => same(c, corner))) right--;

  const cw = right - left + 1;
  const ch = bottom - top + 1;
  // 裁掉不足 pad 视为描边/内容，保留原图
  if (left < pad && top < pad && w - 1 - right < pad && h - 1 - bottom < pad) return piece;
  if (cw <= 8 || ch <= 8) return piece;
  return cropPiece(piece, left, top, cw, ch);
}

function cropPiece(piece: DecodedImage, x: number, y: number, w: number, h: number): DecodedImage {
  if (x === 0 && y === 0 && w === piece.width && h === piece.height) return piece;
  const out = new Uint8Array(w * h * 4);
  for (let r = 0; r < h; r++) {
    const src = ((y + r) * piece.width + x) * 4;
    out.set(piece.data.subarray(src, src + w * 4), r * w * 4);
  }
  return { width: w, height: h, data: out, hasAlpha: piece.hasAlpha };
}

/** 把检测框画到图上（debug 用） */
export function drawBox(
  img: DecodedImage,
  box: { x: number; y: number; w: number; h: number },
  color: [number, number, number] = [255, 0, 0],
): DecodedImage {
  const out = img.data.slice();
  const plot = (x: number, y: number): void => {
    if (x < 0 || y < 0 || x >= img.width || y >= img.height) return;
    const o = (y * img.width + x) * 4;
    out[o] = color[0];
    out[o + 1] = color[1];
    out[o + 2] = color[2];
    out[o + 3] = 255;
  };
  const t = 2;
  for (let d = 0; d < t; d++) {
    for (let x = box.x; x < box.x + box.w; x++) {
      plot(x, box.y + d);
      plot(x, box.y + box.h - 1 - d);
    }
    for (let y = box.y; y < box.y + box.h; y++) {
      plot(box.x + d, y);
      plot(box.x + box.w - 1 - d, y);
    }
  }
  return { width: img.width, height: img.height, data: out, hasAlpha: img.hasAlpha };
}

/** 缩放后检测的坐标回映射到原图 */
export function scaleDetection(d: GapDetection, fromW: number, toW: number): GapDetection {
  const k = toW / fromW;
  return {
    ...d,
    x: Math.round(d.x * k),
    y: Math.round(d.y * k),
    w: Math.round(d.w * k),
    h: Math.round(d.h * k),
    distance: Math.round(d.distance * k),
  };
}

/** 便于外部按最长边缩放后再检测 */
export function prepareForDetection(img: DecodedImage, maxSide = 340): { img: DecodedImage; scale: number } {
  const longest = Math.max(img.width, img.height);
  if (longest <= maxSide) return { img, scale: 1 };
  const k = maxSide / longest;
  const w = Math.max(1, Math.round(img.width * k));
  const h = Math.max(1, Math.round(img.height * k));
  return { img: resize(img, w, h), scale: k };
}
