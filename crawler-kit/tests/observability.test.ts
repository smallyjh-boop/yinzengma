/**
 * 观测补全（O5）验收测试。
 *
 * 覆盖两件事：
 *   1. captcha-kit 的 /metrics 真的暴露求解耗时（按题型）与闸门状态，失败请求也计量
 *   2. crawler-kit 的 Metrics 新增指标能渲染，且失败原因分桶可判别
 *
 * 为什么要测"失败也计量"：只统计成功请求的 P95 会系统性偏乐观，
 * 这是压测里最容易骗自己的地方。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Metrics } from '../src/obs/metrics.ts';
import { classifyUnsolved } from '../src/scheduler/executor.ts';

const CK_ROOT = join(import.meta.dirname, '..', '..', 'captcha-kit');
const GEN = join(CK_ROOT, 'fixtures', 'gen');

let child: ChildProcess | undefined;
let base = '';

async function healthy(url: string, timeoutMs = 60000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url + '/health', { signal: AbortSignal.timeout(1500) });
      if (r.ok) return true;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

test.before(async () => {
  const port = 18700 + Math.floor(Math.random() * 300);
  base = 'http://127.0.0.1:' + port;
  child = spawn(process.execPath, [join(CK_ROOT, 'hosts/desktop/main.ts'), '--port', String(port)], {
    cwd: CK_ROOT,
    stdio: 'ignore',
    env: { ...process.env, CAPTCHA_DISABLE_CACHE: '1' },
  });
  assert.equal(await healthy(base), true, 'captcha-kit 未就绪');
});

test.after(() => {
  if (child && !child.killed) child.kill();
});

// ── captcha-kit 侧 ──

test('/metrics 暴露闸门与后端状态（免除鉴权）', async () => {
  const r = await fetch(base + '/metrics');
  assert.equal(r.status, 200);
  assert.match(String(r.headers.get('content-type')), /text\/plain/);
  const body = await r.text();
  for (const name of ['captcha_gate_running', 'captcha_gate_queued', 'captcha_backend_ok', 'captcha_charset_ok', 'captcha_rss_bytes']) {
    assert.match(body, new RegExp('^' + name + ' \\d+$', 'm'), '缺少指标 ' + name);
  }
});

test('求解被计量：按题型分桶，失败请求也计入', async () => {
  const slide = JSON.parse(readFileSync(join(GEN, 'slide_truth.json'), 'utf8')) as Array<{ bg: string; piece: string }>;
  const b64 = (f: string) => readFileSync(join(GEN, f)).toString('base64');

  // 2 次成功
  for (const t of slide.slice(0, 2)) {
    const r = await fetch(base + '/v1/solve/slide_gap', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ bg: b64(t.bg), piece: b64(t.piece) }),
    });
    assert.equal(r.status, 200);
  }
  // 1 次失败（缺 bg）
  const bad = await fetch(base + '/v1/solve/slide_gap', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(bad.status, 400);

  const body = await (await fetch(base + '/metrics')).text();
  // 成功桶
  assert.match(body, /captcha_solve_seconds_count\{kind="slide_gap",ok="true"[^}]*\} \d+/, '缺少成功耗时计数');
  // 失败桶 —— 这是关键：只统计成功的 P95 会偏乐观
  assert.match(body, /captcha_solve_seconds_count\{kind="slide_gap",ok="false"[^}]*\} \d+/, '失败请求未计量');
  // histogram 三段齐全
  assert.match(body, /captcha_solve_seconds_bucket\{le="\+Inf"/);
  assert.match(body, /captcha_solve_seconds_sum\{/);
  // 计数指标也在
  assert.match(body, /captcha_solves_total\{kind="slide_gap",ok="true"\} \d+/);
});

// ── crawler-kit 侧 ──

test('Metrics 渲染出新增的验证码指标', () => {
  const m = new Metrics();
  m.captchaSolves.inc({ kind: 'slide_gap', provider: 'captcha-kit', ok: 'true' });
  m.captchaSolveMs.observe(120, { kind: 'slide_gap' });
  m.captchaUnsolved.inc({ kind: 'image_text', reason: 'no_asset' });
  m.captchaCaseRetries.inc({ site: 's.example.com', kind: 'image_text' });
  m.gateRejected.inc({ site: 's.example.com', reason: 'rejected' });

  const out = m.render();
  for (const name of ['ck_captcha_solves_total', 'ck_captcha_solve_ms_bucket', 'ck_captcha_unsolved_total', 'ck_captcha_case_retries_total', 'ck_gate_rejected_total']) {
    assert.match(out, new RegExp(name), '缺少指标 ' + name);
  }
  assert.match(out, /ck_captcha_solves_total\{kind="slide_gap",ok="true",provider="captcha-kit"\} 1/);
  assert.match(out, /ck_captcha_unsolved_total\{kind="image_text",reason="no_asset"\} 1/);
  // Prometheus 文本格式：HELP/TYPE 必须在样本前
  const idxType = out.indexOf('# TYPE ck_captcha_solves_total');
  const idxSample = out.indexOf('ck_captcha_solves_total{');
  assert.ok(idxType >= 0 && idxType < idxSample, 'TYPE 行应在样本前');
});

test('classifyUnsolved 把失败原因分到可处置的桶', () => {
  assert.equal(classifyUnsolved('no image asset found（需元素截图兜底）'), 'no_asset');
  assert.equal(classifyUnsolved('服务过载：队列已满（32/32）'), 'overloaded');
  assert.equal(classifyUnsolved('NO_PROVIDER 所有 Provider 都失败'), 'no_provider');
  assert.equal(classifyUnsolved('request timeout after 15000ms'), 'timeout');
  assert.equal(classifyUnsolved('decode failed: 无法识别的图像格式'), 'decode_failed');
  assert.equal(classifyUnsolved('no solver supports turnstile'), 'solver_disabled');
  assert.equal(classifyUnsolved('something weird'), 'other');
  assert.equal(classifyUnsolved(undefined), 'unknown');
});
