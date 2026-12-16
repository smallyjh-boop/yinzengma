/**
 * 从挑战页 HTML 里定位验证码素材（背景/拼图块/待识别图），并取回 base64。
 *
 * 取图必须走「触发这次挑战的同一个身份槽」——同一 Cookie / UA / 代理 / 指纹。
 * 验证码图和挑战 token 是绑在同一会话上的，换一个出口去拉图，解出来也过不了校验。
 * 所以这里不自己发请求，而是接收一个注入的 fetcher（由 executor 用当前 slot 提供）。
 *
 * 支持的素材形态：
 *   1. data: URI 内联 —— 直接解码
 *   2. <img src="..."> / <img data-src> —— 按选择器或关键字猜
 *   3. background-image: url(...) —— 从内联样式或 <style> 里抓
 *   4. canvas 绘制 —— HTML 里没有图，只能走截图（返回 needsScreenshot，调用方决定截哪个区域）
 *
 * kind 未知时按页面关键字推断；策略里显式给了选择器则优先用策略的。
 */

import type { KitKind } from './client.ts';

export interface CaptchaAssets {
  kind: KitKind;
  /** 主图 base64（image_text / click / rotate / slide 的背景） */
  primary?: string;
  /** 辅图 base64（slide 的拼图块） */
  aux?: string;
  /** 疑似题目文字（点选题的「请依次点击：天 安」） */
  question?: string;
  /** 无法从 DOM 拿到图，需要调用方用 CDP 截图 */
  needsScreenshot: boolean;
  /** needsScreenshot 时建议截哪个元素（canvas 选择器） */
  canvasSelector?: string;
  /** 各素材的原始 URL（调试/审计用） */
  sources: Record<string, string>;
  /** 猜测依据（调试用） */
  notes: string[];
}

export type ImageFetcher = (url: string, referer: string) => Promise<string | undefined>;

export interface ExtractOptions {
  url: string;
  /** 策略显式指定的选择器（可选）：{ bg?: string; piece?: string; primary?: string; question?: string } */
  selectors?: { bg?: string; piece?: string; primary?: string; question?: string };
  /** kind 强制指定，跳过推断 */
  kind?: KitKind;
  /** 超时（拉图用） */
  timeoutMs?: number;
}

/** 页面里所有可能的验证码 <img>，按"像验证码"的程度排序。 */
const KIND_HINTS: Array<{ kind: KitKind; re: RegExp }> = [
  { kind: 'slide_gap', re: /(slide|puzzle|jigsaw|gap|drag|huakuai|滑块|拼图)/i },
  { kind: 'rotate', re: /(rotate|spin|disc|disk|turn|xuanzhuan|旋转|转盘)/i },
  { kind: 'click_text', re: /(click|point|dianji|点选|点击)/i },
  { kind: 'icon_select', re: /(icon|select|iconfont|图标)/i },
  { kind: 'image_text', re: /(captcha|verify|code|yzm|yanzhengma|验证码|图片码)/i },
];

/** 明显不是验证码的图，提前排除，避免抓到 logo/头像。 */
const NEGATIVE = /(logo|favicon|avatar|icon[-_]?font|sprite|banner|\.svg($|\?))/i;

