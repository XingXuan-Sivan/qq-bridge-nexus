// 在场与回合内等待：这套机制只做两件事——
//   1. 说过话之后，别人接着说话会被算进「还在这一轮里」，而不是每次都重新叫一次；
//   2. 模型想在回合里多听一会儿时，有个真的会醒的等待，而不是空转。
// 两条都不该影响别的会话：等待是 per-key 的，且到点必须自己收尾。
import test from 'node:test';
import assert from 'node:assert/strict';

import { bridgeHarness } from './audit-bridge-harness.mjs';
import { noteSpoken, paceVerdict } from '../src/session/pace.mjs';

const KEY = 'qq:group:903621673';
const NOW = 1_800_000_000_000;

function socialState(extra = {}) {
  return { pace: {}, ...extra };
}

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

test('在场窗口：窗口内继续接话、窗口外不接冷场，被点名与时钟唤醒不受影响', () => {
  const behavior = { pacing: { presenceWindowMs: { min: 120_000, max: 300_000 }, probeAfterMs: 0, replyDelayMs: { min: 0, max: 0 } } };
  const policy = { pacing: { cooldownMs: 0 }, skipProbability: 0, spin: { probability: 0, cooldownMs: 0 } };

  // 没说过话 = 不在场：群里的闲话不接（这一枪的来源是积压，不是冲你来的）。
  const cold = socialState();
  const coldVerdict = paceVerdict({ key: KEY, behavior, policy, st: cold, reason: 'backlog', now: NOW });
  assert.equal(coldVerdict.action, 'hold');
  assert.equal(coldVerdict.code, 'pace_presence');

  // 说过话 = 在场：窗口内接着聊，不再重新叫一次。
  const st = socialState();
  noteSpoken(st, { behavior, probe: false, now: NOW });
  assert.ok(st.pace.presenceUntilAt > NOW, '说过话就要进入在场窗口');
  const ambient = paceVerdict({ key: KEY, behavior, policy, st, reason: 'backlog', now: NOW + 1_000 });
  assert.equal(ambient.action, 'speak');

  // 时钟唤醒（自己排的下一枪）与直接点名都不受在场窗口限制。
  const clock = paceVerdict({ key: KEY, behavior, policy, st: cold, reason: 'silenceEnded', now: NOW + 1_000 });
  assert.notEqual(clock.code, 'pace_presence', '定时唤醒不受在场窗口拦');
  const direct = paceVerdict({ key: KEY, behavior, policy, st: cold, reason: 'atMention', now: NOW + 1_000 });
  assert.equal(direct.action, 'speak', '被点名不受在场窗口拦');
});

test('在场窗口：没有窗口配置时 noteSpoken 不设期限（v1 档就该随叫随到）', () => {
  const behavior = { pacing: { presenceWindowMs: { min: 0, max: 0 } } };
  const st = socialState();
  noteSpoken(st, { behavior, probe: false, now: NOW });
  assert.ok(!(st.pace.presenceUntilAt > NOW), 'v1 档不该有在场期限');
});
