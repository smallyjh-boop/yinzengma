/**
 * JA3/JA4 解析与构造（纯算法层，零依赖）。
 *
 * 为什么需要它：Node 自带的 TLS 无法改 ClientHello，所以要么用 curl-impersonate 侧车，
 * 要么用"外部可执行文件 + 参数"驱动。这里负责：
 *   1) 指纹字符串 <-> 结构化参数（Order / Cipher / Ext）的双向转换
 *   2) 校验"引擎实际发出的 ClientHello"与"声明指纹"是否一致
 *   3) 生成 curl/curl-impersonate 的调用参数
 */

export interface Ja3Parts {
  tlsVersion: number;
  ciphers: number[];
  extensions: number[];
  ellipticCurves: number[];
  ecPointFormats: number[];
}

export interface Ja3Extras {
  /** 扩展内部细节（GREASE、SNI、ALPN、supported_versions 等），JA4 需要 */
  sniPresent: boolean;
  alpn: string[];
  supportedVersions: number[];
  greaseCount: number;
}

export interface Ja4Parts {
  /** t13d1516h2 形式：协议(1) + TLS版本(2) + SNI(1) + 密码套件数(2) + 扩展数(2) + ALPN(2) */
  raw: string;
  tlsVersion: string;
  sni: boolean;
  cipherCount: number;
  extensionCount: number;
  alpn: string;
}

export function parseJa3(ja3: string): Ja3Parts {
  const [ver, ciphers, exts, curves, formats] = ja3.split(',');
  const nums = (s: string | undefined): number[] =>
    (s ?? '')
      .split('-')
      .filter(Boolean)
      .map((x) => Number.parseInt(x, 10))
      .filter((n) => Number.isFinite(n));
  return {
    tlsVersion: Number.parseInt(ver ?? '0', 10),
    ciphers: nums(ciphers),
    extensions: nums(exts),
    ellipticCurves: nums(curves),
    ecPointFormats: nums(formats),
  };
}

export function stringifyJa3(p: Ja3Parts): string {
  return [p.tlsVersion, p.ciphers.join('-'), p.extensions.join('-'), p.ellipticCurves.join('-'), p.ecPointFormats.join('-')].join(',');
}

export function parseJa4(ja4: string): Ja4Parts | undefined {
  const m = /^([a-z])(\d{2})([a-z])(\d{2})(\d{2})([a-z0-9.]+)_/.exec(ja4);
  if (!m) return undefined;
  return {
    raw: ja4,
    tlsVersion: m[2],
    sni: m[3] === 'd',
    cipherCount: Number(m[4]),
    extensionCount: Number(m[5]),
    alpn: m[6],
  };
}

/** JA3 稳定性检查：GREASE 值（0x0a0a 等）不应出现在固定指纹里，否则每次握手都变。 */
export function hasGrease(values: number[]): boolean {
  return values.some((v) => (v & 0x0f0f) === 0x0a0a);
}

export function stripGrease(values: number[]): number[] {
  return values.filter((v) => (v & 0x0f0f) !== 0x0a0a);
}

/**
 * 指纹一致性校验：声明的 JA3 必须与"引擎实际使用的"匹配。
 * actual 由传输层提供（curl-impersonate sidecar 回报 / TLS 库自省）。
 */
export interface Ja3CheckResult {
  ok: boolean;
  issues: string[];
  declared: Ja3Parts;
  actual?: Ja3Parts;
  ja4?: { declared: string; ok: boolean };
}

