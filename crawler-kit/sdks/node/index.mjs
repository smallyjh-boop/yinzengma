/**
 * CrawlerKit Node SDK（零依赖，node:18+ 内置 fetch）。
 * 用法：import { Client } from './sdks/node/index.mjs';
 */
import { createHmac } from 'node:crypto';

export class CrawlerError extends Error {
  constructor(code, message, status = 0) {
    super('[' + code + '] ' + message);
    this.code = code;
    this.status = status;
  }
}

export function signHeaders(secret, ts = Date.now()) {
  const t = String(ts);
  return { 'X-CK-Ts': t, 'X-CK-Sign': createHmac('sha256', secret).update(t).digest('hex') };
}

export class Client {
  constructor({ baseUrl = 'http://127.0.0.1:7788', token = 'dev-token', hmacSecret, tenant = 'default', timeoutMs = 30000 } = {}) {
    this.base = baseUrl.replace(/\/$/, '');
    this.token = token;
    this.hmacSecret = hmacSecret;
    this.tenant = tenant;
    this.timeoutMs = timeoutMs;
  }

  headers() {
    const h = { Authorization: 'Bearer ' + this.token, 'Content-Type': 'application/json' };
    if (this.hmacSecret) Object.assign(h, signHeaders(this.hmacSecret));
    return h;
  }

  async call(method, path, body) {
    const res = await fetch(this.base + path, {
      method,
      headers: this.headers(),
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await res.text();
    let json;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      throw new CrawlerError('bad_json', text.slice(0, 200), res.status);
    }
    if (!res.ok) throw new CrawlerError(json.error ?? 'http_error', json.detail ?? text.slice(0, 200), res.status);
    return json;
  }

  health() { return this.call('GET', '/health'); }
  sites() { return this.call('GET', '/v1/sites'); }
  identities(q = {}) {
    const p = new URLSearchParams(Object.entries(q).filter(([, v]) => v)).toString();
    return this.call('GET', '/v1/identities' + (p ? '?' + p : ''));
  }
  proxies() { return this.call('GET', '/v1/proxies'); }
  getJob(id) { return this.call('GET', '/v1/jobs/' + id); }
  cancel(id) { return this.call('POST', '/v1/jobs/' + id + '/cancel', {}); }
  rotate(slotId, siteKey) { return this.call('POST', '/v1/identities:rotate', { slotId, siteKey }); }

  async submit(requests, { siteKey, tenant, policy } = {}) {
    const body = { tenant: tenant ?? this.tenant, requests };
    if (siteKey) body.siteKey = siteKey;
    if (policy) body.policy = policy;
    const res = await this.call('POST', '/v1/jobs', body);
    return { jobId: res.job_id, events: () => this.streamEvents(res.job_id), wait: (ms) => this.wait(res.job_id, ms) };
  }

  async wait(jobId, timeoutMs = 300000, pollMs = 400) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const job = await this.getJob(jobId);
      if (['done', 'failed', 'cancelled'].includes(job.status)) return job;
      await new Promise((r) => setTimeout(r, pollMs));
    }
    throw new CrawlerError('timeout', 'job ' + jobId + ' not finished');
  }

  async *streamEvents(jobId, { timeoutMs = 60000 } = {}) {
    const res = await fetch(this.base + '/v1/jobs/' + jobId + '/events', {
      headers: this.headers(),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new CrawlerError('sse_failed', String(res.status), res.status);
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const chunk = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const line = chunk.split('\n').find((l) => l.startsWith('data: '));
        if (line) {
          const payload = line.slice(6);
          if (payload) yield JSON.parse(payload);
        }
      }
    }
  }

  async fetch(url, { siteKey, extract, headers, tier = 'auto', capture, wait } = {}) {
    const req = { url, tier };
    if (extract) req.extract = extract;
    if (headers) req.headers = headers;
    if (capture) req.capture = Object.fromEntries(capture.map((k) => [k, true]));
    if (wait) req.wait = wait;
    const job = await this.submit([req], { siteKey });
    const done = await job.wait();
    const last = (done.results ?? [])[0];
    if (!last) return { url, status: 0, verdict: 'error', data: {}, identity: {}, cost: {}, traceId: '', error: done.error ?? 'no result' };
    return {
      url: last.url ?? url,
      status: last.status ?? 0,
      verdict: last.verdict ?? 'error',
      data: last.data ?? {},
      identity: last.identity ?? {},
      cost: last.cost ?? {},
      attempts: last.attempts ?? 0,
      engine: last.engine ?? '',
      traceId: last.traceId ?? '',
      error: last.error,
    };
  }
}

export default Client;
