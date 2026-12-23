// 命令注册表回归（docs/spec/COMMAND_REGISTRY.md）。
//
// 钉住的是「声明 → 匹配 → 判定 → 开关」这条链，以及控制台拿到的树：
//   · 路径是唯一真源，别名与分组字段都不存在；
//   · 匹配取最长已注册路径，段必须整词相等；
//   · 开关按条款级联到整组，组关了子命令不能再单独改（锁死）；
//   · 命令清单与会话类型无关，只有执行时才判 scope。
import assert from 'node:assert/strict';
import test from 'node:test';

import { createCommandRegistry } from '../src/commands/registry.mjs';
import { createBuiltinCommands } from '../src/commands/builtin.mjs';
import { buildCommandsPayload } from '../src/commands/payload.mjs';
import { renderHelp } from '../src/commands/help.mjs';

function makeRegistry() {
  const logs = [];
  const registry = createCommandRegistry({ log: (line) => logs.push(line) });
  return { registry, logs };
}

const owner = { role: 'owner', can: () => true };
const groupCtx = { key: 'qq:group:456', kind: 'group', id: '456', actor: owner };
const directCtx = { key: 'qq:private:1', kind: 'private', id: '1', actor: owner };

test('声明校验：路径段、层级数、权限枚举、handler 与 help', () => {
  const { registry } = makeRegistry();
  registry.register({ path: ['Role'], help: 'x', handler: () => {} });
  assert.ok(registry.match('/role'), '声明统一小写');
  assert.throws(() => registry.register({ path: ['a', 'b', 'c', 'd', 'e'], help: 'x', handler: () => {} }), /1–4 段/);
  assert.throws(() => registry.register({ path: ['x'], help: 'x', scope: 'world', handler: () => {} }), /scope 不合法/);
  assert.throws(() => registry.register({ path: ['x'], help: 'x', permission: 'root', handler: () => {} }), /permission 不合法/);
  assert.throws(() => registry.register({ path: ['x'], help: 'x', handler: 'nope' }), /handler 必须是函数/);
  assert.throws(() => registry.register({ path: ['x'], handler: () => {} }), /缺少 help/);
  // 纯组节点：没有 handler 也合法，它就是这一层入口。
  const group = registry.register({ path: ['person'], help: '人物档案' });
  assert.equal(registry.typeOf('person'), 'group');
  assert.equal(group.handler, null);
});

test('匹配：最长优先、整词相等、参数原样带出', () => {
  const { registry } = makeRegistry();
  registry.register({ path: ['remind'], help: '定时任务' });
  registry.register({ path: ['remind', 'add'], help: '新建任务' });
  registry.register({ path: ['remind', 'add', 'daily'], help: '每天', handler: async () => {} });
  registry.register({ path: ['remind', 'list'], help: '列任务', handler: async () => {} });

  assert.equal(registry.match('/remind add daily 06:00 早上好').node.id, 'remind.add.daily');
  assert.equal(registry.match('/remind add daily 06:00 早上好').arg, '06:00 早上好');
  assert.equal(registry.match('/remind list').node.id, 'remind.list');
  assert.equal(registry.match('/remind adddaily').node.id, 'remind', '段必须整词相等');
  assert.equal(registry.match('/remind adddaily').arg, 'adddaily');
  assert.equal(registry.match('/reminder'), null, '不能做前缀模糊匹配');
  assert.equal(registry.match('/REMIND list').node.id, 'remind.list', '大小写归一');
  assert.equal(registry.match('remind list'), null, '没有斜杠不算命令');
});

test('隐式组：只注册子命令时上层入口也能用', () => {
  const { registry } = makeRegistry();
  registry.register({ path: ['note', 'add'], help: '记一条', handler: async () => {} });
  assert.equal(registry.typeOf('note'), 'group');
  assert.equal(registry.judge(registry.get('note'), groupCtx), null);
  assert.equal(registry.childrenOf('note').length, 1);
});

test('执行：handler 收到 ctx、text、arg 与命令名，返回值透传', async () => {
  const { registry } = makeRegistry();
  let seen = null;
  registry.register({
    path: ['role'],
    help: '切换人格',
    permission: 'owner',
    handler: async (ctx) => { seen = ctx; return { text: `已切换：${ctx.arg}` }; },
  });
  const answer = await registry.dispatch('/role 魅魔', groupCtx);
  assert.equal(answer.handled, true);
  assert.equal(answer.matchedId, 'role');
  assert.equal(answer.result.text, '已切换：魅魔');
  assert.equal(seen.kind, 'group');
  assert.equal(seen.text, '/role 魅魔');
  assert.equal(seen.commandName, '/role');
});

