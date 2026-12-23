import test from 'node:test';
import assert from 'node:assert/strict';

import { CORE_NODES, CORE_NODE_IDS } from '../src/runtime/prompt-core-nodes.mjs';
import { PROMPT_ANCHORS } from '../src/runtime/prompt-vocab.mjs';

const byId = new Map(CORE_NODES.map((node) => [node.id, node]));

test('核心节点与三项可按请求提供的正文', () => {
  assert.equal(new Set(CORE_NODE_IDS).size, CORE_NODES.length);
  assert.deepEqual(CORE_NODES.filter(n => n.requestSystem).map(n => n.id).sort(), ['mechanics','persona','style']);
});

test('核心目录：父节点存在且不跨来源；顶层只占锚点名或 people/actions', () => {
  for (const node of CORE_NODES) {
    if (node.parent === null) {
      assert.ok(PROMPT_ANCHORS.includes(node.id) || node.id === 'actions', node.id);
      continue;
    }
    assert.ok(byId.has(node.parent) || PROMPT_ANCHORS.includes(node.parent), `${node.id} 的父 ${node.parent}`);
    assert.notEqual(node.parent, node.id);
  }
});

test('核心目录：各组与子节点顺序', () => {
  const children = (parent) => CORE_NODES.filter((node) => node.parent === parent).map((node) => node.id);
  assert.deepEqual(children('notice'), [
    'notice.backfill', 'notice.token-notice', 'notice.continuity',
    'notice.relay', 'notice.scheduled', 'notice.scheduling',
  ]);
  assert.deepEqual(children('identity'), [
    'identity.role', 'identity.who', 'identity.session-token', 'identity.initial-prompt',
  ]);
  assert.deepEqual(children('actions'), ['actions.turn', 'actions.list', 'actions.outbox']);
  assert.equal(children('situation').length, 5);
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
  assert.equal(byId.get('situation.sticker-nudge').fold, 'full');
  assert.deepEqual(byId.get('resources.stickers').profiles, ['wake', 'continuity']);
  assert.deepEqual(byId.get('situation.sticker-nudge').profiles, ['wake', 'continuity']);
  assert.equal(byId.get('persona').fold, 'custom');
  assert.equal(byId.get('snapshot.messages').order, 900);
  assert.equal(byId.get('snapshot.media').order, 1000);
  assert.equal(byId.get('persona').parent, null);
});

test('核心目录：能力边界、动作及各动作子节点均可切换，档案合法', () => {
  for (const id of ['safety', 'actions', 'actions.turn', 'actions.list', 'actions.outbox']) {
    assert.equal(Boolean(byId.get(id).required), false, id);
  }
  for (const node of CORE_NODES) {
    for (const profile of node.profiles) assert.ok(['wake', 'continuity', 'context'].includes(profile), `${node.id}:${profile}`);
  }
  assert.equal(byId.get('situation.now').profiles[0], 'context');
  assert.equal(byId.get('notice.continuity').profiles[0], 'continuity');
});
