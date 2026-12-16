/**
 * 求解闸门单测（零依赖，node:test）。
 *
 * 闸门的作用是把"过载"变成明确信号：并发满了按策略排队或直接拒绝，
 * 而不是让请求无限堆积到超时（压测实测过：并发 32 时 QPS 不变，P95 涨到 3971ms）。
 *
 * 覆盖：并发内直接放行 / 队列满直接拒 / 排队超时拒 / 释放后排队者被提起 / 重复 release 安全。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SolveGate, OverloadedError } from '../hosts/desktop/gate.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('并发未满：直接放行，running 计数正确', async () => {
  const gate = new SolveGate({ maxConcurrent: 2, maxQueue: 0 });
  const r1 = await gate.acquire();
  const r2 = await gate.acquire();
  assert.equal(gate.stats.running, 2);
  assert.equal(gate.stats.queued, 0);
  r1();
  assert.equal(gate.stats.running, 1);
  r2();
  assert.equal(gate.stats.running, 0);
});

test('队列为 0 时并发满了立刻拒绝，不排队', async () => {
  const gate = new SolveGate({ maxConcurrent: 1, maxQueue: 0 });
  const release = await gate.acquire();
  const started = Date.now();
  await assert.rejects(
    () => gate.acquire(),
    (e: unknown) => e instanceof OverloadedError && e.retryAfterSec >= 1,
  );
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 200, '应立即拒绝，实际耗时 ' + elapsed + 'ms');
  assert.equal(gate.stats.rejected, 1);
  release();
});

test('队列满时拒绝，且不计入 running', async () => {
  const gate = new SolveGate({ maxConcurrent: 1, maxQueue: 2, maxQueueWaitMs: 5000 });
  const release = await gate.acquire();

  // 占满队列（这两个会一直等到 release 或超时）
  const q1 = gate.acquire();
  const q2 = gate.acquire();
  await sleep(30);
  assert.equal(gate.stats.queued, 2, '应有两个排队者，实际 ' + gate.stats.queued);

  // 第三个直接拒
  await assert.rejects(() => gate.acquire(), (e: unknown) => e instanceof OverloadedError);
  assert.equal(gate.stats.rejected, 1);
  assert.equal(gate.stats.running, 1, '拒绝不应改变 running');

  // 逐个释放：maxConcurrent=1，一次只提起一个排队者
  release();
  const rel1 = await q1;
  rel1();
  const rel2 = await q2;
  rel2();
  assert.equal(gate.stats.running, 0);
  assert.equal(gate.stats.queued, 0);
});

test('排队超时：放弃并计为拒绝', async () => {
  const gate = new SolveGate({ maxConcurrent: 1, maxQueue: 4, maxQueueWaitMs: 120 });
  const release = await gate.acquire();
  const started = Date.now();
  await assert.rejects(() => gate.acquire(), (e: unknown) => e instanceof OverloadedError && /排队超过/.test((e as Error).message));
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 100, '应等满 maxQueueWaitMs，实际 ' + elapsed + 'ms');
  assert.equal(gate.stats.rejected, 1);
  release();
});

test('释放名额后排队者被提起，并记录排队时长', async () => {
  const gate = new SolveGate({ maxConcurrent: 1, maxQueue: 4, maxQueueWaitMs: 5000 });
  const release = await gate.acquire();

  let resumed = false;
  const queued = gate.acquire().then((rel) => {
    resumed = true;
    return rel;
  });
  await sleep(60);
  assert.equal(resumed, false, '名额未释放前不应被提起');
  assert.equal(gate.stats.queued, 1);

  release();
  const rel2 = await queued;
  assert.equal(resumed, true);
  assert.equal(gate.stats.running, 1);
  assert.equal(gate.stats.queued, 0);
  assert.ok(gate.stats.totalQueueWaitMs >= 50, '应记录排队时长，实际 ' + gate.stats.totalQueueWaitMs);
  assert.ok(gate.stats.maxObservedWaitMs >= 50);
  rel2();
});

test('重复调用 release 是安全的（不会把 running 减成负数）', async () => {
  const gate = new SolveGate({ maxConcurrent: 2, maxQueue: 0 });
  const release = await gate.acquire();
  release();
  release();
  release();
  assert.equal(gate.stats.running, 0, 'running 不应为负，实际 ' + gate.stats.running);
});

test('并发上限按配置生效：maxConcurrent=3 时第 4 个被拒', async () => {
  const gate = new SolveGate({ maxConcurrent: 3, maxQueue: 0 });
  const rels = [];
  for (let i = 0; i < 3; i++) rels.push(await gate.acquire());
  assert.equal(gate.stats.running, 3);
  await assert.rejects(() => gate.acquire(), (e: unknown) => e instanceof OverloadedError);
  for (const r of rels) r();
  assert.equal(gate.stats.running, 0);
});
