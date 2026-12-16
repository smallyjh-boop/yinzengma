/** 三级并发闸门：per-IP / per-site / per-tenant，令牌桶 + 最小间隔。 */
import { sleep } from '../util/async.ts';

interface Bucket {
  tokens: number;
  capacity: number;
  refillPerMs: number;
  last: number;
}

function newBucket(perMinute: number): Bucket {
  const capacity = Math.max(1, Math.round(perMinute));
  return { tokens: capacity, capacity, refillPerMs: capacity / 60_000, last: Date.now() };
}

function take(b: Bucket, now: number): number {
  const elapsed = now - b.last;
  b.tokens = Math.min(b.capacity, b.tokens + elapsed * b.refillPerMs);
  b.last = now;
  if (b.tokens >= 1) {
    b.tokens -= 1;
    return 0;
  }
  return Math.ceil((1 - b.tokens) / b.refillPerMs);
}

export interface GateLimits {
  perIpRpm: number;
  siteRpm: number;
  tenantRpm: number;
}

export class Gate {
  private byIp = new Map<string, Bucket>();
  private bySite = new Map<string, Bucket>();
  private byTenant = new Map<string, Bucket>();
  private concurrentByIp = new Map<string, number>();
  private concurrentBySite = new Map<string, number>();
  private maxPerIp: number;
  private maxPerSite: number;
  private waitCount = 0;
  private totalWaitMs = 0;

  constructor(maxPerIp = 1, maxPerSite = 8) {
    this.maxPerIp = Math.max(1, maxPerIp);
    this.maxPerSite = Math.max(1, maxPerSite);
  }

  /** 返回需要等待的毫秒数（不阻塞）。 */
  peek(ip: string, site: string, tenant: string, limits: GateLimits): number {
    const now = Date.now();
    const ipKey = ip + '|' + site;
    const wait = Math.max(
      take(this.byIp.get(ipKey) ?? this.init(this.byIp, ipKey, limits.perIpRpm), now),
      take(this.bySite.get(site) ?? this.init(this.bySite, site, limits.siteRpm), now),
      take(this.byTenant.get(tenant) ?? this.init(this.byTenant, tenant, limits.tenantRpm), now),
    );
    return wait;
  }

  private init(map: Map<string, Bucket>, key: string, rpm: number): Bucket {
    const b = newBucket(rpm);
    map.set(key, b);
    return b;
  }

  /** 阻塞直到可以发车。 */
  async waitFor(ip: string, site: string, tenant: string, limits: GateLimits, maxWaitMs = 30_000): Promise<void> {
    const started = Date.now();
    for (;;) {
      const ms = this.peek(ip, site, tenant, limits);
      if (ms <= 0) break;
      const elapsed = Date.now() - started;
      if (elapsed + ms > maxWaitMs) throw new Error('rate gate timeout: need ' + ms + 'ms more');
      this.waitCount++;
      this.totalWaitMs += ms;
      await sleep(Math.min(ms, 1000));
    }
    const ipKey = ip + '|' + site;
    this.concurrentByIp.set(ipKey, (this.concurrentByIp.get(ipKey) ?? 0) + 1);
    this.concurrentBySite.set(site, (this.concurrentBySite.get(site) ?? 0) + 1);
  }

  done(ip: string, site: string): void {
    const ipKey = ip + '|' + site;
    this.concurrentByIp.set(ipKey, Math.max(0, (this.concurrentByIp.get(ipKey) ?? 1) - 1));
    this.concurrentBySite.set(site, Math.max(0, (this.concurrentBySite.get(site) ?? 1) - 1));
  }

  concurrent(ip: string, site: string): { ip: number; site: number } {
    return { ip: this.concurrentByIp.get(ip + '|' + site) ?? 0, site: this.concurrentBySite.get(site) ?? 0 };
  }

  saturated(ip: string, site: string): boolean {
    const c = this.concurrent(ip, site);
    return c.ip >= this.maxPerIp || c.site >= this.maxPerSite;
  }

  stats(): { buckets: number; avgWaitMs: number; waits: number } {
    return {
      buckets: this.byIp.size + this.bySite.size + this.byTenant.size,
      avgWaitMs: this.waitCount ? Math.round(this.totalWaitMs / this.waitCount) : 0,
      waits: this.waitCount,
    };
  }

  reset(): void {
    this.byIp.clear();
    this.bySite.clear();
    this.byTenant.clear();
    this.concurrentByIp.clear();
    this.concurrentBySite.clear();
  }
}
