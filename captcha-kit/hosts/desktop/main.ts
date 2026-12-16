/**
 * 后台服务入口 —— 可对外运营的验证码识别 API（零依赖，Node 原生 http）。
 *
 * 这是「集成到多个 app / 网站客户端」的唯一后端部署单元。
 *
 * 路由（全部挂在 /v1 下，为将来不兼容改动留退路）：
 *   GET  /health                  健康检查（免鉴权）
 *   GET  /v1/providers            列出当前 Provider 及能力
 *   POST /v1/solve                图片文字码（自动路由到降级链）
 *   POST /v1/solve/slide_gap      滑块缺口（端内纯算法）
 *   POST /v1/solve/rotate         旋转角度（端内纯算法）
 *   POST /v1/solve/click          点选/图标候选
 *   GET  /v1/usage                当前 key 用量
 *   GET  /v1/stats                统计报告（命中率/P95/平均置信度）
 *   # 管理（需 ADMIN_KEY，用于运营）
 *   GET    /admin/keys            列出所有 API key
 *   POST   /admin/keys            创建 API key
 *   DELETE /admin/keys/:key       停用 API key
 *
 * 鉴权：
 *   - 无 .data/apikeys.json 时放行所有请求（本地开发）
 *   - 有该文件时启用鉴权，客户端需带 Authorization: Bearer ck_xxx 或 X-API-Key
 *   - 每个 key 独立配额（次/天）+ 限流（次/分钟）
 *
 * 启动：
 *   node dist/server/server.js --port 8080
 *   或开发态：node hosts/desktop/main.ts --port 8080
 *
 * 环境变量：
 *   PORT                         监听端口（默认 8080）
 *   ADMIN_KEY                    管理接口密钥（不设则管理接口返回 403）
 *   CAPTCHA_AI_BASE_URL          OpenAI 兼容 baseURL
 *   CAPTCHA_AI_API_KEY           OpenAI 兼容 key
 *   CAPTCHA_AI_MODEL             模型名
 *   CAPTCHA_ANTHROPIC_API_KEY    Anthropic key（可选）
 *   CAPTCHA_ALLOW_ORIGIN         CORS 允许来源（默认 *）
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ProviderChain, chainFrom, isLocalFriendly } from '../../core/ai/provider-chain.ts';
import { ResultCache, FileBackedCache } from '../../core/ai/cache.ts';
import { OpenAICompatProvider, openAICompatFromEnv } from '../../core/ai/openai-compat.ts';
import { AnthropicProvider, anthropicFromEnv } from '../../core/ai/anthropic.ts';
import { OnnxLocalProvider } from '../../core/ai/onnx-local.ts';
import { createBackend, detectOrt } from '../../core/ai/inference-backend.ts';
import { decodeImage, decodeImageB64, resize, crop, toPngB64 } from '../../core/image/decode.ts';
import { detectSlideGap } from '../../core/image/slide.ts';
import { detectRotationAngle } from '../../core/image/rotate-detect.ts';
import { segmentChars, findClickCandidates } from '../../core/image/text.ts';
import { imageTextPrompt, slideGapPrompt, rotatePrompt, clickTextPrompt } from '../../core/ai/prompts.ts';
import { buildSlidePlan, buildRotatePlan, buildClickPlan, buildTypePlan } from '../../core/behavior/action-plan.ts';
import type { ImageMime } from '../../core/types.ts';
import { CaptchaError, overloaded } from '../../core/errors.ts';
import {
  authorize,
  isAuthEnabled,
  getKeyUsage,
  createApiKey,
  revokeApiKey,
  listApiKeys,
} from './auth.ts';
import { logRequest, recordStat, recordError, getStatsReport, flushStats } from './stats.ts';
import { CONSOLE_HTML } from './ui.ts';
import { probeBackend, type BackendCheck } from './doctor.ts';
import { SolveGate, OverloadedError } from './gate.ts';
import { SolveMetrics } from './metrics.ts';

const API_VERSION = '1.0.0';

const root = dirname(fileURLToPath(import.meta.url));

/**
 * 找到含 models/ 的根目录。
 *
 * 两种布局都要支持：
 *   源码树：hosts/desktop/main.ts → 根是 ../../（仓库根）
 *   部署产物：dist/server/server.js 是单文件 bundle，models/ 就在同级
 *             → 硬编码 ../../ 会跳到部署目录外面，自检报"找不到模型"
 *             （实测踩到：净室部署后 /health 报 backend=false、文字码全 503）
 */
function resolveAssetRoot(): string {
  const envDir = process.env.CAPTCHA_MODEL_DIR;
  if (envDir) return dirname(envDir.replace(/[\\/]models[\\/]?$/, ''));
  const cands = [join(root, '../..'), root, join(root, '../../..')];
  for (const c of cands) {
    if (existsSync(join(c, 'models'))) return c;
  }
  // 都找不到就返回源码树布局，让自检给出明确报错
  return join(root, '../..');
}

const assetRoot = resolveAssetRoot();

// ── 服务配置 ──────────────────────────────────────────────────────────────
const PORT = Number(process.env.PORT ?? parseArg('--port') ?? 8080);
const ALLOW_ORIGIN = process.env.CAPTCHA_ALLOW_ORIGIN ?? '*';
const MAX_BODY = 16 * 1024 * 1024; // 16MB，足够大图 base64

function parseArg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

