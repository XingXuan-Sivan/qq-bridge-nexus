// 热度：档位判定、窗口计数、策略覆盖。
// 纯单元测试，不启动桥接、不读时钟（`now` 显式传入）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { heatOf, heatCount, effectivePolicy, bucketTierOf, shouldInjectAmbient, DEFAULT_HEAT, HEAT_TIERS } from '../src/scheduling/heat.mjs';
import { resolveSchedulingPolicy, DEFAULT_POLICY } from '../src/scheduling/policy.mjs';
import { planDispatch } from '../src/scheduling/dispatcher.mjs';
import { takeToken } from '../src/scheduling/pacing.mjs';

const NOW = Date.parse('2026-11-25T14:00:00Z');
const ago = (ms) => NOW - ms;

const msg = (seq, offsetMs) => ({ seq, time: ago(offsetMs) });

test('默认值：3 分钟窗口、5 条算热、每小时上限 4/8/12', () => {
  assert.deepEqual(HEAT_TIERS, ['idle', 'warm', 'hot']);
  assert.equal(DEFAULT_HEAT.windowMs, 180000);
  assert.equal(DEFAULT_HEAT.hotMessages, 5);
  assert.deepEqual({ ...DEFAULT_HEAT.maxWakesPerHour }, { idle: 4, warm: 8, hot: 12 });
});

test('窗口计数：只数窗口内、未读与最近消息按 seq 去重', () => {
  const st = {
    unread: [msg(1, 10_000), msg(2, 20_000), msg(3, 400_000)],
    recentMessages: [msg(2, 20_000), msg(4, 30_000)],
  };
  assert.equal(heatCount(st, { windowMs: 180000, now: NOW }), 3, 'seq 1/2/4 在窗口内，seq 3 太旧，seq 2 重复只算一次');
});

test('同样的消息在更长的窗口里算更多条', () => {
  const st = { unread: [], recentMessages: [msg(1, 10_000), msg(2, 400_000)] };
  assert.equal(heatCount(st, { windowMs: 60000, now: NOW }), 1);
  assert.equal(heatCount(st, { windowMs: 600000, now: NOW }), 2);
});

test('没消息是 idle，有消息没说话是 warm，热闹且刚说过话才是 hot', () => {
  const quiet = { unread: [], recentMessages: [], pace: {} };
  assert.equal(heatOf(quiet, { policy: DEFAULT_POLICY, now: NOW }).tier, 'idle');

  const busyNoSpeak = {
    unread: [1, 2, 3, 4, 5, 6].map((i) => msg(i, i * 1000)),
    recentMessages: [],
    pace: {},
  };
  const warm = heatOf(busyNoSpeak, { policy: DEFAULT_POLICY, now: NOW });
  assert.equal(warm.tier, 'warm', '再热闹，没开口过也不该升到 hot');
  assert.equal(warm.count, 6);
  assert.equal(warm.spokeRecently, false);

  const busyAndSpeak = { ...busyNoSpeak, pace: { lastSpokeAt: ago(30_000) } };
  const hot = heatOf(busyAndSpeak, { policy: DEFAULT_POLICY, now: NOW });
  assert.equal(hot.tier, 'hot');
  assert.equal(hot.spokeRecently, true);
});

test('说过话但早已超出窗口，不算刚说过', () => {
  const st = { unread: [1, 2, 3, 4, 5, 6].map((i) => msg(i, i * 1000)), recentMessages: [], pace: { lastSpokeAt: ago(400_000) } };
  assert.equal(heatOf(st, { policy: DEFAULT_POLICY, now: NOW }).tier, 'warm');
});

test('阈值可配：4 条就够热时，5 条当然也算', () => {
  const policy = resolveSchedulingPolicy({ heat: { hotMessages: 4 } });
  const st = { unread: [1, 2, 3, 4].map((i) => msg(i, i * 1000)), recentMessages: [], pace: { lastSpokeAt: ago(1000) } };
  assert.equal(heatOf(st, { policy, now: NOW }).tier, 'hot');
});

test('策略覆盖：热时 ambient 窗口更短、补桶更快；direct 一概不动', () => {
  const policy = resolveSchedulingPolicy({});
  const hot = effectivePolicy(policy, 'hot');
  assert.equal(hot.batching.ambient.quietMs, 2000);
  assert.equal(hot.batching.ambient.maxWaitMs, 4000);
  assert.equal(hot.backlog.quietMs, 20000);
  assert.equal(hot.pacing.ambient.refillMs, 300000, '12 次/小时 ⇒ 每 5 分钟补 1 个');
  assert.equal(hot.pacing.ambient.capacity, 3);
  assert.deepEqual(hot.batching.direct, policy.batching.direct, 'direct 档不随热度变');

  const warm = effectivePolicy(policy, 'warm');
  assert.equal(warm.batching.ambient.quietMs, policy.batching.ambient.quietMs, 'warm 用默认节拍');
  assert.equal(warm.pacing.ambient.refillMs, 450000, '8 次/小时');

  const idle = effectivePolicy(policy, 'idle');
  assert.equal(idle.batching.ambient.quietMs, 8000, '安静群慢一点');
  assert.equal(idle.pacing.ambient.refillMs, 900000, '4 次/小时');
});

