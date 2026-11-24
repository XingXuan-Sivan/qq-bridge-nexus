// 回合契约：一个会话一次只有一个回合，且回合必须有明确去向。
// 这里的定时器是假的：测试自己推时钟，不依赖真实等待。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTurns, parseUntil } from '../src/turn/index.mjs';

function fakeClock(start = 0) {
  let now = start;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout: (fn, ms) => {
      const id = ++seq;
      timers.set(id, { at: now + Math.max(0, ms), fn });
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
    /** 推进时钟，按到期顺序执行（同刻按创建顺序）。 */
    advance(ms) {
      const target = now + ms;
      for (;;) {
        let next = null;
        for (const [id, timer] of timers) {
          if (timer.at > target) continue;
          if (!next || timer.at < next.timer.at || (timer.at === next.timer.at && id < next.id)) next = { id, timer };
        }
        if (!next) break;
        timers.delete(next.id);
        now = next.timer.at;
        next.timer.fn();
      }
      now = target;
    },
    pending: () => timers.size,
  };
}

function harness(opts = {}) {
  const clock = fakeClock();
  const settled = [];
  const turns = createTurns({
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    onSettle: (turn) => settled.push(turn),
    ...opts,
  });
  return { turns, clock, settled };
}

test('显式收尾：说了话 / 保持沉默 / 延后，各自记成对应去向', () => {
  const h = harness();
  h.turns.open('k', { sessionId: 's1', reason: 'direct', tier: 'direct' });
  h.turns.finish('k', { terminal: 'replied', readThroughSeq: 12 });
  assert.equal(h.settled.length, 1);
  assert.equal(h.settled[0].terminal, 'replied');
  assert.equal(h.settled[0].via, 'explicit');
  assert.equal(h.settled[0].readThroughSeq, 12);
  assert.equal(h.turns.activeCount(), 0);

  h.turns.open('k', { sessionId: 's1' });
  h.turns.finish('k', { terminal: 'silent' });
  assert.equal(h.settled[1].terminal, 'silent');

  h.turns.open('k', { sessionId: 's1' });
  h.turns.finish('k', { terminal: 'deferred', until: 'quiet:300s', onEvent: 'directed' });
  const deferred = h.settled[2];
  assert.equal(deferred.terminal, 'deferred');
  assert.equal(deferred.deferred.delayMs, 300_000);
  assert.equal(deferred.deferred.untilAt, 300_000);
  assert.equal(deferred.deferred.onEvent, 'directed');
});

test('until 说不清楚时只承认「这次沉默了」，不给远期唤醒', () => {
  const h = harness();
  h.turns.open('k', {});
  h.turns.finish('k', { terminal: 'deferred', until: '等他们回我' });
  assert.equal(h.settled[0].terminal, 'silent');
  assert.equal(h.settled[0].deferred, null);
});

test('未知去向按沉默收尾：宁可当成没说，也不编一个去向', () => {
  const h = harness();
  h.turns.open('k', {});
  h.turns.finish('k', { terminal: 'whatever' });
  assert.equal(h.settled[0].terminal, 'silent');
});

test('同一会话再开一次：上一个按「去向不明」结账，不并存', () => {
  const h = harness();
  h.turns.open('k', { sessionId: 's1' });
  h.clock.advance(1000);
  h.turns.open('k', { sessionId: 's1' });
  assert.equal(h.settled.length, 1);
  assert.equal(h.settled[0].terminal, 'unknown');
  assert.equal(h.settled[0].via, 'superseded');
  assert.equal(h.turns.activeCount(), 1, '新的那个还在');
});

test('工具一直在动就只推静默计时；彻底不动 45 秒按超时结账', () => {
  const h = harness();
  h.turns.open('k', {});
  for (let i = 0; i < 6; i += 1) {
    h.clock.advance(20_000);
    h.turns.touch('k');
  }
  assert.equal(h.settled.length, 0, '一直有活动就不该被静默超时收掉');
  h.clock.advance(44_000);
  assert.equal(h.settled.length, 0);
  h.clock.advance(1_500);
  assert.equal(h.settled.length, 1);
  assert.equal(h.settled[0].terminal, 'timeout');
  assert.equal(h.settled[0].via, 'inactivity');
});

test('总上限与活动无关：到点就结账，记成 deadline 超时', () => {
  const h = harness();
  h.turns.open('k', {});
  for (let i = 0; i < 20; i += 1) {
    h.clock.advance(20_000);
    h.turns.touch('k');
  }
  const timeout = h.settled.find((turn) => turn.via === 'deadline');
  assert.ok(timeout, '超过总数上限要有 deadline 收尾');
  assert.equal(timeout.terminal, 'timeout');
});

test('turn/end 到达即收尾，不等静默计时', () => {
  const h = harness();
  h.turns.open('k', { sessionId: 's1' });
  h.clock.advance(3_000);
  h.turns.settleByEvent('k', { terminal: 'replied', readThroughSeq: 9 });
  assert.equal(h.settled[0].via, 'turn/end');
  assert.equal(h.settled[0].endedAt, 3_000);
});

test('关掉之后不再有计时器残留', () => {
  const h = harness();
  h.turns.open('k', {});
  h.turns.finish('k', { terminal: 'silent' });
  assert.equal(h.clock.pending(), 0, '结账要清掉静默与上限两个计时器');
});

test('parseUntil：只认「等多久」，超上限钳断，写不清楚返回 null', () => {
  assert.equal(parseUntil('quiet:300s'), 300_000);
  assert.equal(parseUntil('quiet: 5m'), 300_000);
  assert.equal(parseUntil('after:90s'), 90_000);
  assert.equal(parseUntil('quiet:1500ms'), 1_500);
  assert.equal(parseUntil(12_000), 12_000);
  assert.equal(parseUntil('quiet:99999s'), 600_000, '远期承诺要钳到上限');
  assert.equal(parseUntil('quiet:0s'), null);
  assert.equal(parseUntil(''), null);
  assert.equal(parseUntil('until they answer'), null);
});
