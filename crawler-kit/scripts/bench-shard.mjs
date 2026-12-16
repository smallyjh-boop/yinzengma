/**
 * 多进程横向扩容验证。
 *
 * 目的：确认压测里"QPS 恒为 ~13、与并发无关"是**单进程 CPU 上限**，
 * 而不是服务本身的天花板 —— 如果是前者，起 N 个进程总吞吐应接近 N 倍。
 *
 * 做法：拉起 N 个 captcha-kit 实例（不同端口），把请求轮转打过去，比总 QPS。
 *
 * 跑法：node scripts/bench-shard.mjs [--shards=2] [--per-shard=60] [--conc=8]
 */
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const CK_ROOT = join(ROOT, '..', 'captcha-kit');
const NODE = process.execPath;

function arg(name, dflt) {
  const hit = process.argv.find((a) => a.startsWith('--' + name + '='));
  return hit ? Number(hit.split('=')[1]) : dflt;
}

const SHARDS = arg('shards', 2);
const PER_SHARD = arg('per-shard', 60);
const CONC = arg('conc', 8);
const BASE_PORT = arg('base-port', 8100);

const GEN = join(CK_ROOT, 'fixtures', 'gen');
const CLICK = join(CK_ROOT, 'fixtures', 'click');
const b64 = (dir, f) => readFileSync(join(dir, f)).toString('base64');

const slideTruth = JSON.parse(readFileSync(join(GEN, 'slide_truth.json'), 'utf8'));
const rotateTruth = JSON.parse(readFileSync(join(GEN, 'rotate_truth.json'), 'utf8'));
const textTruth = JSON.parse(readFileSync(join(GEN, 'text_truth.json'), 'utf8'));
const POOL = [
  ...slideTruth.map((t) => ({ route: '/v1/solve/slide_gap', body: { bg: b64(GEN, t.bg), piece: b64(GEN, t.piece) } })),
  ...rotateTruth.map((t) => ({ route: '/v1/solve/rotate', body: { image: b64(GEN, t.file) } })),
  ...textTruth.map((t) => ({ route: '/v1/solve', body: { image: b64(GEN, t.file) } })),
  ...['click_0.png', 'click_2.png', 'click_4.png', 'click_6.png'].map((f) => ({ route: '/v1/solve/click', body: { image: b64(CLICK, f) } })),
];

async function healthy(port) {
  try {
    const r = await fetch('http://127.0.0.1:' + port + '/health', { signal: AbortSignal.timeout(1200) });
    return r.ok;
  } catch {
    return false;
  }
}

async function startShard(port) {
  const child = spawn(NODE, [join(CK_ROOT, 'hosts/desktop/main.ts'), '--port', String(port)], {
    cwd: CK_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, CAPTCHA_DISABLE_CACHE: '1' },
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', () => {});
  const deadline = Date.now() + 40000;
  while (Date.now() < deadline) {
    if (await healthy(port)) return child;
    await new Promise((r) => setTimeout(r, 300));
  }
  try {
    child.kill();
  } catch {
    /* ignore */
  }
  throw new Error('实例未就绪: ' + port);
}

async function postJson(url, body) {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const j = await r.json();
  if (j && j.error) throw new Error(j.error.code);
  return j;
}

/** 轮转打到 N 个实例 */
async function run(n, conc, ports) {
  let next = 0;
  const lat = [];
  let err = 0;
  const t0 = Date.now();
  await Promise.all(
    Array.from({ length: Math.min(conc, n) }, async () => {
      for (;;) {
        const i = next++;
        if (i >= n) return;
        const port = ports[i % ports.length];
        const item = POOL[i % POOL.length];
        const s = Date.now();
        try {
          await postJson('http://127.0.0.1:' + port + item.route, item.body);
          lat.push(Date.now() - s);
        } catch {
          err++;
          lat.push(Date.now() - s);
        }
      }
    }),
  );
  const dur = Date.now() - t0;
  const sorted = [...lat].sort((a, b) => a - b);
  const pct = (p) => sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] ?? 0;
  return { total: n, err, dur, qps: n / (dur / 1000), p50: pct(50), p95: pct(95) };
}

async function main() {
  console.log('多进程横向扩容验证');
  console.log(`  素材池 ${POOL.length} 组  每实例 ${PER_SHARD} 请求  并发 ${CONC}\n`);

  // 基线：单实例
  const single = await startShard(BASE_PORT);
  let base;
  try {
    base = await run(PER_SHARD, CONC, [BASE_PORT]);
    console.log(`  1 实例    QPS ${base.qps.toFixed(1)}  P50 ${base.p50}ms  P95 ${base.p95}ms  错误 ${base.err}`);
  } finally {
    try {
      single.kill();
    } catch {
      /* ignore */
    }
    await new Promise((r) => setTimeout(r, 500));
  }

  // 多实例
  const ports = [];
  const children = [];
  for (let i = 0; i < SHARDS; i++) ports.push(BASE_PORT + i);
  for (const p of ports) children.push(await startShard(p));
  let multi;
  try {
    multi = await run(PER_SHARD * SHARDS, CONC * SHARDS, ports);
    console.log(`  ${SHARDS} 实例    QPS ${multi.qps.toFixed(1)}  P50 ${multi.p50}ms  P95 ${multi.p95}ms  错误 ${multi.err}`);
  } finally {
    for (const c of children) {
      try {
        c.kill();
      } catch {
        /* ignore */
      }
    }
  }

  const ratio = multi.qps / base.qps;
  const ideal = SHARDS;
  console.log(`\n  扩容比 ${ratio.toFixed(2)}×（理想 ${ideal}×，达理想值 ${((ratio / ideal) * 100).toFixed(0)}%）`);
  if (ratio >= 1.6 && ratio / ideal >= 0.8) {
    console.log('  结论：吞吐随实例数近似线性增长 → 单进程 QPS 是 CPU 上限，横向扩容有效 ✓');
    process.exit(0);
  }
  console.log('  结论：扩容收益明显低于线性，需要排查共享瓶颈');
  process.exit(1);
}

main().catch((e) => {
  console.error('失败: ' + ((e && e.stack) || e));
  process.exit(1);
});