// ── Provider 初始化（延迟，启动时不阻塞） ────────────────────────────────
let chain: ProviderChain | undefined;
/** 本地模型是否大小写不敏感（text_beta 的表现），供接口如实回报 */
let localCaseInsensitive = false;
/** 本地 OCR provider 的引用：点选候选要逐框标注，不能每次都重建会话 */
let localProvider: OnnxLocalProvider | undefined;

// ── 推理后端自检缓存 ──────────────────────────────────────────────────────
// 自检要起子进程（原生崩溃拦不住，只能隔离），所以 /health 不能每次都跑。
// 30s 内复用结果；/v1/doctor 强制刷新。
let backendCheck: BackendCheck | undefined;
let backendCheckedAt = 0;
const BACKEND_TTL_MS = 30_000;

function doctorTimeoutMs(): number {
  return Number(process.env.CAPTCHA_DOCTOR_TIMEOUT_MS ?? 20_000);
}

// ── 求解并发闸门 ──────────────────────────────────────────────────────────
// 默认 8 并发 + 32 排队。按 CPU 核数调：单核机器并发超过核数只会涨延迟。
//   CAPTCHA_MAX_CONCURRENT / CAPTCHA_MAX_QUEUE / CAPTCHA_MAX_QUEUE_WAIT_MS
const solveGate = new SolveGate({
  maxConcurrent: Number(process.env.CAPTCHA_MAX_CONCURRENT ?? 8),
  maxQueue: Number(process.env.CAPTCHA_MAX_QUEUE ?? 32),
  maxQueueWaitMs: Number(process.env.CAPTCHA_MAX_QUEUE_WAIT_MS ?? 10_000),
});

/** Prometheus 指标（服务端视角，与爬虫侧 ck_captcha_solve_ms 互补） */
const metrics = new SolveMetrics();

/** 过闸门执行求解；过载时转成 503 + Retry-After（由上层 catch 统一发响应） */
async function withGate<T>(fn: () => Promise<T>, kind = 'unknown'): Promise<T> {
  let release: (() => void) | undefined;
  const t0 = Date.now();
  try {
    release = await solveGate.acquire();
  } catch (e) {
    if (e instanceof OverloadedError) {
      metrics.reject(/排队/.test(e.message) ? 'queue_wait' : 'queue_full');
      const err = overloaded('服务过载：' + e.message, {
        retryAfterSec: e.retryAfterSec,
        gate: solveGate.stats,
      });
      // 让 503 带上 Retry-After，调用方/网关才能正确地退避
      (err as CaptchaError & { retryAfterSec?: number }).retryAfterSec = e.retryAfterSec;
      throw err;
    }
    throw e;
  }
  try {
    const r = await fn();
    metrics.observeSolve(kind, (Date.now() - t0) / 1000, { source: (r as { source?: string })?.source, ok: true });
    return r;
  } catch (e) {
    // 失败也要计量：否则 P95 只统计成功请求，看起来比实际更快
    metrics.observeSolve(kind, (Date.now() - t0) / 1000, { ok: false });
    throw e;
  } finally {
    release();
  }
}

async function cachedBackendCheck(): Promise<BackendCheck> {
  if (backendCheck && Date.now() - backendCheckedAt < BACKEND_TTL_MS) return backendCheck;
  backendCheck = await probeBackend({ root: assetRoot, timeoutMs: doctorTimeoutMs() });
  backendCheckedAt = Date.now();
  return backendCheck;
}

/**
 * 字符集健康检查：字符集是 ddddocr 的类别字典，坏了整条 OCR 都是噪音。
 * 判据：必须是单字符条目为主（允许各语言单字、控制符极少），否则视为损坏。
 */
function checkCharset(charset: { word?: unknown; channel?: unknown }): { ok: boolean; reason?: string; note?: string } {
  const w = charset?.word;
  if (!Array.isArray(w) || w.length === 0) return { ok: false, reason: 'word 字段缺失或为空' };
  let junk = 0;
  let alnum = 0;
  for (const c of w) {
    if (typeof c !== 'string' || c.length !== 1) junk++;
    else if (/^[A-Za-z0-9]$/.test(c)) alnum++;
  }
  const junkRatio = junk / w.length;
  if (junkRatio > 0.05) {
    return { ok: false, reason: `脏条目 ${junk}/${w.length}（${(junkRatio * 100).toFixed(1)}%），疑似解析损坏` };
  }
  if (alnum < 60) return { ok: false, reason: `字母数字仅 ${alnum} 个，字符集不完整` };
  return { ok: true, note: `(${w.length} 类, ${alnum} 字母数字)` };
}

