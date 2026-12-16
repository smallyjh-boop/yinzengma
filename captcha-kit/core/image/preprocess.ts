/**
 * 图像预处理 —— 纯 TS。
 *
 * 验证码图像的特点：小尺寸、强噪声、干扰线、低对比度、彩色背景。
 * 所以流程固定为：灰度 → 对比度拉伸 → 二值(OTSU) → 去噪 → 连通域 → 切分。
 * 每个步骤都可单独调用，方便调参和 debug 出图。
 */

export interface BinaryResult {
  /** 0/1 掩码，1 表示前景（文字/缺口等"内容"） */
  mask: Uint8Array;
  /** 使用的阈值 */
  threshold: number;
  width: number;
  height: number;
}

// ── 直方图与 OTSU ─────────────────────────────────────────────────────────
export function histogram(gray: Uint8Array): Uint32Array {
  const h = new Uint32Array(256);
  for (let i = 0; i < gray.length; i++) h[gray[i]]++;
  return h;
}

/** OTSU 最大类间方差阈值 */
export function otsu(gray: Uint8Array): number {
  const hist = histogram(gray);
  const total = gray.length;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];

  let sumB = 0;
  let wB = 0;
  let maxVar = -1;
  let threshold = 128;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > maxVar) {
      maxVar = between;
      threshold = t;
    }
  }
  return threshold;
}

/** 对比度拉伸：把 [p1,p99] 拉满到 [0,255] */
export function stretch(gray: Uint8Array, lowPct = 0.02, highPct = 0.98): Uint8Array {
  const hist = histogram(gray);
  const total = gray.length;
  let acc = 0;
  let lo = 0;
  let hi = 255;
  for (let i = 0; i < 256; i++) {
    acc += hist[i];
    if (acc >= total * lowPct) {
      lo = i;
      break;
    }
  }
  acc = 0;
  for (let i = 255; i >= 0; i--) {
    acc += hist[i];
    if (acc >= total * (1 - highPct)) {
      hi = i;
      break;
    }
  }
  if (hi <= lo) return gray.slice();
  const scale = 255 / (hi - lo);
  const out = new Uint8Array(gray.length);
  for (let i = 0; i < gray.length; i++) {
    const v = (gray[i] - lo) * scale;
    out[i] = v < 0 ? 0 : v > 255 ? 255 : v | 0;
  }
  return out;
}

/** 3x3 中值滤波（去椒盐噪点），边界复制 */
export function median3(gray: Uint8Array, w: number, h: number): Uint8Array {
  const out = new Uint8Array(gray.length);
  const win = new Uint8Array(9);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let n = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy < 0 ? 0 : y + dy >= h ? h - 1 : y + dy;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx < 0 ? 0 : x + dx >= w ? w - 1 : x + dx;
          win[n++] = gray[yy * w + xx];
        }
      }
      // 9 元素插入排序取中值
      for (let i = 1; i < 9; i++) {
        const v = win[i];
        let j = i - 1;
        while (j >= 0 && win[j] > v) {
          win[j + 1] = win[j];
          j--;
        }
        win[j + 1] = v;
      }
      out[y * w + x] = win[4];
    }
  }
  return out;
}

/** 3x3 均值模糊 */
export function boxBlur3(gray: Uint8Array, w: number, h: number): Uint8Array {
  const out = new Uint8Array(gray.length);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let sum = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy < 0 ? 0 : y + dy >= h ? h - 1 : y + dy;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx < 0 ? 0 : x + dx >= w ? w - 1 : x + dx;
          sum += gray[yy * w + xx];
        }
      }
      out[y * w + x] = (sum / 9) | 0;
    }
  }
  return out;
}

/**
 * 二值化。foregroundDark=true 表示"暗的是内容"（黑字白底），
 * false 表示"亮的是内容"（白字黑底 / 高光缺口）。
 * 内部会自动判断哪个方向的前景占比更小（验证码内容通常占少数像素）。
 */
export function binarize(
  gray: Uint8Array,
  w: number,
  h: number,
  opts: { threshold?: number; foregroundDark?: boolean; autoInvert?: boolean } = {},
): BinaryResult {
  const thr = opts.threshold ?? otsu(gray);
  const auto = opts.autoInvert !== false;

  let mask = new Uint8Array(gray.length);
  let fgCount = 0;
  if (opts.foregroundDark === undefined && auto) {
    // 先按"暗为前景"统计
    for (let i = 0; i < gray.length; i++) if (gray[i] <= thr) fgCount++;
  }
  let dark = opts.foregroundDark ?? true;
  if (opts.foregroundDark === undefined && auto) {
    dark = fgCount <= gray.length / 2;
  }

  for (let i = 0; i < gray.length; i++) {
    mask[i] = dark ? (gray[i] <= thr ? 1 : 0) : (gray[i] > thr ? 1 : 0);
  }
  void w;
  void h;
  return { mask, threshold: thr, width: w, height: h };
}

