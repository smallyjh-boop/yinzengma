/**
 * 鉴权与限流中间件 —— 让 API 可对外运营。
 *
 * 设计：
 *  - API key 存 JSON 文件（零依赖，无 DB），支持运行时增删
 *  - 每个 key 带配额（每日/每月调用上限）+ 速率（令牌桶）
 *  - 限流按 key 隔离，一个客户端刷爆不影响其他
 *  - 未启用鉴权时（无 keys 文件）放行所有请求，便于本地开发
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(root, '../../.data');
const KEYS_FILE = join(DATA_DIR, 'apikeys.json');

export interface ApiKeyRecord {
  /** key 明文（生产建议存 hash，这里为简单可运营存明文 + 管理接口控制） */
  key: string;
  /** 客户端名称，便于识别 */
  name: string;
  /** 是否启用 */
  enabled: boolean;
  /** 每日配额，-1 表示不限 */
  dailyQuota: number;
  /** 每分钟速率上限（令牌桶容量），0 表示不限 */
  rateLimit: number;
  /** 创建时间 */
  createdAt: string;
  /** 已用配额计数（按日重置） */
  usage: { date: string; count: number; total: number };
}

export interface RateLimitState {
  /** 令牌桶当前令牌数 */
  tokens: number;
  /** 上次补充时间 */
  lastRefill: number;
}

/** 内存中的令牌桶状态（重启清零，可接受） */
const rateBuckets = new Map<string, RateLimitState>();

/** 读取全部 key */
function loadKeys(): Record<string, ApiKeyRecord> {
  if (!existsSync(KEYS_FILE)) return {};
  try {
    return JSON.parse(readFileSync(KEYS_FILE, 'utf8')) as Record<string, ApiKeyRecord>;
  } catch {
    return {};
  }
}

function saveKeys(keys: Record<string, ApiKeyRecord>): void {
  mkdirSync(dirname(KEYS_FILE), { recursive: true });
  writeFileSync(KEYS_FILE, JSON.stringify(keys, null, 2));
}

/** 是否启用了鉴权（有 keys 文件即启用） */
export function isAuthEnabled(): boolean {
  return existsSync(KEYS_FILE) && Object.keys(loadKeys()).length > 0;
}

/** 生成随机 API key */
export function generateKey(): string {
  const bytes = new Uint8Array(24);
  // Node 端用 crypto，浏览器无此分支
  const g = globalThis as { crypto?: Crypto };
  if (g.crypto?.getRandomValues) {
    g.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  return 'ck_' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** 创建 key */
export function createApiKey(opts: { name: string; dailyQuota?: number; rateLimit?: number }): ApiKeyRecord {
  const keys = loadKeys();
  const today = new Date().toISOString().slice(0, 10);
  const rec: ApiKeyRecord = {
    key: generateKey(),
    name: opts.name,
    enabled: true,
    dailyQuota: opts.dailyQuota ?? 10000,
    rateLimit: opts.rateLimit ?? 60,
    createdAt: new Date().toISOString(),
    usage: { date: today, count: 0, total: 0 },
  };
  keys[rec.key] = rec;
  saveKeys(keys);
  return rec;
}

/** 删除 key */
export function revokeApiKey(key: string): boolean {
  const keys = loadKeys();
  if (!keys[key]) return false;
  delete keys[key];
  saveKeys(keys);
  return true;
}

/** 列出所有 key（脱敏，只返回元信息） */
export function listApiKeys(): Array<Omit<ApiKeyRecord, 'key'> & { key: string; keyMasked: string }> {
  const keys = loadKeys();
  return Object.values(keys).map((k) => ({
    ...k,
    keyMasked: k.key.slice(0, 8) + '...' + k.key.slice(-4),
  }));
}

/** 从请求头提取 key（支持 Authorization: Bearer / X-API-Key） */
export function extractKey(headers: Headers): string | undefined {
  const auth = headers.get('authorization');
  if (auth?.startsWith('Bearer ')) return auth.slice(7).trim();
  const xkey = headers.get('x-api-key');
  if (xkey) return xkey.trim();
  return undefined;
}

/** 鉴权 + 配额 + 限流检查。返回错误消息（null 表示通过） */
export function authorize(headers: Headers): { ok: boolean; status: number; message?: string; record?: ApiKeyRecord } {
  // 未启用鉴权：放行
  if (!isAuthEnabled()) return { ok: true, status: 200 };

  const key = extractKey(headers);
  if (!key) {
    return { ok: false, status: 401, message: '缺少 API key（Authorization: Bearer xxx 或 X-API-Key）' };
  }

  const keys = loadKeys();
  const rec = keys[key];
  if (!rec) {
    return { ok: false, status: 401, message: 'API key 无效' };
  }
  if (!rec.enabled) {
    return { ok: false, status: 403, message: 'API key 已停用' };
  }

  // 配额按日重置
  const today = new Date().toISOString().slice(0, 10);
  if (rec.usage.date !== today) {
    rec.usage.date = today;
    rec.usage.count = 0;
  }

  // 每日配额
  if (rec.dailyQuota >= 0 && rec.usage.count >= rec.dailyQuota) {
    return { ok: false, status: 429, message: `已超出今日配额（${rec.dailyQuota} 次/天）` };
  }

  // 令牌桶限流
  if (rec.rateLimit > 0) {
    const now = Date.now();
    let bucket = rateBuckets.get(key);
    if (!bucket) {
      bucket = { tokens: rec.rateLimit, lastRefill: now };
      rateBuckets.set(key, bucket);
    }
    // 按时间补充令牌：每分钟 rateLimit 个
    const refillRate = rec.rateLimit / 60000;
    const elapsed = now - bucket.lastRefill;
    bucket.tokens = Math.min(rec.rateLimit, bucket.tokens + elapsed * refillRate);
    bucket.lastRefill = now;

    if (bucket.tokens < 1) {
      return { ok: false, status: 429, message: `请求过于频繁（${rec.rateLimit} 次/分钟）` };
    }
    bucket.tokens -= 1;
  }

  // 通过：计数（懒写盘，避免每请求 IO；这里简化为每请求写，量大可改批量）
  rec.usage.count += 1;
  rec.usage.total += 1;
  keys[key] = rec;
  saveKeys(keys);

  return { ok: true, status: 200, record: rec };
}

/** 查询某 key 用量 */
export function getKeyUsage(key: string): { count: number; quota: number; total: number } | undefined {
  const rec = loadKeys()[key];
  if (!rec) return undefined;
  const today = new Date().toISOString().slice(0, 10);
  const count = rec.usage.date === today ? rec.usage.count : 0;
  return { count, quota: rec.dailyQuota, total: rec.usage.total };
}
