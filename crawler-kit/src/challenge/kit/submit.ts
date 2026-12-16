/**
 * 文字型验证码的「回填提交」：解出来只是拿到了字符串，还得塞回表单再提交一次才算过。
 *
 * 现实里的形态：
 *   1. 表单 POST 到 /verify，带 captcha 字段 + 一堆隐藏字段（csrf token、sessionid…）
 *   2. 输入框 onChange 触发 XHR POST JSON
 *   3. GET /check?code=xxxx
 *
 * 这里只做能静态判定的部分：解析 form → 定位验证码字段 → 用答案覆盖 → 产出可直接重放的请求。
 * XHR 型（2）静态判不出来，交给浏览器引擎用 plan 回放（见 apply.ts）。
 */

export interface FormField {
  name: string;
  value: string;
  type: string;
  /** name+id+class+placeholder 拼接出来的判别上下文 */
  hint: string;
  /** 该字段是否被判为验证码答案字段（强或弱特征） */
  isCaptcha?: boolean;
  /** 强特征命中（captcha/验证码/capcode…），优先级高于弱特征 */
  isCaptchaStrong?: boolean;
}

export interface ParsedForm {
  /** 已补成绝对地址 */
  action: string;
  method: 'GET' | 'POST';
  enctype: string;
  fields: FormField[];
  /** 被判为验证码字段的 name（可能没有） */
  captchaField?: string;
}

/**
 * 验证码字段命名特征，两级：
 *   强：几乎不可能是别的字段
 *   弱：常见但会误伤（zipcode/postcode 里也有 code），只在强特征全不命中时才用
 */
const CAPTCHA_NAME_STRONG = /(captcha|verifycode|verify_code|vcode|yzm|checkcode|validatecode|authcode|seccode|imgcode|capcode|验证码|校验码|图片码)/i;
const CAPTCHA_NAME_WEAK = /(^|[^a-z])(code|captcha|verify|check)([^a-z]|$)/i;

function isCaptchaField(hint: string): boolean {
  return CAPTCHA_NAME_STRONG.test(hint) || CAPTCHA_NAME_WEAK.test(hint);
}

export function parseForms(html: string, baseUrl: string): ParsedForm[] {
  const out: ParsedForm[] = [];
  for (const m of html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/gi)) {
    const attrs = m[1];
    const inner = m[2];
    const action = attr(attrs, 'action');
    const method = (attr(attrs, 'method') ?? 'GET').toUpperCase() === 'POST' ? 'POST' : 'GET';
    const enctype = (attr(attrs, 'enctype') ?? 'application/x-www-form-urlencoded').toLowerCase();
    const fields: FormField[] = [];

    for (const im of inner.matchAll(/<input\b([^>]*)>/gi)) {
      const a = im[1];
      const type = (attr(a, 'type') ?? 'text').toLowerCase();
      if (type === 'submit' || type === 'button' || type === 'image' || type === 'reset') continue;
      const name = attr(a, 'name');
      if (!name) continue;
      const value = attr(a, 'value') ?? '';
      const hint = (name + ' ' + (attr(a, 'id') ?? '') + ' ' + (attr(a, 'class') ?? '') + ' ' + (attr(a, 'placeholder') ?? '')).toLowerCase();
      fields.push({
        name,
        value,
        type,
        hint,
        isCaptcha: isCaptchaField(hint),
        isCaptchaStrong: CAPTCHA_NAME_STRONG.test(hint),
      });
    }
    // textarea 也可能承载答案（少见，但见过）
    for (const tm of inner.matchAll(/<textarea\b([^>]*)>([\s\S]*?)<\/textarea>/gi)) {
      const name = attr(tm[1], 'name');
      if (!name) continue;
      const hint = (name + ' ' + (attr(tm[1], 'id') ?? '')).toLowerCase();
      fields.push({
        name,
        value: decodeEntities(tm[2]).trim(),
        type: 'textarea',
        hint,
        isCaptcha: isCaptchaField(hint),
        isCaptchaStrong: CAPTCHA_NAME_STRONG.test(hint),
      });
    }

    // 字段取舍，四档优先级：
    //   1) 强特征 + 可见（可填）  2) 强特征  3) 弱特征 + 可见  4) 弱特征
    // 必须优先可见字段：真实站点里常把 "captcha" 写在隐藏字段的 id 上
    // （实测 BotDetect 演示页的 BDC_UserSpecifiedFormId_demoCaptcha 就把答案框挤掉了，
    //  正确的答案字段是 captchaCode）。隐藏字段填了也没人读。
    const visible = (f: FormField) => f.type !== 'hidden';
    const captchaField = (
      fields.find((f) => f.isCaptchaStrong && visible(f)) ??
      fields.find((f) => f.isCaptchaStrong) ??
      fields.find((f) => f.isCaptcha && visible(f)) ??
      fields.find((f) => f.isCaptcha)
    )?.name;
    if (fields.length === 0) continue;
    out.push({
      action: absoluteUrl(action ?? '', baseUrl) ?? baseUrl,
      method,
      enctype,
      fields,
      captchaField,
    });
  }
  return out;
}

