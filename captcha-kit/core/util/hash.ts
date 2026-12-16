/** 哈希工具：优先 crypto.subtle（Node18+ 与浏览器都有），退化为 FNV-1a 64bit */

function fnv1a64(bytes: Uint8Array): string {
  // 两个 32bit 轨道模拟 64bit
  let h1 = 0x811c9dc5;
  let h2 = 0xcbf29ce4;
  for (let i = 0; i < bytes.length; i++) {
    h1 ^= bytes[i];
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= bytes[i] + 0x9e;
    h2 = Math.imul(h2, 0x01000193) >>> 0;
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}

export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const subtle = (globalThis as { crypto?: Crypto }).crypto?.subtle;
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  if (!subtle) return 'fnv:' + fnv1a64(bytes);
  const buf = await subtle.digest('SHA-256', bytes as unknown as BufferSource);
  const view = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < view.length; i++) s += view[i].toString(16).padStart(2, '0');
  return s;
}

/** 短 id：8 字节 hex，够 trace 用 */
export function shortId(): string {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (c && typeof c.getRandomValues === 'function') {
    const b = new Uint8Array(6);
    c.getRandomValues(b);
    let s = '';
    for (let i = 0; i < b.length; i++) s += b[i].toString(16).padStart(2, '0');
    return s;
  }
  return Math.random().toString(16).slice(2, 14).padEnd(12, '0');
}
