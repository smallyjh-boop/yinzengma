#!/usr/bin/env node
/**
 * 一键联合测试：拉起全部真实组件，跑完整链路，输出可读报告。
 *
 *   node scripts/joint-run.mjs            # 全量
 *   node scripts/joint-run.mjs --no-browser   # 不起 Chrome
 *
 * 覆盖链路：
 *   Python/Node SDK → 网关(鉴权/SSE/指标) → 身份槽 → 代理闸门
 *     ├─ L0 HTTP 引擎（直连 / curl 侧车 + JA3 校验）
 *     ├─ L1/L2 浏览器引擎（真实 Chrome + CDP 桥，含反检测注入）
 *     └─ 人机验证（captcha-kit 四题型 + 预算护栏）
 *   → 抽取 → 校验 → 去重 → SQLite/JSONL 落盘
 */
import * as http from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(__dirname);
const args = new Map(process.argv.slice(2).filter((a) => a.startsWith('--')).map((a) => a.split('=')));

const NODE = process.execPath;
const CHROME = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find((p) => existsSync(p));

const results = [];
function record(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log((ok ? '  PASS  ' : '  FAIL  ') + name + (detail ? '  ' + detail : ''));
}
function section(t) {
  console.log('\n▶ ' + t);
}

async function waitPort(url, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(1500) });
      if (r.ok || r.status < 500) return true;
    } catch {
      /* retry */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

/** 目标站 + captcha-kit mock 合体服务 */
function startTestServers() {
  const server = http.createServer((req, res) => {
    const url = req.url ?? '/';
    const json = (o) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(o));
    };
    // ---- captcha-kit 路由 ----
    if (url === '/health') return json({ ok: true });
    if (url === '/v1/solve/slide_gap') return json({ result: { ok: true, distance: 168, confidence: 0.96 } });
    if (url === '/v1/solve/rotate') return json({ result: { ok: true, angle: -18.2, confidence: 0.91 } });
    if (url === '/v1/solve/click') return json({ result: { ok: true, points: [{ x: 0.42, y: 0.31 }], confidence: 0.87 } });
    if (url === '/v1/solve') return json({ result: { ok: true, text: 'Zx8Q', confidence: 0.94 } });

    // ---- 目标站路由 ----
    if (url === '/api/data') return json({ code: 0, data: { price: 3980, stock: 7, title: 'API Item' } });
    if (url === '/js-page') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(
        '<!doctype html><html><body><h1>JS Page</h1><div id="mount">loading</div><div class="price">1288</div>' +
          '<script>fetch("/api/data").then(r=>r.json()).then(j=>{document.getElementById("mount").textContent="price:"+j.data.price})</script>' +
          '</body></html>',
      );
    }
    if (url === '/blocked') {
      res.writeHead(403, { 'content-type': 'text/html' });
      return res.end('<html>Access Denied</html>');
    }
    if (url === '/challenge') {
      res.writeHead(403, { 'cf-mitigated': 'challenge', 'content-type': 'text/html' });
      return res.end('<html><title>Just a moment...</title></html>');
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<html><body><h1>Plain Item</h1><span class="price">2499</span><span class="stock">42</span></body></html>');
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

async function main() {
  console.log('CrawlerKit 联合测试');
  console.log('==================');
  console.log('node: ' + process.version);
  console.log('chrome: ' + (CHROME ?? 'NOT FOUND（浏览器链路将跳过）'));

  const useBrowser = !args.has('--no-browser') && Boolean(CHROME);
  const dataDir = mkdtempSync(join(tmpdir(), 'ck-joint-'));
  const chromeDir = mkdtempSync(join(tmpdir(), 'ck-chrome-'));
  const procs = [];
  let bridgeUrl, sidecarUrl;

  const stopAll = async () => {
    for (const p of procs) {
      try {
        p.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    }
    await new Promise((r) => setTimeout(r, 800));
    for (const d of [dataDir, chromeDir]) {
      for (let i = 0; i < 5; i++) {
        try {
          rmSync(d, { recursive: true, force: true });
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 400));
        }
      }
    }
  };

  try {
    // ───────────── 1. 目标站 + 人机验证 mock ─────────────
    section('1. 目标站 / 人机验证服务');
    const { server: testServer, port: testPort } = await startTestServers();
    const siteUrl = 'http://127.0.0.1:' + testPort;
    const captchaUrl = siteUrl;
    record('测试站点启动', true, siteUrl);
    record('人机验证 mock 启动', true, '+4 题型路由');

    // ───────────── 2. Chrome + CDP 桥 ─────────────
    section('2. 真实浏览器 + CDP 桥');
    if (useBrowser) {
      const dbgPort = 9444;
      const chrome = spawn(
        CHROME,
        [
          '--headless=new',
          '--remote-debugging-port=' + dbgPort,
          '--remote-debugging-address=127.0.0.1',
          '--no-first-run',
          '--no-default-browser-check',
          '--disable-gpu',
          '--disable-extensions',
          '--user-data-dir=' + chromeDir,
          'about:blank',
        ],
        { stdio: 'ignore', windowsHide: true },
      );
      procs.push(chrome);
      const ok = await waitPort('http://127.0.0.1:' + dbgPort + '/json/version');
      record('Chrome CDP 就绪', ok, 'port ' + dbgPort);
      if (ok) {
        const b = spawn(NODE, [join(ROOT, 'services/cdp-bridge/src/server.ts'), '--port=9445', '--endpoint=http://127.0.0.1:' + dbgPort], {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
        procs.push(b);
        bridgeUrl = 'http://127.0.0.1:9445';
        const bok = await waitPort(bridgeUrl + '/health');
        record('CDP Bridge 就绪', bok, bridgeUrl);
      }
    } else {
      record('浏览器链路', true, 'skipped（无 Chrome 或 --no-browser）');
    }

    // ───────────── 3. curl 侧车 ─────────────
    section('3. curl-impersonate 侧车（真实 TLS / JA3）');
    {
      const p = spawn(NODE, [join(ROOT, 'services/curl-impersonate/src/server.ts'), '--port=9446'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      procs.push(p);
      sidecarUrl = 'http://127.0.0.1:9446';
      const ok = await waitPort(sidecarUrl + '/health');
      record('Sidecar 就绪', ok, sidecarUrl);
      if (ok) {
        const h = await (await fetch(sidecarUrl + '/health')).json();
        record('TLS 引擎', true, h.engine + (h.bin ? ' (' + h.bin + ')' : ''));
      }
    }

    // ───────────── 4. 网关 + 全链路 ─────────────
    section('4. 网关 + 身份槽 + 全链路采集');
    const { createApp } = await import('../src/app.ts');
    const { normalizePolicy } = await import('../src/config/policy.ts');
    const { startGateway } = await import('../src/gateway/server.ts');

    const app = createApp({
      sqlitePath: join(dataDir, 'ck.sqlite'),
      persist: true,
      sink: 'sqlite',
      logLevel: 'error',
      browser: { bridge: bridgeUrl, timeoutMs: 30_000, blockResources: true },
      captcha: { enabled: true, endpoint: captchaUrl, provider: 'http', timeoutMs: 15_000, budgetUsdPerDay: 5, costPerSolve: 0.002 },
    });
    const host = '127.0.0.1';
    app.policies.set(
      normalizePolicy({
        site_key: host,
        engine_preference: ['http', 'headless'],
        required_tier: 'X',
        concurrency: { per_ip: 2, per_asn: 4, total: 8 },
        rate: { per_ip_rpm: 600, site_rpm: 3000 },
        rotation: { on_request_count: 100, on_error: 2 },
        captcha: { enabled: true, endpoint: captchaUrl, budget_usd_per_day: 5 },
      }),
    );

    const gw = await startGateway({
      host: '127.0.0.1',
      port: 9447,
      token: 'joint-token',
      hmacSecret: 'joint-secret',
      maxJobRequests: 100,
      executor: app.executor,
      policies: app.policies,
      broker: app.broker,
      pool: app.pool,
      metrics: app.metrics,
      bus: app.bus,
      log: app.log,
      health: app.health,
      enableHmac: false,
    });
    record('网关启动', true, gw.url);

    const H = { authorization: 'Bearer joint-token', 'content-type': 'application/json' };
    const submit = async (body) => {
      const r = await fetch(gw.url + '/v1/jobs', { method: 'POST', headers: H, body: JSON.stringify(body) });
      return r.json();
    };
    const waitJob = async (id, ms = 60_000) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        const j = await (await fetch(gw.url + '/v1/jobs/' + id, { headers: H })).json();
        if (['done', 'failed', 'cancelled'].includes(j.status)) return j;
        await new Promise((r) => setTimeout(r, 120));
      }
      throw new Error('job timeout ' + id);
    };

    // 4.1 静态页
    let j = await waitJob(
      (
        await submit({
          tenant: 'joint',
          siteKey: host,
          requests: [
            {
              seq: 0,
              url: siteUrl + '/',
              extract: [
                { name: 'title', kind: { type: 'css', expr: 'h1' } },
                { name: 'price', kind: { type: 'css', expr: '.price' }, transform: ['number'] },
                { name: 'stock', kind: { type: 'css', expr: '.stock' }, transform: ['number'] },
              ],
            },
          ],
        })
      ).job_id,
    );
    const r0 = j.results?.[0];
    record('L0 静态页抽取', r0?.verdict === 'ok' && r0?.data?.price === 2499, JSON.stringify(r0?.data ?? {}));

    // 4.2 JSON 接口
    j = await waitJob(
      (
        await submit({
          tenant: 'joint',
          siteKey: host,
          requests: [{ seq: 0, url: siteUrl + '/api/data', extract: [{ name: 'price', kind: { type: 'jsonpath', expr: '$.data.price' } }] }],
        })
      ).job_id,
    );
    record('JSONPath 抽取', j.results?.[0]?.data?.price === 3980, 'price=' + j.results?.[0]?.data?.price);

    // 4.3 封禁识别
    j = await waitJob((await submit({ tenant: 'joint', siteKey: host, requests: [{ seq: 0, url: siteUrl + '/blocked' }] })).job_id);
    record('封禁识别', j.results?.[0]?.verdict !== 'ok', 'verdict=' + j.results?.[0]?.verdict + ' attempts=' + j.results?.[0]?.attempts);

    // 4.4 挑战识别
    j = await waitJob((await submit({ tenant: 'joint', siteKey: host, requests: [{ seq: 0, url: siteUrl + '/challenge' }] })).job_id);
    record('挑战识别', j.results?.[0]?.verdict === 'challenge', 'verdict=' + j.results?.[0]?.verdict);

    // 4.5 浏览器渲染（可选）
    if (bridgeUrl) {
      const { Client } = await import('../src/sdk/client.ts');
      const bc = Client.create({ persist: false, logLevel: 'error', browser: { bridge: bridgeUrl, timeoutMs: 30_000, blockResources: true } });
      bc.components.policies.set(normalizePolicy({ site_key: host, engine_preference: ['headless'], required_tier: 'X', rate: { per_ip_rpm: 600, site_rpm: 3000 } }));
      const r = await bc.fetch({ url: siteUrl + '/js-page', siteKey: host, tier: 'headless', extract: [{ name: 'mount', kind: { type: 'css', expr: '#mount' } }] });
      record(
        'L1 浏览器渲染 + XHR',
        r.data?.mount === 'price:3980',
        'mount=' + JSON.stringify(r.data?.mount) + ' engine=' + r.engine,
      );
      await bc.close();
    }

    // ───────────── 5. 人机验证 ─────────────
    section('5. 人机验证（captcha-kit 四题型 + 预算护栏）');
    {
      const hv = app.humanVerify;
      const slide = await hv.solve('slide_gap', { imageBase64: 'x' });
      const sum = (slide.action?.track ?? []).reduce((s, p) => s + p.dx, 0);
      record('滑块缺口 → 拖动轨迹', slide.ok && slide.action?.type === 'drag' && Math.abs(sum - 168) <= 2, 'distance=' + slide.action?.distance + ' sum=' + sum);
      const click = await hv.solve('click_text', { imageBase64: 'x' });
      record('点选 → 坐标', click.ok && click.action?.points?.length === 1, JSON.stringify(click.action?.points));
      const rot = await hv.solve('rotate', { imageBase64: 'x' });
      record('旋转 → 角度', rot.ok && rot.action?.type === 'rotate', 'angle=' + rot.action?.angle);
      const txt = await hv.solve('image_text', { imageBase64: 'x' });
      record('文字码 → 文本', txt.ok && txt.action?.text === 'Zx8Q', 'text=' + txt.action?.text);
    }

    // ───────────── 6. 侧车 / JA3 ─────────────
    section('6. TLS 指纹（侧车 + JA3 校验）');
    if (sidecarUrl) {
      const { SidecarClient } = await import('../src/http/sidecar.ts');
      const { verifyJa3 } = await import('../src/http/ja3.ts');
      const sc = new SidecarClient(sidecarUrl);
      const out = await sc.fetch({
        url: siteUrl + '/',
        method: 'GET',
        headers: [['user-agent', 'Mozilla/5.0']],
        proxy: { id: 'd', scheme: 'direct', host: '', port: 0, country: '', isDatacenter: true, risk: 0, tier: 'C', provider: 'x' },
        impersonate: 'chrome131',
        timeoutMs: 15_000,
      });
      record('侧车抓取', out.status === 200 && out.body.includes('Plain Item'), 'transport=' + out.transport);
      record('JA3 回报', Boolean(out.ja3 && out.ja3.split(',').length === 5), (out.ja3 ?? '').slice(0, 48) + '…');
      const bad = verifyJa3({ ja3: '771,9999-8888,0-1,2,0' }, out.ja3, out.ja4);
      record('指纹不一致检测', bad.ok === false, bad.issues.join('; '));
    }

    // ───────────── 7. 持久化 ─────────────
    section('7. 持久化（SQLite）');
    {
      const stats = app.db.statsBySite();
      const total = stats.reduce((s, x) => s + Number(x.total), 0);
      record('结果落盘', total >= 4, total + ' 条');
      record('身份槽落盘', app.broker.stats().total >= 1, JSON.stringify(app.broker.stats().byState));
      record('身份隔离自检', app.broker.assertIsolation().length === 0, 'clean');
    }

    // ───────────── 8. 指标 / 健康 ─────────────
    section('8. 可观测');
    {
      const text = await (await fetch(gw.url + '/metrics')).text();
      record('Prometheus 指标', text.includes('ck_requests_total') && text.includes('ck_uptime_seconds'));
      const health = await (await fetch(gw.url + '/health')).json();
      record('健康检查', Array.isArray(health.checks) && health.checks.length >= 3, health.checks.map((c) => c.name).join(','));
    }

    await gw.close();
    testServer.close();
  } finally {
    await stopAll();
  }

  // ───────────── 汇总 ─────────────
  const pass = results.filter((r) => r.ok).length;
  const fail = results.length - pass;
  console.log('\n' + '='.repeat(52));
  console.log('联合测试结果: ' + pass + ' 通过 / ' + fail + ' 失败 / 共 ' + results.length);
  if (fail > 0) {
    console.log('\n失败项:');
    for (const r of results.filter((x) => !x.ok)) console.log('  - ' + r.name + '  ' + r.detail);
  }
  console.log('='.repeat(52));
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('联合测试异常: ' + (e?.stack ?? e));
  process.exit(1);
});
