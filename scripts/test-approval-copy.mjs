// 审批通知文案与已处理记录（src/bridge-extensions.js + docs/spec/PERMISSION_APPROVALS.md §7）。
//
// 文案是审批人与桥接之间唯一的协议：编号、会话 key、回复写法、超时语义都在这里，
// 所以逐条钉住，不靠集成测试间接验证。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBridgeExtensions } from '../src/bridge-extensions.js';

function fixture(cfg = {}, options = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'approval-copy-'));
  const logs = [];
  const make = (more = {}) => createBridgeExtensions({
    cfg: { approvals: { timeoutMin: 5 }, admin: {}, ...cfg },
    stateDir,
    log: (m) => logs.push(m),
    now: () => Date.parse('2026-11-29T00:00:00Z'),
    ...options,
    ...more,
  });
  const ext = make();
  return { ext, make, stateDir, logs };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

test('系统请求：标题、详情、忽略语义，不问「理由/参数」', () => {
  const { ext } = fixture();
  const entry = ext.approvals.request({ sessionKey: '', title: '好友申请', detail: '申请人：QQ 456\n附言：（无）' });
  const text = ext.renderApprovalRequest(entry, { targetKey: 'qq:private:1' });
  assert.match(text, /^🔐 审批 #1：系统请求「好友申请」$/m);
  assert.match(text, /详情：申请人：QQ 456/);
  assert.match(text, /回复「通过 #1」或「拒绝 #1」/);
  assert.match(text, /多条一起处理：通过 #1，#2；通过 all 全部放行。/);
  assert.match(text, /5 分钟内不回复视为忽略（不会自动拒绝）。$/);
  assert.ok(!text.includes('理由：'), '系统请求没有工具理由');
  assert.ok(!text.includes('参数：'), '系统请求没有工具参数');
  assert.ok(!text.includes('会话：'), '没有发起会话就不该显示会话行');
});

test('agent 审批：非发起会话才多一行「会话：key」，且不写群/私聊', () => {
  const { ext } = fixture();
  const entry = ext.approvals.open({
    sessionKey: 'qq:group:456',
    sessionId: 's',
    ref: { instance: 'dsh', requestId: 'e1' },
    toolName: 'pwsh',
    reason: 'qq-bridge 审批（条目 full-ask）：工具 pwsh {}',
  }).entry;
  const same = ext.renderApprovalRequest(entry, { targetKey: 'qq:group:456' });
  assert.ok(!same.includes('会话：'), '发起会话自己收到的通知不需要再说一遍');

  const other = ext.renderApprovalRequest(entry, { targetKey: 'qq:private:2897715886' });
  assert.match(other, /^会话：qq:group:456$/m);
  assert.ok(!/会话：[^\n]*(群|私聊)/.test(other), '会话行只放 key，不写平台无关的「群/私聊」');
  assert.match(other, /agent 请求使用工具「pwsh」/);
  assert.match(other, /理由：qq-bridge 审批/);
  assert.match(other, /参数：（桥接没有收到这次调用的参数，无法展示具体命令）/);
  assert.match(other, /5 分钟内不回复自动拒绝，只放行本次操作。$/);
});

test('超时分钟数跟着配置走', () => {
  const { ext } = fixture({ approvals: { timeoutMin: 12 } });
  const entry = ext.approvals.request({ sessionKey: '', title: '入群申请' });
  assert.match(ext.renderApprovalRequest(entry), /12 分钟内不回复视为忽略/);
});

test('决定之后落一条记录：历史可查、能清空、重开实例能读回', async () => {
  const { ext, make, stateDir } = fixture();
  const a = ext.approvals.request({ sessionKey: '', title: '好友申请', detail: '申请人：QQ 456' });
  const b = ext.approvals.open({ sessionKey: 'qq:private:1', sessionId: 's', ref: { instance: 'dsh', requestId: 'e1' }, toolName: 'pwsh' }).entry;
  ext.approvals.decide(a.id, { decision: 'allow', by: { kind: 'qq', address: 'qq:private:2', name: 'SR_2897', role: 'owner' }, source: 'qq' });
  ext.approvals.decide(b.id, { decision: 'deny', by: { kind: 'console', name: '控制台' }, source: 'console' });
  await tick();

  const history = ext.approvalHistory(10);
  assert.deepEqual(history.map((e) => e.id), [b.id, a.id], '新的在前');
  assert.equal(history[1].settledBy.by.name, 'SR_2897', '审批者是谁要留得住');
  assert.ok(history[1].title === '好友申请');
  assert.equal(history[0].toolName, 'pwsh');

  const file = path.join(stateDir, 'admin', 'requests.jsonl');
  assert.ok(fs.existsSync(file), '终态落盘，重启不丢');
  const raw = fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(raw.length, 2);
  assert.equal(raw[0].args, undefined, '记录不存参数对象，只存详情文本');
  assert.equal(raw[0].detail, '申请人：QQ 456', '系统请求的详情原样落盘');
  assert.equal(raw[1].detail, '', '没有参数也没有说明时详情为空，由页面补占位');

  const restarted = make();
  assert.equal(restarted.approvalHistory(10).length, 2, '重开实例读回历史');

  const removed = restarted.clearApprovalHistory();
  assert.equal(removed, 2);
  assert.deepEqual(restarted.approvalHistory(10), []);
  assert.ok(!fs.existsSync(file), '清空同时删记录文件');
});

test('详情不脱敏直接落盘：追溯时能看到当时的参数原文', async () => {
  const { ext, stateDir } = fixture();
  const entry = ext.approvals.open({
    sessionKey: 'qq:private:1', sessionId: 's', ref: { instance: 'dsh', requestId: 'e-raw' },
    toolName: 'pwsh', args: { command: 'Set-Content -Value sk-live-ABC123' },
  }).entry;
  assert.equal(entry.argsKnown, true);
  ext.approvals.decide(entry.id, { decision: 'allow', by: { kind: 'console', name: '控制台' }, source: 'console' });
  await tick();
  const file = path.join(stateDir, 'admin', 'requests.jsonl');
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.match(lines[0].detail, /sk-live-ABC123/, '记录里保留原文');
});

test('平台动作成功才落记录；失败要退回挂起，不进历史', async () => {
  const attempts = [];
  const { ext, make } = fixture({}, {
    onApprovalSettled: async (entry) => {
      attempts.push(entry.id);
      if (entry.id === 1) throw new Error('平台拒绝回执');
      return true;
    },
  });
  const bad = ext.approvals.request({ sessionKey: '', title: '好友申请', respond: async () => {} });
  ext.approvals.decide(bad.id, { decision: 'allow', by: { kind: 'console' } });
  await tick();
  assert.deepEqual(attempts, [bad.id]);
  assert.equal(ext.approvals.get(bad.id).state, 'pending', '回执失败要能重试');
  assert.deepEqual(ext.approvalHistory(5), [], '没生效的决定不能进历史');

  const good = ext.approvals.request({ sessionKey: '', title: '入群申请' });
  ext.approvals.decide(good.id, { decision: 'deny', by: { kind: 'console' } });
  await tick();
  assert.deepEqual(ext.approvalHistory(5).map((e) => e.id), [good.id]);
  assert.ok(make, '夹具保持单实例语义');
});
