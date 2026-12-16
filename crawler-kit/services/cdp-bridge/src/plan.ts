/**
 * 回放引擎（bridge 侧）：把 captcha-kit 的 plan 翻成 CDP Input 事件。
 * 逻辑与 src/challenge/kit/apply.ts 同源，这里只做 bridge 需要的类型收窄，
 * 避免 bridge 服务 import 主包（主包依赖较多的 config/obs 模块）。
 */

export interface Coord {
  nx: number;
  ny: number;
  px?: number;
  py?: number;
}

export type PlanStep =
  | { action: 'drag'; startPoint: Coord; track: Array<{ x: number; y: number; t: number }>; totalDx: number; durationMs: number; targetPoint: Coord; confidence: number }
  | { action: 'click_sequence'; clicks: Array<{ point: Coord; holdMs: number; pressMs: number; label?: string }>; track?: Array<{ x: number; y: number; t: number }>; confidence: number }
  | { action: 'rotate'; angle: number; direction: 'clockwise' | 'counter_clockwise'; track?: Array<{ x: number; y: number; t: number }>; center?: Coord; radius?: number; dragDistance: number; confidence: number }
  | { action: 'type'; text: string; perChar?: Array<{ ch: string; confidence: number }>; confidence: number; keystrokeDelayMs?: number[] };

export interface KitPlanLike {
  kind: string;
  steps: PlanStep[];
  confidence: number;
  raw: Record<string, unknown>;
}

export interface CdpLike {
  send(method: string, params?: Record<string, unknown>, sessionId?: string, timeoutMs?: number): Promise<any>;
}

export interface Anchor {
  selector: string;
  scale?: number;
  originalWidth?: number;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
  cx: number;
  cy: number;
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

export async function replayPlan(conn: CdpLike, plan: KitPlanLike, anchor: Anchor): Promise<ReplayReport> {
  const started = Date.now();
  let events = 0;
  let scale = anchor.scale ?? 1;
  let anchorRect: Rect | null = null;

  try {
    const step = plan.steps[0];
    if (!step) return { ok: false, action: 'none', events: 0, elapsedMs: 0, scale, anchorRect, error: '空 plan' };

    anchorRect = await getRect(conn, anchor.selector);
    if (!anchorRect) {
      return { ok: false, action: step.action, events: 0, elapsedMs: Date.now() - started, scale, anchorRect, error: '找不到 anchor 元素: ' + anchor.selector };
    }
    const ow = anchor.originalWidth ?? Number((plan.raw as any)?.originalWidth) ?? 0;
    if (anchor.scale === undefined && ow > 0) scale = anchorRect.width / ow;

    if (step.action === 'drag' || step.action === 'rotate') {
      events = await doDrag(conn, step, anchorRect, scale);
    } else if (step.action === 'click_sequence') {
      events = await doClicks(conn, step, anchorRect, scale);
    } else if (step.action === 'type') {
      // 必须先聚焦 anchor 输入框：Input.insertText 只作用于当前焦点元素，
      // 没有焦点时文字会被静默丢弃（不报错，但输入框仍是空的）。
      events = await doType(conn, step, anchor.selector);
    }
    return { ok: true, action: step.action, events, elapsedMs: Date.now() - started, scale, anchorRect };
  } catch (e) {
    return { ok: false, action: plan.steps[0]?.action ?? '?', events, elapsedMs: Date.now() - started, scale, anchorRect, error: (e as Error).message };
  }
}

async function doDrag(
  conn: CdpLike,
  step: Extract<PlanStep, { action: 'drag' | 'rotate' }>,
  rect: Rect,
  scale: number,
): Promise<number> {
  const track = step.track ?? [];
  if (track.length === 0) return 0;

  const startX = step.action === 'drag' ? rect.cx : rect.x + (step.center?.px ?? rect.width / 2) * scale;
  const startY = step.action === 'drag' ? rect.cy : rect.y + (step.center?.py ?? rect.height / 2) * scale;

  // 基准点必须与「轨迹所在坐标系的原点」一致，两种情况不同：
  //   拖动：轨迹是相对把手起点的位移 → 基准用 plan.startPoint
  //         （用轨迹首点会漏掉第一帧 dx，表现为拖不到缺口）
  //   旋转：轨迹是绕转盘圆心的绝对弧线 → 基准必须用 plan.center（圆心）
  //         （用轨迹首点会把整条弧线平移一个半径，实测路径直接穿过圆心，
  //           页面侧算出的角度只有一半，见 move/skip 计数）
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
  await sleep(80 + Math.round(Math.random() * 120));
  const last = track[track.length - 1];
  await mouse(conn, 'mouseReleased', startX + (last.x - baseX) * scale, startY + (last.y - baseY) * scale, 'left');
  return track.length + 2;
}

async function doClicks(
  conn: CdpLike,
  step: Extract<PlanStep, { action: 'click_sequence' }>,
  rect: Rect,
  scale: number,
): Promise<number> {
  let n = 0;
  for (const c of step.clicks) {
    const x = rect.x + (c.point.px ?? c.point.nx * rect.width) * scale;
    const y = rect.y + (c.point.py ?? c.point.ny * rect.height) * scale;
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

async function doType(conn: CdpLike, step: Extract<PlanStep, { action: 'type' }>, selector: string): Promise<number> {
  const delays = step.keystrokeDelayMs ?? [];
  let n = 0;

  // 1) 聚焦目标输入框，并确认它真的拿到焦点
  const focusRes = await conn
    .send('Runtime.evaluate', {
      expression: `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return JSON.stringify({ ok: false, reason: 'not found' });
        el.focus();
        if (typeof el.select === 'function') el.select();
        return JSON.stringify({ ok: document.activeElement === el, tag: el.tagName });
      })()`,
      returnByValue: true,
    })
    .catch(() => null);
  n++;
  let focused = true;
  try {
    const parsed = JSON.parse(String(focusRes?.result?.value ?? '{}'));
    focused = parsed.ok === true;
  } catch {
    focused = false;
  }
  if (!focused) {
    throw new Error('无法聚焦输入框: ' + selector + '（type 动作会静默丢字，已中止）');
  }

  // 2) 逐字输入并按 keystrokeDelayMs 节流，行为更像人手
  const chars = Array.from(step.text);
  for (let i = 0; i < chars.length; i++) {
    await conn.send('Input.insertText', { text: chars[i] });
    n++;
    const d = delays[i] ?? 0;
    if (d > 0) await sleep(d);
  }
  return n;
}

async function mouse(conn: CdpLike, type: 'mousePressed' | 'mouseMoved' | 'mouseReleased', x: number, y: number, button: 'left' | 'none'): Promise<void> {
  const params: Record<string, unknown> = {
    type,
    x: Math.round(x * 100) / 100,
    y: Math.round(y * 100) / 100,
    button,
  };
  if (type !== 'mouseMoved') {
    params.buttons = button === 'left' ? 1 : 0;
    params.clickCount = 1;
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
  const res = await conn.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }).catch(() => null);
  return (res?.result?.value ?? null) as Rect | null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
