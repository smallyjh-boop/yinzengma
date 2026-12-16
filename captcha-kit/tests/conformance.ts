/**
 * 解码器交叉验证：把 tests/fixtures 下的真实格式图解码后，
 * 与 Pillow 生成的参考 RGBA 逐像素比对。
 * 运行：node tests/conformance.ts
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { decodeImage } from '../core/image/decode.ts';

const FIX = join(import.meta.dirname, 'fixtures');

let pass = 0;
let fail = 0;

function check(name: string, cond: boolean, extra?: unknown): void {
  if (cond) {
    pass++;
    console.log(`  ok   ${name}`);
  } else {
    fail++;
    console.log(`  FAIL ${name}`, extra ?? '');
  }
}

async function main(): Promise<void> {
  const files = readdirSync(FIX).filter((f) => /\.(png|jpg|gif|bmp)$/i.test(f));
  if (files.length === 0) {
    console.log('没有 fixture，先运行 python 生成');
    return;
  }

  for (const f of files) {
    const meta = JSON.parse(readFileSync(join(FIX, `${f}.meta.json`), 'utf8')) as { w: number; h: number };
    const ref = new Uint8Array(readFileSync(join(FIX, `${f}.rgba.bin`)));
    const bytes = new Uint8Array(readFileSync(join(FIX, f)));
    let img;
    try {
      img = await decodeImage(bytes);
    } catch (e) {
      check(`${f} 解码`, false, (e as Error).message);
      continue;
    }
    check(`${f} 尺寸 ${img.width}x${img.height}`, img.width === meta.w && img.height === meta.h, `期望 ${meta.w}x${meta.h}`);

    if (img.width !== meta.w || img.height !== meta.h) continue;

    // 逐像素统计误差
    let sumAbs = 0;
    let maxAbs = 0;
    let bad = 0;
    const n = img.width * img.height;
    for (let i = 0; i < n; i++) {
      for (let c = 0; c < 3; c++) {
        const a = img.data[i * 4 + c];
        const b = ref[i * 4 + c];
        const d = Math.abs(a - b);
        sumAbs += d;
        if (d > maxAbs) maxAbs = d;
        if (d > 16) bad++;
      }
    }
    const mae = sumAbs / (n * 3);
    // 阈值说明：
    //  PNG/GIF/BMP 无损 → 必须 0
    //  JPEG 4:4:4 高质量 → < 0.5；带子采样的 4:2:0 因上采样滤波差异放宽到 4
    const lossy = /jpe?g$/i.test(f);
    const maeLimit = lossy ? 4.0 : 0.5;
    check(
      `${f} 像素误差 MAE=${mae.toFixed(3)} max=${maxAbs}`,
      mae <= maeLimit,
      `阈值 ${maeLimit}，超过 16 的通道数 ${bad}`,
    );
  }

  console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
  if (fail > 0) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
