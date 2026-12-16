/**
 * 持久化：node:sqlite（Node 22.5+ 内置，零依赖）+ 可选 Postgres/ClickHouse 适配器接口。
 * 用途：身份槽、Cookie、原始页索引、结果、封禁账本、幂等键 落盘，支持进程重启后恢复。
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;

CREATE TABLE IF NOT EXISTS slots (
  id            TEXT PRIMARY KEY,
  namespace     TEXT NOT NULL,
  site_key      TEXT NOT NULL,
  state         TEXT NOT NULL,
  proxy_json    TEXT NOT NULL,
  fp_json       TEXT NOT NULL,
  geo_json      TEXT NOT NULL,
  cookie_jar_id TEXT NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 0,
  error_count   INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  last_used_at  INTEGER NOT NULL,
  cooldown_until INTEGER NOT NULL DEFAULT 0,
  cooling_level INTEGER NOT NULL DEFAULT 0,
  owner_worker  TEXT,
  lease_until   INTEGER
);
CREATE INDEX IF NOT EXISTS idx_slots_ns_site ON slots(namespace, site_key, state);

CREATE TABLE IF NOT EXISTS cookies (
  jar_id   TEXT NOT NULL,
  domain   TEXT NOT NULL,
  path     TEXT NOT NULL,
  name     TEXT NOT NULL,
  value    TEXT NOT NULL,
  expires  INTEGER,
  secure   INTEGER DEFAULT 0,
  http_only INTEGER DEFAULT 0,
  PRIMARY KEY (jar_id, domain, path, name)
);

CREATE TABLE IF NOT EXISTS results (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id     TEXT NOT NULL,
  tenant     TEXT NOT NULL,
  site_key   TEXT NOT NULL,
  seq        INTEGER NOT NULL,
  url        TEXT NOT NULL,
  status     INTEGER NOT NULL,
  verdict    TEXT NOT NULL,
  data_json  TEXT NOT NULL,
  identity_json TEXT NOT NULL,
  cost_json  TEXT NOT NULL,
  attempts   INTEGER NOT NULL,
  engine     TEXT NOT NULL,
  trace_id   TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_results_site_ts ON results(site_key, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_results_tenant ON results(tenant, created_at DESC);

CREATE TABLE IF NOT EXISTS idempotency (
  key       TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ban_ledger (
  ip        TEXT NOT NULL,
  site_key  TEXT NOT NULL,
  count     INTEGER NOT NULL DEFAULT 1,
  last_at   INTEGER NOT NULL,
  permanent INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (ip, site_key)
);

CREATE TABLE IF NOT EXISTS jobs (
  job_id    TEXT PRIMARY KEY,
  tenant    TEXT NOT NULL,
  site_key  TEXT NOT NULL,
  status    TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  spec_json TEXT NOT NULL
);
`;

export interface DbOptions {
  path: string;
  /** 内存数据库（测试） */
  memory?: boolean;
}

export class Db {
  readonly raw: DatabaseSync;
  readonly path: string;

  constructor(opts: DbOptions) {
    if (!opts.memory) mkdirSync(dirname(opts.path), { recursive: true });
    this.path = opts.memory ? ':memory:' : opts.path;
    this.raw = new DatabaseSync(this.path);
    this.raw.exec(SCHEMA);
  }

  close(): void {
    this.raw.close();
  }

  // ---------- slots ----------
  saveSlot(s: {
    id: string;
    namespace: string;
    siteKey: string;
    state: string;
    proxy: unknown;
    fingerprint: unknown;
    geo: unknown;
    cookieJarId: string;
    requestCount: number;
    errorCount: number;
    createdAt: number;
    lastUsedAt: number;
    cooldownUntil: number;
    coolingLevel: number;
    ownerWorker?: string;
    leaseUntil?: number;
  }): void {
    this.raw
      .prepare(
        `INSERT INTO slots (id,namespace,site_key,state,proxy_json,fp_json,geo_json,cookie_jar_id,request_count,error_count,created_at,last_used_at,cooldown_until,cooling_level,owner_worker,lease_until)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET state=excluded.state, request_count=excluded.request_count, error_count=excluded.error_count,
           last_used_at=excluded.last_used_at, cooldown_until=excluded.cooldown_until, cooling_level=excluded.cooling_level,
           owner_worker=excluded.owner_worker, lease_until=excluded.lease_until`,
      )
      .run(
        s.id, s.namespace, s.siteKey, s.state,
        JSON.stringify(s.proxy), JSON.stringify(s.fingerprint), JSON.stringify(s.geo),
        s.cookieJarId, s.requestCount, s.errorCount, s.createdAt, s.lastUsedAt,
        s.cooldownUntil, s.coolingLevel, s.ownerWorker ?? null, s.leaseUntil ?? null,
      );
  }

