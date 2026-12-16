/**
 * 真实站点冒烟（O2）。
 *
 * 分两段，分别回答两个不同的问题：
 *
 *   A. 真实第三方站点的「不受控结构」上，链路能不能走通？
 *      目标：captcha.com 的 BotDetect 演示页（真图片验证码、真会话 Cookie、真表单）。
 *      验证：判定 → 抠素材 → 求解 → 构造表单提交 → 服务器接受。
 *      局限：该页只做预览，不回判定结果，所以"答案对不对"在这里无法证明。
 *
 *   B. 我们的 OCR 在「非自造 fixture」的图上还准不准？
 *      目标：第三方图片渲染服务（真 CDN 出图），文本由我们指定 → 自带真值。
 *      验证：OCR 输出与指定文本逐字符比对（大小写不敏感，与模型特性一致）。
 *
 * 两段合起来才是完整结论：A 证明工程链路，B 证明识别泛化。任一段缺，结论都不成立。
 *
 * 跑法：node scripts/smoke-real-site.mjs
 *   环境变量：CK_SMOKE_SKIP_NETWORK=1 跳过全部（离线环境）
 *             CK_CAPTCHA_ENDPOINT 指向 captcha-kit（默认 :8080，未起则自动拉起）
 */
import { spawn } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const NODE = process.execPath;
const CK_ROOT = join(ROOT, '..', 'captcha-kit');
const CAPTCHA = process.env.CK_CAPTCHA_ENDPOINT ?? 'http://127.0.0.1:8080';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const OUT_DIR = join(ROOT, 'docs');

const jobs = [];
const evidence = { generatedAt: new Date().toISOString(), A: null, B: null };

function launch(cmd, args, opts = {}) {
  const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...opts });
  p.stdout.on('data', () => {});
  p.stderr.on('data', () => {});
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

async function ensureCaptchaKit() {
  if (await healthy(CAPTCHA + '/health')) return { started: false };
  launch(NODE, [join(CK_ROOT, 'hosts/desktop/main.ts'), '--port', new URL(CAPTCHA).port || '8080'], {
    cwd: CK_ROOT,
    env: { ...process.env, CAPTCHA_DISABLE_CACHE: '1' },
  });
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    if (await healthy(CAPTCHA + '/health')) return { started: true };
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error('captcha-kit 未就绪: ' + CAPTCHA);
}

function cookiesFrom(res) {
  const raw = res.headers.getSetCookie?.() ?? [];
  return raw.map((c) => c.split(';')[0]).join('; ');
}

