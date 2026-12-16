/**
 * 挑战判定的强/弱证据回归测试。
 *
 * 核心场景（实测踩到的）：
 *   example.com 走 Cloudflare，返回 200 + 正常 HTML + `server: cloudflare`，
 *   旧规则仅凭这个头就判 challenge，导致抓到了内容却记成失败。
 *
 * 原则：
 *   - 强证据（响应本身是挑战）单独成立
 *   - 弱证据（CDN 指纹）必须配 4xx/5xx 状态才采信
 *   - 强证据永远优先于弱证据
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectVerdict, DEFAULT_RULES, normalizeRule, WEAK_DEFAULT_STATUS } from '../src/challenge/detect.ts';

const NORMAL_CF_PAGE = '<!doctype html><html><head><title>Example Domain</title></head><body><h1>Example Domain</h1></body></html>';

test('回归：200 + 正常内容 + server: cloudflare 不算挑战（example.com 误判）', () => {
  const r = detectVerdict({
    status: 200,
    headers: { server: 'cloudflare', 'cf-ray': 'a69021f1aef645b9-BKK', 'content-type': 'text/html; charset=utf-8' },
    body: NORMAL_CF_PAGE,
    rules: DEFAULT_RULES,
  });
  assert.equal(r.verdict, 'ok', '被 CDN 代理不等于被挑战，实际 ' + r.verdict + ' / ' + r.reason);
});

test('回归：200 + cf-cache-status 头 + 正常内容，仍然 ok', () => {
  const r = detectVerdict({
    status: 200,
    headers: { server: 'cloudflare', 'cf-cache-status': 'HIT' },
    body: NORMAL_CF_PAGE,
    rules: DEFAULT_RULES,
  });
  assert.equal(r.verdict, 'ok');
});

test('强证据：cf-mitigated: challenge 立即成立（200 也算）', () => {
  const r = detectVerdict({ status: 200, headers: { 'cf-mitigated': 'challenge' }, body: '', rules: DEFAULT_RULES });
  assert.equal(r.verdict, 'challenge');
  assert.equal(r.evidence, 'strong');
  assert.match(String(r.matched), /cf-mitigated/);
});

test('强证据：Just a moment 挑战页成立', () => {
  const r = detectVerdict({ status: 403, headers: { server: 'cloudflare' }, body: '<title>Just a moment...</title>', rules: DEFAULT_RULES });
  assert.equal(r.verdict, 'challenge');
  assert.equal(r.evidence, 'strong');
});

test('弱证据被 4xx 兜底后才采信：403 + server: cloudflare + 空体 → challenge', () => {
  const r = detectVerdict({ status: 403, headers: { server: 'cloudflare' }, body: '', rules: DEFAULT_RULES });
  assert.equal(r.verdict, 'challenge');
  assert.equal(r.evidence, 'weak');
  assert.match(String(r.reason), /weak evidence \+ status 403/);
});

test('弱证据不被 200 兜底：200 + x-datadome 头 → ok', () => {
  const r = detectVerdict({ status: 200, headers: { 'x-datadome': 'protected' }, body: NORMAL_CF_PAGE, rules: DEFAULT_RULES });
  assert.equal(r.verdict, 'ok');
});

test('弱证据不被 200 兜底：200 + 页面嵌 datadome JS → ok', () => {
  const r = detectVerdict({
    status: 200,
    headers: {},
    body: '<html><script src="https://js.datadome.co/tags.js"></script><h1>商品</h1></html>',
    rules: DEFAULT_RULES,
  });
  assert.equal(r.verdict, 'ok', '正常页里嵌 datadome 脚本不算挑战，实际 ' + r.verdict);
});

test('弱证据不被 200 兜底：200 + challenge-platform 脚本 → ok', () => {
  const r = detectVerdict({
    status: 200,
    headers: { server: 'cloudflare' },
    body: '<html><script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script><h1>正常内容</h1></html>',
    rules: DEFAULT_RULES,
  });
  assert.equal(r.verdict, 'ok');
});

test('强证据优先于弱证据：同时命中时按 strong 报', () => {
  const r = detectVerdict({
    status: 403,
    headers: { server: 'cloudflare', 'cf-mitigated': 'challenge' },
    body: 'Just a moment',
    rules: DEFAULT_RULES,
  });
  assert.equal(r.evidence, 'strong');
});

test('验证码组件（强证据）判 captcha', () => {
  for (const marker of ['g-recaptcha', 'h-captcha', 'geetest', 'hcaptcha.com']) {
    const r = detectVerdict({ status: 200, headers: {}, body: '<div class="' + marker + '"></div>', rules: DEFAULT_RULES });
    assert.equal(r.verdict, 'captcha', marker + ' 应判 captcha');
  }
});

// 真实站点回归：BotDetect 演示页不挂第三方组件，只在页面里引用验证码图端点。
// 光看组件标记会漏判成 ok，导致整条求解流程根本不会启动。
test('真实站点回归：页面引用验证码图端点也判 captcha', () => {
  const cases = [
    '<img src="/forms/captcha-demo-features/captcha-endpoint.php?get=image&amp;c=demoCaptcha&amp;t=abc" />',
    '<img src="/captcha.php?t=123">',
    '<img src="/api/captcha/image?id=9">',
    '<img src="/static/captcha.png">',
  ];
  for (const body of cases) {
    const r = detectVerdict({ status: 200, headers: {}, body, rules: DEFAULT_RULES });
    assert.equal(r.verdict, 'captcha', '应判 captcha：' + body);
    assert.equal(r.evidence, 'strong');
  }
  // 普通图片不能被误判
  const normal = detectVerdict({ status: 200, headers: {}, body: '<img src="/logo.png"><img src="/hero.jpg">', rules: DEFAULT_RULES });
  assert.equal(normal.verdict, 'ok', '普通图片不应判 captcha');
});

test('Akamai：强证据 bm-verify 成立，弱证据 _abck 单独不成立', () => {
  const strong = detectVerdict({ status: 200, headers: {}, body: '<script>bm-verify</script>', rules: DEFAULT_RULES });
  assert.equal(strong.verdict, 'challenge');
  const weak = detectVerdict({ status: 200, headers: {}, body: '<script>_abck</script>', rules: DEFAULT_RULES });
  assert.equal(weak.verdict, 'ok', '正常 Akamai 站点页面也带 _abck，实际 ' + weak.verdict);
});

test('状态码兜底：429 / 403 / 503 / 5xx 分别归位', () => {
  assert.equal(detectVerdict({ status: 429, headers: {}, body: '', rules: DEFAULT_RULES }).verdict, 'rate_limited');
  assert.equal(detectVerdict({ status: 403, headers: {}, body: '', rules: DEFAULT_RULES }).verdict, 'blocked');
  assert.equal(detectVerdict({ status: 503, headers: {}, body: '', rules: DEFAULT_RULES }).verdict, 'challenge');
  assert.equal(detectVerdict({ status: 502, headers: {}, body: '', rules: DEFAULT_RULES }).verdict, 'error');
  assert.equal(detectVerdict({ status: 404, headers: {}, body: '', rules: DEFAULT_RULES }).verdict, 'blocked');
  assert.equal(detectVerdict({ status: 200, headers: {}, body: '<html>ok</html>', rules: DEFAULT_RULES }).verdict, 'ok');
});

test('策略 YAML 可指定 strength 与 weak_requires_status', () => {
  const rule = normalizeRule({
    name: 'custom_waf',
    classify: 'challenge',
    weak_requires_status: [403],
    any_of: [
      { type: 'header', name: 'x-waf', contains: 'hit', strength: 'weak' },
      { type: 'body_contains', any: ['请完成安全验证'], strength: 'strong' },
    ],
  });
  // 403 下弱证据成立
  assert.equal(detectVerdict({ status: 403, headers: { 'x-waf': 'hit' }, body: '', rules: [rule] }).verdict, 'challenge');
  // 429 不在 weak_requires_status 里，不采信
  assert.equal(detectVerdict({ status: 429, headers: { 'x-waf': 'hit' }, body: '', rules: [rule] }).verdict, 'rate_limited');
  // 200 下不采信
  assert.equal(detectVerdict({ status: 200, headers: { 'x-waf': 'hit' }, body: '正常', rules: [rule] }).verdict, 'ok');
  // 强证据不挑状态
  assert.equal(detectVerdict({ status: 200, headers: {}, body: '请完成安全验证', rules: [rule] }).verdict, 'challenge');
});

test('弱证据默认采信状态码集合是 4xx/5xx', () => {
  assert.ok(WEAK_DEFAULT_STATUS.includes(403));
  assert.ok(WEAK_DEFAULT_STATUS.includes(503));
  assert.ok(!WEAK_DEFAULT_STATUS.includes(200));
  assert.ok(!WEAK_DEFAULT_STATUS.includes(302));
});

test('evidence 字段如实反映判定依据', () => {
  assert.equal(detectVerdict({ status: 200, headers: {}, body: 'ok', rules: DEFAULT_RULES }).evidence, undefined);
  assert.equal(detectVerdict({ status: 200, headers: { 'cf-mitigated': 'challenge' }, body: '', rules: DEFAULT_RULES }).evidence, 'strong');
  assert.equal(detectVerdict({ status: 403, headers: { server: 'cloudflare' }, body: '', rules: DEFAULT_RULES }).evidence, 'weak');
  assert.equal(detectVerdict({ status: 429, headers: {}, body: '', rules: DEFAULT_RULES }).evidence, 'status');
});
