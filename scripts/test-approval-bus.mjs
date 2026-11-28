// 审批总线（src/admin/approvals.mjs）：一次操作只有一条记录、一个决定槽、一个终态。
//
// 这里只测纯状态机，不碰消息、不碰传输。三个决定来源（QQ 回复 / 控制台按钮 / 执行体自行结算）
// 在总线里都走 decide 或 resolveExternal，所以「谁先到谁作数、后到的幂等」是这里最重的断言。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createApprovalBus, refKeyOf, describeToolArgs,
  APPROVAL_PENDING, APPROVAL_ALLOWED, APPROVAL_DENIED, APPROVAL_EXPIRED, APPROVAL_CANCELLED, APPROVAL_OUTDATED,
  APPROVAL_TERMINAL_STATES,
} from '../src/admin/approvals.mjs';
import { approvalTypeOf } from '../src/admin/approval-types.mjs';

const KEY = 'qq:private:123';
const ref = (requestId) => ({ instance: 'dsh', requestId });

function bus(options = {}) {
  const advanced = [];
  const created = createApprovalBus({
    timeoutMs: 60_000,
    startId: 0,
    onAdvance: (seq) => advanced.push(seq),
    ...options,
  });
  return { bus: created, advanced };
}

test('编号从 1 起单调递增，跨实例按 startId 续号且不复用', () => {
  const a = bus();
  const first = a.bus.open({ sessionKey: KEY, sessionId: 's', ref: ref('e1'), toolName: 'pwsh' }).entry;
  const second = a.bus.open({ sessionKey: KEY, sessionId: 's', ref: ref('e2'), toolName: 'pwsh' }).entry;
  assert.deepEqual([first.id, second.id], [1, 2]);
  assert.deepEqual(a.advanced, [1, 2], '每次前进都回调给持久化');

  const restarted = bus({ startId: second.id });
  const third = restarted.bus.open({ sessionKey: KEY, sessionId: 's2', ref: ref('e3'), toolName: 'pwsh' }).entry;
  assert.equal(third.id, 3, '重启后接着上次的编号走');
});

test('同一次请求重复登记返回原记录，不产生第二条', () => {
  const { bus: b } = bus();
  const first = b.open({ sessionKey: KEY, sessionId: 's', ref: ref('same'), toolName: 'pwsh' });
  const again = b.open({ sessionKey: KEY, sessionId: 's', ref: ref('same'), toolName: 'write' });
  assert.equal(first.duplicate, false);
  assert.equal(again.duplicate, true);
  assert.equal(again.entry.id, first.entry.id);
  assert.equal(again.entry.toolName, 'pwsh', '保留先到的那次登记');
  assert.equal(b.list().length, 1);
});

test('决定只认第一次：第二次返回 already-settled 且不改状态', () => {
  const { bus: b } = bus();
  const { entry } = b.open({ sessionKey: KEY, sessionId: 's', ref: ref('e1'), toolName: 'pwsh' });
  const by = { kind: 'qq', address: KEY, name: 'SR_2897', role: 'owner' };
  const first = b.decide(entry.id, { decision: 'allow', by, source: 'qq' });
  assert.equal(first.ok, true);
  assert.equal(first.state, APPROVAL_ALLOWED);
  assert.deepEqual(entry.settledBy.by, by, '审批者是谁、从哪来，原样记下');
  assert.equal(entry.settledBy.source, 'qq');

  const second = b.decide(entry.id, { decision: 'deny', by: { kind: 'console' }, source: 'console' });
  assert.equal(second.ok, false);
  assert.equal(second.state, 'already-settled');
  assert.equal(second.entry.state, APPROVAL_ALLOWED, '先到的结论不被覆盖');
});

test('非法决定与不存在的编号分别返回 invalid-decision / missing', () => {
  const { bus: b } = bus();
  const { entry } = b.open({ sessionKey: KEY, sessionId: 's', ref: ref('e1'), toolName: 'pwsh' });
  assert.equal(b.decide(entry.id, { decision: 'maybe' }).state, 'invalid-decision');
  assert.equal(b.decide(999, { decision: 'allow' }).state, 'missing');
  assert.equal(b.get(entry.id).state, APPROVAL_PENDING, '非法输入不消耗决定槽');
});

