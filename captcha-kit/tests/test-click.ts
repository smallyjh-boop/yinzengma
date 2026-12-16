/**
 * 点选类候选定位精度测量。
 *
 * 量化 `findClickCandidates` 的能力边界（不是语义匹配——那是 AI Provider 的活）：
 *   - recall：真值目标里有多少被找到（容差内）
 *   - precision：报出的候选里有多少是真目标（其余是误报）
 *   - centerErr：匹配上的目标，中心点偏移（归一化）
 *
 * 分三档，把失败原因拆开：
 *   clean       = 白底孤立深色字形     → 算法能力上限
 *   hard_lines  = 白底 + 干扰线 + 6px 紧邻 → 测抗干扰与分离度
 *   hard_invert = 浅色字形压渐变深底   → 单独测反色（浅字压深底）
 *
 * hard_invert 目前只报告数字、不作为通过条件：它是已记录的已知限制，
 * 修复属于算法侧单独的工作项，不该让这个测量脚本长期红着。
 *
 * 跑：node tests/test-click.ts [--verbose]
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeImage } from '../core/image/decode.ts';
import { findClickCandidates } from '../core/image/text.ts';

const DIR = join(import.meta.dirname, '..', 'fixtures', 'click');
const verbose = process.argv.includes('--verbose');

/** 归一化容差：320px 宽图上 0.02 ≈ 6.4px */
const TOL = 0.02;

type Tier = 'clean' | 'hard_lines' | 'hard_invert';

interface Truth {
  file: string;
  tier: Tier;
  count: number;
  points: Array<{ x: number; y: number; shape: string }>;
}

const truths = JSON.parse(readFileSync(join(DIR, 'click_truth.json'), 'utf8')) as Truth[];

interface Stat {
  truth: number;
  hit: number;
  cands: number;
  sumErr: number;
  errCount: number;
  exactCount: number;
  images: number;
}

function newStat(): Stat {
  return { truth: 0, hit: 0, cands: 0, sumErr: 0, errCount: 0, exactCount: 0, images: 0 };
}

const TIERS: Tier[] = ['clean', 'hard_lines', 'hard_invert'];
const stats: Record<Tier, Stat> = { clean: newStat(), hard_lines: newStat(), hard_invert: newStat() };

for (const t of truths) {
  const s = stats[t.tier];
  const img = await decodeImage(new Uint8Array(readFileSync(join(DIR, t.file))));
  const cands = findClickCandidates(img);

  // 贪心匹配：每个真值点找最近的未占用候选
  const used = new Set<number>();
  let hit = 0;
  const errs: number[] = [];

  for (const tp of t.points) {
    let best = -1;
    let bestD = Infinity;
    for (let i = 0; i < cands.length; i++) {
      if (used.has(i)) continue;
      const c = cands[i].center;
      const d = Math.hypot(c.x - tp.x, c.y - tp.y);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    if (best >= 0) used.add(best);
    if (best >= 0 && bestD <= TOL) {
      hit++;
      errs.push(bestD);
      s.sumErr += bestD;
      s.errCount++;
    }
  }

  s.truth += t.count;
  s.hit += hit;
  s.cands += cands.length;
  s.images++;
  if (cands.length === t.count) s.exactCount++;

  const tag = hit === t.count && cands.length === t.count ? 'ok  ' : hit === t.count ? 'ok* ' : 'MISS';
  const maxErr = errs.length ? Math.max(...errs) : 0;
  console.log(
    `  ${tag} [${t.tier.padEnd(11)}] ${t.file} 真值=${t.count} 候选=${cands.length} 命中=${hit} ` +
      `最大偏差=${(maxErr * 320).toFixed(1)}px`,
  );

  if (verbose && hit !== t.count) {
    for (const tp of t.points) {
      const near = cands
        .map((c) => ({ d: Math.hypot(c.center.x - tp.x, c.center.y - tp.y), c }))
        .sort((a, b) => a.d - b.d)[0];
      console.log(`      漏: 真值(${tp.x.toFixed(3)},${tp.y.toFixed(3)}) ${tp.shape} 最近=${near ? (near.d * 320).toFixed(1) + 'px' : 'none'}`);
    }
  }
}

console.log('\n汇总（容差 ' + TOL + ' ≈ ' + (TOL * 320).toFixed(1) + 'px）:');
for (const tier of TIERS) {
  const s = stats[tier];
  if (s.images === 0) continue;
  const recall = s.truth ? s.hit / s.truth : 0;
  const precision = s.cands ? s.hit / s.cands : 0;
  const avgErr = s.errCount ? s.sumErr / s.errCount : 0;
  console.log(
    `  ${tier.padEnd(11)} recall=${s.hit}/${s.truth} (${(recall * 100).toFixed(1)}%)` +
      `  precision=${s.hit}/${s.cands} (${(precision * 100).toFixed(1)}%)` +
      `  平均偏差=${(avgErr * 320).toFixed(1)}px  数量一致=${s.exactCount}/${s.images}`,
  );
}

// 通过条件：clean 必须全对（算法宣称的能力）；两档困难图 recall ≥ 80%
const c = stats.clean;
const l = stats.hard_lines;
const inv = stats.hard_invert;
const cleanOk = c.truth > 0 && c.hit === c.truth && c.cands === c.hit && c.sumErr / Math.max(1, c.errCount) <= TOL;
const linesOk = l.truth === 0 || l.hit / l.truth >= 0.8;
const invertOk = inv.truth === 0 || inv.hit / inv.truth >= 0.8;

console.log('\nclean 档     : ' + (cleanOk ? 'PASS' : 'FAIL') + '（要求 100% recall + 100% precision）');
if (l.images) console.log('hard_lines   : ' + (linesOk ? 'PASS' : 'FAIL') + '（要求 recall ≥ 80%）');
if (inv.images) {
  const r = inv.truth ? inv.hit / inv.truth : 0;
  console.log('hard_invert  : ' + (invertOk ? 'PASS' : 'FAIL') + `（浅字压深底 recall=${(r * 100).toFixed(1)}%，要求 ≥ 80%）`);
}
console.log('总体: ' + (cleanOk && linesOk && invertOk ? 'PASS' : 'FAIL'));
if (!(cleanOk && linesOk && invertOk)) process.exitCode = 1;
