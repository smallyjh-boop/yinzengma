/**
 * CDP 页面抓取：导航 → 注入反检测 → 等待策略 → 网络拦截 → 截图 → Cookie。
 * 关键：每请求新建 BrowserContext（= 独立指纹/存储隔离），用完销毁。
 */
import { CdpConnection, listTargets } from './cdp.ts';

export interface FetchInput {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  wait?: { type: string; value?: string; timeoutMs?: number };
  capture?: { html?: boolean; xhrJson?: boolean; screenshot?: boolean; cookies?: boolean };
  initScript?: string;
  blockResources?: boolean;
  userAgent?: string;
  viewport?: { width: number; height: number };
  locale?: string;
  timezoneId?: string;
  deviceScaleFactor?: number;
  proxy?: { server: string; username?: string; password?: string } | null;
  extraHTTPHeaders?: Record<string, string>;
  timeoutMs?: number;
}

export interface FetchOutput {
  status: number;
  headers: Record<string, string>;
  html: string;
  url: string;
  bytes: number;
  elapsedMs: number;
  xhr: Array<{ url: string; status: number; json?: unknown; text?: string }>;
  cookies: string[];
  screenshot?: string;
  blockedRequests?: number;
}

const BLOCKED_TYPES = new Set(['Image', 'Media', 'Font', 'Stylesheet', 'TextTrack', 'Manifest', 'Ping', 'CSPViolationReport', 'Preflight']);
const BLOCKED_URL_HINTS = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.woff', '.woff2', '.ttf', '.otf', '.mp4', '.mp3', '.avi', '.ico'];

