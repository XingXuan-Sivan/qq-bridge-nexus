// 命令闸门回归（src/commands/gate.mjs、docs/spec/COMMAND_REGISTRY.md §6）。
//
// 钉住「一条 / 文本最后去哪」的三种出口：执行（done）、回执（reply）、当普通聊天（chat）。
// 最重要的两条边界：
//   · 注册表不认的 / 文本当聊天继续，只有会改运行状态的特权斜杠被拦下；
//   · 权限只有一条链路 —— 只认 ctx.actor.role 与 ctx.actor.can，文案按会话类型统一。
import assert from 'node:assert/strict';
import test from 'node:test';

import { createCommandRegistry } from '../src/commands/registry.mjs';
import { createCommandGate, PRIVILEGED_SLASH } from '../src/commands/gate.mjs';

const GROUP = { key: 'qq:group:456', kind: 'group', id: '456', shape: 'group', actor: { role: 'user', can: () => false } };
const DIRECT = { key: 'qq:private:1', kind: 'private', id: '1', shape: 'direct', actor: { role: 'user', can: () => false } };
const as = (role, extra = {}) => ({ ...DIRECT, actor: { role, can: () => role !== 'user', ...extra } });

function makeGate() {
  const registry = createCommandRegistry({ log: () => {} });
  const calls = [];
  const blocked = [];
  registry.register({ path: ['ping'], help: '探活', handler: async () => { calls.push('/ping'); } });
  registry.register({ path: ['reset'], help: '重置', permission: 'admin', handler: async () => { calls.push('/reset'); } });
  registry.register({ path: ['role'], help: '人格', permission: 'owner', handler: async () => { calls.push('/role'); } });
  registry.register({ path: ['priv'], help: '私聊限定', scope: 'private', handler: async () => { calls.push('/priv'); } });
  registry.register({ path: ['approve'], help: '审批', capabilities: ['approve'], handler: async () => { calls.push('/approve'); } });
  registry.register({ path: ['say'], help: '说一句', handler: async (ctx) => ({ text: `回声：${ctx.arg}` }) });
  registry.register({ path: ['pass'], help: '不接这条消息', handler: async () => false });
  registry.register({ path: ['boom'], help: '抛错', handler: async () => { throw new Error('炸了'); } });
  registry.register({ path: ['remind'], help: '定时任务' });
  registry.register({ path: ['remind', 'list'], help: '列出全部定时任务', handler: async () => { calls.push('/remind list'); } });
  registry.register({ path: ['remind', 'add'], help: '新建任务', permission: 'owner', handler: async () => { calls.push('/remind add'); } });
  const gate = createCommandGate({ registry, audit: { append: (type, detail) => blocked.push([type, detail]) } });
  const route = (text, ctx = GROUP) => gate.route(text, ctx);
  return { registry, gate, route, calls, blocked };
}

