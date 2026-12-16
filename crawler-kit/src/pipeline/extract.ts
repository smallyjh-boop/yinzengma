/** 三级解析：P0 静态选择器 / P1 结构化(JSON-LD, __NEXT_DATA__) / P2 JS 表达式。 */
import type { ExtractRule } from '../core/types.ts';

export interface ExtractContext {
  html: string;
  url: string;
  xhr: Array<{ url: string; status: number; json?: unknown; text?: string }>;
  jsRunner?: (expr: string, ctx: ExtractContext) => unknown;
}

export function runExtractors(rules: ExtractRule[], ctx: ExtractContext): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const rule of rules) {
    let value: unknown;
    try {
      value = runOne(rule, ctx);
    } catch (e) {
      value = undefined;
    }
    if (value === undefined || value === null || value === '') {
      if (rule.required) out[rule.name] = undefined;
      continue;
    }
    out[rule.name] = applyTransform(value, rule.transform ?? []);
  }
  return out;
}

export function runOne(rule: ExtractRule, ctx: ExtractContext): unknown {
  const k = rule.kind;
  switch (k.type) {
    case 'css':
      return selectAll(ctx.html, k.expr)[0];
    case 'xpath':
      return evalXPath(ctx.html, k.expr)[0];
    case 'regex':
      return runRegex(k.expr, ctx.html);
    case 'jsonpath':
      return runJsonPath(k.expr, pickJsonSource(ctx));
    case 'js':
      return ctx.jsRunner ? ctx.jsRunner(k.expr, ctx) : undefined;
    default:
      return undefined;
  }
}

function pickJsonSource(ctx: ExtractContext): unknown {
  // P0：响应体本身是 JSON（API 接口最常见）——优先，且最准
  const raw = ctx.html.trim();
  if (raw.startsWith('{') || raw.startsWith('[')) {
    try {
      return JSON.parse(raw);
    } catch {
      /* fallthrough */
    }
  }
  // P1：拦截到的 XHR/Fetch JSON
  if (ctx.xhr.length > 0) {
    const withJson = [...ctx.xhr].reverse().find((x) => x.json !== undefined);
    if (withJson) return withJson.json;
  }
  // P2：SSR 数据直出
  const nextData = /<script[^>]+id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i.exec(ctx.html);
  if (nextData) {
    try {
      return JSON.parse(nextData[1]);
    } catch {
      /* ignore */
    }
  }
  const ld = /<script[^>]+type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/i.exec(ctx.html);
  if (ld) {
    try {
      return JSON.parse(ld[1]);
    } catch {
      /* ignore */
    }
  }
  return {};
}

export function runRegex(expr: string, text: string): string | undefined {
  const m = new RegExp(expr, 's').exec(text);
  if (!m) return undefined;
  return m[1] ?? m[0];
}

/** 极简 CSS 选择器：支持 tag / #id / .class / [attr] / [attr=val] / 后代空格 / tag.class 组合。 */
export function selectAll(html: string, selector: string): string[] {
  const parts = selector.trim().split(/\s+/);
  const last = parts[parts.length - 1];
  const { tag, id, classes, attrs } = parseSimple(last);

  const results: string[] = [];
  const tagRe = tag ? tag : '[a-zA-Z][a-zA-Z0-9-]*';
  const re = new RegExp('<' + tagRe + '\\b([^>]*)>([\\s\\S]*?)<\\/' + tagRe + '>', 'gi');
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    const attrsRaw = m[1];
    if (id && !new RegExp('id\\s*=\\s*["\']' + escapeRe(id) + '["\']', 'i').test(attrsRaw)) continue;
    if (classes.length > 0) {
      const classAttr = /class\s*=\s*["']([^"']*)["']/i.exec(attrsRaw)?.[1] ?? '';
      const list = classAttr.split(/\s+/);
      if (!classes.every((c) => list.includes(c))) continue;
    }
    if (attrs.length > 0) {
      let ok = true;
      for (const a of attrs) {
        if (a.value === undefined) {
          if (!new RegExp('\\b' + escapeRe(a.name) + '\\s*=', 'i').test(attrsRaw)) ok = false;
        } else if (!new RegExp(escapeRe(a.name) + '\\s*=\\s*["\']' + escapeRe(a.value) + '["\']', 'i').test(attrsRaw)) {
          ok = false;
        }
      }
      if (!ok) continue;
    }
    if (parts.length > 1) {
      const before = html.slice(0, m.index);
      const parentOk = parts.slice(0, -1).some((p) => selectAll(before, p).length > 0);
      if (!parentOk) continue;
    }
    results.push(stripTags(m[2]).trim().replace(/\s+/g, ' '));
  }
  return results;
}

