/** 稳定序列化（键排序），用于幂等键与内容哈希。 */
import { createHash, createHmac } from 'node:crypto';

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(obj[k])).join(',') + '}';
}

export function sha1Hex(input: string | Uint8Array): string {
  return createHash('sha1').update(input).digest('hex');
}

export function sha256Hex(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex');
}

export function hmacHex(secret: string, data: string): string {
  return createHmac('sha256', secret).update(data).digest('hex');
}

export function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** SimHash（64bit）用于正文近似去重。 */
export function simhash64(text: string): string {
  const tokens = tokenize(text);
  const bits = new Array(64).fill(0);
  for (const tk of tokens) {
    const h = BigInt('0x' + sha1Hex(tk).slice(0, 16));
    for (let i = 0; i < 64; i++) {
      const on = (h >> BigInt(i)) & 1n;
      bits[i] += on === 1n ? 1 : -1;
    }
  }
  let out = 0n;
  for (let i = 0; i < 64; i++) if (bits[i] > 0) out |= 1n << BigInt(i);
  return out.toString(16).padStart(16, '0');
}

function tokenize(text: string): string[] {
  const clean = text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  const grams: string[] = [];
  const words = clean.split(' ');
  for (const w of words) {
    if (!w) continue;
    for (let i = 0; i < w.length; i += 2) grams.push(w.slice(i, i + 2));
  }
  return grams.slice(0, 2000);
}

export function hamming64(a: string, b: string): number {
  let x = BigInt('0x' + a) ^ BigInt('0x' + b);
  let c = 0;
  while (x > 0n) {
    c += Number(x & 1n);
    x >>= 1n;
  }
  return c;
}
