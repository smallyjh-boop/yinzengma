/**
 * 文字码回填提交 + 预算护栏的单测（不依赖网络）。
 *
 * 覆盖两个「解出来之后才算完」的问题：
 *   1. 答案要能塞回表单（含 csrf/隐藏字段）并产出可重放请求
 *   2. 每站每日预算 / 每 job 求解次数护栏要真的挡得住
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseForms, buildSubmitRequest, caseVariants, hasCaseVariants } from '../src/challenge/kit/submit.ts';
import { BudgetGuard } from '../src/challenge/solver.ts';

const PAGE = `<!doctype html><html><body>
  <form method="post" action="/session/verify">
    <input type="hidden" name="csrf_token" value="tok-abc123">
    <input type="hidden" name="session_id" value="sid-9">
    <input type="text" name="loginname" value="alice">
    <input type="text" id="capCode" name="code" placeholder="请输入验证码">
    <button type="submit">登录</button>
  </form>
</body></html>`;

test('parseForms: 抽出字段并识别验证码字段', () => {
  const forms = parseForms(PAGE, 'https://shop.example.com/login');
  assert.equal(forms.length, 1);
  const f = forms[0];
  assert.equal(f.action, 'https://shop.example.com/session/verify');
  assert.equal(f.method, 'POST');
  assert.equal(f.captchaField, 'code', '应认出 name=code 是验证码字段，实际 ' + f.captchaField);
  assert.equal(f.fields.length, 4, '隐藏字段与文本框都要保留，实际 ' + f.fields.length);
  assert.ok(f.fields.every((x) => x.name !== 'submit'), 'submit 按钮应被跳过');
});

test('buildSubmitRequest: 答案覆盖验证码字段、隐藏字段原样带回', () => {
  const req = buildSubmitRequest(PAGE, 'https://shop.example.com/login', { text: 'a7k9' });
  assert.ok(req, '应能构造提交请求');
  assert.equal(req.method, 'POST');
  assert.equal(req.url, 'https://shop.example.com/session/verify');
  assert.equal(req.headers['content-type'], 'application/x-www-form-urlencoded');

  const body = new URLSearchParams(req.body!);
  assert.equal(body.get('code'), 'a7k9', '验证码字段应被答案覆盖');
  assert.equal(body.get('csrf_token'), 'tok-abc123', 'csrf 必须原样带回');
  assert.equal(body.get('session_id'), 'sid-9');
  assert.equal(body.get('loginname'), 'alice');
  assert.equal(req.form.captchaField, 'code');
});

test('buildSubmitRequest: GET 表单把答案放进 query', () => {
  const html = `<form method="get" action="/check">
      <input type="text" name="verify_code">
    </form>`;
  const req = buildSubmitRequest(html, 'https://x.example.com/p', { text: '8m2p' });
  assert.ok(req);
  assert.equal(req.method, 'GET');
  assert.equal(req.body, undefined);
  const u = new URL(req.url);
  assert.equal(u.searchParams.get('verify_code'), '8m2p');
});

test('buildSubmitRequest: 表单没有验证码字段时补最常见键名', () => {
  const html = `<form method="post" action="/submit">
      <input type="hidden" name="t" value="1">
      <input type="text" name="inputValue">
    </form>`;
  const req = buildSubmitRequest(html, 'https://x.example.com/p', { text: 'z9z9' });
  assert.ok(req, '只有一个文本框时应能推断出答案字段');
  const body = new URLSearchParams(req.body!);
  assert.ok(body.get('inputValue') === 'z9z9' || body.get('captcha') === 'z9z9');
});

test('buildSubmitRequest: 点选答案编码成坐标串', () => {
  const html = `<form method="post" action="/v"><input type="text" name="captcha"></form>`;
  const req = buildSubmitRequest(html, 'https://x.example.com/p', { points: [{ x: 21, y: 44 }, { x: 55, y: 31 }] });
  assert.ok(req);
  const body = new URLSearchParams(req.body!);
  assert.equal(body.get('captcha'), '21,44;55,31');
});

test('buildSubmitRequest: 页面无表单 → 返回 undefined（调用方转浏览器回放）', () => {
  assert.equal(buildSubmitRequest('<html><body>Just a moment...</body></html>', 'https://x.example.com', { text: 'abcd' }), undefined);
});

test('buildSubmitRequest: 没有答案 → 不构造请求', () => {
  assert.equal(buildSubmitRequest(PAGE, 'https://shop.example.com/login', {}), undefined);
});

test('BudgetGuard: 站点每日预算与每 job 次数都挡得住', () => {
  const g = new BudgetGuard();
  assert.equal(g.canSpend('site', 'job1', 0.4, 1.0, 3).ok, true);
  g.record('site', 'job1', 0.4);
  g.record('site', 'job1', 0.4);
  // 已花 0.8，再花 0.4 超 1.0
  const over = g.canSpend('site', 'job2', 0.4, 1.0, 3);
  assert.equal(over.ok, false);
  assert.match(String(over.reason), /budget/i);

  // 每 job 上限独立生效
  const g2 = new BudgetGuard();
  g2.record('s', 'j', 0);
  g2.record('s', 'j', 0);
  g2.record('s', 'j', 0);
  const perJob = g2.canSpend('s', 'j', 0, 100, 3);
  assert.equal(perJob.ok, false);
  assert.match(String(perJob.reason), /per-job/i);

  // 纯算法题型成本 0 时，预算再紧也放行
  const g3 = new BudgetGuard();
  assert.equal(g3.canSpend('s', 'j', 0, 0.0001, 5).ok, true);
});

test('BudgetGuard: resetJob 后该 job 次数清零', () => {
  const g = new BudgetGuard();
  for (let i = 0; i < 3; i++) g.record('s', 'job-x', 0);
  assert.equal(g.canSpend('s', 'job-x', 0, 100, 3).ok, false);
  g.resetJob('job-x');
  assert.equal(g.canSpend('s', 'job-x', 0, 100, 3).ok, true);
});

// ── 大小写变体（text_beta 只出小写） ──

test('caseVariants: 小写答案给出 原文/大写/小写 三种顺序', () => {
  assert.deepEqual(caseVariants('a7k9'), ['a7k9', 'A7K9']);
  assert.deepEqual(caseVariants('A7K9'), ['A7K9', 'a7k9']);
  assert.deepEqual(caseVariants('a7k9x'), ['a7k9x', 'A7K9X']);
});

test('caseVariants: 纯数字/纯中文没有变体，不浪费重试', () => {
  assert.deepEqual(caseVariants('3821'), ['3821']);
  assert.deepEqual(caseVariants('天安'), ['天安']);
  assert.equal(hasCaseVariants('3821'), false);
  assert.equal(hasCaseVariants('天安'), false);
  assert.equal(hasCaseVariants('a7k9'), true);
});

test('大小写变体能直接用于回填提交', () => {
  const page = `<form method="post" action="/v"><input type="hidden" name="csrf" value="t1"><input type="text" name="captcha"></form>`;
  const [asIs, upper] = caseVariants('a7k9');
  const a = new URLSearchParams(buildSubmitRequest(page, 'https://x.example.com/p', { text: asIs })!.body!);
  const b = new URLSearchParams(buildSubmitRequest(page, 'https://x.example.com/p', { text: upper })!.body!);
  assert.equal(a.get('captcha'), 'a7k9');
  assert.equal(b.get('captcha'), 'A7K9');
  assert.equal(b.get('csrf'), 't1', '换大小写不影响其它字段');
});

// 真实站点回归：BotDetect 演示页把 "captcha" 写在隐藏字段 id 上，
// 结果把真正的答案框 captchaCode 挤掉了 —— 提交时填的是没人读的隐藏字段。
test('真实站点回归：隐藏字段带 captcha 字眼不能抢走答案框', () => {
  const html = `<form method="post" action="">
    <input type="hidden" name="BDC_UserSpecifiedFormId" id="BDC_UserSpecifiedFormId_demoCaptcha" value="demoCaptcha" />
    <input type="hidden" id="BDC_VCID_demoCaptcha" name="BDC_VCID_demoCaptcha" value="8670fa67" />
    <input name="captchaCode" type="text" id="captchaCode" />
    <input type="submit" name="validateCaptchaButton" value="Validate" />
  </form>`;
  const forms = parseForms(html, 'https://captcha.com/demos/features/captcha-demo.aspx');
  assert.equal(forms.length, 1);
  assert.equal(forms[0].captchaField, 'captchaCode', '答案字段应是可见的 captchaCode，实际 ' + forms[0].captchaField);

  const req = buildSubmitRequest(html, 'https://captcha.com/demos/features/captcha-demo.aspx', { text: '38hB9' });
  assert.ok(req);
  const body = new URLSearchParams(req!.body!);
  assert.equal(body.get('captchaCode'), '38hB9', '答案应写进 captchaCode');
  assert.equal(body.get('BDC_UserSpecifiedFormId'), 'demoCaptcha', '隐藏字段原样保留');
  // 4 个 input 里 submit 按钮被跳过，剩 3 个可提交字段
  assert.equal(req!.form.fieldCount, 3, 'submit 按钮不计入字段，实际 ' + req!.form.fieldCount);
});