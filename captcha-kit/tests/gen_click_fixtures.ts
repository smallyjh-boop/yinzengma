/**
 * 点选类 fixture 生成器（纯 TS，零依赖，复用 captcha-kit 自己的 PNG 编码器）。
 *
 * 为什么要专门做点选 fixture：
 *   `findClickCandidates` 的职责是"把图里可点击的目标块找出来并给中心点"；
 *   语义匹配（"请点击 天 安"）属于 AI Provider，本地只有算法通道。
 *   所以这里量化的是**候选定位精度**：目标块找没找到、中心偏了多少、有没有多报。
 *
 * 生成：N 个互不重叠的几何字形（圆/方/三角/菱形/十字），白底深色，
 *       每个字形中心已知 → 真值可直接算归一化坐标。
 *
 * 跑：node tests/gen_click_fixtures.ts
 *     产物：fixtures/click/click_*.png + click_truth.json
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { encodePng, type DecodedImage } from '../core/image/png.ts';

const OUT = join(import.meta.dirname, '..', 'fixtures', 'click');
const W = 320;
const H = 160;

type Shape = 'circle' | 'square' | 'triangle' | 'diamond' | 'cross';

export interface ClickTruth {
  file: string;
  /** 难度分档：clean=白底孤立字形；hard_lines=干扰线+紧邻；hard_invert=浅字压深底 */
  tier: 'clean' | 'hard_lines' | 'hard_invert';
  /** 目标数量 */
  count: number;
  /** 归一化中心点（0~1） */
  points: Array<{ x: number; y: number; shape: Shape }>;
}

/** 可复现的伪随机 */
function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function blank(): DecodedImage {
  const data = new Uint8Array(W * H * 4);
  for (let i = 0; i < W * H; i++) {
    data[i * 4] = 250;
    data[i * 4 + 1] = 250;
    data[i * 4 + 2] = 248;
    data[i * 4 + 3] = 255;
  }
  return { width: W, height: H, data, hasAlpha: true };
}

function put(img: DecodedImage, x: number, y: number, r: number, g: number, b: number): void {
  if (x < 0 || y < 0 || x >= img.width || y >= img.height) return;
  const i = (y * img.width + x) * 4;
  img.data[i] = r;
  img.data[i + 1] = g;
  img.data[i + 2] = b;
  img.data[i + 3] = 255;
}

/** 在 cx,cy 处画一个半径 r 的字形 */
function drawShape(
  img: DecodedImage,
  shape: Shape,
  cx: number,
  cy: number,
  r: number,
  color: [number, number, number],
): void {
  for (let dy = -r; dy <= r; dy++) {
    for (let dx = -r; dx <= r; dx++) {
      const ax = Math.abs(dx);
      const ay = Math.abs(dy);
      let inside = false;
      switch (shape) {
        case 'circle':
          inside = dx * dx + dy * dy <= r * r;
          break;
        case 'square':
          inside = ax <= r * 0.82 && ay <= r * 0.82;
          break;
        case 'triangle':
          // 等腰三角，底边在下
          inside = dy <= r * 0.8 && dy >= -r * 0.8 && ax <= (r * 0.85 * (dy + r * 0.8)) / (r * 1.6);
          break;
        case 'diamond':
          inside = ax + ay <= r;
          break;
        case 'cross':
          inside = (ax <= r * 0.28 && ay <= r * 0.9) || (ay <= r * 0.28 && ax <= r * 0.9);
          break;
      }
      if (inside) put(img, cx + dx, cy + dy, color[0], color[1], color[2]);
    }
  }
}

const SHAPES: Shape[] = ['circle', 'square', 'triangle', 'diamond', 'cross'];
const COLORS: Array<[number, number, number]> = [
  [30, 60, 120],
  [140, 40, 40],
  [30, 100, 70],
  [90, 50, 130],
  [20, 20, 20],
];

/** 网格布局 + 抖动，保证字形互不相连 */
function layout(n: number, rnd: () => number): Array<{ x: number; y: number }> {
  const cols = n <= 3 ? n : 3;
  const rows = Math.ceil(n / cols);
  const cellW = W / cols;
  const cellH = H / rows;
  const out: Array<{ x: number; y: number }> = [];
  let idx = 0;
  for (let r = 0; r < rows && idx < n; r++) {
    for (let c = 0; c < cols && idx < n; c++) {
      const jx = (rnd() - 0.5) * cellW * 0.3;
      const jy = (rnd() - 0.5) * cellH * 0.3;
      out.push({
        x: Math.round(cellW * (c + 0.5) + jx),
        y: Math.round(cellH * (r + 0.5) + jy),
      });
      idx++;
    }
  }
  return out;
}

