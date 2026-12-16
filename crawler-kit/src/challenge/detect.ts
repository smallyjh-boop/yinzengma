/**
 * 封禁/挑战判定器：规则驱动（YAML/JSON），不硬编码。
 *
 * 关键设计：条件分强/弱证据。
 *
 *   强证据 = 这条响应本身就在说"你被拦了/要你过验证"
 *            （cf-mitigated: challenge、'Just a moment'、g-recaptcha…）
 *   弱证据 = 只说明流量经过了某个 CDN/WAF，不代表这次响应是挑战
 *            （server: cloudflare、server: AkamaiGHost、x-datadome 头、
 *              页面里嵌着 datadome 的 JS、challenge-platform 脚本）
 *
 * 踩过的坑：只看 `server: cloudflare` 就把所有走 Cloudflare 的站点判成挑战。
 * example.com 实测返回 200 + 正常 HTML + server: cloudflare，
 * 被误判成 challenge，导致"明明抓到了内容却算失败"。
 *
 * 因此弱证据必须配上 4xx/5xx 状态才采信（见 WEAK_DEFAULT_STATUS），
 * 且强证据永远优先于弱证据。
 */
import type { Verdict } from '../core/types.ts';

/** 证据强度：strong 单独成立，weak 需要状态码兜底 */
export type Evidence = 'strong' | 'weak';

export type Condition =
  | { type: 'status'; in: number[]; strength?: Evidence }
  | { type: 'header'; name: string; equals?: string; contains?: string; strength?: Evidence }
  | { type: 'body_contains'; any: string[]; strength?: Evidence }
  | { type: 'selector'; any: string[]; strength?: Evidence }
  | { type: 'redirect'; contains: string; strength?: Evidence };

export interface DetectRule {
  name: string;
  classify: 'blocked' | 'challenge' | 'rate_limited' | 'captcha';
  any_of: Condition[];
  action?: Array<Record<string, unknown>>;
  /** 弱证据在哪些状态码下才采信；缺省 WEAK_DEFAULT_STATUS */
  weakRequiresStatus?: number[];
}

/** 弱证据的默认采信状态：CDN 回错误码时才可能是它拦的 */
export const WEAK_DEFAULT_STATUS: number[] = [401, 403, 405, 418, 429, 500, 502, 503];

export interface DetectInput {
  status: number;
  headers: Record<string, string>;
  body: string;
  rules: DetectRule[];
  contentTypeBlocked?: boolean;
}

export interface DetectOutput {
  verdict: Verdict;
  reason: string;
  ruleName?: string;
  classify?: string;
  /** 判定依据的强度：strong=响应本身是挑战；weak=CDN 指纹 + 错误状态；status=仅状态码 */
  evidence?: Evidence | 'status';
  /** 命中的具体条件，便于排查误判 */
  matched?: string;
}

export const DEFAULT_RULES: DetectRule[] = [
  {
    name: 'cloudflare_challenge',
    classify: 'challenge',
    any_of: [
      // ── 强：Cloudflare 自己在说"这是挑战" ──
      { type: 'header', name: 'cf-mitigated', equals: 'challenge', strength: 'strong' },
      {
        type: 'body_contains',
        any: ['Just a moment', '_cf_chl_opt', 'cf-chl', 'cf-turnstile', 'cf-challenge-running'],
        strength: 'strong',
      },
      // ── 弱：只是走了 Cloudflare，正常站点也长这样 ──
      { type: 'header', name: 'server', contains: 'cloudflare', strength: 'weak' },
      { type: 'header', name: 'cf-cache-status', contains: '', strength: 'weak' },
    ],
  },
  {
    name: 'generic_block',
    classify: 'blocked',
    any_of: [
      { type: 'body_contains', any: ['Access Denied', 'unusual traffic', '访问过于频繁', '请求过于频繁', '人机验证'] },
      { type: 'redirect', contains: '/sorry/' },
      { type: 'redirect', contains: '/captcha/' },
    ],
  },
  {
    name: 'datadome',
    classify: 'challenge',
    any_of: [
      // 强：DataDome 的验证页特征
      { type: 'body_contains', any: ['datadome-captcha', 'geo.captcha-delivery.com', 'dd_cookie'], strength: 'strong' },
      // 弱：正常页面里也会嵌 datadome 的 JS，header 也只是在用它
      { type: 'body_contains', any: ['datadome'], strength: 'weak' },
      { type: 'header', name: 'x-datadome', contains: '', strength: 'weak' },
    ],
  },
  {
    name: 'akamai',
    classify: 'challenge',
    any_of: [
      // 强：Bot Manager 的挑战页脚本
      { type: 'body_contains', any: ['bm-verify', 'akamai-bot-manager'], strength: 'strong' },
      // 弱：_abck cookie / JS 在正常页面也有
      { type: 'body_contains', any: ['_abck'], strength: 'weak' },
      { type: 'header', name: 'server', contains: 'AkamaiGHost', strength: 'weak' },
    ],
  },
  {
    name: 'captcha_page',
    classify: 'captcha',
    any_of: [
      // 强：真的挂了验证码组件
      { type: 'body_contains', any: ['g-recaptcha', 'h-captcha', 'geetest', 'hcaptcha.com'], strength: 'strong' },
      // 强：页面里直接引用了验证码图端点。
      // 真实站点（如 BotDetect 演示页）不挂第三方组件，只在页面里放一个
      // `captcha-endpoint.php?get=image` 之类的图，光看组件标记会漏判成 ok。
      {
        type: 'body_contains',
        any: ['captcha-endpoint.php?get=image', 'get=image&amp;c=', 'captcha.php?', '/captcha/image', 'captcha.gif', 'captcha.png'],
        strength: 'strong',
      },
      // 弱：Cloudflare 的 JSD 脚本在正常页面也会注入
      { type: 'body_contains', any: ['challenge-platform'], strength: 'weak' },
    ],
  },
];

