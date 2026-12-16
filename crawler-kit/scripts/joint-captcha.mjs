/**
 * 联合实战测试：四类验证码在真实 Chrome 上的完整闭环。
 *
 *   假页面（真实 HTML/CSS/JS） → cdp-bridge 抓页 → captcha-kit 求解
 *     → bridge /ck/act 回放鼠标/键盘 → 页面自己判定 PASS/FAIL → /ck/verify 读取
 *
 * 关键：判定权在页面手里，不在求解器手里。求解器说"解出来了"不算通过，
 *       必须是页面 JS 自己算出"对上了"。
 *
 * 跑法：node scripts/joint-captcha.mjs
 *   Chrome / captcha-kit / 假页面服务会自动拉起（已在跑则复用）。
 *   环境变量：CHROME_BIN、CK_CAPTCHA_ENDPOINT、CK_BROWSER_BRIDGE、FAKE_PAGE、JOINT_VERBOSE=1
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const NODE = process.execPath;
const WAIT = (ms) => new Promise((r) => setTimeout(r, ms));
const jobs = [];
const verbose = Boolean(process.env.JOINT_VERBOSE);

const BRIDGE = process.env.CK_BROWSER_BRIDGE ?? 'http://127.0.0.1:9223';
const CAPTCHA = process.env.CK_CAPTCHA_ENDPOINT ?? 'http://127.0.0.1:8080';
const PAGE_BASE = process.env.FAKE_PAGE ?? 'http://127.0.0.1:18888';
const CDP_PORT = Number(process.env.CK_CDP_PORT ?? 9222);

/** 四类题型：页面路径 / 题型 / 操作锚点 / 等待选择器 */
const CASES = [
  { name: '滑块', path: '/slide', kind: 'slide_gap', anchor: '.slider-handle', wait: '.slider-handle' },
  // 旋转的锚点必须是转盘图片本身：回放按在图片中心（转盘轴心），
  // 按在小把手上会算错轴心，转出来的角度是错的。
  { name: '旋转', path: '/rotate', kind: 'rotate', anchor: '#disc-img', wait: '.rot-handle' },
  { name: '点选', path: '/click', kind: 'click_text', anchor: '#captcha-img', wait: '#captcha-img' },
  { name: '文字码', path: '/text', kind: 'image_text', anchor: '#captcha-input', wait: '#captcha-input' },
  // canvas 绘制型：DOM 里没有图，必须走 bridge /ck/capture 截元素
  { name: '画布码', path: '/canvas', kind: 'image_text', anchor: '#captcha-input', wait: '#cap-canvas' },
];

function launch(cmd, args, opts = {}) {
  const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...opts });
  p.stdout.on('data', (d) => verbose && process.stdout.write('[child] ' + d));
  p.stderr.on('data', (d) => verbose && process.stderr.write('[child:err] ' + d));
  jobs.push(p);
  return p;
}

async function healthy(url, timeoutMs = 1000) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    return r.ok;
  } catch {
    return false;
  }
}

async function waitHealthy(url, timeoutMs = 30000, label = url) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await healthy(url, 1500)) return true;
    await WAIT(300);
  }
  throw new Error(label + ' 未就绪: ' + url);
}

function findChrome() {
  const cands = [
    process.env.CHROME_BIN,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    '/usr/bin/google-chrome',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);
  for (const p of cands) {
    try {
      statSync(p);
      return p;
    } catch {
      /* next */
    }
  }
  return null;
}

async function postJson(url, body, timeoutMs = 60000) {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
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
  if (!r.ok) throw new Error(url + ' HTTP ' + r.status + ' ' + String(text).slice(0, 300));
  return json;
}

/** 单个题型的完整闭环 */
async function runCase(hv, c) {
  const t0 = Date.now();
  const url = PAGE_BASE + c.path;

  // 1) 真实 Chrome 抓页
  const page = await postJson(BRIDGE + '/ck/fetch', {
    url,
    wait: { type: 'selector', value: c.wait, timeoutMs: 10000 },
    capture: { html: true },
    blockResources: false,
  });
  if (page.status !== 200) throw new Error('抓页 HTTP ' + page.status);

  // 2) 求解（从 HTML 抠素材 → captcha-kit → 可回放动作）
  // capture 兜底：canvas 绘制型验证码在 DOM 里没有图，只能让浏览器把元素画出来
  const out = await hv.solveFromPage({
    html: page.html,
    url: page.url,
    kind: c.kind,
    capture: async (selector) => {
      try {
        const r = await postJson(BRIDGE + '/ck/capture', { selector, maxSide: 640, timeoutMs: 8000 });
        return r.ok && r.data ? r.data : undefined;
      } catch {
        return undefined;
      }
    },
  });
  if (!out.ok) throw new Error('求解失败: ' + out.reason);
  const action = out.action;
  if (!action || !action.plan) throw new Error('求解未产出可回放 plan');

  // 3) 回放到真实页面
  const act = await postJson(BRIDGE + '/ck/act', {
    plan: action.plan,
    anchor: c.anchor,
    settleMs: 250,
  });
  if (!act.ok) throw new Error('回放失败: ' + act.error);

  // 4) 页面自己判定（不是我们判的）
  await WAIT(350);
  const ver = await postJson(BRIDGE + '/ck/verify', {
    handleSelector: c.anchor,
    successSelector: '#status[data-ok="1"]',
  });
  if (!ver.ok) throw new Error('页面未确认通过: ' + ver.detail);

  return {
    name: c.name,
    kind: out.kind,
    provider: out.provider,
    detail: describeAction(action),
    events: act.events,
    elapsedMs: Date.now() - t0,
  };
}

