import test from 'node:test';
import assert from 'node:assert/strict';
import { createPromptRegistry } from '../src/runtime/prompt-nodes.mjs';
import { buildPromptTree } from '../src/runtime/prompt-tree.mjs';
import { assemblePrompt } from '../src/runtime/prompt-assemble.mjs';
import { FOLD_TEXT } from '../src/runtime/prompt-delivery.mjs';

function makeTree(registerExtra = () => {}) {
  const registry = createPromptRegistry();
  registry.register({ id: 'identity', render: () => '身份' }, 'core');
  registry.register({ id: 'situation', render: () => '情境' }, 'core');
  registry.register({ id: 'actions', section: true, render: () => '' }, 'core');
  registry.register({ id: 'actions.outbox', parent: 'actions', order: 150, render: () => '发件箱' }, 'core');
  registerExtra(registry);
  return buildPromptTree({ nodes: registry.list(), profiles: ['wake'] });
}

function makeFold(reply = 'ref') {
  const calls = [];
  return {
    calls,
    decide(input) {
      calls.push({ type: 'decide', ...input });
      return { mode: reply, fp: 'fp-test' };
    },
    markRendered(input) {
      calls.push({ type: 'mark', ...input });
    },
  };
}

test('全量装配：顶层节按序包装，统计与报告齐全', () => {
  const result = assemblePrompt({ tree: makeTree(), config: { totalWarn: 20000 } });
  assert.equal(result.text, '<bridge-context>\n<identity>\n身份\n</identity>\n<situation>\n情境\n</situation>\n<actions>\n发件箱\n</actions>\n</bridge-context>');
  assert.equal(result.report.overWarn, false);
  assert.deepEqual(result.report.tags, ['identity', 'situation', 'actions']);
  assert.ok(result.report.nodes.some((node) => node.id === 'actions.outbox' && node.status === 'full'));
});

test('auto 折叠：正文换成引用，提交前不写台账', () => {
  const fold = makeFold('ref');
  const result = assemblePrompt({
    tree: makeTree((registry) => registry.register({ id: 'situation.participation', parent: 'situation', delivery: { fold: 'auto' }, render: () => '参与' }, 'core')),
    fold,
    config: { autoFold: true, refreshWakes: 30 },
    sessionId: 's1',
    key: 'k1',
  });
  assert.ok(result.text.includes(FOLD_TEXT));
  assert.equal(fold.calls.filter((call) => call.type === 'mark').length, 0);
  result.commit();
  assert.equal(fold.calls.filter((call) => call.type === 'mark').length, 1);
  result.commit();
  assert.equal(fold.calls.filter((call) => call.type === 'mark').length, 1, 'commit 必须幂等');
});

test('autoFold=false：auto 节点强制全文，不读台账', () => {
  const fold = makeFold('ref');
  const result = assemblePrompt({
    tree: makeTree((registry) => registry.register({ id: 'situation.participation', parent: 'situation', delivery: { fold: 'auto' }, render: () => '参与' }, 'core')),
    fold,
    config: { autoFold: false, refreshWakes: 30 },
    sessionId: 's1',
    key: 'k1',
  });
  assert.ok(result.text.includes('参与'));
  assert.equal(fold.calls.some((call) => call.type === 'decide'), false);
});

test('bootstrap 强制 auto 全文', () => {
  const fold = makeFold('ref');
  const result = assemblePrompt({
    tree: makeTree((registry) => registry.register({ id: 'situation.participation', parent: 'situation', delivery: { fold: 'auto' }, render: () => '参与' }, 'core')),
    fold,
    bootstrap: true,
    config: { autoFold: true },
  });
  assert.ok(result.text.includes('参与'));
  assert.equal(fold.calls.some((call) => call.type === 'decide'), false);
});

test('custom：full 与 omit 由节点决定，afterDeliver 只在提交后调用', () => {
  let after = 0;
  let calls = 0;
  const tree = makeTree((registry) => registry.register({
    id: 'situation.participation',
    parent: 'situation',
    delivery: { fold: 'custom' },
    render: () => '参与',
    deliver: () => {
      calls += 1;
      return calls === 1 ? 'full' : 'omit';
    },
    afterDeliver: () => { after += 1; },
  }, 'core'));
  const first = assemblePrompt({ tree, sessionId: 's1', key: 'k1' });
  assert.ok(first.text.includes('参与'));
  assert.equal(after, 0);
  first.commit();
  assert.equal(after, 1);
  const second = assemblePrompt({ tree, sessionId: 's1', key: 'k1' });
  assert.ok(!second.text.includes('参与'));
  second.commit();
  assert.equal(after, 1, 'omit 不触发 afterDeliver');
});