test('未命中的 / 文本当普通聊天：不报错、不进执行体', async () => {
  const { route, calls, blocked } = makeGate();
  for (const text of ['/', '//', '/星苒', '/give 炽烈 minecraft:iron_block 64', '/about', '/help']) {
    const decision = await route(text);
    assert.equal(decision.action, 'chat', `${text} 应当当聊天继续`);
    assert.equal(decision.text, undefined);
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(blocked, []);
});

test('不以 / 开头的文本直接是聊天', async () => {
  const { route } = makeGate();
  assert.equal((await route('今天怎么样')).action, 'chat');
  assert.equal((await route('')).action, 'chat');
  assert.equal((await route('remind list')).action, 'chat', '没有斜杠就不是命令');
});

test('permission=all：群友可用', async () => {
  const { route, calls } = makeGate();
  const decision = await route('/ping');
  assert.equal(decision.action, 'done');
  assert.equal(decision.matchedId, 'ping');
  assert.deepEqual(calls, ['/ping']);
});

test('权限不足：按档位说「仅管理员可用」，群里私聊一致', async () => {
  const { route, calls } = makeGate();
  const inGroup = await route('/reset');
  assert.equal(inGroup.action, 'reply');
  assert.equal(inGroup.text, '这条命令仅管理员可用。');
  const inDirect = await route('/reset', DIRECT);
  assert.equal(inDirect.action, 'reply');
  assert.equal(inDirect.text, '这条命令仅管理员可用。');
  assert.deepEqual(calls, []);
});

test('permission=admin：管理员与 owner 都能在私聊跑', async () => {
  for (const role of ['admin', 'owner']) {
    const { route, calls } = makeGate();
    assert.equal((await route('/reset', as(role))).action, 'done', `${role} 应当能跑 /reset`);
    assert.deepEqual(calls, ['/reset']);
  }
});

test('permission=owner：只有 owner 可用', async () => {
  for (const role of ['user', 'admin']) {
    assert.equal((await makeGate().route('/role 星苒', as(role))).text, '这条命令仅所有者可用。');
  }
  const { route, calls } = makeGate();
  assert.equal((await route('/role 星苒', as('owner'))).action, 'done');
  assert.deepEqual(calls, ['/role']);
});

test('能力不足：回「缺少执行这条命令所需的能力（cap）」', async () => {
  const { route, calls } = makeGate();
  const denied = await route('/approve', as('owner', { can: () => false }));
  assert.match(denied.text, /缺少执行这条命令所需的能力（approve）。/);
  assert.equal((await route('/approve', as('owner', { can: (cap) => cap === 'approve' }))).action, 'done');
  assert.deepEqual(calls, ['/approve']);
});

test('scope 不符：回「不适用于当前会话类型」', async () => {
  const { route } = makeGate();
  assert.equal((await route('/priv')).text, '这条命令不适用于当前会话类型。');
  assert.equal((await route('/priv', { ...DIRECT, shape: 'direct' })).action, 'done');
});

test('控制台关掉的命令：回「已在控制台关闭」，不当聊天', async () => {
  const { registry, route } = makeGate();
  registry.setOverride('ping', { enabled: false });
  const decision = await route('/ping');
  assert.equal(decision.action, 'reply');
  assert.equal(decision.text, '这条命令已在控制台关闭。');
});

test('整组关闭：组内每条都按关闭处理，打组名本身也一样', async () => {
  const { registry, route, calls } = makeGate();
  registry.setOverride('remind', { enabled: false });
  for (const text of ['/remind', '/remind list', '/remind add']) {
    const decision = await route(text, as('owner'));
    assert.equal(decision.text, '这条命令已在控制台关闭。', `${text} 应当按整组关闭处理`);
  }
  assert.deepEqual(calls, []);
});

test('组入口：回这一组的子树，标题带组名与说明', async () => {
  const { route } = makeGate();
  const decision = await route('/remind');
  assert.equal(decision.action, 'reply');
  assert.equal(decision.text.split('\n')[0], 'remind　定时任务');
  assert.match(decision.text, /\n {2}list　列出全部定时任务/);
});

test('handler 回执：字符串、{text}、false 三种结果', async () => {
  const { route } = makeGate();
  assert.equal((await route('/say 你好')).text, '回声：你好');
  assert.equal((await route('/pass')).action, 'chat', 'handler 明确不接，就落回模型');
});

test('handler 抛错：回一句失败提示，不把异常丢给上层', async () => {
  const { route } = makeGate();
  const decision = await route('/boom');
  assert.equal(decision.action, 'reply');
  assert.equal(decision.text, '命令执行失败：炸了');
});

test('特权斜杠：不进执行体，群里提示去私聊，私聊只说明不外发', async () => {
  const { route, blocked } = makeGate();
  const group = await route('/permission');
  assert.equal(group.action, 'reply');
  assert.match(group.text, /不会把它转交给执行体/);
  assert.match(group.text, /私聊里使用/);

  const direct = await route('/sandbox workspace-write', DIRECT);
  assert.match(direct.text, /不会把它转交给执行体/);
  assert.doesNotMatch(direct.text, /私聊里使用/);

  assert.equal(blocked.length, 2);
  assert.deepEqual(blocked[0], ['slash.blocked', { name: 'permission' }]);
  assert.ok(PRIVILEGED_SLASH.has('sandbox'));
});

test('权限只由注册表判定：owner/admin 通过，普通用户被拒', async () => {
  const { route } = makeGate();
  assert.equal((await route('/reset', as('owner'))).action, 'done');
  assert.equal((await route('/reset', as('admin'))).action, 'done');
  assert.equal((await route('/reset')).text, '这条命令仅管理员可用。');
  assert.equal((await route('/role', as('owner'))).action, 'done');
  assert.equal((await route('/role', as('admin'))).text, '这条命令仅所有者可用。');
  assert.equal((await route('/ping')).action, 'done', 'permission=all 的命令不受身份影响');
});

test('describe：整棵树，按身份过滤，不列不可用的命令', async () => {
  const { gate } = makeGate();
  const user = gate.describe(DIRECT);
  assert.match(user, /\/ping　探活/);
  assert.doesNotMatch(user, /\/reset/, 'admin 命令不出现在普通用户的清单里');
  const owner = gate.describe(as('owner'));
  assert.match(owner, /\/reset　重置/);
});
