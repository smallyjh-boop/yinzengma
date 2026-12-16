/** HTTP 引擎的指纹组装：HeaderProfile + JA3 绑定 + 头序（顺序本身是指纹）。 */
import type { FingerprintProfile } from '../core/identity.ts';

export const CHROME_HEADER_ORDER = [
  'host',
  'connection',
  'sec-ch-ua',
  'sec-ch-ua-mobile',
  'sec-ch-ua-platform',
  'upgrade-insecure-requests',
  'user-agent',
  'accept',
  'sec-fetch-site',
  'sec-fetch-mode',
  'sec-fetch-user',
  'sec-fetch-dest',
  'referer',
  'accept-encoding',
  'accept-language',
  'cookie',
];

export const SAFARI_HEADER_ORDER = [
  'host',
  'accept',
  'sec-fetch-site',
  'sec-fetch-mode',
  'sec-fetch-dest',
  'user-agent',
  'accept-language',
  'accept-encoding',
  'referer',
  'cookie',
];

export const FIREFOX_HEADER_ORDER = [
  'host',
  'user-agent',
  'accept',
  'accept-language',
  'accept-encoding',
  'referer',
  'connection',
  'cookie',
  'sec-fetch-dest',
  'sec-fetch-mode',
  'sec-fetch-site',
];

export function headerOrderFor(fp: FingerprintProfile): string[] {
  if (fp.browser === 'safari') return SAFARI_HEADER_ORDER;
  if (fp.browser === 'firefox') return FIREFOX_HEADER_ORDER;
  return CHROME_HEADER_ORDER;
}

/** 生成与指纹完全同源的默认头（用户只能白名单覆盖）。 */
export function defaultHeaders(fp: FingerprintProfile, url: string): Record<string, string> {
  const u = new URL(url);
  const isNavigation = true;
  const headers: Record<string, string> = {};
  if (fp.browser === 'safari') {
    headers['accept'] = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';
    headers['accept-language'] = fp.acceptLanguage;
    headers['accept-encoding'] = 'gzip, deflate, br';
    headers['user-agent'] = fp.ua;
    headers['referer'] = u.origin + '/';
    headers['sec-fetch-dest'] = 'document';
    headers['sec-fetch-mode'] = 'navigate';
    headers['sec-fetch-site'] = 'same-origin';
  } else if (fp.browser === 'firefox') {
    headers['user-agent'] = fp.ua;
    headers['accept'] = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';
    headers['accept-language'] = fp.acceptLanguage;
    headers['accept-encoding'] = 'gzip, deflate, br, zstd';
    headers['referer'] = u.origin + '/';
    headers['sec-fetch-dest'] = 'document';
    headers['sec-fetch-mode'] = 'navigate';
    headers['sec-fetch-site'] = 'same-origin';
    headers['te'] = 'trailers';
  } else {
    if (isNavigation) {
      headers['sec-ch-ua'] = '"' + fp.uaCh.brand + '";v="' + fp.uaCh.version + '", "Chromium";v="' + fp.uaCh.version + '", "Not_A Brand";v="24"';
      headers['sec-ch-ua-mobile'] = fp.uaCh.mobile ? '?1' : '?0';
      headers['sec-ch-ua-platform'] = '"' + fp.uaCh.platform + '"';
    }
    headers['upgrade-insecure-requests'] = '1';
    headers['user-agent'] = fp.ua;
    headers['accept'] = 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7';
    headers['sec-fetch-site'] = 'same-origin';
    headers['sec-fetch-mode'] = 'navigate';
    headers['sec-fetch-user'] = '?1';
    headers['sec-fetch-dest'] = 'document';
    headers['referer'] = u.origin + '/';
    headers['accept-encoding'] = 'gzip, deflate, br, zstd';
    headers['accept-language'] = fp.acceptLanguage;
  }
  return headers;
}

/** 按头序规范化（fetch 不保证顺序，但用于日志/断言与自建 TLS 客户端）。 */
export function orderHeaders(headers: Record<string, string>, order: string[]): Array<[string, string]> {
  const seen = new Set<string>();
  const out: Array<[string, string]> = [];
  for (const key of order) {
    const k = Object.keys(headers).find((h) => h.toLowerCase() === key);
    if (k && !seen.has(key)) {
      out.push([k, headers[k]]);
      seen.add(key);
    }
  }
  for (const [k, v] of Object.entries(headers)) {
    if (!seen.has(k.toLowerCase())) out.push([k, v]);
  }
  return out;
}

/** 合并用户头：只允许安全白名单键，避免破坏指纹。 */
export const SAFE_HEADER_KEYS = new Set([
  'accept',
  'accept-language',
  'referer',
  'content-type',
  'x-requested-with',
  'authorization',
  'cookie',
  'origin',
  'x-api-key',
  'if-none-match',
  'if-modified-since',
  'range',
]);

/** 禁止透传的"身份泄漏"头：这些一旦发出就等于告诉对方你是中间代理/爬虫。 */
export const FORBIDDEN_HEADER_KEYS = new Set([
  'host',
  'content-length',
  'connection',
  'proxy-connection',
  'via',
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-real-ip',
  'x-client-ip',
  'x-cluster-client-ip',
  'x-originating-ip',
  'cf-connecting-ip',
  'true-client-ip',
  'x-proxy-id',
  'proxy-authorization',
]);

export function mergeHeaders(base: Record<string, string>, extra: Record<string, string> = {}): Record<string, string> {
  const out = { ...base };
  for (const [k, v] of Object.entries(extra)) {
    const lower = k.toLowerCase();
    if (FORBIDDEN_HEADER_KEYS.has(lower)) continue;
    if (SAFE_HEADER_KEYS.has(lower) || lower.startsWith('x-')) out[lower] = v;
  }
  return out;
}