async function initChain(): Promise<ProviderChain> {
  if (chain) return chain;

  const providers: Array<{ provider: unknown; priority: number; accepts?: (req: never) => boolean }> = [];

  // 1. 本地 ONNX 模型（探测 onnxruntime 可用性）
  try {
    const ort = await detectOrt();
    if (!ort) {
      console.log('[provider] 本地模型跳过（onnxruntime 不可用）');
    } else {
      // 模型与字符集必须配对：两个模型的类别数都是 8210（1 blank + 8209 字符）。
      // charset_old.json 是坏数据（8209 项里 3897 项脏字符、缺 A/K/a 等），
      // 拿它解任何模型都只会吐出逗号 —— 所以先做字符集健康检查，坏的直接拒绝加载。
      const candidates: Array<{ model: string; charset: string; variant: 'old' | 'beta' }> = [
        { model: 'text_beta.onnx', charset: 'charset_beta.json', variant: 'beta' },
        { model: 'text_old.onnx', charset: 'charset_old.json', variant: 'old' },
      ];

      for (const c of candidates) {
        const modelPath = join(assetRoot, 'models', c.model);
        const charsetPath = join(assetRoot, 'models', c.charset);
        if (!existsSync(modelPath) || !existsSync(charsetPath)) {
          console.log(`[provider] 跳过 ${c.model}（文件不存在）`);
          continue;
        }
        const charset = JSON.parse(readFileSync(charsetPath, 'utf8'));
        const health = checkCharset(charset);
        if (!health.ok) {
          console.warn(`[provider] 拒绝加载 ${c.charset}：${health.reason}`);
          continue;
        }
        const local = new OnnxLocalProvider({
          model: modelPath,
          charset,
          createBackend: (src) => createBackend(src, { ort: ort.ort, kind: ort.kind }),
          variant: c.variant,
        });
        providers.push({ provider: local, priority: 0, accepts: isLocalFriendly as never });
        // 留个引用给点选标注用（逐框 OCR），避免每次请求重建会话
        localProvider = local;
        console.log(`[provider] 本地模型已加载: ${c.model} + ${c.charset} (${ort.kind}) ${health.note}`);
        // text_beta 训练时按大小写不敏感处理，识别结果一律小写 —— 这点要如实告诉调用方
        if (c.variant === 'beta') localCaseInsensitive = true;
        break;
      }
    }
  } catch (e) {
    console.warn(`[provider] 本地模型加载失败：${(e as Error).message}`);
  }

  // 2. OpenAI 兼容（远程大模型）
  const openai = openAICompatFromEnv();
  if (openai) {
    providers.push({ provider: openai, priority: 1 });
    console.log(`[provider] OpenAI 兼容已配置: ${openai.id}`);
  }

  // 3. Anthropic（备选）
  const anthropic = anthropicFromEnv();
  if (anthropic) {
    providers.push({ provider: anthropic, priority: 2 });
    console.log(`[provider] Anthropic 已配置: ${anthropic.id}`);
  }

  if (providers.length === 0) {
    console.warn('[provider] 警告：没有任何远程 Provider，只有纯算法可用');
  }

  // 缓存：文件持久化（服务重启不丢）
  const cacheDir = join(root, '../../.cache');
  let cache: ResultCache;
  try {
    const { mkdirSync } = await import('node:fs');
    mkdirSync(cacheDir, { recursive: true });
    const file = join(cacheDir, 'results.json');
    cache = new ResultCache({
      storage: new FileBackedCache({
        read: () => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}),
        write: (data) => writeFileSync(file, JSON.stringify(data)),
      }),
    });
  } catch {
    cache = new ResultCache();
  }

  chain = chainFrom(
    providers.map((p) => p.provider as never),
    // CAPTCHA_DISABLE_CACHE=1：压测/排查时关掉结果缓存，测到的是真实推理成本。
    // 默认开着（同一张图重复求解直接命中，省 CPU）。
    { cache, useCache: process.env.CAPTCHA_DISABLE_CACHE !== '1' },
  );
  return chain;
}

// ── HTTP 工具 ─────────────────────────────────────────────────────────────
function sendJson(res: ServerResponse, status: number, data: unknown, extraHeaders: Record<string, string> = {}): void {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'access-control-allow-origin': ALLOW_ORIGIN,
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'content-type, authorization',
    ...extraHeaders,
  });
  res.end(body);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new CaptchaError('BAD_REQUEST' as never, `请求体超过 ${MAX_BODY} 字节`, undefined, 413));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** 请求开始时间注入（供日志用） */
interface Ctx {
  started: number;
  apiKeyMasked?: string;
  route: string;
}

