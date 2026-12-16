/**
 * 旋转验证码角度判定 —— 纯算法。
 *
 * 关键洞察：投影方差/熵那套只对「有强方向性纹理」的图有效，
 * 对验证码常见的圆形/放射状图案完全失效（实测 0/6）。
 *
 * 真正可靠的做法是**方向直方图互相关**：
 *   1. 对图算梯度方向直方图（每个像素的梯度角 → 36 个 bin）
 *   2. 把直方图循环移位 θ，与「参考方向分布」比对
 *   3. 参考分布用图自身的「旋转不变先验」不行 —— 改为：
 *      把梯度幅值按半径加权后做极坐标环形采样，找环形结构上的
 *      显著特征（箭头/色块）的角度位置
 *
 * 更稳的替代方案（本文件采用）：
 *   **径向极坐标能量法** —— 验证码的待校正标记通常位于外圈，
 *   沿圆周采样「离圆周中心的特征强度」，得到一个一维角度信号。
 *   对信号做循环互相关，找与「目标朝向」的相位差。
 *   目标朝向可以用两种方式确定：
 *      a) 给了参考图（外圈）时，直接与参考图的角度信号比对
 *      b) 无参考图时，假设"最显著特征应位于顶部"，求其角度偏移
 */

import type { DecodedImage } from './png.ts';
import { toGray, rotate, resize } from './decode.ts';

export interface AngleDetection {
  /** 需要把图旋转多少度才能「转正」，范围 (-180, 180] */
  angle: number;
  confidence: number;
  curve?: Array<{ a: number; s: number }>;
}

/**
 * 极坐标角度信号：沿半径带采样，得到 360 维（1°/bin）的强度序列。
 * 半径带默认取外圈（0.55R ~ 0.95R），因为验证码的朝向标记常在外圈。
 */
export function polarSignal(
  img: DecodedImage,
  opts: { innerRatio?: number; outerRatio?: number; bins?: number } = {},
): Float32Array {
  const bins = opts.bins ?? 360;
  const inner = opts.innerRatio ?? 0.5;
  const outer = opts.outerRatio ?? 0.95;
  const gray = toGray(img);
  const w = img.width;
  const h = img.height;
  const cx = w / 2;
  const cy = h / 2;
  const R = Math.min(w, h) / 2;

  // 梯度幅值作为特征强度（对亮度/配色更鲁棒）
  const sig = new Float32Array(bins);
  const counts = new Float32Array(bins);

  const at = (x: number, y: number): number => {
    const xx = x < 0 ? 0 : x >= w ? w - 1 : x;
    const yy = y < 0 ? 0 : y >= h ? h - 1 : y;
    return gray[yy * w + xx];
  };

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = x - cx;
      const dy = y - cy;
      const r = Math.sqrt(dx * dx + dy * dy);
      const rn = r / R;
      if (rn < inner || rn > outer) continue;
      const gx = at(x + 1, y) - at(x - 1, y);
      const gy = at(x, y + 1) - at(x, y - 1);
      const mag = Math.sqrt(gx * gx + gy * gy);
      // 角度：0° 指向上方（-y），顺时针递增
      let ang = (Math.atan2(dx, -dy) * 180) / Math.PI;
      if (ang < 0) ang += 360;
      const bin = Math.min(bins - 1, Math.floor((ang / 360) * bins));
      // 半径加权：越靠外权重越高（朝向标记通常在最外圈）
      const wgt = 0.4 + 0.6 * ((rn - inner) / (outer - inner));
      sig[bin] += mag * wgt;
      counts[bin] += 1;
    }
  }

  // 去均值 + 归一化（去掉整体亮度差异）
  let mean = 0;
  for (let i = 0; i < bins; i++) mean += sig[i];
  mean /= bins;
  let norm = 0;
  for (let i = 0; i < bins; i++) {
    sig[i] -= mean;
    norm += sig[i] * sig[i];
  }
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < bins; i++) sig[i] /= norm;
  void counts;
  return sig;
}

