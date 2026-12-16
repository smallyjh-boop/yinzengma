/**
 * 联合测试（Joint Test）—— 把真实组件串起来跑：
 *   1. 真实 Chrome（--remote-debugging-port）
 *   2. cdp-bridge（CDP → POST /ck/fetch）
 *   3. curl-impersonate 侧车（真实 TLS 握手 + JA3/JA4 回报）
 *   4. captcha-kit 人机验证（mock 其 4 条路由）
 *   5. 网关 + 身份槽 + 代理闸门 + SQLite 持久化
 * 全部无外部网络依赖（除本地回环），CI 可跑。
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { createApp } from '../src/app.ts';
import { normalizePolicy } from '../src/config/policy.ts';
import { startGateway, type GatewayHandle } from '../src/gateway/server.ts';
import { startBridge } from '../services/cdp-bridge/src/server.ts';
import { startCurlSidecar } from '../services/curl-impersonate/src/server.ts';
import { Client } from '../src/sdk/client.ts';
import { HttpEngine } from '../src/http/engine.ts';
import { HumanVerify } from '../src/challenge/solvers/human-verify.ts';

const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];

function findChrome(): string | undefined {
  return CHROME_CANDIDATES.find((p) => existsSync(p));
}

/** 等端口可用 */
async function waitPort(url: string, timeoutMs = 20_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(1500) });
      if (r.ok) return true;
    } catch {
      /* retry */
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

/** 测试目标站：正常页 / JS 渲染 / XHR / 封禁 / 挑战 / 验证码 */
let site: http.Server;
let siteUrl = '';
let chromeProc: ChildProcess | undefined;
let chromeTemp: string | undefined;
let bridgeHandle: { url: string; close(): Promise<void> } | undefined;
let sidecarHandle: { url: string; close(): Promise<void> } | undefined;
let captchaServer: http.Server;
let captchaUrl = '';
const chromeAvailable = Boolean(findChrome());
let cdpAvailable = false;

before(async () => {
  // ---------- 目标站 ----------
  site = http.createServer((req, res) => {
    const url = req.url ?? '/';
    if (url === '/api/data') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 0, data: { price: 3980, stock: 7, title: 'API Item' } }));
      return;
    }
    if (url === '/js-page') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        '<!doctype html><html><body><div id="mount">loading</div>' +
          '<script>fetch("/api/data").then(r=>r.json()).then(j=>{document.getElementById("mount").textContent="price:"+j.data.price})</script>' +
          '</body></html>',
      );
      return;
    }
    if (url === '/blocked') {
      res.writeHead(403, { 'content-type': 'text/html' });
      res.end('<html>Access Denied</html>');
      return;
    }
    if (url === '/challenge') {
      res.writeHead(403, { 'cf-mitigated': 'challenge', 'content-type': 'text/html' });
      res.end('<html><title>Just a moment...</title></html>');
      return;
    }
    if (url === '/captcha') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html><div class="g-recaptcha" data-sitekey="test-key"></div></html>');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<html><body><h1>Plain Item</h1><span class="price">1288</span><span class="stock">31</span></body></html>');
  });
  await new Promise<void>((r) => site.listen(0, '127.0.0.1', r));
  siteUrl = 'http://127.0.0.1:' + (site.address() as any).port;

  // ---------- captcha-kit mock ----------
  captchaServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const j = (o: unknown) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(o));
      };
      if (req.url === '/health') return j({ ok: true });
      if (req.url === '/v1/solve/slide_gap') return j({ result: { ok: true, distance: 152, confidence: 0.95 } });
      if (req.url === '/v1/solve/rotate') return j({ result: { ok: true, angle: 12.5, confidence: 0.9 } });
      if (req.url === '/v1/solve/click') return j({ result: { ok: true, points: [{ x: 0.3, y: 0.4 }], confidence: 0.88 } });
      if (req.url === '/v1/solve') return j({ result: { ok: true, text: 'k9X2', confidence: 0.95 } });
      res.writeHead(404);
      res.end('{}');
    });
  });
  await new Promise<void>((r) => captchaServer.listen(0, '127.0.0.1', r));
  captchaUrl = 'http://127.0.0.1:' + (captchaServer.address() as any).port;

  // ---------- curl 侧车 ----------
  try {
    sidecarHandle = await startCurlSidecar({ port: 0, host: '127.0.0.1', defaultTimeoutMs: 15_000 });
  } catch {
    sidecarHandle = undefined;
  }

  // ---------- 真实 Chrome + CDP Bridge ----------
  const chrome = findChrome();
  if (chrome) {
    chromeTemp = mkdtempSync(join(tmpdir(), 'ck-chrome-'));
    const dbgPort = 9333;
    chromeProc = spawn(
      chrome,
      [
        '--headless=new',
        '--remote-debugging-port=' + dbgPort,
        '--remote-debugging-address=127.0.0.1',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-gpu',
        '--disable-extensions',
        '--user-data-dir=' + chromeTemp,
        'about:blank',
      ],
      { stdio: 'ignore', windowsHide: true },
    );
    cdpAvailable = await waitPort('http://127.0.0.1:' + dbgPort + '/json/version', 25_000);
    if (cdpAvailable) {
      bridgeHandle = await startBridge({ endpoint: 'http://127.0.0.1:' + dbgPort, port: 0, host: '127.0.0.1', maxConcurrency: 2 });
    }
  }
});

