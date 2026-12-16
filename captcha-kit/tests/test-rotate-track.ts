/** 旋转角度检测与行为轨迹回归测试 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeImage } from '../core/image/decode.ts';
import { detectRotationAngle } from '../core/image/rotate-detect.ts';
import { generateTrack, trackStats, toAbsolutePath } from '../core/behavior/track.ts';

const GEN = join(import.meta.dirname, '..', 'fixtures', 'gen');
let fail = 0;

console.log('== 旋转角度检测 ==');
const truth = JSON.parse(readFileSync(join(GEN, 'rotate_truth.json'), 'utf8')) as Array<{ file: string; angle: number }>;
let ok = 0;
for (const t of truth) {
  const img = await decodeImage(new Uint8Array(readFileSync(join(GEN, t.file))));
  const d = detectRotationAngle(img, { targetAngle: 0 });
  // Pillow 生成时 rotate(θ) 是逆时针 θ，特征被移到 360-θ。
  // 本实现 rotate() 是顺时针，所以校正角 = +θ。
  let expect = t.angle;
  while (expect > 180) expect -= 360;
  while (expect <= -180) expect += 360;
  let diff = Math.abs(d.angle - expect);
  if (diff > 180) diff = 360 - diff;
  const pass = diff <= 10;
  if (pass) ok++;
  else fail++;
  console.log(
    `  ${pass ? 'ok  ' : 'FAIL'} ${t.file} 生成时PIL rotate(${t.angle}) 期望校正=${expect}° 检测=${d.angle}° 偏差=${diff.toFixed(1)}° conf=${d.confidence.toFixed(2)}`,
  );
}
console.log(`旋转检测: ${ok}/${truth.length}`);

console.log('\n== 行为轨迹 ==');
for (const dist of [120, 240]) {
  for (const style of ['human', 'linear', 'inertial'] as const) {
    const tr = generateTrack({ distance: dist, style, seed: 42 });
    const st = trackStats(tr);
    console.log(
      `  ${style.padEnd(9)} dist=${dist} 点数=${st.points} 时长=${st.durationMs}ms 均速=${st.avgSpeed.toFixed(0)}px/s 最大步进=${st.maxStepPx.toFixed(1)}px 速度方差=${st.speedVariance.toFixed(4)} 过冲=${st.overshootPx.toFixed(1)}px 总位移=${tr.totalDx}`,
    );
    // 校验终点精度
    const err = Math.abs(tr.totalDx - dist);
    if (err > 0.5) {
      console.log(`  FAIL 终点误差 ${err}px`);
      fail++;
    }
  }
}

console.log('\n== 轨迹可复现性 ==');
const a = generateTrack({ distance: 200, seed: 1234 });
const b = generateTrack({ distance: 200, seed: 1234 });
const same = JSON.stringify(a.points) === JSON.stringify(b.points);
console.log(`  同种子输出一致: ${same ? 'ok' : 'FAIL'}`);
if (!same) fail++;

console.log('\n== 绝对路径 ==');
const path = toAbsolutePath(a, 100, 50);
console.log(`  起点 x=${path[0]?.x} 终点 x=${path[path.length - 1]?.x} 点数=${path.length}`);
const pathEnd = path[path.length - 1]?.x ?? 0;
if (Math.abs(pathEnd - 300) > 1) {
  console.log('  FAIL 终点应为 100+200=300');
  fail++;
}

console.log('\n== 轨迹点单调性检查 ==');
let prevT = -1;
let monotonic = true;
for (const p of generateTrack({ distance: 180, seed: 7 }).points) {
  if (p.t <= prevT) monotonic = false;
  prevT = p.t;
}
console.log(`  时间戳单调递增: ${monotonic ? 'ok' : 'FAIL'}`);
if (!monotonic) fail++;

if (fail > 0) {
  console.log(`\n失败项: ${fail}`);
  process.exitCode = 1;
} else {
  console.log('\n全部通过');
}
