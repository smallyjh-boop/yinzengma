/** 三层去重：URL（布隆+精确） / 任务（幂等键） / 内容（SimHash 近似）。 */
import { normalizeUrl } from './url.ts';
import { sha256Hex, simhash64, hamming64 } from '../util/json.ts';

/** 布隆过滤器（双哈希，m/n≈10，k=7）。 */
export class BloomFilter {
  private bits: Uint8Array;
  private m: number;
  private k: number;
  private count = 0;

  constructor(capacity = 1_000_000, falsePositiveRate = 0.01) {
    this.m = Math.ceil((-capacity * Math.log(falsePositiveRate)) / Math.log(2) ** 2);
    this.k = Math.max(1, Math.round((this.m / capacity) * Math.log(2)));
    this.bits = new Uint8Array(Math.ceil(this.m / 8));
  }

  private hashes(item: string): number[] {
    const h1 = Number.parseInt(sha256Hex(item).slice(0, 8), 16);
    const h2 = Number.parseInt(sha256Hex(item + '#2').slice(0, 8), 16);
    const out: number[] = [];
    for (let i = 0; i < this.k; i++) out.push((h1 + i * h2) % this.m);
    return out;
  }

  add(item: string): boolean {
    let existed = true;
    for (const h of this.hashes(item)) {
      const byte = h >> 3;
      const bit = 1 << (h & 7);
      if ((this.bits[byte] & bit) === 0) existed = false;
      this.bits[byte] |= bit;
    }
    if (!existed) this.count++;
    return !existed;
  }

  has(item: string): boolean {
    for (const h of this.hashes(item)) {
      if ((this.bits[h >> 3] & (1 << (h & 7))) === 0) return false;
    }
    return true;
  }

  get size(): number {
    return this.count;
  }

  get bitSize(): number {
    return this.m;
  }
}

export class UrlDeduper {
  private bloom: BloomFilter;
  private exact = new Set<string>();

  constructor(capacity = 1_000_000) {
    this.bloom = new BloomFilter(capacity);
  }

  /** 返回 true 表示"新 URL"（可以抓）。 */
  offer(url: string, base?: string): boolean {
    const key = normalizeUrl(url, base);
    if (this.bloom.has(key)) {
      if (this.exact.has(key)) return false;
      return false; // 布隆判定重复，保守丢弃
    }
    this.bloom.add(key);
    this.exact.add(key);
    return true;
  }

  has(url: string, base?: string): boolean {
    return this.exact.has(normalizeUrl(url, base));
  }

  get size(): number {
    return this.exact.size;
  }

  reset(): void {
    this.bloom = new BloomFilter(1_000_000);
    this.exact.clear();
  }
}

export class IdempotencyStore {
  private seen = new Map<string, number>();
  private ttlMs: number;

  constructor(ttlMs = 24 * 3600_000) {
    this.ttlMs = ttlMs;
  }

  /** 返回 true 表示首次出现。 */
  claim(key: string): boolean {
    const now = Date.now();
    const exp = this.seen.get(key);
    if (exp && exp > now) return false;
    this.seen.set(key, now + this.ttlMs);
    return true;
  }

  release(key: string): void {
    this.seen.delete(key);
  }

  prune(now = Date.now()): number {
    let n = 0;
    for (const [k, exp] of this.seen) {
      if (exp <= now) {
        this.seen.delete(k);
        n++;
      }
    }
    return n;
  }

  get size(): number {
    return this.seen.size;
  }
}

export class ContentDeduper {
  private bySimhash = new Map<string, string>(); // primaryKey -> simhash
  private threshold: number;

  constructor(threshold = 6) {
    this.threshold = threshold;
  }

  /** 返回 true 表示内容有实质变化（应落库）。 */
  changed(primaryKey: string, text: string): boolean {
    const h = simhash64(text);
    const prev = this.bySimhash.get(primaryKey);
    this.bySimhash.set(primaryKey, h);
    if (!prev) return true;
    return hamming64(prev, h) > this.threshold;
  }

  hashOf(primaryKey: string): string | undefined {
    return this.bySimhash.get(primaryKey);
  }

  get size(): number {
    return this.bySimhash.size;
  }
}
