// 准入与主动机会：名单只决定「范围」与「这一轮凭什么开始」，唤醒原因不再被分类成轴。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createScheduler } from '../src/scheduler/engine.js';
import { buildSkipNotice } from '../src/scheduler/skip-notice.js';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import './fixtures/session-grammar.mjs';

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-proactive-')), 'scheduler.json');

test('① 跳过通知：只对非手动、未授权主动行为的 skipped 结果生成', () => {
  const task = { id: 7, name: '早安播报', targets: ['qq:group:456'] };
  const skipped = [{ target: 'qq:group:456', status: 'skipped', reason: '目标会话未授权主动行为（会话详情 → 准入）' }];
  const notice = buildSkipNotice({ task, outcomes: skipped, manual: false });
  assert.ok(notice, '应生成通知');
  assert.match(notice.text, /#7/);
  assert.match(notice.text, /早安播报/);
  assert.match(notice.text, /qq:group:456/);
  assert.match(notice.text, /控制台 → 会话与审批/);
  assert.match(notice.text, /当天/);
  assert.deepEqual(notice.targets, ['qq:group:456']);

  assert.equal(buildSkipNotice({ task, outcomes: skipped, manual: true }), null, '手动执行不提醒');
  assert.equal(buildSkipNotice({ task, outcomes: [{ target: 'qq:group:456', status: 'sent' }], manual: false }), null, '成功不提醒');
  assert.equal(buildSkipNotice({ task, outcomes: [{ target: 'qq:group:456', status: 'skipped', reason: '目标不在白名单' }], manual: false }), null, '别的跳过原因不提醒');
});

test('② 引擎：同一任务同一天只通知一次，skipNoticeDay 随任务落盘', () => {
  const file = tmpFile();
  const make = () => {
    const sch = createScheduler({
      file,
      now: () => Date.parse('2026-11-08T01:00:00Z'),
      deliver: async () => ({ status: 'sent' }),
      validateTarget: () => null,
      ownerKey: () => 'qq:private:1',
    });
    sch.load();
    return sch;
  };
  const sch = make();
  const task = sch.createTask({
    kind: 'text',
    text: 'hi',
    schedule: { type: 'daily', times: ['09:00'] },
    targets: ['qq:group:456'],
  }, { source: 'console' });
  assert.equal(sch.noteSkipNotice(task.id, '2026-11-08'), true, '当天首次');
  assert.equal(sch.noteSkipNotice(task.id, '2026-11-08'), false, '当天第二次不再提醒');
  assert.equal(sch.noteSkipNotice(9999, '2026-11-08'), false, '任务不存在');

  const reloaded = make();
  assert.equal(reloaded.noteSkipNotice(task.id, '2026-11-08'), false, '重启后仍记得当天已通知');
  assert.equal(reloaded.noteSkipNotice(task.id, '2026-11-09'), true, '换一天可以再提醒');
});

const BRIDGE = fs.readFileSync(new URL('../src/bridge-runtime.js', import.meta.url), 'utf8');
const ACCESS = fs.readFileSync(new URL('../src/session/access.mjs', import.meta.url), 'utf8');
const sliceBetween = (from, to) => {
  const start = BRIDGE.indexOf(from);
  const end = BRIDGE.indexOf(to, start + from.length);
  assert.ok(start > 0 && end > start, `能找到 ${from}`);
  return BRIDGE.slice(start, end);
};

test('③ 唤醒原因不再决定准入：没有分类表，也没有两轴函数', () => {
  assert.equal(/WAKE_REASON_AXES|wakeAccessAxis/.test(ACCESS), false, 'access.mjs 只负责名单，不解释唤醒原因');
  for (const symbol of ['passiveAllowed', 'proactiveAllowed', 'schedulerTargetAllowed']) {
    assert.equal(new RegExp(`\\b${symbol}\\b`).test(BRIDGE), false, `bridge.js 里不应再有 ${symbol}`);
  }
  // 原因仍然被计算，但只用于观测与投递内容，不进准入。
  // 触发面来自平台调度的 trigger.events（signalReason）；冷场只有一条链（trigger.events.idle
  // + 调度器的 spin）：主动机会定时器连同配置一起删掉，别再长回来。
  for (const symbol of ['scheduleProactiveCheckV2', 'cancelProactiveCheckV2', 'proactiveTimer', 'socialV2\\.proactive', 'proactiveCheck']) {
    assert.equal(new RegExp(symbol).test(BRIDGE), false, `bridge.js 里不该再有 ${symbol}`);
  }
  assert.match(BRIDGE, /scheduleWakeV2\(key, 'idle'\)/, '冷场唤醒走 idle');
  assert.match(BRIDGE, /function rescheduleWakeTimersAfterAccessChange\(/, '准入变化只重排唤醒定时器');
  assert.match(BRIDGE, /const plan = planInbound\(\{/);
  assert.match(BRIDGE, /function triggerEventsV2\(\) \{/, '触发面只从平台调度读一处');
});

test('④ 投递点签发许可，出站只认许可；排程与投递不再各自判一次', () => {
  assert.match(BRIDGE, /openTurn\(\{[\s\S]*?blocked: behaviorBlocks\(key\)/, '签发在投递点，且带范围判定');
  assert.match(BRIDGE, /markTurnOpen\(key, turn\.grant\.id\)/, '回合开始要标记，长回合不受 TTL 误伤');
  assert.match(BRIDGE, /function sendAllowed\(key, target = key\) \{[\s\S]*?checkSend\(currentGrant\(session\), destination\)/, '出站只看许可');
  const schedule = sliceBetween('function scheduleWakeV2(key, reason, promptOpts = {}) {', 'function setupSleepTimerV2(');
  const scheduleCode = schedule.split('\n').filter((line) => !line.trim().startsWith('//')).join('\n');
  assert.equal(/if \(!canEverRun\(|if \(!canStartUnprompted\(|wakeAccessAxis|openTurn\(/.test(scheduleCode), false, '排程不判准入，避免两套判据');
  // 投递入口是「地址上下文包装 + 实现」两层：key 里带着地址，多平台并存时也组装得出来。
  // 两段都不该出现准入判定——准入只在投递点签发一次。
  const impl = sliceBetween('function deliverWakeV2(key, reason, promptOpts = {}) {', 'function busyBreakdownV2(key, st) {');
  const implCode = impl.split('\n').filter((line) => !line.trim().startsWith('//')).join('\n');
  assert.equal(/if \(!canEverRun\(|if \(!canStartUnprompted\(|wakeAccessAxis/.test(implCode), false, '投递函数自身不再判准入');
});

test('⑤ 名单变化立刻作废在途许可，并重排主动机会', () => {
  const resched = sliceBetween('function rescheduleWakeTimersAfterAccessChange(', 'function clearSocialV2Timers(');
  assert.match(resched, /bumpGeneration\(\)/, '在途许可必须立刻作废');
  assert.match(resched, /setupSleepTimerV2\(key\)/);
  assert.match(BRIDGE, /if \(accessChanged\) rescheduleWakeTimersAfterAccessChange\(\);/, '会话详情改名单后也要重排');
});

test('⑥ 真实投递：关掉主动后无人点名的唤醒不开回合，直接指向与操作者通道照常', async () => {
  const KEY = 'qq:group:456';
  const DENY_ALL = { mode: 'allow', entries: [] };
  const h = await bridgeHarness({
    // 触发面来自平台 behavior 段（旧的 v2.wake / v2.proactive 层已删）：
    // 只留「被 @」这一条指向面，积压/久默/空闲都不自行开回合。
    behavior: { wake: { at: true, backlog: false, silenceEnded: false, idle: false } },
  });
  h.setMode('reserved2');
  try {
    h.state.defaults.proactive = DENY_ALL;
    const st = h.getSocialV2State(KEY);
    // 会话级 wakeConfig 的 mode/triggers 已随统一模型退出准入（只剩历史字段），
    // 指向许可改由未读里的 direct 记录提供，这里不再改写它。
    assert.equal(typeof st, 'object');

    await h.deliverWakeV2(KEY, 'timeout');
    assert.equal(h.calls.prompts.length, 0, '主动名单外：定时器唤醒不开回合');
    await h.deliverWakeV2(KEY, 'backlog');
    assert.equal(h.calls.prompts.length, 0, '积压只说明有人在说话，不算指向');

    h.appendSocialV2Message(KEY, '甲鱼', '@鲸鱼 在吗', '@鲸鱼 在吗', false, 1, [], '123', [], { direct: 'at', time: Date.now() });
    await h.deliverWakeV2(KEY, 'atMention');
    assert.equal(h.calls.prompts.length, 1, '被 @ 的消息给一次指向许可');

    // 上一轮结束（回合关闭）之后，操作者通道才不会被繁忙判定挡回暂存。
    const grant = h.currentGrant(KEY);
    if (grant) h.releaseTurn(KEY, grant.id);
    // 操作者通道不受准入名单影响：要么直接投递，要么因「回合仍在忙」排进待投队列——
    // 两条都不算被名单拒绝（旧断言假设总线空闲，单管道下上一次投递还挂着待结束回合）。
    const before = h.calls.prompts.length;
    await h.deliverWakeV2(KEY, 'scheduled', { operator: true });
    const sched = h.wakeScheduler.stateOf(KEY);
    assert.ok(
      h.calls.prompts.length === before + 1 || (sched.state === 'busy' && Number(sched.pending) > 0),
      '操作者通道照常，不受名单影响',
    );
    // 准入层再直接验一次：operator 签发跳过两轴名单。
    const operatorTurn = h.openTurn(KEY, { operator: true });
    assert.equal(operatorTurn.ok, true, '操作者签发不受主动名单限制');
    if (operatorTurn.ok) h.releaseTurn(KEY, operatorTurn.grant.id);
  } finally {
    await h.close();
  }
});

test('无限潜水不封锁主动机会，有限租约按 ISO 到期时间判断', async () => {
  const h = await bridgeHarness();
  try {
    const st = h.getSocialV2State('qq:group:456');
    const now = Date.now();
    assert.equal(h.sleepLeaseBlocksSpinV2(st, now), false);
    st.wakeConfig = { infinite: false, sleepUntil: new Date(now + 1000).toISOString() };
    assert.equal(h.sleepLeaseBlocksSpinV2(st, now), true);
    assert.equal(h.sleepLeaseBlocksSpinV2(st, now + 1000), false);
  } finally { await h.close(); }
});

test('主动关闭后，定时唤醒不能借用未读点名或沿用撤权前的发送许可', async () => {
  const h = await bridgeHarness();
  const key = 'qq:group:456';
  try {
    h.setMode('reserved2');
    h.state.defaults.proactive = { mode: 'deny', entries: [] };
    const st = h.getSocialV2State(key);
    h.appendSocialV2Message(key, '甲', '在吗', '在吗', false, 1, [], '123', [], { direct: 'at', time: Date.now() });
    assert.equal(h.openTurn(key, {}).ok, true);
    const guard = h.captureSendGuard(key);
    guard();
    h.state.defaults.proactive = { mode: 'allow', entries: [] };
    h.rescheduleWakeTimersAfterAccessChange();
    assert.ok(!st.spinTimer);
    assert.throws(guard);
    await h.deliverWakeV2(key, 'timeout');
    assert.equal(h.calls.prompts.length, 0);
    await h.deliverWakeV2(key, 'atMention');
    assert.equal(h.calls.prompts.length, 1);
    assert.throws(guard, '新一轮许可不能被旧队列借用');
  } finally { await h.close(); }
});

import * as spinLogic from '../src/scheduling/spin.mjs';
import { resolveSchedulingConfig } from '../src/scheduling/config.mjs';
import { createScheduler as createWakeScheduler } from '../src/scheduling/scheduler.mjs';
import { bucketTierOf } from '../src/scheduling/heat.mjs';
import { tierOf } from '../src/scheduling/policy.mjs';
import { paceVerdict } from '../src/session/pace.mjs';

test('两只时钟独立，只有实际发言才记无人回应冷却，来信不重抽间隔', () => {
  const { spin } = resolveSchedulingConfig().config;
  const now = new Date(2026, 4, 1, 12).getTime();
  const clock = spinLogic.startClock(spin, now, () => 0.5);
  const st = { lastIncomingAt: now, spinClock: clock };
  assert.equal(clock.probe, 0);
  assert.equal(clock.check, now + 3600000);
  spinLogic.spoken(st, spin.idle, now, 'atMention');
  assert.equal(clock.probe, now + 360000);
  spinLogic.incoming(clock, spin.idle, now + 1000);
  assert.equal(clock.probe, now + 361000);
  assert.equal(clock.check, now + 3600000);
  assert.equal(spinLogic.due(st, spin, clock.probe), 'idle');
  spinLogic.spoken(st, spin.idle, now + 362000, 'idle');
  assert.equal(clock.probe, 0, '默认不追问');
  assert.equal(spinLogic.due(st, spin, clock.check, () => 0), 'proactive');
  const sent = clock.check;
  assert.equal(spinLogic.due(st, spin, sent, () => 0), 'proactive', '上次只是检查');
  spinLogic.spoken(st, spin.idle, sent, 'proactive');
  assert.equal(spinLogic.due(st, spin, clock.check, () => 0), undefined);
  st.lastIncomingAt = clock.check - 1000;
  assert.equal(spinLogic.due(st, spin, clock.check, () => 0), undefined);
  assert.equal(spinLogic.due(st, spin, clock.check, () => 0), 'proactive');
  assert.equal(spinLogic.startClock({ ...spin, proactive: { ...spin.proactive, enabled: false } }, now).check, 0);
});

test('夜间和近期、频繁发言系数只作用于开话题，概率只判一次', () => {
  const { spin } = resolveSchedulingConfig().config;
  for (const [hour, night] of [[23, true], [0, true], [7, true], [8, false], [22, false]]) {
    const now = new Date(2026, 4, 1, hour).getTime();
    const st = { lastAiReplyAt: now - 1, sentTimes: Array(5).fill(now - 1000) };
    const expected = 0.3 * 0.5 * (night ? 0.3 : 1) * 0.3;
    assert.equal(spinLogic.probability(spin, 'proactive', st, now), expected);
    assert.equal(spinLogic.probability(spin, 'idle', st, now), 0.25);
    let rolls = 0;
    const pass = paceVerdict({ st, now, policy: { spin }, reason: 'proactive', rng: () => { rolls++; return expected - 0.001; } });
    assert.equal(pass.action, 'speak');
    assert.equal(rolls, 1);
  }
});

test('检查与首探同时到期只选首探，追加只跟在实际发言后，来信取消追加', () => {
  const { spin } = resolveSchedulingConfig({ preset: 'social-v1' }).config;
  const now = Date.now();
  const st = { lastIncomingAt: now, spinClock: spinLogic.startClock(spin, now) };
  spinLogic.spoken(st, spin.idle, now, 'private');
  const clock = st.spinClock;
  clock.check = clock.probe;
  const at = clock.check;
  assert.equal(spinLogic.due(st, spin, at), 'idle');
  assert.ok(clock.check > at);
  assert.equal(clock.probe, 0);
  spinLogic.spoken(st, spin.idle, at, 'idle');
  assert.equal(clock.probe, at + 120000);
  spinLogic.incoming(clock, spin.idle, at + 1);
  assert.equal(clock.probe, 0);
});

test('主动机会耗普通预算，额度不足时不补跑', () => {
  const key = 'fixture:room:1';
  const engine = createWakeScheduler({ takeBudget: () => ({ ok: false, retryAt: Date.now() + 5000 }) });
  try {
    for (const reason of ['idle', 'proactive']) {
      assert.equal(bucketTierOf(reason, tierOf(reason)), 'ambient');
      engine.inbound(key, { reason, immediate: true });
      assert.equal(engine.stateOf(key).state, 'idle');
    }
  } finally { engine.dispose(); }
});

test('真实计时回放：无限潜水可开话题，离线、忙碌、有限潜水及任一名单关闭时跳过', async () => {
  const h = await bridgeHarness({ scheduling: { spin: { proactive: { probability: 1 }, dynamic: { enabled: false } } } });
  const key = 'qq:group:456';
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  try {
    const st = h.getSocialV2State(key);
    await pause(15);
    async function expire() {
      st.spinClock.check = Date.now();
      h.armSpinTimer(key);
      for (let i = 0; i < 100 && st.spinClock.check <= Date.now(); i++) await pause(5);
      assert.ok(st.spinClock.check > Date.now());
    }
    h.setReady(false);
    await expire();
    h.setReady(true);
    h.userInbound.set('qq', { state: 'closed' });
    await expire();
    h.userInbound.set('qq', { state: 'open' });
    h.pendingWakeKeys.add(key);
    await expire();
    h.pendingWakeKeys.delete(key);
    st.wakeConfig.infinite = false;
    st.wakeConfig.sleepUntil = new Date(Date.now() + 60000).toISOString();
    h.setupSleepTimerV2(key);
    await expire();
    assert.equal(h.calls.prompts.length, 0);
    for (const axis of ['passive', 'proactive']) {
      const prior = h.state.defaults[axis];
      h.state.defaults[axis] = { mode: 'allow', entries: [] };
      h.rescheduleWakeTimersAfterAccessChange();
      assert.ok(!st.spinTimer && !h.wakeScheduler.stateOf(key).dueAt);
      h.state.defaults[axis] = prior;
      h.rescheduleWakeTimersAfterAccessChange();
      assert.ok(st.spinClock.check >= Date.now() + 1799000);
    }
    st.wakeConfig.infinite = true;
    h.setupSleepTimerV2(key);
    await expire();
    for (let i = 0; i < 100 && !h.calls.prompts.length; i++) await pause(10);
    assert.equal(h.calls.prompts.length, 1);
    assert.equal(st.lastWakeReason, 'proactive');
    h.recordSentMessagesV2(key, ['模拟发出']);
    assert.ok(st.lastProactiveAt);
    assert.equal(st.spinClock.probe, 0);
  } finally { await h.close(); }
});

test('非默认平台的主动策略来自自己的档案', async () => {
  const h = await bridgeHarness({ files: {
    'profiles/platforms/example/platform.yml': 'scheduling:\n  preset: social-v2\n  spin:\n    proactive:\n      enabled: false\n',
  } });
  const { configureKeys } = await import('../src/session/key.mjs');
  const types = { group: 'group', private: 'direct' };
  try {
    configureKeys({ platform: 'qq', types, platforms: { example: { room: 'group' } } });
    assert.equal(h.schedulingPolicyV2('example:room:123').spin.proactive.enabled, false);
    assert.equal(h.schedulingPolicyV2('qq:group:456').spin.proactive.enabled, true);
  } finally {
    configureKeys({ platform: 'qq', types });
    await h.close();
  }
});

test('排队期间撤权再放开也不投旧请求，保留之后的正常点名', async () => {
  const h = await bridgeHarness();
  const key = 'qq:group:456';
  try {
    h.getSocialV2State(key);
    const queue = { running: true, queue: [] };
    h.promptQueues.set(key, queue);
    const done = h.deliverPrompt(key, '', { wakeReason: 'timeout' });
    h.state.defaults.proactive = { mode: 'allow', entries: [] };
    h.rescheduleWakeTimersAfterAccessChange();
    h.state.defaults.proactive = { mode: 'allow', entries: [key] };
    h.rescheduleWakeTimersAfterAccessChange();
    queue.running = false;
    await h.processPromptQueue(key);
    assert.equal((await done).skipped, true);
    assert.equal(h.calls.prompts.length, 0);
    await h.deliverWakeV2(key, 'atMention');
    assert.equal(h.calls.prompts.length, 1);
  } finally { await h.close(); }
});
