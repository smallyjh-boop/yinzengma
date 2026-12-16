/**
 * 多租户隔离验收测试。
 *
 * 背景：网关原来只有单 token，`tenant` 只是任务里的一个字段，
 * 谁拿着合法 token 都能查到别人任务的结果、甚至取消别人的任务。
 * 现在 token 绑定租户，任务归属以 token 为准（不采信 body 里的 tenant）。
 *
 * 关键设计：越权一律返回 404 而不是 403 —— 403 会泄露"该任务存在但不属于你"。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import { startGateway } from '../src/gateway/server.ts';
import { tokenBookFromEnv, canAccessTenant, checkBearer } from '../src/gateway/auth.ts';

const TOK_A = 'tok-tenant-a';
const TOK_B = 'tok-tenant-b';

function fakeMetrics() {
  return { render: () => '# m\n', inc: () => {}, observe: () => {} } as any;
}

/** 起一个多租户网关；executor 立刻返回成功，任务很快进入 done */
async function bootMultiTenant() {
  const bus = {
    handlers: new Map<string, Array<(ev: any) => void>>(),
    on(name: string, fn: (ev: any) => void) {
      const list = this.handlers.get(name) ?? [];
      list.push(fn);
      this.handlers.set(name, list);
      return () => this.handlers.set(name, (this.handlers.get(name) ?? []).filter((f) => f !== fn));
    },
    emit(name: string, ev: any) {
      for (const fn of this.handlers.get(name) ?? []) fn(ev);
    },
  };

  const executor = {
    async run(spec: any, _site: any, onEvent?: (ev: any) => void) {
      onEvent?.({ jobId: spec.jobId, tenant: spec.tenant, seq: 0, status: 'done', verdict: 'ok', ts: Date.now(), traceId: '' });
      return spec.requests.map((r: any, i: number) => ({
        seq: i, url: r.url, status: 200, verdict: 'ok', data: {},
        identity: { slotId: 's', proxyId: 'p', proxyHost: '1.1.1.1', proxyTier: 'A', proxyCountry: 'JP', fpId: 'f', ua: 'u', tz: 't', lang: 'l' },
        cost: { proxyBytes: 0, captchaUsd: 0, ms: 1 }, attempts: 1, engine: 'http', traceId: 't',
      }));
    },
  };

  return startGateway({
    host: '127.0.0.1',
    port: 0,
    token: 'unused-single-token',
    tokenBook: tokenBookFromEnv('unused-single-token', JSON.stringify({ [TOK_A]: 'tenantA', [TOK_B]: 'tenantB' })),
    hmacSecret: 's',
    maxJobRequests: 10,
    executor: executor as any,
    policies: { get: () => ({ siteKey: 'x', enginePreference: ['http'], rate: {}, rotation: {}, captcha: {} }), all: () => [], size: 0 } as any,
    broker: { list: () => [], stats: () => ({}), rotate: async () => ({}), report: () => {} } as any,
    pool: { health: async () => ({}), totalSize: () => 0, providerNames: ['direct'] } as any,
    metrics: fakeMetrics(),
    bus: bus as any,
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any,
  });
}

function req(base: string, path: string, init: { method?: string; token?: string; body?: unknown } = {}) {
  const url = new URL(base + path);
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const headers: Record<string, string> = {};
    if (init.token) headers.authorization = 'Bearer ' + init.token;
    if (init.body !== undefined) headers['content-type'] = 'application/json';
    const r = http.request(
      { hostname: url.hostname, port: url.port, path: url.pathname + url.search, method: init.method ?? 'GET', headers },
      (res) => {
        let b = '';
        res.on('data', (c) => (b += c));
        res.on('end', () => {
          let parsed: any;
          try {
            parsed = JSON.parse(b);
          } catch {
            parsed = b;
          }
          resolve({ status: res.statusCode ?? 0, body: parsed });
        });
      },
    );
    r.on('error', reject);
    if (init.body !== undefined) r.write(JSON.stringify(init.body));
    r.end();
  });
}

// ── 纯函数层 ──

test('tokenBook：单 token 模式不带租户、不做隔离', () => {
  const book = tokenBookFromEnv('dev-token');
  assert.equal(book.multiTenant, false);
  assert.deepEqual(book.resolve('dev-token'), {});
  assert.equal(book.resolve('wrong'), undefined);
  assert.equal(checkBearer('Bearer dev-token', book).ok, true);
  assert.equal(checkBearer('Bearer dev-token', book).tenant, undefined);
});

test('tokenBook：多租户模式 token → 租户', () => {
  const book = tokenBookFromEnv('x', JSON.stringify({ t1: 'a', t2: 'b' }));
  assert.equal(book.multiTenant, true);
  assert.equal(checkBearer('Bearer t1', book).tenant, 'a');
  assert.equal(checkBearer('Bearer t2', book).tenant, 'b');
  assert.equal(checkBearer('Bearer nope', book).ok, false);
  assert.deepEqual(book.tenants().sort(), ['a', 'b']);
});

test('tokenBook：坏配置必须抛错，不能静默退化成单 token', () => {
  assert.throws(() => tokenBookFromEnv('x', 'not-json'), /CK_TOKENS/);
  assert.throws(() => tokenBookFromEnv('x', '{}'), /CK_TOKENS/);
  assert.throws(() => tokenBookFromEnv('x', '[]'), /CK_TOKENS/);
});

