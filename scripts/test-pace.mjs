// 节奏闸门测试：判定顺序、冷却、选择性沉默、冷场开口、冷场试探、记账。
//
// 约定：时间参数全部来自调度段（policy），行为段只管表达、不参与判定——所以这些用例里
// 一概不传 behavior。随机源注入固定值，不靠概率碰运气。

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  PACE_CODES,
  isDirectReason,
  noteSkipped,
  noteSpoken,
  paceStateOf,
  paceVerdict,
  replyDelayOf,
  resetPace,
} from '../src/session/pace.mjs';

const NOW = 1_700_000_000_000;

/** 只写关心的字段，其余留给模块的缺省。 */
function policyOf({ cooldownMs = 0, skipProbability = 0, spin = {} } = {}) {
  return { pacing: { cooldownMs }, skipProbability, spin };
}

function paceOf(pace) {
  return { pace };
}

const speak = (verdict) => verdict.action === 'speak';
const holdCode = (verdict) => (verdict.action === 'hold' ? verdict.code : 'speak');

test('判定一：直接档与操作者通道永不被节奏拦', () => {
  const policy = policyOf({ cooldownMs: 60_000, skipProbability: 1 });
  const st = paceOf({ lastSpokeAt: NOW - 1, probedAt: NOW - 1 });
  for (const reason of ['private', 'atMention', 'quote', 'keyword', 'keyword:小鲸鱼']) {
    assert.equal(isDirectReason(reason), true, `${reason} 属于直接档`);
    assert.equal(speak(paceVerdict({ policy, st, reason, now: NOW, rng: () => 0 })), true, `${reason} 不该被拦`);
  }
  // 非直接档就是闲话：backlog / idle / silenceEnded 等。
  for (const reason of ['backlog', 'idle', 'silenceEnded', 'poke']) {
    assert.equal(isDirectReason(reason), false, `${reason} 不是直接档`);
  }
  // operator 通道（管理员代发）同样免疫冷却与选择性沉默。
  assert.equal(speak(paceVerdict({ policy, st, reason: 'backlog', operator: true, now: NOW, rng: () => 0 })), true);
  // 反证：同一份配置下普通闲话会被冷却拦。
  assert.equal(holdCode(paceVerdict({ policy, st, reason: 'backlog', now: NOW, rng: () => 0 })), PACE_CODES.cooldown);
});

test('判定二：冷却未到期 → pace_cooldown，retryAt 指向冷却结束时刻', () => {
  const policy = policyOf({ cooldownMs: 5000 });
  const st = paceOf({ lastSpokeAt: NOW - 1000 });
  const verdict = paceVerdict({ policy, st, reason: 'backlog', now: NOW, rng: () => 0 });
  assert.equal(verdict.action, 'hold');
  assert.equal(verdict.code, PACE_CODES.cooldown);
  assert.equal(verdict.retryAt, NOW - 1000 + 5000);
  // 冷却到期就放行。
  assert.equal(speak(paceVerdict({ policy, st, reason: 'backlog', now: NOW + 4000, rng: () => 0 })), true);
  // cooldownMs 为 0 等于不限制；没说过话也不触发。
  assert.equal(speak(paceVerdict({ policy: policyOf({ cooldownMs: 0 }), st, reason: 'backlog', now: NOW })), true);
  assert.equal(speak(paceVerdict({ policy, st: paceOf({}), reason: 'backlog', now: NOW })), true);
  // 调用方给的下限（热场防插话）与档案冷取较大值。同上：档案 0、下限 15s 时仍会拦。
  const floored = policyOf({ cooldownMs: 0 });
  const justSpoke = paceOf({ lastSpokeAt: NOW - 1000 });
  assert.equal(holdCode(paceVerdict({ policy: floored, st: justSpoke, reason: 'backlog', cooldownFloorMs: 15_000, now: NOW })), PACE_CODES.cooldown);
});

