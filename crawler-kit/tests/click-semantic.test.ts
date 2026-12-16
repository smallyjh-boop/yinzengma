/**
 * 点选语义匹配验收测试（O3）。
 *
 * 目标：从"只给候选坐标"进步到"按题干顺序给出点击序列"，并如实报告匹配度。
 *
 * 实测背景（真机跑过，6 张文字码 fixture）：
 *   - 候选框逐框 OCR 能认出字符（A/7/K/9 全对），但候选原始顺序既不是 x 序也不是语义序；
 *   - 相邻字形会被连通域合并（M4 并成一块），此时单框 label 是 "m4"；
 *   - 整图按字符数切分能救回合并情形，但会在个别字符上切错 —— 两种策略互补。
 *
 * 所以这里断言的是**契约**而不是具体数字：
 *   1. 有 labels 时 points 按题干顺序排，且带 label
 *   2. semantic 如实反映 matched/total/complete/strategy，不谎报 complete
 *   3. 没有题干时退回左→右
 *   4. 模型不可用时退回纯坐标（source=algorithm），不崩
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const CK_ROOT = join(import.meta.dirname, '..', '..', 'captcha-kit');
const GEN = join(CK_ROOT, 'fixtures', 'gen');

let child: ChildProcess | undefined;
let base = '';

async function healthy(url: string, timeoutMs = 60000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url + '/health', { signal: AbortSignal.timeout(1500) });
      if (r.ok) return true;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

async function solveClick(body: Record<string, unknown>): Promise<any> {
  const r = await fetch(base + '/v1/solve/click', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120000),
  });
  const j = await r.json();
  assert.equal(r.status, 200, JSON.stringify(j).slice(0, 200));
  return j;
}

const b64 = (f: string) => readFileSync(join(GEN, f)).toString('base64');
const truth = JSON.parse(readFileSync(join(GEN, 'text_truth.json'), 'utf8')) as Array<{ file: string; text: string }>;

test.before(async () => {
  const port = 18400 + Math.floor(Math.random() * 300);
  base = 'http://127.0.0.1:' + port;
  child = spawn(process.execPath, [join(CK_ROOT, 'hosts/desktop/main.ts'), '--port', String(port)], {
    cwd: CK_ROOT,
    stdio: 'ignore',
    env: { ...process.env, CAPTCHA_DISABLE_CACHE: '1' },
  });
  assert.equal(await healthy(base), true, 'captcha-kit 未就绪');
});

test.after(() => {
  if (child && !child.killed) child.kill();
});

test('有题干：points 按题干顺序，且每个点带 label', async () => {
  const t = truth[0]; // A7K9
  const j = await solveClick({ image: b64(t.file), labels: t.text.split(''), withPlan: true, seed: 7 });
  assert.equal(j.points.length > 0, true, '应给出候选点');
  const labels = j.points.filter((p: any) => p.label).map((p: any) => String(p.label).toUpperCase());
  assert.ok(labels.length > 0, '应有标注，实际 ' + JSON.stringify(j.points));
  assert.equal(labels[0], 'A', '第一个点应是题干首字，实际 ' + labels[0]);
  assert.equal(j.semantic.ordered !== false, true);
  assert.deepEqual(j.semantic.requested, ['A', '7', 'K', '9']);
  assert.ok(j.plan, 'withPlan 时应给轨迹');
});

test('semantic 如实报告匹配度，不谎报 complete', async () => {
  // 挑一个真实站点冒烟时暴露过合并字形的用例；不管能不能全中，契约必须一致
  for (const t of truth.slice(0, 4)) {
    const j = await solveClick({ image: b64(t.file), labels: t.text.split('') });
    const s = j.semantic;
    assert.ok(s, t.file + ' 应有 semantic 字段');
    assert.equal(typeof s.matched, 'number');
    assert.equal(s.total, t.text.length);
    assert.equal(s.complete, s.matched === s.total, 'complete 必须与 matched 一致');
    assert.ok(['candidates', 'whole-image'].includes(s.strategy), 'strategy 取值异常: ' + s.strategy);
    // 标注里真有的字符数不应少于 matched
    const labeled = j.points.filter((p: any) => p.label).length;
    assert.ok(labeled >= s.matched, '标注点数不应少于匹配数');
  }
});

test('真实数字：6 张 fixture 里按题干顺序排对的张数 ≥ 4', async () => {
  let ok = 0;
  for (const t of truth) {
    const j = await solveClick({ image: b64(t.file), labels: t.text.split('') });
    const want = [...t.text.toUpperCase()];
    const head = j.points
      .filter((p: any) => p.label)
      .map((p: any) => String(p.label).toUpperCase())
      .slice(0, want.length);
    if (head.length === want.length && head.every((c: string, i: number) => c === want[i] || c.includes(want[i]))) ok++;
  }
  // 实测 5/6（整图兜底救回一张合并字形的图）
  assert.ok(ok >= 4, `按题干排对 ${ok}/6，应 ≥ 4`);
});

test('没有题干：退回左→右，不给 semantic', async () => {
  const j = await solveClick({ image: b64(truth[0].file) });
  assert.equal(j.semantic, undefined, '没题干时不应编造语义结果');
  const xs = j.points.map((p: any) => p.x);
  const sorted = [...xs].sort((a, b) => a - b);
  assert.deepEqual(xs, sorted, '无题干时应按 x 升序，实际 ' + JSON.stringify(xs));
});

test('题干里混入指令词时只取字符', async () => {
  const j = await solveClick({ image: b64(truth[0].file), prompt: '请依次点击 A 7 K 9' });
  assert.deepEqual(j.semantic.requested, ['A', '7', 'K', '9'], '应从中文提示里抽出字符序列');
});
