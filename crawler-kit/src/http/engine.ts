/**
 * L0 HTTP 引擎：真实网络请求（零依赖 transport），带代理、Cookie、头序、判定器。
 * JA3/JA4 由 tlsProfile 描述；如需真实 ClientHello，可接 curl-impersonate 侧车（SidecarTransport）。
 */
import type { Engine, EngineContext, FetchOutcome } from '../core/engine.ts';
import type { EngineCaps, RequestSpec, ResponseEnvelope, Verdict } from '../core/types.ts';
import type { IdentitySlot } from '../core/identity.ts';
import { defaultHeaders, headerOrderFor, mergeHeaders, orderHeaders } from './impersonate.ts';
import { detectVerdict, type DetectRule } from '../challenge/detect.ts';
import { CookieJar } from './cookie.ts';
import { sendRequest, type SendArgs, type TransportResult } from './transport.ts';
import { buildLeakPolicy } from '../proxy/leak.ts';
import { SidecarClient } from './sidecar.ts';

export interface HttpEngineOptions {
  timeoutMs?: number;
  cookieJar?: CookieJar;
  detectRules?: DetectRule[];
  /** 外部 curl-impersonate 侧车地址（可选）：http://127.0.0.1:9300 */
  /** curl-impersonate 侧车地址；配置后启用真实 JA3/JA4 */
  sidecar?: string;
  /** 侧车鉴权 token */
  sidecarToken?: string;
  /** 指纹漂移回调（声明与实测不一致时触发） */
  onFingerprintDrift?: (info: { url: string; declared: string; actual?: string; issues: string[] }) => void;
}

export interface HttpTransport {
  readonly name: string;
  send(args: SendArgs): Promise<TransportResult>;
}

/** 默认传输：内置 HTTP/SOCKS5 代理支持，远端 DNS。 */
export class NativeTransport implements HttpTransport {
  readonly name = 'native';
  async send(args: SendArgs): Promise<TransportResult> {
    return sendRequest(args);
  }
}

/**
 * curl-impersonate 侧车：把 JA3/JA4 真正用上。
 * 每次请求后校验"声明指纹 vs 实际握手指纹"，不一致打点并上报（指纹漂移 = P1）。
 */
export class SidecarTransport implements HttpTransport {
  readonly name = 'curl-impersonate';
  private client: SidecarClient;
  private verifyEach: boolean;
  private driftHandler?: (info: { url: string; declared: string; actual?: string; issues: string[] }) => void;

  constructor(endpoint: string, opts: { token?: string; verifyEach?: boolean; onDrift?: (info: any) => void } = {}) {
    this.client = new SidecarClient(endpoint, opts.token);
    this.verifyEach = opts.verifyEach ?? true;
    this.driftHandler = opts.onDrift;
  }

  get sidecar(): SidecarClient {
    return this.client;
  }

  async send(args: SendArgs): Promise<TransportResult> {
    const out = await this.client.fetch({
      url: args.url,
      method: args.method,
      headers: args.headers,
      body: args.body,
      proxy: args.proxy,
      impersonate: args.tls.h2,
      ja3: args.tls.ja3,
      ja4: args.tls.ja4,
      timeoutMs: args.timeoutMs,
    });

    if (this.verifyEach && out.ja3) {
      const check = this.client.verify({ ja3: args.tls.ja3, ja4: args.tls.ja4 }, out);
      if (!check.ok) {
        this.driftHandler?.({ url: args.url, declared: args.tls.ja3, actual: out.ja3, issues: check.issues });
      }
    }

    return {
      status: out.status,
      headers: out.headers,
      body: out.body,
      // 侧车回的是文本，二进制素材（验证码图）走 NativeTransport，这里留空
      bodyBase64: '',
      bytes: out.bytes,
      finalUrl: out.url,
      durationMs: out.elapsedMs,
    };
  }
}

const RESOURCE_EXT = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.woff', '.woff2', '.ttf', '.mp4', '.mp3'];

export class HttpEngine implements Engine {
  readonly name = 'http';
  readonly tier = 'http' as const;
  private transport: HttpTransport;
  private cookieJar: CookieJar;
  private timeoutMs: number;
  private detectRules: DetectRule[];

  constructor(opts: HttpEngineOptions = {}) {
    this.transport = opts.sidecar
      ? new SidecarTransport(opts.sidecar, { token: opts.sidecarToken, onDrift: opts.onFingerprintDrift })
      : new NativeTransport();
    this.cookieJar = opts.cookieJar ?? new CookieJar();
    this.timeoutMs = opts.timeoutMs ?? 20_000;
    this.detectRules = opts.detectRules ?? [];
  }

  caps(): EngineCaps {
    return { name: this.name, js: false, render: false, fingerprintControl: true, device: false };
  }

