/**
 * 旋转题定向调试：打印 plan 的轨迹与页面实际累计旋转量，定位角度偏差来源。
 * 用法：node scripts/debug-rotate.mjs
 * 前提：fake-captcha-pages.mjs(:18888)、cdp-bridge(:9223)、Chrome(:9222)、captcha-kit(:8080) 已起。
 */
const BRIDGE = 'http://127.0.0.1:9223';
const CAPTCHA = 'http://127.0.0.1:8080';
const PAGE = 'http://127.0.0.1:18888/rotate';

async function post(url, body) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const t = await r.text();
  if (!r.ok) throw new Error(url + ' ' + r.status + ' ' + t);
  return JSON.parse(t);
}

const page = await post(BRIDGE + '/ck/fetch', {
  url: PAGE,
  wait: { type: 'selector', value: '.rot-handle', timeoutMs: 10000 },
  capture: { html: true },
  blockResources: false,
});
console.log('抓页 status=' + page.status + ' bytes=' + page.html.length);

const { HumanVerify } = await import('../src/challenge/solvers/human-verify.ts');
const hv = new HumanVerify({ endpoint: CAPTCHA, timeoutMs: 30000 });
const out = await hv.solveFromPage({ html: page.html, url: page.url, kind: 'rotate' });
console.log('求解: ok=' + out.ok + ' kind=' + out.kind + ' angle=' + out.action?.angle);
const plan = out.action?.plan;
if (!plan) throw new Error('无 plan');
const step = plan.steps[0];
console.log('plan step.action=' + step.action);
console.log('  plan.angle=' + step.angle + '  direction=' + step.direction);
console.log('  center=' + JSON.stringify(step.center) + '  radius=' + step.radius + '  dragDistance=' + step.dragDistance);
console.log('  track 点数=' + (step.track?.length ?? 0));
if (step.track?.length) {
  const t = step.track;
  console.log('  track[0]=' + JSON.stringify(t[0]));
  console.log('  track[last]=' + JSON.stringify(t[t.length - 1]));
}

const act = await post(BRIDGE + '/ck/act', { plan, anchor: '#disc-img', settleMs: 250 });
console.log('回放: ok=' + act.ok + ' events=' + act.events + ' scale=' + act.scale + ' err=' + (act.error ?? '-'));

await new Promise((r) => setTimeout(r, 400));
// 直接读页面状态文本，看它自己算出的旋转量
const targets = await (await fetch('http://127.0.0.1:9222/json/list')).json();
const pg = targets.find((t) => t.type === 'page');
console.log('page target url=' + pg.url);

const ver = await post(BRIDGE + '/ck/verify', { handleSelector: '#disc-img', successSelector: '#status[data-ok="1"]' });
console.log('verify: ok=' + ver.ok + ' detail=' + ver.detail);