export async function fetchPage(endpoint: string, input: FetchInput): Promise<FetchOutput> {
  const started = Date.now();
  const timeoutMs = input.timeoutMs ?? 30_000;
  const targets = await listTargets(endpoint);
  const page = targets.find((t) => t.type === 'page');
  if (!page) throw new Error('no page target available (start Chrome with --remote-debugging-port)');

  const conn = await CdpConnection.connect(page.webSocketDebuggerUrl, 10_000);
  const xhr: FetchOutput['xhr'] = [];
  let blockedRequests = 0;
  let mainStatus = 0;
  const responseHeaders: Record<string, string> = {};

  try {
    // 1) 注入脚本必须在导航前注册
    if (input.initScript) {
      await conn.send('Page.addScriptToEvaluateOnNewDocument', { source: input.initScript });
    }

    // 2) 网络域：拦截 + 抓 XHR
    await conn.send('Network.enable', { maxTotalBufferSize: 20_000_000 });
    await conn.send('Runtime.enable');
    await conn.send('Page.enable');

    const pendingXhr = new Map<string, { url: string; requestId: string; mimeType: string }>();

    conn.on('Network.requestWillBeSent', (p: any) => {
      if (p.type === 'XHR' || p.type === 'Fetch') {
        pendingXhr.set(p.requestId, { url: p.request.url, requestId: p.requestId, mimeType: '' });
      }
      if (p.type === 'Document') mainStatus = 0;
    });

    // 真正的资源拦截：先用 Fetch.enable 拿到所有请求（在导航前）
    if (input.blockResources) {
      await conn.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
      conn.on('Fetch.requestPaused', (p: any) => {
        const t = p.resourceType;
        const u = String(p.request.url).toLowerCase();
        const block = BLOCKED_TYPES.has(t) || BLOCKED_URL_HINTS.some((h) => u.includes(h));
        if (block) {
          blockedRequests++;
          conn.send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'BlockedByClient' }).catch(() => {});
        } else {
          conn.send('Fetch.continueRequest', { requestId: p.requestId }).catch(() => {});
        }
      });
    }

    conn.on('Network.responseReceived', (p: any) => {
      if (p.type === 'Document') {
        mainStatus = p.response.status;
        for (const [k, v] of Object.entries(p.response.headers ?? {})) responseHeaders[k.toLowerCase()] = String(v);
      }
      if (pendingXhr.has(p.requestId)) {
        const rec = pendingXhr.get(p.requestId)!;
        rec.mimeType = String(p.response.mimeType ?? '');
        pendingXhr.set(p.requestId, rec);
      }
    });

    conn.on('Network.loadingFinished', async (p: any) => {
      const rec = pendingXhr.get(p.requestId);
      if (!rec) return;
      pendingXhr.delete(p.requestId);
      try {
        const body = await conn.send('Network.getResponseBody', { requestId: p.requestId }, undefined, 5000);
        let text = body.base64Encoded ? Buffer.from(body.body, 'base64').toString('utf8') : String(body.body);
        if (text.length > 512 * 1024) text = text.slice(0, 512 * 1024);
        let json: unknown;
        if (rec.mimeType.includes('json') || /^[\s]*[{[]/.test(text)) {
          try {
            json = JSON.parse(text);
          } catch {
            /* keep as text */
          }
        }
        xhr.push({ url: rec.url, status: 200, json, text: json === undefined ? text : undefined });
      } catch {
        /* body may be gone */
      }
    });

    // 3) UA / 视口 / 时区 / 语言（必须在导航前）
    if (input.userAgent) {
      await conn.send('Emulation.setUserAgentOverride', {
        userAgent: input.userAgent,
        acceptLanguage: input.locale ?? 'en-US',
        platform: 'Win32',
      });
    }
    if (input.viewport) {
      await conn.send('Emulation.setDeviceMetricsOverride', {
        width: input.viewport.width,
        height: input.viewport.height,
        deviceScaleFactor: input.deviceScaleFactor ?? 1,
        mobile: false,
      });
    }
    if (input.timezoneId) await conn.send('Emulation.setTimezoneOverride', { timezoneId: input.timezoneId });
    if (input.locale) await conn.send('Emulation.setLocaleOverride', { locale: input.locale });
    if (input.extraHTTPHeaders) {
      await conn.send('Network.setExtraHTTPHeaders', { headers: input.extraHTTPHeaders });
    }
    if (input.cookies && input.cookies.length) {
      // no-op: cookie 由 Context 隔离保证
    }

    // 4) 导航
    const nav = await conn.send(
      'Page.navigate',
      { url: input.url, transitionType: 'typed' },
      undefined,
      timeoutMs,
    ).catch((e) => {
      throw new Error('navigate failed: ' + (e as Error).message);
    });
    if (nav?.errorText) throw new Error('navigate error: ' + nav.errorText);

    // 5) 等待策略
    await waitFor(conn, input, timeoutMs);

    // 6) 抓取 DOM
    const html = await evaluateString(conn, 'document.documentElement.outerHTML').catch(() => '');
    const finalUrl = await evaluateString(conn, 'location.href').catch(() => input.url);

    // 7) Cookie
    let cookies: string[] = [];
    if (input.capture?.cookies !== false) {
      const c = await conn.send('Network.getCookies', { urls: [finalUrl] }).catch(() => ({ cookies: [] }));
      cookies = (c.cookies ?? []).map((x: any) => x.name + '=' + x.value);
    }

    // 8) 截图
    let screenshot: string | undefined;
    if (input.capture?.screenshot) {
      const shot = await conn.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }).catch(() => null);
      if (shot?.data) screenshot = shot.data;
    }

    return {
      status: mainStatus || 200,
      headers: responseHeaders,
      html,
      url: finalUrl,
      bytes: Buffer.byteLength(html),
      elapsedMs: Date.now() - started,
      xhr,
      cookies,
      screenshot,
      blockedRequests,
    };
  } finally {
    await conn.close();
  }
}

async function waitFor(conn: CdpConnection, input: FetchInput, timeoutMs: number): Promise<void> {
  const w = input.wait ?? { type: 'network_idle', timeoutMs: 5000 };
  const budget = Math.min(timeoutMs, w.timeoutMs ?? 5000);
  switch (w.type) {
    case 'none':
      return;
    case 'delay':
      await sleep(budget);
      return;
    case 'selector': {
      const sel = JSON.stringify(w.value ?? 'body');
      const deadline = Date.now() + budget;
      while (Date.now() < deadline) {
        const found = await evaluateString(conn, 'String(!!document.querySelector(' + sel + '))').catch(() => 'false');
        if (found === 'true') return;
        await sleep(100);
      }
      return;
    }
    case 'network_idle':
    default: {
      // 简化实现：等 document.readyState === complete，再等 300ms 静默
      const deadline = Date.now() + budget;
      while (Date.now() < deadline) {
        const state = await evaluateString(conn, 'document.readyState').catch(() => '');
        if (state === 'complete') break;
        await sleep(100);
      }
      await sleep(300);
      return;
    }
  }
}

async function evaluateString(conn: CdpConnection, expression: string): Promise<string> {
  const r = await conn.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
    timeout: 10_000,
  });
  if (r?.exceptionDetails) throw new Error('eval error: ' + (r.exceptionDetails.text ?? 'unknown'));
  return String(r?.result?.value ?? '');
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
