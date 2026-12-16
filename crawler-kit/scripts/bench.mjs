/**
 * 压测：captcha-kit 并发求解吞吐 + crawler-kit 网关并发任务。
 *
 * 零依赖（Node 内置 fetch + 自建统计），不需要 autocannon/wrk。
 *
 * 指标：QPS、P50/P95/P99、错误率、进程 RSS、CPU 时间。
 * 通过标准：错误率 < 1%，且 P95 在超时阈值内。
 *
 * 跑法：
 *   node scripts/bench.mjs                    # 默认：captcha 200 次 / 并发 8，gateway 60 任务 / 并发 6
 *   node scripts/bench.mjs --captcha-n=500 --concurrency=16
 *   CK_CAPTCHA_ENDPOINT=... node scripts/bench.mjs
 *
 * 前置：captcha-kit 起在 :8080（文字码需本地 ONNX 可用）；网关压测需要 crawler-kit serve 已起。
 */
import { readFileSync, existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const CAPTCHA = process.env.CK_CAPTCHA_ENDPOINT ?? 'http://127.0.0.1:8080';
const GATEWAY = process.env.CK_GATEWAY_ENDPOINT ?? 'http://127.0.0.1:7788';
const TOKEN = process.env.CK_API_TOKEN ?? 'dev-token';

function arg(name, dflt) {
  const hit = process.argv.find((a) => a.startsWith('--' + name + '='));
  return hit ? Number(hit.split('=')[1]) : dflt;
}

const CAPTCHA_N = arg('captcha-n', 200);
const GATEWAY_N = arg('gateway-n', 60);
const CONC = arg('concurrency', 8);
const GATEWAY_CONC = arg('gateway-concurrency', 6);
const CAPTCHA_TIMEOUT = arg('timeout-ms', 15000);
const JOB_TIMEOUT = arg('job-timeout-ms', 60000);
/** >0 时额外做一次并发扫描，找容量拐点 */
const SWEEP_N = arg('sweep-n', 0);
const SWEEP_LEVELS = [1, 4, 8, 16, 32];
/** P95 上限（毫秒）：超过即判压测不达标 */
const P95_LIMIT = arg('p95-limit', 4000);
const ERR_LIMIT = 0.01; // 错误率 < 1%
const NODE = process.execPath;

const GEN = join(ROOT, '..', 'captcha-kit', 'fixtures', 'gen');
const CLICK = join(ROOT, '..', 'captcha-kit', 'fixtures', 'click');

const b64 = (dir, f) => readFileSync(join(dir, f)).toString('base64');

/** 压测素材：四类题各取一组，轮转使用（避免缓存命中导致数据失真） */
const slideTruth = JSON.parse(readFileSync(join(GEN, 'slide_truth.json'), 'utf8'));
const rotateTruth = JSON.parse(readFileSync(join(GEN, 'rotate_truth.json'), 'utf8'));
const textTruth = JSON.parse(readFileSync(join(GEN, 'text_truth.json'), 'utf8'));
const clickFiles = ['click_0.png', 'click_2.png', 'click_4.png', 'click_6.png', 'click_hard_lines_1.png', 'click_hard_invert_2.png'];

const SLIDE_POOL = slideTruth.map((t) => ({ route: '/v1/solve/slide_gap', body: { bg: b64(GEN, t.bg), piece: b64(GEN, t.piece) }, truth: t.gap_x }));
const ROTATE_POOL = rotateTruth.map((t) => ({ route: '/v1/solve/rotate', body: { image: b64(GEN, t.file) }, truth: t.angle }));
const TEXT_POOL = textTruth.map((t) => ({ route: '/v1/solve', body: { image: b64(GEN, t.file) }, truth: t.text }));
const CLICK_POOL = clickFiles.map((f) => ({ route: '/v1/solve/click', body: { image: b64(CLICK, f) }, truth: null }));

const POOL = [...SLIDE_POOL, ...ROTATE_POOL, ...TEXT_POOL, ...CLICK_POOL];

// ── 统计 ─────────────────────────────────────────────────────────────────
class Stat {
  constructor(name) {
    this.name = name;
    this.lat = [];
    this.ok = 0;
    this.err = 0;
    this.errKinds = new Map();
  }
  add(ms, error) {
    this.lat.push(ms);
    if (error) {
      this.err++;
      const k = String(error).slice(0, 80);
      this.errKinds.set(k, (this.errKinds.get(k) ?? 0) + 1);
    } else this.ok++;
  }
  pct(p) {
    if (this.lat.length === 0) return 0;
    const s = [...this.lat].sort((a, b) => a - b);
    const i = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
    return s[i];
  }
  get total() {
    return this.ok + this.err;
  }
  get errRate() {
    return this.total ? this.err / this.total : 0;
  }
  get mean() {
    return this.lat.length ? this.lat.reduce((a, b) => a + b, 0) / this.lat.length : 0;
  }
  report(qps, durMs) {
    const lines = [];
    lines.push(`  ${this.name}`);
    lines.push(`    请求        ${this.total}（ok ${this.ok} / err ${this.err}）`);
    lines.push(`    错误率      ${(this.errRate * 100).toFixed(2)}%`);
    lines.push(`    QPS         ${qps.toFixed(1)}（总耗时 ${(durMs / 1000).toFixed(1)}s）`);
    lines.push(`    延迟        mean ${this.mean.toFixed(0)}ms  P50 ${this.pct(50)}ms  P95 ${this.pct(95)}ms  P99 ${this.pct(99)}ms  max ${Math.max(...this.lat)}ms`);
    for (const [k, v] of [...this.errKinds.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5)) {
      lines.push(`    err×${v}     ${k}`);
    }
    return lines.join('\n');
  }
}

/** 固定并发 worker：所有 worker 共享一个游标，跑满 N 次 */
async function runPool(n, conc, task, stat) {
  let next = 0;
  const t0 = Date.now();
  const workers = Array.from({ length: Math.min(conc, n) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= n) return;
      const started = Date.now();
      let error = null;
      try {
        await task(i);
      } catch (e) {
        error = (e && e.message) || String(e);
      }
      stat.add(Date.now() - started, error);
    }
  });
  await Promise.all(workers);
  return Date.now() - t0;
}

