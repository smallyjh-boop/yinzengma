/**
 * 结果缓存 —— 相同验证码图不重复调用 AI。
 *
 * 键：sha256(model + 提示词版本 + 图像字节 + 任务类型)
 * 值：AiAnswer 的 json 部分 + 元信息
 *
 * 实现为「内存 LRU + 可选磁盘持久化」，三端通用：
 *  - 桌面/服务端：给 storage 实现磁盘读写
 *  - Web/App：只给内存实现（默认）
 */

export interface CacheEntry {
  key: string;
  value: unknown;
  createdAt: number;
  /** 命中次数，用于 LRU 与统计 */
  hits: number;
}

export interface CacheStorage {
  get(key: string): CacheEntry | undefined;
  set(entry: CacheEntry): void;
  delete(key: string): void;
  keys(): string[];
  clear(): void;
}

/** 纯内存 LRU */
export class MemoryCache implements CacheStorage {
  private map = new Map<string, CacheEntry>();
  private maxEntries: number;

  constructor(maxEntries = 500) {
    this.maxEntries = maxEntries;
  }

  get(key: string): CacheEntry | undefined {
    const e = this.map.get(key);
    if (!e) return undefined;
    // 提升到最近使用
    this.map.delete(key);
    e.hits++;
    this.map.set(key, e);
    return e;
  }

  set(entry: CacheEntry): void {
    if (this.map.size >= this.maxEntries && !this.map.has(entry.key)) {
      // 淘汰最久未使用
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
    this.map.set(entry.key, entry);
  }

  delete(key: string): void {
    this.map.delete(key);
  }

  keys(): string[] {
    return [...this.map.keys()];
  }

  clear(): void {
    this.map.clear();
  }

  get size(): number {
    return this.map.size;
  }
}

export interface ResultCacheOptions {
  storage?: CacheStorage;
  /** 条目存活时间 ms，默认 30 分钟 */
  ttlMs?: number;
  /** 过期清理间隔（条目数），默认每 64 次写入检查一次 */
  sweepEvery?: number;
}

/** 带 TTL 与统计的结果缓存 */
export class ResultCache {
  private storage: CacheStorage;
  private ttlMs: number;
  private writes = 0;
  private sweepEvery: number;
  private stats = { hits: 0, misses: 0, stores: 0, evictions: 0 };

  constructor(opts: ResultCacheOptions = {}) {
    this.storage = opts.storage ?? new MemoryCache();
    this.ttlMs = opts.ttlMs ?? 30 * 60 * 1000;
    this.sweepEvery = opts.sweepEvery ?? 64;
  }

  get(key: string): unknown | undefined {
    const e = this.storage.get(key);
    if (!e) {
      this.stats.misses++;
      return undefined;
    }
    if (Date.now() - e.createdAt > this.ttlMs) {
      this.storage.delete(key);
      this.stats.evictions++;
      this.stats.misses++;
      return undefined;
    }
    this.stats.hits++;
    return e.value;
  }

  set(key: string, value: unknown): void {
    this.storage.set({ key, value, createdAt: Date.now(), hits: 0 });
    this.stats.stores++;
    this.writes++;
    if (this.writes % this.sweepEvery === 0) this.sweep();
  }

  /** 清理过期条目 */
  sweep(): number {
    const now = Date.now();
    let removed = 0;
    for (const k of this.storage.keys()) {
      const e = this.storage.get(k);
      if (e && now - e.createdAt > this.ttlMs) {
        this.storage.delete(k);
        removed++;
      }
    }
    this.stats.evictions += removed;
    return removed;
  }

  clear(): void {
    this.storage.clear();
  }

  getStats(): typeof this.stats & { size: number } {
    return { ...this.stats, size: this.storage.keys().length };
  }
}

/** 文件系统持久化（仅 Node 端注入，避免浏览器 import node:fs） */
export interface FileCacheBackend {
  read(): Record<string, CacheEntry>;
  write(data: Record<string, CacheEntry>): void;
}

export class FileBackedCache implements CacheStorage {
  private mem: MemoryCache;
  private backend: FileCacheBackend;
  private dirty = false;

  constructor(backend: FileCacheBackend, maxEntries = 500) {
    this.backend = backend;
    this.mem = new MemoryCache(maxEntries);
    try {
      const loaded = backend.read();
      for (const [k, v] of Object.entries(loaded)) this.mem.set({ ...v, key: k });
    } catch {
      // 读失败就用空缓存，不影响主流程
    }
  }

  get(key: string): CacheEntry | undefined {
    return this.mem.get(key);
  }

  set(entry: CacheEntry): void {
    this.mem.set(entry);
    this.dirty = true;
    this.flush();
  }

  delete(key: string): void {
    this.mem.delete(key);
    this.dirty = true;
  }

  keys(): string[] {
    return this.mem.keys();
  }

  clear(): void {
    this.mem.clear();
    this.dirty = true;
    this.flush();
  }

  /** 立即落盘 */
  flush(): void {
    if (!this.dirty) return;
    const out: Record<string, CacheEntry> = {};
    for (const k of this.mem.keys()) {
      const e = this.mem.get(k);
      if (e) out[k] = e;
    }
    try {
      this.backend.write(out);
      this.dirty = false;
    } catch {
      // 落盘失败保持 dirty，下次再试
    }
  }
}
