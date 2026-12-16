/**
 * crawler-kit × captcha-kit 集成测试（真跑，不是 mock）。
 *
 * 覆盖：
 *   1. 起真实 captcha-kit 桌面宿主（子进程）
 *   2. 从「挑战页 HTML」抠素材 → 求解 → 拿到可回放动作
 *   3. 几何换算：检测像素 → 原图像素 → 渲染像素，距离不许漂
 *   4. 纯算法题型（slide/rotate/click）零成本可解；image_text 在无 Provider 时如实报错
 *
 * 跑法：node --test tests/kit-integration.test.ts
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { KitClient, rescalePlan } from '../src/challenge/kit/client.ts';
import { extractCaptchaAssets } from '../src/challenge/kit/page-captcha.ts';
import { HumanVerify } from '../src/challenge/solvers/human-verify.ts';

const CK_ROOT = join(import.meta.dirname, '..', '..', 'captcha-kit');
const GEN = join(CK_ROOT, 'fixtures', 'gen');
const CLICK = join(CK_ROOT, 'fixtures', 'click');

let child: ChildProcess | undefined;
let baseUrl = '';
let client: KitClient;

function b64(file: string): string {
  return readFileSync(join(GEN, file)).toString('base64');
}

async function waitHealthy(url: string, timeoutMs = 20_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url + '/health', { signal: AbortSignal.timeout(1500) });
      if (r.ok) return true;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

before(async () => {
  const port = 18300 + Math.floor(Math.random() * 400);
  baseUrl = 'http://127.0.0.1:' + port;
  child = spawn(process.execPath, [join(CK_ROOT, 'hosts/desktop/main.ts'), '--port', String(port)], {
    cwd: CK_ROOT,
    stdio: 'ignore',
    env: { ...process.env, PORT: String(port) },
  });
  const ok = await waitHealthy(baseUrl);
  assert.equal(ok, true, 'captcha-kit 未在 ' + baseUrl + ' 起来');
  client = new KitClient({ endpoint: baseUrl, timeoutMs: 30_000 });
});

after(async () => {
  if (child && !child.killed) {
    child.kill();
    await new Promise((r) => setTimeout(r, 300));
  }
});

const slideTruth = JSON.parse(readFileSync(join(GEN, 'slide_truth.json'), 'utf8')) as Array<{
  bg: string; piece: string; gap_x: number; gap_y: number; piece_w: number;
}>;
const rotateTruth = JSON.parse(readFileSync(join(GEN, 'rotate_truth.json'), 'utf8')) as Array<{
  file: string; angle: number;
}>;

test('health: 服务在线且报告自身能力', async () => {
  const h = await client.health();
  assert.equal(h.ok, true, h.detail);
  assert.match(h.detail, /captcha-kit 200/);
});

test('slide_gap: 6 张 fixture 距离误差 ≤ 2px（原图像素空间）', async () => {
  for (const t of slideTruth.slice(0, 6)) {
    const r = await client.solveSlideGap(b64(t.bg), b64(t.piece), { withPlan: true, seed: 11 });
    assert.equal(r.ok, true, t.bg + ' 求解失败: ' + JSON.stringify(r.error));
    assert.ok(r.geometry, '必须返回几何元信息，否则客户端无法换算坐标');
    const err = Math.abs((r.distanceOriginal ?? -999) - t.gap_x);
    assert.ok(err <= 2, `${t.bg} 真值=${t.gap_x} 检测=${r.distance} 原图=${r.distanceOriginal} 误差=${err}`);
  }
});

test('slide_gap: plan 轨迹带人类特征但净位移精确', async () => {
  const t = slideTruth[0];
  const r = await client.solveSlideGap(b64(t.bg), b64(t.piece), { withPlan: true, seed: 5 });
  const step = r.plan?.steps[0];
  assert.ok(step && step.action === 'drag', '应返回 drag 动作');
  const track = step.track;
  assert.ok(track.length > 20, '轨迹点应够密（人类化），实际 ' + track.length);

  // 人手轨迹允许抖动与末端回拉，但单步不该大跳、净位移必须落在缺口上
  let maxBack = 0;
  let maxFwd = 0;
  let backSteps = 0;
  for (let i = 1; i < track.length; i++) {
    const dx = track[i].x - track[i - 1].x;
    if (dx < 0) {
      backSteps++;
      maxBack = Math.min(maxBack, dx);
    } else {
      maxFwd = Math.max(maxFwd, dx);
    }
  }
  assert.ok(maxFwd < t.gap_x * 0.6, `单步前进过大（不像人手）: ${maxFwd}`);
  assert.ok(Math.abs(maxBack) <= 4, `单步回拉过大: ${maxBack}`);
  assert.ok(backSteps <= track.length * 0.25, `回拉点过多: ${backSteps}/${track.length}`);

  const dx = track[track.length - 1].x - track[0].x;
  assert.ok(Math.abs(dx - t.gap_x) <= 3, `轨迹总位移=${dx} 真值=${t.gap_x}`);
  assert.ok(Math.abs(step.totalDx - t.gap_x) <= 3, 'totalDx 应等于原图像素距离');
  assert.ok(step.durationMs > 200 && step.durationMs < 3000, '时长应像人手: ' + step.durationMs);

  // 时间戳必须单调，回放时才不会卡住
  for (let i = 1; i < track.length; i++) {
    assert.ok(track[i].t >= track[i - 1].t, '轨迹时间戳出现倒退 @' + i);
  }
});

test('slide_gap: 渲染像素换算后位移仍然精确（2x 缩放页面）', async () => {
  const t = slideTruth[3];
  const r = await client.solveSlideGap(b64(t.bg), b64(t.piece), { withPlan: true, seed: 9 });
  const step = r.plan!.steps[0] as Extract<NonNullable<typeof r.plan>['steps'][number], { action: 'drag' }>;
  const renderedWidth = 640; // 页面把 320px 的图拉伸到 640 渲染
  const scaled = rescalePlan(r.plan!, renderedWidth / r.geometry!.originalWidth);
  const s2 = scaled.steps[0] as typeof step;
  assert.ok(Math.abs(s2.totalDx - t.gap_x * 2) <= 6, `换算后 totalDx=${s2.totalDx} 期望≈${t.gap_x * 2}`);
  const dx = s2.track[s2.track.length - 1].x - s2.track[0].x;
  assert.ok(Math.abs(dx - t.gap_x * 2) <= 6, `换算后轨迹位移=${dx}`);
});

test('rotate: 角度误差 ≤ 1°，plan 给方向与弧长', async () => {
  for (const t of rotateTruth.slice(0, 4)) {
    const r = await client.solveRotate(b64(t.file), { withPlan: true, seed: 2 });
    assert.equal(r.ok, true, t.file);
    const err = Math.abs((r.angle ?? 999) - t.angle);
    assert.ok(err <= 1, `${t.file} 真值=${t.angle} 检测=${r.angle} 误差=${err.toFixed(2)}`);
    const step = r.plan?.steps[0];
    assert.ok(step && step.action === 'rotate');
    const expectedDir = t.angle >= 0 ? 'clockwise' : 'counter_clockwise';
    assert.equal(step.direction, expectedDir);
    assert.ok(step.dragDistance > 0, '弧长应 > 0');
    assert.ok((step.track?.length ?? 0) > 10, '应有弧线轨迹');
  }
});

test('click: 返回 0~1 归一化坐标 + 点击节奏', async () => {
  const r = await client.solveClick(b64('text_0.png'), { withPlan: true, seed: 4 });
  assert.equal(r.ok, true);
  assert.ok((r.points?.length ?? 0) > 0, '应给出候选点');
  for (const p of r.points!) {
    assert.ok(p.x >= 0 && p.x <= 1, 'x 归一化越界: ' + p.x);
    assert.ok(p.y >= 0 && p.y <= 1, 'y 归一化越界: ' + p.y);
  }
  const step = r.plan?.steps[0];
  assert.ok(step && step.action === 'click_sequence');
  assert.ok(step.clicks.length > 0);
  assert.ok(step.clicks.every((c) => c.pressMs > 0 && c.holdMs > 0));
});

test('click: 候选定位精度（对真值 fixture，走真实 HTTP 接口）', async () => {
  // 量化的是"候选块找得准不准"，不是语义匹配（那是 AI Provider 的活）。
  // 三档 fixture：clean 白底 / hard_lines 干扰线+紧邻 / hard_invert 浅字压深底
  const truth = JSON.parse(readFileSync(join(CLICK, 'click_truth.json'), 'utf8')) as Array<{
    file: string;
    tier: 'clean' | 'hard_lines' | 'hard_invert';
    count: number;
    points: Array<{ x: number; y: number; shape: string }>;
  }>;
  const TOL = 0.02; // 320px 宽图上约 6.4px

  const perTier: Record<string, { truth: number; hit: number; cands: number; images: number; exact: number }> = {};
  for (const t of truth) {
    const img = readFileSync(join(CLICK, t.file)).toString('base64');
    const r = await client.solveClick(img, { withPlan: false });
    assert.equal(r.ok, true, t.file + ' 求解失败: ' + JSON.stringify(r.error));
    const pts = r.points ?? [];

    // 贪心匹配：每个真值点找最近的未占用候选
    const used = new Set<number>();
    let hit = 0;
    for (const tp of t.points) {
      let best = -1;
      let bestD = Infinity;
      for (let i = 0; i < pts.length; i++) {
        if (used.has(i)) continue;
        const d = Math.hypot(pts[i].x - tp.x, pts[i].y - tp.y);
        if (d < bestD) {
          bestD = d;
          best = i;
        }
      }
      if (best >= 0) used.add(best);
      if (best >= 0 && bestD <= TOL) hit++;
    }

    const s = (perTier[t.tier] ??= { truth: 0, hit: 0, cands: 0, images: 0, exact: 0 });
    s.truth += t.count;
    s.hit += hit;
    s.cands += pts.length;
    s.images++;
    if (pts.length === t.count) s.exact++;
  }

  // clean 必须全对；两档困难图 recall ≥ 80%
  for (const [tier, s] of Object.entries(perTier)) {
    const recall = s.hit / s.truth;
    if (tier === 'clean') {
      assert.equal(s.hit, s.truth, 'clean 档 recall 必须 100%，实际 ' + s.hit + '/' + s.truth);
      assert.equal(s.cands, s.truth, 'clean 档不应误报候选，实际候选 ' + s.cands);
    } else {
      assert.ok(recall >= 0.8, tier + ' 档 recall 应 ≥ 80%，实际 ' + (recall * 100).toFixed(1) + '%');
    }
  }
  assert.ok(Object.keys(perTier).length >= 2, '至少应有两档 fixture 参与');
});

test('image_text: 本地 ONNX 可用时解出文字；不可用时如实报 NO_PROVIDER', async () => {
  const r = await client.solveText(b64('text_0.png'), { withPlan: true });

  if (!r.ok) {
    // 环境没装 onnxruntime 也没配远程大模型：必须如实失败，不许假装成功
    assert.equal(r.error?.code, 'NO_PROVIDER');
    assert.equal(r.error?.httpStatus, 503);
    return;
  }

  // 有 Provider：真值 A7K9，text_beta 大小写不敏感
  assert.match(String(r.text).toLowerCase(), /^a7k9$/, '识别结果=' + r.text);
  assert.ok(r.confidence > 0.5, 'conf=' + r.confidence);
  assert.ok(r.provider?.includes('onnx') || r.provider?.includes('openai') || r.provider?.includes('anthropic'));
  const step = r.plan?.steps[0];
  assert.ok(step && step.action === 'type', '应产出 type 动作');
  assert.equal(step.text, r.text);
  assert.ok((step.keystrokeDelayMs?.length ?? 0) === String(r.text).length, '逐字延迟数应等于字符数');

  // 大小写不敏感必须显式回报，否则调用方会把 case 差异当成识别错误
  if (r.caseInsensitive) {
    assert.equal(String(r.text), String(r.text).toLowerCase());
  }
});

test('错误映射: 缺图 → BAD_REQUEST/400，错误路径 → NOT_FOUND/404', async () => {
  const bad = await client.solveSlideGap('', undefined, {});
  assert.equal(bad.ok, false);
  assert.equal(bad.error?.code, 'BAD_REQUEST');
  assert.equal(bad.error?.httpStatus, 400);

  const nf = await fetch(baseUrl + '/v1/nope', { method: 'POST', body: '{}' });
  assert.equal(nf.status, 404);
});

test('挑战页全流程: HTML 抠图 → 求解 → 可回放 drag 动作', async () => {
  const t = slideTruth[1];
  const bg = b64(t.bg);
  const piece = b64(t.piece);
  // 模拟真实挑战页：背景 + 拼图块都是内联 data URI，外面套一层把手
  const html = `
    <html><body>
      <div class="captcha-wrap">
        <img class="captcha-bg slide-bg" src="data:image/png;base64,${bg}">
        <img class="slide-piece" src="data:image/png;base64,${piece}">
        <div class="slider-handle" id="handle"></div>
      </div>
    </body></html>`;

  const hv = new HumanVerify({ endpoint: baseUrl, timeoutMs: 30_000 });
  assert.equal(hv.enabled, true);

  const out = await hv.solveFromPage({ html, url: 'https://shop.example.com/login' });
  assert.equal(out.ok, true, '全流程失败: ' + out.reason);
  assert.equal(out.kind, 'slide_gap', '应从页面关键字/类名推断为滑块题');
  assert.equal(out.action?.type, 'drag');
  assert.ok(Math.abs((out.action!.distance ?? 0) - t.gap_x) <= 2, '距离=' + out.action!.distance);
  assert.ok(out.action!.plan, '必须把 captcha-kit 的轨迹带出来，而不是本地简化轨迹');
  assert.equal(out.costUsd, 0, '纯算法题型不该计费');
  assert.ok(out.action!.assets?.sources.bg?.startsWith('data:image/png'), '素材来源应可审计');
});

test('挑战页全流程: 素材是 URL 时用注入 fetcher 走身份槽取图', async () => {
  const t = slideTruth[2];
  const files: Record<string, Buffer> = {
    'https://shop.example.com/captcha/bg.png': readFileSync(join(GEN, t.bg)),
    'https://shop.example.com/captcha/piece.png': readFileSync(join(GEN, t.piece)),
  };
  const calls: string[] = [];
  const fetcher = async (url: string) => {
    calls.push(url);
    return files[url]?.toString('base64');
  };
  const html = `
    <html><body>
      <img id="bgImg" src="https://shop.example.com/captcha/bg.png">
      <img id="pieceImg" src="https://shop.example.com/captcha/piece.png">
    </body></html>`;
  const hv = new HumanVerify({ endpoint: baseUrl, timeoutMs: 30_000 });
  const out = await hv.solveFromPage({ html, url: 'https://shop.example.com/captcha/verify', fetcher });
  assert.equal(out.ok, true, out.reason);
  assert.ok(calls.length >= 2, '应通过注入的 fetcher 取图（= 走同一身份槽），实际 ' + calls.length);
  assert.ok(Math.abs((out.action!.distance ?? 0) - t.gap_x) <= 2);
});

test('挑战页全流程: 无图页面如实失败并提示需截图兜底', async () => {
  const hv = new HumanVerify({ endpoint: baseUrl, timeoutMs: 30_000 });
  const out = await hv.solveFromPage({ html: '<html><body>Just a moment...</body></html>', url: 'https://x.example.com' });
  assert.equal(out.ok, false);
  assert.match(String(out.reason), /no image asset|需元素截图/);
});

test('extract: 排除 logo/头像，优先级给验证码图', async () => {
  const html = `<img src="/static/logo.png"><img src="/captcha/get?t=1"><img src="/avatar/u1.png">`;
  const got: string[] = [];
  const a = await extractCaptchaAssets(html, async (u) => {
    got.push(u);
    return 'QUJD';
  }, { url: 'https://s.example.com/page' });
  assert.ok(got[0].includes('/captcha/get'), '首图应是验证码图，实际 ' + got[0]);
  assert.ok(!got.some((g) => g.includes('logo')), 'logo 应被排除');
  assert.equal(a.needsScreenshot, false);
});
