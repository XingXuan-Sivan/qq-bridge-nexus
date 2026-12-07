import test from 'node:test';
import assert from 'node:assert/strict';
import { createPromptRegistry } from '../src/runtime/prompt-nodes.mjs';
import { buildPromptTree, PromptTreeError } from '../src/runtime/prompt-tree.mjs';

function makeRegistry() {
  return createPromptRegistry();
}

function registerCoreNodes(registry) {
  const anchors = ['notice', 'identity', 'safety', 'mechanics', 'style', 'situation', 'people', 'snapshot', 'resources', 'actions'];
  for (const id of anchors) registry.register({ id, render: () => `body-${id}` }, 'core');
  registry.register({ id: 'persona', delivery: { channel: 'preset', mode: 'inject', fold: 'full' } }, 'core');
  registry.register({ id: 'notice.scheduling', parent: 'notice', order: 10, render: () => 'scheduling' }, 'core');
  registry.register({ id: 'notice.persona-refresh', parent: 'notice', order: 30, delivery: { fold: 'custom' }, deliver: () => 'full', render: () => 'refresh' }, 'core');
  registry.register({ id: 'identity.role', parent: 'identity', order: 100, render: () => 'role' }, 'core');
  registry.register({ id: 'situation.wake-info', parent: 'situation', order: 200, render: () => 'wake' }, 'core');
  registry.register({ id: 'actions.list', parent: 'actions', order: 95, render: () => 'list' }, 'core');
  registry.register({ id: 'actions.outbox', parent: 'actions', order: 150, render: () => 'outbox' }, 'core');
}

test('顶层按锚点序，插件区在 snapshot 与 resources 之间', () => {
  const registry = makeRegistry();
  registerCoreNodes(registry);
  registry.register({ id: 'memory-notes', label: 'memory', render: () => 'notes' }, 'plugin:memory');
  registry.register({ id: 'soulkit', label: 'soulkit', render: () => 'card' }, 'plugin:soulkit');
  const tree = buildPromptTree({ nodes: registry.list(), profiles: ['wake'] });
  const ids = tree.roots.map((node) => node.id);
  assert.deepEqual(ids, [
    'notice', 'identity', 'persona', 'safety', 'mechanics', 'style', 'situation', 'people', 'snapshot',
    'memory-notes', 'soulkit', 'resources', 'actions',
  ]);
  assert.equal(tree.byId.get('memory-notes').source, 'plugin:memory');
  assert.equal(tree.byId.get('memory-notes').depth, 1);
  assert.equal(tree.byId.get('notice').sectionTag, 'section');
  assert.equal(tree.byId.get('identity.role').sectionTag, 'inline');
  assert.equal(tree.byId.get('notice').tag, 'notice');
  assert.equal(tree.byId.get('identity.role').tag, 'identity');
});

test('有子节点的前缀自动成组，空组不出现', () => {
  const registry = makeRegistry();
  registry.register({ id: 'situation', render: () => '' }, 'core');
  registry.register({ id: 'situation.participation', order: 230, render: () => 'participation' }, 'core');
  const tree = buildPromptTree({ nodes: registry.list(), profiles: ['wake'] });
  const situation = tree.byId.get('situation');
  assert.equal(situation.children.length, 1);
  assert.equal(situation.sectionTag, 'section');
  const contextOnly = buildPromptTree({
    nodes: [
      { ...situation, children: [], when: { profiles: ['context'], reasons: [] } },
    ],
    profiles: ['wake'],
  });
  assert.equal(contextOnly.roots.length, 0);
});

test('when 过滤会裁掉不可见节点，并让空组消失', () => {
  const registry = makeRegistry();
  registry.register({ id: 'snapshot', render: () => 'snap' }, 'core');
  registry.register({ id: 'snapshot.messages', parent: 'snapshot', render: () => 'messages', when: { profiles: ['context'] } }, 'core');
  const wake = buildPromptTree({ nodes: registry.list(), profiles: ['wake'] });
  assert.equal(wake.byId.get('snapshot.messages').available, false);
  assert.equal(wake.byId.get('snapshot').children.length, 0);
});

test('插件挂核心锚点只 append，顺序在核心子节点之后', () => {
  const registry = makeRegistry();
  registerCoreNodes(registry);
  registry.register({ id: 'memory-notes', parent: 'situation', label: 'memory', render: () => 'notes' }, 'plugin:memory');
  const tree = buildPromptTree({ nodes: registry.list(), profiles: ['wake'] });
  const situation = tree.byId.get('situation');
  assert.deepEqual(situation.children.map((node) => node.id), ['situation.wake-info', 'memory-notes']);
  assert.equal(situation.children[1].order, 1000);
});

test('插件顶层不得声明 order，重复 id / 跨来源 parent 报错', () => {
  const registry = makeRegistry();
  assert.throws(() => registry.register({ id: 'foo', order: 95, render: () => 'x' }, 'plugin:foo'), /不得声明 order/);
  registry.register({ id: 'soulkit', render: () => 'x' }, 'plugin:soulkit');
  assert.throws(() => registry.register({ id: 'soulkit', render: () => 'y' }, 'plugin:other'), /重复/);
  registry.register({ id: 'memory-notes', render: () => 'm' }, 'plugin:memory');
  assert.throws(() => registry.register({ id: 'memory-notes.x', parent: 'memory-notes', render: () => 'x' }, 'plugin:other'), /跨来源/);
});

test('核心顶层必须是锚点，persona 不能有子节点，深度最多 3', () => {
  const registry = makeRegistry();
  assert.throws(() => registry.register({ id: 'core-persona', render: () => '' }, 'core'), /锚点/);
  registry.register({ id: 'persona', delivery: { channel: 'preset' } }, 'core');
  assert.throws(() => registry.register({ id: 'persona.child', parent: 'persona', render: () => '' }, 'core'), /persona 不能有子节点/);
  registry.register({ id: 'a', render: () => '' }, 'plugin:x');
  registry.register({ id: 'a.b', parent: 'a', render: () => '' }, 'plugin:x');
  registry.register({ id: 'a.b.c', parent: 'a.b', render: () => '' }, 'plugin:x');
  assert.throws(() => registry.register({ id: 'a.b.c.d', parent: 'a.b.c', render: () => '' }, 'plugin:x'), /最多三段/);
});

test('顶层标签唯一；同名 plugin 主节点不能占用锚点名', () => {
  const registry = makeRegistry();
  registry.register({ id: 'notice', render: () => '' }, 'core');
  assert.throws(() => registry.register({ id: 'notice', render: () => '' }, 'plugin:x'), /保留名|重复/);
});

test('enabled 与祖先闸门：组关闭后子树 effectiveEnabled 为 false', () => {
  const registry = makeRegistry();
  registerCoreNodes(registry);
  const tree = buildPromptTree({ nodes: registry.list(), profiles: ['wake'], enabled: { identity: false } });
  assert.equal(tree.byId.get('identity').enabled, false);
  assert.equal(tree.byId.get('identity.role').enabled, true);
  assert.equal(tree.byId.get('identity.role').effectiveEnabled, false);
  assert.equal(tree.byId.get('identity').switchable, true);
  assert.equal(tree.byId.get('identity.role').switchable, true);
});

test('错误类型可区分', () => {
  const error = new PromptTreeError('x');
  assert.equal(error.code, 'PROMPT_TREE_INVALID');
});