test('插件节点进插件区，按 pluginId 排序且在 snapshot 与 resources 之间', () => {
  const registry = createPromptRegistry();
  registry.register({ id: 'identity', render: () => '身份' }, 'core');
  registry.register({ id: 'snapshot', render: () => '快照' }, 'core');
  registry.register({ id: 'resources', render: () => '资源' }, 'core');
  for (const id of ['soulkit', 'memory-notes', 'slang']) {
    registry.register({ id, render: () => id }, `plugin:${id}`);
  }
  const tree = buildPromptTree({ nodes: registry.list(), profiles: ['wake'] });
  const result = assemblePrompt({ tree });
  const order = ['<snapshot>', '<memory-notes>', '<slang>', '<soulkit>', '<resources>']
    .map((tag) => result.text.indexOf(tag));
  assert.ok(order.every((index) => index >= 0), '三个插件标签都必须出现');
  assert.deepEqual([...order].sort((a, b) => a - b), order, '插件区按 pluginId 排序');
});

test('插件节点进插件区，正文里出现自己的顶层标签', () => {
  const tree = makeTree((registry) => {
    registry.register({ id: 'memory-notes', parent: null, label: '记忆', render: () => '记住的偏好', when: { profiles: ['wake'] } }, 'plugin:memory');
  });
  const result = assemblePrompt({ tree, sessionId: 's1', key: 'k1' });
  assert.match(result.text, /<memory-notes>\n记住的偏好\n<\/memory-notes>/);
});

test('关闭动作组时只报告停用状态，不调用子渲染器或记录未投递的标签', () => {
  let rendered = 0;
  const registry = createPromptRegistry();
  registry.register({ id: 'identity', render: () => '身份' });
  registry.register({ id: 'actions', render: () => '' });
  registry.register({ id: 'actions.turn', render: () => { rendered++; return '回合'; } });
  const tree = buildPromptTree({ nodes: registry.list(), enabled: { actions: false } });
  const { report } = assemblePrompt({ tree });
  assert.equal(rendered, 0);
  assert.deepEqual(report.tags, ['identity']);
  assert.equal(report.nodes.find(n => n.id === 'actions.turn').status, 'off');
});

test('required 空节点仍保留空节并告警', () => {
  const registry = createPromptRegistry();
  registry.register({ id: 'identity', required: true, render: () => '' }, 'core');
  const tree = buildPromptTree({ nodes: registry.list(), profiles: ['wake'] });
  const result = assemblePrompt({ tree, config: {} });
  assert.ok(result.text.includes('<identity>\n</identity>'));
  assert.ok(result.report.warnings.some((item) => item.code === 'required-empty'));
});

test('渲染抛错：记 error，不中断其他节点', () => {
  const registry = createPromptRegistry();
  registry.register({ id: 'identity', render: () => '身份' }, 'core');
  registry.register({ id: 'situation', render: () => { throw new Error('boom'); } }, 'core');
  const tree = buildPromptTree({ nodes: registry.list(), profiles: ['wake'] });
  const result = assemblePrompt({ tree, config: {} });
  assert.ok(result.text.includes('<identity>'));
  assert.ok(result.report.warnings.some((item) => item.code === 'render-error'));
});

test('系统节点只携带自身，子节点独立走消息，插件不能声明系统权限', () => {
  const tree = makeTree(r => {
    r.register({ id:'style', render:() => '平台正文' });
    r.register({ id:'demo', parent:'style', render:() => '扩展正文' }, 'plugin:demo');
  });
  const result = assemblePrompt({ tree, ctx:{systemNodes:new Set(['style','demo','identity'])} });
  assert.equal(result.system.length, 1);
  assert.equal(result.system[0].text, '<style>\n平台正文\n</style>');
  assert.match(result.text, /扩展正文/);
  assert.doesNotMatch(result.text, /平台正文/);
  assert.match(result.text, /身份/);
});