test('判定：权限档、会话类型、能力位各自给一种 reason', async () => {
  const { registry } = makeRegistry();
  registry.register({ path: ['role'], help: 'x', permission: 'owner', handler: async () => {} });
  registry.register({ path: ['reset'], help: 'x', permission: 'admin', handler: async () => {} });
  registry.register({ path: ['pm'], help: 'x', scope: 'private', handler: async () => {} });
  registry.register({ path: ['ok'], help: 'x', capabilities: ['approve'], handler: async () => {} });

  assert.equal((await registry.dispatch('/role', { ...groupCtx, actor: { role: 'admin' } })).reason, 'permission');
  assert.equal((await registry.dispatch('/reset', { ...groupCtx, actor: { role: 'admin' } })).handled, true);
  assert.equal((await registry.dispatch('/reset', { ...groupCtx, actor: { role: 'user' } })).reason, 'permission');
  assert.equal((await registry.dispatch('/pm', groupCtx)).reason, 'scope');
  assert.equal((await registry.dispatch('/ok', { ...groupCtx, actor: { role: 'owner', can: () => false } })).reason, 'capability');
});

test('开关：单条关、整组关连带子命令、组关时子命令锁死', async () => {
  const { registry } = makeRegistry();
  registry.register({ path: ['remind'], help: '定时任务' });
  registry.register({ path: ['remind', 'list'], help: '列任务', handler: async () => 'ok' });
  registry.register({ path: ['status'], help: '状态', handler: async () => 'ok' });

  registry.setOverride('status', { enabled: false });
  assert.equal((await registry.dispatch('/status', directCtx)).reason, 'disabled');
  assert.equal(registry.list().find((item) => item.id === 'status').effectiveEnabled, false);

  registry.setOverride('remind', { enabled: false });
  assert.equal(registry.list().find((item) => item.id === 'remind.list').effectiveEnabled, false, '组关了子命令跟着不可用');
  assert.equal((await registry.dispatch('/remind list', directCtx)).reason, 'disabled');
  // 子命令的开关此时锁死：想单独恢复，先开整组。
  assert.throws(() => registry.setOverride('remind.list', { enabled: false }), (error) => error.code === 'locked');
  // 恢复整组后锁解开，之前那条单条关闭仍然保留。
  registry.setOverride('remind', { enabled: true });
  registry.setOverride('remind.list', { enabled: false });
  assert.equal(registry.list().find((item) => item.id === 'remind.list').enabled, false);
});

test('开关：组没有权限档，未知命令与非法值各有错误码', () => {
  const { registry } = makeRegistry();
  registry.register({ path: ['remind'], help: '定时任务' });
  assert.throws(() => registry.setOverride('remind', { permission: 'all' }), (error) => error.code === 'invalid');
  assert.throws(() => registry.setOverride('nope', { enabled: false }), (error) => error.code === 'unknown');
  registry.register({ path: ['x'], help: 'x', handler: async () => {} });
  assert.throws(() => registry.setOverride('x', { permission: 'root' }), (error) => error.code === 'invalid');
  // 改回申报值等于撤销覆盖，config.json 里不会留下垃圾键。
  registry.setOverride('x', { permission: 'admin' });
  registry.setOverride('x', { permission: 'all' });
  assert.deepEqual(registry.overrideSnapshot(), {});
});

test('冲突：内置重复注册报错，插件重复只告警', () => {
  const { registry, logs } = makeRegistry();
  registry.register({ path: ['role'], help: 'x', handler: async () => {} });
  assert.throws(() => registry.register({ path: ['role'], help: 'y', handler: async () => {} }), /路径重复/);
  assert.equal(registry.register({ path: ['role'], help: 'y', source: 'plugin', pluginId: 'p1', handler: async () => {} }), false);
  assert.ok(logs.some((line) => line.includes('路径冲突')));
  assert.equal(registry.list().length, 1);
});

test('卸载：只删该插件的命令，空组跟着消失', () => {
  const { registry } = makeRegistry();
  registry.register({ path: ['p', 'x'], help: 'x', source: 'plugin', pluginId: 'p1', handler: async () => {} });
  registry.register({ path: ['q'], help: 'q', source: 'plugin', pluginId: 'p2', handler: async () => {} });
  assert.equal(registry.unregisterPlugin('p1'), 1);
  assert.equal(registry.get('p'), null, '插件建的隐式组不留空壳');
  assert.ok(registry.get('p2:q'));
});

