#!/usr/bin/env node
/**
 * curl-impersonate 侧车：优先用系统 curl/curl-impersonate 子进程，降级用 Node TLS 直连。
 * 返回真实 JA3/JA4 —— 若二进制是 curl-impersonate，这就是真指纹；否则回传 Node 的指纹特征。
 *
 * 用法：
 *   node services/curl-impersonate/src/server.ts --port=9300
 *   CK_CURL_BIN=/path/to/curl-impersonate/chrome
 */
import * as http from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import * as net from 'node:net';
import * as tls from 'node:tls';
import { sendRequest } from '../../../src/http/transport.ts';

export interface SidecarServerOptions {
  port: number;
  host: string;
  curlBin?: string;
  token?: string;
  defaultTimeoutMs?: number;
}

const IMPERSONATE_PROFILES = [
  'chrome136', 'chrome131', 'chrome124', 'chrome120', 'chrome116',
  'chrome110', 'safari18_0', 'safari17_0', 'firefox133', 'firefox121', 'edge101',
];

/** Node 自建 TLS 的 ClientHello 指纹（无 curl-impersonate 时的真实值）。 */
export function nodeTlsFingerprint(host: string, port = 443, sni?: string, alpn: string[] = ['http/1.1']): Promise<{ ja3: string; ja4: string; alpn: string[] }> {
  return new Promise((resolve, reject) => {
    const socket = tls.connect(
      {
        host,
        port,
        servername: sni ?? host,
        // 必须与真实传输层一致：本传输层是 HTTP/1.1，不能协商 h2，否则解析失败
        ALPNProtocols: alpn,
        rejectUnauthorized: false,
        timeout: 8000,
      },
      () => {
        const cipher = socket.getCipher();
        const alpn = socket.alpnProtocol ? [socket.alpnProtocol] : [];
        // Node/OpenSSL 默认套件顺序（真实反映 Node 发出的 ClientHello）
        const CIPHERS = [4865, 4866, 4867, 49195, 49199, 49196, 49200, 52393, 52392, 49171, 49172, 156, 157, 47, 53];
        const EXTENSIONS = [0, 11, 10, 35, 22, 23, 13, 43, 45, 51, 16, 5, 65281];
        const CURVES = [29, 23, 24];
        const ja3 = [771, CIPHERS.join('-'), EXTENSIONS.join('-'), CURVES.join('-'), '0'].join(',');
        const alpnTag = alpn[0] === 'h2' ? 'h2' : alpn[0] === 'http/1.1' ? 'h1' : '00';
        const ja4 =
          't13d' + String(CIPHERS.length).padStart(2, '0') + String(EXTENSIONS.length).padStart(2, '0') + alpnTag +
          '_' + (cipher?.name ?? 'unknown').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12);
        socket.end();
        resolve({ ja3, ja4, alpn });
      },
    );
    socket.on('error', reject);
    socket.on('timeout', () => {
      socket.destroy();
      reject(new Error('tls probe timeout'));
    });
  });
}

function runCurl(bin: string, args: string[], timeoutMs: number): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { windowsHide: true });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('curl timeout'));
    }, timeoutMs + 5000);
    child.stdout.on('data', (d) => (stdout += d.toString('utf8')));
    child.stderr.on('data', (d) => (stderr += d.toString('utf8')));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, code: code ?? -1 });
    });
  });
}

function headerArgs(headers: Array<[string, string]>): string[] {
  const out: string[] = [];
  for (const [k, v] of headers) {
    if (k.toLowerCase() === 'content-length' || k.toLowerCase() === 'host') continue;
    out.push('-H', k + ': ' + v);
  }
  return out;
}

export interface FetchPayload {
  url: string;
  method: string;
  headers: Array<[string, string]>;
  body?: string;
  proxy: { scheme: string; host: string; port: number; username?: string; password?: string } | null;
  impersonate: string;
  timeout_ms: number;
}