function parseSimple(sel: string): { tag?: string; id?: string; classes: string[]; attrs: Array<{ name: string; value?: string }> } {
  const attrs: Array<{ name: string; value?: string }> = [];
  let rest = sel.replace(/\[([^\]]+)\]/g, (_m, inner) => {
    const eq = inner.indexOf('=');
    if (eq < 0) attrs.push({ name: inner.trim() });
    else attrs.push({ name: inner.slice(0, eq).trim(), value: inner.slice(eq + 1).trim().replace(/^["']|["']$/g, '') });
    return '';
  });
  const id = /#([\w-]+)/.exec(rest)?.[1];
  rest = rest.replace(/#[\w-]+/g, '');
  const classes = [...rest.matchAll(/\.([\w-]+)/g)].map((m) => m[1]);
  rest = rest.replace(/\.[\w-]+/g, '');
  const tag = /^[a-zA-Z][\w-]*/.exec(rest)?.[0];
  return { tag, id, classes, attrs };
}

function stripTags(s: string): string {
  return s.replace(/<[^>]+>/g, ' ');
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 极简 XPath：支持 //tag[@attr='v'] 与 //tag/text() 的常见子集。 */
export function evalXPath(html: string, expr: string): string[] {
  const m = /^\/\/([\w-]+)(?:\[@([\w-]+)=["']([^"']+)["']\])?(?:\/text\(\))?$/.exec(expr.trim());
  if (!m) return [];
  const [, tag, attr, val] = m;
  const re = new RegExp('<' + tag + '\\b([^>]*)>([\\s\\S]*?)<\\/' + tag + '>', 'gi');
  const out: string[] = [];
  let mm: RegExpExecArray | null;
  while ((mm = re.exec(html))) {
    if (attr && !new RegExp(attr + '\\s*=\\s*["\']' + escapeRe(val) + '["\']', 'i').test(mm[1])) continue;
    out.push(stripTags(mm[2]).trim().replace(/\s+/g, ' '));
  }
  return out;
}

/** 极简 JSONPath：$.a.b[0].c / $.a[*].b */
export function runJsonPath(expr: string, data: unknown): unknown {
  const path = expr.replace(/^\$/, '').replace(/^\./, '');
  if (!path) return data;
  const tokens = path.match(/[^.[\]]+|\[\d+\]|\[\*\]/g) ?? [];
  let cur: any = data;
  for (const tk of tokens) {
    if (cur === undefined || cur === null) return undefined;
    if (tk === '[*]') continue;
    const idx = /^\[(\d+)\]$/.exec(tk);
    if (idx) {
      cur = Array.isArray(cur) ? cur[Number(idx[1])] : undefined;
    } else {
      cur = cur[tk];
    }
  }
  return cur;
}

export function applyTransform(value: unknown, transforms: string[]): unknown {
  let v = value;
  for (const t of transforms) {
    const [name, ...arg] = t.split(':');
    switch (name) {
      case 'trim':
        v = typeof v === 'string' ? v.trim() : v;
        break;
      case 'number': {
        if (typeof v === 'number') break;
        const s = String(v ?? '').replace(/[^\d.\-]/g, '');
        v = s === '' ? undefined : Number(s);
        break;
      }
      case 'int':
        v = Math.trunc(Number(String(v).replace(/[^\d.\-]/g, '')));
        break;
      case 'lower':
        v = typeof v === 'string' ? v.toLowerCase() : v;
        break;
      case 'upper':
        v = typeof v === 'string' ? v.toUpperCase() : v;
        break;
      case 'split': {
        const sep = arg[0] ?? ',';
        v = typeof v === 'string' ? v.split(sep) : v;
        break;
      }
      case 'join': {
        const sep = arg[0] ?? ',';
        v = Array.isArray(v) ? v.join(sep) : v;
        break;
      }
      case 'default':
        if (v === undefined || v === null || v === '') v = arg.join(':');
        break;
      default:
        break;
    }
  }
  return v;
}
