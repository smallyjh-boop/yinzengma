/** 滑块缺口检测准确率测试：与 gen_fixtures.py 生成的真值比对 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeImage } from '../core/image/decode.ts';
import { detectSlideGap, drawBox, prepareForDetection, scaleDetection } from '../core/image/slide.ts';
import { toPngB64 } from '../core/image/decode.ts';
import { writeFileSync } from 'node:fs';

const GEN = join(import.meta.dirname, '..', 'fixtures', 'gen');
const truth = JSON.parse(readFileSync(join(GEN, 'slide_truth.json'), 'utf8')) as Array<{
  bg: string;
  piece: string;
  gap_x: number;
  gap_y: number;
  piece_w: number;
}>;

const withPiece = process.argv.includes('--with-piece');
let ok = 0;
let total = 0;

for (const t of truth) {
  total++;
  const bg = await decodeImage(new Uint8Array(readFileSync(join(GEN, t.bg))));
  const pc = withPiece ? await decodeImage(new Uint8Array(readFileSync(join(GEN, t.piece)))) : undefined;
  const { img, scale } = prepareForDetection(bg, bg.width);
  const d = detectSlideGap(img, { piece: pc, minX: Math.floor(img.width * 0.06) });
  const det = scale === 1 ? d : scaleDetection(d, img.width, bg.width);

  const err = Math.abs(det.distance - t.gap_x);
  const pass = err <= 6;
  if (pass) ok++;
  console.log(
    `  ${pass ? 'ok  ' : 'FAIL'} ${t.bg} 真值=${t.gap_x} 检测=${det.distance} 误差=${err}px conf=${det.confidence.toFixed(2)} 通道=${JSON.stringify(
      Object.fromEntries(Object.entries(d.channelScores).map(([k, v]) => [k, +v.toFixed(3)])),
    )}`,
  );

  if (process.argv.includes('--write-debug')) {
    const boxed = drawBox(img, { x: d.x, y: d.y, w: d.w, h: d.h });
    writeFileSync(join(GEN, `debug_${t.bg}`), Buffer.from(await toPngB64(boxed), 'base64'));
  }
}

console.log(`\n准确率: ${ok}/${total}`);
if (ok !== total) process.exitCode = 1;
