/**
 * 把 captcha-kit 的 plan 回放到真实页面（走 CDP Input 域，零依赖）。
 *
 * 坐标映射：
 *   plan 的轨迹坐标在「验证码原图像素」空间；
 *   页面里验证码元素可能被 CSS 拉伸，所以用 anchor.scale = 渲染宽 / 原图宽 做线性换算，
 *   pageX = rect.left + px * scale，pageY = rect.top + py * scale。
 *
 * 拖动类（slide / rotate）以「把手元素」为起点，按轨迹增量移动 —— 站点校验的是相对位移，
 * 直接用绝对页面坐标会差一个把手初始位置，导致"距离对了但校验不过"。
 */

import type { KitPlan } from './client.ts';

/** 最小连接接口：bridge 的 CdpConnection 天然满足。 */
export interface CdpLike {
  send(method: string, params?: Record<string, unknown>, sessionId?: string, timeoutMs?: number): Promise<any>;
}

export interface Anchor {
  /** 把手/转盘/验证码图元素的选择器 */
  selector: string;
  /** 渲染像素 / 原图像素；不填则按元素渲染宽 ÷ plan.raw.originalWidth 自动算 */
  scale?: number;
  /** 原图宽（用于自动算 scale） */
  originalWidth?: number;
}

export interface ReplayReport {
  ok: boolean;
  action: string;
  events: number;
  elapsedMs: number;
  scale: number;
  anchorRect: Rect | null;
  error?: string;
}

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
  cx: number;
  cy: number;
}

export async function replayPlan(conn: CdpLike, plan: KitPlan, anchor: Anchor): Promise<ReplayReport> {
  const started = Date.now();
  let events = 0;
  let scale = anchor.scale ?? 1;
  let anchorRect: Rect | null = null;

  try {
    const step = plan.steps[0];
    if (!step) return { ok: false, action: 'none', events: 0, elapsedMs: 0, scale, anchorRect, error: '空 plan' };

    const needHandle = step.action === 'drag' || step.action === 'rotate';
    anchorRect = await getRect(conn, anchor.selector);
    if (!anchorRect) {
      return { ok: false, action: step.action, events: 0, elapsedMs: Date.now() - started, scale, anchorRect, error: '找不到 anchor 元素: ' + anchor.selector };
    }
    const ow = anchor.originalWidth ?? Number(plan.raw.originalWidth) ?? 0;
    if (anchor.scale === undefined && ow > 0) scale = anchorRect.width / ow;

    if (step.action === 'drag') {
      events = await doDrag(conn, step, anchorRect, scale);
    } else if (step.action === 'rotate') {
      events = await doDrag(conn, step, anchorRect, scale);
    } else if (step.action === 'click_sequence') {
      events = await doClicks(conn, step, anchorRect, scale);
    } else if (step.action === 'type') {
      // 先聚焦 anchor 输入框：Input.insertText 只作用于当前焦点元素，
      // 没焦点时文字被静默丢弃（不报错，输入框仍为空）。
      events = await doType(conn, step, anchor.selector);
    }

    return { ok: true, action: step.action, events, elapsedMs: Date.now() - started, scale, anchorRect };
  } catch (e) {
    return {
      ok: false,
      action: plan.steps[0]?.action ?? '?',
      events,
      elapsedMs: Date.now() - started,
      scale,
      anchorRect,
      error: (e as Error).message,
    };
  }
}