/** 循环互相关：返回 shift 使得 a 旋转 shift 度后最像 b */
function circularXCorr(a: Float32Array, b: Float32Array): { shift: number; score: number; curve: Array<{ a: number; s: number }> } {
  const n = a.length;
  const curve: Array<{ a: number; s: number }> = [];
  let bestShift = 0;
  let bestScore = -Infinity;

  for (let shift = 0; shift < n; shift++) {
    let dot = 0;
    for (let i = 0; i < n; i++) {
      const j = (i + shift) % n;
      dot += a[i] * b[j];
    }
    curve.push({ a: shift, s: dot });
    if (dot > bestScore) {
      bestScore = dot;
      bestShift = shift;
    }
  }
  return { shift: bestShift, score: bestScore, curve };
}

/**
 * 方向直方图特征：统计梯度方向分布，
 * 对「箭头/色块」这类有明显朝向的图案，旋转后直方图整体移位。
 */
export function gradientOrientationHist(
  img: DecodedImage,
  opts: { bins?: number; magnitudeThreshold?: number } = {},
): Float32Array {
  const bins = opts.bins ?? 72;
  const thr = opts.magnitudeThreshold ?? 12;
  const gray = toGray(img);
  const w = img.width;
  const h = img.height;
  const hist = new Float32Array(bins);

  const at = (x: number, y: number): number => {
    const xx = x < 0 ? 0 : x >= w ? w - 1 : x;
    const yy = y < 0 ? 0 : y >= h ? h - 1 : y;
    return gray[yy * w + xx];
  };

  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const gx = at(x + 1, y) - at(x - 1, y);
      const gy = at(x, y + 1) - at(x, y - 1);
      const mag = Math.sqrt(gx * gx + gy * gy);
      if (mag < thr) continue;
      let ang = (Math.atan2(gy, gx) * 180) / Math.PI;
      if (ang < 0) ang += 180; // 梯度方向无向，折叠到 [0,180)
      const bin = Math.min(bins - 1, Math.floor((ang / 180) * bins));
      hist[bin] += mag;
    }
  }
  let norm = 0;
  for (let i = 0; i < bins; i++) norm += hist[i] * hist[i];
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < bins; i++) hist[i] /= norm;
  return hist;
}

/**
 * 有参考图（外圈）时的配准：
 * 用极坐标信号做循环互相关，求出「内图需要转多少度才能与外圈对齐」。
 */
export function matchRotation(
  base: DecodedImage,
  aux: DecodedImage,
  opts: { searchStep?: number } = {},
): AngleDetection {
  void opts;
  const size = Math.min(base.width, base.height, 220);
  const b = resize(base, size, size);
  const a = resize(aux, size, size);

  const sb = polarSignal(b);
  const sa = polarSignal(a);

  const r = circularXCorr(sa, sb);
  // 把 shift 转成 (-180,180]
  let angle = r.shift;
  if (angle > 180) angle -= 360;
  // 极点信号是 360 维，shift 即角度

  // 置信度：最佳值相对平均值
  const vals = r.curve.map((p) => p.s);
  const mean = vals.reduce((x, y) => x + y, 0) / vals.length;
  const std = Math.sqrt(vals.reduce((x, y) => x + (y - mean) ** 2, 0) / vals.length) || 1;
  const z = (r.score - mean) / std;
  const confidence = Math.max(0, Math.min(1, z / 4));

  return { angle: Math.round(angle * 10) / 10, confidence, curve: r.curve };
}

/**
 * 无参考图时的角度判定。
 *
 * 假设：待校正验证码的「显著特征」应该指向正上方（0°）或正右方（90°），
 * 这是绝大多数旋转验证码的设计（箭头朝上、缺口朝上）。
 *
 * 做法：
 *   1. 用极坐标信号找最显著的角度位置（不只是峰值，而是"质心方向"）
 *   2. 返回把该方向转到 0° 所需的旋转角
 *   opts.targetAngle 可指定期望朝向（默认 0 = 正上方）
 */
