/**
 * 零依赖传输层：node:http / node:https + 自实现 HTTP CONNECT 与 SOCKS5 握手。
 * 支持：直连 / HTTP(S) 代理 / SOCKS5(h) 代理，全部远端 DNS（DNS 防泄漏）。
 */
import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import * as tls from 'node:tls';
import { zlibSync } from './zlib.ts';
import type { ProxyEndpoint } from '../core/identity.ts';

export interface TransportResult {
  status: number;
  headers: Record<string, string>;
  body: string;
  /** 未解压的原始字节（图片等二进制素材要用这个） */
  bodyBase64: string;
  bytes: number;
  finalUrl: string;
  durationMs: number;
}

export interface SendArgs {
  url: string;
  method: string;
  headers: Array<[string, string]>;
  body?: string;
  proxy: ProxyEndpoint;
  timeoutMs: number;
  tls: { ja3: string; ja4: string; h2: string; alpn: string[] };
  maxRedirects?: number;
}

/** SOCKS5 握手（仅 CONNECT 命令，支持用户名密码认证，域名由代理远端解析）。 */
export function socks5Connect(
  proxy: ProxyEndpoint,
  targetHost: string,
  targetPort: number,
  timeoutMs = 10_000,
): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: proxy.host, port: proxy.port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('socks5 handshake timeout'));
    }, timeoutMs);
    const done = (err?: Error, s?: net.Socket) => {
      clearTimeout(timer);
      if (err) {
        socket.destroy();
        reject(err);
      } else resolve(s!);
    };
    socket.on('error', (e) => done(e));
    socket.on('connect', () => {
      const hasAuth = Boolean(proxy.username);
      const methods = hasAuth ? [0x00, 0x02] : [0x00];
      socket.write(Buffer.from([0x05, methods.length, ...methods]));
      let stage: 'greet' | 'auth' | 'connect' = 'greet';
      const onData = (buf: Buffer) => {
        if (stage === 'greet') {
          if (buf[0] !== 0x05) return done(new Error('socks5: bad version'));
          const method = buf[1];
          if (method === 0x02 && hasAuth) {
            const u = Buffer.from(proxy.username ?? '', 'utf8');
            const p = Buffer.from(proxy.password ?? '', 'utf8');
            socket.write(Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([p.length]), p]));
            stage = 'auth';
          } else if (method === 0x00) {
            sendConnect();
          } else {
            done(new Error('socks5: no acceptable auth method'));
          }
          return;
        }
        if (stage === 'auth') {
          if (buf[1] !== 0x00) return done(new Error('socks5: auth failed'));
          sendConnect();
          return;
        }
        if (stage === 'connect') {
          if (buf[1] !== 0x00) return done(new Error('socks5: connect failed code ' + buf[1]));
          socket.removeListener('data', onData);
          done(undefined, socket);
        }
      };
      const sendConnect = () => {
        stage = 'connect';
        const hostBuf = Buffer.from(targetHost, 'utf8');
        const portBuf = Buffer.alloc(2);
        portBuf.writeUInt16BE(targetPort, 0);
        socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]), hostBuf, portBuf]));
      };
      socket.on('data', onData);
    });
  });
}

/** HTTP CONNECT 隧道（用于 https over http proxy）。 */
export function httpConnect(proxy: ProxyEndpoint, targetHost: string, targetPort: number, timeoutMs = 10_000): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const auth = proxy.username
      ? 'Proxy-Authorization: Basic ' + Buffer.from(proxy.username + ':' + (proxy.password ?? '')).toString('base64') + '\r\n'
      : '';
    const socket = net.connect({ host: proxy.host, port: proxy.port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('http connect timeout'));
    }, timeoutMs);
    socket.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    socket.on('connect', () => {
      socket.write('CONNECT ' + targetHost + ':' + targetPort + ' HTTP/1.1\r\nHost: ' + targetHost + ':' + targetPort + '\r\n' + auth + '\r\n');
    });
    let buf = '';
    const onData = (chunk: Buffer) => {
      buf += chunk.toString('latin1');
      if (buf.includes('\r\n\r\n')) {
        socket.removeListener('data', onData);
        clearTimeout(timer);
        const status = Number(buf.split(' ')[1]);
        if (status !== 200) return reject(new Error('proxy CONNECT failed: ' + status));
        resolve(socket);
      }
    };
    socket.on('data', onData);
  });
}

function decodeBodyRaw(buf: Buffer, encoding: string): Buffer {
  const enc = encoding.toLowerCase().trim();
  try {
    if (enc === 'gzip' || enc === 'x-gzip') return zlibSync.gunzipSync(buf);
    if (enc === 'deflate') return zlibSync.inflateSync(buf);
    if (enc === 'br') return zlibSync.brotliDecompressSync(buf);
  } catch {
    return buf;
  }
  return buf;
}

function decodeBody(buf: Buffer, encoding: string): string {
  return decodeBodyRaw(buf, encoding).toString('utf8');
}

export async function sendRequest(args: SendArgs): Promise<TransportResult> {
  const started = Date.now();
  const url = new URL(args.url);
  const isHttps = url.protocol === 'https:';
  const host = url.hostname;
  const port = Number(url.port || (isHttps ? 443 : 80));
  const path = url.pathname + url.search;
  const proxy = args.proxy;
  const useProxy = proxy.scheme !== 'direct';

  let socket: net.Socket | undefined;
  if (useProxy && proxy.scheme.startsWith('socks5')) {
    socket = await socks5Connect(proxy, host, port, Math.min(args.timeoutMs, 10_000));
  } else if (useProxy && isHttps) {
    socket = await httpConnect(proxy, host, port, Math.min(args.timeoutMs, 10_000));
  }

  const headers: Record<string, string> = {};
  for (const [k, v] of args.headers) headers[k] = v;

  return new Promise<TransportResult>((resolve, reject) => {
    const commonOpts: http.RequestOptions = {
      method: args.method,
      host: isHttps ? undefined : useProxy && proxy.scheme.startsWith('http') ? proxy.host : host,
      port: isHttps ? undefined : useProxy && proxy.scheme.startsWith('http') ? proxy.port : port,
      path: isHttps ? path : useProxy && proxy.scheme.startsWith('http') ? url.toString() : path,
      headers,
      timeout: args.timeoutMs,
    };

    let req: http.ClientRequest;
    if (isHttps) {
      const tlsOpts: tls.ConnectionOptions = {
        host,
        port,
        servername: host,
        ALPNProtocols: args.tls.alpn,
        rejectUnauthorized: false,
        headers,
        method: args.method,
        path,
        socket,
      };
      req = https.request(tlsOpts as any);
    } else if (socket) {
      req = http.request({ ...commonOpts, createConnection: () => socket as net.Socket });
    } else {
      req = http.request(commonOpts);
    }

    const timer = setTimeout(() => {
      req.destroy(new Error('request timeout'));
    }, args.timeoutMs);

    req.on('response', (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        clearTimeout(timer);
        const raw = Buffer.concat(chunks);
        const hdrs: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) {
          if (v === undefined) continue;
          hdrs[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
        }
        const body = decodeBody(raw, hdrs['content-encoding'] ?? '');
        resolve({
          status: res.statusCode ?? 0,
          headers: hdrs,
          body,
          bodyBase64: raw.toString('base64'),
          bytes: raw.byteLength,
          finalUrl: args.url,
          durationMs: Date.now() - started,
        });
      });
    });
    req.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    if (args.body) req.write(args.body);
    req.end();
  });
}
