// 忙时让路：agent 正在跑长任务时，直接找上门的消息要能插进去，但不能把工具调用挤碎。
// 这里只钉三件事：插话有上限、两次之间有间隔、非直接档一律排队。
import test from 'node:test';
import assert from 'node:assert/strict';

import { steerDecision } from '../src/scheduling/steer.mjs';

const NOW = 1_800_000_000_000;

test('直接档且未到上限：允许插话；第一个消息不受间隔限制', () => {
  const d = steerDecision({ steer: { gapMs: 800, maxPerTurn: 3 }, state: {}, tier: 'direct', reason: 'atMention', now: NOW });
  assert.equal(d.ok, true);
});

test('间隔不足时再插话被拒（gap）', () => {
  const state = { steerCount: 1, steerAt: NOW - 500 };
  const d = steerDecision({ steer: { gapMs: 800, maxPerTurn: 3 }, state, tier: 'direct', reason: 'private', now: NOW });
  assert.equal(d.ok, false);
  assert.equal(d.because, 'gap');
});

test('超过每回合上限后不再插话（limit）', () => {
  const state = { steerCount: 3, steerAt: NOW - 10_000 };
  const d = steerDecision({ steer: { gapMs: 800, maxPerTurn: 3 }, state, tier: 'direct', reason: 'quote', now: NOW });
  assert.equal(d.ok, false);
  assert.equal(d.because, 'limit');
});

test('非直接档不插话（tier）', () => {
  const d = steerDecision({ steer: { gapMs: 0, maxPerTurn: 3 }, state: {}, tier: 'ambient', reason: 'backlog', now: NOW });
  assert.equal(d.ok, false);
  assert.equal(d.because, 'tier');
});

test('关掉 steer（maxPerTurn 0 或 interrupt=off 落到同一处）时不插话', () => {
  const d = steerDecision({ steer: { gapMs: 0, maxPerTurn: 0 }, state: {}, tier: 'direct', reason: 'atMention', now: NOW });
  assert.equal(d.ok, false);
  assert.equal(d.because, 'disabled');
});

test('回合快结束（grace 内）时不再插话，避免消息落在已收尾的回合里', () => {
  const d = steerDecision({
    steer: { gapMs: 0, maxPerTurn: 3, graceMs: 5_000 },
    state: {},
    turn: { endsAt: NOW + 2_000 },
    tier: 'direct',
    reason: 'atMention',
    now: NOW,
  });
  assert.equal(d.ok, false);
  assert.equal(d.because, 'grace');
});

test('距回合结束还早时不受 grace 影响', () => {
  const d = steerDecision({
    steer: { gapMs: 0, maxPerTurn: 3, graceMs: 5_000 },
    state: {},
    turn: { endsAt: NOW + 60_000 },
    tier: 'direct',
    reason: 'atMention',
    now: NOW,
  });
  assert.equal(d.ok, true);
});
