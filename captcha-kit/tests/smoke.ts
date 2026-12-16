/**
 * 冒烟测试：验证编解码往返、基础几何操作。
 * 运行：node tests/smoke.ts
 */

import { encodePng, decodePng } from '../core/image/png.ts';
import { decodeImage, resize, crop, toGray, grayToImage, rotate } from '../core/image/decode.ts';
import { bytesToB64, b64ToBytes } from '../core/util/bytes.ts';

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
  console.log('== PNG 往返 ==');
  // 造一张 32x24 的彩色渐变图
  const w = 32;
  const h = 24;
  const rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      rgba[o] = (x * 8) & 0xff;
      rgba[o + 1] = (y * 10) & 0xff;
      rgba[o + 2] = 128;
      rgba[o + 3] = 255;
    }
  }
  const png = await encodePng(rgba, w, h, { alpha: false });
  check('编码产生 PNG 魔数', png[0] === 0x89 && png[1] === 0x50);
  const back = await decodePng(png);
  check('尺寸一致', back.width === w && back.height === h, `${back.width}x${back.height}`);
  let diff = 0;
  for (let i = 0; i < w * h; i++) {
    if (back.data[i * 4] !== rgba[i * 4] || back.data[i * 4 + 1] !== rgba[i * 4 + 1]) diff++;
  }
  check('像素无损往返', diff === 0, `diff=${diff}`);

  console.log('== 解码分发 ==');
  const b64 = bytesToB64(png);
  const viaB64 = await decodeImage(b64ToBytes(b64));
  check('base64 往返解码', viaB64.width === w && viaB64.height === h);

  const scaled = resize({ width: w, height: h, data: rgba, hasAlpha: false }, 16, 12);
  check('缩放尺寸', scaled.width === 16 && scaled.height === 12);

  const cr = crop({ width: w, height: h, data: rgba, hasAlpha: false }, 8, 6, 10, 8);
  check('裁切尺寸', cr.width === 10 && cr.height === 8);

  const gray = toGray({ width: w, height: h, data: rgba, hasAlpha: false });
  check('灰度长度', gray.length === w * h);

  const gimg = grayToImage(gray, w, h);
  check('灰度转图', gimg.data.length === w * h * 4);

  const rot = rotate({ width: w, height: h, data: rgba, hasAlpha: false }, 37);
  check('旋转保尺寸', rot.width === w && rot.height === h);

  console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
  if (fail > 0) process.exitCode = 1;
}

main().catch((e) => {
  console.error('测试异常:', e);
  process.exitCode = 1;
});
