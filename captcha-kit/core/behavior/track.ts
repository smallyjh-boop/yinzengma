/**
 * 人机行为轨迹生成 —— 纯 TS，零依赖。
 *
 * 目标：产出「像人」的鼠标/触摸移动序列，供滑块拖动、
 * 点选点击等场景直接回放到页面事件里。
 *
 * 人类特征建模：
 *  1. 速度剖面：先加速、中段匀速略快、末段减速（minimum-jerk 近似）
 *  2. 微抖动：每步叠加正态噪声，且噪声幅度随速度增大
 *  3. 过冲回调：约 60% 的人在精确对位前会冲过头再拉回
 *  4. 停顿：起手有一次 60~180ms 的反应延迟，中段偶有 20~60ms 微停
 *  5. 纵向漂移：拖动时手不会完全水平
 */

import { Rng } from '../util/random.ts';
import type { MovePoint, TrackOptions, TrackResult, TrackStyle } from '../types.ts';

/** minimum-jerk 归一化位移曲线：s(t) = 10t³ - 15t⁴ + 6t⁵ */
function minJerk(t: number): number {
  return t * t * t * (10 - 15 * t + 6 * t * t);
}

/** 正弦加速再减速（更接近真实手部肌肉） */
function sineEase(t: number): number {
  return 0.5 - 0.5 * Math.cos(Math.PI * t);
}

export function generateTrack(opts: TrackOptions): TrackResult {
  const style: TrackStyle = opts.style ?? 'human';
  const rng = new Rng(opts.seed);

  const distance = opts.distance;
  if (!Number.isFinite(distance) || distance === 0) {
    return { points: [], totalDx: 0, durationMs: 0 };
  }
  const dir = Math.sign(distance);
  const absDist = Math.abs(distance);

  // 时长：人类拖拽速度约 300~900 px/s，长距离更慢
  const baseDuration = opts.durationMs ?? Math.round(400 + absDist * 1.6 + rng.range(-60, 120));
  const duration = Math.max(120, baseDuration);

  // 采样点数：约每 12~18ms 一个点（120Hz 采样是常见鼠标事件频率）
  const steps =
    opts.steps ?? Math.max(12, Math.min(220, Math.round(duration / rng.range(11, 18))));

  const jitterY = opts.jitterY ?? (style === 'human' ? rng.range(0.5, 3.5) : 0);

  // 轨迹形状参数
  const ease = style === 'linear' ? (t: number) => t : style === 'inertial' ? sineEase : minJerk;

  // 过冲：human 风格 60% 概率过冲 1.5%~6%
  const overshoot = style === 'human' && rng.chance(0.6) ? rng.range(0.015, 0.06) : 0;
  // 起点前的反应延迟
  const reactionDelay = style === 'human' ? Math.round(rng.range(55, 170)) : 0;

  const points: MovePoint[] = [];
  let prevX = 0;

  // 起手延迟点（位移 0，只有一个时间戳）
  if (reactionDelay > 0) {
    points.push({ dx: 0, t: 0 });
  }

  let tAcc = reactionDelay;
  // 中段微停顿位置
  const pauseAt = new Set<number>();
  if (style === 'human') {
    const pauseCount = rng.int(0, 2);
    for (let i = 0; i < pauseCount; i++) pauseAt.add(rng.int(Math.floor(steps * 0.2), Math.floor(steps * 0.85)));
  }

  for (let i = 1; i <= steps; i++) {
    const p = i / steps;
    // 归一化位移（含过冲）
    let s = ease(p);
    if (overshoot > 0) {
      // 过冲发生在 0.75 之后：先冲到 1+overshoot，再在最后一段拉回 1
      if (p > 0.75) {
        const q = (p - 0.75) / 0.25;
        s = 1 + overshoot * Math.sin(Math.PI * q) * (1 - q * 0.3);
      }
    }
    let target = dir * absDist * s;

    // 微抖动：幅度与瞬时速度相关
    if (style === 'human') {
      const segLen = absDist / steps;
      const noise = rng.gauss() * Math.min(segLen * 0.35, 1.4);
      target += noise;
    }

    // 保证单调性（human 允许小幅回退，但整体前进）
    if (style !== 'human') {
      if (dir > 0 && target < prevX) target = prevX;
      if (dir < 0 && target > prevX) target = prevX;
    }

    const dt = duration / steps;
    let stepDt = dt * rng.range(0.75, 1.3);
    if (pauseAt.has(i)) stepDt += rng.range(20, 60);
    tAcc += stepDt;

    const dx = target - prevX;
    points.push({ dx, t: Math.round(tAcc) });
    prevX = target;
  }

  // 修正：确保终点精确落在 distance 上
  const sumBefore = points.reduce((a, b) => a + b.dx, 0);
  const lastReal = points[points.length - 1];
  if (lastReal) {
    const correction = dir * absDist - sumBefore;
    // 把误差摊到最后一个非零位移点，避免突兀
    let idx = points.length - 1;
    while (idx > 0 && points[idx].dx === 0) idx--;
    points[idx] = { ...points[idx], dx: points[idx].dx + correction };
  }

  // 纵向抖动：累计为一条平滑曲线（不是每步独立随机，否则像噪声）
  if (jitterY > 0 && points.length > 1) {
    let phase = rng.range(0, Math.PI * 2);
    const freq = rng.range(1.5, 3.5);
    for (let i = 0; i < points.length; i++) {
      phase += freq * (1 / points.length) * Math.PI * 2;
      const ny = Math.sin(phase) * jitterY * 0.6 + rng.gauss() * jitterY * 0.25;
      points[i] = { ...points[i], p: ny };
    }
  }

  const totalDx = points.reduce((a, b) => a + b.dx, 0);
  return {
    points,
    totalDx: Math.round(totalDx * 100) / 100,
    durationMs: Math.round(tAcc),
  };
}