async function postJson(url, body, headers = {}, timeoutMs = CAPTCHA_TIMEOUT) {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await r.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + String(json?.error?.code ?? text).slice(0, 60));
  if (json && json.error) throw new Error(json.error.code + ' ' + String(json.error.message).slice(0, 50));
  return json;
}

function rssMb() {
  return Math.round(process.memoryUsage().rss / 1048576);
}

/** 探测服务端的进程 RSS（同机直连时可用；跨机跳过） */
async function serverRss(label) {
  try {
    const r = await fetch(CAPTCHA + '/health', { signal: AbortSignal.timeout(3000) });
    const j = await r.json();
    if (typeof j.rssMb === 'number') return `  ${label} RSS ${j.rssMb}MB`;
  } catch {
    /* ignore */
  }
  return '';
}

async function benchCaptcha() {
  const stat = new Stat('captcha-kit 求解（四类题型混压）');
  console.log(`\n[1/2] captcha-kit  请求 ${CAPTCHA_N}  并发 ${CONC}`);
  const before = await serverRss('服务端');
  if (before) console.log(before);

  const dur = await runPool(CAPTCHA_N, CONC, async (i) => {
    const item = POOL[i % POOL.length];
    const res = await postJson(CAPTCHA + item.route, item.body);
    // 有真值的题顺手校验正确性，避免"快但全是错的"
    if (item.truth !== null) {
      const got = res.distanceOriginal ?? res.angle ?? res.text;
      if (got === undefined || got === null) throw new Error('响应缺结果字段');
      if (item.route === '/v1/solve') {
        if (String(got).toUpperCase() !== String(item.truth).toUpperCase()) throw new Error('识别错误 ' + got);
      } else if (Math.abs(Number(got) - Number(item.truth)) > 6) {
        throw new Error('偏差过大 ' + got + ' vs ' + item.truth);
      }
    }
  }, stat);

  console.log(stat.report(stat.total / (dur / 1000), dur));
  const after = await serverRss('服务端');
  if (after) console.log(after);
  return stat;
}

/**
 * 并发扫描：逐档加并发，看 QPS 何时不再上升、P95 何时越过阈值。
 * 单点压测只能说"当前配置下能跑"，扫描才能给出"容量在哪"。
 */
