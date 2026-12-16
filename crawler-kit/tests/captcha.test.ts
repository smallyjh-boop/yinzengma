import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import { HttpCaptchaSolver, SolverChain, NullSolver, BudgetGuard } from '../src/challenge/solver.ts';
import { HumanVerify, buildSlideTrack } from '../src/challenge/solvers/human-verify.ts';

/** 模拟现成的人机验证模块（captcha-kit 桌面宿主的三条 /v1/solve* 路由）。 */
let mock: http.Server;
let mockUrl = '';
let calls = 0;

before(async () => {
  mock = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      calls++;
      const send = (obj: unknown) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      if (req.url === '/health') return send({ ok: true });
      if (req.url === '/v1/solve/slide_gap') {
        return send({ result: { ok: true, distance: 137, confidence: 0.97, source: 'template' } });
      }
      if (req.url === '/v1/solve/rotate') {
        return send({ result: { ok: true, angle: -23.4, confidence: 0.9 } });
      }
      if (req.url === '/v1/solve/click') {
        return send({ result: { ok: true, points: [{ x: 0.21, y: 0.44, label: '天' }, { x: 0.55, y: 0.31, label: '安' }], confidence: 0.88 } });
      }
      if (req.url === '/v1/solve') {
        return send({ result: { ok: true, text: 'a7X9', confidence: 0.93, provider: 'onnx-local:text_old' } });
      }
      res.writeHead(404);
      res.end('{}');
    });
  });
  await new Promise<void>((r) => mock.listen(0, '127.0.0.1', r));
  const addr = mock.address();
  mockUrl = 'http://127.0.0.1:' + (typeof addr === 'object' && addr ? addr.port : 0);
});

after(async () => {
  await new Promise<void>((r) => mock.close(() => r()));
});

test('solver: image_text roundtrip', async () => {
  const s = new HttpCaptchaSolver({ endpoint: mockUrl });
  const r = await s.solve({ kind: 'image_text', imageBase64: 'AAAA' });
  assert.equal(r.ok, true);
  assert.equal(r.text, 'a7X9');
  assert.equal(r.provider, 'captcha-kit');
});

test('solver: slide_gap returns distance', async () => {
  const s = new HttpCaptchaSolver({ endpoint: mockUrl });
  const r = await s.solve({ kind: 'slide_gap', imageBase64: 'bg', auxImageBase64: 'piece' });
  assert.equal(r.ok, true);
  assert.equal(r.distance, 137);
});

test('solver: click returns normalized points', async () => {
  const s = new HttpCaptchaSolver({ endpoint: mockUrl });
  const r = await s.solve({ kind: 'click_text', imageBase64: 'img', prompt: '请依次点击 天 安' });
  assert.equal(r.points?.length, 2);
  assert.equal(r.points?.[0].label, '天');
  assert.ok(r.points![0].x < 1 && r.points![0].x > 0);
});

test('solver: unsupported kind is refused, chain reports reason', async () => {
  const chain = new SolverChain([new HttpCaptchaSolver({ endpoint: mockUrl })]);
  const r = await chain.solve({ kind: 'turnstile' });
  assert.equal(r.ok, false);
  assert.match(String(r.reason), /no solver supports/);
});

test('solver: health probe', async () => {
  const s = new HttpCaptchaSolver({ endpoint: mockUrl });
  const h = await s.health();
  assert.equal(h.ok, true);
});

test('budget guard: per-site daily and per-job caps', () => {
  const g = new BudgetGuard();
  assert.equal(g.canSpend('s', 'j', 0.5, 1.0, 3).ok, true);
  g.record('s', 'j', 0.5);
  assert.equal(g.canSpend('s', 'j2', 0.6, 1.0, 3).ok, false, 'daily budget exceeded');
  g.record('s', 'j2', 0.5);
  assert.equal(g.canSpend('s', 'j2', 0.01, 10, 1).ok, false, 'per-job limit');
});

test('human verify: slide -> drag action with track', async () => {
  const hv = new HumanVerify({ endpoint: mockUrl });
  assert.equal(hv.enabled, true);
  const r = await hv.solve('slide_gap', { imageBase64: 'bg' } as any);
  assert.equal(r.ok, true);
  assert.equal(r.action?.type, 'drag');
  assert.equal(r.action?.distance, 137);
  assert.ok((r.action?.track?.length ?? 0) > 5);
  const sum = r.action!.track!.reduce((s, p) => s + p.dx, 0);
  assert.ok(Math.abs(sum - 137) <= 2, 'sum=' + sum);
});

test('human verify: click -> click action points', async () => {
  const hv = new HumanVerify({ endpoint: mockUrl });
  const r = await hv.solve('click_text', { imageBase64: 'img' } as any);
  assert.equal(r.action?.type, 'click');
  assert.equal(r.action?.points?.length, 2);
});

test('human verify: disabled when no endpoint', async () => {
  const hv = new HumanVerify({});
  assert.equal(hv.enabled, false);
  const r = await hv.solve('image_text', { imageBase64: 'x' } as any);
  assert.equal(r.ok, false);
});

test('null solver always declines', async () => {
  const n = new NullSolver();
  const r = await n.solve({ kind: 'image_text' });
  assert.equal(r.ok, false);
  assert.equal(n.supports('image_text' as any), false);
});

test('slide track is reproducible with seed', () => {
  const a = buildSlideTrack(200, 20, 42);
  const b = buildSlideTrack(200, 20, 42);
  assert.deepEqual(a, b);
});