export async function extractCaptchaAssets(
  html: string,
  fetcher: ImageFetcher,
  opts: ExtractOptions,
): Promise<CaptchaAssets> {
  const notes: string[] = [];
  const sources: Record<string, string> = {};
  const base = opts.url;

  // 1) 先把候选图收齐 —— 题型推断要用到"有几张图"
  const imgs = collectImageUrls(html, base, notes).filter((c) => !NEGATIVE.test(c.hint));

  // 2) kind 判定
  const kind = opts.kind ?? inferKind(html, opts.selectors, imgs, notes);

  // 3) 题目文字（点选类）
  const question = opts.selectors?.question
    ? firstText(html, opts.selectors.question)
    : guessQuestion(html);

  // 4) 选择器优先
  let bgUrl = opts.selectors?.bg ?? opts.selectors?.primary;
  let pieceUrl = opts.selectors?.piece;

  // 5) 从 DOM 猜 —— 只按「标签属性/类名」匹配关键字。
  //    绝不能拿 URL 本体做关键字匹配：data: URI 的 base64 里随机出现 bg/cut/back 太常见，
  //    会把远景图和拼图块判成同一张（踩过：两图相同导致距离恒为 0）。
  if (!bgUrl) {
    if (kind === 'slide_gap') {
      bgUrl = imgs.find((c) => /(bg|background|back|large|big|main|canvas)/i.test(c.hint))?.url ?? imgs[0]?.url;
      pieceUrl = pieceUrl
        ?? imgs.find((c) => c.url !== bgUrl && /(piece|block|patch|small|jigsaw|slider|cut|puzzle)/i.test(c.hint))?.url
        ?? imgs.find((c) => c.url !== bgUrl)?.url;
    } else {
      bgUrl = imgs[0]?.url;
    }
    if (bgUrl) sources.bg = bgUrl;
    if (pieceUrl) sources.piece = pieceUrl;
  }

  // 6) 取图
  const primary = bgUrl ? await toBase64(bgUrl, base, fetcher, notes) : undefined;
  const aux = pieceUrl ? await toBase64(pieceUrl, base, fetcher, notes) : undefined;

  if (!primary && !aux) {
    // canvas 绘制型：DOM 里没有图，只能让浏览器画出来。
    // 这里同时给出建议选择器，调用方拿去调 bridge 的 /ck/capture 即可。
    const canvasSel = pickCanvasSelector(html, opts.selectors);
    notes.push(
      canvasSel
        ? 'DOM 中未找到位图素材；页面含 canvas（' + canvasSel + '），需截图兜底'
        : 'DOM 中未找到位图素材（canvas 绘制或图在 iframe/外层），需截图兜底',
    );
    return { kind, needsScreenshot: true, canvasSelector: canvasSel, sources, question, notes };
  }

  return { kind, primary, aux, question, needsScreenshot: false, sources, notes };
}

/**
 * 挑一个最像验证码容器的 canvas 选择器。
 *
 * 纯 DOM 文本分析，不需要浏览器：优先带 class/id 里像验证码的那个，
 * 找不到就用页面里第一个 canvas。
 */
export function pickCanvasSelector(
  html: string,
  selectors?: ExtractOptions['selectors'],
): string | undefined {
  const explicit = selectors?.primary ?? selectors?.bg;
  if (explicit) return explicit;

  const tags = [...html.matchAll(/<canvas\b[^>]*>/gi)].map((m) => m[0]);
  if (tags.length === 0) return undefined;

  // 带验证码语义的优先
  const hinted = tags.find((t) => /(captcha|verify|code|yzm|slide|rotate|puzzle)/i.test(t));
  const tag = hinted ?? tags[0];

  const id = /\bid\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
  if (id) return '#' + id;
  const cls = /\bclass\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
  if (cls) return '.' + cls.trim().split(/\s+/)[0];
  return 'canvas';
}

function inferKind(
  html: string,
  selectors: ExtractOptions['selectors'],
  imgs: ImgCandidate[],
  notes: string[],
): KitKind {
  // 显式选择器里带关键字最可信
  if (selectors) {
    for (const { kind, re } of KIND_HINTS) {
      if (Object.values(selectors).some((s) => s && re.test(s))) {
        notes.push('kind=' + kind + ' 由策略选择器命中');
        return kind;
      }
    }
  }

  // 只拿「标记与资源」判断题型，不拿 <style>/<script> 内容：
  // 真实站点常把整套验证码组件的 CSS 都打包进页面（`.slider-handle` 等），
  // 拿全文匹配会让「canvas 文字码」被判成滑块题（实测踩到）。
  const markup = html
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ');
  const hay = markup + ' ' + imgs.map((c) => c.url).join(' ');

  // 先认「具体题型」关键字；image_text 是泛化词（captcha/verify 到处都是），放最后
  for (const { kind, re } of KIND_HINTS) {
    if (kind === 'image_text') continue;
    if (re.test(hay)) {
      notes.push('kind=' + kind + ' 由页面/资源关键字命中');
      return kind;
    }
  }

  // 兜底判别：同源两张图 + 有把手/轨道痕迹 ⇒ 滑块题（bg + piece 是滑块的结构特征）
  const hasHandle = /(slider|handle|track|drag-?btn|dragbtn|slider-btn)/i.test(html);
  const sameOriginPair = imgs.length >= 2 && imgs[0].origin && imgs[0].origin === imgs[1].origin;
  if (imgs.length >= 2 && (hasHandle || sameOriginPair)) {
    notes.push('kind=slide_gap 由「两张同源图 + 把手/轨道」推断');
    return 'slide_gap';
  }

  if (KIND_HINTS.find((k) => k.kind === 'image_text')!.re.test(hay)) {
    notes.push('kind=image_text 由 captcha/verify 类关键字命中');
    return 'image_text';
  }

  notes.push('kind 未知，默认按 image_text 处理');
  return 'image_text';
}

