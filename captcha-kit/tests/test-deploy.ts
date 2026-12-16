/**
 * 部署端到端验证：启动后台服务 → 调接口 → 校验结果。
 * 运行：node tests/test-deploy.ts
 *
 * 这是对外发布前的最后一道检查：确认「打包产物 + 服务启动 + 接口响应」整条链路可用。
 */

import { spawn } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..');
const GEN = join(ROOT, 'fixtures', 'gen');
const PORT = 8097;
const BASE = `http://127.0.0.1:${PORT}`;

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, extra?: unknown): void {
  if (cond) {
    pass++;
    console.log(`  ok   ${name}`);
  } else {
    fail++;
    console.log(`  FAIL ${name}`, extra ?? '');
  }
}

const b64 = (p: string): string => readFileSync(p).toString('base64');

async function waitForServer(timeoutMs = 10000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`${BASE}/health`);
      if (r.ok) return;
    } catch {
      /* 未就绪，继续等 */
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error('服务启动超时');
}

async function main(): Promise<void> {
  // 检查产物
  console.log('== 产物检查 ==');
  check('dist/server/server.js 存在', existsSync(join(ROOT, 'dist/server/server.js')));
  check('dist/web 产物存在', existsSync(join(ROOT, 'dist/web/image/decode.js')));
  check('dist/app 产物存在', existsSync(join(ROOT, 'dist/app/image/decode.js')));
  check('dist/core 产物存在', existsSync(join(ROOT, 'dist/core/image/decode.js')));

  // 启动服务（用 ts 源码，开发态验证）
  console.log('\n== 启动服务 ==');
  const entry = join(ROOT, 'hosts/desktop/main.ts');
  const nodeExe = process.execPath;
  const child = spawn(nodeExe, [entry, '--port', String(PORT)], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  child.stdout?.on('data', (d: Buffer) => (serverLog += d.toString()));
  child.stderr?.on('data', (d: Buffer) => (serverLog += d.toString()));

  try {
    await waitForServer();
    check('服务启动成功', true);

    // 健康检查
    const health = (await (await fetch(`${BASE}/health`)).json()) as { status: string; providers: unknown[] };
    check('健康检查 status=ok', health.status === 'ok');
    check('providers 字段存在', Array.isArray(health.providers));

    // 滑块缺口（真值 148，纯算法）
    console.log('\n== 滑块缺口接口 ==');
    const slideRes = await fetch(`${BASE}/solve/slide_gap`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        bg: b64(join(GEN, 'slide_bg_0.png')),
        piece: b64(join(GEN, 'slide_piece_0.png')),
      }),
    });
    const slide = (await slideRes.json()) as { distance: number; confidence: number; source: string };
    check('滑块返回 200', slideRes.ok);
    check('滑块检测 x≈148（真值）', Math.abs(slide.distance - 148) <= 6, `实际 ${slide.distance}`);
    check('滑块 source=algorithm', slide.source === 'algorithm');
    check('滑块有置信度', slide.confidence > 0);

    // 旋转角度（真值 35，纯算法）
    console.log('\n== 旋转角度接口 ==');
    const rotRes = await fetch(`${BASE}/solve/rotate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ image: b64(join(GEN, 'rot_0.png')) }),
    });
    const rot = (await rotRes.json()) as { angle: number; confidence: number };
    check('旋转返回 200', rotRes.ok);
    check('旋转角度≈35°（真值）', Math.abs(rot.angle - 35) <= 10, `实际 ${rot.angle}`);

    // 错误处理
    console.log('\n== 错误处理 ==');
    const badRes = await fetch(`${BASE}/solve/slide_gap`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    check('缺参数返回 400', badRes.status === 400);

    const nfRes = await fetch(`${BASE}/nonexistent`);
    check('未知路径返回 404', nfRes.status === 404);

    // CORS
    const corsRes = await fetch(`${BASE}/health`, { method: 'OPTIONS' });
    check('CORS 预检返回 204', corsRes.status === 204);

    console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
    if (fail > 0) process.exitCode = 1;
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 500));
    if (!child.killed) child.kill('SIGKILL');
  }
}

main().catch((e) => {
  console.error('部署测试异常:', e);
  console.error('服务日志:', serverLog ?? '(无)');
  process.exit(1);
});
