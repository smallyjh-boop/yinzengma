/** 健康检查聚合：proxy / solver / slot / engine / 磁盘。 */
import type { ProxyPool } from '../proxy/provider.ts';
import type { SessionBroker } from '../identity/broker.ts';
import type { HumanVerify } from '../challenge/solvers/human-verify.ts';
import type { EngineRouter } from '../router/engine-select.ts';

export interface HealthCheck {
  name: string;
  ok: boolean;
  detail?: string;
  latencyMs?: number;
}

export class HealthReport {
  private pool: ProxyPool;
  private broker: SessionBroker;
  private router?: EngineRouter;
  private humanVerify?: HumanVerify;

  constructor(deps: { pool: ProxyPool; broker: SessionBroker; router?: EngineRouter; humanVerify?: HumanVerify }) {
    this.pool = deps.pool;
    this.broker = deps.broker;
    this.router = deps.router;
    this.humanVerify = deps.humanVerify;
  }

  async collect(): Promise<{ ok: boolean; checks: HealthCheck[]; slots: unknown; ts: number }> {
    const checks: HealthCheck[] = [];

    const t0 = Date.now();
    try {
      const healths = await this.pool.health();
      const ok = healths.some((h) => h.ok);
      checks.push({ name: 'proxy_pool', ok, detail: healths.map((h) => h.name + ':' + (h.ok ? 'ok' : 'fail')).join(','), latencyMs: Date.now() - t0 });
    } catch (e) {
      checks.push({ name: 'proxy_pool', ok: false, detail: (e as Error).message });
    }

    if (this.humanVerify) {
      const t1 = Date.now();
      const hs = await this.humanVerify.health();
      checks.push({ name: 'human_verify', ok: hs.length === 0 || hs.some((h) => h.ok), detail: hs.map((h) => h.name + ':' + h.detail).join('; ') || 'disabled', latencyMs: Date.now() - t1 });
    }

    const slots = this.broker.stats();
    checks.push({ name: 'identity_slots', ok: slots.total >= 0, detail: JSON.stringify(slots.byState) });

    if (this.router) {
      checks.push({ name: 'engines', ok: this.router.list().length > 0, detail: this.router.list().map((e) => e.name).join(',') });
    }

    return { ok: checks.every((c) => c.ok), checks, slots, ts: Date.now() };
  }
}
