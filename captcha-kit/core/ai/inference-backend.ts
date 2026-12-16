/**
 * 推理后端适配 —— 把 onnxruntime 注入到纯 TS 核心。
 *
 * 设计：核心 ddddocr.ts 只做数据变换，运行时在这里接入。
 * 用动态 import，保证「没有装 onnxruntime 时其余功能完全可用」。
 *
 * 后端选择（首次调用时按环境自动探测，也可手动指定）：
 *   'node'   → onnxruntime-node   （桌面/服务端，快）
 *   'wasm'   → onnxruntime-web/wasm（通用兜底，慢但处处可跑）
 *   'webgpu' → onnxruntime-web/webgpu（浏览器 GPU 加速）
 */

import type { InferenceBackend } from './ddddocr.ts';

export type BackendKind = 'node' | 'wasm' | 'webgpu';

export interface BackendOptions {
  kind?: BackendKind;
  /** onnxruntime 模块注入（已预加载时直接传，避免动态 import） */
  ort?: unknown;
  /** 执行提供者，如 ['cpu'] / ['webgpu'] */
  executionProviders?: string[];
}

/** 已加载的 onnxruntime 会话接口（结构化类型，避免依赖 ort 类型包） */
interface OrtSession {
  inputNames: string[];
  outputNames: string[];
  run(feed: Record<string, OrtTensorLike>): Promise<Record<string, OrtTensorLike>>;
  release?(): void;
}
interface OrtTensorLike {
  data: Float32Array | Int32Array | Uint8Array;
  dims: number[];
}
interface OrtModule {
  InferenceSession: {
    create(source: string | Uint8Array, opts?: Record<string, unknown>): Promise<OrtSession>;
  };
  Tensor: new (type: string, data: Float32Array, dims: number[]) => OrtTensorLike;
}

/** 从 ddddocr 输出名约定推断：text 模型输入 input1 / 输出 387；det 模型输入 images */
function pickNames(session: OrtSession): { input: string; output: string } {
  const input = session.inputNames[0] ?? 'input1';
  const output = session.outputNames[0] ?? '387';
  return { input, output };
}

/**
 * 用指定 onnxruntime 模块创建后端。
 * ort 必须由调用方提供（core 保持零依赖，不在 core 里 import onnxruntime）。
 */
export async function createBackend(
  modelSource: Uint8Array | string,
  opts: BackendOptions = {},
): Promise<InferenceBackend> {
  const ort = opts.ort as OrtModule | undefined;
  if (!ort || typeof ort.InferenceSession?.create !== 'function') {
    throw new Error('createBackend 需要 opts.ort 注入 onnxruntime 模块');
  }
  const eps = opts.executionProviders ?? (opts.kind === 'webgpu' ? ['webgpu'] : opts.kind === 'node' ? ['cpu'] : ['wasm']);
  const session = await ort.InferenceSession.create(modelSource as string, {
    executionProviders: eps,
    graphOptimizationLevel: 'all',
  });
  const { input, output } = pickNames(session);

  return {
    inputName: () => input,
    async run(tensor, width, height) {
      const t = new ort.Tensor('float32', tensor, [1, 1, height, width]);
      const res = await session.run({ [input]: t });
      const out = res[output];
      const dims = out.dims;
      // 输出形如 [S, B, C] 或 [B, S, C]
      let seq: number;
      let classes: number;
      if (dims.length === 3) {
        if (dims[1] === 1) {
          seq = dims[0];
          classes = dims[2];
        } else {
          seq = dims[1];
          classes = dims[2];
        }
      } else if (dims.length === 2) {
        seq = dims[0];
        classes = dims[1];
      } else {
        seq = 0;
        classes = 0;
      }
      return { data: out.data as Float32Array, seq, classes };
    },
    dispose: () => session.release?.(),
  };
}

/**
 * 自动探测并加载 onnxruntime。
 * 返回 undefined 表示环境没装，调用方应降级到大模型/纯算法。
 */
export async function detectOrt(): Promise<{ ort: OrtModule; kind: BackendKind } | undefined> {
  // Node 端
  const g = globalThis as { process?: { versions?: { node?: string } } };
  if (g.process?.versions?.node) {
    try {
      const mod = (await import(/* @vite-ignore */ 'onnxruntime-node')) as unknown as OrtModule;
      if (mod?.InferenceSession?.create) return { ort: mod, kind: 'node' };
    } catch {
      /* 未安装，尝试 wasm */
    }
  }
  try {
    const mod = (await import(/* @vite-ignore */ 'onnxruntime-web')) as unknown as OrtModule;
    if (mod?.InferenceSession?.create) return { ort: mod, kind: 'wasm' };
  } catch {
    return undefined;
  }
  return undefined;
}
