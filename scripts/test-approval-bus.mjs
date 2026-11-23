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
  const first = b.decide(entry.id, { decision: 'allow', actor: 'owner', source: 'qq' });
  assert.equal(first.ok, true);
  assert.equal(first.state, APPROVAL_ALLOWED);
  assert.equal(entry.settledBy.actor, 'owner');
  assert.equal(entry.settledBy.source, 'qq');

  const second = b.decide(entry.id, { decision: 'deny', actor: 'owner', source: 'console' });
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

test('超时收敛为 expired，回调一次，记录仍可查询', async () => {
  const expired = [];
  const { bus: b } = bus({ timeoutMs: 20, onExpire: (e) => expired.push(e.id) });
  const { entry } = b.open({ sessionKey: KEY, sessionId: 's', ref: ref('e1'), toolName: 'pwsh' });
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(expired, [entry.id]);
  const after = b.get(entry.id);
  assert.equal(after.state, APPROVAL_EXPIRED);
  assert.equal(b.pendingOf(KEY).length, 0, '终态不再算挂起');
  assert.equal(b.decide(entry.id, { decision: 'allow' }).state, 'already-settled', '超时后不接受迟到决定');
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

test('终态集合覆盖除 pending 外的全部状态', () => {
  assert.deepEqual(
    [...APPROVAL_TERMINAL_STATES].sort(),
    [APPROVAL_ALLOWED, APPROVAL_DENIED, APPROVAL_EXPIRED, APPROVAL_CANCELLED, APPROVAL_OUTDATED].sort(),
  );
  assert.ok(!APPROVAL_TERMINAL_STATES.includes(APPROVAL_PENDING));
});
