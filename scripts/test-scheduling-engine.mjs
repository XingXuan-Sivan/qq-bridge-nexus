import test from 'node:test';
import assert from 'node:assert/strict';
import { createScheduler } from '../src/scheduling/scheduler.mjs';

/** 手动时钟：只有 advance() 才推进，定时器按到期顺序回调。 */
function makeClock() {
  let t = 0;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => t,
    setTimeout: (fn, ms) => {
      const id = ++seq;
      timers.set(id, { fn, at: t + Math.max(0, ms) });
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
    advance(ms) {
      const target = t + ms;
      for (let guard = 0; guard < 50; guard += 1) {
        const due = [...timers.entries()].filter(([, v]) => v.at <= target).sort((a, b) => a[1].at - b[1].at);
        if (!due.length) break;
        const [id, v] = due[0];
        timers.delete(id);
        t = Math.max(t, v.at);
        v.fn();
      }
      t = target;
    },
    pending: () => timers.size
  };
}

function harness(overrides = {}, { injectOk = true } = {}) {
  const clock = makeClock();
  const events = [];
  const opens = [];
  const injections = [];
  const policy = {
    batching: { direct: { quietMs: 0, maxWaitMs: 0 }, ambient: { quietMs: 4000, maxWaitMs: 8000 } },
    presence: { runMs: { min: 900000, max: 1800000 }, checkMs: { min: 10000, max: 30000 }, maxExchanges: 12, waitMs: 30000, observeMs: 45000 },
    steer: { gapMs: 800, maxPerTurn: 3 },
    ...overrides
  };
  const scheduler = createScheduler({
    now: clock.now,
    rng: () => 0,
    policy: () => policy,
    ledger: (e) => events.push(e),
    openTurn: (key, plan) => {
      opens.push({ key, ...plan });
      return { ok: true };
    },
    inject: (key, msg) => {
      injections.push({ key, ...msg });
      return injectOk;
    },
    takeBudget: () => ({ ok: true }),
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout
  });
  return { clock, events, opens, injections, scheduler, policy };
}

test('direct 事件不攒批，直接开回合', () => {
  const { scheduler, clock, opens, events } = harness();
  scheduler.inbound('qq:group:1', { tier: 'direct', reason: 'atMention' });
  assert.equal(scheduler.stateOf('qq:group:1').state, 'busy');
  assert.equal(opens.length, 1);
  assert.equal(opens[0].reason, 'atMention');
  assert.ok(events.some((e) => e.kind === 'open'));
  clock.advance(10);
});

test('ambient 事件先进 delaying，窗口到了才开回合', () => {
  const { scheduler, clock, opens } = harness();
  const key = 'qq:group:2';
  scheduler.inbound(key, { tier: 'ambient', reason: 'backlog', at: clock.now() });
  assert.equal(scheduler.stateOf(key).state, 'delaying');
  assert.equal(opens.length, 0);
  clock.advance(3999);
  assert.equal(opens.length, 0);
  clock.advance(2);
  assert.equal(opens.length, 1);
  assert.equal(scheduler.stateOf(key).state, 'busy');
});

test('delaying 里来了 direct，窗口立刻到期', () => {
  const { scheduler, clock, opens } = harness();
  const key = 'qq:group:3';
  scheduler.inbound(key, { tier: 'ambient', reason: 'backlog', at: clock.now() });
  assert.equal(scheduler.stateOf(key).state, 'delaying');
  scheduler.inbound(key, { tier: 'direct', reason: 'atMention' });
  assert.equal(scheduler.stateOf(key).state, 'busy');
  assert.equal(opens.length, 1);
  assert.equal(opens[0].reason, 'atMention');
  clock.advance(10);
});

test('busy 里的 direct 走引导，不新开回合；间隔内不重复引导', () => {
  const { scheduler, clock, opens, injections, events } = harness();
  const key = 'qq:group:4';
  scheduler.inbound(key, { tier: 'direct', reason: 'private' });
  scheduler.inbound(key, { tier: 'direct', reason: 'atMention' });
  assert.equal(injections.length, 1);
  assert.equal(opens.length, 1);
  assert.ok(events.some((e) => e.kind === 'steer'));
  assert.equal(scheduler.stateOf(key).steered, 1, '插过话要让提示词知道有人在等');

  scheduler.inbound(key, { tier: 'direct', reason: 'quote' });
  assert.equal(injections.length, 1, '800ms 内不重复引导');
  assert.ok(events.some((e) => e.kind === 'defer' && e.because === 'busy'));

  clock.advance(900);
  scheduler.inbound(key, { tier: 'direct', reason: 'keyword:ai' });
  assert.equal(injections.length, 2);
});