// ── 路由处理 ──────────────────────────────────────────────────────────────
async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', `http://localhost:${PORT}`);
  const rawPath = url.pathname;
  // 去掉 /v1 前缀，统一按无版本路由处理
  const path = rawPath.startsWith('/v1') ? rawPath.slice(3) || '/' : rawPath;
  const ctx: Ctx = { started: Date.now(), route: rawPath };
  const headers = new Headers(req.headers as Record<string, string>);

  // CORS 预检（免鉴权）
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-origin': ALLOW_ORIGIN,
      'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
      'access-control-allow-headers': 'content-type, authorization, x-api-key',
    });
    res.end();
    return;
  }

  try {
    // ── 免鉴权：识别控制台（浏览器直接打开 / 或 /ui） ──
    if ((rawPath === '/' || rawPath === '/ui' || rawPath === '/ui/') && req.method === 'GET') {
      const body = CONSOLE_HTML;
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-length': Buffer.byteLength(body),
        'cache-control': 'no-cache',
      });
      res.end(body);
      return;
    }

    // ── 免鉴权：健康检查 ──
    if (rawPath === '/health' && req.method === 'GET') {
      const c = await initChain();
      const backend = await cachedBackendCheck();
      sendJson(res, 200, {
        // 后端自检没过时整体状态标 degraded，别让监控把"能起服务"当成"能识别"
        status: backend.ok ? 'ok' : 'degraded',
        version: API_VERSION,
        authEnabled: isAuthEnabled(),
        providers: c.listReady(),
        uptime: process.uptime(),
        // 压测/运维要看的内存占用（MB）
        rssMb: Math.round(process.memoryUsage().rss / 1048576),
        // 本地推理后端摘要（详细诊断走 /v1/doctor）
        backend: {
          ok: backend.ok,
          kind: backend.kind,
          ortVersion: backend.ortVersion,
          ortCommonVersion: backend.ortCommonVersion,
          modelContract: backend.modelContract,
          charsetOk: backend.charset?.ok,
          error: backend.error,
        },
        // 求解闸门状态：running 接近 maxConcurrent 时说明该扩容了
        gate: solveGate.stats,
      });
      return;
    }

    // ── 免鉴权：Prometheus 指标 ──
    // 与 /health 一样免鉴权：抓取端通常没有 token，且这些数字不含业务内容。
    if (rawPath === '/metrics' && req.method === 'GET') {
      const backend = await cachedBackendCheck();
      const g = solveGate.stats;
      metrics.setGauge('captcha_gate_running', g.running);
      metrics.setGauge('captcha_gate_queued', g.queued);
      metrics.setGauge('captcha_backend_ok', backend.ok ? 1 : 0);
      metrics.setGauge('captcha_charset_ok', backend.charset?.ok === false ? 0 : 1);
      metrics.setGauge('captcha_rss_bytes', Math.round(process.memoryUsage().rss));
      const body = metrics.render();
      res.writeHead(200, {
        'content-type': 'text/plain; version=0.0.4; charset=utf-8',
        'content-length': Buffer.byteLength(body),
      });
      res.end(body);
      return;
    }

    // ── 免鉴权：后端自检（部署前/CI 用；在子进程里探测，主进程不会被带崩） ──
    if ((rawPath === '/v1/doctor' || rawPath === '/doctor') && req.method === 'GET') {
      backendCheck = await probeBackend({ root: assetRoot, timeoutMs: doctorTimeoutMs() });
      backendCheckedAt = Date.now();
      sendJson(res, backendCheck.ok ? 200 : 503, {
        ok: backendCheck.ok,
        ...backendCheck,
        uptime: process.uptime(),
        rssMb: Math.round(process.memoryUsage().rss / 1048576),
      });
      return;
    }

    // ── 管理接口（ADMIN_KEY 鉴权，不走 API key 体系） ──
    if (rawPath.startsWith('/admin')) {
      await handleAdmin(req, res, rawPath, headers, ctx);
      return;
    }

    // ── 业务接口：鉴权 + 限流 + 配额 ──
    const auth = authorize(headers);
    if (!auth.ok) {
      sendJson(res, auth.status, { error: { code: 'UNAUTHORIZED', message: auth.message } });
      logRequest({ ts: nowIso(), route: rawPath, elapsedMs: Date.now() - ctx.started, status: auth.status, ok: false });
      recordError(rawPath);
      return;
    }
    if (auth.record) ctx.apiKeyMasked = maskKey(auth.record.key);

    // /v1/providers
    if (path === '/providers' && req.method === 'GET') {
      const c = await initChain();
      ok(res, ctx, { providers: c.listReady() });
      return;
    }

    // /v1/usage
    // 未启用 API key 体系时返回 200 + null（而不是 404）：
    // 控制台/调用方需要据此判断"配额未启用"而不是当成接口不存在
    if (path === '/usage' && req.method === 'GET') {
      if (!auth.record) {
        ok(res, ctx, { usage: null, note: '未启用 API key 配额（无 .data/apikeys.json），用量不计量' });
        return;
      }
      const usage = getKeyUsage(auth.record.key);
      ok(res, ctx, { usage });
      return;
    }

    // /v1/stats
    if (path === '/stats' && req.method === 'GET') {
      ok(res, ctx, getStatsReport());
      return;
    }

    // ── 四个求解路由：都过并发闸门 ──
    // 求解是 CPU 密集的同步工作，并发无上限只会让所有请求一起超时。
    // 闸门满了直接 503 + Retry-After，把过载信号明确还给调用方。
    if (path === '/solve' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req));
      const result = await withGate(() => solveImageText(body), 'image_text');
      ok(res, ctx, result, result as { confidence?: number; provider?: string; cached?: boolean; source?: string });
      return;
    }

    // /v1/solve/slide_gap
    if (path === '/solve/slide_gap' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req));
      const result = await withGate(() => solveSlideGap(body), 'slide_gap');
      ok(res, ctx, result, { confidence: result.confidence, source: result.source });
      return;
    }

    // /v1/solve/rotate
    if (path === '/solve/rotate' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req));
      const result = await withGate(() => solveRotate(body), 'rotate');
      ok(res, ctx, result, { confidence: result.confidence, source: result.source });
      return;
    }

    // /v1/solve/click
    if (path === '/solve/click' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req));
      const result = await withGate(() => solveClick(body), 'click_text');
      ok(res, ctx, result, { source: result.source });
      return;
    }

    sendJson(res, 404, { error: { code: 'NOT_FOUND', message: `路径 ${rawPath} 不存在` } });
    logRequest({ ts: nowIso(), route: rawPath, apiKeyMasked: ctx.apiKeyMasked, elapsedMs: Date.now() - ctx.started, status: 404, ok: false });
  } catch (e) {
    const err = e as CaptchaError;
    recordError(rawPath);
    if (err instanceof CaptchaError) {
      // 503（过载）带上 Retry-After，调用方才知道该等多久、或该换实例
      const retryAfter = (err as CaptchaError & { retryAfterSec?: number }).retryAfterSec;
      const headers: Record<string, string> = retryAfter !== undefined ? { 'retry-after': String(retryAfter) } : {};
      sendJson(res, err.httpStatus, { error: err.toJSON() }, headers);
      logRequest({ ts: nowIso(), route: rawPath, apiKeyMasked: ctx.apiKeyMasked, elapsedMs: Date.now() - ctx.started, status: err.httpStatus, ok: false });
    } else {
      sendJson(res, 500, {
        error: { code: 'INTERNAL', message: (err as Error).message },
      });
      logRequest({ ts: nowIso(), route: rawPath, apiKeyMasked: ctx.apiKeyMasked, elapsedMs: Date.now() - ctx.started, status: 500, ok: false });
    }
  }
}

