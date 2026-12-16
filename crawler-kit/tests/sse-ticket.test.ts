/**
 * SSE 认证：短期一次性 ticket 的行为测试。
 *
 * 背景：浏览器 EventSource 无法自定义请求头。旧实现让客户端把长期 API token
 * 拼在 `?token=` 上，等于把密钥写进访问日志与浏览器历史。
 * 现在改成 POST /v1/sse-ticket 领一张 60s 一次性票据。
 *
 * 覆盖：正常流、ticket 一次性、ticket 绑错 job、过期、query token 默认禁用、可显式放开、
 *      未知 job 立刻 404、SSE 打开/关闭日志。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import { startGateway } from '../src/gateway/server.ts';

const TOKEN = 'test-token';

function fakeMetrics() {
  return {
    render: () => '# metrics\n',
    inc: () => {},
    observe: () => {},
  } as any;
}

type LogEntry = { level: string; msg: string; meta: any };

/** 起一个最小网关：executor 用一个立刻结束的假实现，其余依赖给最小桩。 */
async function boot(opts: { allowTokenInQuery?: boolean; ticketTtlMs?: number; logs?: LogEntry[] } = {}) {
  const logs: LogEntry[] = opts.logs ?? [];
  // Logger 签名是 (msg, meta)；按级别分别记录，便于断言具体日志条目
  const record = (level: string) => (msg: string, meta?: any) => logs.push({ level, msg, meta });

  const bus = {
    handlers: new Map<string, Array<(ev: any) => void>>(),
    on(name: string, fn: (ev: any) => void) {
      const list = this.handlers.get(name) ?? [];
      list.push(fn);
      this.handlers.set(name, list);
      return () => {
        const cur = this.handlers.get(name) ?? [];
        this.handlers.set(name, cur.filter((f) => f !== fn));
      };
    },
    emit(name: string, ev: any) {
      for (const fn of this.handlers.get(name) ?? []) fn(ev);
    },
  };

  const executor = {
    async run(spec: any, _site: any, onEvent?: (ev: any) => void) {
      // 立刻产出事件，方便验证 SSE 能收到
      for (let i = 0; i < spec.requests.length; i++) {
        onEvent?.({ jobId: spec.jobId, tenant: spec.tenant, seq: i, status: 'done', verdict: 'ok', ts: Date.now(), traceId: '' });
      }
      return spec.requests.map((r: any, i: number) => ({
        seq: i,
        url: r.url,
        status: 200,
        verdict: 'ok',
        data: {},
        identity: { slotId: 's', proxyId: 'p', proxyHost: '1.1.1.1', proxyTier: 'A', proxyCountry: 'JP', fpId: 'f', ua: 'u', tz: 't', lang: 'l' },
        cost: { proxyBytes: 0, captchaUsd: 0, ms: 1 },
        attempts: 1,
        engine: 'http',
        traceId: 't',
      }));
    },
  };

  const gw = await startGateway({
    host: '127.0.0.1',
    port: 0,
    token: TOKEN,
    hmacSecret: 's',
    maxJobRequests: 10,
    executor: executor as any,
    policies: { get: () => ({ siteKey: 'x', enginePreference: ['http'], rate: {}, rotation: {}, captcha: {} }), all: () => [], size: 0 } as any,
    broker: { list: () => [], stats: () => ({}), rotate: async () => ({}), report: () => {} } as any,
    pool: { health: async () => ({}), totalSize: () => 0, providerNames: ['direct'] } as any,
    metrics: fakeMetrics(),
    bus: bus as any,
    log: {
      info: record('info'),
      warn: record('warn'),
      error: record('error'),
      debug: record('debug'),
    } as any,
    allowTokenInQuery: opts.allowTokenInQuery,
    ticketTtlMs: opts.ticketTtlMs,
  });
  return gw;
}

function req(base: string, path: string, init: { method?: string; headers?: Record<string, string>; body?: unknown } = {}) {
  const url = new URL(base + path);
  return new Promise<{ status: number; body: any; raw: string }>((resolve, reject) => {
    const r = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method: init.method ?? 'GET',
        headers: init.headers,
      },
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
          resolve({ status: res.statusCode ?? 0, body: parsed, raw: b });
        });
      },
    );
    r.on('error', reject);
    if (init.body !== undefined) r.write(JSON.stringify(init.body));
    r.end();
  });
}

