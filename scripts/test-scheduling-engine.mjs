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

function harness(overrides = {}, { injectOk = true, openTurn } = {}) {
  const clock = makeClock();
  const events = [];
  const opens = [];
  const injections = [];
  // 领预算的次数要能被断言：重试不该重复付账。
  const budgets = [];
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
      if (openTurn) {
        const decided = openTurn(key, plan);
        if (decided) return decided;
      }
      opens.push({ key, ...plan });
      return { ok: true };
    },
    inject: (key, msg) => {
      injections.push({ key, ...msg });
      return injectOk;
    },
    takeBudget: (key, tier, meta) => {
      budgets.push({ key, tier, ...meta });
      return { ok: true };
    },
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout
  });
  return { clock, events, opens, injections, scheduler, policy, budgets };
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

test('direct 被挡下后收尾重开仍按 direct：理由原样带过去，不被 ambient 稀释', () => {
  const { scheduler, opens, events } = harness({}, { injectOk: false });
  const key = 'qq:group:41';
  scheduler.inbound(key, { tier: 'direct', reason: 'private' });
  assert.equal(opens.length, 1);
  // 引导失败：direct 只能进 pending，但必须记住这是一条 @。
  scheduler.inbound(key, { tier: 'direct', reason: 'atMention' });
  assert.ok(events.some((e) => e.kind === 'defer' && e.because === 'busy'));
  // 后面再来的水聊不能把「最强的那条」降级。
  scheduler.inbound(key, { tier: 'ambient', reason: 'backlog' });

  scheduler.finished(key, { terminal: 'silent' });
  assert.equal(opens.length, 2);
  assert.equal(opens[1].tier, 'direct', '被挡下的 @ 在下一枪仍是 direct');
  assert.equal(opens[1].reason, 'atMention', '理由照原样带过去');
});

test('只有 ambient 排队时，收尾重开仍是 ambient（不能一律升成 direct）', () => {
  const { scheduler, opens } = harness({}, { injectOk: false });
  const key = 'qq:group:43';
  scheduler.inbound(key, { tier: 'direct', reason: 'private' });
  scheduler.inbound(key, { tier: 'ambient', reason: 'backlog' });
  scheduler.finished(key, { terminal: 'silent' });
  assert.equal(opens.length, 2);
  assert.equal(opens[1].tier, 'ambient');
  assert.equal(opens[1].reason, 'backlog');
});