/** 成功响应 + 统一记日志与统计 */
function ok(
  res: ServerResponse,
  ctx: Ctx,
  data: unknown,
  meta: { confidence?: number; provider?: string; cached?: boolean; source?: string } = {},
): void {
  const elapsedMs = Date.now() - ctx.started;
  sendJson(res, 200, data);
  logRequest({
    ts: nowIso(),
    route: ctx.route,
    apiKeyMasked: ctx.apiKeyMasked,
    provider: meta.provider,
    source: meta.source,
    confidence: meta.confidence,
    elapsedMs,
    status: 200,
    ok: true,
  });
  recordStat({
    route: ctx.route,
    provider: meta.provider,
    source: meta.cached ? 'cache' : meta.source,
    confidence: meta.confidence,
    elapsedMs,
  });
}

const nowIso = (): string => new Date().toISOString();
const maskKey = (k: string): string => k.slice(0, 6) + '...' + k.slice(-4);

// ── 管理接口 ──────────────────────────────────────────────────────────────
async function handleAdmin(
  req: IncomingMessage,
  res: ServerResponse,
  rawPath: string,
  headers: Headers,
  ctx: Ctx,
): Promise<void> {
  const adminKey = process.env.ADMIN_KEY;
  // 未配置 ADMIN_KEY：管理接口关闭
  if (!adminKey) {
    sendJson(res, 403, { error: { code: 'ADMIN_DISABLED', message: '管理接口未启用（未设置 ADMIN_KEY 环境变量）' } });
    return;
  }
  const provided = headers.get('x-admin-key') ?? headers.get('authorization')?.replace(/^Bearer /, '');
  if (provided !== adminKey) {
    sendJson(res, 401, { error: { code: 'UNAUTHORIZED', message: '管理密钥错误' } });
    logRequest({ ts: nowIso(), route: rawPath, elapsedMs: Date.now() - ctx.started, status: 401, ok: false });
    return;
  }

  // GET /admin/keys
  if (rawPath === '/admin/keys' && req.method === 'GET') {
    sendJson(res, 200, { keys: listApiKeys() });
    return;
  }

  // POST /admin/keys
  if (rawPath === '/admin/keys' && req.method === 'POST') {
    const body = JSON.parse(await readBody(req)) as { name?: string; dailyQuota?: number; rateLimit?: number };
    if (!body.name) {
      sendJson(res, 400, { error: { code: 'BAD_REQUEST', message: '缺少 name 字段' } });
      return;
    }
    const rec = createApiKey({ name: body.name, dailyQuota: body.dailyQuota, rateLimit: body.rateLimit });
    sendJson(res, 201, { key: rec.key, name: rec.name, dailyQuota: rec.dailyQuota, rateLimit: rec.rateLimit, note: '请妥善保存 key，仅创建时返回明文' });
    return;
  }

  // DELETE /admin/keys/:key
  const delMatch = /^\/admin\/keys\/(.+)$/.exec(rawPath);
  if (delMatch && req.method === 'DELETE') {
    const revoked = revokeApiKey(delMatch[1]);
    sendJson(res, revoked ? 200 : 404, revoked ? { revoked: true } : { error: { code: 'NOT_FOUND', message: 'key 不存在' } });
    return;
  }

  sendJson(res, 404, { error: { code: 'NOT_FOUND', message: '管理路径不存在' } });
}

// ── 业务处理 ──────────────────────────────────────────────────────────────
interface SolveBody {
  image?: string; // base64
  mime?: string;
  prompt?: string;
  length?: number;
  charset?: string;
  useLocal?: boolean; // 强制走本地
  withPlan?: boolean; // 返回可执行操作计划
  seed?: number;
}

async function solveImageText(body: SolveBody): Promise<unknown> {
  if (!body.image) throw new CaptchaError('BAD_REQUEST' as never, '缺少 image 字段', undefined, 400);

  const c = await initChain();
  const p = imageTextPrompt({ length: body.length, charset: body.charset });
  const req = {
    system: p.system,
    prompt: body.prompt ?? p.prompt,
    images: [{ base64: body.image, mime: (body.mime ?? 'image/png') as ImageMime }],
    timeoutMs: 45000,
  };

  const result = await c.solve(req as never);
  const text = result.text;
  const confidence = result.json ? (result.json as { confidence?: number }).confidence : undefined;
  const base = {
    text,
    confidence,
    provider: result.usedProviderId,
    cached: result.cached,
    elapsedMs: result.elapsedMs,
    // 本地 text_beta 大小写不敏感：站点若区分大小写，调用方需自行尝试大小写变体
    caseInsensitive: localCaseInsensitive && String(result.usedProviderId ?? '').includes('onnx-local'),
  };

  // withPlan=true：返回模拟人类输入的操作计划（逐字延迟）
  if (body.withPlan) {
    const plan = buildTypePlan({ text, confidence: confidence ?? 0.8, humanTyping: true, seed: body.seed });
    return { ...base, plan };
  }
  return base;
}

