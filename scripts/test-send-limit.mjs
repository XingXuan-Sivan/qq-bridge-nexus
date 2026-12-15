import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSendPacer, sendGapMs } from '../src/scheduling/send-limit.mjs';
import { createOutbox } from '../src/outbox/index.mjs';

const limits = { sendPerMinute: 8, sendDelayCapMs: 5000 };

test('沿用 3/6 两档减速，超过分钟阈值仍能发，多次超出有封顶', () => {
  assert.deepEqual([2, 3, 5, 6, 7, 8, 9, 10, 60].map(n => sendGapMs(n, limits)),
    [0, 1000, 1000, 2000, 2000, 3000, 4000, 5000, 5000]);
  assert.equal(sendGapMs(20, { sendPerMinute: 0 }), 0);
  assert.equal(sendGapMs(20, { ...limits, sendDelayCapMs: 0 }), 0);
  assert.equal(sendGapMs(20, { ...limits, sendDelayCapMs: 900 }), 900);
});

test('同平台共享时钟，其他平台独立，已等待时间抵扣，满一分钟自动恢复', () => {
  const pace = createSendPacer({ limitsOf: () => limits });
  for (const at of [0, 100, 200]) pace('p', 'a', at).started(at);
  assert.equal(pace('p', 'b', 500).waitMs, 700);
  assert.equal(pace('q', 'a', 500).waitMs, 0);
  assert.equal(pace('p', 'a', 1200).waitMs, 0);
  assert.equal(pace('p', 'a', 60200).waitMs, 0);
});

test('并发和分条发送在平台链上逐条错开，长聊超过 60 条全部按序送达', async () => {
  let now = 0;
  const sent = [];
  const outbox = createOutbox({
    now: () => now, sleep: async ms => { now += ms; }, platformOf: () => 'p',
    planSend: createSendPacer({ limitsOf: () => limits }),
    deliver: async ({ key, step }) => sent.push({ key, id: step.id, at: now }),
  });
  const steps = Array.from({ length: 65 }, (_, id) => ({ id, kind: 'text' }));
  await Promise.all([outbox.enqueue('a', steps), outbox.enqueue('b', steps.slice(0, 4))]);
  assert.equal(sent.length, 69);
  assert.deepEqual(sent.filter(r => r.key === 'a').map(r => r.id), steps.map(s => s.id));
  assert.equal(sent[3].at, 1000);
  assert.equal(sent[8].at - sent[7].at, 3000);
  assert.ok(sent.slice(10).every((row, i) => row.at - sent[i + 9].at === 5000));
});

test('减速等待期间失去发送许可，跳过实际调用且不再消耗下一次间隔', async () => {
  let now = 0;
  let permitted = true;
  let calls = 0;
  const outbox = createOutbox({
    now: () => now, sleep: async ms => { now += ms; permitted = false; },
    platformOf: () => 'p', planSend: createSendPacer({ limitsOf: () => limits }),
    deliver: async () => { calls++; },
  });
  await outbox.enqueue('a', [{}, {}, {}]);
  await assert.rejects(outbox.enqueue('a', [{}], {
    guard: () => { if (!permitted) throw new Error('cancelled'); },
  }), /cancelled/);
  assert.equal(calls, 3);
  await outbox.enqueue('a', [{}]);
  assert.equal(now, 1000);
});
