/**
 * ProviderChain —— 多 Provider 降级链调度器。
 *
 * 这是方案 B 的核心粘合层：
 *   本地小模型（快/免费/离线）→ 远程大模型（强/复杂图）→ 纯算法兜底
 *
 * 职责：
 *  1. 按顺序尝试 Provider，任一成功即返回
 *  2. 记录每次尝试（StrategyAttempt），失败归因
 *  3. 结果缓存：相同图 + 相同 provider 不重复调用
 *  4. 可按任务类型/图片特征动态过滤 Provider（如本地模型不接多图）
 *  5. 全链失败时抛聚合错误，带每个 Provider 的失败原因
 */

import type { AiAnswer, AiProvider, AiSolveRequest } from './provider.ts';
import { CaptchaError, ErrorCode } from '../errors.ts';
import { ResultCache } from './cache.ts';
import { sha256Hex } from '../util/hash.ts';

export interface ChainEntry {
  provider: AiProvider;
  /** 该 Provider 只处理这些任务（正则匹配 prompt 或由路由函数判断） */
  accepts?: (req: AiSolveRequest) => boolean;
  /** 优先级：数字越小越先尝试 */
  priority?: number;
  /** 是否在失败后继续下一个（默认 true） */
  continueOnFailure?: boolean;
}

export interface ChainOptions {
  entries: ChainEntry[];
  cache?: ResultCache;
  /** 是否启用缓存（默认 true） */
  useCache?: boolean;
}

export interface ChainResult extends AiAnswer {
  /** 实际命中哪个 provider */
  usedProviderId: string;
  /** 每次尝试记录 */
  attempts: Array<{
    providerId: string;
    ok: boolean;
    elapsedMs: number;
    reason?: string;
  }>;
  /** 是否命中缓存 */
  cached: boolean;
}

export class ProviderChain {
  private entries: ChainEntry[];
  private cache?: ResultCache;
  private useCache: boolean;

  constructor(opts: ChainOptions) {
    this.entries = [...opts.entries].sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100));
    this.cache = opts.cache;
    this.useCache = opts.useCache !== false;
  }

  /** 运行时插入高优先级 Provider（如运行时探测到本地模型可用） */
  prepend(entry: ChainEntry): void {
    this.entries.unshift(entry);
    this.entries.sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100));
  }

  /** 移除某个 provider */
  remove(providerId: string): void {
    this.entries = this.entries.filter((e) => e.provider.id !== providerId);
  }

  /** 当前链路信息（健康检查用） */
  listReady(): ProviderInfoLite[] {
    return this.entries.map((e) => e.provider.info());
  }

  async solve(req: AiSolveRequest): Promise<ChainResult> {
    const attempts: ChainResult['attempts'] = [];

    // 1. 查缓存
    const cacheKey = this.useCache ? await this.buildCacheKey(req) : undefined;
    if (cacheKey) {
      const cached = this.cache?.get(cacheKey);
      if (cached !== undefined) {
        const ans = cached as ChainResult;
        return { ...ans, cached: true, attempts: ans.attempts };
      }
    }

    // 2. 依次尝试
    const failures: Array<{ id: string; err: unknown }> = [];
    for (const entry of this.entries) {
      const provider = entry.provider;
      // 路由过滤
      if (entry.accepts && !entry.accepts(req)) {
        continue;
      }
      // 未就绪直接跳过
      if (!provider.isReady()) {
        attempts.push({
          providerId: provider.id,
          ok: false,
          elapsedMs: 0,
          reason: provider.unavailableReason() ?? 'not ready',
        });
        continue;
      }

      const started = Date.now();
      try {
        const ans = await provider.solve(req);
        const elapsed = Date.now() - started;
        attempts.push({ providerId: provider.id, ok: true, elapsedMs: elapsed });

        const result: ChainResult = {
          ...ans,
          usedProviderId: provider.id,
          attempts,
          cached: false,
        };

        // 写缓存
        if (cacheKey) {
          this.cache?.set(cacheKey, { ...result, cached: true });
        }
        return result;
      } catch (e) {
        const elapsed = Date.now() - started;
        const err = e as Error;
        attempts.push({
          providerId: provider.id,
          ok: false,
          elapsedMs: elapsed,
          reason: err.message,
        });
        failures.push({ id: provider.id, err: e });
        // 不继续则立刻抛
        if (entry.continueOnFailure === false) {
          throw this.aggregate(failures, attempts);
        }
      }
    }

    // 3. 全链失败
    throw this.aggregate(failures, attempts);
  }

  private aggregate(
    failures: Array<{ id: string; err: unknown }>,
    attempts: ChainResult['attempts'],
  ): CaptchaError {
    const detail = failures.map((f) => ({
      provider: f.id,
      code: f.err instanceof CaptchaError ? f.err.code : 'UNKNOWN',
      message: f.err instanceof Error ? f.err.message : String(f.err),
    }));
    return new CaptchaError(
      ErrorCode.NoProvider,
      `所有 Provider 都失败（尝试 ${attempts.length} 个）`,
      detail,
      503,
    );
  }

  /** 缓存键：模型无关，只依赖「图 + 提示词」 */
  private async buildCacheKey(req: AiSolveRequest): Promise<string> {
    const parts = [req.system, req.prompt, req.jsonSchema ?? ''];
    for (const img of req.images) {
      parts.push(await sha256Hex(img.base64));
      parts.push(img.mime);
    }
    return await sha256Hex(parts.join('|'));
  }
}

type ProviderInfoLite = ReturnType<AiProvider['info']>;

/** 便捷：把 provider 数组转成 entries */
export function chainFrom(
  providers: AiProvider[],
  opts: { cache?: ResultCache; useCache?: boolean } = {},
): ProviderChain {
  return new ProviderChain({
    entries: providers.map((p, i) => ({ provider: p, priority: i })),
    ...opts,
  });
}

/**
 * 任务路由：按 prompt 特征判断该请求是否适合本地小模型。
 * 本地模型只擅长「单图纯文字」，遇到多图/JSON/点选/滑块/旋转交给远程。
 */
export function isLocalFriendly(req: AiSolveRequest): boolean {
  if (req.images.length !== 1) return false;
  if (req.jsonSchema) return false;
  // 含点选/滑块/旋转关键词的不适合
  const bad = ['"points"', '"x":', '"angle":', '点选', '滑块', '旋转', '点击'];
  if (bad.some((k) => req.prompt.includes(k))) return false;
  return true;
}