/** 只读 SSE 的第一批事件，不长期挂起 */
function readSseOnce(base: string, path: string): Promise<{ status: number; events: number; raw: string }> {
  const url = new URL(base + path);
  return new Promise((resolve, reject) => {
    const r = http.request(
      { hostname: url.hostname, port: url.port, path: url.pathname + url.search, method: 'GET' },
      (res) => {
        let b = '';
        let finished = false;
        const done = () => {
          if (finished) return;
          finished = true;
          r.destroy();
          const events = b.split('\n\n').filter((x) => x.trim().startsWith('data:')).length;
          resolve({ status: res.statusCode ?? 0, events, raw: b });
        };
        res.on('data', (c) => {
          b += c;
          if (b.includes('"status":"done"') || b.includes('"status":"failed"') || b.includes('job_not_found')) {
            setTimeout(done, 60);
          }
        });
        res.on('end', done);
        setTimeout(done, 1500);
      },
    );
    r.on('error', () => {});
    r.end();
  });
}

const H = { authorization: 'Bearer ' + TOKEN };

test('领 ticket 需要鉴权', async () => {
  const gw = await boot();
  try {
    const noAuth = await req(gw.url, '/v1/sse-ticket', { method: 'POST', body: {} });
    assert.equal(noAuth.status, 401);
    const ok = await req(gw.url, '/v1/sse-ticket', { method: 'POST', headers: H, body: {} });
    assert.equal(ok.status, 200);
    assert.match(String(ok.body.ticket), /^[A-Z0-9]{20,}$/);
    assert.equal(typeof ok.body.expiresIn, 'number');
  } finally {
    await gw.close();
  }
});

test('ticket 能订 SSE 且能收到事件', async () => {
  const gw = await boot();
  try {
    const acc = await req(gw.url, '/v1/jobs', { method: 'POST', headers: H, body: { tenant: 't', requests: [{ url: 'http://x/' }] } });
    assert.equal(acc.status, 202);
    const jobId = acc.body.job_id;

    const t = await req(gw.url, '/v1/sse-ticket', { method: 'POST', headers: H, body: { jobId } });
    const sse = await readSseOnce(gw.url, '/v1/jobs/' + jobId + '/events?ticket=' + encodeURIComponent(t.body.ticket));
    assert.equal(sse.status, 200);
    assert.ok(sse.events >= 1, '应收到至少 1 个事件，实际 ' + sse.events);
  } finally {
    await gw.close();
  }
});

test('ticket 是一次性的：第二次用同一张票被拒', async () => {
  const gw = await boot();
  try {
    const acc = await req(gw.url, '/v1/jobs', { method: 'POST', headers: H, body: { tenant: 't', requests: [{ url: 'http://x/' }] } });
    const jobId = acc.body.job_id;
    const t = await req(gw.url, '/v1/sse-ticket', { method: 'POST', headers: H, body: { jobId } });
    const ticket = encodeURIComponent(t.body.ticket);

    const first = await readSseOnce(gw.url, '/v1/jobs/' + jobId + '/events?ticket=' + ticket);
    assert.equal(first.status, 200);

    const second = await req(gw.url, '/v1/jobs/' + jobId + '/events?ticket=' + ticket);
    assert.equal(second.status, 401);
    assert.match(String(second.body.detail), /invalid or already used/);
  } finally {
    await gw.close();
  }
});

test('ticket 绑定 jobId：拿去订别的任务被拒', async () => {
  const gw = await boot();
  try {
    const a = await req(gw.url, '/v1/jobs', { method: 'POST', headers: H, body: { tenant: 't', requests: [{ url: 'http://x/' }] } });
    const b = await req(gw.url, '/v1/jobs', { method: 'POST', headers: H, body: { tenant: 't', requests: [{ url: 'http://y/' }] } });
    const t = await req(gw.url, '/v1/sse-ticket', { method: 'POST', headers: H, body: { jobId: a.body.job_id } });
    const r = await req(gw.url, '/v1/jobs/' + b.body.job_id + '/events?ticket=' + encodeURIComponent(t.body.ticket));
    assert.equal(r.status, 401);
    assert.match(String(r.body.detail), /another job/);
  } finally {
    await gw.close();
  }
});

