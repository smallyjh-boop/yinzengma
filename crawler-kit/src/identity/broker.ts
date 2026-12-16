/**
 * SessionBroker：身份槽的分配 / 粘性复用 / 状态迁移 / 熔断 / 隔离。
 * 四重隔离：namespace（租户） × siteKey（站点） × slot（身份） × task（串行）。
 */
import type { IdentitySlot, AllocateOptions, ProxyEndpoint } from '../core/identity.ts';
import { newSlotId, slotIsUsable } from '../core/identity.ts';
import type { SitePolicy } from '../config/policy.ts';
import { tierAtLeast, tierRank } from '../config/policy.ts';
import type { ProxyPool } from '../proxy/provider.ts';
import type { Scorer } from '../proxy/score.ts';
import { generateFingerprint } from '../fingerprint/generate.ts';
import { pickGeo } from '../fingerprint/geo.ts';
import { consistentIndex, ulid } from '../util/rand.ts';

export interface BrokerOptions {
  pool: ProxyPool;
  scorer?: Scorer;
  maxSlotsPerSite?: number;
  defaultTtlMs?: number;
  leaseMs?: number;
}

export interface SlotStats {
  total: number;
  byState: Record<string, number>;
  bySite: Record<string, number>;
}

export class SessionBroker {
  private slots = new Map<string, IdentitySlot>();
  private index = new Map<string, string[]>(); // ns|site -> slotIds
  private opts: BrokerOptions;
  private maxSlotsPerSite: number;
  private leaseMs: number;

  constructor(opts: BrokerOptions) {
    this.opts = opts;
    this.maxSlotsPerSite = opts.maxSlotsPerSite ?? 256;
    this.leaseMs = opts.leaseMs ?? 120_000;
  }

  private key(ns: string, site: string): string {
    return ns + '|' + site;
  }

  /** 分配一个可用身份槽：粘性优先，无可用再新建。 */
  async acquire(site: SitePolicy, opts: AllocateOptions): Promise<IdentitySlot> {
    const ns = opts.namespace;
    const siteKey = site.siteKey;
    const k = this.key(ns, siteKey);
    const ids = this.index.get(k) ?? [];
    const now = Date.now();

    // 1) 粘性复用：Active / 冷却已过 / 未达轮换阈值
    const reusable = ids
      .map((id) => this.slots.get(id)!)
      .filter(
        (s) =>
          s &&
          slotIsUsable(s, now) &&
          s.requestCount < site.rotation.onRequestCount &&
          tierAtLeast(s.proxy.tier, site.requiredTier) &&
          (!s.leaseUntil || s.leaseUntil < now || s.ownerWorker === opts.workerId),
      )
      .sort((a, b) => a.requestCount - b.requestCount);

    if (reusable.length > 0 && !opts.forceNew) {
      const slot = reusable[consistentIndex(siteKey + ns, reusable.length)];
      slot.state = 'active';
      slot.ownerWorker = opts.workerId;
      slot.leaseUntil = now + this.leaseMs;
      return slot;
    }

    // 2) 新建：先拿代理（tier 下限），再取同 geo 指纹
    const lease = await this.opts.pool.acquire({
      siteKey,
      namespace: ns,
      country: site.geo?.country,
      minTier: site.requiredTier,
      denyDatacenter: tierRank(site.requiredTier) >= tierRank('A'),
      stickyTtlMs: site.rotation.stickyTtlMs,
    });
    const proxy = lease.endpoint;
    if (!tierAtLeast(proxy.tier, site.requiredTier)) {
      this.opts.pool.release(lease, 'error');
      throw new Error(
        'proxy tier below site requirement: got ' + proxy.tier + ' need ' + site.requiredTier + ' (禁止降级发放)',
      );
    }

    const slotId = newSlotId();
    const geo = site.geo?.country
      ? { ...pickGeo(site.geo.country, slotId), ...(site.geo.lang ? { lang: site.geo.lang } : {}), ...(site.geo.tz ? { tz: site.geo.tz } : {}) }
      : pickGeo(proxy.country || 'US', slotId);

    const fp = generateFingerprint({ slotKey: slotId, country: geo.country, geo });

    const slot: IdentitySlot = {
      id: slotId,
      namespace: ns,
      siteKey,
      proxy,
      fingerprint: fp,
      geo,
      cookieJarId: 'jar-' + ulid(),
      cookies: [],
      state: 'active',
      requestCount: 0,
      errorCount: 0,
      createdAt: now,
      lastUsedAt: now,
      cooldownUntil: 0,
      coolingLevel: 0,
      ownerWorker: opts.workerId,
      leaseUntil: now + this.leaseMs,
      bannedSites: [],
    };

    this.slots.set(slot.id, slot);
    ids.push(slot.id);
    this.index.set(k, ids);
    this.enforceSiteCap(k);
    return slot;
  }