async function doDrag(
  conn: CdpLike,
  step: Extract<KitPlan['steps'][number], { action: 'drag' | 'rotate' }>,
  rect: Rect,
  scale: number,
): Promise<number> {
  const track = step.track ?? [];
  if (track.length === 0) return 0;

  const startX = step.action === 'drag' ? rect.cx : rect.x + (step.center?.px ?? rect.width / 2) * scale;
  const startY = step.action === 'drag' ? rect.cy : rect.y + (step.center?.py ?? rect.height / 2) * scale;

  // 基准点：拖动用 plan.startPoint（原图像素里的把手起点），旋转用轨迹首点。
  // 拿轨迹首点当基准会漏掉第一段位移（captcha-kit 的轨迹首点已是"移动后"的位置）。
  // 基准点要和轨迹坐标系的原点一致：
  //   拖动 → startPoint（轨迹是相对把手的位移）
  //   旋转 → center（轨迹是绕圆心的绝对弧线；用轨迹首点会整体平移一个半径，
  //          路径穿过圆心，页面侧算出的角度只有一半）
  const baseX =
    step.action === 'drag' ? (step.startPoint?.px ?? track[0].x) : (step.center?.px ?? track[0].x);
  const baseY =
    step.action === 'drag' ? (step.startPoint?.py ?? track[0].y) : (step.center?.py ?? track[0].y);
  let prevT = track[0].t;

  await mouse(conn, 'mousePressed', startX, startY, 'left');
  for (const p of track) {
    const x = startX + (p.x - baseX) * scale;
    const y = startY + (p.y - baseY) * scale;
    await mouse(conn, 'mouseMoved', x, y, 'left');
    const dt = Math.max(0, p.t - prevT);
    prevT = p.t;
    if (dt > 0) await sleep(dt);
  }
  await sleep(80 + Math.round(Math.random() * 120)); // 松手前的微停顿
  await mouse(conn, 'mouseReleased', startX + (track[track.length - 1].x - baseX) * scale, startY + (track[track.length - 1].y - baseY) * scale, 'left');
  return track.length + 2;
}

async function doClicks(
  conn: CdpLike,
  step: Extract<KitPlan['steps'][number], { action: 'click_sequence' }>,
  rect: Rect,
  scale: number,
): Promise<number> {
  let n = 0;
  for (const c of step.clicks) {
    const x = rect.x + (c.point.px ?? c.point.nx * rect.width) * scale;
    const y = rect.y + (c.point.py ?? c.point.ny * rect.height) * scale;
    // 先平滑移过去（3 步），再按住-松开
    await mouse(conn, 'mouseMoved', x, y, 'none');
    await sleep(60 + Math.round(Math.random() * 90));
    await mouse(conn, 'mousePressed', x, y, 'left');
    await sleep(c.pressMs ?? 60);
    await mouse(conn, 'mouseReleased', x, y, 'left');
    n += 4;
    await sleep(c.holdMs ?? 80);
  }
  return n;
}

async function doType(
  conn: CdpLike,
  step: Extract<KitPlan['steps'][number], { action: 'type' }>,
  selector: string,
): Promise<number> {
  const delays = step.keystrokeDelayMs ?? [];
  let n = 0;

  // 1) 聚焦并选中输入框内容，确认焦点真的落上去了
  const focusRes = await conn
    .send('Runtime.evaluate', {
      expression: `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return JSON.stringify({ ok: false });
        el.focus();
        if (typeof el.select === 'function') el.select();
        return JSON.stringify({ ok: document.activeElement === el });
      })()`,
      returnByValue: true,
    })
    .catch(() => null);
  n++;
  let focused = false;
  try {
    focused = JSON.parse(String(focusRes?.result?.value ?? '{}')).ok === true;
  } catch {
    focused = false;
  }
  if (!focused) throw new Error('无法聚焦输入框: ' + selector + '（type 动作会静默丢字，已中止）');

  // 2) 逐字输入并按 keystrokeDelayMs 节流
  const chars = Array.from(step.text);
  for (let i = 0; i < chars.length; i++) {
    await conn.send('Input.insertText', { text: chars[i] });
    n++;
    const d = delays[i] ?? 0;
    if (d > 0) await sleep(d);
  }
  return n;
}

async function mouse(
  conn: CdpLike,
  type: 'mousePressed' | 'mouseMoved' | 'mouseReleased',
  x: number,
  y: number,
  button: 'left' | 'none',
): Promise<void> {
  const params: Record<string, unknown> = {
    type,
    x: Math.round(x * 100) / 100,
    y: Math.round(y * 100) / 100,
    button,
  };
  if (type !== 'mouseMoved') {
    params.buttons = button === 'left' ? 1 : 0;
    params.clickCount = type === 'mousePressed' ? 1 : 1;
  }
  await conn.send('Input.dispatchMouseEvent', params);
}

async function getRect(conn: CdpLike, selector: string): Promise<Rect | null> {
  const expr = `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left, y: r.top, width: r.width, height: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
  })()`;
  const res = await conn.send('Runtime.evaluate', {
    expression: expr,
    returnByValue: true,
    awaitPromise: true,
  }).catch(() => null);
  return (res?.result?.value ?? null) as Rect | null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * 生成「验证码图内 element 截图」的注入脚本，用于 canvas 绘制的验证码。
 * 见 page-captcha.ts 的 buildElementCaptureScript。
 */
export { buildElementCaptureScript } from './page-captcha.ts';
