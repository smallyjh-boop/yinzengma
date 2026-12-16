/** 字节/编码工具：纯 TS，浏览器与 Node 行为一致 */

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_LOOKUP: Int16Array = (() => {
  const t = new Int16Array(256).fill(-1);
  for (let i = 0; i < B64_ALPHABET.length; i++) t[B64_ALPHABET.charCodeAt(i)] = i;
  // URL-safe 变体
  t['-'.charCodeAt(0)] = 62;
  t['_'.charCodeAt(0)] = 63;
  return t;
})();

/** base64 → Uint8Array，自动容忍 data URL 前缀、空白、URL-safe、缺失 padding */
export function b64ToBytes(input: string): Uint8Array {
  let s = input.trim();
  const comma = s.indexOf(',');
  if (s.startsWith('data:') && comma >= 0) s = s.slice(comma + 1);
  s = s.replace(/[\s\r\n\t]/g, '').replace(/=+$/, '');

  const len = s.length;
  const outLen = (len * 3) >> 2;
  const out = new Uint8Array(outLen);
  let o = 0;
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < len; i++) {
    const v = B64_LOOKUP[s.charCodeAt(i)];
    if (v < 0) continue; // 跳过非法字符而不是炸掉
    buffer = (buffer << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (buffer >> bits) & 0xff;
    }
  }
  return o === outLen ? out : out.subarray(0, o);
}

/** Uint8Array → base64（无前缀） */
export function bytesToB64(bytes: Uint8Array): string {
  const len = bytes.length;
  const chunks: string[] = [];
  let i = 0;
  // 逐 3 字节→4 字符，按 12 的倍数分块减少字符串拼接
  const CHUNK = 3 * 4096;
  while (i < len) {
    const end = Math.min(i + CHUNK, len);
    let s = '';
    for (; i + 2 < end; i += 3) {
      const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
      s +=
        B64_ALPHABET[(n >> 18) & 63] +
        B64_ALPHABET[(n >> 12) & 63] +
        B64_ALPHABET[(n >> 6) & 63] +
        B64_ALPHABET[n & 63];
    }
    if (end === len) {
      const rem = len - i;
      if (rem === 1) {
        const n = bytes[i] << 16;
        s += B64_ALPHABET[(n >> 18) & 63] + B64_ALPHABET[(n >> 12) & 63] + '==';
        i = len;
      } else if (rem === 2) {
        const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
        s +=
          B64_ALPHABET[(n >> 18) & 63] +
          B64_ALPHABET[(n >> 12) & 63] +
          B64_ALPHABET[(n >> 6) & 63] +
          '=';
        i = len;
      }
    }
    chunks.push(s);
  }
  return chunks.join('');
}

export function utf8Encode(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

export function utf8Decode(b: Uint8Array): string {
  return new TextDecoder('utf-8').decode(b);
}

export function concatBytes(parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export function toHex(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i++) s += b[i].toString(16).padStart(2, '0');
  return s;
}

/** 嗅探图像魔数，返回 mime；未知返回 undefined */
export function sniffMime(bytes: Uint8Array): string | undefined {
  const b = bytes;
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
    return 'image/png';
  }
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'image/gif';
  if (b.length >= 2 && b[0] === 0x42 && b[1] === 0x4d) return 'image/bmp';
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46) {
    // RIFF....WEBP
    if (b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
  }
  return undefined;
}