test('过期 ticket 被拒', async () => {
  const gw = await boot({ ticketTtlMs: 80 });
  try {
    const t = await req(gw.url, '/v1/sse-ticket', { method: 'POST', headers: H, body: {} });
    await new Promise((r) => setTimeout(r, 160));
    const r = await req(gw.url, '/v1/jobs/ANY/events?ticket=' + encodeURIComponent(t.body.ticket));
    assert.equal(r.status, 401);
    assert.match(String(r.body.detail), /expired/);
  } finally {
    await gw.close();
  }
});

test('query token 默认禁用（防止长期密钥落进日志）', async () => {
  const gw = await boot();
  try {
    const r = await req(gw.url, '/v1/jobs/ANY/events?token=' + TOKEN);
    assert.equal(r.status, 401);
    assert.match(String(r.body.detail), /query token disabled/);
  } finally {
    await gw.close();
  }
});

test('显式放开后 query token 仍可用（兼容老客户端）', async () => {
  const gw = await boot({ allowTokenInQuery: true });
  try {
    const acc = await req(gw.url, '/v1/jobs', { method: 'POST', headers: H, body: { tenant: 't', requests: [{ url: 'http://x/' }] } });
    const r = await req(gw.url, '/v1/jobs/' + acc.body.job_id + '/events?token=' + TOKEN);
    // 鉴权通过即进入事件流（任务已结束会立刻回终止事件并关闭）
    assert.notEqual(r.status, 401);
  } finally {
    await gw.close();
  }
});

test('订阅不存在的 job 立刻 404，不挂住连接', async () => {
  const gw = await boot();
  try {
    const t = await req(gw.url, '/v1/sse-ticket', { method: 'POST', headers: H, body: { jobId: 'NO_SUCH_JOB' } });
    const started = Date.now();
    const r = await req(gw.url, '/v1/jobs/NO_SUCH_JOB/events?ticket=' + encodeURIComponent(t.body.ticket));
    const elapsed = Date.now() - started;
    assert.equal(r.status, 404);
    assert.equal(r.body.error, 'job_not_found');
    assert.ok(elapsed < 3000, '必须立刻返回，实际耗时 ' + elapsed + 'ms');
  } finally {
    await gw.close();
  }
});

test('SSE 心跳：长连接期间会发注释帧保活', async () => {
  // 把心跳间隔压到 80ms，才能在测试里观察到；产品默认 15s
  const prev = process.env.CK_SSE_HEARTBEAT_MS;
  process.env.CK_SSE_HEARTBEAT_MS = '80';
  const gw = await boot();
  try {
    // 造一个不会立刻结束的任务：用一个卡住的 executor
    const slow = await startGateway({
      host: '127.0.0.1',
      port: 0,
      token: TOKEN,
      hmacSecret: 's',
      maxJobRequests: 10,
      executor: {
        run: (spec: any) => new Promise(() => spec), // 永不 resolve，模拟长任务
      } as any,
      policies: { get: () => ({ siteKey: 'x', enginePreference: ['http'], rate: {}, rotation: {}, captcha: {} }), all: () => [], size: 0 } as any,
      broker: { list: () => [], stats: () => ({}), rotate: async () => ({}), report: () => {} } as any,
      pool: { health: async () => ({}), totalSize: () => 0, providerNames: ['direct'] } as any,
      metrics: fakeMetrics(),
      bus: { on: () => () => {}, emit: () => {} } as any,
      log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any,
    });
    try {
      const acc = await req(slow.url, '/v1/jobs', {
        method: 'POST',
        headers: H,
        body: { tenant: 't', requests: [{ url: 'http://x/' }] },
      });
      const jobId = acc.body.job_id;
      const t = await req(slow.url, '/v1/sse-ticket', { method: 'POST', headers: H, body: { jobId } });

      // 读 400ms 的流，应至少收到 2 个心跳注释帧
      const url = new URL(slow.url + '/v1/jobs/' + jobId + '/events?ticket=' + encodeURIComponent(t.body.ticket));
      const raw = await new Promise<string>((resolve) => {
        const r = http.request(
          { hostname: url.hostname, port: url.port, path: url.pathname + url.search, method: 'GET' },
          (res) => {
            let b = '';
            res.on('data', (c) => (b += c));
            setTimeout(() => {
              r.destroy();
              resolve(b);
            }, 400);
          },
        );
        r.on('error', () => {});
        r.end();
      });

      const hb = raw.split('\n\n').filter((x) => x.trim().startsWith(': hb'));
      assert.ok(hb.length >= 2, '应收到至少 2 个心跳帧，实际 ' + hb.length + ' 原始=' + JSON.stringify(raw.slice(0, 120)));
      // 心跳是注释帧，不应被当成事件
      const evts = raw.split('\n\n').filter((x) => x.trim().startsWith('data:'));
      assert.equal(evts.length, 0, '心跳不应产生 data 事件');
    } finally {
      await slow.close();
    }
  } finally {
    await gw.close();
    if (prev === undefined) delete process.env.CK_SSE_HEARTBEAT_MS;
    else process.env.CK_SSE_HEARTBEAT_MS = prev;
  }
});

