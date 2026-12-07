import test from 'node:test';
import assert from 'node:assert/strict';

import { CORE_NODES, CORE_NODE_IDS } from '../src/runtime/prompt-core-nodes.mjs';
import { PROMPT_ANCHORS } from '../src/runtime/prompt-vocab.mjs';

const byId = new Map(CORE_NODES.map((node) => [node.id, node]));

test('核心目录：28 个节点、id 唯一、无 core- 旧 id', () => {
  assert.equal(CORE_NODES.length, 28);
  assert.equal(new Set(CORE_NODE_IDS).size, 28);
  assert.equal(CORE_NODES.some((node) => node.id.startsWith('core-')), false);
});

test('核心目录：父节点存在且不跨来源；顶层只占锚点名或 people/actions', () => {
  for (const node of CORE_NODES) {
    if (node.parent === null) {
      assert.ok(PROMPT_ANCHORS.includes(node.id) || node.id === 'people' || node.id === 'actions', node.id);
      continue;
    }
    assert.ok(byId.has(node.parent) || PROMPT_ANCHORS.includes(node.parent), `${node.id} 的父 ${node.parent}`);
    assert.notEqual(node.parent, node.id);
  }
});

test('核心目录：notice/identity 五组、situation 六节点、actions 三节点', () => {
  const children = (parent) => CORE_NODES.filter((node) => node.parent === parent).map((node) => node.id);
  assert.deepEqual(children('notice'), [
    'notice.backfill', 'notice.token-notice', 'notice.persona-refresh', 'notice.continuity',
    'notice.relay', 'notice.scheduled', 'notice.scheduling',
  ]);
  assert.deepEqual(children('identity'), [
    'identity.role', 'identity.who', 'identity.session-token', 'identity.initial-prompt',
  ]);
  assert.deepEqual(children('actions'), ['actions.turn', 'actions.list', 'actions.outbox']);
  assert.equal(children('situation').length, 6);
});

test('核心目录：order 与锚点位次一致；同父同 order 只在档案互斥时允许', () => {
  const seen = new Map();
  for (const node of CORE_NODES) {
    if (node.parent === null) continue; // 顶层位次由锚点决定，order 被忽略
    const key = `${node.parent}:${node.order}`;
    if (seen.has(key)) {
      const other = byId.get(seen.get(key));
      const overlap = node.profiles.some((profile) => other.profiles.includes(profile));
      assert.equal(overlap, false, `${key} 的 ${node.id} 与 ${other.id} 档案重叠`);
    }
    seen.set(key, node.id);
  }
  assert.equal(byId.get('actions.turn').order, 90);
  assert.equal(byId.get('actions.list').order, 95);
  assert.equal(byId.get('snapshot.messages').order, 900);
  assert.equal(byId.get('snapshot.media').order, 1000);
});

test('核心目录：快照/表情包/人格三处拆分与投递策略', () => {
  assert.equal(byId.get('resources.stickers').fold, 'auto');
  assert.equal(byId.get('resources.sticker-hint').fold, 'full');
  assert.deepEqual(byId.get('resources.stickers').profiles, ['wake', 'continuity']);
  assert.deepEqual(byId.get('resources.sticker-hint').profiles, ['wake', 'continuity']);
  assert.equal(byId.get('notice.persona-refresh').fold, 'custom');
  assert.equal(byId.get('snapshot.messages').order, 900);
  assert.equal(byId.get('snapshot.media').order, 1000);
  assert.equal(byId.get('people').parent, null);
  assert.equal(byId.get('persona'), undefined);
});

test('核心目录：required 只有 safety 与 actions；档案合法', () => {
  const required = CORE_NODES.filter((node) => node.required).map((node) => node.id);
  assert.deepEqual(required.sort(), ['actions', 'safety']);
  for (const node of CORE_NODES) {
    for (const profile of node.profiles) assert.ok(['wake', 'continuity', 'context'].includes(profile), `${node.id}:${profile}`);
  }
  assert.equal(byId.get('situation.now').profiles[0], 'context');
  assert.equal(byId.get('notice.continuity').profiles[0], 'continuity');
});
