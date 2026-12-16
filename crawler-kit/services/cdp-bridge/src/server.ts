#!/usr/bin/env node
/**
 * CDP Bridge —— 把"一次抓取"暴露成 POST /ck/fetch。
 * 每个请求新建一个 BrowserContext（独立指纹/存储/Cookie），用完销毁。
 * ws 直连浏览器 /devtools/browser/<id>，可跨 target 创建 context。
 */
import * as http from 'node:http';
import { CdpConnection } from './cdp.ts';
import { fetchPage, type FetchInput } from './fetch.ts';
import { actOnPage, verifySlide, type ActInput } from './act.ts';
import { captureElement } from './capture.ts';

export interface BridgeOptions {
  endpoint: string;
  port: number;
  host: string;
  token?: string;
  maxConcurrency?: number;
  contextTtlMs?: number;
}

async function browserWs(endpoint: string): Promise<string> {
  const res = await fetch(endpoint.replace(/\/$/, '') + '/json/version', { signal: AbortSignal.timeout(5000) });
  const v: any = await res.json();
  return v.webSocketDebuggerUrl;
}

export async function startBridge(opts: BridgeOptions): Promise<{ url: string; close(): Promise<void> }> {
  let wsUrl: string | undefined;
  let sem = 0;
  const max = Math.max(1, opts.maxConcurrency ?? 4);

  const server = http.createServer(async (req, res) => {
    const json = (status: number, body: unknown) => {
      const payload = JSON.stringify(body);
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload) });
      res.end(payload);
    };

    if (req.url === '/health' || req.url === '/healthz') {
      try {
        if (!wsUrl) wsUrl = await browserWs(opts.endpoint);
        return json(200, { ok: true, endpoint: opts.endpoint, browser: Boolean(wsUrl), inflight: sem });
      } catch (e) {
        return json(503, { ok: false, error: (e as Error).message });
      }
    }

    if (opts.token) {
      const auth = req.headers['authorization'] ?? '';
      if (auth !== 'Bearer ' + opts.token) return json(401, { error: 'unauthorized' });
    }

    if (req.url === '/ck/fetch' && req.method === 'POST') {
      if (sem >= max) return json(429, { error: 'busy', inflight: sem });
      sem++;
      try {
        const input = await readJson(req) as FetchInput;
        if (!input.url) return json(400, { error: 'url required' });
        const out = await fetchPage(opts.endpoint, input);
        return json(200, out);
      } catch (e) {
        return json(500, { error: (e as Error).message });
      } finally {
        sem--;
      }
    }

    if (req.url === '/ck/act' && req.method === 'POST') {
      if (sem >= max) return json(429, { error: 'busy', inflight: sem });
      sem++;
      try {
        const input = (await readJson(req)) as ActInput;
        const out = await actOnPage(opts.endpoint, input);
        return json(200, out);
      } catch (e) {
        return json(500, { error: (e as Error).message });
      } finally {
        sem--;
      }
    }

    if (req.url === '/ck/verify' && req.method === 'POST') {
      try {
        const input = (await readJson(req)) as { handleSelector?: string; successSelector?: string; expectedPx?: number };
        if (!input.handleSelector) return json(400, { error: 'handleSelector required' });
        const out = await verifySlide(opts.endpoint, {
          handleSelector: input.handleSelector,
          successSelector: input.successSelector,
          expectedPx: input.expectedPx,
        });
        return json(200, out);
      } catch (e) {
        return json(500, { error: (e as Error).message });
      }
    }

    if (req.url === '/ck/capture' && req.method === 'POST') {
      // canvas 绘制的验证码在 DOM 里没有图，只能让浏览器把这块画出来
      try {
        const input = (await readJson(req)) as { selector?: string; maxSide?: number; timeoutMs?: number };
        if (!input.selector) return json(400, { error: 'selector required' });
        const out = await captureElement(opts.endpoint, {
          selector: input.selector,
          maxSide: input.maxSide,
          timeoutMs: input.timeoutMs,
        });
        return json(out.ok ? 200 : 422, out);
      } catch (e) {
        return json(500, { error: (e as Error).message });
      }
    }

    json(404, { error: 'not_found' });
  });

  await new Promise<void>((r) => server.listen(opts.port, opts.host, r));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : opts.port;
  return {
    url: 'http://' + opts.host + ':' + port,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

function readJson(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        reject(new Error('invalid json'));
      }
    });
    req.on('error', reject);
  });
}

const isMain = process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('cdp-bridge/src/server.ts');
if (isMain) {
  const args = new Map<string, string>();
  for (const a of process.argv.slice(2)) {
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=');
      args.set(k, v ?? 'true');
    }
  }
  const endpoint = args.get('endpoint') ?? process.env.CK_BROWSER_ENDPOINT ?? 'http://127.0.0.1:9222';
  startBridge({
    endpoint,
    port: Number(args.get('port') ?? 9223),
    host: args.get('host') ?? '127.0.0.1',
    token: args.get('token') ?? process.env.CK_BRIDGE_TOKEN,
    maxConcurrency: Number(args.get('max') ?? 4),
  })
    .then((h) => console.log('cdp-bridge listening on ' + h.url + ' -> ' + endpoint))
    .catch((e) => {
      console.error('cdp-bridge failed: ' + (e as Error).message);
      process.exit(1);
    });
}

export { CdpConnection };