export function detectVerdict(input: DetectInput): DetectOutput {
  const rules = input.rules.length > 0 ? input.rules : DEFAULT_RULES;
  const lowerBody = input.body.length > 200_000 ? input.body.slice(0, 200_000) : input.body;

  // 第一轮只看强证据：响应本身就在说"你被拦了"
  for (const rule of rules) {
    for (const cond of rule.any_of) {
      if ((cond.strength ?? 'strong') !== 'strong') continue;
      if (matchCondition(cond, input, lowerBody)) {
        return {
          verdict: rule.classify as Verdict,
          reason: rule.name,
          ruleName: rule.name,
          classify: rule.classify,
          evidence: 'strong',
          matched: describe(cond),
        };
      }
    }
  }

  // 第二轮才看弱证据，且必须被错误状态码兜底
  for (const rule of rules) {
    const gate = rule.weakRequiresStatus ?? WEAK_DEFAULT_STATUS;
    if (!gate.includes(input.status)) continue;
    for (const cond of rule.any_of) {
      if ((cond.strength ?? 'strong') !== 'weak') continue;
      if (matchCondition(cond, input, lowerBody)) {
        return {
          verdict: rule.classify as Verdict,
          reason: rule.name + ' (weak evidence + status ' + input.status + ')',
          ruleName: rule.name,
          classify: rule.classify,
          evidence: 'weak',
          matched: describe(cond),
        };
      }
    }
  }

  if (input.status === 429) return { verdict: 'rate_limited', reason: 'status 429', evidence: 'status' };
  if (input.status === 403) return { verdict: 'blocked', reason: 'status 403', evidence: 'status' };
  if (input.status === 503) return { verdict: 'challenge', reason: 'status 503', evidence: 'status' };
  if (input.status >= 500) return { verdict: 'error', reason: 'status ' + input.status, evidence: 'status' };
  if (input.status >= 400) return { verdict: 'blocked', reason: 'status ' + input.status, evidence: 'status' };
  return { verdict: 'ok', reason: '' };
}

/** 命中条件的可读描述，写日志/排查误判用 */
function describe(cond: Condition): string {
  switch (cond.type) {
    case 'status':
      return 'status in [' + cond.in.join(',') + ']';
    case 'header':
      return 'header ' + cond.name + (cond.equals !== undefined ? ' = ' + cond.equals : '') +
        (cond.contains !== undefined && cond.contains !== '' ? ' ~ ' + cond.contains : '');
    case 'body_contains':
    case 'selector':
      return cond.type + ' any [' + cond.any.join(', ') + ']';
    case 'redirect':
      return 'redirect ~ ' + cond.contains;
    default:
      return 'unknown';
  }
}

function matchCondition(cond: Condition, input: DetectInput, body: string): boolean {
  switch (cond.type) {
    case 'status':
      return cond.in.includes(input.status);
    case 'header': {
      const v = input.headers[cond.name.toLowerCase()];
      if (v === undefined) return false;
      if (cond.equals !== undefined && v !== cond.equals) return false;
      if (cond.contains !== undefined && !v.toLowerCase().includes(cond.contains.toLowerCase())) return false;
      return true;
    }
    case 'body_contains':
      return cond.any.some((s) => body.includes(s));
    case 'selector':
      return cond.any.some((s) => body.includes(s));
    case 'redirect':
      return (input.headers['location'] ?? '').includes(cond.contains);
    default:
      return false;
  }
}

export function normalizeRule(raw: any): DetectRule {
  const conditions = raw.any_of ?? raw.anyOf ?? [];
  return {
    name: String(raw.name ?? 'rule'),
    classify: (raw.classify ?? 'blocked') as DetectRule['classify'],
    any_of: conditions.map((c: any) => normalizeCondition(c)),
    action: raw.action,
    weakRequiresStatus: Array.isArray(raw.weak_requires_status ?? raw.weakRequiresStatus)
      ? (raw.weak_requires_status ?? raw.weakRequiresStatus).map(Number)
      : undefined,
  };
}

function normalizeCondition(c: any): Condition {
  const type = String(c.type ?? '').toLowerCase();
  const strength: Evidence = String(c.strength ?? 'strong').toLowerCase() === 'weak' ? 'weak' : 'strong';
  switch (type) {
    case 'status':
      return { type: 'status', in: (c.in ?? c.in_ ?? []).map(Number), strength };
    case 'header':
      return { type: 'header', name: String(c.name ?? '').toLowerCase(), equals: c.equals, contains: c.contains, strength };
    case 'body_contains':
      return { type: 'body_contains', any: (c.any ?? []).map(String), strength };
    case 'selector':
      return { type: 'selector', any: (c.any ?? []).map(String), strength };
    case 'redirect':
      return { type: 'redirect', contains: String(c.contains ?? ''), strength };
    default:
      return { type: 'body_contains', any: [], strength };
  }
}