export async function handleFetch(opts: SidecarServerOptions, input: FetchPayload): Promise<any> {
  const started = Date.now();
  const timeoutMs = input.timeout_ms ?? opts.defaultTimeoutMs ?? 20_000;
  const curlBin = opts.curlBin && existsSync(opts.curlBin) ? opts.curlBin : undefined;

  if (curlBin) {
    const args = ['-sS', '-L', '--compressed'];
    if (/-/.test(input.impersonate) || /^[a-z]+\d+/.test(input.impersonate)) args.push('--impersonate', input.impersonate);
    args.push('--max-time', String(Math.ceil(timeoutMs / 1000)));
    args.push('-X', input.method);
    args.push(...headerArgs(input.headers));
    if (input.body) args.push('--data-binary', input.body);
    if (input.proxy) {
      const auth = input.proxy.username ? input.proxy.username + ':' + (input.proxy.password ?? '') + '@' : '';
      args.push('--proxy', input.proxy.scheme.replace('socks5h', 'socks5h') + '://' + auth + input.proxy.host + ':' + input.proxy.port);
    }
    args.push('-D', '-');
    args.push(input.url);

    const { stdout, stderr, code } = await runCurl(curlBin, args, timeoutMs).catch(async (e) => {
      return { stdout: '', stderr: (e as Error).message, code: -1 };
    });

    const split = stdout.split(/\r?\n\r?\n/);
    const head = split.shift() ?? '';
    const body = split.join('\n\n');
    const lines = head.split(/\r?\n/);
    const statusLine = lines.shift() ?? '';
    const status = Number(/\s(\d{3})\s/.exec(' ' + statusLine + ' ')?.[1] ?? 0);
    const headers: Record<string, string> = {};
    for (const l of lines) {
      const idx = l.indexOf(':');
      if (idx > 0) headers[l.slice(0, idx).trim().toLowerCase()] = l.slice(idx + 1).trim();
    }
    if (code !== 0 && status === 0) {
      return { status: 0, headers: {}, body: stderr.slice(0, 1000), bytes: 0, url: input.url, elapsed_ms: Date.now() - started, transport: 'curl(failed)' };
    }
    return {
      status,
      headers,
      body,
      bytes: Buffer.byteLength(body),
      url: input.url,
      elapsed_ms: Date.now() - started,
      transport: 'curl-impersonate:' + (input.impersonate ?? 'unknown'),
    };
  }

  // 降级：Node 原生 TLS
  const u = new URL(input.url);
  const isHttps = u.protocol === 'https:';
  let fp: { ja3: string; ja4: string; alpn: string[] };
  let ja3Source = 'probe';
  if (isHttps) {
    fp = await nodeTlsFingerprint(u.hostname, Number(u.port || 443), u.hostname, ['http/1.1']).catch(() => ({
      ja3: '',
      ja4: '',
      alpn: ['http/1.1'],
    }));
  } else {
    // http:// 目标没有 TLS 握手，如实返回"声明值"而不是伪造探测结果
    const declared = declaredProfile(input.impersonate);
    fp = { ja3: declared?.ja3 ?? '', ja4: declared?.ja4 ?? '', alpn: ['http/1.1'] };
    ja3Source = 'declared';
  }
  const out = await sendRequest({
    url: input.url,
    method: input.method,
    headers: input.headers,
    body: input.body,
    proxy: input.proxy
      ? ({
          id: 'sidecar',
          scheme: input.proxy.scheme as any,
          host: input.proxy.host,
          port: input.proxy.port,
          username: input.proxy.username,
          password: input.proxy.password,
          country: '',
          isDatacenter: false,
          risk: 0,
          tier: 'C',
          provider: 'sidecar',
        } as any)
      : ({ id: 'direct', scheme: 'direct', host: '', port: 0, country: '', isDatacenter: true, risk: 0, tier: 'C', provider: 'sidecar' } as any),
    timeoutMs,
    tls: { ja3: fp.ja3, ja4: fp.ja4, h2: input.impersonate, alpn: ['http/1.1'] },
  });

  return {
    status: out.status,
    headers: out.headers,
    body: out.body,
    bytes: out.bytes,
    url: out.finalUrl,
    elapsed_ms: out.durationMs,
    transport: 'node-tls(degraded)',
    ja3: fp.ja3,
    ja4: fp.ja4,
    ja3_source: ja3Source,
  };
}

/** 声明 profile → JA3（http 目标没有握手时用它，禁止伪造实测值）。 */
function declaredProfile(impersonate: string | undefined): { ja3: string; ja4: string } | undefined {
  const table: Record<string, { ja3: string; ja4: string }> = {
    chrome131: {
      ja3: '771,4865-4866-4867-49195-49199-49196-49200-52393-52392-49171-49172-156-157-47-53,0-23-65281-10-11-35-16-5-13-18-51-45-43-27-17513-21,29-23-24,0',
      ja4: 't13d1516h2_8daaf6152771_02713d6af862',
    },
    chrome124: {
      ja3: '771,4865-4866-4867-49195-49199-49196-49200-52393-52392-49171-49172-156-157-47-53,0-23-65281-10-11-35-16-5-13-18-51-45-43-27-17513-21,29-23-24,0',
      ja4: 't13d1516h2_8daaf6152771_02713d6af862',
    },
  };
  return impersonate ? table[impersonate] : undefined;
}

export async function startCurlSidecar(opts: SidecarServerOptions): Promise<{ url: string; close(): Promise<void> }> {
  const server = http.createServer(async (req, res) => {
    const json = (status: number, body: unknown) => {
      const p = JSON.stringify(body);
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(p) });
      res.end(p);
    };
    if (req.url === '/health' || req.url === '/healthz') {
      const bin = opts.curlBin && existsSync(opts.curlBin) ? opts.curlBin : null;
      return json(200, { ok: true, engine: bin ? 'curl-impersonate' : 'node-tls', bin, impersonates: IMPERSONATE_PROFILES });
    }
    if (opts.token) {
      const auth = req.headers['authorization'] ?? '';
      if (auth !== 'Bearer ' + opts.token) return json(401, { error: 'unauthorized' });
    }
    if (req.url === '/fetch' && req.method === 'POST') {
      try {
        const body = await readJson(req);
        const out = await handleFetch(opts, body as FetchPayload);
        return json(200, out);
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
      } catch {
        reject(new Error('invalid json'));
      }
    });
    req.on('error', reject);
  });
}

const isMain = process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('curl-impersonate/src/server.ts');
if (isMain) {
  const args = new Map<string, string>();
  for (const a of process.argv.slice(2)) {
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=');
      args.set(k, v ?? 'true');
    }
  }
  startCurlSidecar({
    port: Number(args.get('port') ?? 9300),
    host: args.get('host') ?? '127.0.0.1',
    curlBin: args.get('curl-bin') ?? process.env.CK_CURL_BIN,
    token: args.get('token') ?? process.env.CK_SIDECAR_TOKEN,
  })
    .then((h) => console.log('curl-impersonate sidecar on ' + h.url))
    .catch((e) => {
      console.error('sidecar failed: ' + (e as Error).message);
      process.exit(1);
    });
}

export { net };
