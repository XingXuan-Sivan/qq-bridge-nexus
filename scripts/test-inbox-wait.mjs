// 回合内等待：模型想在回合里多听一会儿时，有个真的会醒的等待，而不是空转。
//
// 等待是 per-key 的、到点必须自己收尾，也不该影响别的会话。
// 注意：旧「在场窗口」（说过话之后保持在场 N 秒）已随 P1c 从行为段删除——在场改由调度段
// 的段式在场（`presence.runMs/checkMs/observeMs`）表达，运行侧在 P3 接回，届时另建用例。
import test from 'node:test';
import assert from 'node:assert/strict';

import { bridgeHarness } from './audit-bridge-harness.mjs';

const KEY = 'qq:group:903621673';

// 等待器的计时器是 unref 的（生产上不该把进程吊住），测试里得自己留一个活句柄，
// 否则 node --test 会认为事件循环已空、把还没 settle 的 promise 记成错误。
async function withKeepAlive(fn) {
  const keep = setInterval(() => {}, 1_000);
  try {
    return await fn();
  } finally {
    clearInterval(keep);
  }
}

test('wait：新事件到达时立刻醒来，并带回事件条数', async () => {
  const h = await bridgeHarness({});
  try {
    await withKeepAlive(async () => {
      const from = h.inboxLog.cursor(KEY).deliveredSeq;
      const pending = h.waitForInboxEventsV2(KEY, from, Date.now() + 5_000);
      // 先让等待者登记，再灌一条事件：通知路径必须走 append 之后的 notify。
      await new Promise((resolve) => setTimeout(resolve, 10));
      h.inboxLog.append(KEY, {
        seq: from + 1,
        kind: 'message',
        at: new Date().toISOString(),
        actor: { id: '10001', name: '小明' },
        segments: [{ type: 'text', text: '在吗' }],
      });
      h.notifyInboxWaitersV2(KEY);
      assert.equal(await pending, true);
    });
  } finally {
    await h.close();
  }
});

test('wait：到点没有新事件就返回 false，不抛错', async () => {
  const h = await bridgeHarness({});
  try {
    await withKeepAlive(async () => {
      const from = h.inboxLog.cursor(KEY).deliveredSeq;
      const started = Date.now();
      assert.equal(await h.waitForInboxEventsV2(KEY, from, started + 40), false);
      assert.ok(Date.now() - started < 2_000, '等待不该超过自己声明的死线');
    });
  } finally {
    await h.close();
  }
});

test('wait：别的会话来消息不会叫醒自己', async () => {
  const h = await bridgeHarness({});
  try {
    await withKeepAlive(async () => {
      const from = h.inboxLog.cursor(KEY).deliveredSeq;
      const pending = h.waitForInboxEventsV2(KEY, from, Date.now() + 60);
      h.inboxLog.append('qq:group:123456', {
        seq: 1,
        kind: 'message',
        at: new Date().toISOString(),
        actor: { id: '10002', name: '别人' },
        segments: [{ type: 'text', text: '嗯' }],
      });
      h.notifyInboxWaitersV2('qq:group:123456');
      assert.equal(await pending, false);
    });
  } finally {
    await h.close();
  }
});
