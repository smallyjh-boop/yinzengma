/** 把 Db 接到爬虫的各个抽象上：CookieStore / IdempotencyStore / Sink / Broker 快照。 */
import type { CookieStore } from '../http/cookie.ts';
import type { Db } from './db.ts';
import type { RequestResult } from '../core/types.ts';
import type { Sink } from '../pipeline/sink.ts';
import type { IdempotencyStore } from '../pipeline/dedup.ts';

/** Cookie 持久化：进程重启后登录态不丢。 */
export class SqliteCookieStore implements CookieStore {
  private db: Db;
  private cache = new Map<string, any[]>();

  constructor(db: Db) {
    this.db = db;
  }

  load(jarId: string): any[] {
    const hit = this.cache.get(jarId);
    if (hit) return hit;
    const rows = this.db.loadCookies(jarId);
    this.cache.set(jarId, rows);
    return rows;
  }

  save(jarId: string, cookies: any[]): void {
    this.cache.set(jarId, cookies);
    this.db.clearCookies(jarId);
    for (const c of cookies) this.db.saveCookie(jarId, c);
  }

  evict(jarId: string): void {
    this.cache.delete(jarId);
  }
}

/** 结果落盘 Sink。 */
export class SqliteSink implements Sink {
  readonly name = 'sqlite';
  private db: Db;
  private jobId: string;
  private tenant: string;
  private siteKey: string;

  constructor(db: Db, ctx: { jobId: string; tenant: string; siteKey: string }) {
    this.db = db;
    this.jobId = ctx.jobId;
    this.tenant = ctx.tenant;
    this.siteKey = ctx.siteKey;
  }

  write(result: RequestResult): void {
    this.db.saveResult({
      jobId: this.jobId,
      tenant: this.tenant,
      siteKey: this.siteKey,
      seq: result.seq,
      url: result.url,
      status: result.status,
      verdict: result.verdict,
      data: result.data,
      identity: result.identity,
      cost: result.cost,
      attempts: result.attempts,
      engine: result.engine,
      traceId: result.traceId,
    });
  }
}

/** 多路 Sink：同时写内存/JSONL/SQLite，任一路失败不影响其它。 */
export class TeeSink implements Sink {
  readonly name = 'tee';
  private sinks: Sink[];
  private errors: string[] = [];

  constructor(sinks: Sink[]) {
    this.sinks = sinks;
  }

  write(result: RequestResult): void {
    for (const s of this.sinks) {
      try {
        s.write(result);
      } catch (e) {
        this.errors.push(s.name + ': ' + (e as Error).message);
        if (this.errors.length > 50) this.errors.shift();
      }
    }
  }

  async close(): Promise<void> {
    for (const s of this.sinks) await s.close?.();
  }

  get failures(): string[] {
    return [...this.errors];
  }
}

/** 幂等键持久化：跨进程/重启仍生效。 */
export class SqliteIdempotency implements IdempotencyStore {
  private db: Db;
  private ttlMs: number;

  constructor(db: Db, ttlMs = 24 * 3600_000) {
    this.db = db;
    this.ttlMs = ttlMs;
  }

  claim(key: string): boolean {
    return this.db.claimIdempotency(key, this.ttlMs);
  }

  release(key: string): void {
    // 简化：不做主动释放，等 TTL 过期
  }

  prune(): number {
    return this.db.pruneIdempotency();
  }
}