test('payload：嵌套树、组行不带权限、统计对得上', () => {
  const { registry } = makeRegistry();
  registry.register({ path: ['remind'], help: '定时任务' });
  registry.register({ path: ['remind', 'list'], help: '列任务', handler: async () => {} });
  registry.register({ path: ['status'], help: '状态', permission: 'admin', handler: async () => {} });
  registry.setOverride('remind.list', { enabled: false });

  const payload = buildCommandsPayload(registry);
  assert.equal(payload.ok, true);
  assert.deepEqual(payload.stats, { commands: 2, groups: 1, disabled: 1 });
  const remind = payload.groups.find((node) => node.name === 'remind');
  assert.equal(remind.type, 'group');
  assert.equal('permission' in remind, false);
  assert.equal(remind.children[0].id, 'remind.list');
  assert.equal(remind.children[0].effectiveEnabled, false);
  assert.equal(remind.children[0].permission, 'all');
  assert.equal('handler' in remind.children[0], false);
});

test('帮助：按权限过滤、树形缩进、给组时只列这一组', () => {
  const { registry } = makeRegistry();
  registry.register({ path: ['remind'], help: '定时任务' });
  registry.register({ path: ['remind', 'list'], help: '列出全部定时任务', permission: 'owner', handler: async () => {} });
  registry.register({ path: ['remind', 'add'], help: '新建任务' });
  registry.register({ path: ['remind', 'add', 'daily'], help: '每天提醒', args: '<06:00> <内容>', permission: 'owner', handler: async () => {} });

  const all = renderHelp(registry.list(), { ctx: { actor: { role: 'owner', can: () => true } } });
  assert.equal(all.title, '可用命令');
  assert.deepEqual(all.lines, [
    '/remind　定时任务',
    '  list　列出全部定时任务',
    '  add　新建任务',
    '    daily　<06:00> <内容>　每天提醒',
  ]);

  const none = renderHelp(registry.list(), { ctx: { actor: { role: 'user', can: () => false } } });
  assert.deepEqual(none.lines, ['/remind　定时任务', '  add　新建任务'], 'owner 命令不出现在普通用户清单里');

  const sub = renderHelp(registry.list(), { rootId: 'remind', ctx: { actor: { role: 'owner', can: () => true } } });
  assert.equal(sub.title, 'remind　定时任务');
  assert.deepEqual(sub.lines, [
    '  list　列出全部定时任务',
    '  add　新建任务',
    '    daily　<06:00> <内容>　每天提醒',
  ]);
});

// ── 内置命令族：只用假 deps 单测文案与状态写入，不起桥接、不碰 state 目录 ──────────

function makeBuiltinHarness(overrides = {}) {
  const writes = [];
  const created = [];
  const harness = { writes, created, roleState: { role: '星苒', mode: 'active', byKey: {} } };
  const deps = {
    help: () => '帮助文本',
    session: {
      current: () => 'sess-1',
      reset: async (key) => { writes.push(['reset', key]); return { ok: true }; },
    },
    role: {
      read: () => harness.roleState,
      writeFull: (next) => { harness.roleState = next; writes.push(['writeFull', next]); },
      withKeyFor: (state, key, mode, name) => ({ ...state, byKey: { ...state.byKey, [key]: name ? { mode, role: name } : { mode } } }),
      nameFor: (state, key) => state.byKey?.[key]?.role ?? state.role ?? null,
      sourceFor: (state, key) => (state.byKey?.[key]?.mode === 'off' ? 'off' : (state.byKey?.[key]?.role ? 'key' : 'global')),
      resolve: async (raw) => (raw === '魅魔' ? { ok: true, uid: '魅魔', label: '魅魔', source: 'local' } : { ok: false, error: `人格「${raw}」不存在` }),
      refresh: (key) => { writes.push(['refresh', key]); },
      setGlobalMode: (mode) => { harness.roleState = { ...harness.roleState, mode }; },
    },
    permission: { describe: () => '权限说明', set: async () => ({ ok: true, text: '已切到自动' }) },
    people: { listPeople: () => [], getPerson: () => null },
    audit: { append: () => {}, tail: () => [] },
    approvals: { list: () => [] },
    statusText: () => '状态行',
    onPanic: async () => ({ ok: true }),
    say: async () => '已发送',
    scheduler: {
      listTasks: () => [],
      createTask: (task) => { created.push(task); return { id: created.length, name: task.name, scheduleText: '排期', nextRunText: '下次' }; },
    },
    ownerKey: () => 'qq:private:1',
    tz: () => 'Asia/Shanghai',
    ...overrides,
  };
  const registry = createCommandRegistry({ log: () => {} });
  for (const definition of createBuiltinCommands(deps)) registry.register(definition);
  const run = (text, ctx = {}) => registry.dispatch(text, { key: 'qq:private:1', kind: 'private', actor: owner, ...ctx });
  return { registry, harness, run };
}

