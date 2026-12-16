/**
 * 推理后端自检（doctor）—— 在**子进程**里探测，主进程不会被带崩。
 *
 * 为什么必须子进程：
 *   `onnxruntime-node` 的 win32 预编译在某些版本上加载即 abort（0xC0000005），
 *   是进程级崩溃，try/catch 拦不住。同进程探测会把整个服务一起带走，
 *   所以这里 fork 一个子进程，让它在里面加载并跑一次 1x1x64x64 前向，
 *   父进程只看退出码与 stdout。
 *
 * 检查项：
 *   1. onnxruntime-node 能否 require
 *   2. 版本是否在已知可用集合内（1.31.x 在本机崩，1.19.2 验证可用）
 *   3. 能否创建 InferenceSession 并完成一次前向
 *   4. 模型文件是否存在、输入/输出名是否匹配 ddddocr 契约（input1 / 387）
 *   5. 字符集是否健康（脏条目比例、字母数字数量）
 *
 * 用在哪：
 *   - `GET /health` 的 backend 字段（不阻塞启动，首次请求时算）
 *   - `GET /v1/doctor`（运维/CI 直接查）
 *   - `scripts/doctor.mjs`（部署前自检，进程退出码即结论）
 */

import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** 已知在本机可用的 onnxruntime-node 版本；1.31.x 加载即崩（0xC0000005） */
export const KNOWN_GOOD_ORT = ['1.19.2', '1.19.1', '1.18.0', '1.17.3'];
/** 已知会崩的版本前缀，命中就直接判失败并给出可操作提示 */
export const KNOWN_BAD_ORT = ['1.31', '1.30'];

export interface BackendCheck {
  ok: boolean;
  /** 探测到的 onnxruntime-node 版本（读不到为 undefined） */
  ortVersion?: string;
  ortCommonVersion?: string;
  /** 'node' | 'wasm' | 'none' */
  kind: 'node' | 'wasm' | 'none';
  /** 子进程加载+前向耗时 */
  probeMs?: number;
  /** 模型契约是否匹配（input1 / 387） */
  modelContract?: { input: string; output: string; ok: boolean };
  charset?: { ok: boolean; length?: number; junk?: number; alnum?: number; reason?: string };
  /** 失败原因（可操作） */
  error?: string;
  /** 建议的修复动作 */
  hint?: string;
  /** 子进程是否异常退出（意味着原生崩溃，而不是普通异常） */
  crashed?: boolean;
}

const PROBE_SRC = `
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
try {
  const ort = require('onnxruntime-node');
  const ver = (() => {
    try { return require('onnxruntime-node/package.json').version; } catch { return undefined; }
  })();
  const commonVer = (() => {
    try { return require('onnxruntime-common/package.json').version; } catch { return undefined; }
  })();
  if (!ort?.InferenceSession?.create) {
    out({ stage: 'import', ok: false, error: 'InferenceSession.create 不可用', ver, commonVer });
    process.exit(0);
  }
  const modelPath = process.env.CK_DOCTOR_MODEL;
  if (!modelPath) {
    out({ stage: 'setup', ok: false, error: '未提供模型路径', ver, commonVer });
    process.exit(0);
  }
  const sess = await ort.InferenceSession.create(modelPath, { logSeverityLevel: 4 });
  // 跑一次最小前向，确认真的能算（只加载不算，很多坏二进制也能过）
  const W = 32, H = 64;
  const t = new ort.Tensor('float32', new Float32Array(H * W).fill(0.5), [1, 1, H, W]);
  const feed = {};
  feed[sess.inputNames[0]] = t;
  const res = await sess.run(feed);
  const first = res[sess.outputNames[0]];
  out({
    stage: 'infer',
    ok: true,
    ver, commonVer,
    input: sess.inputNames[0],
    output: sess.outputNames[0],
    dims: first?.dims,
  });
  process.exit(0);
} catch (e) {
  out({ stage: 'error', ok: false, error: String(e && e.message || e).slice(0, 300) });
  process.exit(0);
}
`;

