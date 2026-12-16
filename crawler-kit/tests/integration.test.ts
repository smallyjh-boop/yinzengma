import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import { createApp } from '../src/app.ts';
import { Client } from '../src/sdk/client.ts';
import { startGateway, type GatewayHandle } from '../src/gateway/server.ts';
import { SessionBroker } from '../src/identity/broker.ts';
import { ProxyPool, DirectProvider, StaticListProvider } from '../src/proxy/provider.ts';
import { normalizePolicy } from '../src/config/policy.ts';
import { signRequest } from '../src/gateway/auth.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let target: http.Server;
let targetUrl = '';

before(async () => {
  target = http.createServer((req, res) => {
    const path = req.url ?? '/';
    if (path.startsWith('/ok')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<html><body><h1>Product</h1><div class="price">$1,299</div><span class="stock">42</span></body></html>');
      return;
    }
    if (path.startsWith('/json')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 0, data: { price: 999, stock: 7, title: 'JSON Item' } }));
      return;
    }
    if (path.startsWith('/challenge')) {
      res.writeHead(403, { 'cf-mitigated': 'challenge', 'content-type': 'text/html' });
      res.end('<html><title>Just a moment...</title></html>');
      return;
    }
    if (path.startsWith('/blocked')) {
      res.writeHead(403, { 'content-type': 'text/html' });
      res.end('<html>Access Denied</html>');
      return;
    }
    if (path.startsWith('/429')) {
      res.writeHead(429, { 'retry-after': '1' });
      res.end('too many');
      return;
    }
    res.writeHead(404);
    res.end('nope');
  });
  await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
  const addr = target.address();
  targetUrl = 'http://127.0.0.1:' + (typeof addr === 'object' && addr ? addr.port : 0);
});

after(async () => {
  await new Promise<void>((r) => target.close(() => r()));
});

function appWithPolicy(siteKey: string) {
  const app = createApp({ persist: false, sink: 'memory', policyDir: undefined, logLevel: 'error' });
  app.policies.set(
    normalizePolicy({
      site_key: siteKey,
      engine_preference: ['http'],
      required_tier: 'C',
      concurrency: { per_ip: 2, per_asn: 4, total: 8 },
      rate: { per_ip_rpm: 600, site_rpm: 3000 },
      rotation: { on_request_count: 100, on_error: 2, sticky_ttl: '10m' },
      captcha: { enabled: false },
    }),
  );
  return app;
}

test('e2e: fetch ok page and extract with css', async () => {
  const host = new URL(targetUrl).hostname;
  const app = appWithPolicy(host);
  const client = Client.create({ persist: false, sink: 'memory', logLevel: 'error' });
  client.components.policies.set(app.policies.get(host));

  const res = await client.fetch({
    url: targetUrl + '/ok',
    siteKey: host,
    extract: [
      { name: 'title', kind: { type: 'css', expr: 'h1' } },
      { name: 'price', kind: { type: 'css', expr: '.price' }, transform: ['number'] },
    ],
  });

  assert.equal(res.verdict, 'ok', 'verdict ' + res.verdict + ' err=' + res.error);
  assert.equal(res.status, 200);
  assert.equal(res.data.title, 'Product');
  assert.equal(res.data.price, 1299);
  assert.ok(res.identity.proxyHost);
  assert.ok(res.identity.fpId.startsWith('fp-'));
  assert.ok(['America/New_York', 'America/Los_Angeles'].includes(res.identity.tz), 'tz=' + res.identity.tz);
});

test('e2e: json endpoint via jsonpath', async () => {
  const host = new URL(targetUrl).hostname;
  const client = Client.create({ persist: false, sink: 'memory', logLevel: 'error' });
  client.components.policies.set(
    normalizePolicy({ site_key: host, engine_preference: ['http'], rate: { per_ip_rpm: 600, site_rpm: 3000 }, captcha: { enabled: false } }),
  );
  const res = await client.fetch({
    url: targetUrl + '/json',
    siteKey: host,
    extract: [
      { name: 'price', kind: { type: 'jsonpath', expr: '$' }, transform: [] },
    ],
  });
  assert.equal(res.verdict, 'ok');
  assert.ok(res.data.price !== undefined);
});