/** 反相掩码 */
export function invertMask(mask: Uint8Array): Uint8Array {
  const out = new Uint8Array(mask.length);
  for (let i = 0; i < mask.length; i++) out[i] = mask[i] ? 0 : 1;
  return out;
}

/**
 * 按连通域面积去噪：移除面积 < minArea 的连通域（噪点），
 * 以及面积 > maxArea 的连通域（通常是背景/边框）。
 */
export function denoiseByArea(
  mask: Uint8Array,
  w: number,
  h: number,
  opts: { minArea?: number; maxArea?: number } = {},
): Uint8Array {
  const minArea = opts.minArea ?? 4;
  const maxArea = opts.maxArea ?? Math.floor(w * h * 0.8);
  const comps = connectedComponents(mask, w, h);
  const keep = new Uint8Array(mask.length);
  for (const c of comps) {
    if (c.area < minArea || c.area > maxArea) continue;
    for (const idx of c.indices) keep[idx] = 1;
  }
  return keep;
}

// ── 连通域 ────────────────────────────────────────────────────────────────
export interface ConnectedComponent {
  /** 像素索引列表 */
  indices: number[];
  area: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  width: number;
  height: number;
  /** 质心 */
  cx: number;
  cy: number;
}

/**
 * 连通域标记（8 邻接，迭代式洪水填充，避免递归爆栈）。
 * 返回按面积降序排列的连通域。
 */
export function connectedComponents(
  mask: Uint8Array,
  w: number,
  h: number,
  connectivity: 4 | 8 = 8,
): ConnectedComponent[] {
  const visited = new Uint8Array(mask.length);
  const comps: ConnectedComponent[] = [];
  const stack: number[] = [];

  const neigh8 = [-w - 1, -w, -w + 1, -1, 1, w - 1, w, w + 1];
  const neigh4 = [-w, -1, 1, w];

  for (let start = 0; start < mask.length; start++) {
    if (!mask[start] || visited[start]) continue;
    visited[start] = 1;
    stack.length = 0;
    stack.push(start);
    const indices: number[] = [];
    let minX = w;
    let minY = h;
    let maxX = -1;
    let maxY = -1;
    let sumX = 0;
    let sumY = 0;

    while (stack.length > 0) {
      const p = stack.pop() as number;
      indices.push(p);
      const x = p % w;
      const y = (p - x) / w;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      sumX += x;
      sumY += y;

      const neigh = connectivity === 8 ? neigh8 : neigh4;
      for (let k = 0; k < neigh.length; k++) {
        const np = p + neigh[k];
        if (np < 0 || np >= mask.length) continue;
        // 8 邻接要防止跨行环绕
        if (connectivity === 8 && k !== 3 && k !== 4) {
          const nx = np % w;
          if (Math.abs(nx - x) > 1) continue;
        }
        if (mask[np] && !visited[np]) {
          visited[np] = 1;
          stack.push(np);
        }
      }
    }

    comps.push({
      indices,
      area: indices.length,
      minX,
      minY,
      maxX,
      maxY,
      width: maxX - minX + 1,
      height: maxY - minY + 1,
      cx: sumX / indices.length,
      cy: sumY / indices.length,
    });
  }

  comps.sort((a, b) => b.area - a.area);
  return comps;
}

/** 形态学腐蚀（3x3） */
export function erode(mask: Uint8Array, w: number, h: number): Uint8Array {
  const out = new Uint8Array(mask.length);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let all = 1;
      for (let dy = -1; dy <= 1 && all; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) {
          all = 0;
          break;
        }
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= w || !mask[yy * w + xx]) {
            all = 0;
            break;
          }
        }
      }
      out[y * w + x] = all;
    }
  }
  return out;
}

/** 形态学膨胀（3x3） */
export function dilate(mask: Uint8Array, w: number, h: number): Uint8Array {
  const out = new Uint8Array(mask.length);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let any = 0;
      for (let dy = -1; dy <= 1 && !any; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= w) continue;
          if (mask[yy * w + xx]) {
            any = 1;
            break;
          }
        }
      }
      out[y * w + x] = any;
    }
  }
  return out;
}