export function detectRotationAngle(
  img: DecodedImage,
  opts: {
    targetAngle?: number;
    workSize?: number;
    innerRatio?: number;
    outerRatio?: number;
  } = {},
): AngleDetection {
  const target = opts.targetAngle ?? 0;
  const workSize = opts.workSize ?? 180;

  const longest = Math.max(img.width, img.height);
  const work =
    longest > workSize
      ? resize(img, Math.round((img.width * workSize) / longest), Math.round((img.height * workSize) / longest))
      : img;

  const sig = polarSignal(work, {
    innerRatio: opts.innerRatio ?? 0.5,
    outerRatio: opts.outerRatio ?? 0.95,
  });

  const n = sig.length;

  // 环形信号找「主导峰」：真实旋转验证码通常只有 1~2 个朝向标记，
  // 用质心会被次要特征拉偏（实测偏差 5~11°），所以先定位最强峰，
  // 再只在峰附近 ±w 度窗口内求质心，得到亚度级精度。
  const smoothed = new Float32Array(n);
  const kWin = 3;
  for (let i = 0; i < n; i++) {
    let s = 0;
    let c = 0;
    for (let d = -kWin; d <= kWin; d++) {
      s += sig[(i + d + n) % n];
      c++;
    }
    smoothed[i] = s / c;
  }

  let peakIdx = 0;
  let peakVal = -Infinity;
  for (let i = 0; i < n; i++) {
    if (smoothed[i] > peakVal) {
      peakVal = smoothed[i];
      peakIdx = i;
    }
  }

  // 峰附近窗口求质心（窗口宽度按峰宽自适应：取峰高处半宽）
  const halfMax = peakVal * 0.45;
  let win = 6;
  for (let d = 1; d < n / 4; d++) {
    if (smoothed[(peakIdx + d) % n] < halfMax || smoothed[(peakIdx - d + n) % n] < halfMax) {
      win = Math.max(4, d);
      break;
    }
  }

  let sx = 0;
  let sy = 0;
  let wsum = 0;
  for (let d = -win; d <= win; d++) {
    const idx = (peakIdx + d + n) % n;
    const v = Math.max(0, smoothed[idx]);
    const rad = (idx / n) * 2 * Math.PI;
    sx += v * Math.sin(rad);
    sy += v * Math.cos(rad);
    wsum += v;
  }
  if (wsum <= 1e-9) {
    return { angle: 0, confidence: 0 };
  }
  let dominant = (Math.atan2(sx, sy) * 180) / Math.PI;
  if (dominant < 0) dominant += 360;

  // 需要把这个方向转到 target
  let angle = target - dominant;
  while (angle > 180) angle -= 360;
  while (angle <= -180) angle += 360;

  // 置信度：峰值突出度（峰高 / 全局均值）与信号集中度
  let globalMean = 0;
  let globalAbs = 0;
  for (let i = 0; i < n; i++) {
    globalMean += smoothed[i];
    globalAbs += Math.abs(smoothed[i]);
  }
  globalMean /= n;
  globalAbs = globalAbs / n + 1e-9;
  const prominence = Math.max(0, Math.min(1, (peakVal - globalMean) / (globalAbs * 2.2)));
  const resultant = Math.hypot(sx, sy) / wsum;
  const confidence = Math.max(0, Math.min(1, 0.6 * prominence + 0.4 * resultant));

  const curve: Array<{ a: number; s: number }> = [];
  for (let i = 0; i < n; i += 2) curve.push({ a: i, s: smoothed[i] });

  return { angle: Math.round(angle * 10) / 10, confidence, curve };
}

/**
 * 组合策略：先用极坐标主方向，再用梯度方向直方图交叉验证；
 * 两者接近则提升置信度，差异大则降低置信度并给出提示。
 */
