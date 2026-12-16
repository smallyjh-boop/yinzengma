/**
 * 求解并发闸门 —— 给 CPU 密集的求解路径做背压。
 *
 * 为什么需要：
 *   压测已经量过，单进程 QPS 恒定在 ~13，与并发无关（并发 1→32 时 QPS 不动，
 *   P95 从 242ms 涨到 3971ms）。原因是 Node 单线程 + ONNX 推理与图像算法都是
 *   同步 CPU 工作：多进来的请求不会更快，只会排队，最后集体超时。
 *
 *   所以正确做法不是"让它慢慢排"，而是**有界队列 + 满了立刻 503/429**，
 *   让调用方去重试或换实例。这样：
 *     - 已被接受的请求能按时完成（延迟可控）
 *     - 过载信号明确（503 + Retry-After），而不是静默堆积到超时
 *     - 横向扩容（多实例）才真正有效
 *
 * 语义：
 *   并发上限 = maxConcurrent（正在执行的任务数）
 *   队列上限 = maxQueue（等待名额）
 *   两者都满 → 直接拒绝，不排队
 */

export interface GateLimits {
  /** 同时执行的任务数上限 */
  maxConcurrent: number;
  /** 等待队列上限；0 表示不排队，并发满即拒 */
  maxQueue: number;
  /** 队列中等待超过这个时长就放弃（毫秒），避免请求无限挂 */
  maxQueueWaitMs: number;
}

export interface GateStats {
  running: number;
  queued: number;
  maxConcurrent: number;
  maxQueue: number;
  /** 累计被拒绝数（过载信号，值得监控） */
  rejected: number;
  /** 累计排队等待总时长 */
  totalQueueWaitMs: number;
  /** 观测到的最大排队时长 */
  maxObservedWaitMs: number;
}

export class OverloadedError extends Error {
  readonly retryAfterSec: number;
  constructor(retryAfterSec: number, detail: string) {
    super(detail);
    this.name = 'OverloadedError';
    this.retryAfterSec = retryAfterSec;
  }
}

interface Waiter {
  resolve: () => void;
  reject: (e: Error) => void;
  enqueuedAt: number;
  timer: ReturnType<typeof setTimeout>;
}

export class SolveGate {
  private limits: GateLimits;
  private running = 0;
  private waiters: Waiter[] = [];
  private rejected = 0;
  private totalQueueWaitMs = 0;
  private maxObservedWaitMs = 0;

  constructor(limits: Partial<GateLimits> = {}) {
    this.limits = {
      maxConcurrent: Math.max(1, limits.maxConcurrent ?? 8),
      maxQueue: Math.max(0, limits.maxQueue ?? 32),
      maxQueueWaitMs: Math.max(100, limits.maxQueueWaitMs ?? 10_000),
    };
  }

  get stats(): GateStats {
    return {
      running: this.running,
      queued: this.waiters.length,
      maxConcurrent: this.limits.maxConcurrent,
      maxQueue: this.limits.maxQueue,
      rejected: this.rejected,
      totalQueueWaitMs: this.totalQueueWaitMs,
      maxObservedWaitMs: this.maxObservedWaitMs,
    };
  }

  /**
   * 申请一个执行名额。满了按策略拒绝（抛 OverloadedError）或短暂排队。
   * 返回 release 函数，调用方**必须**在 finally 里调用。
   */
  async acquire(): Promise<() => void> {
    if (this.running < this.limits.maxConcurrent) {
      this.running++;
      return this.makeRelease();
    }

    // 不排队：直接过载
    if (this.limits.maxQueue === 0) {
      this.rejected++;
      throw new OverloadedError(1, '并发已满（maxQueue=0）');
    }
    // 队列也满：直接过载，别让请求堆积
    if (this.waiters.length >= this.limits.maxQueue) {
      this.rejected++;
      // 估算等待：按当前吞吐，一个名额大约需要 (queued+1)/maxConcurrent 轮
      const est = Math.max(1, Math.ceil((this.waiters.length + 1) / this.limits.maxConcurrent));
      throw new OverloadedError(est, `队列已满（${this.waiters.length}/${this.limits.maxQueue}）`);
    }

    await new Promise<void>((resolve, reject) => {
      const enqueuedAt = Date.now();
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.timer === timer);
        if (idx >= 0) this.waiters.splice(idx, 1);
        this.rejected++;
        reject(new OverloadedError(1, `排队超过 ${this.limits.maxQueueWaitMs}ms`));
      }, this.limits.maxQueueWaitMs);
      this.waiters.push({ resolve, reject, enqueuedAt, timer });
    });

    return this.makeRelease();
  }

  private makeRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.running = Math.max(0, this.running - 1);
      this.pump();
    };
  }

  /** 释放名额后把排队者提上来 */
  private pump(): void {
    while (this.running < this.limits.maxConcurrent && this.waiters.length > 0) {
      const w = this.waiters.shift()!;
      clearTimeout(w.timer);
      const waited = Date.now() - w.enqueuedAt;
      this.totalQueueWaitMs += waited;
      if (waited > this.maxObservedWaitMs) this.maxObservedWaitMs = waited;
      this.running++;
      w.resolve();
    }
  }
}
