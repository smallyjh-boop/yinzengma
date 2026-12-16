/**
 * 方案B 集成测试：验证所有新增模块的类型安全与逻辑正确性。
 * 运行：node tests/test-plan-b.ts
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { preprocessForDddd, postprocessDddd, ctcDecode, buildValidIndices, CHARSET_PRESETS } from '../core/ai/ddddocr.ts';
import { decodeBase64 } from '../core/ai/onnx-local.ts';
import { ProviderChain, chainFrom, isLocalFriendly } from '../core/ai/provider-chain.ts';
import type { AiProvider, AiSolveRequest } from '../core/ai/provider.ts';
import { CaptchaError, ErrorCode } from '../core/errors.ts';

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

async function main(): Promise<void> {
  console.log('== ddddocr 核心逻辑 ==');

  // ── preprocessForDddd ──
  // 构造 128×64 的纯白图，预期所有张量值都是 1.0（255/255）
  const whiteImg = {
    width: 128,
    height: 64,
    data: new Uint8Array(128 * 64 * 4).fill(255),
    hasAlpha: false,
  };
  const pre = preprocessForDddd(whiteImg as never);
  check('目标高度 64', pre.height === 64);
  check('目标宽度 = round(128*64/64)=128', pre.width === 128);
  check('张量长度 = 64*128', pre.tensor.length === 64 * 128);
  check('全白图归一化后值≈1.0', Math.abs(pre.tensor[0] - 1.0) < 0.001);

  // ── 黑图（alpha=255 才是真黑，否则白底合成变白） ──
  const blackData = new Uint8Array(64 * 32 * 4);
  for (let i = 0; i < 64 * 32; i++) blackData[i * 4 + 3] = 255; // a=255
  const blackImg = { width: 64, height: 32, data: blackData, hasAlpha: false };
  const pre2 = preprocessForDddd(blackImg as never);
  check('黑图归一化后值≈0.0', pre2.tensor[0] < 0.001);
  // 64×32 缩放到高 64 → 宽 = 64 * 64/32 = 128
  check('宽高比 2:1 → 宽 128, 高 64', pre2.width === 128 && pre2.height === 64, `实际 ${pre2.width}×${pre2.height}`);

  // ── ctcDecode ──
  const indices = Int32Array.from([0, 0, 1, 1, 0, 2, 2, 0, 3]);
  const decoded = ctcDecode(indices);
  check('CTC 去重去 blank', JSON.stringify(decoded) === JSON.stringify([1, 2, 3]), decoded);

  const allBlank = ctcDecode(Int32Array.from([0, 0, 0]));
  check('全 blank 输出空', allBlank.length === 0);

  const noRepeat = ctcDecode(Int32Array.from([1, 2, 3]));
  check('无重复无 blank 全保留', JSON.stringify(noRepeat) === JSON.stringify([1, 2, 3]));

  // ── postprocessDddd ──
  // 构造 [3, 1, 5] 的输出（3 个时间步，5 个类），charset = ['', 'A', 'B', 'C', 'D']
  const charset = ['', 'A', 'B', 'C', 'D'];
  // 时间步 0 → 类 1(A)，时间步 1 → 类 0(blank)，时间步 2 → 类 2(B)
  const logits = new Float32Array([
    // 类 0   类 1   类 2   类 3   类 4
    -1,    5,    -1,    -1,    -1,  // t0: argmax=1 → 'A'
    -1,    -1,   -1,    -1,    -1,  // t1: argmax=0 → blank
    -1,    -1,   5,     -1,    -1,  // t2: argmax=2 → 'B'
  ]);
  const result = postprocessDddd(logits, 3, 5, charset);
  check('文本 = "AB"', result.text === 'AB', result.text);
  check('置信度 > 0', result.confidence > 0.5);
  check('perChar 长度 = 2', result.perChar.length === 2);
  check('perChar[0].ch = A', result.perChar[0].ch === 'A');
  check('perChar[0].confidence > 0.9', result.perChar[0].confidence > 0.9);

  // ── buildValidIndices ──
  const vi = buildValidIndices(charset, 'AB');
  check('validIndices 含 A 和 B 的索引', vi?.has(1) && vi?.has(2));
  check('validIndices 不含 C', !vi?.has(3));

  const noRestrict = buildValidIndices(charset);
  check('无限制时返回 undefined', noRestrict === undefined);

  // ── CHARSET_PRESETS ──
  check('digits 含 0-9', CHARSET_PRESETS.digits === '0123456789');
  check('alnum 含 A-Z a-z 0-9', CHARSET_PRESETS.alnum.length === 62);

  console.log('\n== decodeBase64 ==');
  // 'AAECAwQF' = [0, 1, 2, 3, 4, 5]
  const b64 = decodeBase64('AAECAwQF');
  check('base64 解码正确', b64.length === 6 && b64[0] === 0 && b64[5] === 5);
  // data URL 前缀剥离
  const b64WithPrefix = decodeBase64('data:image/png;base64,AAECAwQF');
  check('data URL 前缀剥离', b64WithPrefix.length === 6 && b64WithPrefix[0] === 0);

  console.log('\n== isLocalFriendly 路由 ==');
  const reqText: AiSolveRequest = {
    system: '',
    prompt: '识别图片中的验证码字符',
    images: [{ base64: 'xxx', mime: 'image/png' }],
  };
  check('单图纯文字 → local', isLocalFriendly(reqText));

  const reqMulti: AiSolveRequest = {
    system: '',
    prompt: '识别',
    images: [
      { base64: 'xxx', mime: 'image/png' },
      { base64: 'yyy', mime: 'image/png' },
    ],
  };
  check('多图 → 不 local', !isLocalFriendly(reqMulti));

  const reqJson: AiSolveRequest = {
    system: '',
    prompt: '输出 JSON',
    images: [{ base64: 'xxx', mime: 'image/png' }],
    jsonSchema: '{"text":string}',
  };
  check('需要 JSON → 不 local', !isLocalFriendly(reqJson));

  const reqSlide: AiSolveRequest = {
    system: '',
    prompt: '请定位滑块缺口位置',
    images: [{ base64: 'xxx', mime: 'image/png' }],
  };
  check('滑块 → 不 local', !isLocalFriendly(reqSlide));

  console.log('\n== ProviderChain 路由 ==');
  // 构造两个 mock provider
  const localOk: AiProvider = {
    id: 'local',
    label: '本地',
    capabilities: { vision: true, mimes: [], jsonMode: false, maxImageSide: 512, multiImage: false },
    isReady: () => true,
    unavailableReason: () => undefined,
    async solve(req) {
      return { text: 'LOCAL_RESULT', model: 'local', providerId: 'local', elapsedMs: 1 };
    },
    info: () => ({ id: 'local', label: '本地', capabilities: {} as never, ready: true }),
  };

  const remoteOk: AiProvider = {
    id: 'remote',
    label: '远程',
    capabilities: { vision: true, mimes: [], jsonMode: true, maxImageSide: 1568, multiImage: true },
    isReady: () => true,
    unavailableReason: () => undefined,
    async solve(req) {
      return { text: 'REMOTE_RESULT', model: 'remote', providerId: 'remote', elapsedMs: 5 };
    },
    info: () => ({ id: 'remote', label: '远程', capabilities: {} as never, ready: true }),
  };

  // 本地优先，本地接不住的多图/JSON 给远程
  const chain = new ProviderChain({
    entries: [
      { provider: localOk, priority: 0, accepts: isLocalFriendly },
      { provider: remoteOk, priority: 1 },
    ],
    useCache: false,
  });

  const r1 = await chain.solve(reqText);
  check('纯文字路由到本地', r1.usedProviderId === 'local' && r1.text === 'LOCAL_RESULT');

  const r2 = await chain.solve(reqJson);
  check('JSON 请求路由到远程', r2.usedProviderId === 'remote' && r2.text === 'REMOTE_RESULT');

  // 全链失败
  const failProvider: AiProvider = {
    id: 'fail',
    label: '失败',
    capabilities: { vision: true, mimes: [], jsonMode: false, maxImageSide: 512, multiImage: false },
    isReady: () => true,
    unavailableReason: () => undefined,
    async solve() {
      throw new CaptchaError(ErrorCode.ProviderHttp, '模拟失败');
    },
    info: () => ({ id: 'fail', label: '失败', capabilities: {} as never, ready: true }),
  };

  const failChain = new ProviderChain({
    entries: [{ provider: failProvider }],
    useCache: false,
  });

  let aggErr: unknown;
  try {
    await failChain.solve(reqText);
  } catch (e) {
    aggErr = e;
  }
  check('全链失败抛聚合错误', aggErr instanceof CaptchaError && (aggErr as CaptchaError).code === ErrorCode.NoProvider);
  check('聚合错误含失败详情', Array.isArray((aggErr as CaptchaError).detail));

  // ready 列表
  const ready = chain.listReady();
  check('listReady 返回 2 个', ready.length === 2);
  check('listReady[0].ready = true', ready[0].ready);

  console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
  if (fail > 0) process.exitCode = 1;
}

main().catch((e) => {
  console.error('测试异常:', e);
  process.exitCode = 1;
});
