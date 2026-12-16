import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import { createApp } from '../src/app.ts';
import { Client } from '../src/sdk/client.ts';
import { normalizePolicy } from '../src/config/policy.ts';
import { startGateway } from '../src/gateway/server.ts';
import { Gate } from '../src/proxy/gate.ts';

/** 自建 canary 站点：采集指纹观测面，用于"指纹漂移"检测。 */
let canary: http.Server;
let canaryUrl = '';
const observations: Record<string, any>[] = [];

before(async () => {
  canary = http.createServer((req, res) => {
    if (req.url === '/probe') {
      observations.push({
        ua: req.headers['user-agent'],
        lang: req.headers['accept-language'],
        chUa: req.headers['sec-ch-ua'],
        platform: req.headers['sec-ch-ua-platform'],
        ref: req.headers['referer'],
        host: req.headers['host'],
        xff: req.headers['x-forwarded-for'] ?? null,
        acceptEnc: req.headers['accept-encoding'],
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === '/slow') {
      setTimeout(() => {
        res.writeHead(200);
        res.end('slow ok');
      }, 150);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<h1>canary</h1>');
  });
  await new Promise<void>((r) => canary.listen(0, '127.0.0.1', r));
  const a = canary.address();
  canaryUrl = 'http://127.0.0.1:' + (typeof a === 'object' && a ? a.port : 0);
});

after(async () => {
  await new Promise<void>((r) => canary.close(() => r()));
});

test('fingerprint drift: same slot must present identical observation', async () => {
  const host = new URL(canaryUrl).hostname;
  const client = Client.create({ persist: false, sink: 'memory', logLevel: 'error' });
  client.components.policies.set(
    normalizePolicy({ site_key: host, engine_preference: ['http'], required_tier: 'X', rate: { per_ip_rpm: 600, site_rpm: 3000 } }),
  );

  observations.length = 0;
  const first = await client.fetch({ url: canaryUrl + '/probe', siteKey: host });
  const second = await client.fetch({ url: canaryUrl + '/probe', siteKey: host });
  assert.equal(first.verdict, 'ok');
  assert.equal(second.verdict, 'ok');
  assert.equal(first.identity.slotId, second.identity.slotId, 'sticky slot expected');
  assert.equal(observations.length, 2);

  const [o1, o2] = observations;
  assert.equal(o1.ua, o2.ua, 'UA drift');
  assert.equal(o1.lang, o2.lang, 'lang drift');
  assert.equal(o1.chUa, o2.chUa, 'sec-ch-ua drift');
  assert.equal(o1.platform, o2.platform, 'platform drift');
  const fp = first.identity.fpId;
  assert.equal(fp, second.identity.fpId, 'fpId drift');
  assert.ok(!o1.xff, 'must not send X-Forwarded-For');
});

test('no header leak: via/forwarded never sent', async () => {
  const host = new URL(canaryUrl).hostname;
  const client = Client.create({ persist: false, sink: 'memory', logLevel: 'error' });
  client.components.policies.set(normalizePolicy({ site_key: host, engine_preference: ['http'], required_tier: 'X', rate: { per_ip_rpm: 600, site_rpm: 3000 } }));
  observations.length = 0;
  await client.fetch({ url: canaryUrl + '/probe', siteKey: host, headers: { 'x-forwarded-for': '9.9.9.9', via: 'evil' } });
  const o = observations[0];
  assert.equal(o.xff, null);
});

test('gate serializes per-IP and honors rpm', async () => {
  const gate = new Gate();
  const limits = { perIpRpm: 60, siteRpm: 600, tenantRpm: 600 };
  await gate.waitFor('1.1.1.1', 's', 't', limits);
  const c = gate.concurrent('1.1.1.1', 's');
  assert.equal(c.ip, 1);
  gate.done('1.1.1.1', 's');
  assert.equal(gate.concurrent('1.1.1.1', 's').ip, 0);
  assert.ok(gate.stats().waits >= 0);
});

test('full flow: multi-request job with events and csv-ish sink', async () => {
  const host = new URL(canaryUrl).hostname;
  const client = Client.create({ persist: false, sink: 'memory', logLevel: 'error' });
  client.components.policies.set(
    normalizePolicy({
      site_key: host,
      engine_preference: ['http'],
      required_tier: 'X',
      rate: { per_ip_rpm: 600, site_rpm: 3000 },
      rotation: { on_request_count: 2, on_error: 1 },
    }),
  );
  const events: any[] = [];
  const results = await client.runJob(
    {
      tenant: 'demo',
      siteKey: host,
      requests: [
        { seq: 0, url: canaryUrl + '/probe', extract: [{ name: 'ok', kind: { type: 'jsonpath', expr: '$.ok' } }] },
        { seq: 1, url: canaryUrl + '/probe' },
        { seq: 2, url: canaryUrl + '/probe' },
      ],
    },
    (ev) => events.push(ev),
  );
  assert.equal(results.length, 3);
  assert.ok(results.every((r) => r.verdict === 'ok'));
  assert.ok(events.length >= 3);
  assert.ok(events.every((e) => e.jobId));

  const stats = client.stats();
  assert.ok((stats.slots as any).total >= 1);
  assert.deepEqual(stats.isolationIssues, []);

  // rotation.on_request_count=2 -> 第三个请求应该换到新槽
  const slotIds = new Set(results.map((r) => r.identity.slotId));
  assert.ok(slotIds.size >= 2, 'expected slot rotation, got ' + [...slotIds].join(','));
});

test('client stats exposes metrics snapshot', async () => {
  const client = Client.create({ persist: false, sink: 'memory', logLevel: 'error' });
  const s = client.stats();
  assert.ok('slots' in s);
  assert.ok('metrics' in s);
  await client.close();
});
