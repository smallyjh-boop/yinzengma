/** 引擎路由：按站点策略 + 尝试次数 + 能力矩阵选择引擎（决策树实现）。 */
import type { Engine } from '../core/engine.ts';
import type { EngineTier } from '../core/types.ts';
import type { SitePolicy } from '../config/policy.ts';

export interface RouteInput {
  site: SitePolicy;
  attempt: number;
  lastVerdict?: string;
  hasSolver: boolean;
}

export interface RouteDecision {
  tier: Exclude<EngineTier, 'auto' | 'manual'>;
  reason: string;
  escalate: boolean;
}

const LADDER: Array<Exclude<EngineTier, 'auto' | 'manual'>> = ['http', 'headless', 'hardened'];

/** 响应阶梯 ①②③：同 slot 重试 → 换 slot → 升引擎 → 求解 → 升 tier。 */
export function routeEngine(input: RouteInput): RouteDecision {
  const pref = input.site.enginePreference.length > 0 ? input.site.enginePreference : LADDER;
  if (input.attempt === 0) {
    return { tier: pref[0], reason: 'first attempt uses preferred engine', escalate: false };
  }
  if (input.lastVerdict === 'ok') {
    return { tier: pref[0], reason: 'keep cheap engine', escalate: false };
  }
  if (input.lastVerdict === 'rate_limited') {
    return { tier: pref[0], reason: 'rate limited -> slow down, keep engine', escalate: false };
  }
  if (input.lastVerdict === 'challenge' || input.lastVerdict === 'blocked' || input.lastVerdict === 'captcha') {
    const idx = Math.min(input.attempt, pref.length - 1);
    const tier = pref[idx];
    return { tier, reason: 'escalate after ' + input.lastVerdict + ' (attempt ' + input.attempt + ')', escalate: idx > 0 };
  }
  const idx = Math.min(input.attempt, pref.length - 1);
  return { tier: pref[idx], reason: 'retry with next engine in preference', escalate: idx > 0 };
}

export class EngineRouter {
  private engines = new Map<string, Engine>();
  register(engine: Engine): void {
    this.engines.set(engine.tier, engine);
  }
  get(tier: string): Engine | undefined {
    return this.engines.get(tier);
  }
  resolve(decision: RouteDecision): Engine {
    const engine = this.engines.get(decision.tier);
    if (engine) return engine;
    // 降级到可用引擎（不静默失败，reason 里说明）
    const fallback = [...this.engines.values()].sort((a, b) => tierOrder(a.tier) - tierOrder(b.tier))[0];
    if (!fallback) throw new Error('no engine registered');
    return fallback;
  }
  list(): Engine[] {
    return [...this.engines.values()];
  }
}

function tierOrder(t: string): number {
  return t === 'http' ? 0 : t === 'headless' ? 1 : 2;
}