function guessQuestion(html: string): string | undefined {
  // 「请依次点击：天 安」「请点击图中所有的 X」
  const m = /(?:请|按)[^<]{0,12}(?:依次|按顺序)?(?:点击|选出|选择)[：:为]?\s*([^<]{1,40})</i.exec(html);
  return m ? m[1].trim().replace(/\s+/g, ' ') : undefined;
}

function firstText(html: string, selector: string): string | undefined {
  // 极简：只支持 .class / #id 的内层文本抽取，够用（复杂选择器交给 CDP evaluate）
  const tag = selector.startsWith('#') ? 'id' : 'class';
  const needle = selector.replace(/^[.#]/, '');
  const re = new RegExp('<[a-z]+[^>]*' + tag + '=["\']' + escapeRe(needle) + '["\'][^>]*>([\\s\\S]{0,200}?)</', 'i');
  const m = re.exec(html);
  return m ? stripTags(m[1]).trim() || undefined : undefined;
}

function stripTags(s: string): string {
  return s.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

interface ImgCandidate {
  url: string;
  /** 可判别上下文：class + id + alt + alt + (http 资源的路径)；data: URI 只用标签属性 */
  hint: string;
  score: number;
  origin: string;
}

function imgHint(tag: string, url: string): string {
  const cls = attr(tag, 'class') ?? '';
  const id = attr(tag, 'id') ?? '';
  const alt = attr(tag, 'alt') ?? '';
  const dataRole = attr(tag, 'data-role') ?? '';
  const path = url.startsWith('data:') ? '' : url;
  return (cls + ' ' + id + ' ' + alt + ' ' + dataRole + ' ' + path).toLowerCase();
}

/** 收集页面里所有可能的验证码图 URL（img src / data-src / background-image / <source>），补全成绝对地址。 */
function collectImageUrls(html: string, base: string, notes: string[]): ImgCandidate[] {
  const out: ImgCandidate[] = [];
  const seen = new Set<string>();
  // data URI 同一张图会被 <img src> 和下面的 base64 扫描各命中一次，按"图像体"去重
  const seenBody = new Set<string>();
  const bodyKey = (url: string): string | undefined => {
    if (!url.startsWith('data:')) return undefined;
    const body = url.slice(url.indexOf(',') + 1);
    return body.length + ':' + body.slice(0, 48) + ':' + body.slice(-24);
  };
  const push = (raw: string | undefined, hintTag?: string) => {
    if (!raw) return;
    const abs = absoluteUrl(raw, base);
    if (!abs || seen.has(abs)) return;
    seen.add(abs);
    const key = bodyKey(abs);
    if (key) {
      if (seenBody.has(key)) return;
      seenBody.add(key);
    }
    const hint = imgHint(hintTag ?? '', abs);
    out.push({ url: abs, hint, score: scoreUrl(hint, abs), origin: originOf(abs) });
  };

  // <img ... src|data-src|data-original>
  const imgRe = /<img\b[^>]*>/gi;
  for (const tag of html.matchAll(imgRe)) {
    const t = tag[0];
    push(attr(t, 'data-src') ?? attr(t, 'data-original') ?? attr(t, 'src'), t);
  }
  // background-image: url("...")
  for (const m of html.matchAll(/background(?:-image)?\s*:\s*url\(\s*["']?([^"')]+)["']?\s*\)/gi)) {
    push(m[1], m[0]);
  }
  // JS 里常见的 base64 直接内联（data:image/...;base64,....）
  for (const m of html.matchAll(/data:image\/(png|jpeg|jpg|gif|bmp);base64,([A-Za-z0-9+/=]{200,})/g)) {
    push('data:image/' + m[1] + ';base64,' + m[2]);
  }

  out.sort((a, b) => b.score - a.score);
  notes.push('候选图 ' + out.length + ' 张 [' + out.map((c) => (c.origin === 'data:' ? 'inline:' + c.url.length : c.url.slice(0, 40))).join(' | ') + ']');
  return out;
}

function attr(tag: string, name: string): string | undefined {
  const re = new RegExp('\\b' + name + '\\s*=\\s*["\']([^"\']+)["\']', 'i');
  const m = re.exec(tag);
  return m?.[1];
}

function scoreUrl(hint: string, url: string): number {
  let s = 0;
  const h = hint + ' ' + (url.startsWith('data:') ? '' : url.toLowerCase());
  if (KIND_HINTS.some((k) => k.re.test(h))) s += 4;
  if (/(captcha|verify|yzm|code|slide|puzzle|gap|rotate|click)/i.test(h)) s += 3;
  if (url.startsWith('data:')) s += 5;
  if (url.length > 120 && !url.startsWith('data:')) s += 1; // 长路径常是动态生成图
  return s;
}

function absoluteUrl(raw: string, base: string): string | undefined {
  if (raw.startsWith('data:')) return raw;
  try {
    return new URL(raw, base).toString();
  } catch {
    return undefined;
  }
}

function originOf(url: string): string {
  if (url.startsWith('data:')) return 'data:';
  try {
    const u = new URL(url);
    // 同一站点路径下取 origin+首层路径，用来判断"两张图同一接口出的"
    return u.origin + '/' + (u.pathname.split('/').filter(Boolean)[0] ?? '');
  } catch {
    return '';
  }
}

async function toBase64(url: string, base: string, fetcher: ImageFetcher, notes: string[]): Promise<string | undefined> {
  try {
    const b64 = await fetcher(url, base);
    if (!b64) return undefined;
    if (b64.startsWith('data:')) {
      const comma = b64.indexOf(',');
      return b64.slice(comma + 1);
    }
    return b64;
  } catch (e) {
    notes.push('拉图失败 ' + url.slice(0, 80) + ': ' + (e as Error).message);
    return undefined;
  }
}

/**
 * 在浏览器里就地裁图（返回 base64，不带 data: 前缀）。
 * 用于 canvas 绘制的验证码：拿到元素矩形后，在页面内用 <canvas> 把该区域画出来导出 PNG。
 * 由 bridge 侧注入执行，见 services/cdp-bridge/src/solve.ts。
 */
export function buildElementCaptureScript(selector: string): string {
  return `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return JSON.stringify({ error: 'selector not found: ' + ${JSON.stringify(selector)} });
    const r = el.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(r.width * dpr));
    c.height = Math.max(1, Math.round(r.height * dpr));
    const ctx = c.getContext('2d');
    // element 本身若已是 canvas/img，直接画；否则截 viewport 后裁
    let src = el;
    if (!(el instanceof HTMLCanvasElement) && !(el instanceof HTMLImageElement)) {
      // 兜底：html2canvas 不在依赖里，退回 element 自带的背景渲染
      return JSON.stringify({ error: 'unsupported element type for in-page capture', rect: { x: r.x, y: r.y, width: r.width, height: r.height } });
    }
    ctx.drawImage(src, 0, 0, c.width, c.height);
    const out = c.toDataURL('image/png');
    return JSON.stringify({ data: out.slice(out.indexOf(',') + 1), rect: { x: r.x, y: r.y, width: r.width, height: r.height }, dpr });
  })()`;
}