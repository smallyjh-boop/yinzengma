/**
 * canvas 绘制型验证码（O4）验收测试。
 *
 * 背景：canvas 画的验证码在 DOM 里没有 <img>、没有 data URI、没有 background-image，
 * `page-captcha` 只能返回 needsScreenshot=true。这时要靠 bridge 的 /ck/capture
 * 让浏览器把这块画出来，再送 OCR。
 *
 * 这里覆盖不需要浏览器的部分（离线、快）：
 *   1. 素材抽取能识别 canvas 并给出选择器
 *   2. 题型推断不被页面里整套组件的 CSS 带偏（实测踩过：canvas 文字码被判成滑块）
 *   3. HumanVerify 在素材缺失时走 capture 兜底；capture 失败要如实失败，不假装有图
 *
 * 真机链路（Chrome + bridge）由 `scripts/joint-captcha.mjs` 的 /canvas 用例覆盖。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractCaptchaAssets, pickCanvasSelector } from '../src/challenge/kit/page-captcha.ts';
import { HumanVerify } from '../src/challenge/solvers/human-verify.ts';

const noFetch = async () => undefined;

const CANVAS_PAGE = `<html><head>
  <style>.slider-handle{width:44px;height:44px}.track{height:44px}.rotate-disc{}</style>
</head><body>
  <div class="cap"><canvas id="cap-canvas" width="320" height="90"></canvas></div>
  <input id="captcha-input">
</body></html>`;

test('canvas 页：素材抽取识别为需要截图，并给出 canvas 选择器', async () => {
  const a = await extractCaptchaAssets(CANVAS_PAGE, noFetch, { url: 'https://s.example.com/p' });
  assert.equal(a.needsScreenshot, true, 'DOM 里没有图，必须要求截图');
  assert.equal(a.canvasSelector, '#cap-canvas');
  assert.equal(a.primary, undefined);
  assert.match(a.notes.join(' '), /canvas/);
});

test('pickCanvasSelector：优先带验证码语义的 canvas，其次第一个', () => {
  assert.equal(pickCanvasSelector('<canvas id="bg"></canvas><canvas class="captcha-box"></canvas>'), '.captcha-box');
  assert.equal(pickCanvasSelector('<canvas id="only-one"></canvas>'), '#only-one');
  assert.equal(pickCanvasSelector('<canvas></canvas>'), 'canvas');
  assert.equal(pickCanvasSelector('<div>没有 canvas</div>'), undefined);
  // 显式选择器优先
  assert.equal(pickCanvasSelector('<canvas id="a"></canvas>', { primary: '#explicit' }), '#explicit');
});

test('题型推断不被 <style>/<script> 带偏', async () => {
  // 页面带整套滑块组件的 CSS，但实际是 canvas 文字码
  const a = await extractCaptchaAssets(CANVAS_PAGE, noFetch, { url: 'https://s.example.com/p' });
  assert.equal(a.kind, 'image_text', '含滑块 CSS 的 canvas 页不应判成 slide_gap，实际 ' + a.kind);

  // 真滑块页仍要认对
  const slide = await extractCaptchaAssets(
    `<html><body><img class="slide-bg" src="https://s.example.com/captcha/bg.png">
     <img class="slide-piece" src="https://s.example.com/captcha/piece.png">
     <div class="slider-handle"></div></body></html>`,
    noFetch,
    { url: 'https://s.example.com/p' },
  );
  assert.equal(slide.kind, 'slide_gap');

  // 旋转 / 点选 也要认对
  const rot = await extractCaptchaAssets(
    `<html><body><div class="rotate-disc"><img src="https://s.example.com/rotate/disc.png"></div></body></html>`,
    noFetch,
    { url: 'https://s.example.com/p' },
  );
  assert.equal(rot.kind, 'rotate');

  const click = await extractCaptchaAssets(
    `<html><body><img src="https://s.example.com/click/board.png"><div class="click-hint">请依次点击</div></body></html>`,
    noFetch,
    { url: 'https://s.example.com/p' },
  );
  assert.equal(click.kind, 'click_text');
});

test('HumanVerify：素材缺失且没有 capture 回调时如实失败', async () => {
  const hv = new HumanVerify({ endpoint: 'http://127.0.0.1:1' }); // 端点不可达，但这条路径不会发请求
  const out = await hv.solveFromPage({ html: CANVAS_PAGE, url: 'https://s.example.com/p', kind: 'image_text' });
  assert.equal(out.ok, false);
  assert.match(String(out.reason), /no image asset|需元素截图/);
});

test('HumanVerify：capture 失败（返回 undefined）也如实失败，不假装有素材', async () => {
  const hv = new HumanVerify({ endpoint: 'http://127.0.0.1:1' });
  let called = 0;
  const out = await hv.solveFromPage({
    html: CANVAS_PAGE,
    url: 'https://s.example.com/p',
    kind: 'image_text',
    capture: async () => {
      called++;
      return undefined;
    },
  });
  assert.equal(called, 1, '应该尝试过截图，实际调用 ' + called + ' 次');
  assert.equal(out.ok, false);
});

test('HumanVerify：capture 抛错被吞掉并如实失败（不能让异常冒到调度层）', async () => {
  const hv = new HumanVerify({ endpoint: 'http://127.0.0.1:1' });
  const out = await hv.solveFromPage({
    html: CANVAS_PAGE,
    url: 'https://s.example.com/p',
    kind: 'image_text',
    capture: async () => {
      throw new Error('bridge 挂了');
    },
  });
  assert.equal(out.ok, false);
  assert.match(String(out.reason), /no image asset|需元素截图/);
});