export interface SubmitBuildOptions {
  /** 额外要覆盖的字段（比如点选结果编码成坐标对） */
  extra?: Record<string, string>;
  /** 保留原请求的 headers（cookie/ua 由引擎补） */
  headers?: Record<string, string>;
}

export interface SubmitRequest {
  url: string;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
  /** 命中的表单信息，便于审计 */
  form: { action: string; method: string; captchaField: string; fieldCount: number };
}

/**
 * 用答案构造「重放请求」。
 * 返回 undefined 表示这个页面里找不到可用的验证码表单 —— 调用方应改走浏览器回放。
 */
export function buildSubmitRequest(
  html: string,
  baseUrl: string,
  answer: { text?: string; token?: string; points?: Array<{ x: number; y: number }> },
  opts: SubmitBuildOptions = {},
): SubmitRequest | undefined {
  const forms = parseForms(html, baseUrl);
  if (forms.length === 0) return undefined;

  // 优先带验证码字段的表单；没有就退到"字段最少"的那个（避开整页搜索表单）
  const form = forms.find((f) => f.captchaField) ?? forms.slice().sort((a, b) => a.fields.length - b.fields.length)[0];
  if (!form) return undefined;

  const value = answer.token ?? answer.text ?? pointsToString(answer.points);
  if (!value) return undefined;

  const name = form.captchaField ?? guessFieldName(form) ?? 'captcha';
  const body = new URLSearchParams();
  const url = new URL(form.action);

  for (const f of form.fields) {
    const isTarget = f.name === name;
    const v = isTarget ? value : f.value;
    if (form.method === 'GET') url.searchParams.set(f.name, v);
    else body.set(f.name, v);
  }
  for (const [k, v] of Object.entries(opts.extra ?? {})) {
    if (form.method === 'GET') url.searchParams.set(k, v);
    else body.set(k, v);
  }
  // 表单里没有验证码字段（站点靠 JS 拼参数）：补一个最常见的键名，别坐等失败
  if (!form.captchaField) {
    if (form.method === 'GET') url.searchParams.set(name, value);
    else body.set(name, value);
  }

  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (form.method === 'POST') {
    if (form.enctype.includes('multipart/form-data')) {
      // multipart 需要 boundary，静态拼装容易出错；退回 urlencoded（绝大多数站点都接受）
      headers['content-type'] = 'application/x-www-form-urlencoded';
    } else {
      headers['content-type'] = 'application/x-www-form-urlencoded';
    }
  }

  return {
    url: url.toString(),
    method: form.method,
    headers,
    body: form.method === 'POST' ? body.toString() : undefined,
    form: { action: form.action, method: form.method, captchaField: name, fieldCount: form.fields.length },
  };
}

function pointsToString(points?: Array<{ x: number; y: number }>): string | undefined {
  if (!points || points.length === 0) return undefined;
  // 常见三种编码：x1,y1;x2,y2 / x1,y1,x2,y2 / JSON 数组字符串
  return points.map((p) => Math.round(p.x) + ',' + Math.round(p.y)).join(';');
}

/**
 * 文字码的大小写变体。
 *
 * 背景：captcha-kit 的本地 `text_beta` 模型大小写不敏感，只会输出小写
 * （真值 A7K9 → 得 a7k9），响应里带 `caseInsensitive: true`。
 * 站点如果区分大小写，直接拿小写去提交必失败。
 *
 * 因此识别方如实上报该标志后，调用方可以按这里的顺序逐个尝试：
 *   原文 → 全大写 → 全小写（去重，纯数字/纯中文只有一种）
 * 变体数量有限（≤3），失败重试成本很低，比重新求解便宜得多。
 */
export function caseVariants(text: string): string[] {
  const out: string[] = [];
  const push = (v: string) => {
    if (v && !out.includes(v)) out.push(v);
  };
  push(text);
  push(text.toUpperCase());
  push(text.toLowerCase());
  return out;
}

/** 该答案是否存在多种大小写写法（没有的话不必重试） */
export function hasCaseVariants(text: string): boolean {
  return caseVariants(text).length > 1;
}

function guessFieldName(form: ParsedForm): string | undefined {
  // 表单只有一个文本类字段时，它八成就是答案框
  const textFields = form.fields.filter((f) => f.type === 'text' || f.type === 'tel' || f.type === 'number' || f.type === 'textarea');
  return textFields.length === 1 ? textFields[0].name : undefined;
}

function attr(tag: string, name: string): string | undefined {
  const re = new RegExp('\\b' + name + '\\s*=\\s*["\']([^"\']*)["\']', 'i');
  const m = re.exec(tag);
  return m?.[1];
}

function absoluteUrl(raw: string, base: string): string | undefined {
  if (!raw) return undefined;
  try {
    return new URL(raw, base).toString();
  } catch {
    return undefined;
  }
}

function decodeEntities(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&nbsp;/g, ' ');
}