export function verifyJa3(declared: { ja3: string; ja4?: string }, actualJa3?: string, actualJa4?: string): Ja3CheckResult {
  const d = parseJa3(declared.ja3);
  const issues: string[] = [];

  if (hasGrease(d.ciphers) || hasGrease(d.extensions)) {
    issues.push('declared JA3 contains GREASE (fingerprint will be unstable)');
  }

  let actual: Ja3Parts | undefined;
  if (actualJa3) {
    actual = parseJa3(actualJa3);
    if (actual.ciphers.join('-') !== d.ciphers.join('-')) issues.push('cipher suite mismatch');
    if (actual.extensions.join('-') !== d.extensions.join('-')) issues.push('extension order mismatch');
    if (actual.ellipticCurves.join('-') !== d.ellipticCurves.join('-')) issues.push('elliptic curve mismatch');
    if (actual.tlsVersion !== d.tlsVersion) issues.push('tls version mismatch');
  }

  let ja4: { declared: string; ok: boolean } | undefined;
  if (declared.ja4) {
    const exp = parseJa4(declared.ja4);
    ja4 = { declared: declared.ja4, ok: actualJa4 ? actualJa4 === declared.ja4 : Boolean(exp) };
    if (actualJa4 && actualJa4 !== declared.ja4) issues.push('JA4 mismatch: ' + actualJa4 + ' != ' + declared.ja4);
  }

  return { ok: issues.length === 0, issues, declared: d, actual, ja4 };
}

/** 生成 curl-impersonate 调用参数（sidecar 或本地可执行文件都能用）。 */
export function buildCurlArgs(args: {
  url: string;
  method: string;
  headers: Array<[string, string]>;
  body?: string;
  proxy?: { scheme: string; host: string; port: number; username?: string; password?: string };
  impersonate: string;
  timeoutMs: number;
  followRedirects?: boolean;
}): string[] {
  const out: string[] = ['-sS', '-L'.slice(0, args.followRedirects === false ? 0 : 2) || '-sS'];
  const cmd: string[] = ['-sS'];
  if (args.followRedirects !== false) cmd.push('-L');
  cmd.push('--impersonate', args.impersonate);
  cmd.push('--max-time', String(Math.ceil(args.timeoutMs / 1000)));
  cmd.push('-X', args.method);
  for (const [k, v] of args.headers) {
    if (k.toLowerCase() === 'content-length') continue;
    cmd.push('-H', k + ': ' + v);
  }
  if (args.body) cmd.push('--data-binary', args.body);
  if (args.proxy) {
    const auth = args.proxy.username ? args.proxy.username + ':' + (args.proxy.password ?? '') + '@' : '';
    cmd.push('--proxy', args.proxy.scheme + '://' + auth + args.proxy.host + ':' + args.proxy.port);
  }
  cmd.push('-w', '\n__CK_META__%{http_code}|%{size_download}|%{time_total}|%{url_effective}');
  cmd.push(args.url);
  void out;
  return cmd;
}

/** 已知浏览器版本的"标准 JA3 特征"（用于快速判断是否被改坏）。 */
export const KNOWN_JA3_SIGNATURES: Record<string, { minCiphers: number; maxCiphers: number; minExtensions: number; maxExtensions: number; hasAlpn: boolean; curves: number[] }> = {
  chrome: { minCiphers: 15, maxCiphers: 17, minExtensions: 14, maxExtensions: 18, hasAlpn: true, curves: [29, 23, 24] },
  safari: { minCiphers: 20, maxCiphers: 26, minExtensions: 9, maxExtensions: 12, hasAlpn: true, curves: [29, 23, 24, 25] },
  firefox: { minCiphers: 14, maxCiphers: 18, minExtensions: 13, maxExtensions: 17, hasAlpn: true, curves: [29, 23, 24] },
};

export function looksLikeBrowserJa3(ja3: string, browser: 'chrome' | 'safari' | 'firefox' | 'edge'): boolean {
  const p = parseJa3(ja3);
  // Edge 用 Chromium 内核，ClientHello 与 Chrome 同源
  const key = browser === 'edge' ? 'chrome' : browser;
  const sig = KNOWN_JA3_SIGNATURES[key];
  if (!sig) return false;
  const inRange = (n: number, lo: number, hi: number) => n >= lo && n <= hi;
  const alpnExt = p.extensions.includes(16);
  const curveOk = sig.curves.every((c) => p.ellipticCurves.includes(c));
  return (
    inRange(p.ciphers.length, sig.minCiphers, sig.maxCiphers) &&
    inRange(p.extensions.length, sig.minExtensions, sig.maxExtensions) &&
    (!sig.hasAlpn || alpnExt) &&
    curveOk
  );
}
