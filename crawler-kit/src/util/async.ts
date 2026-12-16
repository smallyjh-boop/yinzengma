/** 异步原语：sleep / 超时 / 重试 / 信号量 / 并发映射。零依赖。 */

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, Math.max(0, ms)));
}

export class TimeoutError extends Error {
  constructor(ms: number) {
    super('timeout after ' + ms + 'ms');
    this.name = 'TimeoutError';
  }
}

export async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  if (ms <= 0) return p;
  let timer: any;
  const timeout = new Promise<never>((_, rej) => {
    timer = setTimeout(() => rej(new TimeoutError(ms)), ms);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export interface RetryOptions {
  attempts?: number;
  baseMs?: number;
  maxMs?: number;
  jitter?: number;
  shouldRetry?: (err: unknown, attempt: number) => boolean;
  onRetry?: (err: unknown, attempt: number, delayMs: number) => void;
}

/** 指数退避 + 抖动重试。jitter=0.3 表示 ±30%。 */
export async function retry<T>(fn: (attempt: number) => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const attempts = opts.attempts ?? 3;
  const base = opts.baseMs ?? 200;
  const max = opts.maxMs ?? 10_000;
  const jitter = opts.jitter ?? 0.3;
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn(i);
    } catch (err) {
      lastErr = err;
      const isLast = i === attempts - 1;
      if (isLast) break;
      if (opts.shouldRetry && !opts.shouldRetry(err, i)) break;
      const raw = Math.min(max, base * Math.pow(2, i));
      const delay = Math.round(raw * (1 + (Math.random() * 2 - 1) * jitter));
      opts.onRetry?.(err, i, delay);
      await sleep(delay);
    }
  }
  throw lastErr;
}

/** 计数信号量，用于"每 slot 串行"这类约束。 */
export class Semaphore {
  private permits: number;
  private waiters: Array<() => void> = [];
  constructor(permits: number) {
    this.permits = Math.max(1, permits);
  }
  get available(): number {
    return this.permits;
  }
  async acquire(): Promise<() => void> {
    if (this.permits > 0) {
      this.permits--;
      return () => this.release();
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve));
    return () => this.release();
  }
  async run<T>(fn: () => Promise<T>): Promise<T> {
    const release = await this.acquire();
    try {
      return await fn();
    } finally {
      release();
    }
  }
  private release(): void {
    const next = this.waiters.shift();
    if (next) next();
    else this.permits++;
  }
}

/** 带并发上限的 map，保持输出顺序。 */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let cursor = 0;
  const workers = Math.max(1, Math.min(limit, items.length));
  const run = async (): Promise<void> => {
    for (;;) {
      const i = cursor++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: workers }, () => run()));
  return out;
}
