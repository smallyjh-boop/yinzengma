/**
 * 操作计划生成层 —— 把识别结果包装成客户端可直接回放的动作序列。
 *
 * 五类验证码操作：
 *  1. slide   滑块拖动（含轨迹、起点、时长）
 *  2. click   点选点击（多目标，含按压/停顿节奏）
 *  3. rotate  旋转拖动（从当前位置顺/逆时针到目标角度）
 *  4. type    文字输入（纯文本，客户端填 input）
 *  5. icon    图标点选（同 click，附带语义标签）
 *
 * 所有坐标可选「归一化 0~1」或「像素」，由调用方传 imageWidth/Height 换算。
 * 轨迹生成复用 behavior/track.ts，保证人类特征（加速/抖动/过冲）。
 */

import { generateTrack, toAbsolutePath, planClicks } from '../behavior/track.ts';
import { Rng } from '../util/random.ts';
import type { TrackResult } from '../types.ts';

// ── 动作类型定义 ──────────────────────────────────────────────────────────

/** 单个动作步骤（客户端按序执行） */
export type ActionStep =
  | DragAction
  | ClickSequenceAction
  | RotateAction
  | TypeAction
  | WaitAction;

export interface DragAction {
  action: 'drag';
  /** 滑块把手起点（像素或归一化） */
  startPoint: Coord;
  /** 完整拖动轨迹（绝对坐标 + 时间戳） */
  track: Array<{ x: number; y: number; t: number }>;
  /** 总水平位移（像素） */
  totalDx: number;
  durationMs: number;
  /** 缺口目标坐标（校验用） */
  targetPoint: Coord;
  confidence: number;
}

export interface ClickSequenceAction {
  action: 'click_sequence';
  clicks: Array<{
    /** 点击坐标 */
    point: Coord;
    /** 到达后停顿 ms */
    holdMs: number;
    /** 按下时长 ms */
    pressMs: number;
    /** 语义标签（可选） */
    label?: string;
  }>;
  /** 完整轨迹（跨多个点击点的移动路径） */
  track?: Array<{ x: number; y: number; t: number }>;
  confidence: number;
}

export interface RotateAction {
  action: 'rotate';
  /** 需要旋转的角度（正值顺时针，负值逆时针） */
  angle: number;
  /** 旋转方向提示 */
  direction: 'clockwise' | 'counter_clockwise';
  /** 从滑块起点到目标角度的拖动轨迹（模拟鼠标拖动转盘） */
  track?: Array<{ x: number; y: number; t: number }>;
  /** 转盘中心坐标（像素），用于把角度换算成弧长位移 */
  center?: Coord;
  /** 转盘半径（像素），用于计算拖动距离 */
  radius?: number;
  /** 需要拖动的像素距离（弧长） */
  dragDistance: number;
  confidence: number;
}

export interface TypeAction {
  action: 'type';
  /** 要输入的文字 */
  text: string;
  /** 每个字符的逐字置信度（可选，调试用） */
  perChar?: Array<{ ch: string; confidence: number }>;
  /** 整体置信度 */
  confidence: number;
  /** 模拟人类输入的逐字延迟 */
  keystrokeDelayMs?: Array<number>;
}

export interface WaitAction {
  action: 'wait';
  durationMs: number;
  reason?: string;
}

export interface Coord {
  /** 归一化 0~1 */
  nx: number;
  ny: number;
  /** 像素（需要调用方传 imageWidth/Height 时才有） */
  px?: number;
  py?: number;
}

/** 操作计划（一个验证码对应一个计划） */
export interface ActionPlan {
  /** 验证码类型 */
  kind: 'slide' | 'click' | 'rotate' | 'type' | 'icon';
  /** 可执行动作序列（客户端按序执行） */
  steps: ActionStep[];
  /** 整体置信度 */
  confidence: number;
  /** 原始识别结果（调试用） */
  raw: Record<string, unknown>;
}

// ── 工具 ──────────────────────────────────────────────────────────────────

/** 归一化 → 像素坐标 */
function toPixel(nx: number, ny: number, w: number, h: number): { x: number; y: number } {
  return { x: Math.round(nx * w), y: Math.round(ny * h) };
}

/** 构造 Coord */
function makeCoord(nx: number, ny: number, w?: number, h?: number): Coord {
  const c: Coord = { nx, ny };
  if (w !== undefined && h !== undefined) {
    const p = toPixel(nx, ny, w, h);
    c.px = p.x;
    c.py = p.y;
  }
  return c;
}

// ── 各类型操作计划 ────────────────────────────────────────────────────────

