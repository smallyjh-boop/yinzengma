/** ProxyProvider 抽象 + 四类实现（static / file / gateway / direct）+ 健康检查。 */
import { readFileSync } from 'node:fs';
import type { ProxyEndpoint, ProxyTier } from '../core/identity.ts';
import { ulid } from '../util/rand.ts';
import { withTimeout } from '../util/async.ts';

export type ProxyTierType = ProxyTier;

export interface ProxyQuery {
  country?: string;
  minTier?: ProxyTier;
  denyDatacenter?: boolean;
  maxRisk?: number;
  stickyTtlMs?: number;
  siteKey: string;
  namespace: string;
  sessionId?: string;
}

export interface ProxyLease {
  id: string;
  endpoint: ProxyEndpoint;
  acquiredAt: number;
  expiresAt?: number;
  provider: string;
}

export type ReleaseReason = 'ok' | 'banned' | 'timeout' | 'error';

export const TIER_ORDER: Record<ProxyTier, number> = { X: 0, C: 1, B: 2, A: 3, S: 4 };

export interface ProxyProvider {
  readonly name: string;
  acquire(q: ProxyQuery): Promise<ProxyLease>;
  release(lease: ProxyLease, reason: ReleaseReason): void;
  health(): Promise<{ ok: boolean; detail: string }>;
  size(): number;
}

export function parseProxyLine(line: string, defaults: Partial<ProxyEndpoint> = {}): ProxyEndpoint | null {
  const s = line.trim();
  if (!s || s.startsWith('#')) return null;
  // 支持：
  //   host:port
  //   scheme://host:port
  //   scheme://user:pass@host:port
  //   host:port:user:pass (老格式)
  //   host:port@country (自定义后缀)
  let country = defaults.country ?? 'US';
  let rest = s;
  const at = rest.lastIndexOf('@');
  if (at > 0 && !rest.slice(at + 1).includes('/') && !rest.slice(at + 1).includes(':')) {
    country = rest.slice(at + 1).trim().toUpperCase();
    rest = rest.slice(0, at);
  }
  let scheme: ProxyEndpoint['scheme'] = defaults.scheme ?? 'http';
  let username: string | undefined;
  let password: string | undefined;
  let host = '';
  let port = 0;

  const withScheme = /^(https?|socks5h?|socks5):\/\/(.+)$/i.exec(rest);
  if (withScheme) {
    scheme = withScheme[1].toLowerCase() as ProxyEndpoint['scheme'];
    rest = withScheme[2];
  }
  const creds = /^(.*?):(.*?)@(.+)$/.exec(rest);
  if (creds) {
    username = creds[1];
    password = creds[2];
    rest = creds[3];
  }
  if (rest.includes(':')) {
    const parts = rest.split(':');
    if (parts.length >= 4 && !creds && !withScheme) {
      host = parts[0];
      port = Number(parts[1]);
      username = parts[2];
      password = parts[3];
    } else {
      host = parts[0];
      port = Number(parts[1]);
    }
  } else {
    return null;
  }
  if (!host || !Number.isFinite(port) || port <= 0) return null;

  return {
    id: 'PX_' + ulid(),
    scheme,
    host,
    port,
    username,
    password,
    country,
    asn: defaults.asn,
    isDatacenter: defaults.isDatacenter ?? true,
    risk: defaults.risk ?? 0.1,
    tier: defaults.tier ?? 'C',
    provider: defaults.provider ?? 'static',
    stickyTtlMs: defaults.stickyTtlMs,
  };
}

export class DirectProvider implements ProxyProvider {
  readonly name = 'direct';
  private endpoint: ProxyEndpoint = {
    id: 'PX_DIRECT',
    scheme: 'direct',
    host: '0.0.0.0',
    port: 0,
    country: '',
    isDatacenter: true,
    risk: 0.6,
    tier: 'C',
    provider: 'direct',
  };
  async acquire(): Promise<ProxyLease> {
    return { id: ulid(), endpoint: this.endpoint, acquiredAt: Date.now(), provider: this.name };
  }
  release(): void {}
  async health() {
    return { ok: true, detail: 'direct' };
  }
  size() {
    return 1;
  }
}