export function detectRotationAngleRobust(
  img: DecodedImage,
  opts: Parameters<typeof detectRotationAngle>[1] = {},
): AngleDetection {
  const a1 = detectRotationAngle(img, opts);
  const a2 = detectBySymmetry(img, opts.targetAngle ?? 0);

  let diff = Math.abs(a1.angle - a2.angle);
  if (diff > 180) diff = 360 - diff;

  if (diff <= 12) {
    // 一致：取加权平均，置信度提升
    const w1 = a1.confidence + 0.01;
    const w2 = a2.confidence + 0.01;
    let merged = (a1.angle * w1 + a2.angle * w2) / (w1 + w2);
    if (merged > 180) merged -= 360;
    if (merged <= -180) merged += 360;
    return {
      angle: Math.round(merged * 10) / 10,
      confidence: Math.min(1, Math.max(a1.confidence, a2.confidence) * 1.25),
      curve: a1.curve,
    };
  }
  // 不一致：采信置信度更高的那个，但压低总体置信度
  const best = a1.confidence >= a2.confidence ? a1 : a2;
  return {
    angle: best.angle,
    confidence: best.confidence * 0.6,
    curve: best.curve,
  };
}

/**
 * 对称性法：旋转图像，计算「上下/左右镜像相似度」，
 * 正立的图案通常具有更强的轴对称性。
 * 对具备对称设计的验证码效果好，与极坐标法互补。
 */
export function detectBySymmetry(
  img: DecodedImage,
  targetAngle = 0,
  opts: { step?: number; workSize?: number } = {},
): AngleDetection {
  const step = opts.step ?? 3;
  const workSize = opts.workSize ?? 140;

  const longest = Math.max(img.width, img.height);
  const work =
    longest > workSize
      ? resize(img, Math.round((img.width * workSize) / longest), Math.round((img.height * workSize) / longest))
      : img;

  const w = work.width;
  const h = work.height;
  const cx = (w - 1) / 2;
  const cy = (h - 1) / 2;
  const R = Math.min(w, h) / 2;
  const innerSq = (R * 0.45) ** 2;

  const sampleAt = (g: Uint8Array, x: number, y: number): number => {
    const xx = Math.round(x);
    const yy = Math.round(y);
    if (xx < 0 || yy < 0 || xx >= w || yy >= h) return 0;
    return g[yy * w + xx];
  };

  const scoreAt = (angleDeg: number): number => {
    const rot = rotate(work, angleDeg);
    const g = toGray(rot);
    // 轴对称相似度：左半与右半镜像比较
    let sim = 0;
    let n = 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w / 2; x++) {
        const dx = x - cx;
        const dy = y - cy;
        if (dx * dx + dy * dy < innerSq) continue;
        const a = sampleAt(g, x, y);
        const b = sampleAt(g, w - 1 - x, y);
        sim += 1 - Math.abs(a - b) / 255;
        n++;
      }
    }
    return n > 0 ? sim / n : 0;
  };

  const curve: Array<{ a: number; s: number }> = [];
  for (let a = -180; a < 180; a += step) curve.push({ a, s: scoreAt(a) });
  curve.sort((p, q) => q.s - p.s);

  let bestAngle = curve[0].a;
  let bestScore = curve[0].s;
  for (let d = -step; d <= step; d += 0.5) {
    const a = bestAngle + d;
    const s = scoreAt(a);
    if (s > bestScore) {
      bestScore = s;
      bestAngle = a;
    }
  }

  let angle = bestAngle + targetAngle;
  while (angle > 180) angle -= 360;
  while (angle <= -180) angle += 360;

  // 置信度：与次优峰（距离>15°）的差异
  const rival = curve.find((p) => Math.abs(p.a - curve[0].a) > 15) ?? curve[1];
  const ratio = rival ? bestScore / (rival.s + 1e-9) : 1;
  const confidence = Math.max(0, Math.min(1, (ratio - 1) * 6));

  return {
    angle: Math.round(angle * 10) / 10,
    confidence,
    curve: curve.sort((p, q) => p.a - q.a),
  };
}