  loadSlots(namespace?: string, siteKey?: string): any[] {
    const sql = namespace
      ? 'SELECT * FROM slots WHERE namespace=? AND site_key=? AND state != ?'
      : 'SELECT * FROM slots WHERE state != ?';
    const rows = namespace
      ? this.raw.prepare(sql).all(namespace, siteKey ?? '', 'retired')
      : this.raw.prepare(sql).all('retired');
    return (rows as any[]).map((r) => ({
      id: r.id,
      namespace: r.namespace,
      siteKey: r.site_key,
      state: r.state,
      proxy: JSON.parse(r.proxy_json),
      fingerprint: JSON.parse(r.fp_json),
      geo: JSON.parse(r.geo_json),
      cookieJarId: r.cookie_jar_id,
      cookies: [],
      requestCount: r.request_count,
      errorCount: r.error_count,
      createdAt: r.created_at,
      lastUsedAt: r.last_used_at,
      cooldownUntil: r.cooldown_until,
      coolingLevel: r.cooling_level,
      ownerWorker: r.owner_worker ?? undefined,
      leaseUntil: r.lease_until ?? undefined,
      bannedSites: [],
    }));
  }

  purgeSlots(before: number): number {
    const r = this.raw.prepare('DELETE FROM slots WHERE last_used_at < ?').run(before);
    return Number(r.changes ?? 0);
  }

  // ---------- cookies ----------
  saveCookie(jarId: string, c: { domain: string; path: string; name: string; value: string; expires?: number; secure?: boolean; httpOnly?: boolean }): void {
    this.raw
      .prepare(
        'INSERT INTO cookies (jar_id,domain,path,name,value,expires,secure,http_only) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(jar_id,domain,path,name) DO UPDATE SET value=excluded.value, expires=excluded.expires',
      )
      .run(jarId, c.domain, c.path, c.name, c.value, c.expires ?? null, c.secure ? 1 : 0, c.httpOnly ? 1 : 0);
  }

  loadCookies(jarId: string): any[] {
    return (this.raw.prepare('SELECT * FROM cookies WHERE jar_id=?').all(jarId) as any[]).map((r) => ({
      domain: r.domain,
      path: r.path,
      name: r.name,
      value: r.value,
      expires: r.expires ?? undefined,
      secure: Boolean(r.secure),
      httpOnly: Boolean(r.http_only),
    }));
  }

  clearCookies(jarId: string): void {
    this.raw.prepare('DELETE FROM cookies WHERE jar_id=?').run(jarId);
  }