test('成功的 SSE 订阅会写日志（打开 / 关闭各一条）', async () => {
  const logs: LogEntry[] = [];
  const gw = await boot({ logs });
  try {
    const acc = await req(gw.url, '/v1/jobs', { method: 'POST', headers: H, body: { tenant: 't', requests: [{ url: 'http://x/' }] } });
    const jobId = acc.body.job_id;
    const t = await req(gw.url, '/v1/sse-ticket', { method: 'POST', headers: H, body: { jobId } });
    await readSseOnce(gw.url, '/v1/jobs/' + jobId + '/events?ticket=' + encodeURIComponent(t.body.ticket));

    const open = logs.filter((l) => l.msg === 'sse open');
    const close = logs.filter((l) => l.msg === 'sse close');
    assert.equal(open.length, 1, '应有 1 条 sse open，实际 ' + open.length);
    assert.equal(open[0].meta.jobId, jobId);
    assert.equal(typeof open[0].meta.replayed, 'number');
    assert.equal(close.length, 1, '应有 1 条 sse close，实际 ' + close.length);
    assert.equal(typeof close[0].meta.durMs, 'number');
  } finally {
    await gw.close();
  }
});

test('订阅已结束的任务：日志标注 jobFinished 并立即关闭', async () => {
  const logs: LogEntry[] = [];
  const gw = await boot({ logs });
  try {
    const acc = await req(gw.url, '/v1/jobs', { method: 'POST', headers: H, body: { tenant: 't', requests: [{ url: 'http://x/' }] } });
    const jobId = acc.body.job_id;
    // 等任务跑完再订阅
    for (let i = 0; i < 40; i++) {
      const j = await req(gw.url, '/v1/jobs/' + jobId, { headers: H });
      if (j.body?.status === 'done') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const t = await req(gw.url, '/v1/sse-ticket', { method: 'POST', headers: H, body: { jobId } });
    await readSseOnce(gw.url, '/v1/jobs/' + jobId + '/events?ticket=' + encodeURIComponent(t.body.ticket));

    const open = logs.filter((l) => l.msg === 'sse open');
    assert.equal(open.length, 1);
    assert.equal(open[0].meta.jobFinished, true, '已完成的任务应标记 jobFinished=true');
  } finally {
    await gw.close();
  }
});

test('Authorization 头仍然照常可用', async () => {
  const gw = await boot();
  try {
    const r = await req(gw.url, '/v1/sites', { headers: H });
    assert.equal(r.status, 200);
    const bad = await req(gw.url, '/v1/sites', { headers: { authorization: 'Bearer wrong' } });
    assert.equal(bad.status, 401);
  } finally {
    await gw.close();
  }
});