  get transportName(): string {
    return this.transport.name;
  }

  get jar(): CookieJar {
    return this.cookieJar;
  }

  async fetch(spec: RequestSpec, slot: IdentitySlot, ctx: EngineContext = {}): Promise<FetchOutcome> {
    const url = spec.url;
    const method = (spec.method ?? 'GET').toUpperCase();
    const base = defaultHeaders(slot.fingerprint, url);
    const jarCookies = this.cookieJar.get(slot.cookieJarId, url);
    if (jarCookies) base['cookie'] = jarCookies;
    const merged = mergeHeaders(base, spec.headers ?? {});
    const ordered = orderHeaders(merged, headerOrderFor(slot.fingerprint));

    const leak = buildLeakPolicy(slot.proxy);
    if (slot.proxy.scheme !== 'direct' && !leak.dnsOverProxy) {
      throw new Error('DNS leak guard: proxy requires remote DNS resolution');
    }

    const timeoutMs = ctx.timeoutMs ?? this.timeoutMs;
    const tr = await this.transport.send({
      url,
      method,
      headers: ordered,
      body: spec.body,
      proxy: slot.proxy,
      timeoutMs,
      tls: {
        ja3: slot.fingerprint.ja3,
        ja4: slot.fingerprint.ja4,
        h2: slot.fingerprint.h2Profile,
        alpn: ['http/1.1'],
      },
    });

    this.cookieJar.setFromResponse(slot.cookieJarId, tr.finalUrl, tr.headers['set-cookie']);
    const setCookieRaw = tr.headers['set-cookie'];
    const cookies = setCookieRaw ? setCookieRaw.split(/,\s*(?=[^;=]+=)/) : [];
    for (const c of cookies) {
      const pair = c.split(';')[0].trim();
      if (pair && !slot.cookies.includes(pair)) slot.cookies.push(pair);
    }

    const response: ResponseEnvelope = {
      status: tr.status,
      headers: tr.headers,
      body: tr.body,
      url: tr.finalUrl,
      bytes: tr.bytes,
      latencyMs: tr.durationMs,
      xhr: [],
      cookies,
    };

    const judged = detectVerdict({
      status: tr.status,
      headers: tr.headers,
      body: tr.body,
      rules: this.detectRules,
    });

    return { response, verdict: judged.verdict as Verdict, reason: judged.reason };
  }

  async close(): Promise<void> {}

  /**
   * 取二进制素材（验证码图）并以 base64 返回 —— 必须走同一个身份槽，
   * 否则挑战 token 绑在另一个会话上，解出来也校验不过。
   */
  async fetchBinary(slot: IdentitySlot, url: string, referer?: string): Promise<string | undefined> {
    // data: URI 直接内联解码，不出网
    const dataUri = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(url);
    if (dataUri) {
      if (dataUri[2]) return dataUri[3];
      return Buffer.from(decodeURIComponent(dataUri[3]), 'utf8').toString('base64');
    }

    const headers = defaultHeaders(slot.fingerprint, url);
    if (referer) headers['referer'] = referer;
    const jarCookies = this.cookieJar.get(slot.cookieJarId, url);
    if (jarCookies) headers['cookie'] = jarCookies;
    const ordered = orderHeaders(headers, headerOrderFor(slot.fingerprint));

    const tr = await this.transport.send({
      url,
      method: 'GET',
      headers: ordered,
      proxy: slot.proxy,
      timeoutMs: this.timeoutMs,
      tls: { ja3: slot.fingerprint.ja3, ja4: slot.fingerprint.ja4, h2: slot.fingerprint.h2Profile, alpn: ['http/1.1'] },
    });
    if (tr.status !== 200 || !tr.bodyBase64) return undefined;

    this.cookieJar.setFromResponse(slot.cookieJarId, tr.finalUrl, tr.headers['set-cookie']);
    // 图片可能是 gzip 之外的编码；bodyBase64 是未解压原始字节，
    // 少数站点会 gzip 图片 —— 用魔数判断，错的直接放弃（宁可失败也不喂错数据）
    const raw = Buffer.from(tr.bodyBase64, 'base64');
    if (/^image\/(png|jpeg|gif|bmp|webp)/.test(tr.headers['content-type'] ?? '') || isImageMagic(raw)) {
      return tr.bodyBase64;
    }
    return undefined;
  }
}

/** PNG/JPEG/GIF/BMP 魔数判断 */
function isImageMagic(b: Buffer): boolean {
  if (b.length < 8) return false;
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return true; // PNG
  if (b[0] === 0xff && b[1] === 0xd8) return true; // JPEG
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return true; // GIF
  if (b[0] === 0x42 && b[1] === 0x4d) return true; // BMP
  return false;
}