test('abort 时还有待办：按最强的那条重排，不跟着 abort 一起丢', () => {
  const { scheduler, clock, events } = harness({}, { injectOk: false });
  const key = 'qq:group:42';
  scheduler.inbound(key, { tier: 'direct', reason: 'private' });
  scheduler.inbound(key, { tier: 'direct', reason: 'quote' });
  scheduler.abort(key, { reason: 'pace_cooldown', retryAt: 0 });
  const planned = events.filter((e) => e.kind === 'plan' && e.retry).at(-1);
  assert.ok(planned, 'abort 后必须留下一次重试');
  assert.equal(planned.tier, 'direct');
  assert.equal(planned.reason, 'quote');
  clock.advance(1_100);
  assert.equal(scheduler.stateOf(key).state, 'busy', '重试到点应当重新开回合');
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

test('段内回合已结束：ambient 也立刻续一段，不吃合批窗口', () => {
  const { scheduler, clock, opens, events } = harness({}, { injectOk: false });
  const key = 'qq:group:9';
  scheduler.inbound(key, { tier: 'direct', reason: 'private' });
  scheduler.spoke(key);

  scheduler.inbound(key, { tier: 'ambient', reason: 'backlog' });
  assert.equal(scheduler.stateOf(key).state, 'busy', '段内新消息立刻开增量回合');
  assert.equal(opens.length, 2);
  assert.equal(opens[1].reason, 'continuity');
  assert.equal(opens[1].continuity, true, '增量回合要标记成续段，好换小提示词');
  assert.equal(scheduler.stateOf(key).runExchanges, 2);
  assert.ok(events.some((e) => e.kind === 'continuity_open' && e.exchanges === 2));
  clock.advance(10);
});

test('静默从最近一次活动算：最后一个人说话后 observeMs 才结账', () => {
  const { scheduler, clock, events } = harness();
  const key = 'qq:group:10';
  scheduler.inbound(key, { tier: 'direct', reason: 'private' });
  scheduler.spoke(key);

  clock.advance(20000);
  scheduler.inbound(key, { tier: 'ambient', reason: 'backlog' });
  assert.ok(events.some((e) => e.kind === 'inject' && e.ok));

  // 静默从最近一次活动（20000）算，45000 之后才结账。
  clock.advance(25001);
  assert.equal(scheduler.stateOf(key).state, 'observing', '刚说过话，不该提前退场');

  clock.advance(20000);
  assert.equal(scheduler.stateOf(key).state, 'suspended');
  assert.ok(events.some((e) => e.kind === 'run_end' && e.endReason === 'silent'));
  assert.ok(events.some((e) => e.kind === 'hold_end' && e.because === 'silent'));
});

test('段硬顶：到 runMs 就结账，哪怕群里还在说话', () => {
  const { scheduler, clock, events } = harness({
    presence: { runMs: { min: 10000, max: 10000 }, checkMs: { min: 10000, max: 10000 }, maxExchanges: 12, waitMs: 0, observeMs: 45000 }
  });
  const key = 'qq:group:11';
  scheduler.inbound(key, { tier: 'direct', reason: 'private' });
  scheduler.spoke(key);
  assert.equal(scheduler.stateOf(key).runCapAt, 10000);

  clock.advance(10001);
  assert.equal(scheduler.stateOf(key).state, 'suspended');
  assert.ok(events.some((e) => e.kind === 'run_end' && e.endReason === 'runMs'));
});

test('段内 direct 消息只注入，不另开回合，静默截止顺延', () => {
  const { scheduler, clock, injections, opens } = harness();
  const key = 'qq:group:13';
  scheduler.inbound(key, { tier: 'direct', reason: 'private' });
  scheduler.spoke(key);
  clock.advance(5000);

  scheduler.inbound(key, { tier: 'direct', reason: 'atMention' });
  assert.equal(injections.length, 1);
  assert.equal(opens.length, 1, '回合还开着就只塞消息');
  assert.equal(scheduler.stateOf(key).state, 'observing');
  assert.equal(scheduler.stateOf(key).observeUntil, 50000);
});

test('段内静默回看：没有待办就不开回合', () => {
  const { scheduler, clock, opens, events } = harness({
    presence: { runMs: { min: 0, max: 0 }, observeMs: 45000 }
  });
  const key = 'qq:group:14';
  scheduler.inbound(key, { tier: 'direct', reason: 'private' });
  scheduler.spoke(key);

  clock.advance(30001);
  assert.equal(opens.length, 1, '没人说话就别开回合花 token');
  assert.ok(events.some((e) => e.kind === 'run_check' && e.open === false && e.pending === 0));
  assert.equal(scheduler.stateOf(key).state, 'observing');
});

test('段内静默回看：真有待办才开增量回合', () => {
  const clock = makeClock();
  const events = [];
  const opens = [];
  let busy = true;
  const presence = { runMs: { min: 0, max: 0 }, observeMs: 45000 };
  const scheduler = createScheduler({
    now: clock.now,
    rng: () => 0,
    policy: () => ({ batching: { direct: { quietMs: 0, maxWaitMs: 0 }, ambient: { quietMs: 4000, maxWaitMs: 8000 } }, presence }),
    ledger: (e) => events.push(e),
    openTurn: (key, plan) => {
      if (plan.continuity && busy) return { ok: false, busy: true };
      opens.push({ key, ...plan });
      return { ok: true };
    },
    inject: () => false,
    takeBudget: () => ({ ok: true }),
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout
  });
  const key = 'qq:group:15';
  scheduler.inbound(key, { tier: 'direct', reason: 'private' });
  scheduler.spoke(key);

  scheduler.inbound(key, { tier: 'ambient', reason: 'backlog' });
  assert.equal(scheduler.stateOf(key).state, 'observing', '回合占着，先记账');
  assert.equal(scheduler.stateOf(key).runPending, 1);

  busy = false;
  clock.advance(30001);
  assert.equal(opens.length, 2, '回看到待办才开');
  assert.equal(opens[1].continuity, true);
  assert.ok(events.some((e) => e.kind === 'run_check' && e.open === true && e.pending === 1));
});

test('快照带段字段：段号、起点、硬顶、交接次数、上一句', () => {
  const { scheduler, clock } = harness();
  const key = 'qq:group:16';
  scheduler.inbound(key, { tier: 'direct', reason: 'private' });
  scheduler.spoke(key, { line: '我先看着，有事喊我' });

  const snap = scheduler.stateOf(key);
  assert.equal(snap.state, 'observing');
  assert.ok(snap.runId > 0);
  assert.equal(snap.runStartAt, 0);
  assert.equal(snap.runCapAt, 900000);
  assert.equal(snap.runExchanges, 1);
  assert.equal(snap.runCheckAt, 30000);
  assert.equal(snap.lastLine, '我先看着，有事喊我');
  clock.advance(10);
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

test('开回合时发现已有回合在跑：记 piggyback，退避重试而不是停在 busy 干等', () => {
  const clock = makeClock();
  const events = [];
  let attempts = 0;
  const scheduler = createScheduler({
    now: clock.now,
    rng: () => 0,
    policy: () => ({ batching: { direct: { quietMs: 0, maxWaitMs: 0 }, ambient: { quietMs: 0, maxWaitMs: 0 } } }),
    ledger: (e) => events.push(e),
    // 第一枪「外面还忙」，之后放行：用来确认它自己会再排一枪。
    openTurn: () => (++attempts === 1 ? { ok: false, busy: true } : { ok: true }),
    takeBudget: () => ({ ok: true }),
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout
  });
  scheduler.inbound('qq:group:9', { tier: 'direct', reason: 'private' });
  const first = scheduler.stateOf('qq:group:9');
  // 不能停在 busy：那等于「等一个可能永远不来的 finished」。退避重排，定时器立刻接上。
  assert.equal(first.state, 'delaying');
  assert.ok(first.dueAt > clock.now());
  assert.equal(first.pending, 1);
  assert.ok(events.some((e) => e.kind === 'piggyback'));
  assert.equal(events.filter((e) => e.kind === 'turn_start').length, 0);

  clock.advance(1_000 + 10);
  assert.equal(scheduler.stateOf('qq:group:9').state, 'busy');
  assert.equal(attempts, 2);
  assert.ok(events.some((e) => e.kind === 'turn_start'));
});

test('busy 自检：回合已经不在了就收回来重排，不会永久卡住', () => {
  const clock = makeClock();
  const events = [];
  let alive = true;
  const scheduler = createScheduler({
    now: clock.now,
    rng: () => 0,
    policy: () => ({ batching: { direct: { quietMs: 0, maxWaitMs: 0 }, ambient: { quietMs: 0, maxWaitMs: 0 } } }),
    ledger: (e) => events.push(e),
    openTurn: () => ({ ok: true }),
    takeBudget: () => ({ ok: true }),
    alive: () => alive,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout
  });
  scheduler.inbound('qq:group:12', { tier: 'direct', reason: 'private' });
  assert.equal(scheduler.stateOf('qq:group:12').state, 'busy');

  // 回合那头丢了（进程重启、回调被吞）：租约到点必须自查出来。
  alive = false;
  clock.advance(20_000 + 10);
  assert.notEqual(scheduler.stateOf('qq:group:12').state, 'busy');
  assert.ok(events.some((e) => e.kind === 'abort' && e.reason === 'stale_busy'));
});

test('收尾时带着没接上的消息：重开被自己判忙也要退避重排，不能停在 busy', () => {
  const clock = makeClock();
  const events = [];
  let attempts = 0;
  const scheduler = createScheduler({
    now: clock.now,
    rng: () => 0,
    policy: () => ({
      batching: { direct: { quietMs: 0, maxWaitMs: 0 }, ambient: { quietMs: 0, maxWaitMs: 0 } },
      steer: { gapMs: 0, maxPerTurn: 0 }
    }),
    ledger: (e) => events.push(e),
    // 前两次都「忙」：第一次开回合，第二次是收尾重开那一刻撞上自己还没收干净的标记。
    openTurn: () => (++attempts === 1 ? { ok: true } : attempts === 2 ? { ok: false, busy: true } : { ok: true }),
    takeBudget: () => ({ ok: true }),
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout
  });
  const key = 'qq:group:13';
  scheduler.inbound(key, { tier: 'direct', reason: 'private' });
  assert.equal(scheduler.stateOf(key).state, 'busy');

  // 回合里没插上的一条：记成 pending，收尾时要自己续上。
  scheduler.inbound(key, { tier: 'ambient', reason: 'backlog' });
  assert.equal(scheduler.stateOf(key).pending, 1);

  scheduler.finished(key, { terminal: 'silent' });
  // 收尾重开被判忙：必须落在有定时器的状态里，而不是 busy。
  assert.equal(scheduler.stateOf(key).state, 'delaying');
  clock.advance(1_000 + 10);
  assert.equal(scheduler.stateOf(key).state, 'busy');
  assert.equal(attempts, 3);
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

test('abort：段内那一枪被中止后回段里等，不会把会话永远卡在 busy', () => {
  // inject 失败 → 段内新消息会尝试开一次增量回合，模拟「开了回合但投递又被放弃」。
  const { scheduler, clock, events, opens } = harness({}, { injectOk: false });
  const key = 'qq:group:20';
  scheduler.inbound(key, { tier: 'direct', reason: 'private' });
  scheduler.finished(key, { terminal: 'replied' });
  const runId = scheduler.stateOf(key).runId;
  assert.ok(runId > 0, '发言之后应该在段里');
  assert.equal(scheduler.stateOf(key).state, 'observing');

  clock.advance(10);
  scheduler.inbound(key, { tier: 'ambient', reason: 'ambient' });
  assert.equal(scheduler.stateOf(key).state, 'busy', '注入失败应该已经尝试开增量回合');
  const opened = opens.length;
  assert.equal(opens.at(-1).continuity, true);

  // 投递在真正开出回合之前被放弃（节奏拦截、准入拒绝、会话重置都走这条路）。
  scheduler.abort(key, { reason: 'pace_cooldown', retryAt: 5000 });

  const st = scheduler.stateOf(key);
  assert.equal(st.state, 'observing', 'abort 之后要收回 busy');
  assert.equal(st.runId, runId, '段不能因为一枪被中止就丢掉');
  assert.ok(st.runPending >= 1, '这一枪要记成待续，等下一次回看');
  assert.ok(events.some((e) => e.kind === 'abort' && e.reason === 'pace_cooldown'));
  assert.equal(opens.length, opened, 'abort 本身不再开回合');

  // 下一次回看（段内回看固定 30 秒）会真的把增量回合开出来。
  clock.advance(30_001);
  assert.equal(opens.length, opened + 1);
  assert.equal(opens.at(-1).continuity, true);
  assert.equal(scheduler.stateOf(key).state, 'busy');
});

test('abort：不在段里的一枪退回 idle，下一条消息照常起段', () => {
  const { scheduler, opens } = harness();
  const key = 'qq:group:21';
  scheduler.inbound(key, { tier: 'direct', reason: 'private' });
  assert.equal(scheduler.stateOf(key).state, 'busy');

  scheduler.abort(key, { reason: 'admission_denied' });
  const st = scheduler.stateOf(key);
  assert.equal(st.state, 'idle');
  assert.equal(st.runId, 0);

  scheduler.inbound(key, { tier: 'direct', reason: 'private' });
  assert.equal(scheduler.stateOf(key).state, 'busy');
  assert.equal(opens.length, 2, 'abort 不该把会话钉死，后面还能开回合');
});

test('abort：给了 retryAt 就按点再排一枪，而不是立刻重试', () => {
  const { scheduler, clock, opens } = harness();
  const key = 'qq:group:22';
  scheduler.inbound(key, { tier: 'direct', reason: 'private' });
  scheduler.abort(key, { reason: 'pace_cooldown', retryAt: 3000 });
  assert.equal(scheduler.stateOf(key).state, 'delaying');

  const opened = opens.length;
  clock.advance(2_999);
  assert.equal(opens.length, opened, '没到 retryAt 不该再开');
  clock.advance(2);
  assert.equal(opens.length, opened + 1);
});

test('deny：准入拒绝收段退场，不再等到 runCapAt 空转', () => {
  const { scheduler, clock, events, opens } = harness();
  const key = 'qq:group:40';
  scheduler.inbound(key, { tier: 'direct', reason: 'private' });
  scheduler.finished(key, { terminal: 'replied' });
  const runId = scheduler.stateOf(key).runId;
  assert.ok(runId > 0, '发言之后应该在段里');
  const opened = opens.length;

  // 准入给了结论：这批消息不构成开口理由。调度器要收段，而不是 30 秒后再问一遍。
  scheduler.abort(key, { reason: 'denied_directed', deny: true });
  const st = scheduler.stateOf(key);
  assert.equal(st.state, 'suspended');
  assert.equal(st.runId, 0, 'deny 之后段必须收掉');
  assert.ok(events.some((e) => e.kind === 'run_end' && e.runId === runId && e.endReason === 'turn:denied_directed'));
  assert.ok(events.some((e) => e.kind === 'turn_end' && e.terminal === 'denied'));

  clock.advance(35 * 60_000);
  assert.equal(opens.length, opened, 'deny 之后不许自己再开回合');

  scheduler.inbound(key, { tier: 'direct', reason: 'private' });
  clock.advance(1_000);
  assert.equal(opens.length, opened + 1, '下一条真实消息照常起段');
});

test('deny：不在段里时也只退场，不钉住会话', () => {
  const { scheduler, clock, opens } = harness();
  const key = 'qq:group:41';
  scheduler.inbound(key, { tier: 'ambient', reason: 'backlog' });
  scheduler.abort(key, { reason: 'denied_passive', deny: true });
  assert.equal(scheduler.stateOf(key).state, 'suspended');

  const opened = opens.length;
  scheduler.inbound(key, { tier: 'ambient', reason: 'backlog' });
  clock.advance(9_000);
  assert.equal(opens.length, opened + 1);
});

test('重试不重复扣预算：同一枪只付一次钱', () => {
  const h = harness({}, { openTurn: () => ({ ok: false, busy: true }) });
  const key = 'qq:group:30';
  h.scheduler.inbound(key, { tier: 'ambient', reason: 'backlog', at: h.clock.now() });
  assert.equal(h.budgets.length, 0, '还在合批窗口里，这时候不该付账');

  h.clock.advance(4_001);
  assert.equal(h.budgets.length, 1, '第一枪付一次');
  assert.equal(h.scheduler.stateOf(key).state, 'delaying');

  h.clock.advance(1_100);
  assert.equal(h.budgets.length, 1, '退避重试不该再付一次');
  h.clock.advance(2_100);
  assert.equal(h.budgets.length, 1, '连着重试仍然只付一次');
  assert.ok(h.events.filter((e) => e.kind === 'queue').length >= 3, '每次尝试都该留一笔 queue 账');
});

test('重试不虚增待办：一条消息始终只算一条', () => {
  const h = harness({}, { openTurn: () => ({ ok: false, busy: true }) });
  const key = 'qq:group:31';
  h.scheduler.inbound(key, { tier: 'ambient', reason: 'backlog', at: h.clock.now() });

  h.clock.advance(4_001);
  assert.equal(h.scheduler.stateOf(key).pending, 1);
  h.clock.advance(1_100);
  assert.equal(h.scheduler.stateOf(key).pending, 1, '重试不该把一条消息记成两条');
  h.clock.advance(2_100);
  assert.equal(h.scheduler.stateOf(key).pending, 1, '重试多少次都还是一条');
});