test('判定三：选择性沉默 → 越热闹越容易少说，刚说过话就不跳', () => {
  const policy = policyOf({ skipProbability: 0.8 });
  const alone = paceVerdict({ policy, st: paceOf({}), reason: 'backlog', now: NOW, rng: () => 0.5 });
  assert.equal(alone.action, 'hold');
  assert.equal(alone.code, PACE_CODES.skip);
  // 随机数高于阈值就放行。
  assert.equal(speak(paceVerdict({ policy, st: paceOf({}), reason: 'backlog', now: NOW, rng: () => 0.95 })), true);
  // 越热闹，阈值越低（最多减 0.5）：5 条未读时 0.8-0.5=0.3。
  const busy = { pace: {}, unread: [1, 2, 3, 4, 5].map((seq) => ({ seq })) };
  assert.equal(speak(paceVerdict({ policy, st: busy, reason: 'backlog', now: NOW, rng: () => 0.4 })), true);
  assert.equal(holdCode(paceVerdict({ policy, st: busy, reason: 'backlog', now: NOW, rng: () => 0.2 })), PACE_CODES.skip);
  // 刚说过话（60 秒内）不跳：避免连着两轮都装没看见。
  const justSpoke = paceOf({ lastSpokeAt: NOW - 1000 });
  assert.equal(speak(paceVerdict({ policy, st: justSpoke, reason: 'backlog', now: NOW, rng: () => 0 })), true);
  // skipProbability 为 0 等于从不因「热闹」沉默。
  assert.equal(speak(paceVerdict({ policy: policyOf({ skipProbability: 0 }), st: paceOf({}), reason: 'backlog', now: NOW, rng: () => 0 })), true);
  // 只拦 backlog：冷场与直接档各有各的判定。
  assert.equal(speak(paceVerdict({ policy, st: paceOf({}), reason: 'silenceEnded', now: NOW, rng: () => 0 })), true);
});

test('判定四：冷场主动开口 → 按 spin.probability 冒泡，没冒就隔 spin.cooldownMs 再来', () => {
  const policy = policyOf({ spin: { idle: { probability: 0, cooldownMs: 1000 } } });
  const verdict = paceVerdict({ policy, st: paceOf({}), reason: 'idle', now: NOW, rng: () => 0 });
  assert.equal(verdict.action, 'hold');
  assert.equal(verdict.code, PACE_CODES.idle);
  assert.equal(verdict.retryAt, NOW + 1000, '复查时刻 = now + spin.idle.cooldownMs');
  // 概率为 1 → 每次都开口。
  assert.equal(speak(paceVerdict({ policy: policyOf({ spin: { idle: { probability: 1, cooldownMs: 1000 } } }), st: paceOf({}), reason: 'idle', now: NOW, rng: () => 0.99 })), true);
  // 只对 idle 生效：闲话不受影响。
  assert.equal(speak(paceVerdict({ policy, st: paceOf({}), reason: 'backlog', now: NOW, rng: () => 0 })), true);
});

test('判定五：冷场试探的间隔就是 spin.idle.cooldownMs', () => {
  const policy = policyOf({ spin: { idle: { cooldownMs: 60_000 } } });
  const fresh = paceVerdict({ policy, st: paceOf({ probedAt: NOW - 1000 }), reason: 'silenceEnded', now: NOW });
  assert.equal(fresh.action, 'hold');
  assert.equal(fresh.code, PACE_CODES.probe);
  // 超过间隔可以再试一次。
  assert.equal(speak(paceVerdict({ policy, st: paceOf({ probedAt: NOW - 120_000 }), reason: 'silenceEnded', now: NOW })), true);
  // 从没试探过 → 放行。
  assert.equal(speak(paceVerdict({ policy, st: paceOf({}), reason: 'silenceEnded', now: NOW })), true);
  // 冷却为 0 等于关掉这条。
  assert.equal(speak(paceVerdict({ policy: policyOf({ spin: { idle: { cooldownMs: 0 } } }), st: paceOf({ probedAt: NOW - 1 }), reason: 'silenceEnded', now: NOW })), true);
});

test('判定六：都不命中就放行，空入参也不炸', () => {
  assert.deepEqual(paceVerdict({ policy: policyOf(), st: paceOf({}), reason: 'backlog', now: NOW }), { action: 'speak' });
  assert.deepEqual(paceVerdict({ now: NOW }), { action: 'speak' });
  assert.deepEqual(paceVerdict(), { action: 'speak' });
  // 行为段不再参与判定：传进来也不会改变结论。
  assert.deepEqual(paceVerdict({ behavior: { pacing: { presenceWindowMs: { min: 900_000, max: 1_800_000 } } }, now: NOW }), { action: 'speak' });
});

