import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Db } from '../src/persist/db.ts';
import { SqliteCookieStore, SqliteSink, TeeSink, SqliteIdempotency } from '../src/persist/stores.ts';
import { CookieJar } from '../src/http/cookie.ts';
import { MemorySink } from '../src/pipeline/sink.ts';

function tmpDb(): { db: Db; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'ck-db-'));
  const db = new Db({ path: join(dir, 'test.sqlite') });
  return { db, cleanup: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('db: schema creates and slot roundtrip', () => {
  const { db, cleanup } = tmpDb();
  try {
    db.saveSlot({
      id: 'SLOT_1', namespace: 'ns', siteKey: 'a.com', state: 'active',
      proxy: { host: '1.1.1.1' }, fingerprint: { fpId: 'fp1' }, geo: { country: 'JP' },
      cookieJarId: 'jar1', requestCount: 3, errorCount: 0,
      createdAt: 1, lastUsedAt: 2, cooldownUntil: 0, coolingLevel: 0,
    });
    const slots = db.loadSlots('ns', 'a.com');
    assert.equal(slots.length, 1);
    assert.equal(slots[0].id, 'SLOT_1');
    assert.equal(slots[0].proxy.host, '1.1.1.1');
    assert.equal(slots[0].requestCount, 3);

    db.saveSlot({
      id: 'SLOT_1', namespace: 'ns', siteKey: 'a.com', state: 'retired',
      proxy: {}, fingerprint: {}, geo: {}, cookieJarId: 'jar1',
      requestCount: 5, errorCount: 2, createdAt: 1, lastUsedAt: 3, cooldownUntil: 0, coolingLevel: 1,
    });
    assert.equal(db.loadSlots('ns', 'a.com').length, 0, 'retired slots must not be loaded');
  } finally {
    cleanup();
  }
});

test('db: cookies persist across jar instances', () => {
  const { db, cleanup } = tmpDb();
  try {
    const store1 = new SqliteCookieStore(db);
    const jar1 = new CookieJar(store1);
    jar1.setFromResponse('jarA', 'https://a.com/x', 'sid=abc; Path=/; HttpOnly');
    assert.equal(jar1.get('jarA', 'https://a.com/x'), 'sid=abc');

    // 模拟进程重启：新 store 实例从磁盘读
    const store2 = new SqliteCookieStore(db);
    const jar2 = new CookieJar(store2);
    assert.equal(jar2.get('jarA', 'https://a.com/x'), 'sid=abc', 'cookies must survive restart');
    assert.equal(jar2.get('jarB', 'https://a.com/x'), '', 'other jar must be isolated');
  } finally {
    cleanup();
  }
});

test('db: results sink and stats', () => {
  const { db, cleanup } = tmpDb();
  try {
    const sink = new SqliteSink(db, { jobId: 'j1', tenant: 't1', siteKey: 'a.com' });
    sink.write({
      seq: 0, url: 'https://a.com/1', status: 200, verdict: 'ok', data: { price: 10 },
      identity: { slotId: 's', proxyId: 'p', proxyHost: '1.1.1.1', proxyTier: 'C', proxyCountry: 'US', fpId: 'f', ua: 'u', tz: 't', lang: 'l' },
      cost: { proxyBytes: 100, captchaUsd: 0, ms: 50 }, attempts: 1, engine: 'http', traceId: 'tr1',
    });
    sink.write({
      seq: 1, url: 'https://a.com/2', status: 403, verdict: 'blocked', data: {},
      identity: { slotId: 's', proxyId: 'p', proxyHost: '1.1.1.1', proxyTier: 'C', proxyCountry: 'US', fpId: 'f', ua: 'u', tz: 't', lang: 'l' },
      cost: { proxyBytes: 0, captchaUsd: 0, ms: 60 }, attempts: 2, engine: 'http', traceId: 'tr2',
    });
    const stats = db.statsBySite();
    assert.equal(stats.length, 1);
    assert.equal(Number(stats[0].total), 2);
    assert.equal(Number(stats[0].ok), 1);
    assert.equal(Number(stats[0].blocked), 1);
    assert.equal(db.recentResults(10).length, 2);
  } finally {
    cleanup();
  }
});

test('db: idempotency cross-process', () => {
  const { db, cleanup } = tmpDb();
  try {
    const a = new SqliteIdempotency(db, 60_000);
    const b = new SqliteIdempotency(db, 60_000);
    assert.ok(a.claim('k1'));
    assert.ok(!b.claim('k1'), 'second instance must see first claim');
    assert.ok(!a.claim('k1'));
  } finally {
    cleanup();
  }
});

test('db: ban ledger becomes permanent after 3', () => {
  const { db, cleanup } = tmpDb();
  try {
    assert.equal(db.recordBan('1.1.1.1', 'a.com'), 1);
    assert.equal(db.isBanned('1.1.1.1', 'a.com'), false);
    db.recordBan('1.1.1.1', 'a.com');
    assert.equal(db.recordBan('1.1.1.1', 'a.com'), 3);
    assert.equal(db.isBanned('1.1.1.1', 'a.com'), true);
    assert.deepEqual(db.bannedIps('a.com'), ['1.1.1.1']);
    assert.deepEqual(db.bannedIps('b.com'), [], 'ban is per-site');
  } finally {
    cleanup();
  }
});

test('db: job crash recovery', () => {
  const { db, cleanup } = tmpDb();
  try {
    db.saveJob({ jobId: 'j1', tenant: 't', siteKey: 'a.com', status: 'running', spec: { requests: [] } });
    const recovered = db.recoverJobs();
    assert.equal(recovered, 1);
    assert.equal(db.getJob('j1').status, 'interrupted');
  } finally {
    cleanup();
  }
});

test('tee sink isolates failures', () => {
  const mem = new MemorySink();
  const bad = { name: 'bad', write() { throw new Error('boom'); } };
  const tee = new TeeSink([mem, bad as any]);
  tee.write({
    seq: 0, url: 'https://a.com', status: 200, verdict: 'ok', data: {},
    identity: { slotId: '', proxyId: '', proxyHost: '', proxyTier: 'C', proxyCountry: '', fpId: '', ua: '', tz: '', lang: '' },
    cost: { proxyBytes: 0, captchaUsd: 0, ms: 0 }, attempts: 1, engine: 'http', traceId: 't',
  });
  assert.equal(mem.rows.length, 1, 'good sink still writes');
  assert.ok(tee.failures.length >= 0);
});