test('执行体自行结算：resolveExternal 幂等，且映射到对应终态', () => {
  const { bus: b } = bus();
  const a = b.open({ sessionKey: KEY, sessionId: 's', ref: ref('e1'), toolName: 'pwsh' }).entry;
  const rejected = b.resolveExternal(a.id, 'rejected');
  assert.equal(rejected.ok, true);
  assert.equal(rejected.state, APPROVAL_DENIED);
  assert.equal(b.resolveExternal(a.id, 'rejected').state, 'already-settled');

  const c = b.open({ sessionKey: KEY, sessionId: 's', ref: ref('e2'), toolName: 'pwsh' }).entry;
  assert.equal(b.resolveExternal(c.id, 'allowed-once').state, APPROVAL_ALLOWED);
  const d = b.open({ sessionKey: KEY, sessionId: 's', ref: ref('e3'), toolName: 'pwsh' }).entry;
  assert.equal(b.resolveExternal(d.id, 'cancelled').state, APPROVAL_CANCELLED);
  assert.equal(b.resolveExternal(c.id, 'nonsense').state, 'invalid-outcome', '未知结论直接拒绝');
  assert.equal(b.get(c.id).state, APPROVAL_ALLOWED, '非法结论不改状态');
});

test('回执下发失败可以回滚一次，第二次不再回滚', () => {
  const { bus: b } = bus();
  const { entry } = b.open({ sessionKey: KEY, sessionId: 's', ref: ref('e1'), toolName: 'pwsh' });
  b.decide(entry.id, { decision: 'allow', actor: 'owner', source: 'qq' });
  assert.equal(b.revert(entry.id).state, APPROVAL_PENDING, '放回挂起让 owner 重试');
  assert.equal(b.revert(entry.id), null, '同一条只能回滚一次');
  assert.equal(b.pendingOf(KEY).length, 1);
});

test('超时按类型收敛：agent 操作自动拒绝，系统请求只标记忽略', async () => {
  const expired = [];
  const { bus: b } = bus({ timeoutMs: 20, onExpire: (e) => expired.push(e.id) });
  const agent = b.open({ sessionKey: KEY, sessionId: 's', ref: ref('e1'), toolName: 'pwsh' }).entry;
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(expired, [agent.id]);
  const afterAgent = b.get(agent.id);
  assert.equal(afterAgent.state, APPROVAL_DENIED, '工具审批停在「没人答应」，执行体不能继续');
  assert.equal(b.pendingOf(KEY).length, 0, '终态不再算挂起');
  assert.equal(b.decide(agent.id, { decision: 'allow' }).state, 'already-settled', '超时后不接受迟到决定');

  // 系统请求（加好友 / 入群）超时不能替人拒绝：平台侧那件事还在等人处理。
  let responded = 0;
  const sys = b.request({ sessionKey: '', title: '好友申请', detail: '申请人：QQ 456', respond: async () => { responded += 1; } });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(b.get(sys.id).state, APPROVAL_EXPIRED);
  assert.equal(responded, 0, '忽略不等于拒绝，不回执平台动作');
});

test('同一会话挂起过多时挤掉最旧的一条', () => {
  const { bus: b } = bus({ maxPerKey: 2 });
  const first = b.open({ sessionKey: KEY, sessionId: 's', ref: ref('e1'), toolName: 'pwsh' }).entry;
  const second = b.open({ sessionKey: KEY, sessionId: 's', ref: ref('e2'), toolName: 'pwsh' }).entry;
  b.open({ sessionKey: KEY, sessionId: 's', ref: ref('e3'), toolName: 'pwsh' });
  assert.equal(b.get(first.id).state, APPROVAL_CANCELLED, '最旧的被挤成 cancelled');
  assert.equal(b.get(second.id).state, APPROVAL_PENDING);
  assert.equal(b.pendingOf(KEY).length, 2);
});