test('canAccessTenant：单租户恒 true，多租户严格相等', () => {
  assert.equal(canAccessTenant(undefined, 'a', false), true);
  assert.equal(canAccessTenant('a', 'a', true), true);
  assert.equal(canAccessTenant('a', 'b', true), false);
  assert.equal(canAccessTenant(undefined, 'a', true), false);
});

// ── HTTP 层 ──

test('A 建的任务：A 能查，B 查不到（404 不泄露存在性）', async () => {
  const gw = await bootMultiTenant();
  try {
    const acc = await req(gw.url, '/v1/jobs', { method: 'POST', token: TOK_A, body: { tenant: 'ignored', requests: [{ url: 'https://x.example.com/' }] } });
    assert.equal(acc.status, 202);
    const jobId = acc.body.job_id;
    await new Promise((r) => setTimeout(r, 150));

    const mine = await req(gw.url, '/v1/jobs/' + jobId, { token: TOK_A });
    assert.equal(mine.status, 200);
    // 租户以 token 为准，body 里写的 tenant 被忽略
    assert.equal(mine.body.tenant, 'tenantA');

    const other = await req(gw.url, '/v1/jobs/' + jobId, { token: TOK_B });
    assert.equal(other.status, 404, 'B 不应看到 A 的任务');
    assert.equal(other.body.error, 'job_not_found');
  } finally {
    await gw.close();
  }
});

test('B 不能取消 A 的任务', async () => {
  const gw = await bootMultiTenant();
  try {
    const acc = await req(gw.url, '/v1/jobs', { method: 'POST', token: TOK_A, body: { tenant: 't', requests: [{ url: 'https://x.example.com/' }] } });
    const jobId = acc.body.job_id;

    const denied = await req(gw.url, '/v1/jobs/' + jobId + '/cancel', { method: 'POST', token: TOK_B, body: {} });
    assert.equal(denied.status, 404);

    // A 自己取消正常
    const mine = await req(gw.url, '/v1/jobs/' + jobId + '/cancel', { method: 'POST', token: TOK_A, body: {} });
    assert.equal(mine.status, 200);
  } finally {
    await gw.close();
  }
});

test('B 不能订阅 A 的事件流（ticket 带租户，订阅被 404）', async () => {
  const gw = await bootMultiTenant();
  try {
    const acc = await req(gw.url, '/v1/jobs', { method: 'POST', token: TOK_A, body: { tenant: 't', requests: [{ url: 'https://x.example.com/' }] } });
    const jobId = acc.body.job_id;

    // B 用自己的 token 领 ticket，再拿去订 A 的任务
    const t = await req(gw.url, '/v1/sse-ticket', { method: 'POST', token: TOK_B, body: { jobId } });
    assert.equal(t.status, 200);
    const r = await req(gw.url, '/v1/jobs/' + jobId + '/events?ticket=' + encodeURIComponent(t.body.ticket));
    assert.equal(r.status, 404, 'B 的 ticket 不应能订阅 A 的任务');
  } finally {
    await gw.close();
  }
});

test('无 token / 错 token 一律 401', async () => {
  const gw = await bootMultiTenant();
  try {
    assert.equal((await req(gw.url, '/v1/sites')).status, 401);
    assert.equal((await req(gw.url, '/v1/sites', { token: 'wrong' })).status, 401);
    assert.equal((await req(gw.url, '/v1/sites', { token: TOK_A })).status, 200);
  } finally {
    await gw.close();
  }
});

test('单 token 模式向后兼容：同一 token 能查自己建的所有任务', async () => {
  const gw = await startGateway({
    host: '127.0.0.1',
    port: 0,
    token: 'dev-token',
    hmacSecret: 's',
    maxJobRequests: 10,
    executor: {
      async run(spec: any) {
        return spec.requests.map((r: any, i: number) => ({
          seq: i, url: r.url, status: 200, verdict: 'ok', data: {},
          identity: { slotId: 's', proxyId: 'p', proxyHost: '1.1.1.1', proxyTier: 'A', proxyCountry: 'JP', fpId: 'f', ua: 'u', tz: 't', lang: 'l' },
          cost: { proxyBytes: 0, captchaUsd: 0, ms: 1 }, attempts: 1, engine: 'http', traceId: 't',
        }));
      },
    } as any,
    policies: { get: () => ({ siteKey: 'x', enginePreference: ['http'], rate: {}, rotation: {}, captcha: {} }), all: () => [], size: 0 } as any,
    broker: { list: () => [], stats: () => ({}), rotate: async () => ({}), report: () => {} } as any,
    pool: { health: async () => ({}), totalSize: () => 0, providerNames: ['direct'] } as any,
    metrics: fakeMetrics(),
    bus: { on: () => () => {}, emit: () => {} } as any,
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any,
  });
  try {
    const acc = await req(gw.url, '/v1/jobs', { method: 'POST', token: 'dev-token', body: { tenant: 'demo', requests: [{ url: 'https://x.example.com/' }] } });
    const jobId = acc.body.job_id;
    await new Promise((r) => setTimeout(r, 150));
    const got = await req(gw.url, '/v1/jobs/' + jobId, { token: 'dev-token' });
    assert.equal(got.status, 200);
    assert.equal(got.body.tenant, 'demo', '单 token 模式沿用 body 里的 tenant');
  } finally {
    await gw.close();
  }
});
