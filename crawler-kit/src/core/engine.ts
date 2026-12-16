/** Engine 抽象：L0 HTTP / L1 headless / L2 hardened / L3 device 都实现它。 */
import type { EngineCaps, EngineTier, RequestSpec, ResponseEnvelope, Verdict } from './types.ts';
import type { IdentitySlot } from './identity.ts';

export interface EngineContext {
  signal?: AbortSignal;
  timeoutMs?: number;
  /** 浏览器引擎专用：注入的求解器（人机验证） */
  solver?: unknown;
}

export interface FetchOutcome {
  response: ResponseEnvelope;
  verdict: Verdict;
  reason?: string;
}

export interface Engine {
  readonly name: string;
  readonly tier: Exclude<EngineTier, 'auto' | 'manual'>;
  caps(): EngineCaps;
  fetch(spec: RequestSpec, slot: IdentitySlot, ctx?: EngineContext): Promise<FetchOutcome>;
  close?(): Promise<void>;
}

export class EngineRegistry {
  private engines = new Map<string, Engine>();
  add(engine: Engine): this {
    this.engines.set(engine.name, engine);
    return this;
  }
  get(name: string): Engine | undefined {
    return this.engines.get(name);
  }
  list(): Engine[] {
    return [...this.engines.values()];
  }
  get size(): number {
    return this.engines.size;
  }
}