export interface StaticProviderOptions {
  name?: string;
  tier?: ProxyTier;
  country?: string;
  entries: string[];
  isDatacenter?: boolean;
  risk?: number;
  /** 同一 IP 在冷却期内不再发放 */
  cooldownMs?: number;
}

export class StaticListProvider implements ProxyProvider {
  readonly name: string;
  private pool: ProxyEndpoint[];
  private cooldownUntil = new Map<string, number>();
  private inUse = new Map<string, number>();
  private cooldownMs: number;
  private cursor = 0;

  constructor(opts: StaticProviderOptions) {
    this.name = opts.name ?? 'static';
    this.cooldownMs = opts.cooldownMs ?? 60_000;
    this.pool = opts.entries
      .map((line) =>
        parseProxyLine(line, {
          tier: opts.tier ?? 'C',
          country: opts.country ?? 'US',
          isDatacenter: opts.isDatacenter ?? true,
          risk: opts.risk ?? 0.15,
          provider: opts.name ?? 'static',
        }),
      )
      .filter((x): x is ProxyEndpoint => x !== null);
  }

  size(): number {
    return this.pool.length;
  }

  async acquire(q: ProxyQuery): Promise<ProxyLease> {
    const now = Date.now();
    const minRank = q.minTier ? TIER_ORDER[q.minTier] : 0;
    const candidates = this.pool.filter((p) => {
      if (TIER_ORDER[p.tier] < minRank) return false;
      if (q.denyDatacenter && p.isDatacenter) return false;
      if (q.maxRisk !== undefined && p.risk > q.maxRisk) return false;
      if (q.country && p.country && p.country !== q.country.toUpperCase()) return false;
      const cd = this.cooldownUntil.get(p.id) ?? 0;
      return cd <= now;
    });
    if (candidates.length === 0) {
      throw new Error('proxy pool exhausted: provider=' + this.name + ' tier>=' + (q.minTier ?? 'X') + ' country=' + (q.country ?? 'any'));
    }
    // 轮询 + 使用次数最少优先，避免钉死单个出口
    candidates.sort((a, b) => (this.inUse.get(a.id) ?? 0) - (this.inUse.get(b.id) ?? 0));
    const chosen = candidates[this.cursor++ % candidates.length];
    this.inUse.set(chosen.id, (this.inUse.get(chosen.id) ?? 0) + 1);
    return {
      id: ulid(),
      endpoint: chosen,
      acquiredAt: now,
      expiresAt: q.stickyTtlMs ? now + q.stickyTtlMs : undefined,
      provider: this.name,
    };
  }

  release(lease: ProxyLease, reason: ReleaseReason): void {
    const id = lease.endpoint.id;
    this.inUse.set(id, Math.max(0, (this.inUse.get(id) ?? 1) - 1));
    if (reason === 'banned' || reason === 'error') {
      this.cooldownUntil.set(id, Date.now() + this.cooldownMs);
    }
  }

  async health() {
    return { ok: this.pool.length > 0, detail: 'static pool size=' + this.pool.length };
  }
}

export class FileListProvider extends StaticListProvider {
  constructor(opts: Omit<StaticProviderOptions, 'entries'> & { path: string }) {
    const entries = readFileSync(opts.path, 'utf8')
      .split(/\r?\n/)
      .filter((l) => l.trim() && !l.trim().startsWith('#'));
    super({ ...opts, entries });
  }
}

export interface GatewayProviderOptions {
  name?: string;
  tier?: ProxyTier;
  country?: string;
  /** 形如 http://user:pass@gate.example.com:8080 或 socks5://gate:1080 */
  endpoint: string;
  /** 粘性会话参数名，如 'session' / 'sid' */
  sessionParam?: string;
  ttlMs?: number;
  isDatacenter?: boolean;
  risk?: number;
}

