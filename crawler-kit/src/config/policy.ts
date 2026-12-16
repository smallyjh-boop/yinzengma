/** 站点策略：数据不是代码，可热更、可灰度。 */
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join, extname } from 'node:path';
import type { EngineTier, ProxyTier } from '../core/types.ts';
import { parseDocument } from './yaml.ts';

export interface SitePolicy {
  siteKey: string;
  version: number;
  enginePreference: Exclude<EngineTier, 'auto' | 'manual'>[];
  requiredTier: ProxyTier;
  geo?: { country?: string; lang?: string; tz?: string };
  concurrency: { perIp: number; perAsn: number; total: number };
  rate: { perIpRpm: number; siteRpm: number; jitter: 'lognormal' | 'uniform' | 'fixed' };
  rotation: { onRequestCount: number; onError: number; stickyTtlMs: number };
  detectRules: string[];
  captcha: {
    provider: string;
    budgetUsdPerDay: number;
    endpoint?: string;
    apiKey?: string;
    enabled: boolean;
    /** 已知题型：直接指定，跳过页面关键字推断（更稳） */
    kind?: 'image_text' | 'click_text' | 'icon_select' | 'slide_gap' | 'rotate';
    /** 验证码元素选择器：不指定则由 DOM 关键字猜测 */
    selectors?: { bg?: string; piece?: string; primary?: string; question?: string };
  };
  extractors?: Array<{ name: string; type: string; expr: string; transform?: string[] }>;
  callbacks?: { url: string; events: string[]; secret?: string };
  notes?: string;
}

export const DEFAULT_POLICY: SitePolicy = {
  siteKey: '__default__',
  version: 1,
  enginePreference: ['http', 'headless'],
  requiredTier: 'X',
  concurrency: { perIp: 1, perAsn: 4, total: 8 },
  rate: { perIpRpm: 12, siteRpm: 240, jitter: 'lognormal' },
  rotation: { onRequestCount: 40, onError: 2, stickyTtlMs: 30 * 60_000 },
  detectRules: ['rules/default.yaml'],
  captcha: { provider: 'http', budgetUsdPerDay: 0, enabled: false },
};

const TIER_ORDER: Record<ProxyTier, number> = { X: 0, C: 1, B: 2, A: 3, S: 4 };

export function tierRank(t: ProxyTier): number {
  return TIER_ORDER[t] ?? 0;
}

export function tierAtLeast(actual: ProxyTier, required: ProxyTier): boolean {
  return tierRank(actual) >= tierRank(required);
}

export class PolicyStore {
  private policies = new Map<string, SitePolicy>();
  private dir?: string;

  constructor(dir?: string) {
    if (dir) this.dir = dir;
    if (dir && existsSync(dir)) this.loadDir(dir);
  }

  loadDir(dir: string): number {
    let count = 0;
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (!statSync(full).isFile()) continue;
      if (!['.yaml', '.yml', '.json'].includes(extname(full).toLowerCase())) continue;
      try {
        const raw: any = parseDocument(readFileSync(full, 'utf8'), full);
        if (raw && typeof raw === 'object' && raw.site_key) {
          this.set(normalizePolicy(raw));
          count++;
        }
      } catch (e) {
        // 单个策略坏了不影响其它站点
        console.error('[policy] failed to load ' + full + ': ' + (e as Error).message);
      }
    }
    return count;
  }

  set(policy: SitePolicy): void {
    this.policies.set(policy.siteKey, policy);
  }

  get(siteKey: string): SitePolicy {
    return this.policies.get(siteKey) ?? { ...DEFAULT_POLICY, siteKey };
  }

  has(siteKey: string): boolean {
    return this.policies.has(siteKey);
  }

  all(): SitePolicy[] {
    return [...this.policies.values()];
  }

  get size(): number {
    return this.policies.size;
  }

  get directory(): string | undefined {
    return this.dir;
  }
}