test('busy 里的 ambient 只排队不打断', () => {
  const { scheduler, clock, injections, events } = harness();
  const key = 'qq:group:5';
  scheduler.inbound(key, { tier: 'direct', reason: 'private' });
  scheduler.inbound(key, { tier: 'ambient', reason: 'backlog' });
  assert.equal(injections.length, 0);
  assert.ok(events.some((e) => e.kind === 'defer' && e.because === 'busy'));
  clock.advance(10);
});

test('发言后进 observing，注入会延长观察，到期直接退场', () => {
  const { scheduler, clock, injections, events } = harness();
  const key = 'qq:group:6';
  scheduler.inbound(key, { tier: 'direct', reason: 'private' });
  scheduler.spoke(key);
  assert.equal(scheduler.stateOf(key).state, 'observing');

  clock.advance(20000);
  scheduler.inbound(key, { tier: 'ambient', reason: 'backlog' });
  assert.equal(injections.length, 1);
  assert.ok(events.some((e) => e.kind === 'inject' && e.ok));

  // observeMs 45000 已过，但注入把它推后到封顶；v2 没有静默保持期，到期直接退场。
  clock.advance(45000 + 10);
  assert.equal(scheduler.stateOf(key).state, 'suspended');
  assert.ok(!events.some((e) => e.kind === 'hold'));
  assert.ok(events.some((e) => e.kind === 'hold_end'));
});

test('观察窗内回合已结束：direct 立刻开新回合，不把消息留在窗里', () => {
  const { scheduler, clock, opens, injections } = harness({}, { injectOk: false });
  const key = 'qq:group:8';
  scheduler.inbound(key, { tier: 'direct', reason: 'private' });
  scheduler.spoke(key);
  assert.equal(scheduler.stateOf(key).state, 'observing');

  scheduler.inbound(key, { tier: 'direct', reason: 'atMention' });
  assert.equal(injections.length, 1, '先尝试注入');
  assert.equal(scheduler.stateOf(key).state, 'busy');
  assert.equal(opens.length, 2, '注入失败要重新开一枪');
  clock.advance(10);
});

test('观察窗内回合已结束：ambient 按合批窗口排下一次，不吞到退场之后', () => {
  const { scheduler, clock, opens } = harness({}, { injectOk: false });
  const key = 'qq:group:9';
  scheduler.inbound(key, { tier: 'direct', reason: 'private' });
  scheduler.spoke(key);

  scheduler.inbound(key, { tier: 'ambient', reason: 'backlog', at: clock.now() });
  assert.equal(scheduler.stateOf(key).state, 'delaying');
  clock.advance(3999);
  assert.equal(opens.length, 1);
  clock.advance(2);
  assert.equal(opens.length, 2);
  assert.equal(opens[1].reason, 'backlog');
});

test('观察窗顺延有上限：延到 observeMs 封顶，不会无限续期', () => {
  const { scheduler, clock, events } = harness({ presence: { waitMs: 30000, observeMs: 45000 } });
  const key = 'qq:group:10';
  scheduler.inbound(key, { tier: 'direct', reason: 'private' });
  scheduler.spoke(key);

  clock.advance(20000);
  scheduler.inbound(key, { tier: 'ambient', reason: 'backlog' });
  assert.ok(events.some((e) => e.kind === 'inject' && e.ok));

  // 期望延到 45000 封顶，而不是 20000+30000=50000。
  clock.advance(25001);
  assert.equal(scheduler.stateOf(key).state, 'suspended');
});

test('held 里的 direct 立刻开新回合，ambient 只记待办', () => {
  const { scheduler, clock, opens, events } = harness();
  const key = 'qq:group:7';
  scheduler.inbound(key, { tier: 'direct', reason: 'private' });
  // 只有「稍后再说」才会进 held：回合已经结束，但留着一个到点要回来的约定。
  scheduler.finished(key, { terminal: 'deferred', until: clock.now() + 600000 });
  assert.equal(scheduler.stateOf(key).state, 'held');

  scheduler.inbound(key, { tier: 'ambient', reason: 'backlog' });
  assert.equal(scheduler.stateOf(key).state, 'held');
  assert.ok(events.some((e) => e.kind === 'defer' && e.because === 'held'));

  scheduler.inbound(key, { tier: 'direct', reason: 'atMention' });
  assert.equal(scheduler.stateOf(key).state, 'busy');
  assert.equal(opens.length, 2);
});