async function solveSlideGap(body: { bg?: string; piece?: string; maxSide?: number; withPlan?: boolean; seed?: number; minXRatio?: number }): Promise<unknown> {
  if (!body.bg) throw new CaptchaError('BAD_REQUEST' as never, '缺少 bg（背景图 base64）', undefined, 400);
  const started = Date.now();

  // 原图先解码，再手动按 maxSide 缩放 —— 这样同时拿到「原始尺寸」和「检测尺寸」，
  // 客户端才能把检测像素精确换算回页面上滑块的真实位移。
  const raw = await decodeImage(Buffer.from(body.bg, 'base64'));
  const maxSide = body.maxSide ?? 340;
  const longest = Math.max(raw.width, raw.height);
  const needScale = maxSide > 0 && longest > maxSide;
  const k = needScale ? maxSide / longest : 1; // original -> detection
  const bg = needScale
    ? resize(raw, Math.max(1, Math.round(raw.width * k)), Math.max(1, Math.round(raw.height * k)))
    : raw;
  const piece = body.piece ? await decodeImage(Buffer.from(body.piece, 'base64')) : undefined;
  const det = detectSlideGap(bg, {
    piece,
    minX: Math.max(1, Math.floor(bg.width * (body.minXRatio ?? 0.06))),
  });

  const base = {
    // 检测坐标系（缩放后）
    x: det.x, y: det.y, w: det.w, h: det.h,
    distance: det.distance,
    // 换算到原图像素
    distanceOriginal: Math.round(det.distance / k),
    xOriginal: Math.round(det.x / k),
    // 几何元信息：让调用方做精确坐标映射
    imageWidth: bg.width, imageHeight: bg.height,
    originalWidth: raw.width, originalHeight: raw.height,
    scale: k,
    confidence: det.confidence,
    elapsedMs: Date.now() - started,
    source: 'algorithm',
  };

  // withPlan=true：返回可直接回放的操作序列（轨迹坐标统一在「原图像素」空间）
  if (body.withPlan) {
    const plan = buildSlidePlan({
      gapX: Math.round(det.x / k), gapY: Math.round(det.y / k),
      gapW: Math.round(det.w / k), gapH: Math.round(det.h / k),
      imageWidth: raw.width, imageHeight: raw.height,
      sliderStartX: 0, sliderY: Math.round(det.y / k),
      originalWidth: raw.width, originalHeight: raw.height,
      style: 'human', seed: body.seed,
      confidence: det.confidence,
    });
    return { ...base, plan };
  }
  return base;
}

async function solveRotate(body: { image?: string; withPlan?: boolean; seed?: number; radius?: number }): Promise<unknown> {
  if (!body.image) throw new CaptchaError('BAD_REQUEST' as never, '缺少 image 字段', undefined, 400);
  const started = Date.now();
  const img = await decodeImage(Buffer.from(body.image, 'base64'));
  const det = detectRotationAngle(img, { targetAngle: 0 });

  const base = {
    angle: det.angle,
    confidence: det.confidence,
    imageWidth: img.width,
    imageHeight: img.height,
    elapsedMs: Date.now() - started,
    source: 'algorithm',
  };

  // withPlan=true：返回旋转拖动操作序列（弧线轨迹）
  if (body.withPlan) {
    const plan = buildRotatePlan({
      angle: det.angle,
      centerX: 0.5, centerY: 0.5,
      radius: body.radius ?? Math.round(img.width * 0.4),
      imageWidth: img.width, imageHeight: img.height,
      startAngle: 0, seed: body.seed,
      confidence: det.confidence,
    });
    return { ...base, plan };
  }
  return base;
}

// ── 点选语义：逐框 OCR 标注 + 按题干排序 ──────────────────────────────────
//
// 为什么做：算法只给"哪里像可点目标"，题干要的是"第 1 个点天、第 2 个点安"。
// 本地已有 OCR（text_beta），把每个候选框裁出来单独认一次，就有每个目标的内容，
// 再按题干顺序排。AI 不可用时这是唯一能给出"有序点击"的路径。
//
// 已知边界：
//   - 相邻字形可能被连通域合并成一个候选（实测 M4 并成一块），label 会是 "m4"；
//     匹配时按"包含该字符"处理，但一个点只能点一处，未命中的字符标 unmatched。
//   - 模型大小写不敏感，比对一律 uppercase。

interface LabeledCandidate {
  nx: number;
  ny: number;
  area: number;
  label?: string;
  labelConfidence?: number;
  /** 是否被题干成功匹配（用于统计 complete） */
  matched?: boolean;
}

