// 平台通知归一（docs/design/PEOPLE_PLUGIN_SPEC.md §2.1）。
// 只测纯映射：不配置平台 key、不碰桥接状态。
import assert from 'node:assert/strict';
import test from 'node:test';

import { platformEventOfNotice, sessionEventOfStatus } from '../src/platforms/events.mjs';

const base = {
  kind: 'notice',
  platform: 'qq',
  account: '',
  time: 1760000000000,
  conversation: { type: 'group', id: '123456789' },
  notice: { type: 'member.join', target: { id: '10001' }, detail: { selfInvolved: false } },
};

test('成员事件：入群/退群/改名片映射成通用事件', () => {
  const joined = platformEventOfNotice(base, { platform: 'qq', sessionKey: 'qq:group:123456789' });
  assert.equal(joined.type, 'member.joined');
  assert.equal(joined.platform, 'qq');
  assert.equal(joined.sessionKey, 'qq:group:123456789');
  assert.deepEqual(joined.member, { id: '10001', displayName: '', card: '', role: 'member' });

  const left = platformEventOfNotice({ ...base, notice: { ...base.notice, type: 'member.leave' } }, {
    platform: 'qq', sessionKey: 'qq:group:123456789',
  });
  assert.equal(left.type, 'member.left');

  const card = platformEventOfNotice({
    ...base,
    actor: { id: '90001', name: '管理员' },
    notice: { ...base.notice, type: 'member.card', detail: { cardNew: '新名片' } },
  }, { platform: 'qq', sessionKey: 'qq:group:123456789' });
  assert.equal(card.type, 'member.updated');
  assert.equal(card.member.card, '新名片');
  assert.equal(card.member.displayName, '新名片');
  assert.deepEqual(card.actor, { id: '90001', displayName: '管理员' });
});

test('非成员通知与缺字段不产生事件', () => {
  const poke = { ...base, notice: { type: 'poke', target: { id: '10001' } } };
  assert.equal(platformEventOfNotice(poke, { platform: 'qq', sessionKey: 'qq:group:1' }), null);
  assert.equal(platformEventOfNotice(base, {}), null);
  assert.equal(platformEventOfNotice({ ...base, kind: 'message' }, { platform: 'qq', sessionKey: 'qq:group:1' }), null);
});

test('连接状态映射成无会话的 session 事件', () => {
  const connected = sessionEventOfStatus('qq', '10000', 'open', '已连接=true');
  assert.equal(connected.type, 'session.connected');
  assert.equal(connected.platform, 'qq');
  assert.equal(connected.sessionKey, '');
  assert.equal(connected.account, '10000');
  assert.deepEqual(connected.data, { state: 'open', detail: '已连接=true' });

  const disconnected = sessionEventOfStatus('qq', null, 'error', 'network');
  assert.equal(disconnected.type, 'session.disconnected');
  assert.equal(disconnected.account, null);
  assert.equal(sessionEventOfStatus('qq', null, 'connecting'), null);
  assert.equal(sessionEventOfStatus('', null, 'open'), null);
});
