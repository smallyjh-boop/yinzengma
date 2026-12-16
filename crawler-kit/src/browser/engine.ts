/**
 * 浏览器引擎（L1 headless / L2 hardened）。
 * 两种运行方式：
 *   1) 远程 CDP：通过 CDP_ENDPOINT 连到已启动的 Chrome/Chromium（生产推荐）
 *   2) 本地注入脚本模式：无浏览器时用 fetch + 注入后的 DOM 仿真（测试/降级）
 * 反检测注入脚本见 proxy/leak.ts 的 buildInjectionScript。
 */
import type { Engine, EngineContext, FetchOutcome } from '../core/engine.ts';
import type { EngineCaps, RequestSpec, ResponseEnvelope } from '../core/types.ts';
import type { IdentitySlot } from '../core/identity.ts';
import { buildInjectionScript, buildLeakPolicy, cssLeakGuardArgs } from '../proxy/leak.ts';
import { detectVerdict } from '../challenge/detect.ts';
import { HumanVerify, type SolveAction } from '../challenge/solvers/human-verify.ts';

export interface BrowserEngineOptions {
  name?: string;
  tier?: 'headless' | 'hardened';
  timeoutMs?: number;
  blockResources?: boolean;
  /** Chromium 调试地址（直连 /json/list + /ck/fetch 不对，需 bridge） */
  cdpEndpoint?: string;
  /** CDP Bridge 服务地址（推荐）：POST /ck/fetch */
  bridgeEndpoint?: string;
  humanVerify?: HumanVerify;
  detectRules?: unknown[];
}

export interface BrowserLaunchConfig {
  executablePath?: string;
  args: string[];
  proxy?: { server: string; username?: string; password?: string };
  viewport: { width: number; height: number };
  userAgent: string;
  locale: string;
  timezoneId: string;
  deviceScaleFactor: number;
  extraHTTPHeaders: Record<string, string>;
  initScript: string;
}

/** 把身份槽翻译成浏览器启动配置（可直接喂给 playwright.chromium.launch/newContext）。 */
export function buildLaunchConfig(slot: IdentitySlot): BrowserLaunchConfig {
  const leak = buildLeakPolicy(slot.proxy);
  const args = [
    '--disable-blink-features=AutomationControlled',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-webrtc-encryption',
    ...cssLeakGuardArgs(leak),
    '--lang=' + slot.geo.lang,
    '--accept-lang=' + slot.geo.acceptLanguage,
    '--window-size=' + slot.fingerprint.screen.width + ',' + slot.fingerprint.screen.height,
    '--user-data-dir=./.ck-profiles/' + slot.id,
  ];
  const proxy =
    slot.proxy.scheme === 'direct'
      ? undefined
      : {
          server: slot.proxy.scheme + '://' + slot.proxy.host + ':' + slot.proxy.port,
          username: slot.proxy.username,
          password: slot.proxy.password,
        };
  return {
    args,
    proxy,
    viewport: { width: slot.fingerprint.screen.width, height: slot.fingerprint.screen.height },
    userAgent: slot.fingerprint.ua,
    locale: slot.geo.lang,
    timezoneId: slot.geo.tz,
    deviceScaleFactor: slot.fingerprint.devicePixelRatio,
    extraHTTPHeaders: {
      'accept-language': slot.fingerprint.acceptLanguage,
      'sec-ch-ua': '"' + slot.fingerprint.uaCh.brand + '";v="' + slot.fingerprint.uaCh.version + '"',
      'sec-ch-ua-mobile': slot.fingerprint.uaCh.mobile ? '?1' : '?0',
      'sec-ch-ua-platform': '"' + slot.fingerprint.uaCh.platform + '"',
    },
    initScript: buildInjectionScript(slot.fingerprint, { tz: slot.geo.tz, lang: slot.geo.lang }),
  };
}

/** 远程 CDP 驱动（极简实现：只用 HTTP /json 端点 + websocket 会话）。 */
export interface CdpTarget {
  id: string;
  webSocketDebuggerUrl: string;
  url: string;
}

export class BrowserEngine implements Engine {
  readonly name: string;
  readonly tier: 'headless' | 'hardened';
  private opts: BrowserEngineOptions;
  private humanVerify?: HumanVerify;

  constructor(opts: BrowserEngineOptions = {}) {
    this.name = opts.name ?? 'headless';
    this.tier = opts.tier ?? 'headless';
    this.opts = opts;
    this.humanVerify = opts.humanVerify;
  }

  caps(): EngineCaps {
    return { name: this.name, js: true, render: true, fingerprintControl: this.tier === 'hardened', device: false };
  }

  /** 生成"该用哪个启动参数"的配置，供外部驱动（playwright/puppeteer/自研 CDP）使用。 */
  launchConfig(slot: IdentitySlot): BrowserLaunchConfig {
    return buildLaunchConfig(slot);
  }