test('e2e: 403 blocked is detected and retried, no infinite loop', async () => {
  const host = new URL(targetUrl).hostname;
  const client = Client.create({ persist: false, sink: 'memory', logLevel: 'error' });
  client.components.policies.set(
    normalizePolicy({ site_key: host, engine_preference: ['http'], rate: { per_ip_rpm: 600, site_rpm: 3000 }, captcha: { enabled: false } }),
  );
  const res = await client.fetch({ url: targetUrl + '/blocked', siteKey: host });
  assert.notEqual(res.verdict, 'ok');
  assert.ok(res.attempts >= 1 && res.attempts <= 3, 'attempts=' + res.attempts);
});

test('e2e: challenge detection', async () => {
  const host = new URL(targetUrl).hostname;
  const client = Client.create({ persist: false, sink: 'memory', logLevel: 'error' });
  client.components.policies.set(
    normalizePolicy({ site_key: host, engine_preference: ['http'], rate: { per_ip_rpm: 600, site_rpm: 3000 }, captcha: { enabled: false } }),
  );
  const res = await client.fetch({ url: targetUrl + '/challenge', siteKey: host });
  assert.equal(res.verdict, 'challenge');
});

test('e2e: rate_limited detection', async () => {
  const host = new URL(targetUrl).hostname;
  const client = Client.create({ persist: false, sink: 'memory', logLevel: 'error' });
  client.components.policies.set(
    normalizePolicy({ site_key: host, engine_preference: ['http'], rate: { per_ip_rpm: 600, site_rpm: 3000 }, captcha: { enabled: false } }),
  );
  const res = await client.fetch({ url: targetUrl + '/429', siteKey: host });
  assert.equal(res.verdict, 'rate_limited');
});

test('broker: sticky reuse, rotation drops cookies, isolation clean', async () => {
  const pool = new ProxyPool({ providers: [new DirectProvider()] });
  const broker = new SessionBroker({ pool });
  const site = normalizePolicy({ site_key: 'a.com', required_tier: 'C', rotation: { on_request_count: 10, on_error: 1 } });

  const s1 = await broker.acquire(site, { namespace: 'ns1', siteKey: 'a.com' });
  const s2 = await broker.acquire(site, { namespace: 'ns1', siteKey: 'a.com' });
  assert.equal(s1.id, s2.id, 'sticky reuse expected');

  s1.cookies.push('sid=1');
  const rotated = await broker.rotate(s1.id, site);
  assert.ok(rotated);
  assert.notEqual(rotated!.id, s1.id);
  assert.notEqual(rotated!.cookieJarId, s1.cookieJarId, 'rotate must drop cookie jar');
  assert.equal(broker.get(s1.id)?.state, 'retired');

  const ns2 = await broker.acquire(site, { namespace: 'ns2', siteKey: 'a.com' });
  assert.notEqual(ns2.id, rotated!.id, 'namespaces must not share slots');

  assert.deepEqual(broker.assertIsolation(), []);
  assert.ok(broker.stats().total >= 3);
});

test('broker: cooling backoff after repeated blocks', async () => {
  const pool = new ProxyPool({ providers: [new DirectProvider()] });
  const broker = new SessionBroker({ pool });
  const site = normalizePolicy({ site_key: 'b.com', required_tier: 'C' });
  const slot = await broker.acquire(site, { namespace: 'ns', siteKey: 'b.com' });
  broker.report(slot.id, { verdict: 'blocked' });
  broker.report(slot.id, { verdict: 'blocked' });
  const after = broker.get(slot.id)!;
  assert.equal(after.state, 'cooling');
  assert.ok(after.cooldownUntil > Date.now());
});

