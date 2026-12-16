/**
 * 部署产物布局回归测试。
 *
 * 真事：把 dist/server 拷到干净目录、按 banner 的说明装好依赖、跑起来之后，
 * `/health` 报 `backend=false`、文字码全部 503 —— 因为 `main.ts` 里模型路径
 * 硬编码成 `join(root, '../../models')`（源码树布局），而部署产物里
 * `server.js` 是单文件 bundle，`models/` 就在它同级，`../..` 直接跳出了部署目录。
 *
 * 这个 bug 只有在"真按部署文档走一遍"时才会暴露：源码树里跑永远是对的。
 * 所以测试要覆盖两种布局：
 *   1. 源码树（hosts/desktop/main.ts）→ 应找到 models/
 *   2. 部署布局（<dir>/server.js + <dir>/models）→ 也应找到 models/
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CK_ROOT = join(import.meta.dirname, '..', '..', 'captcha-kit');

test('源码树布局：models/ 在仓库根，能被找到', () => {
  assert.ok(existsSync(join(CK_ROOT, 'models', 'text_beta.onnx')), '源码树缺 text_beta.onnx');
  assert.ok(existsSync(join(CK_ROOT, 'models', 'charset_beta.json')), '源码树缺 charset_beta.json');
});

test('部署布局：server.js 与 models/ 同级时也要能找到模型', async () => {
  // 造一个"部署目录"：单文件 server.js（空壳）+ models/
  const dir = mkdtempSync(join(tmpdir(), 'ck-deploy-layout-'));
  try {
    cpSync(join(CK_ROOT, 'models'), join(dir, 'models'), { recursive: true });
    writeFileSync(join(dir, 'server.js'), '// 空壳，只用于验证路径解析\n');

    // 直接调 doctor 的 probeBackend：它就是按 root/models 找模型的
    const { probeBackend } = await import('../../captcha-kit/hosts/desktop/doctor.ts');
    const check = await probeBackend({ root: dir, timeoutMs: 60000 });

    // 没有 node_modules 时会报"未安装 onnxruntime-node"，但那说明路径已经对了；
    // 若路径错，报的会是"models/ 下找不到可用模型"。两者要能区分开。
    assert.ok(check.error, '应给出明确的错误或成功信息');
    assert.doesNotMatch(String(check.error), /models\/ 下找不到可用模型/, '部署布局下应能定位到 models/，实际报错：' + check.error);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('部署布局：模型文件缺失时报错要指向 CAPTCHA_MODEL_DIR', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ck-deploy-nomodel-'));
  try {
    writeFileSync(join(dir, 'server.js'), '// 空壳\n');
    mkdirSync(join(dir, 'models'));
    const { probeBackend } = await import('../../captcha-kit/hosts/desktop/doctor.ts');
    const check = await probeBackend({ root: dir, timeoutMs: 10000 });
    assert.equal(check.ok, false);
    assert.match(String(check.error), /找不到可用模型/);
    // hint 要可操作，不能只说"失败了"
    assert.match(String(check.hint ?? ''), /models|CAPTCHA_MODEL_DIR/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
