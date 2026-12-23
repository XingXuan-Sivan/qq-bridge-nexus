import test from 'node:test';
import assert from 'node:assert/strict';
import { createPromptRegistry } from '../src/runtime/prompt-nodes.mjs';
import { promptTreeDocument, validatePromptPatch } from '../src/runtime/prompt-api.mjs';

function fixture() {
  const registry = createPromptRegistry();
  registry.register({ id: 'notice', parent: null, order: 10, label: '提醒', render: () => '' }, 'core');
  registry.register({ id: 'notice.backfill', parent: 'notice', order: 10, label: '补课', render: () => 'x' }, 'core');
  registry.register({ id: 'identity', parent: null, order: 40, label: '契约测试', required: true, render: () => 's' }, 'core');
  registry.register({ id: 'demo', parent: null, label: '演示插件', render: () => 'd' }, 'plugin:demo');
  registry.register({ id: 'demo.internal', parent: 'demo', order: 100, label: '内部', render: () => 'i' }, 'plugin:demo');
  return registry;
}

const config = { totalWarn: 20000, autoFold: true, refreshWakes: 30, personaInjectChars: 8000 };

test('树文档：节点、父级、统计与生效状态', () => {
  const doc = promptTreeDocument({
    nodes: fixture().list(),
    enabled: { 'notice.backfill': false },
    config,
  });
  assert.equal(doc.totalWarn, 20000);
  assert.equal(doc.stats.total, 5);
  assert.equal(doc.stats.required, 1);
  const backfill = doc.nodes.find((row) => row.id === 'notice.backfill');
  assert.equal(backfill.parent, 'notice');
  assert.equal(backfill.anchor, 'notice');
  assert.equal(backfill.enabled, false);
  assert.equal(backfill.effectiveEnabled, false);
  assert.equal(backfill.switchable, true);
});

test('树文档：required 与插件内部不可启停', () => {
  const doc = promptTreeDocument({ nodes: fixture().list(), config });
  const required = doc.nodes.find((row) => row.id === 'identity');
  assert.equal(required.switchable, false);
  assert.equal(required.switchReason, 'required');
  const internal = doc.nodes.find((row) => row.id === 'demo.internal');
  assert.equal(internal.switchable, false);
  assert.equal(internal.switchReason, 'plugin-internal');
  const pluginTop = doc.nodes.find((row) => row.id === 'demo');
  assert.equal(pluginTop.switchable, true);
});

test('PATCH 校验：合法补丁归一化，未知/越界/不可关节点整批拒绝', () => {
  const doc = promptTreeDocument({ nodes: fixture().list(), config });
  const patch = validatePromptPatch({
    totalWarn: 18000,
    autoFold: false,
    refreshWakes: 20,
    personaInjectChars: 9000,
    changes: [{ id: 'notice.backfill', enabled: false }],
  }, doc);
  assert.deepEqual(patch, {
    totalWarn: 18000,
    autoFold: false,
    refreshWakes: 20,
    personaInjectChars: 9000,
    changes: [{ id: 'notice.backfill', enabled: false }],
  });
  assert.throws(() => validatePromptPatch({ nope: 1 }, doc), /未知字段/);
  assert.throws(() => validatePromptPatch({ totalWarn: 10 }, doc), /1000/);
  assert.throws(() => validatePromptPatch({ changes: [{ id: 'identity', enabled: false }] }, doc), /不可启停/);
  assert.throws(() => validatePromptPatch({ changes: [{ id: 'notice', enabled: false, enabld: true }] }, doc), /未知字段/);
  assert.throws(() => validatePromptPatch({ changes: [{ id: 'demo.internal', enabled: false }] }, doc), /不可启停/);
  assert.throws(() => validatePromptPatch({ changes: [{ id: 'missing', enabled: false }] }, doc), /未知节点/);
  assert.throws(() => validatePromptPatch({ changes: [{ id: 'notice.backfill', enabled: 'no' }] }, doc), /布尔/);
});

test('续谈时可补齐核心规则，在途追加只选择已声明的档案', () => {
  const r = fixture();
  r.register({ id:'persona', render:() => '卡' });
  r.register({ id:'style', render:() => '规则' });
  r.register({ id:'notice.continuity', parent:'notice', when:{profiles:['continuity']}, render:() => '追加' });
  const {nodes} = promptTreeDocument({nodes:r.list(), config});
  const node = id => nodes.find(n => n.id === id);
  assert.deepEqual(node('persona').paths, ['wake','continuity']);
  assert.deepEqual(node('style').channels, ['message','system']);
  assert.deepEqual(node('notice.continuity').paths, ['continuity','midturn']);
  assert.deepEqual(node('demo').channels, ['message']);
});