export interface DoctorOptions {
  /** captcha-kit 根目录（用来找 models/） */
  root: string;
  /** 子进程超时，默认 20s（首次加载模型在慢盘上可能要几秒） */
  timeoutMs?: number;
  /** 要检查的模型文件名，默认按 beta → old 顺序挑第一个存在的 */
  modelFile?: string;
  charsetFile?: string;
}

function readVersion(pkgDir: string): string | undefined {
  try {
    return JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')).version;
  } catch {
    return undefined;
  }
}

/** 字符集健康检查（与宿主启动时的判据保持一致） */
export function inspectCharset(charsetPath: string): BackendCheck['charset'] {
  if (!existsSync(charsetPath)) return { ok: false, reason: '文件不存在: ' + charsetPath };
  try {
    const j = JSON.parse(readFileSync(charsetPath, 'utf8'));
    const w = j?.word;
    if (!Array.isArray(w) || w.length === 0) return { ok: false, reason: 'word 字段缺失或为空' };
    let junk = 0;
    let alnum = 0;
    for (const c of w) {
      if (typeof c !== 'string' || c.length !== 1) junk++;
      else if (/^[A-Za-z0-9]$/.test(c)) alnum++;
    }
    const ratio = junk / w.length;
    if (ratio > 0.05) {
      return { ok: false, length: w.length, junk, alnum, reason: `脏条目 ${junk}/${w.length}（${(ratio * 100).toFixed(1)}%），字符集疑似解析损坏` };
    }
    if (alnum < 60) return { ok: false, length: w.length, junk, alnum, reason: `字母数字仅 ${alnum} 个，字符集不完整` };
    return { ok: true, length: w.length, junk, alnum };
  } catch (e) {
    return { ok: false, reason: '解析失败: ' + (e as Error).message };
  }
}