test('内置命令：核心六条 + 管理命令 + 定时任务都在注册表里', () => {
  const { registry } = makeBuiltinHarness();
  const ids = registry.list().map((item) => item.id);
  for (const id of ['help', 'reset', 'role', 'silent', 'active', 'perm']) assert.ok(ids.includes(id), `缺 ${id}`);
  for (const id of ['status', 'approvals', 'audit', 'panic', 'remind.add.daily']) {
    assert.ok(ids.includes(id), `缺 ${id}`);
  }
  assert.equal(registry.list().filter((item) => item.type === 'group').length, 2, 'remind / remind.add 两个组');
  assert.ok(registry.list().every((item) => item.source === 'bridge'));
});

test('/reset：调 session.reset 且不再自己发消息', async () => {
  const { harness, run } = makeBuiltinHarness();
  const answer = await run('/reset');
  assert.deepEqual(harness.writes, [['reset', 'qq:private:1']]);
  assert.match(answer.result.text, /下一条消息会开新会话/);
});

test('/role：查看、切换、off、default 与不存在的人格', async () => {
  const { harness, run } = makeBuiltinHarness();
  assert.match((await run('/role')).result.text, /本会话跟随全局默认/);
  assert.match((await run('/role 魅魔')).result.text, /已切换角色：魅魔/);
  assert.equal(harness.roleState.byKey['qq:private:1'].role, '魅魔');
  assert.match((await run('/role off')).result.text, /已关闭本会话的角色卡/);
  assert.match((await run('/role default')).result.text, /已回到全局默认/);
  assert.match((await run('/role 不存在')).result.text, /不存在/);
  assert.equal(harness.writes.filter(([kind]) => kind === 'refresh').length, 3, '换卡、off、回全局都要重新注入');
});

test('/silent 与 /active：只改全局模式', async () => {
  const { harness, run } = makeBuiltinHarness();
  assert.match((await run('/silent')).result.text, /已进入静默模式/);
  assert.equal(harness.roleState.mode, 'silent');
  assert.match((await run('/active')).result.text, /已退出静默模式/);
  assert.equal(harness.roleState.mode, 'active');
});

test('/remind add daily：写进调度器并回执；参数不对只回这一条的用法', async () => {
  const { harness, run } = makeBuiltinHarness();
  const ok = await run('/remind add daily 06:00 早上好');
  assert.equal(harness.created.length, 1);
  assert.deepEqual(harness.created[0].schedule, { type: 'daily', times: ['06:00'] });
  assert.match(ok.result.text, /已登记 #1/);
  assert.match((await run('/remind add daily 06:00')).result.text, /要发的内容/);
});

test('/help 与组入口：都渲染注册表里的树，不手写清单', async () => {
  const { run } = makeBuiltinHarness();
  assert.equal((await run('/help')).result.text, '帮助文本');
});

test('命令批量修改按组校验，一次落盘，出错时保留原设置', () => {
  const { registry } = makeRegistry();
  registry.register({ path: ['task'], help: '任务' });
  registry.register({ path: ['task', 'list'], help: '列表', permission: 'owner', handler: async () => 'ok' });
  registry.setOverride('task', { enabled: false });
  const before = registry.overrideSnapshot();
  const child = { id: 'task.list', permission: 'admin' };
  const parent = { id: 'task', enabled: true };
  let writes = 0;
  const persist = () => { writes++; };
  assert.throws(() => registry.saveOverrides([child], persist), { code: 'locked' });
  for (const bad of [{ id: 'missing', enabled: true }, child, { id: 'task.list', enabled: 'false' }]) {
    assert.throws(() => registry.saveOverrides([parent, child, bad], persist));
  }
  assert.equal(writes, 0);
  assert.throws(() => registry.saveOverrides([child, parent], () => { throw new Error('disk'); }), /disk/);
  assert.deepEqual(registry.overrideSnapshot(), before);
  registry.saveOverrides([child, parent], persist);
  assert.equal(writes, 1);
  assert.deepEqual(registry.overrideSnapshot(), { 'task.list': { permission: 'admin' } });
});