async function sweepCaptcha() {
  console.log(`\n[1b] captcha-kit 并发扫描  每档 ${SWEEP_N} 请求`);
  console.log('  并发   QPS      P50     P95     P99     错误率   RSS');
  const rows = [];
  for (const conc of SWEEP_LEVELS) {
    const stat = new Stat('sweep');
    const rssBefore = await fetch(CAPTCHA + '/health', { signal: AbortSignal.timeout(3000) })
      .then((r) => r.json())
      .then((j) => j.rssMb ?? null)
      .catch(() => null);
    const dur = await runPool(SWEEP_N, conc, async (i) => {
      const item = POOL[i % POOL.length];
      await postJson(CAPTCHA + item.route, item.body);
    }, stat);
    const rssAfter = await fetch(CAPTCHA + '/health', { signal: AbortSignal.timeout(3000) })
      .then((r) => r.json())
      .then((j) => j.rssMb ?? null)
      .catch(() => null);
    const row = {
      conc,
      qps: stat.total / (dur / 1000),
      p50: stat.pct(50),
      p95: stat.pct(95),
      p99: stat.pct(99),
      errRate: stat.errRate,
      rss: rssAfter,
    };
    rows.push(row);
    console.log(
      `  ${String(conc).padStart(4)}  ${row.qps.toFixed(1).padStart(6)}  ` +
        `${String(row.p50).padStart(5)}ms ${String(row.p95).padStart(5)}ms ${String(row.p99).padStart(5)}ms  ` +
        `${(row.errRate * 100).toFixed(1).padStart(5)}%  ${rssBefore ?? '?'}→${rssAfter ?? '?'}MB`,
    );
  }
  // 拐点：QPS 相对上一档提升 < 15% 视为饱和
  let knee = rows[0];
  for (let i = 1; i < rows.length; i++) {
    if (rows[i].qps < rows[i - 1].qps * 1.15) break;
    knee = rows[i];
  }
  console.log(`  拐点：并发 ${knee.conc} 时 QPS ${knee.qps.toFixed(1)}，P95 ${knee.p95}ms`);
  return { rows, knee };
}

/**
 * 压测专用策略：把限流抬到不会成为瓶颈的水平。
 *
 * 默认策略是 per_ip_rpm 12 + per_ip 并发 1，这是"防封"设计，不是性能上限；
 * 直接拿它压测只会测出限流闸门的排队时间（实测 60 任务里 52 个 20s 超时）。
 * 这里单独给一份宽松策略，专门测引擎与调度的吞吐。
 */
function writeBenchPolicies(dir) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'example.com.yaml'),
    [
      'site_key: example.com',
      'version: 1',
      'engine_preference: [http]',
      'required_tier: X',
      'concurrency: { per_ip: 32, per_asn: 64, total: 64 }',
      'rate: { per_ip_rpm: 6000, site_rpm: 12000, jitter: fixed }',
      'rotation: { on_request_count: 100000, on_error: 100000, sticky_ttl: 30m }',
      'detect: rules/default.yaml',
      'captcha: { provider: http, budget_usd_per_day: 5, enabled: false }',
      '',
    ].join('\n'),
  );
  // 规则文件：允许缺省，detect 引用不到时会退回内置规则
  mkdirSync(join(dir, 'rules'), { recursive: true });
  const ruleSrc = join(ROOT, 'policies', 'rules', 'default.yaml');
  if (existsSync(ruleSrc)) writeFileSync(join(dir, 'rules', 'default.yaml'), readFileSync(ruleSrc));
  return dir;
}