test('预算被拒：等到回填时刻再试，不建回合', () => {
  const clock = makeClock();
  const events = [];
  const opens = [];
  const scheduler = createScheduler({
    now: clock.now,
    rng: () => 0,
    policy: () => ({ batching: { direct: { quietMs: 0, maxWaitMs: 0 }, ambient: { quietMs: 0, maxWaitMs: 0 } } }),
    ledger: (e) => events.push(e),
    openTurn: () => {
      opens.push(1);
      return { ok: true };
    },
    takeBudget: () => ({ ok: false, bucket: 'ambient-budget', retryAt: clock.now() + 60000 }),
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout
  });
  scheduler.inbound('qq:group:8', { tier: 'ambient', reason: 'backlog' });
  assert.equal(scheduler.stateOf('qq:group:8').state, 'delaying');
  assert.equal(scheduler.stateOf('qq:group:8').dueAt, clock.now() + 60000);
  assert.equal(opens.length, 0);
  const deny = events.find((e) => e.kind === 'deny');
  assert.ok(deny);
  assert.equal(deny.code, 'ambient-budget');
});

test('开回合时发现已有回合在跑：记 piggyback，不重复开', () => {
  const clock = makeClock();
  const events = [];
  const scheduler = createScheduler({
    now: clock.now,
    rng: () => 0,
    policy: () => ({ batching: { direct: { quietMs: 0, maxWaitMs: 0 }, ambient: { quietMs: 0, maxWaitMs: 0 } } }),
    ledger: (e) => events.push(e),
    openTurn: () => ({ ok: false, busy: true }),
    takeBudget: () => ({ ok: true }),
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout
  });
  scheduler.inbound('qq:group:9', { tier: 'direct', reason: 'private' });
  assert.equal(scheduler.stateOf('qq:group:9').state, 'busy');
  assert.ok(events.some((e) => e.kind === 'piggyback'));
  assert.equal(events.filter((e) => e.kind === 'turn_start').length, 0);
});

test('silent 收尾直接退场，deferred 收尾进 held 并带到点', () => {
  const { scheduler, clock, events } = harness();
  const a = 'qq:group:10';
  scheduler.inbound(a, { tier: 'direct', reason: 'private' });
  scheduler.finished(a, { terminal: 'silent' });
  assert.equal(scheduler.stateOf(a).state, 'suspended');

  const b = 'qq:group:11';
  scheduler.inbound(b, { tier: 'direct', reason: 'private' });
  scheduler.finished(b, { terminal: 'deferred', until: clock.now() + 60000 });
  assert.equal(scheduler.stateOf(b).state, 'held');
  clock.advance(60000 + 10);
  // 「稍后再说」到点要叫醒一次，而不是静默退场。
  assert.equal(scheduler.stateOf(b).state, 'busy');
  assert.ok(events.some((e) => e.kind === 'hold_end' && e.resume === true));
  assert.ok(events.some((e) => e.kind === 'turn_end' && e.terminal === 'silent'));
});

test('任何时刻只有一个定时器在等', () => {
  const { scheduler, clock } = harness();
  scheduler.inbound('qq:group:12', { tier: 'ambient', reason: 'backlog', at: clock.now() });
  scheduler.inbound('qq:group:13', { tier: 'ambient', reason: 'backlog', at: clock.now() });
  scheduler.inbound('qq:group:14', { tier: 'direct', reason: 'private' });
  scheduler.spoke('qq:group:14');
  assert.ok(clock.pending() <= 1, `期望最多 1 个定时器，实际 ${clock.pending()}`);
  clock.advance(5000);
  assert.ok(clock.pending() <= 1);
});
test('睡眠租约：到点按 timeout 叫醒；取消睡眠不动当前状态', () => {
  const { scheduler, clock, opens, events } = harness();
  const key = 'qq:group:9';
  scheduler.sleep(key, { untilAt: 5 * 60 * 1000 });
  assert.equal(scheduler.stateOf(key).state, 'suspended');
  clock.advance(5 * 60 * 1000 + 10_000);
  assert.equal(opens.length, 1);
  assert.equal(opens[0].reason, 'timeout');
  assert.ok(events.some((e) => e.kind === 'sleep_end'));

  const k2 = 'qq:group:10';
  scheduler.sleep(k2, { untilAt: 60 * 60 * 1000 });
  scheduler.sleep(k2, {});
  assert.equal(scheduler.stateOf(k2).state, 'suspended');
  assert.equal(scheduler.stateOf(k2).dueAt, 0, '取消睡眠后不该再留到期时间');
});
