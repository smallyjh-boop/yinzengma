/** URL 规范化 12 条规则 + 站点键推导（去重的地基）。 */

const TRACKING_PARAMS = [
  'utm_source','utm_medium','utm_campaign','utm_term','utm_content','utm_id','utm_name',
  'fbclid','gclid','dclid','msclkid','yclid','_ga','_gl','ref','referrer','spm','scm',
  'share_source','share_medium','from','source','si','s_kwcid','mc_cid','mc_eid',
];

const PAGINATION_PARAMS = ['page','p','pn','pageno','page_no','pageindex','offset','start','limit','size','ps'];

export function normalizeUrl(input: string, base?: string): string {
  let u: URL;
  try {
    u = base ? new URL(input, base) : new URL(input);
  } catch {
    return input;
  }

  // 5. scheme/host 小写（URL 已做）
  u.protocol = u.protocol.toLowerCase();
  u.hostname = u.hostname.toLowerCase();

  // 4. 默认端口去除
  if ((u.protocol === 'http:' && u.port === '80') || (u.protocol === 'https:' && u.port === '443')) u.port = '';

  // 6. fragment 去除
  u.hash = '';

  // 1. 追踪参数删除 + 2. query 键排序
  const params = [...u.searchParams.entries()].filter(([k]) => {
    const lower = k.toLowerCase();
    if (TRACKING_PARAMS.includes(lower)) return false;
    return true;
  });
  params.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
  u.search = '';
  for (const [k, v] of params) {
    // 9. 空参数保留（部分站点用它表达语义），但去掉纯空白
    u.searchParams.append(k, v.trim());
  }

  // 8. 重复斜杠折叠
  let path = u.pathname.replace(/\/{2,}/g, '/');

  // 3. 末尾斜杠归一（保留根路径）
  if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);

  // 12. 伪静态后缀归一
  if (path.endsWith('/index.html') || path.endsWith('/index.htm')) path = path.replace(/\/index\.html?$/, '');

  // 11. 国际化前缀（保留，但统一小写）
  path = path.replace(/^\/([A-Z]{2})-([a-z]{2})\//, (_m, c, l) => '/' + String(c).toLowerCase() + '-' + l + '/');

  u.pathname = path || '/';

  // 7. 百分号编码归一
  let out = u.toString();
  out = out.replace(/%7E/gi, '~');
  if (out.endsWith('?')) out = out.slice(0, -1);
  return out;
}

export function siteKeyOf(url: string): string {
  try {
    const u = new URL(url);
    return u.hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return url;
  }
}

export function paginationOf(url: string): Record<string, string> {
  try {
    const u = new URL(url);
    const out: Record<string, string> = {};
    for (const [k, v] of u.searchParams.entries()) {
      if (PAGINATION_PARAMS.includes(k.toLowerCase())) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

/** 是否可能是详情页（用于广度优先的抓取预算分配）。 */
export function looksLikeDetail(url: string): boolean {
  const u = safeUrl(url);
  if (!u) return false;
  if (/\.(html?|php|aspx?)$/i.test(u.pathname)) return true;
  if (/\/\d{3,}(\/|$)/.test(u.pathname)) return true;
  if (/[?&](id|item|sku|product)[^=]*=/i.test(u.search)) return true;
  return false;
}

export function safeUrl(url: string, base?: string): URL | undefined {
  try {
    return base ? new URL(url, base) : new URL(url);
  } catch {
    return undefined;
  }
}

export function absolutize(href: string, base: string): string | undefined {
  const u = safeUrl(href, base);
  if (!u) return undefined;
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
  return u.toString();
}

/** 从 HTML 里提取链接（轻量，不依赖 DOM）。 */
export function extractLinks(html: string, base: string): string[] {
  const out = new Set<string>();
  const re = /<a\s[^>]*href\s*=\s*["']([^"'#]+)["']/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    const abs = absolutize(m[1], base);
    if (abs) out.add(normalizeUrl(abs));
  }
  return [...out];
}