export function normalizePolicy(raw: any): SitePolicy {
  const base = { ...DEFAULT_POLICY };
  return {
    siteKey: String(raw.site_key ?? raw.siteKey ?? base.siteKey),
    version: Number(raw.version ?? 1),
    enginePreference: (raw.engine_preference ?? raw.enginePreference ?? base.enginePreference).map((s: string) =>
      s === 'headless' ? 'headless' : s === 'hardened' ? 'hardened' : 'http',
    ),
    requiredTier: (raw.required_tier ?? raw.requiredTier ?? base.requiredTier) as ProxyTier,
    geo: raw.geo ? { country: raw.geo.country, lang: raw.geo.lang, tz: raw.geo.tz } : undefined,
    concurrency: {
      perIp: Number(raw.concurrency?.per_ip ?? raw.concurrency?.perIp ?? base.concurrency.perIp),
      perAsn: Number(raw.concurrency?.per_asn ?? raw.concurrency?.perAsn ?? base.concurrency.perAsn),
      total: Number(raw.concurrency?.total ?? base.concurrency.total),
    },
    rate: {
      perIpRpm: Number(raw.rate?.per_ip_rpm ?? raw.rate?.perIpRpm ?? base.rate.perIpRpm),
      siteRpm: Number(raw.rate?.site_rpm ?? raw.rate?.siteRpm ?? base.rate.siteRpm),
      jitter: (raw.rate?.jitter ?? base.rate.jitter) as SitePolicy['rate']['jitter'],
    },
    rotation: {
      onRequestCount: Number(raw.rotation?.on_request_count ?? raw.rotation?.onRequestCount ?? base.rotation.onRequestCount),
      onError: Number(raw.rotation?.on_error ?? raw.rotation?.onError ?? base.rotation.onError),
      stickyTtlMs: parseDuration(raw.rotation?.sticky_ttl ?? raw.rotation?.stickyTtl ?? '30m'),
    },
    detectRules: Array.isArray(raw.detect)
      ? raw.detect.map(String)
      : raw.detect
        ? [String(raw.detect)]
        : raw.detect_rules ?? base.detectRules,
    captcha: {
      provider: String(raw.captcha?.provider ?? 'http'),
      budgetUsdPerDay: Number(raw.captcha?.budget_usd_per_day ?? raw.captcha?.budgetUsdPerDay ?? 0),
      endpoint: raw.captcha?.endpoint ? String(raw.captcha.endpoint) : undefined,
      apiKey: raw.captcha?.api_key ? String(raw.captcha.api_key) : undefined,
      enabled: raw.captcha?.enabled !== false,
      kind: raw.captcha?.kind ? String(raw.captcha.kind) as SitePolicy['captcha']['kind'] : undefined,
      selectors: raw.captcha?.selectors
        ? {
            bg: raw.captcha.selectors.bg ? String(raw.captcha.selectors.bg) : undefined,
            piece: raw.captcha.selectors.piece ? String(raw.captcha.selectors.piece) : undefined,
            primary: raw.captcha.selectors.primary ? String(raw.captcha.selectors.primary) : undefined,
            question: raw.captcha.selectors.question ? String(raw.captcha.selectors.question) : undefined,
          }
        : undefined,
    },
    extractors: raw.extractors,
    callbacks: raw.callbacks,
    notes: raw.notes,
  };
}

/** '30m' / '2h' / '45s' / '500ms' -> 毫秒 */
export function parseDuration(v: unknown, fallback = 0): number {
  if (typeof v === 'number') return v;
  if (typeof v !== 'string') return fallback;
  const m = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?\s*$/i.exec(v);
  if (!m) return fallback;
  const n = Number.parseFloat(m[1]);
  switch ((m[2] ?? 'ms').toLowerCase()) {
    case 'ms':
      return Math.round(n);
    case 's':
      return Math.round(n * 1000);
    case 'm':
      return Math.round(n * 60_000);
    case 'h':
      return Math.round(n * 3_600_000);
    case 'd':
      return Math.round(n * 86_400_000);
    default:
      return Math.round(n);
  }
}