  /** 上报结果，驱动状态机（这是"防封闭环"的核心）。 */
  report(slotId: string, outcome: { verdict: string; solvedChallenge?: boolean; latencyMs?: number }): IdentitySlot | undefined {
    const slot = this.slots.get(slotId);
    if (!slot) return undefined;
    const now = Date.now();
    slot.lastUsedAt = now;
    slot.requestCount += 1;

    if (outcome.verdict === 'ok' || outcome.solvedChallenge) {
      slot.errorCount = 0;
      slot.coolingLevel = 0;
      if (slot.state === 'cooling') slot.state = 'active';
      this.opts.scorer?.update(slot.proxy.host, slot.siteKey, true, outcome.latencyMs ?? 0);
      return slot;
    }

    if (outcome.verdict === 'blocked' || outcome.verdict === 'rate_limited' || outcome.verdict === 'captcha') {
      slot.errorCount += 1;
      this.opts.scorer?.update(slot.proxy.host, slot.siteKey, false, outcome.latencyMs ?? 0);
      if (outcome.verdict === 'blocked') {
        this.opts.scorer?.markBanned(slot.proxy.host, slot.siteKey);
      }
      if (slot.errorCount >= 2) {
        slot.coolingLevel += 1;
        const backoff = Math.min(2 ** slot.coolingLevel * 60_000, 2 * 3600_000);
        slot.state = 'cooling';
        slot.cooldownUntil = now + backoff;
      }
      return slot;
    }

    if (outcome.verdict === 'error') {
      slot.errorCount += 1;
    }
    return slot;
  }

  /** 换身份：换 IP 必须换指纹并丢 Cookie（硬约束）。 */
  async rotate(slotId: string, site: SitePolicy, workerId?: string): Promise<IdentitySlot | undefined> {
    const old = this.slots.get(slotId);
    if (!old) return undefined;
    this.retire(slotId);
    return this.acquire(site, { namespace: old.namespace, siteKey: old.siteKey, workerId, forceNew: true });
  }

  retire(slotId: string): void {
    const slot = this.slots.get(slotId);
    if (!slot) return;
    slot.state = 'retired';
    const k = this.key(slot.namespace, slot.siteKey);
    const ids = this.index.get(k);
    if (ids) this.index.set(k, ids.filter((id) => id !== slotId));
  }

  quarantine(slotId: string): void {
    const slot = this.slots.get(slotId);
    if (slot) slot.state = 'quarantined';
  }

  get(slotId: string): IdentitySlot | undefined {
    return this.slots.get(slotId);
  }

  list(filter?: { namespace?: string; siteKey?: string; state?: string }): IdentitySlot[] {
    return [...this.slots.values()].filter(
      (s) =>
        (!filter?.namespace || s.namespace === filter.namespace) &&
        (!filter?.siteKey || s.siteKey === filter.siteKey) &&
        (!filter?.state || s.state === filter.state),
    );
  }

  stats(): SlotStats {
    const byState: Record<string, number> = {};
    const bySite: Record<string, number> = {};
    for (const s of this.slots.values()) {
      byState[s.state] = (byState[s.state] ?? 0) + 1;
      bySite[s.siteKey] = (bySite[s.siteKey] ?? 0) + 1;
    }
    return { total: this.slots.size, byState, bySite };
  }

  /** 回收过期租约（worker 崩溃时的幽灵槽清理）。 */
  reapExpired(now = Date.now()): number {
    let n = 0;
    for (const s of this.slots.values()) {
      if (s.leaseUntil && s.leaseUntil < now && s.state === 'active') {
        s.leaseUntil = undefined;
        s.ownerWorker = undefined;
        n++;
      }
      if (s.state === 'cooling' && s.cooldownUntil < now) {
        s.state = 'active';
        s.errorCount = 0;
      }
      if (s.state === 'retired') {
        const k = this.key(s.namespace, s.siteKey);
        const ids = (this.index.get(k) ?? []).filter((id) => id !== s.id);
        this.index.set(k, ids);
      }
    }
    return n;
  }

  /** 隔离自检：跨租户/跨站点不得共用同一个 cookie jar 或指纹。 */
  assertIsolation(): string[] {
    const issues: string[] = [];
    const jarOwner = new Map<string, string>();
    const fpOwner = new Map<string, string>();
    for (const s of this.slots.values()) {
      const j = jarOwner.get(s.cookieJarId);
      if (j && j !== s.id) issues.push('cookie jar shared between slots: ' + s.cookieJarId);
      jarOwner.set(s.cookieJarId, s.id);
      const f = fpOwner.get(s.fingerprint.fpId + '|' + s.namespace);
      if (f && f !== s.id) issues.push('fingerprint reused in namespace: ' + s.fingerprint.fpId);
      fpOwner.set(s.fingerprint.fpId + '|' + s.namespace, s.id);
    }
    return issues;
  }

  private enforceSiteCap(k: string): void {
    const ids = this.index.get(k) ?? [];
    if (ids.length <= this.maxSlotsPerSite) return;
    ids.sort((a, b) => (this.slots.get(a)?.lastUsedAt ?? 0) - (this.slots.get(b)?.lastUsedAt ?? 0));
    const drop = ids.shift()!;
    this.retire(drop);
  }
}