/** 在子进程里探测推理后端。永不抛错，失败通过返回值表达。 */
export async function probeBackend(opts: DoctorOptions): Promise<BackendCheck> {
  const root = opts.root;
  const timeoutMs = opts.timeoutMs ?? 20000;

  // 1) 先做纯文件层检查（不需要子进程）
  const modelCandidates = opts.modelFile
    ? [opts.modelFile]
    : ['text_beta.onnx', 'text_old.onnx'];
  const charsetByModel: Record<string, string> = {
    'text_beta.onnx': 'charset_beta.json',
    'text_old.onnx': 'charset_old.json',
  };

  const modelFile = modelCandidates.find((m) => existsSync(join(root, 'models', m)));
  if (!modelFile) {
    return {
      ok: false,
      kind: 'none',
      error: 'models/ 下找不到可用模型（text_beta.onnx / text_old.onnx）',
      hint: '从 captcha-kit 仓库取 models/ 目录，或设置 CAPTCHA_MODEL_DIR 指向模型目录',
    };
  }
  const modelPath = join(root, 'models', modelFile);
  const charsetPath = join(root, 'models', opts.charsetFile ?? charsetByModel[modelFile] ?? 'charset_beta.json');
  const charset = inspectCharset(charsetPath);

  // 2) 看包装没装
  const ortPkg = join(root, 'node_modules', 'onnxruntime-node');
  const commonPkg = join(root, 'node_modules', 'onnxruntime-common');
  const ortVersion = readVersion(ortPkg);
  const ortCommonVersion = readVersion(commonPkg);

  if (!ortVersion) {
    return {
      ok: false,
      kind: 'none',
      ortCommonVersion,
      charset,
      error: '未安装 onnxruntime-node（本地推理不可用，文字码会退化为 503 NO_PROVIDER）',
      hint: '安装固定版本：npm i onnxruntime-node@1.19.2 onnxruntime-common@1.19.2（勿用 1.31.x，win32 预编译在本机会加载即崩）',
    };
  }

  const bad = KNOWN_BAD_ORT.find((v) => ortVersion.startsWith(v));
  if (bad) {
    return {
      ok: false,
      kind: 'node',
      ortVersion,
      ortCommonVersion,
      charset,
      error: `onnxruntime-node@${ortVersion} 属已知会崩溃的版本（加载即 0xC0000005）`,
      hint: '降级到 1.19.2：npm i onnxruntime-node@1.19.2 onnxruntime-common@1.19.2',
    };
  }

  // 3) 子进程实测：加载 + 一次前向
  const started = Date.now();
  const proc = spawn(process.execPath, ['--input-type=module', '-e', PROBE_SRC], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
    // 模型路径走环境变量：-e 模式下 process.argv 的位置在不同 Node 版本上不稳
    env: { ...process.env, CK_DOCTOR_MODEL: modelPath },
  });

  let stdout = '';
  let stderr = '';
  proc.stdout.on('data', (d) => (stdout += String(d)));
  proc.stderr.on('data', (d) => (stderr += String(d)));

  const exit = await new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      resolve({ code: null, signal: 'timeout' });
    }, timeoutMs);
    proc.on('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
    proc.on('error', () => {
      clearTimeout(timer);
      resolve({ code: null, signal: 'spawn_error' });
    });
  });
  const probeMs = Date.now() - started;

  // 4) 解析子进程结论
  let parsed: any = null;
  for (const line of stdout.trim().split('\n').reverse()) {
    if (!line.trim().startsWith('{')) continue;
    try {
      parsed = JSON.parse(line);
      break;
    } catch {
      /* keep looking */
    }
  }

  // 非 0 退出且没有结构化输出 = 原生崩溃（不是普通异常）
  if (exit.signal === 'timeout') {
    return {
      ok: false, kind: 'node', ortVersion, ortCommonVersion, charset, probeMs,
      error: `自检超时（>${timeoutMs}ms）：加载模型或前向卡住`,
      hint: '检查模型文件是否完整；慢盘可调大 CAPTCHA_DOCTOR_TIMEOUT_MS',
    };
  }
  if (exit.signal === 'spawn_error') {
    return { ok: false, kind: 'node', ortVersion, ortCommonVersion, charset, probeMs, error: '无法启动自检子进程' };
  }
  if (!parsed) {
    const crashed = exit.code !== 0 && exit.code !== null;
    return {
      ok: false, kind: 'node', ortVersion, ortCommonVersion, charset, probeMs, crashed,
      error: crashed
        ? `加载即崩溃（退出码 ${exit.code}，无结构化输出）：原生代码 abort，通常就是版本不兼容`
          + (stderr ? '；stderr: ' + stderr.trim().split('\n')[0].slice(0, 120) : '')
        : '自检子进程无结果输出',
      hint: '降级到已验证版本：npm i onnxruntime-node@1.19.2 onnxruntime-common@1.19.2',
    };
  }
  if (!parsed.ok) {
    return {
      ok: false, kind: 'node', ortVersion, ortCommonVersion, charset, probeMs,
      error: `[${parsed.stage}] ${parsed.error}`,
      hint: parsed.stage === 'import' ? 'onnxruntime 模块损坏，重装固定版本' : '模型文件可能损坏或与该版本不兼容',
    };
  }

  const contractOk = parsed.input === 'input1' && parsed.output === '387';
  const result: BackendCheck = {
    ok: contractOk && charset.ok !== false,
    kind: 'node',
    ortVersion,
    ortCommonVersion,
    probeMs,
    modelContract: { input: parsed.input, output: parsed.output, ok: contractOk },
    charset,
  };
  if (!contractOk) {
    result.error = `模型张量名与 ddddocr 契约不符（期望 input1/387，实际 ${parsed.input}/${parsed.output}）`;
    result.hint = '确认用的是 ddddocr 导出的模型（input1 → 387）';
  } else if (charset.ok === false) {
    result.error = '字符集不健康：' + charset.reason;
    result.hint = '改用 charset_beta.json；charset_old.json 是坏数据（缺字母、含 3897 条脏项）';
  }
  return result;
}

/** 版本组合是否符合"已验证可用"（用于 doctor 的通过判定） */
export function isKnownGoodCombo(ort?: string, common?: string): boolean {
  if (!ort) return false;
  if (!KNOWN_GOOD_ORT.includes(ort)) return false;
  // common 允许同版本或更新（API 向后兼容），但记录在报告里
  if (!common) return false;
  return true;
}