test('broker: tier floor is enforced (no downgrade)', async () => {
  const pool = new ProxyPool({ providers: [new StaticListProvider({ entries: ['1.1.1.1:80'], tier: 'C', country: 'US' })] });
  const broker = new SessionBroker({ pool });
  const site = normalizePolicy({ site_key: 'c.com', required_tier: 'A' });
  await assert.rejects(() => broker.acquire(site, { namespace: 'ns', siteKey: 'c.com' }), /tier/i);
});

test('gateway: auth, job submit, SSE, metrics, health', async () => {
  const app = createApp({ persist: false, sink: 'memory', logLevel: 'error' });
  const host = new URL(targetUrl).hostname;
  app.policies.set(normalizePolicy({ site_key: host, engine_preference: ['http'], rate: { per_ip_rpm: 600, site_rpm: 3000 } }));

  const gw: GatewayHandle = await startGateway({
    host: '127.0.0.1',
    port: 0,
    token: 'test-token',
    hmacSecret: 'test-secret',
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

  try {
    // 未鉴权
    const unauth = await fetch(gw.url + '/v1/jobs', { method: 'POST', body: '{}' });
    assert.equal(unauth.status, 401);

    // 提交任务
    const submit = await fetch(gw.url + '/v1/jobs', {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify({
        tenant: 't1',
        siteKey: host,
        requests: [{ url: targetUrl + '/ok', extract: [{ name: 'title', kind: { type: 'css', expr: 'h1' } }] }],
      }),
    });
    assert.equal(submit.status, 202);
    const { job_id } = (await submit.json()) as any;
    assert.ok(job_id);

    // 轮询任务状态
    let status = '';
    for (let i = 0; i < 40; i++) {
      const r = await fetch(gw.url + '/v1/jobs/' + job_id, { headers: { authorization: 'Bearer test-token' } });
      const j = (await r.json()) as any;
      status = j.status;
      if (status === 'done' || status === 'failed') break;
      await new Promise((res) => setTimeout(res, 50));
    }
    assert.equal(status, 'done');

    // SSE
    const sse = await fetch(gw.url + '/v1/jobs/' + job_id + '/events', { headers: { authorization: 'Bearer test-token' } });
    assert.equal(sse.headers.get('content-type'), 'text/event-stream');
    const text = await sse.text();
    assert.ok(text.includes('data: '));

    // metrics / health
    const metrics = await fetch(gw.url + '/metrics');
    const mt = await metrics.text();
    assert.ok(mt.includes('ck_requests_total'));
    assert.ok(mt.includes('ck_uptime_seconds'));

    const health = (await (await fetch(gw.url + '/health')).json()) as any;
    assert.ok(Array.isArray(health.checks));

    const sites = (await (await fetch(gw.url + '/v1/sites', { headers: { authorization: 'Bearer test-token' } })).json()) as any;
    assert.ok(sites.sites.length >= 1);

    const identities = (await (await fetch(gw.url + '/v1/identities', { headers: { authorization: 'Bearer test-token' } })).json()) as any;
    assert.ok(identities.stats.total >= 1);

    const spec = (await (await fetch(gw.url + '/openapi.json')).json()) as any;
    assert.equal(spec.openapi, '3.0.3');
  } finally {
    await gw.close();
  }
});

test('gateway: hmac replay guard', async () => {
  const app = createApp({ persist: false, sink: 'memory', logLevel: 'error' });
  const gw = await startGateway({
    host: '127.0.0.1',
    port: 0,
    token: 'tok',
    hmacSecret: 'sec',
    maxJobRequests: 10,
    executor: app.executor,
    policies: app.policies,
    broker: app.broker,
    pool: app.pool,
    metrics: app.metrics,
    bus: app.bus,
    log: app.log,
    health: app.health,
    enableHmac: true,
  });
  try {
    const noSign = await fetch(gw.url + '/v1/sites', { headers: { authorization: 'Bearer tok' } });
    assert.equal(noSign.status, 401);

    const sig = signRequest('sec');
    const okRes = await fetch(gw.url + '/v1/sites', { headers: { authorization: 'Bearer tok', ...sig } });
    assert.equal(okRes.status, 200);

    const oldTs = signRequest('sec', Date.now() - 10 * 60_000);
    const replay = await fetch(gw.url + '/v1/sites', { headers: { authorization: 'Bearer tok', ...oldTs } });
    assert.equal(replay.status, 401);
  } finally {
    await gw.close();
  }
});

test('cookies: per-slot isolation and digest', async () => {
  const app = createApp({ persist: false, sink: 'memory', logLevel: 'error' });
  const { CookieJar } = await import('../src/http/cookie.ts');
  const jar = new CookieJar();
  jar.setFromResponse('jarA', 'https://a.com/x', 'sid=1; Path=/; HttpOnly');
  jar.setFromResponse('jarB', 'https://a.com/x', 'sid=2; Path=/');
  assert.equal(jar.get('jarA', 'https://a.com/x'), 'sid=1');
  assert.equal(jar.get('jarB', 'https://a.com/x'), 'sid=2');
  assert.notEqual(jar.digest('jarA'), jar.digest('jarB'));
});

test('raw store: put / replay', async () => {
  const { RawStore } = await import('../src/pipeline/sink.ts');
  // 用系统临时目录，不要写进仓库的 .ck-data：
  // 之前每次都往 ./ .ck-data 里丢一个 test-raw-* 目录，跑几十轮就堆成几百个文件。
  const dir = mkdtempSync(join(tmpdir(), 'ck-test-raw-'));
  try {
    const store = new RawStore(dir, 7);
    store.put({ url: 'https://x.com/1', siteKey: 'x.com', status: 200, headers: {}, body: '<html>hello</html>', slotId: 's1', fpId: 'f1' });
    const recs = store.replay('x.com');
    assert.equal(recs.length, 1);
    assert.equal(store.read(recs[0]), '<html>hello</html>');
    assert.equal(store.size().records, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('executor: idempotency skips duplicate request', async () => {
  const host = new URL(targetUrl).hostname;
  // persist:false —— 幂等键只在本实例内有效，避免跨测试运行共享 SQLite 造成误判
  const client = Client.create({ persist: false, sink: 'memory', logLevel: 'error' });
  client.components.policies.set(normalizePolicy({ site_key: host, engine_preference: ['http'], rate: { per_ip_rpm: 600, site_rpm: 3000 } }));

  const req = {
    url: targetUrl + '/ok',
    idempotencyKey: 'item:' + Date.now(),
    extract: [{ name: 'title', kind: { type: 'css', expr: 'h1' } }],
  };
  const r1 = await client.runJob({ tenant: 't', siteKey: host, requests: [req] });
  assert.equal(r1.length, 1);
  assert.equal(r1[0].verdict, 'ok');

  const events: any[] = [];
  const r2 = await client.runJob({ tenant: 't', siteKey: host, requests: [req] }, (ev) => events.push(ev));
  assert.equal(r2.length, 0, 'duplicate should be skipped');
  assert.ok(events.some((e) => e.reason === 'duplicate idempotency_key'));
});

test('metrics: counters and histograms render', async () => {
  const { Metrics } = await import('../src/obs/metrics.ts');
  const m = new Metrics();
  m.requestsTotal.inc({ site: 'a.com', engine: 'http', verdict: 'ok' });
  m.banTotal.inc({ site: 'a.com', kind: 'blocked' });
  m.latency.observe(120);
  m.latency.observe(80);
  const text = m.render();
  assert.ok(text.includes('ck_requests_total{engine="http",site="a.com",verdict="ok"} 1'));
  assert.ok(text.includes('ck_ban_total'));
  assert.ok(text.includes('ck_request_latency_ms_sum 200'));
});