// ── A. 真实站点：BotDetect 演示页 ───────────────────────────────────────────
async function partA(hv) {
  const URL_PAGE = 'https://captcha.com/demos/features/captcha-demo.aspx';
  const log = [];
  const t0 = Date.now();

  // 1) 取页面（带会话）
  const r1 = await fetch(URL_PAGE, { headers: { 'user-agent': UA }, redirect: 'follow' });
  const html = await r1.text();
  const cookie = cookiesFrom(r1);
  log.push(`抓页 HTTP ${r1.status}，正文 ${html.length}B，会话 Cookie ${cookie ? '已获取' : '无'}`);

  // 2) 判定：这是不是验证码页
  const { detectVerdict, DEFAULT_RULES } = await import('../src/challenge/detect.ts');
  const verdict = detectVerdict({
    status: r1.status,
    headers: Object.fromEntries([...r1.headers].map(([k, v]) => [k.toLowerCase(), v])),
    body: html,
    rules: DEFAULT_RULES,
  });
  log.push(`判定 ${verdict.verdict}（${verdict.reason || '无规则命中'}，证据强度 ${verdict.evidence ?? '-'}）`);

  // 3) 抠素材：真站点的图在 php 端点后面，必须用同一会话去取
  const imgMatch = /\/forms\/captcha-demo-features\/captcha-endpoint\.php\?get=image&amp;c=demoCaptcha&amp;t=([a-f0-9]+)/.exec(html);
  if (!imgMatch) throw new Error('页面里没找到验证码图端点（真实站点结构可能已变化）');
  const imgUrl = new URL(imgMatch[0].replace('&amp;', '&'), URL_PAGE).toString();
  const r2 = await fetch(imgUrl, { headers: { 'user-agent': UA, cookie, referer: URL_PAGE } });
  const imgBuf = Buffer.from(await r2.arrayBuffer());
  const magic = imgBuf.slice(0, 4).toString('hex');
  log.push(`取图 HTTP ${r2.status} ${r2.headers.get('content-type')} ${imgBuf.length}B（PNG 魔数=${magic === '89504e47'}）`);

  // 4) 求解：走 captcha-kit 的真实 HTTP 接口
  const b64 = imgBuf.toString('base64');
  const solveRes = await fetch(CAPTCHA + '/v1/solve', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ image: b64, withPlan: true }),
    signal: AbortSignal.timeout(60000),
  });
  const solved = await solveRes.json();
  if (!solveRes.ok || solved.error) {
    throw new Error('求解失败: ' + JSON.stringify(solved.error ?? solved).slice(0, 200));
  }
  log.push(`求解 HTTP ${solveRes.status} text=${JSON.stringify(solved.text)} conf=${(solved.confidence ?? 0).toFixed(2)} provider=${solved.provider}`);

  // 5) 回填提交：用我们自己的表单解析器构造 POST（验证它认得真实站点的表单）
  const { buildSubmitRequest } = await import('../src/challenge/kit/submit.ts');
  const submit = buildSubmitRequest(html, URL_PAGE, { text: solved.text });
  if (!submit) throw new Error('没能从真实站点表单构造出提交请求（字段识别失败）');
  log.push(`表单识别：action=${submit.form.action} method=${submit.form.method} 验证码字段=${submit.form.captchaField} 字段数=${submit.form.fieldCount}`);

  const body = new URLSearchParams(submit.body ?? '');
  // 真实站点还要求提交按钮的 name/value 才算"点了验证"
  if (!body.has('validateCaptchaButton')) body.set('validateCaptchaButton', 'Validate');
  const r3 = await fetch(submit.url, {
    method: submit.method,
    headers: { 'user-agent': UA, cookie, referer: URL_PAGE, 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
    redirect: 'follow',
  });
  const after = await r3.text();
  const rotated = /captcha-endpoint\.php\?get=image&amp;c=demoCaptcha&amp;t=([a-f0-9]+)/.exec(after)?.[1];
  const rotatedChanged = Boolean(rotated) && rotated !== imgMatch[1];
  log.push(`提交 HTTP ${r3.status}，返回 ${after.length}B，验证码${rotatedChanged ? '已轮换（说明服务端处理了本次提交）' : '未变化'}`);

  return {
    target: URL_PAGE,
    verdict: verdict.verdict,
    verdictEvidence: verdict.evidence ?? null,
    image: { status: r2.status, bytes: imgBuf.length, contentType: r2.headers.get('content-type'), pngMagic: magic === '89504e47' },
    solved: { text: solved.text, confidence: solved.confidence, provider: solved.provider, elapsedMs: solved.elapsedMs },
    form: submit.form,
    submit: { status: r3.status, captchaRotated: rotatedChanged },
    correctnessVerified: false,
    correctnessNote: '该演示页只做预览、不回判定结果，无法在此站点证明答案正确；正确性由 fixture（6/6）与自建判分页（四题型）覆盖',
    elapsedMs: Date.now() - t0,
    log,
  };
}

// ── B. 真实 CDN 出图 + 自带真值 ──────────────────────────────────────────
const TRUTHFUL = ['A7K9', '3821', 'M4XZ', '7B3Q', '96QD', 'P2W8'];