/** 开运算：先去小噪点，再补回主体 */
export function open(mask: Uint8Array, w: number, h: number, times = 1): Uint8Array {
  let m = mask;
  for (let i = 0; i < times; i++) m = erode(m, w, h);
  for (let i = 0; i < times; i++) m = dilate(m, w, h);
  return m;
}

/** 闭运算：填补主体内部小孔 */
export function close(mask: Uint8Array, w: number, h: number, times = 1): Uint8Array {
  let m = mask;
  for (let i = 0; i < times; i++) m = dilate(m, w, h);
  for (let i = 0; i < times; i++) m = erode(m, w, h);
  return m;
}

// ── 干扰线去除 ────────────────────────────────────────────────────────────
/**
 * 干扰线去除：干扰线通常细长、横跨整图。
 * 策略：对每个连通域，若其外接框「长宽比极端」且「填充率低」（细线特征），
 * 或长度接近整图宽度/高度，则判为干扰线剔除。
 */
export function removeInterferenceLines(
  mask: Uint8Array,
  w: number,
  h: number,
  opts: { thinRatio?: number; spanRatio?: number; minFill?: number } = {},
): Uint8Array {
  const thinRatio = opts.thinRatio ?? 8; // 长宽比超过 8 视为细长
  const spanRatio = opts.spanRatio ?? 0.6; // 跨越 60% 以上宽度/高度
  const minFill = opts.minFill ?? 0.35; // 填充率低于此值视为细线

  const comps = connectedComponents(mask, w, h);
  const out = mask.slice();
  for (const c of comps) {
    const longSide = Math.max(c.width, c.height);
    const shortSide = Math.max(1, Math.min(c.width, c.height));
    const fill = c.area / (c.width * c.height);
    const spans = c.width >= w * spanRatio || c.height >= h * spanRatio;
    const thin = longSide / shortSide >= thinRatio;
    if (spans && (thin || fill < minFill)) {
      for (const idx of c.indices) out[idx] = 0;
    }
  }
  return out;
}

/**
 * 逐列投影切分：适合单行文字码。
 * 返回 x 区间（含头不含尾），自动合并间隔过小的碎片。
 */