async function startBenchGateway(port, policyDir) {
  const child = spawn(
    NODE,
    [join(ROOT, 'src/cli/main.ts'), 'serve', '--host=127.0.0.1', '--port=' + port, '--policy-dir=' + policyDir],
    { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const logs = [];
  child.stdout.on('data', (d) => logs.push(String(d)));
  child.stderr.on('data', (d) => logs.push(String(d)));
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch('http://127.0.0.1:' + port + '/health', { signal: AbortSignal.timeout(1500) });
      if (r.ok) return { child, url: 'http://127.0.0.1:' + port, logs };
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  try {
    child.kill();
  } catch {
    /* ignore */
  }
  throw new Error('压测网关未就绪；子进程输出：\n' + logs.join('').slice(-800));
}

async function benchGateway() {
  const stat = new Stat('crawler-kit 网关（多任务并发，压测专用宽松策略）');
  console.log(`\n[2/2] crawler-kit 网关  任务 ${GATEWAY_N}  并发 ${GATEWAY_CONC}`);

  const tmp = mkdtempSync(join(tmpdir(), 'ck-bench-policy-'));
  const policyDir = writeBenchPolicies(join(tmp, 'sites'));
  let gw;
  try {
    gw = await startBenchGateway(7799, policyDir);
  } catch (e) {
    rmSync(tmp, { recursive: true, force: true });
    throw e;
  }

  try {
    const dur = await runPool(GATEWAY_N, GATEWAY_CONC, async (i) => {
      const body = {
        tenant: 'bench',
        siteKey: 'example.com',
        requests: [
          { seq: 0, url: 'https://example.com/' },
          { seq: 1, url: 'https://example.com/about' },
        ],
        policy: { maxAttempts: 1 },
      };
      const acc = await postJson(gw.url + '/v1/jobs', body, { authorization: 'Bearer ' + TOKEN }, 30000);
      if (!acc.job_id) throw new Error('未返回 job_id');

      const deadline = Date.now() + JOB_TIMEOUT;
      for (;;) {
        const j = await fetch(gw.url + '/v1/jobs/' + acc.job_id, {
          headers: { authorization: 'Bearer ' + TOKEN },
          signal: AbortSignal.timeout(10000),
        }).then((r) => r.json());
        if (j.status === 'done' || j.status === 'failed' || j.status === 'cancelled') {
          if (j.status === 'failed') throw new Error('job failed: ' + (j.error ?? ''));
          // 结果里有 verdict=error 的也计入错误，避免"任务 done 但全错"被算通过
          const bad = (j.results ?? []).filter((r) => r.verdict === 'error').length;
          if (bad > 0) throw new Error(bad + '/' + (j.results ?? []).length + ' 请求 verdict=error');
          return;
        }
        if (Date.now() > deadline) throw new Error('任务超时未结束');
        await new Promise((r) => setTimeout(r, 100));
      }
    }, stat);

    console.log(stat.report(stat.total / (dur / 1000), dur));
    return stat;
  } finally {
    try {
      gw.child.kill();
    } catch {
      /* ignore */
    }
    await new Promise((r) => setTimeout(r, 300));
    rmSync(tmp, { recursive: true, force: true });
  }
}

function evaluate(captcha, gateway) {
  const problems = [];
  if (!captcha) problems.push('captcha 压测未执行');
  else {
    if (captcha.errRate >= ERR_LIMIT) problems.push(`captcha 错误率 ${(captcha.errRate * 100).toFixed(2)}% ≥ 1%`);
    if (captcha.pct(95) > P95_LIMIT) problems.push(`captcha P95 ${captcha.pct(95)}ms > ${P95_LIMIT}ms`);
  }
  if (gateway) {
    if (gateway.errRate >= ERR_LIMIT) problems.push(`gateway 错误率 ${(gateway.errRate * 100).toFixed(2)}% ≥ 1%`);
    if (gateway.pct(95) > P95_LIMIT * 4) problems.push(`gateway P95 ${gateway.pct(95)}ms 超阈值`);
  }
  return problems;
}

async function main() {
  console.log('压测开始  ' + new Date().toISOString());
  console.log(`  captcha-kit : ${CAPTCHA}`);
  console.log(`  gateway     : ${GATEWAY}`);
  console.log(`  素材池      : ${POOL.length} 组（滑块 ${SLIDE_POOL.length} / 旋转 ${ROTATE_POOL.length} / 文字 ${TEXT_POOL.length} / 点选 ${CLICK_POOL.length}）`);
  if (!existsSync(join(GEN, 'slide_truth.json'))) throw new Error('缺 fixture: ' + GEN);

  const captcha = await benchCaptcha();
  if (SWEEP_N > 0) await sweepCaptcha();
  const gateway = await benchGateway();

  const problems = evaluate(captcha, gateway);
  console.log('\n=== 判定 ===');
  console.log(`  错误率门槛 ${(ERR_LIMIT * 100).toFixed(0)}%   P95 门槛 ${P95_LIMIT}ms（网关 ×4）`);
  if (problems.length === 0) {
    console.log('  压测通过 ✓');
    process.exit(0);
  }
  for (const p of problems) console.log('  ✗ ' + p);
  process.exit(1);
}

main().catch((e) => {
  console.error('压测失败: ' + ((e && e.stack) || e));
  process.exit(1);
});
