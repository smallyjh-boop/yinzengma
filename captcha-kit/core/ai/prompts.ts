/**
 * 提示词层 —— 所有 AI 交互的指令集中在这里，便于统一调优。
 *
 * 原则：
 *  1. 系统提示固定「只输出 JSON」，不要客套与解释
 *  2. 坐标一律要求 0~1 归一化，屏蔽不同分辨率的换算问题
 *  3. 给出字段级 schema 说明，字段名与 SolveResult 保持一致
 *  4. 对易错点显式提醒（全角/半角、0/O、1/l/I、中文按字序等）
 */

import type { TaskKind } from '../types.ts';

export const BASE_SYSTEM = [
  '你是验证码识别引擎。只输出一个 JSON 对象，不输出任何解释、前后缀或 Markdown 围栏。',
  '所有坐标必须是 0~1 的归一化浮点数：x 相对图像宽度、y 相对图像高度，原点在左上角。',
  '不确定时给出最可能的答案并降低 confidence，不要编造多余字段。',
  '严格按用户给出的字段名输出，字段名拼写必须完全一致。',
].join('\n');

/** 图片文字码（含算术/成语等变体） */
export function imageTextPrompt(opts: {
  charset?: string;
  length?: number;
  language?: string;
  hint?: string;
} = {}): { system: string; prompt: string; schema: string } {
  const constraints: string[] = [];
  if (opts.length) constraints.push(`字符数量固定为 ${opts.length} 个`);
  if (opts.charset) constraints.push(`字符集限定为：${opts.charset}`);
  if (opts.language) constraints.push(`语种：${opts.language}`);
  if (opts.hint) constraints.push(`额外提示：${opts.hint}`);

  const prompt = [
    '识别图片中的验证码字符，按从左到右、从上到下的顺序原样输出。',
    '注意区分容易混淆的字符：数字 0 与字母 O、数字 1 与字母 l/I、数字 5 与字母 S、数字 2 与字母 Z。',
    '若包含中文或中文成语，按原字符逐字输出，不要改写、不要翻译。',
    '若字符被干扰线穿过或部分遮挡，仍按最可能的字符输出。',
    '不要输出图片中不存在的空格或标点。',
    ...constraints,
    '',
    '输出 JSON：{"text":"识别结果","confidence":0到1之间的小数,"alternatives":["次优结果1","次优结果2"]}',
  ].join('\n');

  return {
    system: BASE_SYSTEM,
    prompt,
    schema: '{"text": string, "confidence": number, "alternatives"?: string[]}',
  };
}

/** 点选类：给出文字，要求返回每个目标的位置 */
export function clickTextPrompt(opts: {
  targetText?: string;
  ordered?: boolean;
  expectedCount?: number;
  hint?: string;
} = {}): { system: string; prompt: string; schema: string } {
  const lines = [
    '这是一张点选验证码图片。请在图中找到用户要求的字符/文字，并给出每个目标的位置。',
    opts.targetText
      ? `用户要求的文字：「${opts.targetText}」`
      : '用户要求的文字在图外的提示中给出，若未给出则识别图中全部可点击的文字目标。',
    opts.ordered
      ? '结果必须按用户给出的文字先后顺序排列（第一个字对应第一个点）。'
      : '结果顺序不敏感，但必须覆盖全部目标。',
    opts.expectedCount ? `目标数量应为 ${opts.expectedCount} 个。` : '',
    '坐标取该字符外接框的中心点。',
    '如果一个字由多个分离的笔画组成，仍按同一字符给出一个点。',
    opts.hint ? `额外提示：${opts.hint}` : '',
    '',
    '输出 JSON：{"points":[{"x":0.12,"y":0.34,"label":"天","confidence":0.9}],"confidence":0到1之间的小数}',
  ].filter(Boolean);

  return {
    system: BASE_SYSTEM,
    prompt: lines.join('\n'),
    schema: '{"points":[{"x":number,"y":number,"label"?:string,"confidence"?:number}],"confidence":number}',
  };
}

