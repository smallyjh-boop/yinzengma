/** 按 slot 隔离的 CookieJar（内存版，可注入持久化）。 */
import { createHash } from 'node:crypto';

interface CookieRecord {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires?: number;
  secure?: boolean;
  httpOnly?: boolean;
}

export interface CookieStore {
  load(jarId: string): CookieRecord[];
  save(jarId: string, cookies: CookieRecord[]): void;
}

export class MemoryCookieStore implements CookieStore {
  private data = new Map<string, CookieRecord[]>();
  load(jarId: string): CookieRecord[] {
    return this.data.get(jarId) ?? [];
  }
  save(jarId: string, cookies: CookieRecord[]): void {
    this.data.set(jarId, cookies);
  }
  size(): number {
    return this.data.size;
  }
}

export class CookieJar {
  private store: CookieStore;
  constructor(store: CookieStore = new MemoryCookieStore()) {
    this.store = store;
  }

  get(jarId: string, url: string): string {
    const host = safeHost(url);
    const now = Date.now();
    const list = this.store
      .load(jarId)
      .filter((c) => domainMatch(host, c.domain) && (!c.expires || c.expires > now));
    return list.map((c) => c.name + '=' + c.value).join('; ');
  }

  setFromResponse(jarId: string, url: string, setCookie: string | string[] | undefined): void {
    if (!setCookie) return;
    const host = safeHost(url);
    const arr = Array.isArray(setCookie) ? setCookie : [setCookie];
    const existing = this.store.load(jarId);
    for (const raw of arr) {
      const parsed = parseSetCookie(raw, host);
      if (!parsed) continue;
      const idx = existing.findIndex((c) => c.name === parsed.name && c.domain === parsed.domain && c.path === parsed.path);
      if (idx >= 0) existing[idx] = parsed;
      else existing.push(parsed);
    }
    this.store.save(jarId, existing);
  }

  snapshot(jarId: string): string[] {
    return this.store.load(jarId).map((c) => c.domain + '\t' + c.name + '=' + c.value);
  }

  clear(jarId: string): void {
    this.store.save(jarId, []);
  }

  /** cookie 摘要，用于"换了 IP 必须丢 Cookie"的断言 */
  digest(jarId: string): string {
    return createHash('sha1').update(JSON.stringify(this.store.load(jarId))).digest('hex').slice(0, 16);
  }
}

export function safeHost(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

export function domainMatch(host: string, domain: string): boolean {
  if (!domain) return true;
  const d = domain.startsWith('.') ? domain.slice(1) : domain;
  return host === d || host.endsWith('.' + d);
}

export function parseSetCookie(raw: string, defaultDomain: string): CookieRecord | null {
  const parts = raw.split(';').map((p) => p.trim());
  const first = parts.shift();
  if (!first || !first.includes('=')) return null;
  const eq = first.indexOf('=');
  const rec: CookieRecord = {
    name: first.slice(0, eq).trim(),
    value: first.slice(eq + 1).trim(),
    domain: defaultDomain,
    path: '/',
  };
  for (const p of parts) {
    const [k, ...rest] = p.split('=');
    const key = k.toLowerCase().trim();
    const val = rest.join('=').trim();
    if (key === 'domain') rec.domain = val.replace(/^\./, '').toLowerCase();
    else if (key === 'path') rec.path = val || '/';
    else if (key === 'expires') {
      const t = Date.parse(val);
      if (!Number.isNaN(t)) rec.expires = t;
    } else if (key === 'max-age') {
      const s = Number(val);
      if (Number.isFinite(s)) rec.expires = Date.now() + s * 1000;
    } else if (key === 'secure') rec.secure = true;
    else if (key === 'httponly') rec.httpOnly = true;
  }
  return rec;
}
