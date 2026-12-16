/**
 * 元素截图（canvas 绘制型验证码的取素材通道）。
 *
 * 为什么需要单独一条：
 *   canvas 画的验证码在 DOM 里没有 <img>、没有 data URI、没有 background-image，
 *   `page-captcha` 只能如实返回 needsScreenshot=true。这时唯一能拿到素材的办法
 *   是让浏览器把这块区域画出来。
 *
 * 两种取法，优先第二种：
 *   1. `Page.captureScreenshot` + clip：截整个 viewport 再按元素矩形裁。
 *      受 devicePixelRatio、滚动位置、元素被遮挡影响。
 *   2. 页面内 canvas.toDataURL：元素本身就是 canvas 时最准，无缩放误差、不受遮挡影响。
 *      非 canvas 元素（如 div 背景里画的）退回方案 1。
 */
import { listTargets, CdpConnection } from './cdp.ts';

export interface CaptureInput {
  /** 要截的元素选择器 */
  selector: string;
  /** 截图最大边长；超过则按比例缩小，减少传输量（验证码不需要原尺寸） */
  maxSide?: number;
  /** 等待元素出现的超时 */
  timeoutMs?: number;
}

export interface CaptureOutput {
  ok: boolean;
  /** PNG base64（不带 data: 前缀） */
  data?: string;
  width?: number;
  height?: number;
  /** canvas 直取 还是 clip 截图 */
  method?: 'canvas-toDataURL' | 'clip';
  rect?: { x: number; y: number; width: number; height: number };
  error?: string;
}

/** 页面内执行：canvas 直取，拿不到就返回 null 让上层退回 clip */
const CANVAS_SCRIPT = (selector: string, maxSide: number) => `(() => {
  const el = document.querySelector(${JSON.stringify(selector)});
  if (!el) return JSON.stringify({ error: 'selector not found: ' + ${JSON.stringify(selector)} });
  const r = el.getBoundingClientRect();
  const rect = { x: r.left, y: r.top, width: r.width, height: r.height };

  // 情况 1：元素本身是 canvas
  let canvas = null;
  if (el.tagName === 'CANVAS') canvas = el;
  // 情况 2：元素内部有 canvas（容器 div 包着 canvas 很常见）
  if (!canvas) canvas = el.querySelector && el.querySelector('canvas');

  if (!canvas) return JSON.stringify({ rect, data: null });

  const w = canvas.width, h = canvas.height;
  const longest = Math.max(w, h);
  if (${maxSide} > 0 && longest > ${maxSide}) {
    // 缩放一份再导出：验证码识别不需要原尺寸，缩小能省传输也够用
    const k = ${maxSide} / longest;
    const tmp = document.createElement('canvas');
    tmp.width = Math.max(1, Math.round(w * k));
    tmp.height = Math.max(1, Math.round(h * k));
    tmp.getContext('2d').drawImage(canvas, 0, 0, tmp.width, tmp.height);
    const out = tmp.toDataURL('image/png');
    return JSON.stringify({ rect, data: out.slice(out.indexOf(',') + 1), width: tmp.width, height: tmp.height });
  }
  const out = canvas.toDataURL('image/png');
  return JSON.stringify({ rect, data: out.slice(out.indexOf(',') + 1), width: w, height: h });
})()`;

export async function captureElement(endpoint: string, input: CaptureInput): Promise<CaptureOutput> {
  if (!input.selector) return { ok: false, error: 'selector 必填' };
  const targets = await listTargets(endpoint);
  const page = targets.find((t) => t.type === 'page');
  if (!page) return { ok: false, error: 'no page target available' };

  const conn = await CdpConnection.connect(page.webSocketDebuggerUrl, 10_000);
  try {
    await conn.send('Runtime.enable');
    await conn.send('Page.enable');

    // 等元素出现（canvas 常常是渲染后才插入 DOM）
    const deadline = Date.now() + (input.timeoutMs ?? 8000);
    let present = false;
    while (Date.now() < deadline) {
      const r = await conn
        .send('Runtime.evaluate', {
          expression: `String(!!document.querySelector(${JSON.stringify(input.selector)}))`,
          returnByValue: true,
        })
        .catch(() => null);
      if (String(r?.result?.value) === 'true') {
        present = true;
        break;
      }
      await new Promise((res) => setTimeout(res, 120));
    }
    if (!present) return { ok: false, error: '元素未出现: ' + input.selector };

    // 方案 2：canvas 直取
    const ev = await conn
      .send('Runtime.evaluate', {
        expression: CANVAS_SCRIPT(input.selector, input.maxSide ?? 0),
        returnByValue: true,
        awaitPromise: true,
      })
      .catch(() => null);
    let parsed: any = null;
    try {
      parsed = JSON.parse(String(ev?.result?.value ?? '{}'));
    } catch {
      parsed = null;
    }
    if (parsed?.error) return { ok: false, error: parsed.error };
    if (parsed?.data) {
      return {
        ok: true,
        data: String(parsed.data),
        width: Number(parsed.width) || undefined,
        height: Number(parsed.height) || undefined,
        rect: parsed.rect,
        method: 'canvas-toDataURL',
      };
    }

    // 方案 1：clip 截图
    const rect = parsed?.rect;
    if (!rect || !(rect.width > 0) || !(rect.height > 0)) {
      return { ok: false, error: '元素尺寸为 0，无法截图' };
    }
    const shot = await conn.send('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: true,
      clip: { x: rect.x, y: rect.y, width: rect.width, height: rect.height, scale: 1 },
    });
    if (!shot?.data) return { ok: false, error: 'captureScreenshot 未返回数据' };
    return {
      ok: true,
      data: String(shot.data),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      rect,
      method: 'clip',
    };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  } finally {
    await conn.close();
  }
}