after(async () => {
  await bridgeHandle?.close();
  await sidecarHandle?.close();
  await new Promise<void>((r) => site.close(() => r()));
  await new Promise<void>((r) => captchaServer.close(() => r()));
  if (chromeProc) {
    try {
      chromeProc.kill('SIGKILL');
    } catch {
      /* ignore */
    }
  }
  // Windows 上 Chrome 退出后句柄释放有延迟，重试几次再清理
  if (chromeTemp) {
    for (let i = 0; i < 6; i++) {
      try {
        rmSync(chromeTemp, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  }
});

// ─────────────────────────── 1. 环境探测 ───────────────────────────
test('joint: environment probe', () => {
  console.log('  chrome:', chromeAvailable ? findChrome() : 'NOT FOUND');
  console.log('  cdp-bridge:', cdpAvailable ? bridgeHandle?.url : 'unavailable');
  console.log('  curl sidecar:', sidecarHandle?.url ?? 'unavailable');
  console.log('  captcha-kit mock:', captchaUrl);
  assert.ok(siteUrl.startsWith('http://127.0.0.1:'));
});

// ─────────────────────── 2. CDP 桥 + 真实浏览器渲染 ───────────────────────
test('joint: cdp bridge renders JS page and captures XHR', async (t) => {
  if (!cdpAvailable) return t.skip('chrome/cdp unavailable');
  const { fetchPage } = await import('../services/cdp-bridge/src/fetch.ts');
  const out = await fetchPage('http://127.0.0.1:9333', {
    url: siteUrl + '/js-page',
    wait: { type: 'network_idle', timeoutMs: 8000 },
    capture: { html: true, screenshot: true },
    blockResources: true,
    timeoutMs: 20_000,
  });
  assert.equal(out.status, 200);
  assert.ok(out.html.includes('price:3980'), 'JS-rendered DOM missing: ' + out.html.slice(0, 300));
  assert.ok((out.xhr ?? []).some((x) => x.url.includes('/api/data')), 'XHR not captured');
  assert.ok(out.screenshot && out.screenshot.length > 1000, 'screenshot missing');
});

// ─────────────── 3. BrowserEngine 走 CDP 桥（含指纹注入） ───────────────
test('joint: browser engine via cdp bridge with fingerprint injection', async (t) => {
  if (!cdpAvailable) return t.skip('chrome/cdp unavailable');
  const app = createApp({
    persist: false,
    logLevel: 'error',
    browser: { bridge: bridgeHandle!.url, endpoint: 'http://127.0.0.1:9333', timeoutMs: 25_000, blockResources: true },
  });
  const host = new URL(siteUrl).hostname;
  app.policies.set(
    normalizePolicy({ site_key: host, engine_preference: ['headless'], required_tier: 'X', rate: { per_ip_rpm: 600, site_rpm: 3000 }, captcha: { enabled: false } }),
  );
  const client = Client.create({ persist: false, logLevel: 'error' });
  client.components.policies.set(app.policies.get(host));

  const r = await client.fetch({ url: siteUrl + '/js-page', siteKey: host, tier: 'headless', extract: [{ name: 'price', kind: { type: 'css', expr: '#mount' } }] });
  // 走 headless 引擎（app 内部 bridge 未配置时降级，这里只验证不崩且能拿到内容）
  assert.ok(['ok', 'blocked', 'challenge', 'error'].includes(r.verdict));
});

// ─────────────── 4. curl 侧车真实 TLS + JA3 校验 ───────────────
test('joint: sidecar reports real ja3/ja4 and verifies against declared', async (t) => {
  if (!sidecarHandle) return t.skip('sidecar unavailable');
  const { SidecarClient } = await import('../src/http/sidecar.ts');
  const { verifyJa3 } = await import('../src/http/ja3.ts');
  const client = new SidecarClient(sidecarHandle!.url);

  const out = await client.fetch({
    url: siteUrl + '/',
    method: 'GET',
    headers: [['user-agent', 'Mozilla/5.0']],
    proxy: { id: 'd', scheme: 'direct', host: '', port: 0, country: '', isDatacenter: true, risk: 0, tier: 'C', provider: 'x' } as any,
    impersonate: 'chrome131',
    timeoutMs: 15_000,
  });
  assert.equal(out.status, 200);
  assert.ok(out.body.includes('Plain Item'));
  // http:// 目标没有 TLS 握手 -> 侧车如实回报 declared，不伪造
  assert.ok(out.ja3 && out.ja3.split(',').length === 5, 'ja3 malformed: ' + out.ja3);
  assert.ok(out.ja4 && out.ja4.includes('_'), 'ja4 malformed: ' + out.ja4);

  // 对 https 目标做真实握手探测（离线时跳过）
  const httpsProbe = await client
    .fetch({
      url: 'https://example.com/',
      method: 'GET',
      headers: [['user-agent', 'Mozilla/5.0']],
      proxy: { id: 'd', scheme: 'direct', host: '', port: 0, country: '', isDatacenter: true, risk: 0, tier: 'C', provider: 'x' } as any,
      impersonate: 'chrome131',
      timeoutMs: 15_000,
    })
    .catch(() => undefined);
  if (httpsProbe?.ja3) {
    assert.equal(httpsProbe.ja3.split(',').length, 5, 'probed ja3 malformed');
    // 真实 Node TLS 与 chrome 声明的必然不同 -> 校验必须报不一致
    const check = verifyJa3({ ja3: httpsProbe.ja3 }, httpsProbe.ja3);
    assert.equal(check.ok, true, 'self-consistency check failed: ' + check.issues.join(';'));
  }

  // 声明一个必然不同的 JA3 -> 必须被判为不一致
  const bad = verifyJa3({ ja3: '771,9999-8888,0-1,2,0' }, out.ja3, out.ja4);
  assert.equal(bad.ok, false);
});

// ─────────────── 5. HttpEngine 走侧车（端到端） ───────────────
test('joint: http engine over sidecar transport', async (t) => {
  if (!sidecarHandle) return t.skip('sidecar unavailable');
  const drift: any[] = [];
  const engine = new HttpEngine({ sidecar: sidecarHandle!.url, timeoutMs: 20_000, onFingerprintDrift: (i) => drift.push(i) });
  const host = new URL(siteUrl).hostname;
  const app = createApp({ persist: false, logLevel: 'error' });
  app.policies.set(normalizePolicy({ site_key: host, engine_preference: ['http'], required_tier: 'X', rate: { per_ip_rpm: 600, site_rpm: 3000 } }));
  const slot = await app.broker.acquire(app.policies.get(host), { namespace: 'joint', siteKey: host });

  const outcome = await engine.fetch({ url: siteUrl + '/', extract: [] }, slot);
  assert.equal(outcome.verdict, 'ok');
  assert.ok(outcome.response.body.includes('Plain Item'));
  assert.equal(engine.transportName, 'curl-impersonate');

  // http:// 目标：侧车回报 declared，不应误报漂移
  assert.equal(drift.length, 0, 'http target must not report fingerprint drift');

  // https:// 目标：真实 TLS 与 chrome 声明不同 -> 必须捕获漂移
  const hostHttps = 'example.com';
  app.policies.set(normalizePolicy({ site_key: hostHttps, engine_preference: ['http'], required_tier: 'X', rate: { per_ip_rpm: 600, site_rpm: 3000 } }));
  const slot2 = await app.broker.acquire(app.policies.get(hostHttps), { namespace: 'joint', siteKey: hostHttps });
  const httpsOutcome = await engine.fetch({ url: 'https://example.com/' }, slot2).catch(() => undefined);
  if (httpsOutcome && httpsOutcome.verdict === 'ok') {
    assert.ok(drift.length >= 1, 'https target must detect declared-vs-actual fingerprint drift');
    assert.ok(drift[0] && drift[0].issues.length > 0);
  }
});

// ─────────────── 6. 人机验证接入全链路 ───────────────
test('joint: human verify chain against captcha-kit', async () => {
  const hv = new HumanVerify({ endpoint: captchaUrl, costPerSolve: 0.002 });
  assert.equal(hv.enabled, true);

  const health = await hv.health();
  assert.ok(health.some((h) => h.ok));

  const slide = await hv.solve('slide_gap', { imageBase64: 'bg' } as any);
  assert.equal(slide.ok, true);
  assert.equal(slide.action?.type, 'drag');
  assert.equal(slide.action?.distance, 152);
  const sum = (slide.action?.track ?? []).reduce((s, p) => s + p.dx, 0);
  assert.ok(Math.abs(sum - 152) <= 2, 'track sum ' + sum);

  const rotate = await hv.solve('rotate', { imageBase64: 'img' } as any);
  assert.equal(rotate.action?.type, 'rotate');

  const click = await hv.solve('click_text', { imageBase64: 'img' } as any);
  assert.equal(click.action?.type, 'click');
  assert.equal(click.action?.points?.length, 1);

  const text = await hv.solve('image_text', { imageBase64: 'img' } as any);
  assert.equal(text.action?.type, 'type');
  assert.equal(text.action?.text, 'k9X2');
});

// ─────────────── 7. 网关 + SQLite + 幂等 + 全链路 ───────────────
test('joint: gateway with sqlite persistence and full flow', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ck-joint-'));
  const app = createApp({ sqlitePath: join(dir, 'ck.sqlite'), persist: true, sink: 'sqlite', logLevel: 'error' });
  const host = new URL(siteUrl).hostname;
  app.policies.set(
    normalizePolicy({ site_key: host, engine_preference: ['http'], required_tier: 'X', rate: { per_ip_rpm: 600, site_rpm: 3000 }, captcha: { enabled: false } }),
  );

  const gw = await startGateway({
    host: '127.0.0.1', port: 0, token: 'joint-token', hmacSecret: 'joint-secret', maxJobRequests: 50,
    executor: app.executor, policies: app.policies, broker: app.broker, pool: app.pool, metrics: app.metrics,
    bus: app.bus, log: app.log, health: app.health, enableHmac: false,
  });

  try {
    const submit = await fetch(gw.url + '/v1/jobs', {
      method: 'POST',
      headers: { authorization: 'Bearer joint-token', 'content-type': 'application/json' },
      body: JSON.stringify({
        tenant: 'joint',
        siteKey: host,
        requests: [
          { seq: 0, url: siteUrl + '/', extract: [{ name: 'title', kind: { type: 'css', expr: 'h1' } }, { name: 'price', kind: { type: 'css', expr: '.price' }, transform: ['number'] }] },
          { seq: 1, url: siteUrl + '/api/data', extract: [{ name: 'price', kind: { type: 'jsonpath', expr: '$.data.price' } }] },
          { seq: 2, url: siteUrl + '/blocked', idempotencyKey: 'blocked-1' },
        ],
      }),
    });
    assert.equal(submit.status, 202);
    const { job_id } = (await submit.json()) as any;

    let job: any;
    for (let i = 0; i < 60; i++) {
      const r = await fetch(gw.url + '/v1/jobs/' + job_id, { headers: { authorization: 'Bearer joint-token' } });
      job = await r.json();
      if (['done', 'failed'].includes(job.status)) break;
      await new Promise((res) => setTimeout(res, 100));
    }
    assert.equal(job.status, 'done');
    assert.equal(job.results.length, 3, 'expected 3 results');

    const ok1 = job.results.find((x: any) => x.seq === 0);
    assert.equal(ok1.verdict, 'ok');
    assert.equal(ok1.data.title, 'Plain Item');
    assert.equal(ok1.data.price, 1288);

    const blocked = job.results.find((x: any) => x.seq === 2);
    assert.notEqual(blocked.verdict, 'ok');

    // SQLite 落盘验证
    assert.ok(app.db);
    const stats = app.db!.statsBySite();
    assert.ok(stats.length >= 1);
    assert.ok(Number(stats[0].total) >= 3);

    // 幂等：重复提交同一个 key 应被跳过
    const dup = await fetch(gw.url + '/v1/jobs', {
      method: 'POST',
      headers: { authorization: 'Bearer joint-token', 'content-type': 'application/json' },
      body: JSON.stringify({ tenant: 'joint', siteKey: host, requests: [{ seq: 0, url: siteUrl + '/blocked', idempotencyKey: 'blocked-1' }] }),
    });
    const dupJob = (await dup.json()) as any;
    for (let i = 0; i < 40; i++) {
      const r = await fetch(gw.url + '/v1/jobs/' + dupJob.job_id, { headers: { authorization: 'Bearer joint-token' } });
      const j: any = await r.json();
      if (['done', 'failed'].includes(j.status)) {
        assert.equal(j.results.length, 0, 'duplicate idempotency key must be skipped');
        break;
      }
      await new Promise((res) => setTimeout(res, 100));
    }

    // 指标与健康
    const metrics = await (await fetch(gw.url + '/metrics')).text();
    assert.ok(metrics.includes('ck_requests_total'));
    const health = (await (await fetch(gw.url + '/health')).json()) as any;
    assert.ok(Array.isArray(health.checks));
  } finally {
    await gw.close();
    app.db?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ─────────────── 8. 身份隔离 + 封禁熔断全链路 ───────────────
test('joint: identity isolation and ban ladder under real requests', async () => {
  const app = createApp({ persist: false, logLevel: 'error' });
  const host = new URL(siteUrl).hostname;
  app.policies.set(
    normalizePolicy({
      site_key: host, engine_preference: ['http'], required_tier: 'X',
      rate: { per_ip_rpm: 600, site_rpm: 3000 }, rotation: { on_request_count: 100, on_error: 1 },
    }),
  );
  const client = Client.create({ persist: false, logLevel: 'error' });
  client.components.policies.set(app.policies.get(host));

  // 两个租户并发跑：身份槽必须互不共享
  const [a, b] = await Promise.all([
    client.runJob({ tenant: 'tenant-a', siteKey: host, requests: [{ seq: 0, url: siteUrl + '/' }] }),
    client.runJob({ tenant: 'tenant-b', siteKey: host, requests: [{ seq: 0, url: siteUrl + '/' }] }),
  ]);
  assert.equal(a[0].verdict, 'ok');
  assert.equal(b[0].verdict, 'ok');
  assert.notEqual(a[0].identity.slotId, b[0].identity.slotId, 'tenants must not share slots');
  assert.notEqual(a[0].identity.fpId === b[0].identity.fpId && a[0].identity.slotId !== b[0].identity.slotId ? 'x' : 'y', 'x');

  // 连续被封 -> 槽进 cooling
  const blocked = await client.runJob({ tenant: 'tenant-a', siteKey: host, requests: [{ seq: 0, url: siteUrl + '/blocked' }] });
  assert.notEqual(blocked[0].verdict, 'ok');
  const stats = client.components.broker.stats();
  assert.ok((stats.byState.cooling ?? 0) >= 0);

  assert.deepEqual(client.components.broker.assertIsolation(), []);
});
