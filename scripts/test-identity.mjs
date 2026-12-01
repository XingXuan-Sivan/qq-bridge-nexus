// #3 身份投影：who / groupRank 是模型能看到的唯一结论，原始字段只在存储层。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  GROUP_RANK_VALUES, WHO_VALUES, groupRankLabel, groupRankOf, identityOf, whoLabel, whoOf,
} from '../src/session/identity.mjs';
import { compactModelMessage } from '../src/model-view.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUNTIME = path.join(ROOT, 'state', 'session-runtime.json');
const GROUP_KEY = 'qq:group:1134778904';
const GROUP_OWNER_ID = '3311955545';

test('whoOf：自己优先于任何角色，其余按 botRole 落档', () => {
  assert.deepEqual(WHO_VALUES, ['self', 'owner', 'admin', 'member', 'system']);
  assert.equal(whoOf({ isSelf: true, botRole: { role: 'owner' } }), 'self');
  assert.equal(whoOf({ botRole: { role: 'owner' } }), 'owner');
  assert.equal(whoOf({ botRole: 'admin' }), 'admin');
  assert.equal(whoOf({ botRole: { role: 'system' } }), 'system');
  assert.equal(whoOf({ botRole: { role: 'user' } }), 'member');
  assert.equal(whoOf({ botRole: { role: 'nonsense' } }), 'member');
  assert.equal(whoOf({}), 'member');
  assert.equal(whoOf(null), 'member');
});

test('groupRankOf：只认群内角色，未知值不猜', () => {
  assert.deepEqual(GROUP_RANK_VALUES, ['group-owner', 'group-admin', 'group-member']);
  assert.equal(groupRankOf({ groupRole: 'owner' }), 'group-owner');
  assert.equal(groupRankOf({ groupRole: 'admin' }), 'group-admin');
  assert.equal(groupRankOf({ groupRole: 'member' }), 'group-member');
  assert.equal(groupRankOf({ groupRole: 'group-owner' }), 'group-owner');
  assert.equal(groupRankOf({ groupRole: null }), null);
  assert.equal(groupRankOf({ groupRole: '' }), null);
  assert.equal(groupRankOf({ groupRole: 'guest' }), null);
  assert.equal(groupRankOf({}), null);
});

test('identityOf：没有身份事实就不凭空补 member', () => {
  assert.deepEqual(identityOf({ text: 'hi' }), {});
  assert.deepEqual(identityOf({ text: 'hi', isSelf: false }), { who: 'member' });
  assert.deepEqual(identityOf({ text: 'hi', botRole: { role: 'owner' }, groupRole: 'admin' }), { who: 'owner', groupRank: 'group-admin' });
  assert.deepEqual(identityOf({ text: 'hi', groupRole: 'owner' }), { groupRank: 'group-owner' });
  assert.deepEqual(identityOf(null), {});
});

test('人话标签只给人看，取值域外回落成中性词', () => {
  assert.equal(whoLabel('owner'), '主人');
  assert.equal(whoLabel('self'), '我');
  assert.equal(whoLabel('unknown'), '群友');
  assert.equal(groupRankLabel('group-owner'), '群主');
  assert.equal(groupRankLabel('unknown'), '');
});

test('模型视图：原始身份字段被删掉，只留投影结论', () => {
  const compact = compactModelMessage({
    seq: 1, text: 'hi', isSelf: false, isOwner: true, ownerLabel: '主人', isAdmin: true,
    botRole: { role: 'user' }, groupRole: 'owner',
  });
  for (const key of ['isSelf', 'isOwner', 'isAdmin', 'ownerLabel', 'botRole', 'groupRole']) {
    assert.equal(key in compact, false, `${key} 不应出现在模型视图里`);
  }
  assert.equal(compact.who, 'member');
  assert.equal(compact.groupRank, 'group-owner');
});

// 回放依赖本机运行时状态：没有该群的消息就没有可回放的样本，跳过而不是判失败。
const runtimeMessages = (() => {
  try {
    const data = JSON.parse(fs.readFileSync(RUNTIME, 'utf8'));
    return data?.conversations?.[GROUP_KEY]?.recentMessages ?? [];
  } catch {
    return [];
  }
})();

test('真实群消息回放：群主的 groupRole 不等于 botRole', { skip: runtimeMessages.length === 0 ? '本机没有该群的运行时消息，跳过回放' : false }, () => {
  const messages = runtimeMessages;
  assert.ok(messages.length > 0, '运行时状态里应有该群的最近消息');
  const owners = messages.filter((m) => String(m.groupRole ?? '') === 'owner');
  assert.ok(owners.length > 0, '该群应留有群主发言');
  for (const m of owners) {
    const compact = compactModelMessage(m);
    assert.equal(compact.groupRank, 'group-owner');
    // 群主不是主人：botRole 没说是 owner，就必须投影成 member。
    if (m.botRole?.role !== 'owner' && m.isSelf !== true) assert.equal(compact.who, 'member');
  }
  const self = messages.find((m) => m.isSelf === true);
  if (self) assert.equal(compactModelMessage(self).who, 'self');
});