test('原策略不被就地改写', () => {
  const policy = resolveSchedulingPolicy({});
  const before = JSON.stringify(policy);
  effectivePolicy(policy, 'hot');
  assert.equal(JSON.stringify(policy), before);
});

test('每小时上限换算：配 0 表示不限速，退回默认补满速度', () => {
  const policy = resolveSchedulingPolicy({ heat: { maxWakesPerHour: { hot: 0 } } });
  const hot = effectivePolicy(policy, 'hot');
  assert.equal(hot.pacing.ambient.refillMs, policy.pacing.ambient.refillMs);
});

test('调度吃热度：热档把 ambient 合批窗压到 2 秒，并把档位带回结果', () => {
  const policy = resolveSchedulingPolicy({});
  const batch = { firstAt: NOW, prevAt: NOW };
  const input = {
    key: 'qq:group:1',
    now: NOW,
    state: { busy: false, deferred: null },
    policy,
    inbox: { directed: false, pending: 1, batchFrom: 1, batchTo: 1 },
    batch,
    heat: { tier: 'hot', count: 6 },
  };
  const hot = planDispatch(input);
  assert.equal(hot.queuedBecause, 'batch');
  assert.equal(hot.waitMs, 2000, '热档 ambient 安静窗 2 秒');
  assert.equal(hot.heat.tier, 'hot');

  const warm = planDispatch({ ...input, heat: { tier: 'warm', count: 2 } });
  assert.equal(warm.waitMs, policy.batching.ambient.quietMs, '温档用默认 4 秒');
});

test('不传热度时行为与改造前一致', () => {
  const policy = resolveSchedulingPolicy({});
  const plan = planDispatch({
    key: 'qq:group:1',
    now: NOW,
    state: { busy: false, deferred: null },
    policy,
    inbox: { directed: false, pending: 1, batchFrom: 1, batchTo: 1 },
    batch: { firstAt: NOW, prevAt: NOW },
  });
  assert.equal(plan.waitMs, policy.batching.ambient.quietMs);
  assert.equal(plan.heat, null);
});

test('扣哪个桶：clock 里自己找话说的算 ambient，恢复类不算', () => {
  // 只按档位记账会把「自己想说」绕过限流：这些必须落 ambient。
  for (const reason of ['followup', 'idle', 'silenceEnded', 'probe']) {
    assert.equal(bucketTierOf(reason, 'clock'), 'ambient', `${reason} 应计入 ambient 桶`);
  }
  // 恢复与系统事件不能计：拦住 timeout 会让会话停在「到期且没有定时器」的死态。
  for (const reason of ['timeout', 'resume', 'bootstrap', 'roleRefresh', 'admin', 'scheduled']) {
    assert.equal(bucketTierOf(reason, 'clock'), null, `${reason} 不该扣桶`);
  }
  // 带参数的唤醒按基名判：keyword:ai 属于 keyword，不进 clock 分支。
  assert.equal(bucketTierOf('keyword:ai', 'ambient'), 'ambient');
  assert.equal(bucketTierOf('atMention', 'direct'), 'direct');
  assert.equal(bucketTierOf('atMention', 'clock'), null, 'clock 档里点名不扣桶（它走 direct 档，本就不该出现在这里）');
  assert.equal(bucketTierOf('backlog', 'ambient'), 'ambient');
});

test('clock 抢话也会被打空拦截：桶空后不再放行', () => {
  const policy = resolveSchedulingPolicy({});
  const pacingPolicy = effectivePolicy(policy, 'hot'); // 12 次/时 ⇒ 5 分钟补一个
  let bucket = { direct: { tokens: 3, at: NOW }, ambient: { tokens: 1, at: NOW } };
  const take = (reason, tier, at) => {
    const target = bucketTierOf(reason, tier);
    if (!target) return { allowed: true, tokens: Infinity };
    const took = takeToken(bucket, target, pacingPolicy.pacing, at);
    bucket = took.state;
    return took;
  };
  assert.equal(take('followup', 'clock', NOW).allowed, true, '还有 1 个额度时放行');
  assert.equal(take('idle', 'clock', NOW).allowed, false, '额度用完后，clock 抢话同样被挡');
  assert.equal(take('timeout', 'clock', NOW).allowed, true, 'timeout 不扣桶，永远放行');
});
test('回合内注入只在热档开：冷群不打断，关掉开关也不注', () => {
  const on = resolveSchedulingPolicy({});
  assert.equal(shouldInjectAmbient({ tier: 'hot', count: 8 }, on), true, '热档默认注');
  assert.equal(shouldInjectAmbient({ tier: 'warm', count: 3 }, on), false, '温档不注');
  assert.equal(shouldInjectAmbient({ tier: 'idle', count: 0 }, on), false, '冷档不注');
  assert.equal(shouldInjectAmbient(null, on), false, '没有热度信息时不注');
  const off = resolveSchedulingPolicy({ heat: { injectAmbient: false } });
  assert.equal(off.heat.injectAmbient, false, '配置能关掉');
  assert.equal(shouldInjectAmbient({ tier: 'hot', count: 8 }, off), false, '关掉后热档也不注');
  assert.equal(resolveSchedulingPolicy({}).heat.injectAmbient, true, '默认开');
});