export function splitByColumns(
  mask: Uint8Array,
  w: number,
  h: number,
  opts: { minGap?: number; minWidth?: number; noiseRatio?: number } = {},
): Array<{ x0: number; x1: number; y0: number; y1: number }> {
  const minGap = opts.minGap ?? 1;
  const minWidth = opts.minWidth ?? 2;
  const noiseRatio = opts.noiseRatio ?? 0.02;
  const minPixels = Math.max(1, Math.floor(h * noiseRatio));

  // 列投影
  const colSum = new Int32Array(w);
  const rowSum = new Int32Array(h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (mask[y * w + x]) {
        colSum[x]++;
        rowSum[y]++;
      }
    }
  }

  const runs: Array<{ x0: number; x1: number }> = [];
  let start = -1;
  for (let x = 0; x < w; x++) {
    const has = colSum[x] >= minPixels;
    if (has && start < 0) start = x;
    if (!has && start >= 0) {
      runs.push({ x0: start, x1: x });
      start = -1;
    }
  }
  if (start >= 0) runs.push({ x0: start, x1: w });

  // 合并间隔小于 minGap 的相邻段
  const merged: Array<{ x0: number; x1: number }> = [];
  for (const r of runs) {
    const last = merged[merged.length - 1];
    if (last && r.x0 - last.x1 <= minGap) {
      last.x1 = r.x1;
    } else {
      merged.push({ ...r });
    }
  }

  // 过滤过窄的碎片
  const filtered = merged.filter((r) => r.x1 - r.x0 >= minWidth);
  if (filtered.length === 0) return [];

  // 计算每个段的垂直范围
  return filtered.map((r) => {
    let y0 = h;
    let y1 = 0;
    for (let y = 0; y < h; y++) {
      let any = false;
      for (let x = r.x0; x < r.x1; x++) {
        if (mask[y * w + x]) {
          any = true;
          break;
        }
      }
      if (any) {
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
    if (y0 > y1) {
      y0 = 0;
      y1 = h - 1;
    }
    return { x0: r.x0, x1: r.x1, y0, y1: y1 + 1 };
  });
}

/** 行投影切分（多行验证码） */
export function splitByRows(
  mask: Uint8Array,
  w: number,
  h: number,
  opts: { minGap?: number; minHeight?: number; noiseRatio?: number } = {},
): Array<{ y0: number; y1: number }> {
  const minGap = opts.minGap ?? 1;
  const minHeight = opts.minHeight ?? 3;
  const noiseRatio = opts.noiseRatio ?? 0.01;
  const minPixels = Math.max(1, Math.floor(w * noiseRatio));

  const runs: Array<{ y0: number; y1: number }> = [];
  let start = -1;
  for (let y = 0; y < h; y++) {
    let cnt = 0;
    for (let x = 0; x < w; x++) if (mask[y * w + x]) cnt++;
    const has = cnt >= minPixels;
    if (has && start < 0) start = y;
    if (!has && start >= 0) {
      runs.push({ y0: start, y1: y });
      start = -1;
    }
  }
  if (start >= 0) runs.push({ y0: start, y1: h });

  const merged: Array<{ y0: number; y1: number }> = [];
  for (const r of runs) {
    const last = merged[merged.length - 1];
    if (last && r.y0 - last.y1 <= minGap) last.y1 = r.y1;
    else merged.push({ ...r });
  }
  return merged.filter((r) => r.y1 - r.y0 >= minHeight);
}

/** 骨架化（Zhang-Suen 细化），用于字符结构特征与旋转匹配 */
export function thin(mask: Uint8Array, w: number, h: number, maxIter = 50): Uint8Array {
  const img = mask.slice();
  const at = (x: number, y: number): number => (x < 0 || y < 0 || x >= w || y >= h ? 0 : img[y * w + x]);

  let changed = true;
  let iter = 0;
  while (changed && iter < maxIter) {
    changed = false;
    iter++;

    for (let step = 0; step < 2; step++) {
      const del: number[] = [];
      for (let y = 1; y < h - 1; y++) {
        for (let x = 1; x < w - 1; x++) {
          if (!img[y * w + x]) continue;
          const p2 = at(x, y - 1);
          const p3 = at(x + 1, y - 1);
          const p4 = at(x + 1, y);
          const p5 = at(x + 1, y + 1);
          const p6 = at(x, y + 1);
          const p7 = at(x - 1, y + 1);
          const p8 = at(x - 1, y);
          const p9 = at(x - 1, y - 1);
          const B = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9;
          if (B < 2 || B > 6) continue;
          const seq = [p2, p3, p4, p5, p6, p7, p8, p9, p2];
          let A = 0;
          for (let i = 0; i < 8; i++) if (seq[i] === 0 && seq[i + 1] === 1) A++;
          if (A !== 1) continue;
          if (step === 0) {
            if (p2 * p4 * p6 !== 0) continue;
            if (p4 * p6 * p8 !== 0) continue;
          } else {
            if (p2 * p4 * p8 !== 0) continue;
            if (p2 * p6 * p8 !== 0) continue;
          }
          del.push(y * w + x);
        }
      }
      if (del.length > 0) {
        changed = true;
        for (const idx of del) img[idx] = 0;
      }
    }
  }
  return img;
}

/** 计算前景像素占比，用于判断是否需要反相 */
export function foregroundRatio(mask: Uint8Array): number {
  let n = 0;
  for (let i = 0; i < mask.length; i++) if (mask[i]) n++;
  return n / Math.max(1, mask.length);
}

/** 边缘检测（Sobel 幅值），用于滑块缺口定位 */
export function sobel(gray: Uint8Array, w: number, h: number): Uint8Array {
  const out = new Uint8Array(gray.length);
  const at = (x: number, y: number): number => {
    const xx = x < 0 ? 0 : x >= w ? w - 1 : x;
    const yy = y < 0 ? 0 : y >= h ? h - 1 : y;
    return gray[yy * w + xx];
  };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const gx =
        -at(x - 1, y - 1) - 2 * at(x - 1, y) - at(x - 1, y + 1) +
        at(x + 1, y - 1) + 2 * at(x + 1, y) + at(x + 1, y + 1);
      const gy =
        -at(x - 1, y - 1) - 2 * at(x, y - 1) - at(x + 1, y - 1) +
        at(x - 1, y + 1) + 2 * at(x, y + 1) + at(x + 1, y + 1);
      const mag = Math.sqrt(gx * gx + gy * gy);
      out[y * w + x] = mag > 255 ? 255 : mag | 0;
    }
  }
  return out;
}
