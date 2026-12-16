/**
 * 极简 CDP 客户端（零依赖，用 Node 内置 WebSocket）。
 * 只实现 CrawlerKit 需要的子集：页面导航、等待、执行脚本、拦截网络、截图、Cookie。
 */
import { EventEmitter } from 'node:events';

export interface CdpTarget {
  id: string;
  type: string;
  url: string;
  webSocketDebuggerUrl: string;
}

export interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: any;
  error?: { code: number; message: string };
  sessionId?: string;
}

export class CdpConnection extends EventEmitter {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: any }>();
  private closed = false;

  private constructor(ws: WebSocket) {
    super();
    this.ws = ws;
    this.ws.addEventListener('message', (ev: MessageEvent) => {
      const msg = JSON.parse(String(ev.data)) as CdpMessage;
      if (msg.id !== undefined) {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(msg.error.message + ' (' + msg.error.code + ')'));
        else p.resolve(msg.result);
        return;
      }
      if (msg.method) this.emit(msg.method, msg.params ?? {}, msg.sessionId);
    });
    this.ws.addEventListener('close', () => {
      this.closed = true;
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error('CDP connection closed'));
      }
      this.pending.clear();
      this.emit('__closed');
    });
  }

  static async connect(wsUrl: string, timeoutMs = 15_000): Promise<CdpConnection> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP connect timeout')), timeoutMs);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
      ws.addEventListener('error', (e) => {
        clearTimeout(timer);
        reject(new Error('CDP connect failed: ' + String((e as any)?.message ?? 'error')));
      }, { once: true });
    });
    return new CdpConnection(ws);
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = 30_000): Promise<any> {
    if (this.closed) return Promise.reject(new Error('CDP connection closed'));
    const id = this.nextId++;
    const payload: CdpMessage = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('CDP timeout: ' + method));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify(payload));
    });
  }

  once(method: string, timeoutMs = 30_000): Promise<any> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.off(method, handler);
        reject(new Error('CDP event timeout: ' + method));
      }, timeoutMs);
      const handler = (params: any) => {
        clearTimeout(timer);
        resolve(params);
      };
      this.once(method, handler);
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

/** 发现可调试的浏览器目标。 */
export async function listTargets(endpoint: string, timeoutMs = 5000): Promise<CdpTarget[]> {
  const base = endpoint.replace(/\/$/, '');
  const res = await fetch(base + '/json/list', { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error('CDP /json/list failed: ' + res.status);
  return (await res.json()) as CdpTarget[];
}

/** 浏览器版本信息。 */
export async function version(endpoint: string, timeoutMs = 5000): Promise<any> {
  const base = endpoint.replace(/\/$/, '');
  const res = await fetch(base + '/json/version', { signal: AbortSignal.timeout(timeoutMs) });
  return res.json();
}