/** 逐框 OCR，给每个候选打内容标签；没有本地模型时原样返回 */
async function labelClickCandidates(
  img: { width: number; height: number; data: Uint8Array; hasAlpha: boolean },
  candidates: Array<{ box: { x: number; y: number; w: number; h: number }; center: { x: number; y: number }; area: number }>,
): Promise<LabeledCandidate[]> {
  const local = localProvider;
  // 没有本地模型：保持原样（只给坐标，不标注）
  if (!local) return candidates.map((c) => ({ nx: c.center.x, ny: c.center.y, area: c.area }));

  /** 单块 OCR，返回文本与置信度 */
  const ocr = async (patch: Parameters<typeof toPngB64>[0]): Promise<{ text: string; conf: number }> => {
    const b64 = await toPngB64(patch);
    const ans = (await local.solve({
      system: '只输出 JSON',
      prompt: '识别这个字符',
      images: [{ base64: b64, mime: 'image/png' }],
    } as never)) as unknown as { text?: string; confidence?: number; json?: { confidence?: number } };
    return { text: String(ans.text ?? '').trim(), conf: ans.confidence ?? ans.json?.confidence ?? 0.5 };
  };

  const out: LabeledCandidate[] = [];
  const MAX_OUT = 12; // 候选爆炸保护

  // 拆分只在"明显异常宽"时才做：单个字形也可能被 segmentChars 误切成两块
  // （实测 17px 宽的单字符被切成 2 块，反而把好的标注搞坏）。
  const widths = candidates.map((c) => c.box.w).sort((a, b) => a - b);
  const medianW = widths.length ? widths[Math.floor(widths.length / 2)] : 0;

  for (const c of candidates) {
    if (out.length >= MAX_OUT) break;
    const b = c.box;
    if (b.w < 6 || b.h < 8) {
      // 太小的框认不出，别浪费推理，原样保留
      out.push({ nx: c.center.x, ny: c.center.y, area: c.area });
      continue;
    }

    try {
      const patch = crop(img as never, b.x, b.y, b.w, b.h);
      const { text, conf } = await ocr(patch);

      // 相邻字形会被连通域合并（实测 "M4" 并成一块）。只有宽度明显超过
      // 中位宽度、且切出来的子块尺寸都像字时，才认为值得拆。
      const anomalouslyWide = medianW > 0 && b.w > medianW * 1.8;
      if (text.length > 1 && anomalouslyWide) {
        const segs = segmentChars(patch);
        const plausible =
          segs.length >= 2 &&
          segs.length <= text.length + 1 &&
          segs.every((s) => s.box.w >= medianW * 0.4 && s.box.h >= medianW * 0.5);
        if (plausible) {
          for (const seg of segs) {
            if (out.length >= MAX_OUT) break;
            try {
              const sub = await ocr(seg.image);
              const cx = b.x + seg.box.x + seg.box.w / 2;
              const cy = b.y + seg.box.y + seg.box.h / 2;
              out.push({
                nx: cx / img.width,
                ny: cy / img.height,
                area: seg.box.w * seg.box.h,
                label: sub.text || undefined,
                labelConfidence: sub.text ? sub.conf : undefined,
              });
            } catch {
              /* 单个子块失败就跳过 */
            }
          }
          continue; // 已按子块输出，不再输出合并块
        }
      }

      out.push({
        nx: c.center.x,
        ny: c.center.y,
        area: c.area,
        label: text || undefined,
        labelConfidence: text ? conf : undefined,
      });
    } catch {
      // 单框识别失败不影响整体：这个候选就是"没标注"
      out.push({ nx: c.center.x, ny: c.center.y, area: c.area });
    }
  }

  return out;
}

/**
 * 兜底策略：候选框语义匹配不全时，改用「整图按已知字符数切分」再标注一次。
 *
 * 两种切分失败模式不同——候选框路径在合并字形上吃亏，整图路径在个别字符上会切错；
 * 谁匹配得多用谁，两个都不行就如实报 complete=false。
 */
async function labelByWholeImage(
  img: { width: number; height: number; data: Uint8Array; hasAlpha: boolean },
  expectedCount: number,
): Promise<LabeledCandidate[]> {
  const local = localProvider;
  if (!local || expectedCount <= 0) return [];
  try {
    const segs = segmentChars(img as never, { expectedCount });
    if (segs.length === 0) return [];
    const out: LabeledCandidate[] = [];
    for (const seg of segs) {
      try {
        const b64 = await toPngB64(seg.image);
        const ans = (await local.solve({
          system: '只输出 JSON',
          prompt: '识别这个字符',
          images: [{ base64: b64, mime: 'image/png' }],
        } as never)) as unknown as { text?: string; confidence?: number; json?: { confidence?: number } };
        const text = String(ans.text ?? '').trim();
        out.push({
          nx: (seg.box.x + seg.box.w / 2) / img.width,
          ny: (seg.box.y + seg.box.h / 2) / img.height,
          area: seg.box.w * seg.box.h,
          label: text || undefined,
          labelConfidence: text ? (ans.confidence ?? ans.json?.confidence ?? 0.5) : undefined,
        });
      } catch {
        /* 单块失败跳过 */
      }
    }
    return out;
  } catch {
    return [];
  }
}

/** 从请求取题干要求的字符序列：优先 labels[]，否则从 prompt 里抽 */
function clickTargets(body: { prompt?: string; labels?: string[] }): string[] {
  if (Array.isArray(body.labels) && body.labels.length > 0) {
    return body.labels.map((s) => String(s)).filter(Boolean);
  }
  if (body.prompt) {
    const cleaned = body.prompt.replace(/请|依次|按顺序|点击|选择|选出|图中|以下|所有的?|字符|文字|图标/g, ' ');
    const tokens = cleaned.match(/[\u4e00-\u9fa5]|[A-Za-z0-9]/g);
    if (tokens && tokens.length > 0) return tokens;
  }
  return [];
}

/**
 * 按题干顺序重排候选。
 * 每个要求字符找"标注里含该字符"的最近未占用候选；找不到就跳过，
 * 让调用方从 semantic.matched 看到"少匹配了几个"，而不是被悄悄补齐。
 */
function orderByRequested(cands: LabeledCandidate[], wanted: string[]): LabeledCandidate[] {
  const used = new Set<number>();
  const picked: LabeledCandidate[] = [];

  for (const want of wanted) {
    const w = want.toUpperCase();
    let best = -1;
    for (let i = 0; i < cands.length; i++) {
      if (used.has(i)) continue;
      const label = (cands[i].label ?? '').toUpperCase();
      if (!label) continue;
      if (label === w || (label.length > w.length && label.includes(w))) {
        best = i;
        break;
      }
    }
    if (best >= 0) {
      used.add(best);
      picked.push({ ...cands[best], matched: true });
    }
  }

  // 未匹配的候选附在末尾（matched=false），保持信息完整而不是丢弃
  for (let i = 0; i < cands.length; i++) {
    if (!used.has(i)) picked.push({ ...cands[i], matched: false });
  }
  return picked;
}

