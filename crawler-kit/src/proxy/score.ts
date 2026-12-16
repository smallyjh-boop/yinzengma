/** 代理评分：EWMA + 站点亲和 + 站点级黑名单（永久不再发放）。 */
import type { ProxyEndpoint } from '../core/identity.ts';

export class Scorer {
  private alpha: number;
  private scores = new Map<string, number>(); // key = ip|site
  private blocked = new Set<string>(); // key = ip|site，站点级永久封禁
  private banCounts = new Map<string, number>();

  constructor(alpha = 0.9) {
    this.alpha = alpha;
  }

  private key(ip: string, site: string): string {
    return ip + '|' + site;
  }

  score(ip: string, site: string): number {
    return this.scores.get(this.key(ip, site)) ?? 0.5;
  }

  update(ip: string, site: string, ok: boolean, latencyMs = 0): void {
    const k = this.key(ip, site);
    const prev = this.scores.get(k) ?? 0.5;
    const latencyPenalty = Math.min(0.3, latencyMs / 60_000);
    const obs = ok ? Math.max(0.4, 1 - latencyPenalty) : 0;
    this.scores.set(k, this.alpha * prev + (1 - this.alpha) * obs);
    if (!ok) {
      const n = (this.banCounts.get(k) ?? 0) + 1;
      this.banCounts.set(k, n);
      if (n >= 3) this.blocked.add(k);
    } else if ((this.banCounts.get(k) ?? 0) > 0) {
      this.banCounts.set(k, Math.max(0, (this.banCounts.get(k) ?? 1) - 1));
    }
  }

  markBanned(ip: string, site: string): void {
    this.blocked.add(this.key(ip, site));
  }

  isBlocked(ip: string, site: string): boolean {
    return this.blocked.has(this.key(ip, site));
  }

  pick(candidates: ProxyEndpoint[], site: string): ProxyEndpoint | undefined {
    const usable = candidates.filter((c) => !this.isBlocked(c.host, site));
    if (usable.length === 0) return undefined;
    return usable.reduce((best, cur) => {
      const s = this.score(cur.host, site) - cur.risk * 0.3;
      const b = this.score(best.host, site) - best.risk * 0.3;
      return s > b ? cur : best;
    });
  }

  snapshot(): { scores: Record<string, number>; blocked: string[] } {
    return { scores: Object.fromEntries(this.scores), blocked: [...this.blocked] };
  }
}