test('会话失效作废挂起项；重置与断连各自按作用域收敛', () => {
  const { bus: b } = bus();
  const a = b.open({ sessionKey: KEY, sessionId: 's1', ref: ref('e1'), toolName: 'pwsh' }).entry;
  const c = b.open({ sessionKey: KEY, sessionId: 's1', ref: ref('e2'), toolName: 'pwsh' }).entry;
  assert.equal(b.markOutdated(a.id).state, APPROVAL_OUTDATED);
  assert.equal(b.markOutdated(a.id), null, '重复作废不再改状态');
  assert.deepEqual(b.forgetSession('s1').map((e) => e.id), [c.id]);
  assert.equal(b.get(c.id).state, APPROVAL_CANCELLED);

  const d = b.open({ sessionKey: KEY, sessionId: 's2', ref: { instance: 'dsh', requestId: 'e3' }, toolName: 'pwsh' }).entry;
  assert.deepEqual(b.cancelByRefPrefix('instance=dsh').map((e) => e.id), [d.id], '按连接前缀收敛');
  assert.equal(b.get(d.id).state, APPROVAL_CANCELLED);
});

test('按会话与状态过滤，结果按编号排序', () => {
  const { bus: b } = bus();
  const a = b.open({ sessionKey: KEY, sessionId: 's', ref: ref('e1'), toolName: 'pwsh' }).entry;
  const c = b.open({ sessionKey: 'qq:group:456', sessionId: 'g', ref: ref('e2'), toolName: 'write' }).entry;
  b.decide(a.id, { decision: 'deny', source: 'console' });
  assert.deepEqual(b.list({ sessionKey: KEY }).map((e) => e.id), [a.id]);
  assert.deepEqual(b.list({ state: APPROVAL_PENDING }).map((e) => e.id), [c.id]);
  assert.deepEqual(b.list().map((e) => e.id), [a.id, c.id]);
  assert.deepEqual(b.pendingOf('qq:group:456').map((e) => e.id), [c.id]);
});

test('记录带上参数与参数是否已知，供审批消息展示', () => {
  const { bus: b } = bus();
  b.noteToolCall('s', 'call-1', 'pwsh', JSON.stringify({ command: 'winget install Some.App' }));
  const known = b.open({ sessionKey: KEY, sessionId: 's', ref: ref('e1'), callId: 'call-1' }).entry;
  assert.equal(known.toolName, 'pwsh', '工具名从调用记录补齐');
  assert.equal(known.argsKnown, true);
  assert.match(describeToolArgs(known.args), /winget install Some\.App/);

  const unknown = b.open({ sessionKey: KEY, sessionId: 's', ref: ref('e2'), callId: 'call-2', toolName: 'write' }).entry;
  assert.equal(unknown.argsKnown, false, '没有调用记录时不能假装知道参数');
  assert.equal(describeToolArgs(unknown.args), null);
});

test('工具调用记录按会话隔离，超过上限丢最旧的', () => {
  const { bus: b } = bus();
  for (let i = 0; i < 205; i += 1) b.noteToolCall('s', `c${i}`, 'pwsh', { i });
  assert.equal(b.lookupToolCall('s', 'c0'), undefined, '最早的被挤掉');
  assert.equal(b.lookupToolCall('s', 'c204').name, 'pwsh');
  assert.equal(b.lookupToolCall('other', 'c204'), undefined, '不串会话');
  assert.equal(b.lookupToolCall('s', null), undefined);
});

test('引用形状不解释：字符串与本机形状都能稳定序列化', () => {
  assert.equal(refKeyOf({ instance: 'dsh', requestId: 'e1' }), 'instance=dsh&requestId=e1', '键名排序保证稳定');
  assert.equal(refKeyOf('acp:42'), 'acp:42');
  assert.equal(refKeyOf(null), '');
  assert.equal(refKeyOf(7), '7');
});