async function partB() {
  const log = [];
  const results = [];
  const t0 = Date.now();

  for (const truth of TRUTHFUL) {
    const url = 'https://placehold.co/320x80/png?text=' + encodeURIComponent(truth);
    try {
      const r = await fetch(url, { headers: { 'user-agent': UA }, redirect: 'follow', signal: AbortSignal.timeout(15000) });
      const buf = Buffer.from(await r.arrayBuffer());
      const solveRes = await fetch(CAPTCHA + '/v1/solve', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ image: buf.toString('base64') }),
        signal: AbortSignal.timeout(60000),
      });
      const j = await solveRes.json();
      const got = String(j.text ?? '');
      const ok = got.toUpperCase() === truth.toUpperCase();
      results.push({ truth, got, ok, bytes: buf.length, confidence: j.confidence ?? 0, provider: j.provider });
      log.push(`${ok ? 'ok  ' : 'MISS'} 期望=${truth} 得到=${got || '(空)'} conf=${(j.confidence ?? 0).toFixed(2)} ${buf.length}B`);
    } catch (e) {
      results.push({ truth, got: '', ok: false, error: String(e.message).slice(0, 100) });
      log.push(`FAIL 期望=${truth} ${String(e.message).slice(0, 80)}`);
    }
  }

  const pass = results.filter((r) => r.ok).length;
  return {
    source: 'https://placehold.co/320x80/png?text=<TEXT>',
    total: results.length,
    pass,
    accuracy: results.length ? pass / results.length : 0,
    results,
    elapsedMs: Date.now() - t0,
    log,
    note: '第三方 CDN 实际渲染的图（非我们生成的 fixture），文本由我们指定 → 自带真值；模型大小写不敏感，按不敏感比对',
  };
}

// ── 主流程 ────────────────────────────────────────────────────────────────
async function main() {
  if (process.env.CK_SMOKE_SKIP_NETWORK === '1') {
    console.log('CK_SMOKE_SKIP_NETWORK=1，跳过真实站点冒烟');
    return;
  }
  console.log('真实站点冒烟开始 ' + new Date().toISOString());

  const ck = await ensureCaptchaKit();
  console.log(`captcha-kit: ${CAPTCHA}${ck.started ? '（本次自动拉起）' : '（复用已在跑的实例）'}`);

  const { HumanVerify } = await import('../src/challenge/solvers/human-verify.ts');
  const hv = new HumanVerify({ endpoint: CAPTCHA, timeoutMs: 60000 });

  console.log('\n[A] 真实第三方站点（BotDetect 演示页）');
  try {
    evidence.A = await partA(hv);
    for (const l of evidence.A.log) console.log('  ' + l);
  } catch (e) {
    evidence.A = { error: String(e && e.message), log: [] };
    console.log('  FAIL ' + (e && e.message));
  }

  console.log('\n[B] 第三方 CDN 出图 + 真值（验证 OCR 泛化）');
  try {
    evidence.B = await partB();
    for (const l of evidence.B.log) console.log('  ' + l);
    console.log(`  准确率 ${evidence.B.pass}/${evidence.B.total}`);
  } catch (e) {
    evidence.B = { error: String(e && e.message) };
    console.log('  FAIL ' + (e && e.message));
  }

  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(join(OUT_DIR, 'real-site-smoke.json'), JSON.stringify(evidence, null, 2));
  console.log('\n证据写入 docs/real-site-smoke.json');

  // 判定：A 的链路必须走通；B 的准确率 >= 80%
  const aOk = evidence.A && !evidence.A.error && evidence.A.submit?.status === 200 && evidence.A.solved?.text;
  const bOk = evidence.B && !evidence.B.error && evidence.B.accuracy >= 0.8;
  console.log(`\n结论: A(链路)=${aOk ? 'PASS' : 'FAIL'}  B(泛化 ${((evidence.B?.accuracy ?? 0) * 100).toFixed(0)}%)=${bOk ? 'PASS' : 'FAIL'}`);

  jobs.forEach((j) => {
    try {
      j.kill();
    } catch {
      /* ignore */
    }
  });
  process.exit(aOk && bOk ? 0 : 1);
}

main().catch((e) => {
  console.error('冒烟失败: ' + ((e && e.stack) || e));
  jobs.forEach((j) => {
    try {
      j.kill();
    } catch {
      /* ignore */
    }
  });
  process.exit(1);
});

process.on('exit', () => jobs.forEach((j) => { try { j.kill(); } catch { /* ignore */ } }));