test('记账：noteSpoken 更新 lastSpokeAt，probe 记 probedAt', () => {
  const st = {};
  noteSpoken(st, { now: NOW });
  assert.equal(st.pace.lastSpokeAt, NOW);
  assert.equal(st.pace.probedAt, 0, '普通发言不是试探');
  assert.equal('presenceUntilAt' in st.pace, false, '节奏记账里不再有在场窗口');

  // 记住之后，冷却判定立刻生效（这是 noteSpoken 与判定二的对接点）。
  const policy = policyOf({ cooldownMs: 5000 });
  assert.equal(holdCode(paceVerdict({ policy, st, reason: 'backlog', now: NOW + 1000 })), PACE_CODES.cooldown);
  assert.equal(speak(paceVerdict({ policy, st, reason: 'backlog', now: NOW + 6000 })), true);

  // probe 记账给判定五用。
  const probed = {};
  noteSpoken(probed, { probe: true, now: NOW });
  assert.equal(probed.pace.probedAt, NOW);
});

test('记账：noteSkipped 去重排序、只留最近 200 条；paceStateOf 缺省空状态', () => {
  const st = {};
  assert.deepEqual(noteSkipped(st, [3, 1, 3, 2]), [1, 2, 3]);
  assert.deepEqual(noteSkipped(st, [0, -1, 'x', 4]), [1, 2, 3, 4], '非法序号直接丢弃');
  const many = Array.from({ length: 250 }, (_, index) => index + 1);
  const kept = noteSkipped(st, many);
  assert.equal(kept.length, 200);
  assert.equal(kept.at(-1), 250, '保留的是最近的');
  assert.equal(kept[0], 51);

  // 空状态：全 0，不写盘。
  assert.deepEqual(paceStateOf({}), { lastSpokeAt: 0, probedAt: 0, skipped: [] });
  assert.deepEqual(paceStateOf(undefined), { lastSpokeAt: 0, probedAt: 0, skipped: [] });
  const source = { pace: { lastSpokeAt: 1, probedAt: 3, skipped: [7] } };
  const copy = paceStateOf(source);
  copy.skipped.push(8);
  assert.deepEqual(source.pace.skipped, [7], '取出来的是拷贝');
});

test('重置：resetPace 只删会话上的 pace 记账', () => {
  const st = { key: 'qq:group:1', unread: [], pace: { lastSpokeAt: NOW, skipped: [1] } };
  resetPace(st);
  assert.equal('pace' in st, false, 'pace 记账要整块清掉，新会话不继承冷却');
  assert.equal(st.key, 'qq:group:1', '会话本身不动');
  // 空状态、缺参都不炸。
  assert.equal(resetPace(null), undefined);
  assert.equal(resetPace(undefined), undefined);
  assert.deepEqual(resetPace('qq:group:1'), undefined);
});

test('拟人等待：replyDelayOf 读调度段区间，只在区间内取一次，0 表示不等', () => {
  const policy = { pacing: { replyDelayMs: { min: 1200, max: 3000 } } };
  assert.equal(replyDelayOf(policy, () => 0), 1200, 'rng=0 取区间下限');
  assert.equal(replyDelayOf(policy, () => 0.999999), 2999, 'rng 逼近 1 仍不超过上限');
  // 区间上下限写反、负数、字符串都按「不小于 0 的整数」归一。
  assert.equal(replyDelayOf({ pacing: { replyDelayMs: { min: 3000, max: 1200 } } }, () => 0.5), 3000);
  assert.equal(replyDelayOf({ pacing: { replyDelayMs: { min: -500, max: 100 } } }, () => 0), 0);
  assert.equal(replyDelayOf({ pacing: { replyDelayMs: { min: '1500', max: '1500' } } }, () => 0.7), 1500);
  // 关掉这条：上限为 0 / 没配 pacing / 空入参都返回 0。
  assert.equal(replyDelayOf({ pacing: { replyDelayMs: { min: 0, max: 0 } } }, () => 0.5), 0);
  assert.equal(replyDelayOf({ pacing: {} }, () => 0.5), 0);
  assert.equal(replyDelayOf(undefined, () => 0.5), 0);
  // 行为段的旧键不再被读：只传 behavior 时等于没配。
  assert.equal(replyDelayOf({ pacing: undefined, behavior: { pacing: { replyDelayMs: { min: 2000, max: 8000 } } } }, () => 0.5), 0);

  // 取值范围本身就是随机的：同一份配置多取样必须落在区间内且不是常数。
  const samples = Array.from({ length: 50 }, (_, index) => replyDelayOf(policy, () => index / 50));
  assert.equal(samples.every((ms) => ms >= 1200 && ms < 3000), true, '全部落在 [min, max) 内');
  assert.equal(new Set(samples).size > 1, true, '确实是随机值，不是固定值');
});
