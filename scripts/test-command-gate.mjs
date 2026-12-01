// 命令闸门回归（src/commands/gate.mjs、docs/spec/COMMAND_REGISTRY.md §3）。
//
// 钉住的是「一条 / 文本最后去哪」这三条出口：命中执行、拒绝回执、当普通聊天。
// 最重要的两条边界：
//   · 未命中任何命令的 / 文本（/help、/、//、/星苒…）**不报错**，当聊天继续；
//   · 权限只有一条链路 —— 只认 ctx.actor.role，旧字段 isOwner 不再参与判定。
import assert from 'node:assert/strict';
import test from 'node:test';

import { createCommandRegistry } from '../src/commands/registry.mjs';
import { createCommandGate } from '../src/commands/gate.mjs';

function makeGate({ adminEnabled = () => true } = {}) {
  const registry = createCommandRegistry({ log: () => {} });
  const calls = [];
  registry.register({ id: 'reset', name: '/reset', permission: 'admin', handler: async () => { calls.push('/reset'); } });
  registry.register({ id: 'role', name: '/role', permission: 'owner', handler: async () => { calls.push('/role'); } });
  registry.register({ id: 'ping', name: '/ping', permission: 'all', handler: async () => { calls.push('/ping'); } });
  registry.register({ id: 'priv', name: '/priv', permission: 'all', scope: 'private', handler: async () => { calls.push('/priv'); } });
  const gate = createCommandGate({ registry, adminEnabled });
  const route = (text, ctx = {}) => gate.route(text, {
    key: 'qq:group:456', kind: 'group', id: '456', cfg: {}, shape: 'group', actor: { role: 'user' }, ...ctx,
  });
  return { registry, gate, route, calls };
}

test('未命中的 / 文本当普通聊天：不报错、不进执行体', async () => {
  const { route, calls } = makeGate();
  for (const text of ['/help', '/', '//', '/星苒', '/give 炽烈 minecraft:iron_block 64', '/about']) {
    const decision = await route(text);
    assert.equal(decision.action, 'chat', `${text} 应当当聊天继续`);
    assert.equal(decision.text, undefined);
  }
  assert.deepEqual(calls, []);
});

test('不以 / 开头的文本直接是聊天', async () => {
  const { route } = makeGate();
  assert.equal((await route('今天怎么样')).action, 'chat');
  assert.equal((await route('')).action, 'chat');
});

test('permission=all：群友可用（这是「任何人只要符合权限等级都能用」的正例）', async () => {
  const { route, calls } = makeGate();
  const decision = await route('/ping');
  assert.equal(decision.action, 'done');
  assert.deepEqual(calls, ['/ping']);
});

test('permission=admin：群友被拒并收到一句解释，不执行 handler', async () => {
  const { route, calls } = makeGate();
  const decision = await route('/reset');
  assert.equal(decision.action, 'reply');
  assert.equal(decision.reason, 'permission');
  assert.equal(decision.text, '管理命令仅管理员可用。');
  assert.deepEqual(calls, []);
});

test('permission=admin：管理员与 owner 都可用', async () => {
  for (const role of ['admin', 'owner']) {
    const { route, calls } = makeGate();
    assert.equal((await route('/reset', { actor: { role } })).action, 'done', `${role} 应当能跑 /reset`);
    assert.deepEqual(calls, ['/reset']);
  }
});

test('permission=owner：只有 owner 可用', async () => {
  for (const role of ['user', 'admin']) {
    const { route } = makeGate();
    assert.equal((await route('/role 星苒', { actor: { role } })).text, '管理命令仅管理员可用。');
  }
  const { route, calls } = makeGate();
  assert.equal((await route('/role 星苒', { actor: { role: 'owner' } })).action, 'done');
  assert.deepEqual(calls, ['/role']);
});

test('权限只认 actor.role：遗留的 isOwner 不能提权，也不能降权', async () => {
  const { route } = makeGate();
  // 旧链路会看 isOwner —— 这里传 true 但 actor 是群友，必须仍然被拒。
  assert.equal((await route('/reset', { isOwner: true })).text, '管理命令仅管理员可用。');
  // 反过来，owner 不因为少传 isOwner 而失去权限。
  assert.equal((await route('/reset', { actor: { role: 'owner' } })).action, 'done');
});

test('scope 不符：回「这条命令不适用于当前会话类型」', async () => {
  const { route } = makeGate();
  const decision = await route('/priv');
  assert.equal(decision.reason, 'scope');
  assert.equal(decision.text, '这条命令不适用于当前会话类型。');
  assert.equal((await route('/priv', { kind: 'private', shape: 'direct', key: 'qq:private:1' })).action, 'done');
});

test('控制台关掉的命令：回「已在控制台关闭」，不当聊天', async () => {
  const { registry, route } = makeGate();
  registry.setOverride('ping', { enabled: false });
  const decision = await route('/ping');
  assert.equal(decision.action, 'reply');
  assert.equal(decision.reason, 'disabled');
  assert.equal(decision.text, '这条命令已在控制台关闭。');
});

test('特权斜杠命令：不进执行体，私聊与群里都给明确回执', async () => {
  const { route } = makeGate();
  const group = await route('/permission');
  assert.equal(group.action, 'reply');
  assert.match(group.text, /不会把它转交给执行体/);
  assert.match(group.text, /在与机器人的私聊里使用/);

  const direct = await route('/sandbox workspace-write', { kind: 'private', shape: 'direct', key: 'qq:private:1' });
  assert.equal(direct.action, 'reply');
  assert.match(direct.text, /不会把它转交给执行体/);
  assert.doesNotMatch(direct.text, /私聊里使用/);
});

test('管理通道命令：群里一律拒绝，私聊按通道开关给不同回执', async () => {
  const direct = { kind: 'private', shape: 'direct', key: 'qq:private:1' };
  const group = shouldUseGroupCtx();
  const g = await makeGate().route('/status', group);
  assert.equal(g.text, '管理命令只能在与机器人的私聊里使用。');

  const open = await makeGate().route('/status', direct);
  assert.equal(open.text, '管理命令仅管理员可用。');

  const closed = await makeGate({ adminEnabled: () => false }).route('/status', direct);
  assert.match(closed.text, /管理通道未启用/);
});

function shouldUseGroupCtx() {
  return { key: 'qq:group:456', kind: 'group', id: '456', shape: 'group', actor: { role: 'user' } };
}
