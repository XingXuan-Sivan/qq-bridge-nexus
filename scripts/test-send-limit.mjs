// 发言额度判定：分类、三道闸、减速带、窗口裁剪。
//
// 判定是纯函数（src/scheduling/send-limit.mjs），这里不启桥接进程，直接算。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SEND_CEILING_PER_HOUR,
  adaptiveGapMs,
  countSince,
  decideSend,
  sendClassOfWakeReason,
  trimWindow,
} from '../src/scheduling/send-limit.mjs';

const NOW = 1_800_000_000_000;
const LIMITS = { sendPerMinute: 8, proactivePerHour: 12 };

/** 造一个窗口：count 条，每条在 now 之前 ageMs 毫秒。 */
function windowOf(count, ageMs = 0, klass = 'reactive') {
  return Array.from({ length: count }, () => ({ at: NOW - ageMs, klass }));
}

test('分类：只有自己开口的四种理由算主动', () => {
  for (const reason of ['ambient', 'idle', 'proactive', 'spin']) {
    assert.equal(sendClassOfWakeReason(reason), 'proactive', reason);
  }
  for (const reason of ['atMention', 'quote', 'private', 'backlog', 'continuity', '', undefined, null]) {
    assert.equal(sendClassOfWakeReason(reason), 'reactive', String(reason));
  }
});

test('被动回复不受主动额度限制', () => {
  const window = windowOf(20, 65_000, 'reactive');
  const decision = decideSend({ window, now: NOW, klass: 'reactive', limits: LIMITS });
  assert.equal(decision.ok, true);
  assert.equal(decision.proactiveHour, 0);
  assert.equal(decision.hour, 20);
});

test('主动开口到 12 次后第 13 次被拦，理由是 proactive', () => {
  const window = windowOf(12, 65_000, 'proactive');
  const decision = decideSend({ window, now: NOW, klass: 'proactive', limits: LIMITS });
  assert.equal(decision.ok, false);
  assert.equal(decision.code, 'proactive');
  assert.equal(decision.proactiveHour, 12);
});

test('混合窗口里只数主动的那些', () => {
  const window = [...windowOf(9, 65_000, 'reactive'), ...windowOf(5, 65_000, 'proactive')];
  const allowed = decideSend({ window, now: NOW, klass: 'proactive', limits: LIMITS });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.proactiveHour, 5);

  const blocked = decideSend({ window: windowOf(12, 65_000, 'proactive'), now: NOW, klass: 'proactive', limits: LIMITS });
  assert.equal(blocked.ok, false);
});

test('一分钟八批之后第九批被拦，理由是 burst', () => {
  const decision = decideSend({ window: windowOf(8, 5_000), now: NOW, klass: 'reactive', limits: LIMITS });
  assert.equal(decision.ok, false);
  assert.equal(decision.code, 'burst');
  assert.equal(decision.minute, 8);
});

test('一分钟之前的批次不算进突发额度', () => {
  const decision = decideSend({ window: windowOf(8, 61_000), now: NOW, klass: 'reactive', limits: LIMITS });
  assert.equal(decision.ok, true);
});

test('减速带按最近一分钟的批数分档', () => {
  assert.equal(adaptiveGapMs(windowOf(2), NOW), 0);
  assert.equal(adaptiveGapMs(windowOf(3), NOW), 1000);
  assert.equal(adaptiveGapMs(windowOf(5), NOW), 1000);
  assert.equal(adaptiveGapMs(windowOf(6), NOW), 2000);
  assert.equal(decideSend({ window: windowOf(6), now: NOW, klass: 'reactive', limits: LIMITS }).extraGapMs, 2000);
});

test('超过一小时的条目被裁掉，也不占兜底', () => {
  const window = windowOf(SEND_CEILING_PER_HOUR, 2 * 3_600_000);
  assert.equal(trimWindow(window, NOW).length, 0);
  assert.equal(countSince(window, NOW, 3_600_000), 0);
  assert.equal(decideSend({ window, now: NOW, klass: 'reactive', limits: LIMITS }).ok, true);
});

test('兜底：一小时 240 批之后第 241 批被拦，理由是 ceiling', () => {
  const decision = decideSend({ window: windowOf(SEND_CEILING_PER_HOUR, 65_000), now: NOW, klass: 'reactive', limits: LIMITS });
  assert.equal(decision.ok, false);
  assert.equal(decision.code, 'ceiling');
});

test('额度为 0 表示不限', () => {
  const window = windowOf(30, 5_000, 'proactive');
  const decision = decideSend({ window, now: NOW, klass: 'proactive', limits: { sendPerMinute: 0, proactivePerHour: 0 } });
  assert.equal(decision.ok, true);
});