export interface SlidePlanInput {
  /** 缺口 x（像素，基于缩放后图） */
  gapX: number;
  /** 缺口 y（像素） */
  gapY: number;
  /** 缺口宽（像素） */
  gapW: number;
  /** 缺口高（像素） */
  gapH: number;
  /** 背景图宽（像素，缩放后） */
  imageWidth: number;
  /** 背景图高 */
  imageHeight: number;
  /** 滑块把手起点 x（像素，通常在图左侧，默认 0） */
  sliderStartX?: number;
  /** 滑块把手 y（像素，通常与缺口同一水平，默认 = gapY） */
  sliderY?: number;
  /** 原始图宽（用于归一化坐标） */
  originalWidth?: number;
  /** 原始图高 */
  originalHeight?: number;
  /** 轨迹风格 */
  style?: 'human' | 'linear' | 'inertial';
  /** 随机种子 */
  seed?: number;
  confidence: number;
}

/**
 * 生成滑块拖动操作计划。
 *
 * 工作流程：
 *  1. 计算滑块需要移动的水平距离 = gapX - sliderStartX
 *  2. 生成人类轨迹（minimum-jerk + 抖动 + 过冲）
 *  3. 把轨迹换算成绝对像素坐标（起点 + 逐步位移）
 *  4. 输出可直接 dispatch mousemove/touchmove 的事件序列
 */
export function buildSlidePlan(input: SlidePlanInput): ActionPlan {
  const startX = input.sliderStartX ?? 0;
  const startY = input.sliderY ?? input.gapY;
  const distance = input.gapX - startX;
  const origW = input.originalWidth ?? input.imageWidth;
  const origH = input.originalHeight ?? input.imageHeight;

  const track = generateTrack({
    distance,
    style: input.style ?? 'human',
    seed: input.seed,
  });

  // 把相对轨迹转成绝对坐标（以滑块起点为原点）
  const absTrack = toAbsolutePath(track, startX, startY);

  return {
    kind: 'slide',
    steps: [
      {
        action: 'drag',
        startPoint: makeCoord(startX / origW, startY / origH, origW, origH),
        track: absTrack,
        totalDx: track.totalDx,
        durationMs: track.durationMs,
        targetPoint: makeCoord(
          input.gapX / input.imageWidth,
          input.gapY / input.imageHeight,
          origW,
          origH,
        ),
        confidence: input.confidence,
      },
    ],
    confidence: input.confidence,
    raw: { gapX: input.gapX, gapY: input.gapY, gapW: input.gapW, gapH: input.gapH, distance },
  };
}

export interface ClickPlanInput {
  /** 每个目标点的归一化坐标 */
  points: Array<{ nx: number; ny: number; label?: string; confidence?: number }>;
  /** 原始图宽高（用于像素坐标换算和轨迹） */
  imageWidth: number;
  imageHeight: number;
  /** 起始鼠标位置（像素，默认图左上角） */
  startPixel?: { x: number; y: number };
  /** 点击间隔范围 */
  gapMs?: [number, number];
  /** 轨迹种子 */
  seed?: number;
  confidence: number;
}

/**
 * 生成点选操作计划。
 *
 * 对每个目标点生成：移动轨迹 → 停顿 → 按下 → 松开
 * 多个点之间自动衔接（上一点的终点 = 下一点的起点）。
 */
export function buildClickPlan(input: ClickPlanInput): ActionPlan {
  const targets = input.points.map((p) => toPixel(p.nx, p.ny, input.imageWidth, input.imageHeight));
  const clickPlan = planClicks(targets, {
    gapMs: input.gapMs ?? [120, 350],
    seed: input.seed,
  });

  // 生成跨点移动轨迹（以第一个点击为起点，逐步移动）
  let curX = input.startPixel?.x ?? Math.round(input.imageWidth * 0.1);
  let curY = input.startPixel?.y ?? Math.round(input.imageHeight * 0.1);
  const fullTrack: Array<{ x: number; y: number; t: number }> = [];
  let tOffset = 0;

  for (const step of clickPlan) {
    const moveTrack = generateTrack({
      distance: Math.hypot(step.x - curX, step.y - curY),
      durationMs: step.moveTrack.durationMs,
      style: 'human',
      seed: input.seed ? input.seed + tOffset : undefined,
    });
    const abs = toAbsolutePath(moveTrack, curX, curY);
    for (const p of abs) {
      fullTrack.push({ x: p.x, y: p.y, t: p.t + tOffset });
    }
    tOffset += moveTrack.durationMs + step.holdMs + step.pressMs;
    curX = step.x;
    curY = step.y;
  }

  const clicks = input.points.map((p, i) => ({
    point: makeCoord(p.nx, p.ny, input.imageWidth, input.imageHeight),
    holdMs: clickPlan[i]?.holdMs ?? 80,
    pressMs: clickPlan[i]?.pressMs ?? 60,
    label: p.label,
  }));

  const avgConf = input.points.reduce((a, b) => a + (b.confidence ?? input.confidence), 0) / input.points.length;

  return {
    kind: input.points.some((p) => p.label) ? 'icon' : 'click',
    steps: [
      {
        action: 'click_sequence',
        clicks,
        track: fullTrack,
        confidence: avgConf,
      },
    ],
    confidence: avgConf,
    raw: { points: input.points, targets },
  };
}