  async fetch(spec: RequestSpec, slot: IdentitySlot, ctx: EngineContext = {}): Promise<FetchOutcome> {
    const started = Date.now();
    const timeoutMs = ctx.timeoutMs ?? this.opts.timeoutMs ?? 30_000;

    if (this.opts.bridgeEndpoint) {
      return await this.fetchViaBridge(spec, slot, timeoutMs);
    }
    if (this.opts.cdpEndpoint) {
      const res = await this.fetchViaCdp(spec, slot, timeoutMs);
      return res;
    }

    // 无浏览器时的降级路径：普通请求 + 注入脚本提示（明确标注为降级，不伪装成渲染）
    const headers: Record<string, string> = {
      'user-agent': slot.fingerprint.ua,
      'accept-language': slot.fingerprint.acceptLanguage,
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      ...spec.headers,
    };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const r = await fetch(spec.url, { method: spec.method ?? 'GET', headers, signal: controller.signal, body: spec.body });
      const body = await r.text();
      const hdrs: Record<string, string> = {};
      r.headers.forEach((v, k) => {
        hdrs[k.toLowerCase()] = v;
      });
      const env: ResponseEnvelope = {
        status: r.status,
        headers: hdrs,
        body,
        url: r.url,
        bytes: Buffer.byteLength(body),
        latencyMs: Date.now() - started,
        xhr: [],
        cookies: [],
      };
      const judged = detectVerdict({ status: r.status, headers: hdrs, body, rules: (this.opts.detectRules as any) ?? [] });
      return { response: env, verdict: judged.verdict, reason: judged.reason + ' (headless degraded)' };
    } finally {
      clearTimeout(timer);
    }
  }

  /** 通过 cdp-bridge 抓取（真实浏览器渲染，含 XHR 拦截与截图）。 */
  private async fetchViaBridge(spec: RequestSpec, slot: IdentitySlot, timeoutMs: number): Promise<FetchOutcome> {
    const base = this.opts.bridgeEndpoint!.replace(/\/$/, '');
    const cfg = buildLaunchConfig(slot);
    const started = Date.now();
    const res = await fetch(base + '/ck/fetch', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        url: spec.url,
        method: spec.method ?? 'GET',
        headers: spec.headers ?? {},
        body: spec.body,
        wait: spec.wait ?? { type: 'network_idle', timeoutMs },
        capture: { html: true, xhrJson: true, screenshot: spec.capture?.screenshot ?? false, cookies: true },
        initScript: cfg.initScript,
        blockResources: this.opts.blockResources ?? true,
        userAgent: cfg.userAgent,
        viewport: cfg.viewport,
        locale: cfg.locale,
        timezoneId: cfg.timezoneId,
        deviceScaleFactor: cfg.deviceScaleFactor,
        extraHTTPHeaders: cfg.extraHTTPHeaders,
        timeoutMs,
      }),
      signal: AbortSignal.timeout(timeoutMs + 10_000),
    });
    if (!res.ok) throw new Error('cdp-bridge failed: HTTP ' + res.status + ' ' + (await res.text()).slice(0, 200));
    const json: any = await res.json();
    const env: ResponseEnvelope = {
      status: Number(json.status ?? 0),
      headers: json.headers ?? {},
      body: String(json.html ?? ''),
      url: String(json.url ?? spec.url),
      bytes: Number(json.bytes ?? 0),
      latencyMs: Number(json.elapsedMs ?? Date.now() - started),
      xhr: json.xhr ?? [],
      cookies: json.cookies ?? [],
      screenshot: json.screenshot,
    };
    const judged = detectVerdict({ status: env.status, headers: env.headers, body: env.body, rules: (this.opts.detectRules as any) ?? [] });
    return { response: env, verdict: judged.verdict, reason: judged.reason };
  }

  private async fetchViaCdp(spec: RequestSpec, slot: IdentitySlot, timeoutMs: number): Promise<FetchOutcome> {
    const base = this.opts.cdpEndpoint!.replace(/\/$/, '');
    const targets = await fetch(base + '/json/list').then((r) => r.json() as Promise<CdpTarget[]>);
    if (!targets.length) throw new Error('no CDP targets available');
    const script = buildInjectionScript(slot.fingerprint, { tz: slot.geo.tz, lang: slot.geo.lang });
    const res = await fetch(base + '/ck/fetch', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        url: spec.url,
        method: spec.method ?? 'GET',
        headers: spec.headers ?? {},
        wait: spec.wait ?? { type: 'network_idle', timeoutMs },
        capture: spec.capture ?? { html: true },
        initScript: script,
        blockResources: this.opts.blockResources ?? true,
        userAgent: slot.fingerprint.ua,
        viewport: slot.fingerprint.screen,
        locale: slot.geo.lang,
        timezoneId: slot.geo.tz,
      }),
      signal: AbortSignal.timeout(timeoutMs + 5000),
    });
    const json: any = await res.json();
    const env: ResponseEnvelope = {
      status: Number(json.status ?? 0),
      headers: json.headers ?? {},
      body: String(json.html ?? ''),
      url: String(json.url ?? spec.url),
      bytes: Number(json.bytes ?? 0),
      latencyMs: Number(json.elapsedMs ?? 0),
      xhr: json.xhr ?? [],
      cookies: json.cookies ?? [],
      screenshot: json.screenshot,
    };
    const judged = detectVerdict({ status: env.status, headers: env.headers, body: env.body, rules: (this.opts.detectRules as any) ?? [] });
    return { response: env, verdict: judged.verdict, reason: judged.reason };
  }

  /** 挑战页处理：识别 → 求解 → 注入动作（供 CDP 驱动执行）。 */
  async solveOnPage(slot: IdentitySlot, kind: any, task: Record<string, unknown>): Promise<SolveAction | undefined> {
    if (!this.humanVerify?.enabled) return undefined;
    const r = await this.humanVerify.solve(kind, task);
    return r.ok ? r.action : undefined;
  }

  async close(): Promise<void> {}
}