test('终态交回上层一次：onSettle 拿到条目，回滚之后不再回调', async () => {
  const settled = [];
  const { bus: b } = bus({ onSettle: (entry, state) => settled.push([entry.id, state]) });
  const { entry } = b.open({ sessionKey: KEY, sessionId: 's', ref: ref('e1'), toolName: 'pwsh' });
  b.decide(entry.id, { decision: 'allow', by: { kind: 'console' } });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(settled, [[entry.id, APPROVAL_ALLOWED]]);
  b.decide(entry.id, { decision: 'deny', by: { kind: 'console' } });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(settled.length, 1, '后到的决定不会再交一次');
});

test('类型决定超时语义；没注册的类型按「拒绝」办', () => {
  const { bus: b } = bus();
  const agent = b.open({ sessionKey: KEY, toolName: 'pwsh' }).entry;
  const system = b.request({ sessionKey: '', title: '好友申请' });
  assert.equal(agent.type, 'agent-operation');
  assert.equal(agent.origin, 'agent');
  assert.equal(system.type, 'system-request');
  assert.equal(system.origin, 'platform');
  assert.equal(approvalTypeOf('system-request').timeout, 'expire');
  assert.equal(approvalTypeOf('没注册过').timeout, 'reject', '未知类型不许静默放行');
});

test('挂起可跨会话枚举；已处理记录倒序可查、可清空、可载回', () => {
  const { bus: b } = bus();
  const a = b.open({ sessionKey: KEY, sessionId: 's', ref: ref('e1'), toolName: 'pwsh' }).entry;
  const c = b.open({ sessionKey: 'qq:group:456', sessionId: 'g', ref: ref('e2'), toolName: 'write' }).entry;
  assert.deepEqual(b.pendingAll().map((e) => e.id), [a.id, c.id], '跨会话也能枚举');
  b.decide(a.id, { decision: 'allow', by: { kind: 'console' } });
  b.decide(c.id, { decision: 'deny', by: { kind: 'console' } });
  assert.deepEqual(b.pendingAll(), [], '全都处理完了');
  assert.deepEqual(b.history(10).map((e) => e.id), [c.id, a.id], '新的在前');
  assert.equal(b.history(1).length, 1);

  const records = b.history(10);
  assert.equal(b.clearHistory(), 2);
  assert.deepEqual(b.history(10), []);

  const restarted = bus();
  restarted.bus.loadHistory(records);
  assert.equal(restarted.bus.get(a.id)?.fromHistory, true, '载入的记录认得出是历史');
  assert.deepEqual(restarted.bus.list({ state: APPROVAL_PENDING }), [], '历史不算挂起');
  assert.equal(restarted.bus.history(10).length, 2);
});

test('终态集合覆盖除 pending 外的全部状态', () => {
  assert.deepEqual(
    [...APPROVAL_TERMINAL_STATES].sort(),
    [APPROVAL_ALLOWED, APPROVAL_DENIED, APPROVAL_EXPIRED, APPROVAL_CANCELLED, APPROVAL_OUTDATED].sort(),
  );
  assert.ok(!APPROVAL_TERMINAL_STATES.includes(APPROVAL_PENDING));
});

test('审批帧不带 callId 时，绑定同会话最近一次同名工具调用；带错 callId 不猜', () => {
  const { bus: b } = bus();
  b.noteToolCall('s1', 'call-a', 'pwsh', { command: 'Get-Item C:\\secret' });
  b.noteToolCall('s1', 'call-b', 'pwsh', { command: 'Set-Content x 1' });
  const { entry } = b.open({ sessionKey: KEY, sessionId: 's1', ref: ref('e9'), toolName: 'pwsh' });
  assert.equal(entry.argsKnown, true, '参数应被补上，否则就是盲批');
  assert.equal(entry.callId, 'call-b', '取最近一次同名调用');
  assert.match(entry.detail, /Set-Content x 1/, '详情落参数原文，记录里能追溯');

  const other = b.open({ sessionKey: KEY, sessionId: 's2', ref: ref('e10'), toolName: 'pwsh' }).entry;
  assert.equal(other.argsKnown, false, '不跨会话借参数');
  assert.equal(other.detail, '');

  b.noteToolCall('s1', 'call-c', 'pwsh', { command: 'Remove-Item x' });
  const wrong = b.open({ sessionKey: KEY, sessionId: 's1', ref: ref('e11'), toolName: 'pwsh', callId: 'nope' }).entry;
  assert.equal(wrong.argsKnown, false, 'callId 明确但查不到时不做猜测');
});

