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

const BRIDGE = fs.readFileSync(new URL('../src/bridge.js', import.meta.url), 'utf8');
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
  // 函数随单管道改造改名为 wakeOf(behavior, st, event)：触发面来自平台 behavior 段。
  // 冷场只有一条链（behavior.wake.idle + pacing.idle*）：主动机会定时器连同配置一起删掉，别再长回来。
  for (const symbol of ['scheduleProactiveCheckV2', 'cancelProactiveCheckV2', 'proactiveTimer', 'socialV2\\.proactive', 'proactiveCheck']) {
    assert.equal(new RegExp(symbol).test(BRIDGE), false, `bridge.js 里不该再有 ${symbol}`);
  }
  assert.match(BRIDGE, /scheduleWakeV2\(key, 'idle'\)/, '冷场唤醒走 idle');
  assert.match(BRIDGE, /function rescheduleWakeTimersAfterAccessChange\(/, '准入变化只重排唤醒定时器');
  assert.match(BRIDGE, /function wakeOf\(behavior, st, event\) \{/);
});

test('④ 投递点签发许可，出站只认许可；排程与投递不再各自判一次', () => {
  assert.match(BRIDGE, /openTurn\(\{[\s\S]*?blocked: behaviorBlocks\(key\)/, '签发在投递点，且带范围判定');
  assert.match(BRIDGE, /markTurnOpen\(key, turn\.grant\.id\)/, '回合开始要标记，长回合不受 TTL 误伤');
  assert.match(BRIDGE, /function sendAllowed\(key, target = key\) \{[\s\S]*?checkSend\(currentGrant\(session\), destination\)/, '出站只看许可');
  const schedule = sliceBetween('function scheduleWakeV2(key, reason, promptOpts = {}) {', 'function replayPendingWakeReasonsV2(');
  const scheduleCode = schedule.split('\n').filter((line) => !line.trim().startsWith('//')).join('\n');
  assert.equal(/if \(!canEverRun\(|if \(!canStartUnprompted\(|wakeAccessAxis|openTurn\(/.test(scheduleCode), false, '排程不判准入，避免两套判据');
  // sendWakePromptV2 不再拆 Impl（单管道只剩一层），锚点改到函数本身，范围到下一个函数之前。
  const impl = sliceBetween('async function sendWakePromptV2(key, reason, promptOpts = {}) {', 'function cancelReplyCheckV2(key)');
  const implCode = impl.split('\n').filter((line) => !line.trim().startsWith('//')).join('\n');
  assert.equal(/if \(!canEverRun\(|if \(!canStartUnprompted\(|wakeAccessAxis/.test(implCode), false, '投递函数自身不再判准入');
});

test('⑤ 名单变化立刻作废在途许可，并重排主动机会', () => {
  const resched = sliceBetween('function rescheduleWakeTimersAfterAccessChange(', 'function clearSocialV2Timers(');
  assert.match(resched, /bumpGeneration\(\)/, '在途许可必须立刻作废');
  assert.match(resched, /cancelReplyCheckV2\(key\)/);
  assert.match(resched, /cancelReplyCheckV2\(key\)/);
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

    await h.sendWakePromptV2(KEY, 'timeout');
    assert.equal(h.calls.prompts.length, 0, '主动名单外：定时器唤醒不开回合');
    await h.sendWakePromptV2(KEY, 'backlog');
    assert.equal(h.calls.prompts.length, 0, '积压只说明有人在说话，不算指向');

    h.appendSocialV2Message(KEY, '甲鱼', '@鲸鱼 在吗', '@鲸鱼 在吗', false, false, 1, [], '123', [], { direct: 'at', time: Date.now() });
    await h.sendWakePromptV2(KEY, 'atMention');
    assert.equal(h.calls.prompts.length, 1, '被 @ 的消息给一次指向许可');

    // 上一轮结束（回合关闭）之后，操作者通道才不会被繁忙判定挡回暂存。
    const grant = h.currentGrant(KEY);
    if (grant) h.releaseTurn(KEY, grant.id);
    // 操作者通道不受准入名单影响：要么直接投递，要么因「回合仍在忙」排进待投队列——
    // 两条都不算被名单拒绝（旧断言假设总线空闲，单管道下上一次投递还挂着待结束回合）。
    const before = h.calls.prompts.length;
    await h.sendWakePromptV2(KEY, 'scheduled', { operator: true });
    const pendingReasons = h.getSocialV2State(KEY).pendingWakeReasons ?? [];
    assert.ok(
      h.calls.prompts.length === before + 1 || pendingReasons.some((item) => item?.reason === 'scheduled'),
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
