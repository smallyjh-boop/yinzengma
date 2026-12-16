/**
 * 回放引擎单测：不依赖真实浏览器，用假 CDP 连接记录事件，
 * 断言「从 captcha-kit 的 plan 到鼠标事件」这段换算是对的。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { replayPlan, type CdpLike, type KitPlanLike } from '../services/cdp-bridge/src/plan.ts';

interface SentEvent {
  method: string;
  params: Record<string, unknown>;
}

function fakeCdp(rect: { x: number; y: number; width: number; height: number }): { conn: CdpLike; events: SentEvent[] } {
  const events: SentEvent[] = [];
  const conn: CdpLike = {
    async send(method: string, params: Record<string, unknown> = {}) {
      events.push({ method, params });
      if (method === 'Runtime.evaluate') {
        const expr = String(params.expression ?? '');
        // 聚焦探测返回 activeElement 判定；取矩形返回 rect。
        // 两者都走 Runtime.evaluate，必须按表达式区分，否则聚焦探测会拿到一个 rect 对象。
        if (expr.includes('activeElement')) {
          return { result: { value: JSON.stringify({ ok: true }) } };
        }
        return {
          result: {
            value: {
              x: rect.x,
              y: rect.y,
              width: rect.width,
              height: rect.height,
              cx: rect.x + rect.width / 2,
              cy: rect.y + rect.height / 2,
            },
          },
        };
      }
      return {};
    },
  };
  return { conn, events };
}

function slidePlan(distance: number, points = 5): KitPlanLike {
  const track = Array.from({ length: points }, (_, i) => ({
    x: (distance * (i + 1)) / points,
    y: 40,
    t: (i + 1) * 16,
  }));
  return {
    kind: 'slide',
    confidence: 0.9,
    raw: { originalWidth: 320, gapX: distance },
    steps: [
      {
        action: 'drag',
        startPoint: { nx: 0, ny: 0.25, px: 0, py: 40 },
        track,
        totalDx: distance,
        durationMs: 800,
        targetPoint: { nx: distance / 320, ny: 0.25, px: distance, py: 40 },
        confidence: 0.9,
      },
    ],
  };
}

test('drag: 起点=把手中心，位移=轨迹增量 × scale', async () => {
  const { conn, events } = fakeCdp({ x: 100, y: 200, width: 320, height: 60 });
  const plan = slidePlan(148);
  const rep = await replayPlan(conn, plan, { selector: '.slider-handle', originalWidth: 320 });
  assert.equal(rep.ok, true, rep.error);
  assert.equal(rep.scale, 1);

  const mouse = events.filter((e) => e.method === 'Input.dispatchMouseEvent');
  const pressed = mouse.find((e) => e.params.type === 'mousePressed')!;
  assert.equal(pressed.params.x, 260); // 把手中心 = 100 + 320/2
  assert.equal(pressed.params.y, 230); // 200 + 60/2

  const released = mouse.find((e) => e.params.type === 'mouseReleased')!;
  assert.ok(Math.abs(Number(released.params.x) - (260 + 148)) < 0.01, '松手点应等于起点+距离: ' + released.params.x);
  assert.equal(mouse.filter((e) => e.params.type === 'mouseMoved').length, plan.steps[0].action === 'drag' ? plan.steps[0].track.length : -1);
});

test('drag: 页面把图放大 2 倍，位移同步放大 2 倍', async () => {
  const { conn, events } = fakeCdp({ x: 0, y: 0, width: 640, height: 320 });
  const plan = slidePlan(148);
  const rep = await replayPlan(conn, plan, { selector: '.handle', originalWidth: 320 });
  assert.equal(rep.ok, true, rep.error);
  assert.equal(rep.scale, 2);

  // 按下点到松手点的总位移应等于 148 * 2（首帧的位移也算在内）
  const mouse = events.filter((e) => e.method === 'Input.dispatchMouseEvent');
  const press = mouse.find((e) => e.params.type === 'mousePressed')!;
  const release = mouse.find((e) => e.params.type === 'mouseReleased')!;
  const travel = Number(release.params.x) - Number(press.params.x);
  assert.ok(Math.abs(travel - 296) < 0.01, `实际位移 ${travel} 期望 296`);
});

test('drag: anchor 不存在时报错而不是瞎点', async () => {
  const conn: CdpLike = {
    async send(method: string) {
      if (method === 'Runtime.evaluate') return { result: { value: null } };
      return {};
    },
  };
  const rep = await replayPlan(conn, slidePlan(100), { selector: 'nope' });
  assert.equal(rep.ok, false);
  assert.match(String(rep.error), /找不到 anchor/);
});

test('click_sequence: 每个点先移后按再松，坐标落在元素内', async () => {
  const { conn, events } = fakeCdp({ x: 10, y: 10, width: 200, height: 100 });
  const plan: KitPlanLike = {
    kind: 'click',
    confidence: 0.8,
    raw: {},
    steps: [
      {
        action: 'click_sequence',
        confidence: 0.8,
        clicks: [
          { point: { nx: 0.25, ny: 0.5, px: 50, py: 50 }, holdMs: 10, pressMs: 5, label: '天' },
          { point: { nx: 0.75, ny: 0.5, px: 150, py: 50 }, holdMs: 10, pressMs: 5, label: '安' },
        ],
      },
    ],
  };
  const rep = await replayPlan(conn, plan, { selector: '#c', scale: 1 });
  assert.equal(rep.ok, true, rep.error);

  const mouse = events.filter((e) => e.method === 'Input.dispatchMouseEvent');
  const clicks = mouse.filter((e) => e.params.type === 'mousePressed');
  assert.equal(clicks.length, 2);
  assert.equal(clicks[0].params.x, 60); // 10 + 50
  assert.equal(clicks[1].params.x, 160); // 10 + 150
  // 每次点击前都要有 mouseMoved
  const moves = mouse.filter((e) => e.params.type === 'mouseMoved');
  assert.equal(moves.length, 2);
});

test('rotate: 以转盘中心为起点，弧长按 scale 放大', async () => {
  const { conn, events } = fakeCdp({ x: 0, y: 0, width: 180, height: 180 });
  const plan: KitPlanLike = {
    kind: 'rotate',
    confidence: 0.99,
    raw: { originalWidth: 180 },
    steps: [
      {
        action: 'rotate',
        angle: 35.6,
        direction: 'clockwise',
        center: { nx: 0.5, ny: 0.5, px: 90, py: 90 },
        radius: 72,
        dragDistance: 45,
        confidence: 0.99,
        track: [
          { x: 90, y: 18, t: 0 },
          { x: 120, y: 30, t: 50 },
          { x: 140, y: 60, t: 100 },
        ],
      },
    ],
  };
  const rep = await replayPlan(conn, plan, { selector: '.disc', originalWidth: 180 });
  assert.equal(rep.ok, true, rep.error);
  const pressed = events.find((e) => e.method === 'Input.dispatchMouseEvent' && e.params.type === 'mousePressed')!;
  assert.equal(pressed.params.x, 90);
  assert.equal(pressed.params.y, 90);
});

test('type: 先聚焦输入框再逐字输入', async () => {
  const { conn, events } = fakeCdp({ x: 0, y: 0, width: 10, height: 10 });
  const plan: KitPlanLike = {
    kind: 'type',
    confidence: 0.9,
    raw: {},
    steps: [{ action: 'type', text: 'A7K9', confidence: 0.9, keystrokeDelayMs: [1, 1, 1, 1] }],
  };
  const rep = await replayPlan(conn, plan, { selector: 'input', scale: 1 });
  assert.equal(rep.ok, true, rep.error);

  // 1) 必须先聚焦：Input.insertText 只作用于焦点元素，没焦点会静默丢字
  const focus = events.find((e) => e.method === 'Runtime.evaluate' && String(e.params.expression ?? '').includes('activeElement'));
  assert.ok(focus, '应先发聚焦探测');
  assert.match(String(focus!.params.expression), /input/, '聚焦探测要带上选择器');

  // 2) 再逐字写入（不是一次性塞整串），顺序与 plan 一致
  const ins = events.filter((e) => e.method === 'Input.insertText').map((e) => e.params.text);
  assert.deepEqual(ins, ['A', '7', 'K', '9']);

  // 3) 聚焦事件必须早于第一次输入
  const focusIdx = events.findIndex((e) => e === focus);
  const firstInsIdx = events.findIndex((e) => e.method === 'Input.insertText');
  assert.ok(focusIdx < firstInsIdx, '聚焦应在输入之前');
});

test('type: 聚焦失败要明确报错，不能静默丢字', async () => {
  const events: SentEvent[] = [];
  const conn: CdpLike = {
    async send(method: string, params: Record<string, unknown> = {}) {
      events.push({ method, params });
      if (method === 'Runtime.evaluate') {
        // 模拟元素不存在 / 无法聚焦
        return { result: { value: JSON.stringify({ ok: false }) } };
      }
      return {};
    },
  };
  const plan: KitPlanLike = {
    kind: 'type',
    confidence: 0.9,
    raw: {},
    steps: [{ action: 'type', text: 'A7K9', confidence: 0.9 }],
  };
  const rep = await replayPlan(conn, plan, { selector: '#nope', scale: 1 });
  assert.equal(rep.ok, false);
  assert.match(String(rep.error), /无法聚焦/);
  assert.equal(events.filter((e) => e.method === 'Input.insertText').length, 0, '聚焦失败时不应发输入事件');
});

test('空 plan 直接失败，不发任何事件', async () => {
  const { conn, events } = fakeCdp({ x: 0, y: 0, width: 1, height: 1 });
  const rep = await replayPlan(conn, { kind: 'slide', confidence: 0, raw: {}, steps: [] }, { selector: '#a' });
  assert.equal(rep.ok, false);
  assert.equal(events.filter((e) => e.method === 'Input.dispatchMouseEvent').length, 0);
});