async function solveClick(body: { image?: string; prompt?: string; labels?: string[]; withPlan?: boolean; seed?: number }): Promise<unknown> {
  if (!body.image) throw new CaptchaError('BAD_REQUEST' as never, '缺少 image 字段', undefined, 400);
  const started = Date.now();
  const img = await decodeImage(Buffer.from(body.image, 'base64'));
  const candidates = findClickCandidates(img);

  // 如果配置了远程 Provider，可以让 AI 精确定位（候选 + 语义匹配）
  const c = await initChain();
  const p = clickTextPrompt({ labels: body.labels });
  try {
    const aiResult = await c.solve({
      system: p.system,
      prompt: p.prompt,
      images: [{ base64: body.image, mime: 'image/png' as ImageMime }],
      jsonSchema: p.schema,
      timeoutMs: 45000,
    } as never);
    const rawPoints = (aiResult.json as { points?: Array<{ x: number; y: number; label?: string; confidence?: number }> })?.points ?? [];
    const normPoints = rawPoints.map((pt) => ({
      nx: pt.x,
      ny: pt.y,
      label: pt.label,
      confidence: pt.confidence ?? aiResult.json ? ((aiResult.json as { confidence?: number }).confidence ?? 0.7) : 0.7,
    }));
    const base = {
      points: rawPoints,
      candidates: candidates.length,
      provider: aiResult.usedProviderId,
      elapsedMs: Date.now() - started,
      source: 'ai',
    };
    if (body.withPlan && normPoints.length > 0) {
      const plan = buildClickPlan({
        points: normPoints,
        imageWidth: img.width, imageHeight: img.height,
        startPixel: { x: 0, y: Math.round(img.height / 2) },
        seed: body.seed,
        confidence: normPoints[0]?.confidence ?? 0.7,
      });
      return { ...base, plan };
    }
    return base;
  } catch {
    // AI 不可用，退回纯算法候选；有本地模型时顺带做「逐框 OCR 标注 + 按题干排序」
    const labeled = await labelClickCandidates(img, candidates);

    // 默认左→右：候选原始顺序既不是 x 序也不是语义序（实测顺序按面积），必须显式排
    labeled.sort((a, b) => a.nx - b.nx);

    const wanted = clickTargets(body);
    let ordered = wanted.length > 0 ? orderByRequested(labeled, wanted) : undefined;
    let strategy = 'candidates';

    // 候选框语义匹配不全 → 整图按已知字符数再切一次，谁匹配得多用谁。
    // 两种切分失败模式不同（候选框怕合并字形，整图怕个别字符切错），互补。
    if (ordered && wanted.length > 0) {
      const got = ordered.filter((c) => c.matched).length;
      if (got < wanted.length) {
        const whole = await labelByWholeImage(img, wanted.length);
        if (whole.length > 0) {
          const alt = orderByRequested(whole.sort((a, b) => a.nx - b.nx), wanted);
          const altGot = alt.filter((c) => c.matched).length;
          if (altGot > got) {
            ordered = alt;
            strategy = 'whole-image';
          }
        }
      }
    }

    const normCands = ordered ?? labeled;

    const base: Record<string, unknown> = {
      points: normCands.map((c) => ({
        x: c.nx, y: c.ny, area: c.area,
        label: c.label,
        labelConfidence: c.labelConfidence,
      })),
      candidates: candidates.length,
      elapsedMs: Date.now() - started,
      source: labeled.some((c) => c.label) ? 'algorithm+ocr' : 'algorithm',
    };

    // 语义匹配结果：告诉调用方"按题排出来几个、几个没匹配上"，不假装全中
    if (ordered) {
      const matched = ordered.filter((c) => c.matched).length;
      base.semantic = {
        requested: wanted,
        matched,
        total: wanted.length,
        complete: matched === wanted.length,
        // 结果来自哪种切分：candidates（候选框）或 whole-image（整图切分兜底）
        strategy,
      };
    }

    if (body.withPlan && normCands.length > 0) {
      const plan = buildClickPlan({
        points: normCands.map((c) => ({ nx: c.nx, ny: c.ny, confidence: c.labelConfidence ?? 0.5 })),
        imageWidth: img.width, imageHeight: img.height,
        startPixel: { x: 0, y: Math.round(img.height / 2) },
        seed: body.seed,
        confidence: normCands[0]?.labelConfidence ?? 0.5,
      });
      return { ...base, plan };
    }
    return base;
  }
}

// ── 启动 ──────────────────────────────────────────────────────────────────
const server = createServer((req, res) => {
  void handle(req, res);
});

server.listen(PORT, () => {
  console.log(`\ncaptcha-kit 后台服务已启动`);
  console.log(`  监听: http://0.0.0.0:${PORT}`);
  console.log(`  识别控制台: http://127.0.0.1:${PORT}/ui   （浏览器直接打开）`);
  console.log(`  健康检查: GET /health`);
  console.log(`  求解接口:`);
  console.log(`    POST /solve            图片文字码`);
  console.log(`    POST /solve/slide_gap  滑块缺口`);
  console.log(`    POST /solve/rotate     旋转角度`);
  console.log(`    POST /solve/click      点选候选`);
  console.log(`\n  Provider 状态将在首次请求时初始化...\n`);
});

// 优雅关闭
process.on('SIGTERM', () => {
  console.log('\n收到 SIGTERM，正在关闭...');
  server.close(() => process.exit(0));
});
