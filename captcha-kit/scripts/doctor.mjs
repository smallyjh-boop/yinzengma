/**
 * 部署前自检（CI / Docker build / 上线前跑一次）。
 *
 * 退出码：0 = 可上线；1 = 有阻塞项。
 *
 * 检查：
 *   1. Node 版本（原生跑 TS 需要 22.6+）
 *   2. 推理后端：onnxruntime 版本 + 子进程实测（加载 + 一次前向）
 *   3. 模型契约（input1 / 387）与字符集健康
 *   4. dist 产物是否与源码同步（防止部署到陈旧构建）
 *   5. 可选：--service=http://127.0.0.1:8080 时检查线上 /health
 *
 * 跑法：
 *   node scripts/doctor.mjs
 *   node scripts/doctor.mjs --service=http://127.0.0.1:8080
 *   CAPTCHA_DOCTOR_TIMEOUT_MS=40000 node scripts/doctor.mjs
 */
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { probeBackend, isKnownGoodCombo, KNOWN_GOOD_ORT } from '../hosts/desktop/doctor.ts';

const ROOT = join(import.meta.dirname, '..');
const service = (process.argv.find((a) => a.startsWith('--service=')) ?? '').split('=')[1];

const results = [];
function record(name, ok, detail, hint) {
  results.push({ name, ok, detail, hint });
  const mark = ok ? '✓' : '✗';
  console.log(`  ${mark} ${name.padEnd(22)} ${detail}`);
  if (!ok && hint) console.log(`    → ${hint}`);
}

console.log('\ncaptcha-kit 部署前自检');
console.log('  root: ' + ROOT + '\n');

// ── 1) Node 版本 ──
const major = Number(process.versions.node.split('.')[0]);
const minor = Number(process.versions.node.split('.')[1]);
const nodeOk = major > 22 || (major === 22 && minor >= 6);
record(
  'node',
  nodeOk,
  process.versions.node,
  nodeOk ? null : '需要 Node >= 22.6（原生执行 TypeScript），或改用 dist/ 产物',
);

// ── 2)+3) 推理后端（子进程实测，含模型与字符集） ──
const backend = await probeBackend({ root: ROOT, timeoutMs: Number(process.env.CAPTCHA_DOCTOR_TIMEOUT_MS ?? 20000) });
record(
  'inference backend',
  backend.ok,
  backend.ok
    ? `${backend.kind} ort=${backend.ortVersion} common=${backend.ortCommonVersion} 前向 ${backend.probeMs}ms`
    : (backend.error ?? '未知失败'),
  backend.hint,
);
if (backend.modelContract) {
  record(
    'model contract',
    backend.modelContract.ok,
    `${backend.modelContract.input} → ${backend.modelContract.output}`,
    backend.modelContract.ok ? null : '期望 ddddocr 契约 input1 → 387',
  );
}
if (backend.charset) {
  record(
    'charset',
    backend.charset.ok !== false,
    backend.charset.ok
      ? `${backend.charset.length} 类，字母数字 ${backend.charset.alnum}`
      : (backend.charset.reason ?? '不健康'),
    backend.charset.ok === false ? '改用 charset_beta.json' : null,
  );
}
if (backend.ortVersion && !isKnownGoodCombo(backend.ortVersion, backend.ortCommonVersion)) {
  record(
    'version combo',
    false,
    `ort=${backend.ortVersion} common=${backend.ortCommonVersion} 不在已验证集合内`,
    '已验证组合：onnxruntime-node@' + KNOWN_GOOD_ORT[0] + ' + onnxruntime-common@' + KNOWN_GOOD_ORT[0],
  );
} else if (backend.ortVersion) {
  record('version combo', true, `ort=${backend.ortVersion} common=${backend.ortCommonVersion}（已验证）`);
}

// ── 4) dist 是否陈旧 ──
const distServer = join(ROOT, 'dist', 'server', 'server.js');
const srcEntry = join(ROOT, 'hosts', 'desktop', 'main.ts');
if (!existsSync(distServer)) {
  record('dist 产物', true, '无 dist/（部署源码即可，跳过）');
} else {
  const distAge = statSync(distServer).mtimeMs;
  const srcAge = statSync(srcEntry).mtimeMs;
  const stale = distAge < srcAge;
  // dist 里的模型组合也必须是对的：坏字符集会静默输出乱码
  const distCharset = join(ROOT, 'dist', 'server', 'models', 'charset_old.json');
  const distHasBeta = existsSync(join(ROOT, 'dist', 'server', 'models', 'text_beta.onnx'));
  record(
    'dist 产物',
    !stale && distHasBeta,
    stale
      ? `dist 早于源码 ${Math.round((srcAge - distAge) / 60000)} 分钟，属陈旧构建`
      : distHasBeta
        ? '与源码同步，含 beta 模型'
        : '不含 text_beta.onnx（内置的是有缺陷的 old 组合）',
    stale || !distHasBeta ? '重建：node build.mts --target=server' : null,
  );
  void distCharset;
}

// ── 5) 可选：线上服务 ──
if (service) {
  try {
    const r = await fetch(service.replace(/\/$/, '') + '/health', { signal: AbortSignal.timeout(8000) });
    const j = await r.json();
    record(
      'service /health',
      j.status === 'ok' && (j.backend?.ok ?? false),
      `status=${j.status} providers=${j.providers?.length ?? 0} backend=${j.backend?.ok ?? '?'} rss=${j.rssMb ?? '?'}MB`,
      j.status !== 'ok' ? '看 /v1/doctor 拿详细原因' : null,
    );
  } catch (e) {
    record('service /health', false, '不可达: ' + (e && e.message), '确认服务已启动且端口正确');
  }
}

// ── 汇总 ──
const failed = results.filter((r) => !r.ok);
console.log('');
if (failed.length === 0) {
  console.log('自检通过 ✓ 可以上线');
  process.exit(0);
}
console.log(`自检未通过：${failed.length} 项阻塞`);
for (const f of failed) console.log('  ✗ ' + f.name + '：' + f.detail);
process.exit(1);