/**
 * 把轨迹（相对位移）转换成绝对坐标序列，便于直接 dispatch 事件。
 * 返回 [{x, y, t}]，x 从 startX 开始累加到 startX + distance。
 */
export function toAbsolutePath(
  track: TrackResult,
  startX: number,
  startY: number,
): Array<{ x: number; y: number; t: number }> {
  const out: Array<{ x: number; y: number; t: number }> = [];
  let x = startX;
  for (const p of track.points) {
    x += p.dx;
    out.push({
      x: Math.round(x * 100) / 100,
      y: Math.round((startY + (p.p ?? 0)) * 100) / 100,
      t: p.t,
    });
  }
  return out;
}

/**
 * 点选类验证码的多点点击序列：为每个目标生成独立的
 * 鼠标移动 + 停顿 + 点击节奏，并把间隔随机化。
 */
export interface ClickPlanOptions {
  /** 点击间隔范围 ms */
  gapMs?: [number, number];
  /** 每次移动时长范围 ms */
  moveMs?: [number, number];
  seed?: number;
}

export interface ClickStep {
  /** 目标绝对坐标 */
  x: number;
  y: number;
  /** 从上一个点移动过来的轨迹 */
  moveTrack: TrackResult;
  /** 到达后按下前的停顿 ms */
  holdMs: number;
  /** 按下时长 ms */
  pressMs: number;
}

export function planClicks(
  targets: Array<{ x: number; y: number }>,
  opts: ClickPlanOptions = {},
): ClickStep[] {
  const rng = new Rng(opts.seed);
  const gap: [number, number] = opts.gapMs ?? [140, 420];
  const move: [number, number] = opts.moveMs ?? [220, 520];
  const out: ClickStep[] = [];

  let curX = targets[0]?.x ?? 0;
  let curY = targets[0]?.y ?? 0;

  for (const t of targets) {
    const dx = t.x - curX;
    const dy = t.y - curY;
    const dist = Math.round(Math.hypot(dx, dy));
    const track = generateTrack({
      distance: dist,
      durationMs: Math.round(rng.range(move[0], move[1])),
      style: 'human',
      seed: rng.int(0, 2 ** 31 - 1),
      jitterY: Math.abs(dy) > 0 ? 0 : rng.range(0.3, 2),
    });
    out.push({
      x: t.x,
      y: t.y,
      moveTrack: track,
      holdMs: Math.round(rng.range(40, 130)),
      pressMs: Math.round(rng.range(45, 105)),
    });
    curX = t.x;
    curY = t.y;
    // 点与点之间额外间隔（由调用方按需使用）
    void gap;
  }
  return out;
}

/** 轨迹统计，用于自检"像不像人" */
export function trackStats(track: TrackResult): {
  points: number;
  durationMs: number;
  avgSpeed: number;
  maxStepPx: number;
  speedVariance: number;
  overshootPx: number;
} {
  const pts = track.points;
  const total = track.totalDx;
  const dur = track.durationMs;
  let maxStep = 0;
  for (const p of pts) maxStep = Math.max(maxStep, Math.abs(p.dx));
  const speeds: number[] = [];
  let prevT = 0;
  for (const p of pts) {
    const dt = Math.max(1, p.t - prevT);
    speeds.push(Math.abs(p.dx) / dt);
    prevT = p.t;
  }
  const mean = speeds.reduce((a, b) => a + b, 0) / Math.max(1, speeds.length);
  const variance = speeds.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, speeds.length);
  // 过冲量：中途最大值超出终点的部分
  let acc = 0;
  let peak = 0;
  for (const p of pts) {
    acc += p.dx;
    if (Math.abs(acc) > Math.abs(peak)) peak = acc;
  }
  const overshoot = Math.abs(peak) - Math.abs(total);
  return {
    points: pts.length,
    durationMs: dur,
    avgSpeed: Math.abs(total) / Math.max(1, dur / 1000),
    maxStepPx: maxStep,
    speedVariance: variance,
    overshootPx: Math.max(0, overshoot),
  };
}