function describeAction(a) {
  switch (a.type) {
    case 'drag':
      return '拖动 ' + a.distance + 'px';
    case 'rotate':
      return '旋转 ' + Number(a.angle).toFixed(1) + '°';
    case 'click':
      return '点选 ' + (a.points?.length ?? 0) + ' 点';
    case 'type':
      return '输入 ' + JSON.stringify(a.text);
    default:
      return a.type;
  }
}

async function main() {
  const chrome = findChrome();
  if (!chrome) throw new Error('未找到 Chrome，设置 CHROME_BIN 环境变量');
  console.log('Chrome:', chrome);

  // ── 依赖服务：能用就复用，不能就自己拉起 ──
  if (!(await healthy(CAPTCHA + '/health'))) {
    console.log('captcha-kit 未运行，自动拉起…');
    const ckRoot = join(ROOT, '..', 'captcha-kit');
    launch(NODE, [join(ckRoot, 'hosts/desktop/main.ts'), '--port', '8080'], { cwd: ckRoot });
    await waitHealthy(CAPTCHA + '/health', 60000, 'captcha-kit');
  }
  if (!(await healthy(PAGE_BASE + '/'))) {
    console.log('假页面服务未运行，自动拉起…');
    launch(NODE, [join(ROOT, 'tests/fixtures/fake-captcha-pages.mjs'), '--port=' + new URL(PAGE_BASE).port]);
    await waitHealthy(PAGE_BASE + '/', 20000, 'fake pages');
  }

  const profile = mkdtempSync(join(tmpdir(), 'ck-joint-chrome-'));
  if (!(await healthy('http://127.0.0.1:' + CDP_PORT + '/json/version'))) {
    launch(chrome, [
      '--headless=new',
      '--remote-debugging-port=' + CDP_PORT,
      '--user-data-dir=' + profile,
      '--no-first-run', '--no-default-browser-check',
      '--disable-gpu', '--window-size=1280,800',
      'about:blank',
    ]);
    await waitHealthy('http://127.0.0.1:' + CDP_PORT + '/json/version', 30000, 'Chrome CDP');
  }
  if (!(await healthy(BRIDGE + '/health'))) {
    launch(NODE, ['services/cdp-bridge/src/server.ts', '--port=9223', '--endpoint=http://127.0.0.1:' + CDP_PORT], { cwd: ROOT });
    await waitHealthy(BRIDGE + '/health', 20000, 'cdp-bridge');
  }

  const { HumanVerify } = await import('../src/challenge/solvers/human-verify.ts');
  const hv = new HumanVerify({ endpoint: CAPTCHA, timeoutMs: 40000 });
  if (!hv.enabled) throw new Error('captcha-kit endpoint 未配置: ' + CAPTCHA);
  const hh = await hv.health();
  console.log('captcha-kit:', hh.map((h) => h.name + '=' + (h.ok ? 'ok' : 'down')).join(','));

  // ── 逐题型跑闭环 ──
  const rows = [];
  const failed = [];
  for (const c of CASES) {
    process.stdout.write('  ' + c.name.padEnd(4) + ' … ');
    try {
      const r = await runCase(hv, c);
      rows.push(r);
      console.log(`PASS  ${r.detail}  (${r.provider}, ${r.events} 事件, ${r.elapsedMs}ms)`);
    } catch (e) {
      failed.push({ name: c.name, error: (e && e.message) || String(e) });
      console.log('FAIL  ' + ((e && e.message) || e));
    }
  }

  console.log('\n汇总: ' + rows.length + '/' + CASES.length + ' 通过');
  for (const r of rows) console.log('  ✓ ' + r.name.padEnd(4) + ' ' + r.detail + '  [' + r.provider + ']');
  for (const f of failed) console.log('  ✗ ' + f.name.padEnd(4) + ' ' + f.error);

  if (failed.length === 0) {
    console.log(`\n联合实战测试通过 ✓ ${CASES.length} 类题型均被页面自身确认`);
    cleanup(profile);
    process.exit(0);
  }
  cleanup(profile);
  process.exit(1);
}

function cleanup(profile) {
  jobs.forEach((j) => {
    try {
      j.kill();
    } catch {
      /* ignore */
    }
  });
  if (profile) {
    try {
      rmSync(profile, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

main().catch((e) => {
  console.error('联合实战测试失败: ' + ((e && e.stack) || e));
  cleanup();
  process.exit(1);
});

process.on('exit', () => jobs.forEach((j) => { try { j.kill(); } catch { /* ignore */ } }));
