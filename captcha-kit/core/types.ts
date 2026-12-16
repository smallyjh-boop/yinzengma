/**
 * 统一类型层 —— 三端共用。
 *
 * 设计约束：
 *  1. 任何跨端传递的数据必须是 JSON 可序列化（不能有 Date/Map/Set/Buffer）。
 *  2. 坐标一律「归一化 0~1」（左上原点），配合原图宽高换算像素。
 *  3. 图像一律 base64（不含 data: 前缀），可带 mime。
 */

// ── 任务类型 ──────────────────────────────────────────────────────────────
export const TaskKind = {
  ImageText: 'image_text',
  ClickText: 'click_text',
  IconSelect: 'icon_select',
  SlideGap: 'slide_gap',
  Rotate: 'rotate',
} as const;
export type TaskKind = (typeof TaskKind)[keyof typeof TaskKind];

export const ALL_TASK_KINDS: TaskKind[] = [
  TaskKind.ImageText,
  TaskKind.ClickText,
  TaskKind.IconSelect,
  TaskKind.SlideGap,
  TaskKind.Rotate,
];

// ── 图像 ──────────────────────────────────────────────────────────────────
export type ImageMime = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' | 'image/bmp';

export interface ImageInput {
  /** base64（无 data: 前缀）；也接受原始 data URL，内部会剥离 */
  base64: string;
  mime?: ImageMime;
  width?: number;
  height?: number;
}

/** 归一化点 */
export interface NormalizedPoint {
  /** 0~1，相对宽度 */
  x: number;
  /** 0~1，相对高度 */
  y: number;
}

/** 像素点（四舍五入后的整数，供直接注入鼠标事件） */
export interface PixelPoint {
  x: number;
  y: number;
}

export interface Region extends NormalizedPoint {
  w: number;
  h: number;
}

// ── 单个任务 ──────────────────────────────────────────────────────────────
export interface CaptchaTask {
  kind: TaskKind;
  /** 主图：文字码 / 点选底图 / 滑块背景 */
  image: ImageInput;
  /** 辅助图：滑块拼图块、旋转外圈、图标候选面板 */
  auxImage?: ImageInput;
  /** 自然语言提示，如「请点击图中的所有汉字」「拖动滑块完成拼图」 */
  prompt?: string;
  /** 已知顺序提示，如点选「天安门」按字序 */
  ordered?: boolean;
  /** 目标数量（点选/图标选择），用于校验结果个数 */
  expectedCount?: number;
  /** 候选标签（图标选择：身份标签列表；点选：目标文字列表） */
  labels?: string[];
  /** 业务侧透传，不影响求解 */
  extra?: Record<string, unknown>;
}

// ── 单个结果 ──────────────────────────────────────────────────────────────
export interface ClickTarget {
  point: NormalizedPoint;
  /** 该点的语义标签，如「天」「安」 */
  label?: string;
  confidence: number;
}

export interface SlotBox {
  region: Region;
  confidence: number;
}

export interface SolveResult {
  kind: TaskKind;
  ok: boolean;
  /** 识别出的文本（image_text） */
  text?: string;
  /** 点选/图标目标（click_text / icon_select） */
  points?: ClickTarget[];
  /** 缺口框（slide_gap） */
  slot?: SlotBox;
  /** 滑块需要拖动的水平距离（像素，基于传入图宽） */
  distance?: number;
  /** 旋转角度：建议传入的是「需要将 auxImage 旋转多少度对齐」，单位度，[-180,180] */
  angle?: number;
  /** 0~1 */
  confidence: number;
  /** 由哪个策略产出：ai / template / rule / manual */
  source: SolveStrategy;
  /** AI provider 标识，如 openai-compat:gpt-4o-mini */
  provider?: string;
  /** 服务端耗时 ms */
  elapsedMs: number;
  /** 该次求解的 trace id，可用于落盘回溯 */
  traceId: string;
  /** 失败原因 / 归因（ok=false 时必有） */
  reason?: string;
  /** 中间产物，仅在 debug 时返回 */
  debug?: SolveDebug;
}

export const SolveStrategy = {
  Ai: 'ai',
  Template: 'template',
  Rule: 'rule',
  Manual: 'manual',
} as const;
export type SolveStrategy = (typeof SolveStrategy)[keyof typeof SolveStrategy];

export interface SolveDebug {
  /** 预处理后（二值）图像的 base64 PNG */
  preprocessed?: string;
  /** 切分出的字符小图 base64 PNG 数组 */
  segments?: string[];
  /** 每个候选通道的原始回答文本 */
  rawAnswers?: string[];
  /** 缺口检测的列能量曲线（降采样后） */
  columnEnergy?: number[];
  /** 各策略尝试记录 */
  attempts?: StrategyAttempt[];
}

export interface StrategyAttempt {
  strategy: SolveStrategy;
  provider?: string;
  ok: boolean;
  confidence: number;
  elapsedMs: number;
  reason?: string;
}

// ── 能力矩阵 ──────────────────────────────────────────────────────────────
export interface AiCapabilities {
  /** 是否支持视觉输入 */
  vision: boolean;
  /** 支持的出图 mime */
  mimes: ImageMime[];
  /** 是否支持严格 JSON 输出 */
  jsonMode: boolean;
  /** 单图最大边长（像素），0 表示不限 */
  maxImageSide: number;
  /** 是否支持多图同请求 */
  multiImage: boolean;
}

export interface ProviderInfo {
  /** 形如 openai-compat:gpt-4o-mini */
  id: string;
  label: string;
  capabilities: AiCapabilities;
  /** 是否可用（配置齐全） */
  ready: boolean;
  /** 不可用原因 */
  reason?: string;
}

// ── 求解请求/响应（协议用） ───────────────────────────────────────────────
export interface SolveRequest {
  task: CaptchaTask;
  /** 覆盖默认策略链，如 ['ai','template','rule'] */
  strategyChain?: SolveStrategy[];
  /** 强制指定 provider id */
  providerId?: string;
  debug?: boolean;
  /** 客户端标识（用于限速与统计） */
  clientId?: string;
}

export interface SolveResponse {
  result: SolveResult;
  /** 服务端版本 */
  serverVersion: string;
}

// ── 行为轨迹 ──────────────────────────────────────────────────────────────
export interface MovePoint {
  /** 相对起点的瞬时位移（像素） */
  dx: number;
  /** 时间戳（相对起点的 ms，单调递增） */
  t: number;
  /** 压力（触屏用），0~1 */
  p?: number;
}

export interface TrackOptions {
  /** 目标距离（像素） */
  distance: number;
  /** 总时长（ms），不传则按距离推算 */
  durationMs?: number;
  /** 采样点数量 */
  steps?: number;
  /** 随机种子，同样的种子出同样的轨迹，便于回归 */
  seed?: number;
  /** 轨迹风格 */
  style?: TrackStyle;
  /** 纵向偏移幅度（px），0 则纯水平 */
  jitterY?: number;
}

export const TrackStyle = {
  /** 人类手抖：抖动 + 轻微过冲 + 末端回拉 */
  Human: 'human',
  /** 匀速直线，最不像人但最稳 */
  Linear: 'linear',
  /** 先快后慢，模拟惯性 */
  Inertial: 'inertial',
} as const;
export type TrackStyle = (typeof TrackStyle)[keyof typeof TrackStyle];

export interface TrackResult {
  points: MovePoint[];
  /** 实际总位移（含过冲回调后的净值） */
  totalDx: number;
  durationMs: number;
}