  // ---------- results ----------
  saveResult(r: {
    jobId: string; tenant: string; siteKey: string; seq: number; url: string; status: number;
    verdict: string; data: unknown; identity: unknown; cost: unknown; attempts: number;
    engine: string; traceId: string;
  }): void {
    this.raw
      .prepare(
        'INSERT INTO results (job_id,tenant,site_key,seq,url,status,verdict,data_json,identity_json,cost_json,attempts,engine,trace_id,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      )
      .run(
        r.jobId, r.tenant, r.siteKey, r.seq, r.url, r.status, r.verdict,
        JSON.stringify(r.data), JSON.stringify(r.identity), JSON.stringify(r.cost),
        r.attempts, r.engine, r.traceId, Date.now(),
      );
  }

  recentResults(limit = 100, siteKey?: string): any[] {
    const rows = siteKey
      ? this.raw.prepare('SELECT * FROM results WHERE site_key=? ORDER BY id DESC LIMIT ?').all(siteKey, limit)
      : this.raw.prepare('SELECT * FROM results ORDER BY id DESC LIMIT ?').all(limit);
    return rows as any[];
  }

  statsBySite(): Array<{ site_key: string; total: number; ok: number; blocked: number }> {
    return this.raw
      .prepare(
        `SELECT site_key,
                COUNT(*) AS total,
                SUM(CASE WHEN verdict='ok' THEN 1 ELSE 0 END) AS ok,
                SUM(CASE WHEN verdict!='ok' THEN 1 ELSE 0 END) AS blocked
         FROM results GROUP BY site_key`,
      )
      .all() as any[];
  }

  // ---------- idempotency ----------
  claimIdempotency(key: string, ttlMs: number): boolean {
    const now = Date.now();
    const row = this.raw.prepare('SELECT expires_at FROM idempotency WHERE key=?').get(key) as any;
    if (row && row.expires_at > now) return false;
    this.raw
      .prepare('INSERT INTO idempotency (key,expires_at) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET expires_at=excluded.expires_at')
      .run(key, now + ttlMs);
    return true;
  }

  pruneIdempotency(now = Date.now()): number {
    const r = this.raw.prepare('DELETE FROM idempotency WHERE expires_at <= ?').run(now);
    return Number(r.changes ?? 0);
  }

  // ---------- ban ledger ----------
  recordBan(ip: string, siteKey: string, permanent = false): number {
    const now = Date.now();
    const row = this.raw.prepare('SELECT count FROM ban_ledger WHERE ip=? AND site_key=?').get(ip, siteKey) as any;
    const next = (row?.count ?? 0) + 1;
    this.raw
      .prepare(
        'INSERT INTO ban_ledger (ip,site_key,count,last_at,permanent) VALUES (?,?,?,?,?) ON CONFLICT(ip,site_key) DO UPDATE SET count=excluded.count, last_at=excluded.last_at, permanent=excluded.permanent',
      )
      .run(ip, siteKey, next, now, permanent || next >= 3 ? 1 : 0);
    return next;
  }

  bannedIps(siteKey: string): string[] {
    return (this.raw.prepare('SELECT ip FROM ban_ledger WHERE site_key=? AND permanent=1').all(siteKey) as any[]).map((r) => r.ip);
  }

  isBanned(ip: string, siteKey: string): boolean {
    const row = this.raw.prepare('SELECT permanent FROM ban_ledger WHERE ip=? AND site_key=?').get(ip, siteKey) as any;
    return Boolean(row?.permanent);
  }

  // ---------- jobs ----------
  saveJob(j: { jobId: string; tenant: string; siteKey: string; status: string; spec: unknown }): void {
    const now = Date.now();
    this.raw
      .prepare('INSERT INTO jobs (job_id,tenant,site_key,status,created_at,updated_at,spec_json) VALUES (?,?,?,?,?,?,?) ON CONFLICT(job_id) DO UPDATE SET status=excluded.status, updated_at=excluded.updated_at')
      .run(j.jobId, j.tenant, j.siteKey, j.status, now, now, JSON.stringify(j.spec));
  }

  getJob(jobId: string): any {
    const r = this.raw.prepare('SELECT * FROM jobs WHERE job_id=?').get(jobId) as any;
    if (!r) return undefined;
    return { jobId: r.job_id, tenant: r.tenant, siteKey: r.site_key, status: r.status, createdAt: r.created_at, updatedAt: r.updated_at, spec: JSON.parse(r.spec_json) };
  }

  /** 崩溃恢复：把所有 running 的 job 标成 interrupted */
  recoverJobs(): number {
    const r = this.raw.prepare("UPDATE jobs SET status='interrupted', updated_at=? WHERE status='running'").run(Date.now());
    return Number(r.changes ?? 0);
  }

  size(): number {
    try {
      const s = this.raw.prepare('SELECT page_count * page_size AS bytes FROM pragma_page_count(), pragma_page_size()').get() as any;
      return Number(s?.bytes ?? 0);
    } catch {
      return 0;
    }
  }
}
