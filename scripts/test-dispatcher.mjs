// 唤醒调度内核：决策顺序、合批窗口、档位映射、合批计数。
// 纯单元测试，不启动桥接、不读时钟。
import test from 'node:test';
import assert from 'node:assert/strict';
import { planDispatch, windowOf } from '../src/scheduling/dispatcher.mjs';
import { resolveSchedulingPolicy, DEFAULT_POLICY } from '../src/scheduling/policy.mjs';

const NOW = Date.parse('2026-11-24T05:00:00Z');

const POLICY = {
  adaptiveDebounce: true,
  // 与 `resolveSchedulingPolicy()` 的返回同形状：窗口参数在 `batching[tier]` 下。
  // 早先这里用扁平字段，正好掩盖了 windowOf 读错层级的问题。
  batching: {
    direct: { quietMs: 1200, maxWaitMs: 3000 },
    ambient: { quietMs: 4000, maxWaitMs: 8000 },
  },
};

const baseInput = (over = {}) => ({
  key: 'qq:group:1',
  now: NOW,
  state: { busy: false, deferred: null, lastIncomingAt: NOW },
  policy: POLICY,
  inbox: { directed: false, pending: 1, lastAt: NOW, batchFrom: 1, batchTo: 1 },
  ...over,
});

test('暂停与静默先于一切：defer 且立刻可重试', () => {
  const paused = planDispatch(baseInput({ state: { paused: true, busy: true } }));
  assert.equal(paused.action, 'defer');
  assert.equal(paused.queuedBecause, 'paused');
  assert.equal(paused.dueAt, NOW);
  const silenced = planDispatch(baseInput({ state: { silenced: true } }));
  assert.equal(silenced.queuedBecause, 'silenced');
});

test('回合在跑：defer 记 busy，不消耗合批窗口', () => {
  const plan = planDispatch(baseInput({ state: { busy: true } }));
  assert.equal(plan.action, 'defer');
  assert.equal(plan.queuedBecause, 'busy');
  assert.equal(plan.waitMs, 0, '回合结束后调用方会重新 plan，所以不需要给未来时刻');
});

test('deferred 未到期就等，被点名则穿透', () => {
  const until = NOW + 300_000;
  const idle = planDispatch(baseInput({ state: { deferred: { until } } }));
  assert.equal(idle.action, 'defer');
  assert.equal(idle.dueAt, until);
  assert.equal(idle.reason, 'resume');
  assert.equal(idle.queuedBecause, undefined, 'deferred 不是预算或繁忙性排队');
  const pinged = planDispatch(baseInput({ state: { deferred: { until } }, inbox: { directed: true, pending: 1 } }));
  assert.equal(pinged.action, 'wake');
  assert.equal(pinged.tier, 'direct');
});

test('合批窗口：窗口没到就等到窗口末，到了就唤醒', () => {
  const fresh = planDispatch(baseInput({ batch: { firstAt: NOW, prevAt: NOW } }));
  assert.equal(fresh.action, 'defer');
  assert.equal(fresh.queuedBecause, 'batch');
  assert.equal(fresh.dueAt, NOW + windowOf({ policy: POLICY, tier: 'ambient', now: NOW, batch: { firstAt: NOW, prevAt: NOW } }));

  // 窗口已过：直接唤醒
  const aged = planDispatch(baseInput({ batch: { firstAt: NOW - 60_000, prevAt: NOW - 60_000 } }));
  assert.equal(aged.action, 'wake');

  // 群聊追加重置窗口，但不超过 maxWait
  const appended = windowOf({ policy: POLICY, tier: 'ambient', now: NOW, batch: { firstAt: NOW - 30_000, prevAt: NOW } });
  assert.ok(appended <= POLICY.batching.ambient.maxWaitMs, '追加重置不能突破上限');
});

test('被点名走 direct 档，窗口按 direct 参数算', () => {
  const plan = planDispatch(baseInput({ inbox: { directed: true, pending: 1 }, batch: { firstAt: NOW, prevAt: NOW } }));
  assert.equal(plan.tier, 'direct');
  assert.equal(plan.reason, 'direct');
  assert.equal(plan.queuedBecause, 'batch');
  assert.ok(plan.waitMs <= POLICY.batching.direct.maxWaitMs);
});

test('基名不再映射：followup 与其余被动唤醒同样归 ambient', () => {
  const followup = planDispatch(baseInput({ batch: { reason: 'followup', firstAt: NOW - 60_000, prevAt: NOW - 60_000 } }));
  assert.equal(followup.reason, 'ambient', 'followup 已是唤醒原因基名，reasonOf 不再改写');
  const ambient = planDispatch(baseInput({ batch: { reason: 'backlog', firstAt: NOW - 60_000, prevAt: NOW - 60_000 } }));
  assert.equal(ambient.reason, 'ambient');
});

test('合批计数：from/to/count 一并带回，便于台账记账', () => {
  const plan = planDispatch(baseInput({ inbox: { directed: false, pending: 3, batchFrom: 10, batchTo: 12 } }));
  assert.deepEqual(plan.batch, { from: 10, to: 12, count: 3 });
});

test('策略来自 resolveSchedulingPolicy：配置里改窗口，windowOf 必须跟着变', () => {
  const policy = resolveSchedulingPolicy({ directQuietMs: 5000, directMaxWaitMs: 5000 });
  const window = windowOf({ policy, tier: 'direct', now: NOW, batch: { firstAt: NOW, prevAt: NOW } });
  assert.equal(window, 5000, '配置 5000 毫秒要立刻生效，不能悄悄退回默认值');
  // 没配的那一档仍走引擎默认
  assert.equal(windowOf({ policy, tier: 'ambient', now: NOW, batch: { firstAt: NOW, prevAt: NOW } }), DEFAULT_POLICY.ambientQuietMs);
  // 窗口为 0 表示「不等」：maxWaitMs 配 0 时不得再算出一个正数
  const noWait = resolveSchedulingPolicy({ directMaxWaitMs: 0 });
  assert.equal(windowOf({ policy: noWait, tier: 'direct', now: NOW, batch: { firstAt: NOW, prevAt: NOW } }), 0);
});

test('热度参与窗口：hot 缩到 2 秒、backlog 缩到 20 秒，并原样带回', () => {
  const policy = resolveSchedulingPolicy({});
  const hot = planDispatch(baseInput({ policy, heat: { tier: 'hot', count: 9 }, batch: { reason: 'backlog', firstAt: NOW, prevAt: NOW } }));
  assert.equal(hot.heat?.tier, 'hot');
  assert.equal(hot.delayMs ?? hot.dueAt - NOW, 2000, 'hot 档的 ambient 安静窗是 2 秒');
  const idle = planDispatch(baseInput({ policy, heat: { tier: 'idle', count: 0 }, batch: { reason: 'backlog', firstAt: NOW, prevAt: NOW } }));
  assert.equal(idle.delayMs ?? idle.dueAt - NOW, 8000, 'idle 档不加速，仍是 8 秒');
});

test('热度只改节拍不改档位：direct 档不受热度影响', () => {
  const policy = resolveSchedulingPolicy({});
  const plan = planDispatch(baseInput({ policy, heat: { tier: 'hot', count: 9 }, inbox: { directed: true, pending: 1 }, batch: { firstAt: NOW, prevAt: NOW } }));
  assert.equal(plan.tier, 'direct');
  assert.equal(plan.delayMs ?? plan.dueAt - NOW, 1200, 'direct 窗口仍是 1200 毫秒');
});