async function generate(): Promise<void> {
  mkdirSync(OUT, { recursive: true });
  const truths: ClickTruth[] = [];

  // 覆盖 2~5 个目标，各 2 张
  const plan = [2, 2, 3, 3, 4, 4, 5, 5];
  for (let i = 0; i < plan.length; i++) {
    const n = plan[i];
    const rnd = makeRng(1000 + i * 77);
    const img = blank();
    const pos = layout(n, rnd);
    const points: ClickTruth['points'] = [];

    for (let k = 0; k < n; k++) {
      const shape = SHAPES[k % SHAPES.length];
      const r = 12 + Math.floor(rnd() * 4);
      drawShape(img, shape, pos[k].x, pos[k].y, r, COLORS[k % COLORS.length]);
      points.push({ x: pos[k].x / W, y: pos[k].y / H, shape });
    }

    // 少量浅色噪点：远小于 minArea，不应被当成候选
    for (let d = 0; d < 18; d++) {
      put(img, Math.floor(rnd() * W), Math.floor(rnd() * H), 205, 205, 205);
    }

    const file = 'click_' + i + '.png';
    const png = await encodePng(img.data, W, H, { alpha: true });
    writeFileSync(join(OUT, file), png);
    truths.push({ file, tier: 'clean', count: n, points });
    console.log('  ' + file + '  ' + n + ' 个目标  ' + Math.round(png.length / 1024) + 'KB');
  }

  /**
   * 困难档拆成两个变量，为了分清失败到底来自哪一维：
   *   hard_lines  = 深色字形压在白底 + 干扰线 + 6px 紧邻  → 测干扰与间距
   *   hard_invert = 浅色字形压渐变深底，无干扰线          → 单独测极性
   * 混在一起测会分不清是"反色不支持"还是"干扰线太脏"。
   */
  const hardPlan = [3, 4, 5];

  for (let i = 0; i < hardPlan.length; i++) {
    const n = hardPlan[i];
    const rnd = makeRng(5000 + i * 31);
    const img = blank();

    // 两条干扰线（浅灰），避开字形所在的中带
    for (let x = 0; x < W; x++) {
      put(img, x, Math.round(H * 0.2 + Math.sin(x / 26) * 6), 205, 205, 200);
      put(img, x, Math.round(H * 0.78 + Math.cos(x / 31) * 6), 205, 205, 200);
    }

    // 字形排成一行，间距压到 6px（接近但仍可分离），保持深色压白底
    const gap = 6;
    const r = 13;
    const span = n * (r * 2) + (n - 1) * gap;
    let x = Math.round((W - span) / 2 + r);
    const y = Math.round(H / 2 + (rnd() - 0.5) * 8);
    const points: ClickTruth['points'] = [];
    for (let k = 0; k < n; k++) {
      const shape = SHAPES[k % SHAPES.length];
      drawShape(img, shape, x, y, r, COLORS[k % COLORS.length]);
      points.push({ x: x / W, y: y / H, shape });
      x += r * 2 + gap;
    }

    const file = 'click_hard_lines_' + i + '.png';
    const png = await encodePng(img.data, W, H, { alpha: true });
    writeFileSync(join(OUT, file), png);
    truths.push({ file, tier: 'hard_lines', count: n, points });
    console.log('  ' + file + '  ' + n + ' 个目标（白底+干扰线+6px 间距）');
  }

  for (let i = 0; i < hardPlan.length; i++) {
    const n = hardPlan[i];
    const rnd = makeRng(7000 + i * 43);
    const img = blank();

    // 纵向渐变深底（深蓝→稍浅蓝）
    for (let y = 0; y < H; y++) {
      const t = y / (H - 1);
      const r = Math.round(28 + t * 70);
      const g = Math.round(52 + t * 60);
      const b = Math.round(110 + t * 40);
      for (let x = 0; x < W; x++) put(img, x, y, r, g, b);
    }

    // 浅色字形，间距宽松（10px），只测极性这一个变量
    const gap = 10;
    const r = 13;
    const span = n * (r * 2) + (n - 1) * gap;
    let x = Math.round((W - span) / 2 + r);
    const y = Math.round(H / 2 + (rnd() - 0.5) * 10);
    const points: ClickTruth['points'] = [];
    for (let k = 0; k < n; k++) {
      const shape = SHAPES[k % SHAPES.length];
      drawShape(img, shape, x, y, r, [248, 248, 240]);
      points.push({ x: x / W, y: y / H, shape });
      x += r * 2 + gap;
    }

    const file = 'click_hard_invert_' + i + '.png';
    const png = await encodePng(img.data, W, H, { alpha: true });
    writeFileSync(join(OUT, file), png);
    truths.push({ file, tier: 'hard_invert', count: n, points });
    console.log('  ' + file + '  ' + n + ' 个目标（浅字压渐变深底）');
  }

  writeFileSync(join(OUT, 'click_truth.json'), JSON.stringify(truths, null, 2));
  console.log('\n写入 ' + OUT + '：' + truths.length + ' 张图 + click_truth.json');
}

await generate();
