/**
 * 结构化日志 + 统计 —— API 可运营的观测基础。
 *
 * 日志：每条识别请求记 JSONL（一行一 JSON），便于后续分析和接入日志系统。
 * 统计：内存聚合 + 定期落盘，提供各 provider 命中率、平均置信度、P95 耗时。
 */

import { appendFileSync, mkdirSync, existsSync, writeFileSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(root, '../../.data');
const LOG_FILE = join(DATA_DIR, 'requests.jsonl');
const STATS_FILE = join(DATA_DIR, 'stats.json');

export interface RequestLog {
  ts: string;
  route: string;
  apiKeyMasked?: string;
  provider?: string;
  source?: string; // ai | algorithm | cache
  confidence?: number;
  elapsedMs: number;
  status: number;
  ok: boolean;
}

/** 写一条请求日志（JSONL 追加，失败不影响主流程） */
export function logRequest(entry: RequestLog): void {
  try {
    mkdirSync(dirname(LOG_FILE), { recursive: true });
    appendFileSync(LOG_FILE, JSON.stringify(entry) + '\n');
  } catch {
    /* 日志失败不影响业务 */
  }
}

// ── 内存统计 ──────────────────────────────────────────────────────────────
interface StatsAgg {
  total: number;
  byProvider: Record<string, { count: number; confSum: number; confN: number; elapsed: number[] }>;
  bySource: Record<string, number>;
  byRoute: Record<string, number>;
  errors: number;
}

let stats: StatsAgg = loadStats();

function loadStats(): StatsAgg {
  if (existsSync(STATS_FILE)) {
    try {
      return JSON.parse(readFileSync(STATS_FILE, 'utf8')) as StatsAgg;
    } catch {
      /* 用默认 */
    }
  }
  return { total: 0, byProvider: {}, bySource: {}, byRoute: {}, errors: 0 };
}

function persistStats(): void {
  try {
    mkdirSync(dirname(STATS_FILE), { recursive: true });
    writeFileSync(STATS_FILE, JSON.stringify(stats));
  } catch {
    /* 忽略 */
  }
}

/** 记录一次成功识别到统计 */
export function recordStat(opts: {
  route: string;
  provider?: string;
  source?: string;
  confidence?: number;
  elapsedMs: number;
}): void {
  stats.total++;
  stats.byRoute[opts.route] = (stats.byRoute[opts.route] ?? 0) + 1;

  if (opts.source) stats.bySource[opts.source] = (stats.bySource[opts.source] ?? 0) + 1;

  const provKey = opts.provider ?? 'algorithm';
  if (!stats.byProvider[provKey]) {
    stats.byProvider[provKey] = { count: 0, confSum: 0, confN: 0, elapsed: [] };
  }
  const p = stats.byProvider[provKey];
  p.count++;
  p.elapsed.push(opts.elapsedMs);
  if (p.elapsed.length > 1000) p.elapsed.shift(); // 只保留最近 1000 次
  if (typeof opts.confidence === 'number') {
    p.confSum += opts.confidence;
    p.confN++;
  }

  // 每 50 次落盘一次
  if (stats.total % 50 === 0) persistStats();
}

/** 记录一次错误 */
export function recordError(route: string): void {
  stats.errors++;
  stats.byRoute[route] = (stats.byRoute[route] ?? 0) + 1;
  if (stats.total % 50 === 0) persistStats();
}

/** 计算分位数 */
function percentile(arr: number[], p: number): number {
  if (arr.length === 0) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, idx)];
}

/** 输出统计报告 */
export function getStatsReport(): {
  total: number;
  errors: number;
  bySource: Record<string, number>;
  byRoute: Record<string, number>;
  providers: Array<{ id: string; count: number; avgConfidence?: number; p50: number; p95: number }>;
} {
  const providers = Object.entries(stats.byProvider).map(([id, p]) => ({
    id,
    count: p.count,
    avgConfidence: p.confN > 0 ? Number((p.confSum / p.confN).toFixed(3)) : undefined,
    p50: percentile(p.elapsed, 50),
    p95: percentile(p.elapsed, 95),
  }));
  return {
    total: stats.total,
    errors: stats.errors,
    bySource: stats.bySource,
    byRoute: stats.byRoute,
    providers,
  };
}

/** 进程退出时落盘 */
export function flushStats(): void {
  persistStats();
}