/** 商业轮换网关：一次一 IP，通过 session 参数保持粘性。 */
export class RotatingGatewayProvider implements ProxyProvider {
  readonly name: string;
  private base: ProxyEndpoint;
  private sessionParam?: string;
  private ttlMs: number;
  private sessions = new Map<string, ProxyEndpoint>();

  constructor(opts: GatewayProviderOptions) {
    this.name = opts.name ?? 'gateway';
    this.sessionParam = opts.sessionParam;
    this.ttlMs = opts.ttlMs ?? 10 * 60_000;
    const parsed = parseProxyLine(opts.endpoint, {
      tier: opts.tier ?? 'A',
      country: opts.country ?? 'US',
      isDatacenter: opts.isDatacenter ?? false,
      risk: opts.risk ?? 0.1,
      provider: this.name,
    });
    if (!parsed) throw new Error('invalid gateway endpoint: ' + opts.endpoint);
    this.base = parsed;
  }

  size(): number {
    return Number.MAX_SAFE_INTEGER;
  }

  async acquire(q: ProxyQuery): Promise<ProxyLease> {
    const session = q.sessionId ?? q.siteKey + ':' + Math.random().toString(36).slice(2, 10);
    let ep = this.sessions.get(session);
    if (!ep) {
      const username = this.sessionParam
        ? [this.base.username, this.sessionParam + '-' + session].filter(Boolean).join('-')
        : this.base.username;
      ep = { ...this.base, id: 'PX_' + session, username, country: q.country ?? this.base.country };
      this.sessions.set(session, ep);
    }
    return { id: session, endpoint: ep, acquiredAt: Date.now(), expiresAt: Date.now() + this.ttlMs, provider: this.name };
  }

  release(lease: ProxyLease, reason: ReleaseReason): void {
    if (reason === 'banned' || reason === 'error') this.sessions.delete(lease.id);
  }

  async health() {
    return { ok: true, detail: 'gateway ' + this.base.host + ':' + this.base.port };
  }
}

export interface PoolOptions {
  providers: ProxyProvider[];
  /** 站点 → 首选 provider 名（可空） */
  siteAffinity?: Record<string, string[]>;
}

/** 多 Provider 聚合：按 tier/国家过滤后按健康度选择。 */
export class ProxyPool {
  private providers: ProxyProvider[];
  private failures = new Map<string, number>();

  constructor(opts: PoolOptions) {
    this.providers = opts.providers;
  }

  get providerNames(): string[] {
    return this.providers.map((p) => p.name);
  }

  async acquire(q: ProxyQuery): Promise<ProxyLease> {
    const ranked = [...this.providers].sort((a, b) => (this.failures.get(a.name) ?? 0) - (this.failures.get(b.name) ?? 0));
    let lastErr: unknown;
    for (const p of ranked) {
      try {
        return await withTimeout(p.acquire(q), 5000);
      } catch (e) {
        lastErr = e;
        this.failures.set(p.name, (this.failures.get(p.name) ?? 0) + 1);
      }
    }
    throw new Error('all proxy providers failed: ' + (lastErr as Error)?.message);
  }

  release(lease: ProxyLease, reason: ReleaseReason): void {
    const p = this.providers.find((x) => x.name === lease.provider);
    p?.release(lease, reason);
    if (reason === 'ok') this.failures.set(lease.provider, Math.max(0, (this.failures.get(lease.provider) ?? 1) - 1));
  }

  async health(): Promise<Array<{ name: string; ok: boolean; detail: string }>> {
    const out: Array<{ name: string; ok: boolean; detail: string }> = [];
    for (const p of this.providers) {
      try {
        const h = await withTimeout(p.health(), 3000);
        out.push({ name: p.name, ...h });
      } catch (e) {
        out.push({ name: p.name, ok: false, detail: (e as Error).message });
      }
    }
    return out;
  }

  totalSize(): number {
    return this.providers.reduce((s, p) => s + Math.min(p.size(), 100000), 0);
  }
}
