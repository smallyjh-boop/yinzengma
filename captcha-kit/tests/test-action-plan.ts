/**
 * 操作计划层测试：验证四类操作序列可正确生成且人类特征合理。
 * 运行：node tests/test-action-plan.ts
 */

import { buildSlidePlan, buildClickPlan, buildRotatePlan, buildTypePlan } from '../core/behavior/action-plan.ts';
import type { ActionStep } from '../core/behavior/action-plan.ts';

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, extra?: unknown): void {
  if (cond) {
    pass++;
    console.log(`  ok   ${name}`);
  } else {
    fail++;
    console.log(`  FAIL ${name}`, extra ?? '');
  }
}

console.log('== 滑块拖动操作计划 ==');
const slide = buildSlidePlan({
  gapX: 200, gapY: 80, gapW: 52, gapH: 52,
  imageWidth: 340, imageHeight: 160,
  sliderStartX: 0, sliderY: 80,
  originalWidth: 340, originalHeight: 160,
  style: 'human', seed: 42,
  confidence: 0.95,
});
check('类型 = slide', slide.kind === 'slide');
const drag = slide.steps[0] as Extract<ActionStep, { action: 'drag' }>;
check('步骤是 drag', drag.action === 'drag');
check('总位移 ≈ gapX - startX = 200', Math.abs(drag.totalDx - 200) <= 1, `实际 ${drag.totalDx}`);
check('轨迹非空', drag.track.length > 10, `${drag.track.length} 点`);
check('轨迹时间戳单调递增', drag.track.every((p, i) => i === 0 || p.t > drag.track[i - 1].t));
check('终点接近缺口 x', Math.abs(drag.track[drag.track.length - 1].x - 200) <= 3, `终点 x=${drag.track[drag.track.length - 1].x}`);
check('起点是像素坐标', drag.startPoint.px !== undefined);
check('带人类反应延迟（首点 t=0，后续递增）', drag.durationMs > 200, `${drag.durationMs}ms`);
check('带置信度', slide.confidence === 0.95);

console.log('\n== 点选操作计划 ==');
const click = buildClickPlan({
  points: [
    { nx: 0.2, ny: 0.3, label: '天', confidence: 0.9 },
    { nx: 0.5, ny: 0.5, label: '安', confidence: 0.88 },
    { nx: 0.8, ny: 0.4, label: '门', confidence: 0.92 },
  ],
  imageWidth: 300, imageHeight: 200,
  seed: 7,
  confidence: 0.9,
});
check('类型 = icon（有标签）', click.kind === 'icon');
const clicks = click.steps[0] as Extract<ActionStep, { action: 'click_sequence' }>;
check('步骤是 click_sequence', clicks.action === 'click_sequence');
check('3 个点击点', clicks.clicks.length === 3);
check('每个点击有 holdMs + pressMs', clicks.clicks.every((c) => c.holdMs > 0 && c.pressMs > 0));
check('点击坐标是像素', clicks.clicks.every((c) => c.point.px !== undefined && c.point.py !== undefined));
check('第一个点 x=0.2*300=60', clicks.clicks[0].point.px === 60, `实际 ${clicks.clicks[0].point.px}`);
check('有跨点移动轨迹', (clicks.track?.length ?? 0) > 20);
check('标签保留', clicks.clicks[0].label === '天' && clicks.clicks[2].label === '门');

console.log('\n== 无标签点选（纯 click）==');
const pureClick = buildClickPlan({
  points: [{ nx: 0.5, ny: 0.5, confidence: 0.8 }],
  imageWidth: 200, imageHeight: 200,
  confidence: 0.8,
});
check('类型 = click（无标签）', pureClick.kind === 'click');

console.log('\n== 旋转操作计划 ==');
const rotate = buildRotatePlan({
  angle: 90,
  centerX: 0.5, centerY: 0.5,
  radius: 80,
  imageWidth: 200, imageHeight: 200,
  startAngle: 0,
  seed: 3,
  confidence: 0.9,
});
check('类型 = rotate', rotate.kind === 'rotate');
const rot = rotate.steps[0] as Extract<ActionStep, { action: 'rotate' }>;
check('步骤是 rotate', rot.action === 'rotate');
check('方向 = clockwise（正角度）', rot.direction === 'clockwise');
check('角度 = 90', rot.angle === 90);
check('弧长 = 半径*角度弧度 = 80*π/2 ≈ 126', Math.abs(rot.dragDistance - 126) <= 2, `实际 ${rot.dragDistance}`);
check('有弧线轨迹', (rot.track?.length ?? 0) > 10);
check('轨迹终点回到半径上', (() => {
  const last = rot.track![rot.track!.length - 1];
  const cx = rot.center!.px!;
  const cy = rot.center!.py!;
  const dist = Math.hypot(last.x - cx, last.y - cy);
  return Math.abs(dist - 80) <= 3;
})());

const rotateNeg = buildRotatePlan({
  angle: -45, centerX: 0.5, centerY: 0.5, radius: 80,
  imageWidth: 200, imageHeight: 200, confidence: 0.85,
});
const rotNeg = rotateNeg.steps[0] as Extract<ActionStep, { action: 'rotate' }>;
check('负角度方向 = counter_clockwise', rotNeg.direction === 'counter_clockwise');

console.log('\n== 文字输入操作计划 ==');
const type = buildTypePlan({
  text: 'A7K9',
  perChar: [
    { ch: 'A', confidence: 0.95 }, { ch: '7', confidence: 0.9 },
    { ch: 'K', confidence: 0.93 }, { ch: '9', confidence: 0.88 },
  ],
  confidence: 0.915,
  humanTyping: true,
  seed: 1,
});
check('类型 = type', type.kind === 'type');
const ty = type.steps[0] as Extract<ActionStep, { action: 'type' }>;
check('步骤是 type', ty.action === 'type');
check('文本 = A7K9', ty.text === 'A7K9');
check('带逐字置信度', ty.perChar?.length === 4);
check('带人类打字延迟', ty.keystrokeDelayMs?.length === 4);
check('打字延迟在合理范围', ty.keystrokeDelayMs!.every((d) => d >= 50 && d <= 350));

const noHuman = buildTypePlan({ text: 'X', confidence: 0.5 });
const ty2 = noHuman.steps[0] as Extract<ActionStep, { action: 'type' }>;
check('非人类模式无打字延迟', ty2.keystrokeDelayMs === undefined);

console.log('\n== 可序列化（跨端传输）==');
const serialized = JSON.stringify(slide);
check('slide 计划可 JSON 序列化', serialized.length > 100);
const deserialized = JSON.parse(serialized);
check('反序列化后步骤结构完整', deserialized.steps[0].action === 'drag');

console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
if (fail > 0) process.exitCode = 1;
