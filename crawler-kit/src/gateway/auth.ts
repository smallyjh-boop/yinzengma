/** 鉴权：Bearer token + HMAC 防重放（X-CK-Sign / X-CK-Ts）。 */
import type { IncomingHttpHeaders } from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';

export interface AuthResult {
  ok: boolean;
  reason?: string;
  /** 该 token 归属的租户；未启用多租户时为空（表示单一租户/不限制） */
  tenant?: string;
}

/**
 * token → 租户 的映射簿。
 *
 * 单 token 模式（默认）：只认一个 token，tenant 为空，任务归属不做隔离（向后兼容）。
 * 多租户模式：`CK_TOKENS='{"tokA":"tenantA","tokB":"tenantB"}'`，每个 token 绑定租户，
 *             任务查询/取消/订阅都要校验归属，否则 A 能看 B 的任务。
 */
export interface TokenBook {
  /** 校验 token；命中返回租户（单 token 模式返回 undefined） */
  resolve(token: string): { tenant?: string } | undefined;
  /** 是否启用多租户（决定要不要做归属校验） */
  multiTenant: boolean;
  /** 已知租户列表（诊断用，不含 token 本身） */
  tenants(): string[];
}

export function tokenBookFromEnv(singleToken: string, raw?: string): TokenBook {
  let map: Record<string, string> | undefined;
  if (raw && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        map = {};
        for (const [tok, tenant] of Object.entries(parsed)) {
          if (typeof tenant === 'string' && tenant.trim()) map[tok] = tenant.trim();
        }
      }
    } catch {
      // 配置坏了不能静默退化成单 token —— 那会让多租户隔离凭空消失
      throw new Error('CK_TOKENS 必须是 JSON 对象，形如 {"token":"tenant"}');
    }
    if (!map || Object.keys(map).length === 0) {
      throw new Error('CK_TOKENS 解析后没有任何有效 token→tenant 映射');
    }
  }

  if (!map) {
    return {
      multiTenant: false,
      resolve: (token: string) => (safeEqual(token, singleToken) ? {} : undefined),
      tenants: () => [],
    };
  }

  const entries = Object.entries(map);
  return {
    multiTenant: true,
    resolve: (token: string) => {
      // 常数时间比较，避免按长度/前缀泄露有效 token
      let hit: string | undefined;
      for (const [tok, tenant] of entries) {
        if (safeEqual(token, tok)) hit = tenant;
      }
      return hit ? { tenant: hit } : undefined;
    },
    tenants: () => [...new Set(entries.map(([, t]) => t))],
  };
}

export function checkBearer(header: string | undefined, book: TokenBook): AuthResult {
  if (!header) return { ok: false, reason: 'missing authorization header' };
  const m = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!m) return { ok: false, reason: 'expected Bearer scheme' };
  const hit = book.resolve(m[1]);
  return hit ? { ok: true, tenant: hit.tenant } : { ok: false, reason: 'invalid token' };
}

/** 判断调用方能否访问某个租户的任务（单租户模式下恒 true） */
export function canAccessTenant(callerTenant: string | undefined, jobTenant: string | undefined, multiTenant: boolean): boolean {
  if (!multiTenant) return true;
  if (!callerTenant) return false;
  return callerTenant === jobTenant;
}

export function verifyHmac(headers: IncomingHttpHeaders, secret: string, windowMs = 300_000): AuthResult {
  const sign = headers['x-ck-sign'];
  const ts = headers['x-ck-ts'];
  if (!sign || !ts) return { ok: false, reason: 'missing X-CK-Sign/X-CK-Ts' };
  const tsNum = Number(Array.isArray(ts) ? ts[0] : ts);
  if (!Number.isFinite(tsNum)) return { ok: false, reason: 'invalid timestamp' };
  if (Math.abs(Date.now() - tsNum) > windowMs) return { ok: false, reason: 'timestamp expired (replay guard)' };
  const expected = createHmac('sha256', secret).update(String(tsNum)).digest('hex');
  const provided = Array.isArray(sign) ? sign[0] : sign;
  return safeEqual(provided, expected) ? { ok: true } : { ok: false, reason: 'signature mismatch' };
}

export function signRequest(secret: string, ts = Date.now()): { 'x-ck-ts': string; 'x-ck-sign': string } {
  const t = String(ts);
  return { 'x-ck-ts': t, 'x-ck-sign': createHmac('sha256', secret).update(t).digest('hex') };
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}
