/** 字符切分测试：验证 4 位验证码切成 4 段，并输出切分小图供肉眼检查 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { decodeImage, toPngB64, resizeNearest } from '../core/image/decode.ts';
import { segmentChars, preprocessText, buildStrip, findClickCandidates } from '../core/image/text.ts';
import { grayToImage } from '../core/image/decode.ts';

const GEN = join(import.meta.dirname, '..', 'fixtures', 'gen');
const OUT = join(GEN, 'seg');
mkdirSync(OUT, { recursive: true });

const truth = JSON.parse(readFileSync(join(GEN, 'text_truth.json'), 'utf8')) as Array<{ file: string; text: string }>;

let ok = 0;
let total = 0;

for (const t of truth) {
  for (const variant of [t.file, t.file.replace('.png', '.jpg')]) {
    total++;
    const img = await decodeImage(new Uint8Array(readFileSync(join(GEN, variant))));
    const pre = preprocessText(img);
    const segs = segmentChars(img, { expectedCount: t.text.length });
    const pass = segs.length === t.text.length;
    if (pass) ok++;
    console.log(
      `  ${pass ? 'ok  ' : 'FAIL'} ${variant.padEnd(14)} 真值="${t.text}"(${t.text.length}位) 切出=${segs.length}段 阈值=${pre.threshold}`,
    );

    // 落盘可视化：原图 / 二值图 / 拼接条
    if (process.argv.includes('--write')) {
      const big = resizeNearest(img, img.width * 2, img.height * 2);
      writeFileSync(join(OUT, `${variant}.orig.png`), Buffer.from(await toPngB64(big), 'base64'));
      writeFileSync(join(OUT, `${variant}.bin.png`), Buffer.from(await toPngB64(pre.binaryImage), 'base64'));
      const strip = buildStrip(segs, 8);
      writeFileSync(
        join(OUT, `${variant}.strip.png`),
        Buffer.from(await toPngB64(resizeNearest(strip, strip.width * 2, strip.height * 2)), 'base64'),
      );
    }
  }
}

console.log(`\n切分准确率: ${ok}/${total}`);

// 点选候选
console.log('\n点选候选生成（用文字图模拟）:');
const sample = await decodeImage(new Uint8Array(readFileSync(join(GEN, 'text_0.png'))));
const cands = findClickCandidates(sample);
console.log(`  候选数: ${cands.length}`, cands.map((c) => `(${c.center.x.toFixed(2)},${c.center.y.toFixed(2)})`).join(' '));

if (ok !== total) process.exitCode = 1;
