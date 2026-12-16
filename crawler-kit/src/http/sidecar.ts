/**
 * curl-impersonate 侧车客户端：把真实 JA3/JA4 用在请求上。
 *
 * 侧车协议（本仓库 services/curl-impersonate 已实现，也可指向自建服务）：
 *   POST /fetch { url, method, headers[][], body, proxy, impersonate, timeout_ms }
 *   -> { status, headers{}, body, bytes, url, elapsed_ms, ja3?, ja4? }
 * 侧车回报的 ja3/ja4 会与声明值比对，不一致直接判指纹漂移（这是"真防封"的闭环）。
 */
import type { ProxyEndpoint } from '../core/identity.ts';
import { verifyJa3, type Ja3CheckResult } from './ja3.ts';

export interface SidecarFetchInput {
  url: string;
  method: string;
  headers: Array<[string, string]>;
  body?: string;
  proxy: ProxyEndpoint;
  impersonate: string;
  ja3?: string;
  ja4?: string;
  timeoutMs: number;
}

export interface SidecarFetchOutput {
  status: number;
  headers: Record<string, string>;
  body: string;
  bytes: number;
  url: string;
  elapsedMs: number;
  ja3?: string;
  ja4?: string;
  transport: string;
}

export class SidecarClient {
  private endpoint: string;
  private token?: string;
  private available: boolean | undefined;

  constructor(endpoint: string, token?: string) {
    this.endpoint = endpoint.replace(/\/$/, '');
    this.token = token;
  }

  async health(timeoutMs = 3000): Promise<{ ok: boolean; detail: string; impersonates?: string[] }> {
    try {
      const res = await fetch(this.endpoint + '/health', { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) return { ok: false, detail: 'HTTP ' + res.status };
      const j: any = await res.json();
      this.available = Boolean(j.ok);
      return { ok: Boolean(j.ok), detail: j.engine ?? 'curl-impersonate', impersonates: j.impersonates };
    } catch (e) {
      this.available = false;
      return { ok: false, detail: (e as Error).message };
    }
  }

  async isAvailable(): Promise<boolean> {
    if (this.available !== undefined) return this.available;
    const h = await this.health();
    return h.ok;
  }

  async fetch(input: SidecarFetchInput): Promise<SidecarFetchOutput> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (this.token) headers['authorization'] = 'Bearer ' + this.token;
    const res = await fetch(this.endpoint + '/fetch', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        url: input.url,
        method: input.method,
        headers: input.headers,
        body: input.body,
        proxy:
          input.proxy.scheme === 'direct'
            ? null
            : {
                scheme: input.proxy.scheme,
                host: input.proxy.host,
                port: input.proxy.port,
                username: input.proxy.username,
                password: input.proxy.password,
              },
        impersonate: input.impersonate,
        timeout_ms: input.timeoutMs,
      }),
      signal: AbortSignal.timeout(input.timeoutMs + 15_000),
    });
    if (!res.ok) throw new Error('sidecar fetch failed: HTTP ' + res.status + ' ' + (await res.text()).slice(0, 200));
    const j: any = await res.json();
    return {
      status: Number(j.status ?? 0),
      headers: j.headers ?? {},
      body: String(j.body ?? ''),
      bytes: Number(j.bytes ?? 0),
      url: String(j.url ?? input.url),
      elapsedMs: Number(j.elapsed_ms ?? 0),
      ja3: j.ja3,
      ja4: j.ja4,
      transport: String(j.transport ?? 'curl-impersonate'),
    };
  }

  /** 校验：声明指纹 vs 侧车实际回报 */
  verify(declared: { ja3: string; ja4?: string }, out: SidecarFetchOutput): Ja3CheckResult {
    return verifyJa3(declared, out.ja3, out.ja4);
  }
}
