/** 存储：Raw 层（可 replay）+ 结构化层（JSONL/SQLite）+ 事件。 */
import { mkdirSync, writeFileSync, appendFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import type { RequestResult } from '../core/types.ts';
import { sha256Hex } from '../util/json.ts';

export interface RawRecord {
  key: string;
  url: string;
  siteKey: string;
  fetchedAt: number;
  status: number;
  headers: Record<string, string>;
  bodyFile: string;
  bodyBytes: number;
  slotId: string;
  fpId: string;
}

export class RawStore {
  private dir: string;
  private keepDays: number;

  constructor(dir: string, keepDays = 7) {
    this.dir = dir;
    this.keepDays = keepDays;
    mkdirSync(dir, { recursive: true });
  }

  put(args: { url: string; siteKey: string; status: number; headers: Record<string, string>; body: string; slotId: string; fpId: string }): RawRecord {
    const now = Date.now();
    const day = new Date(now).toISOString().slice(0, 10);
    const hash = sha256Hex(args.url + '|' + now + '|' + Math.random());
    const sub = join(this.dir, day, args.siteKey.replace(/[^\w.-]/g, '_'));
    mkdirSync(sub, { recursive: true });
    const bodyFile = join(sub, hash + '.html.gz');
    const compressed = gzipSync(Buffer.from(args.body, 'utf8'), { level: 6 });
    writeFileSync(bodyFile, compressed);
    const rec: RawRecord = {
      key: hash,
      url: args.url,
      siteKey: args.siteKey,
      fetchedAt: now,
      status: args.status,
      headers: args.headers,
      bodyFile,
      bodyBytes: compressed.byteLength,
      slotId: args.slotId,
      fpId: args.fpId,
    };
    appendFileSync(join(this.dir, 'index.jsonl'), JSON.stringify(rec) + '\n', 'utf8');
    return rec;
  }

  read(rec: RawRecord): string {
    return gunzipSync(readFileSync(rec.bodyFile)).toString('utf8');
  }

  /** replay：不重新抓站，直接重跑解析规则。 */
  replay(siteKey?: string): RawRecord[] {
    const indexPath = join(this.dir, 'index.jsonl');
    if (!existsSync(indexPath)) return [];
    return readFileSync(indexPath, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l) as RawRecord;
        } catch {
          return null;
        }
      })
      .filter((r): r is RawRecord => r !== null && (!siteKey || r.siteKey === siteKey));
  }

  prune(now = Date.now()): number {
    const cutoff = now - this.keepDays * 86_400_000;
    const recs = this.replay();
    return recs.filter((r) => r.fetchedAt < cutoff).length;
  }

  size(): { records: number; bytes: number; days: string[] } {
    const recs = this.replay();
    const days = new Set<string>();
    let bytes = 0;
    for (const r of recs) {
      bytes += r.bodyBytes;
      days.add(new Date(r.fetchedAt).toISOString().slice(0, 10));
    }
    return { records: recs.length, bytes, days: [...days].sort() };
  }
}

export interface Sink {
  readonly name: string;
  write(result: RequestResult): void | Promise<void>;
  close?(): void | Promise<void>;
}

export class JsonlSink implements Sink {
  readonly name = 'jsonl';
  private path: string;
  constructor(path: string) {
    mkdirSync(join(path, '..'), { recursive: true });
    this.path = path;
  }
  write(result: RequestResult): void {
    appendFileSync(this.path, JSON.stringify(result) + '\n', 'utf8');
  }
}

export class MemorySink implements Sink {
  readonly name = 'memory';
  readonly rows: RequestResult[] = [];
  write(result: RequestResult): void {
    this.rows.push(result);
  }
  clear(): void {
    this.rows.length = 0;
  }
}

export class EventBus {
  private listeners = new Map<string, Set<(ev: unknown) => void>>();
  on(topic: string, cb: (ev: unknown) => void): () => void {
    const set = this.listeners.get(topic) ?? new Set();
    set.add(cb);
    this.listeners.set(topic, set);
    return () => set.delete(cb);
  }
  emit(topic: string, ev: unknown): void {
    for (const cb of this.listeners.get(topic) ?? []) {
      try {
        cb(ev);
      } catch {
        /* 单个订阅者异常不影响其他 */
      }
    }
  }
  topics(): string[] {
    return [...this.listeners.keys()];
  }
}

export function summarizeSinkRows(rows: RequestResult[]): { total: number; ok: number; blocked: number; bySite: Record<string, number> } {
  const bySite: Record<string, number> = {};
  let ok = 0;
  let blocked = 0;
  for (const r of rows) {
    const site = new URL(r.url).hostname;
    bySite[site] = (bySite[site] ?? 0) + 1;
    if (r.verdict === 'ok') ok++;
    else blocked++;
  }
  return { total: rows.length, ok, blocked, bySite };
}

export function listRawDays(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
}