test('提问：分问作答，答完才结算，未知问题忽略', () => {
  const { bus: b } = bus();
  const questions = [
    { id: 'q1', question: '目标环境是哪个？', options: [{ label: '测试' }, { label: '生产' }] },
    { id: 'q2', question: '要不要先备份？', options: [{ label: '要' }, { label: '不要' }] },
  ];
  const { entry } = b.open({ type: 'question', sessionKey: KEY, sessionId: 's', ref: ref('q-1'), title: '发布前确认', questions });
  assert.equal(entry.type, 'question');
  assert.deepEqual(entry.answers, [], '新提问没有草稿答案');

  const by = { kind: 'console', name: '控制台', role: 'owner' };
  const first = b.answer(entry.id, [{ id: 'q1', selected: ['生产'] }], { by, source: 'console' });
  assert.equal(first.ok, true);
  assert.equal(first.complete, false, '只答一问仍是挂起');
  assert.deepEqual(first.missing.join(','), 'q2');
  assert.equal(b.get(entry.id).state, 'pending');

  const replaced = b.answer(entry.id, [{ id: 'q1', selected: ['测试'] }], { by, source: 'console' });
  assert.equal(replaced.entry.answers.length, 1, '同一问再答是覆盖，不是追加');
  assert.deepEqual(replaced.entry.answers[0].selected.join(','), '测试');

  const unknown = b.answer(entry.id, [{ id: 'q9', selected: ['生产'] }], { by, source: 'console' });
  assert.deepEqual(unknown.missing.join(','), 'q2', '不认识的问题 id 直接忽略');

  const done = b.answer(entry.id, [{ id: 'q2', custom: '要，先备份到 NAS' }], { by, source: 'console' });
  assert.equal(done.complete, true);
  assert.equal(b.get(entry.id).state, 'allowed', '答完即结算');
  assert.equal(b.get(entry.id).settledBy.decision, 'answer');
  assert.equal(b.get(entry.id).settledBy.by.kind, 'console');
  assert.equal(b.get(entry.id).answers[1].custom, '要，先备份到 NAS');

  const again = b.answer(entry.id, [{ id: 'q2', custom: '不要' }], { by, source: 'console' });
  assert.equal(again.state, 'already-settled');
});

test('提问：草稿答案随超时作废，结算为 expired', async () => {
  const settled = [];
  const { bus: b } = bus({ timeoutMs: 15, onSettle: (entry, state) => settled.push([entry.id, state]) });
  const questions = [
    { id: 'q1', question: '目标环境是哪个？', options: [{ label: '测试' }, { label: '生产' }] },
    { id: 'q2', question: '要不要先备份？', options: [{ label: '要' }, { label: '不要' }] },
  ];
  const { entry } = b.open({ type: 'question', sessionKey: KEY, sessionId: 's', ref: ref('q-2'), title: '发布前确认', questions });
  b.answer(entry.id, [{ id: 'q1', selected: ['生产'] }], { by: { kind: 'qq', address: KEY }, source: 'qq' });
  assert.equal(b.get(entry.id).answers.length, 1);

  await new Promise((resolve) => setTimeout(resolve, 60));
  const after = b.get(entry.id);
  assert.equal(after.state, 'expired', '提问超时只标已忽略，不当作拒绝');
  assert.deepEqual(after.answers, [], '没答完的草稿不能当成答案交回去');
  assert.deepEqual(settled.map((x) => x[1]), ['expired']);
});