export interface RotatePlanInput {
  /** 需要旋转的角度（正值顺时针，负值逆时针） */
  angle: number;
  /** 转盘中心（归一化坐标，通常图中心） */
  centerX: number;
  centerY: number;
  /** 转盘半径（像素，通常图宽的 0.4） */
  radius: number;
  /** 原始图宽高 */
  imageWidth: number;
  imageHeight: number;
  /** 滑块/转盘把手起点角度（归一化，默认 0 = 正上方） */
  startAngle?: number;
  /** 轨迹种子 */
  seed?: number;
  confidence: number;
}

/**
 * 生成旋转操作计划。
 *
 * 旋转验证码的交互是「拖动转盘转 N 度」，
 * 这里把角度换算成滑块把手需要走的弧长像素，
 * 再生成带人类特征的拖动轨迹。
 */
export function buildRotatePlan(input: RotatePlanInput): ActionPlan {
  const startAngle = input.startAngle ?? 0;
  const delta = input.angle; // 正=顺时针，负=逆时针
  const absDelta = Math.abs(delta);
  const direction: 'clockwise' | 'counter_clockwise' = delta >= 0 ? 'clockwise' : 'counter_clockwise';

  // 弧长 = 半径 × 角度（弧度）
  const arcLength = Math.round(input.radius * (absDelta * Math.PI) / 180);

  // 转盘把手起点（像素坐标）
  const startRad = (startAngle * Math.PI) / 180;
  const cx = Math.round(input.centerX * input.imageWidth);
  const cy = Math.round(input.centerY * input.imageHeight);
  const sx = cx + Math.round(input.radius * Math.sin(startRad));
  const sy = cy - Math.round(input.radius * Math.cos(startRad));

  // 生成弧线轨迹（不是直线，而是沿圆弧移动）
  const track = generateTrack({
    distance: arcLength,
    style: 'human',
    seed: input.seed,
  });

  const steps: number = track.points.length;
  const arcTrack: Array<{ x: number; y: number; t: number }> = [];
  let prevT = 0;
  let accAngle = 0;

  for (let i = 0; i < steps; i++) {
    const p = track.points[i];
    // 用带符号的 delta：用 absDelta 会让轨迹永远顺时针，
    // 与 direction 字段自相矛盾，逆时针题会被转反（实测把 -36.6° 转成了 +36.6°）。
    accAngle += (p.dx / arcLength) * delta;
    const rad = ((startAngle + accAngle) * Math.PI) / 180;
    const x = cx + Math.round(input.radius * Math.sin(rad));
    const y = cy - Math.round(input.radius * Math.cos(rad));
    arcTrack.push({ x, y, t: p.t });
    prevT = p.t;
  }

  return {
    kind: 'rotate',
    steps: [
      {
        action: 'rotate',
        angle: delta,
        direction,
        track: arcTrack,
        center: makeCoord(input.centerX, input.centerY, input.imageWidth, input.imageHeight),
        radius: input.radius,
        dragDistance: arcLength,
        confidence: input.confidence,
      },
    ],
    confidence: input.confidence,
    raw: { angle: delta, arcLength, direction, startAngle },
  };
}

export interface TypePlanInput {
  text: string;
  perChar?: Array<{ ch: string; confidence: number }>;
  confidence: number;
  /** 模拟人类打字（可选，客户端自行决定是否用） */
  humanTyping?: boolean;
  seed?: number;
}

/**
 * 生成文字输入操作计划。
 * 简单类型验证码：返回文本即可，客户端填 input.value 或模拟键盘输入。
 */
export function buildTypePlan(input: TypePlanInput): ActionPlan {
  // 模拟人类打字延迟（60~180ms/字符，偶有 200ms 停顿）
  let delays: number[] | undefined;
  if (input.humanTyping && input.text.length > 0) {
    const rng = new Rng(input.seed);
    delays = Array.from({ length: input.text.length }, () =>
      rng.chance(0.1) ? rng.int(180, 320) : rng.int(55, 160),
    );
  }

  return {
    kind: 'type',
    steps: [
      {
        action: 'type',
        text: input.text,
        perChar: input.perChar,
        confidence: input.confidence,
        keystrokeDelayMs: delays,
      },
    ],
    confidence: input.confidence,
    raw: { text: input.text, confidence: input.confidence },
  };
}