/** 图标选择：给出图标语义列表，要求匹配 */
export function iconSelectPrompt(opts: {
  labels?: string[];
  expectedCount?: number;
  hint?: string;
} = {}): { system: string; prompt: string; schema: string } {
  const lines = [
    '这是一张图标点选验证码。图中有若干个图标，用户需要按指定语义顺序点击。',
    opts.labels && opts.labels.length > 0
      ? `目标语义序列：${opts.labels.map((l, i) => `${i + 1}. ${l}`).join('；')}`
      : '请识别图中所有图标的语义，并按用户提示的顺序给出位置。',
    opts.expectedCount ? `目标数量应为 ${opts.expectedCount} 个。` : '',
    '坐标取图标外接框的中心点。',
    '请优先依据图标的具体形态（轮廓、内部纹理）判断语义，不要被背景色干扰。',
    opts.hint ? `额外提示：${opts.hint}` : '',
    '',
    '输出 JSON：{"points":[{"x":0.2,"y":0.3,"label":"图标语义","confidence":0.9}],"confidence":0到1之间的小数}',
  ].filter(Boolean);

  return {
    system: BASE_SYSTEM,
    prompt: lines.join('\n'),
    schema: '{"points":[{"x":number,"y":number,"label":string,"confidence":number}],"confidence":number}',
  };
}

/** 滑块缺口：返回缺口框与拖动距离 */
export function slideGapPrompt(opts: {
  hasPiece?: boolean;
  imageWidth?: number;
  hint?: string;
} = {}): { system: string; prompt: string; schema: string } {
  const lines = [
    '这是滑块拼图验证码。',
    opts.hasPiece
      ? '第一张图是背景（含缺口），第二张图是待拖入的拼图块。'
      : '图中有一个明显的缺口区域（通常是半透明或带描边的方块）。',
    '请定位缺口的位置，并给出滑块需要水平拖动的距离。',
    '坐标必须是归一化值：x、y 是缺口外接框左上角相对宽高的比例，w、h 是宽高比例。',
    'distance 也用归一化值表示（缺口左边界的 x）。',
    '不要输出像素值。',
    opts.hint ? `额外提示：${opts.hint}` : '',
    '',
    '输出 JSON：{"x":0.42,"y":0.35,"w":0.16,"h":0.16,"distance":0.42,"confidence":0到1之间的小数}',
  ].filter(Boolean);

  return {
    system: BASE_SYSTEM,
    prompt: lines.join('\n'),
    schema: '{"x":number,"y":number,"w":number,"h":number,"distance":number,"confidence":number}',
  };
}

/** 旋转角度 */
export function rotatePrompt(opts: { targetAngle?: number; hasAux?: boolean } = {}): {
  system: string;
  prompt: string;
  schema: string;
} {
  const target = opts.targetAngle ?? 0;
  const lines = [
    '这是旋转验证码。图中有一个带朝向标记的图案（箭头、色块或缺口），当前是倾斜状态。',
    opts.hasAux
      ? '第一张是外圈参考图，第二张是待旋转的内图。请给出把内图转到与外圈对齐所需的旋转角度。'
      : `请判断需要把图片旋转多少度，才能使图案的朝向标记指向${target === 0 ? '正上方' : ` ${target}° 方向`}。`,
    '角度单位为度，顺时针为正、逆时针为负，范围 -180 到 180。',
    '例如：标记当前指向右上方 45°，要转到正上方需要 -45° 或 315°，请填 -45。',
    '只输出一个角度数值，不要输出多解。',
    '',
    '输出 JSON：{"angle":-45.0,"confidence":0到1之间的小数}',
  ].filter(Boolean);

  return {
    system: BASE_SYSTEM,
    prompt: lines.join('\n'),
    schema: '{"angle":number,"confidence":number}',
  };
}

/** 单字符识别（切分后的逐字问询，准确率高于整串） */
export function singleCharPrompt(opts: { charset?: string; index?: number; total?: number } = {}): {
  system: string;
  prompt: string;
  schema: string;
} {
  const lines = [
    `这是验证码中被切分出的第 ${(opts.index ?? 0) + 1} 个字符${opts.total ? `（共 ${opts.total} 个）` : ''}。`,
    '只输出这 1 个字符本身，不要输出其他内容。',
    '若图中确实是空白或无法辨认，输出 "?"。',
    opts.charset ? `字符集限定为：${opts.charset}` : '',
    '注意 0/O、1/l/I、5/S、2/Z 的区分。',
    '',
    '输出 JSON：{"text":"单个字符","confidence":0到1之间的小数}',
  ].filter(Boolean);

  return {
    system: BASE_SYSTEM,
    prompt: lines.join('\n'),
    schema: '{"text":string,"confidence":number}',
  };
}

/** 按任务类型取默认提示词 */
export function promptForKind(kind: TaskKind): { system: string; prompt: string; schema: string } {
  switch (kind) {
    case 'image_text':
      return imageTextPrompt();
    case 'click_text':
      return clickTextPrompt();
    case 'icon_select':
      return iconSelectPrompt();
    case 'slide_gap':
      return slideGapPrompt();
    case 'rotate':
      return rotatePrompt();
    default:
      return imageTextPrompt();
  }
}
