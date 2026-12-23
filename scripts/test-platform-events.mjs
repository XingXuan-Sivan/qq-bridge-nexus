// 平台通知归一（src/platforms/events.mjs）。
// 只测纯映射：不配置平台 key、不碰桥接状态。
import assert from 'node:assert/strict';
import test from 'node:test';

import { connectionEventOfStatus, memberEventOfNotice } from '../src/platforms/events.mjs';

const ADDRESS = { platform: 'qq', account: '', conversation: { type: 'group', id: '123456789' } };

const base = {
  kind: 'notice',
  platform: 'qq',
  account: '',
  time: 1760000000000,
  conversation: { type: 'group', id: '123456789' },
  notice: { type: 'member.join', target: { id: '10001' }, detail: { selfInvolved: false } },
};

test('成员通知：入群/退群/改名片映射成成员事件封套', () => {
  const joined = memberEventOfNotice(base, { address: ADDRESS, sessionKey: 'qq:group:123456789' });
  assert.equal(joined.type, 'member.joined');
  assert.equal(joined.sessionKey, 'qq:group:123456789');
  assert.equal(joined.address.platform, 'qq');
  assert.equal(joined.observedAt, new Date(1760000000000).toISOString());
  assert.deepEqual(joined.data.member, { id: '10001', name: '', card: '' });
  assert.match(joined.eventId, /^evt-/, '入群 id 能跨重放对齐');

  const left = memberEventOfNotice({ ...base, notice: { ...base.notice, type: 'member.leave' } }, {
    address: ADDRESS, sessionKey: 'qq:group:123456789',
  });
  assert.equal(left.type, 'member.left');

  const card = memberEventOfNotice({
    ...base,
    actor: { id: '90001', name: '管理员' },
    notice: { ...base.notice, type: 'member.card', detail: { cardNew: '新名片' } },
  }, { address: ADDRESS, sessionKey: 'qq:group:123456789' });
  assert.equal(card.type, 'member.updated');
  assert.equal(card.data.member.card, '新名片');
  assert.equal(card.data.member.name, '新名片');
  assert.deepEqual(card.data.actor, { id: '90001' });
  assert.notEqual(card.eventId, joined.eventId, '改名片要带新名片进事件 id');
});

test('非成员通知与缺字段不产生事件', () => {
  const poke = { ...base, notice: { type: 'poke', target: { id: '10001' } } };
  assert.equal(memberEventOfNotice(poke, { address: ADDRESS, sessionKey: 'qq:group:1' }), null);
  assert.equal(memberEventOfNotice(base, {}), null);
  assert.equal(memberEventOfNotice({ ...base, kind: 'message' }, { address: ADDRESS, sessionKey: 'qq:group:1' }), null);
  // 会话地址不全时不猜：拿不到会话就没有可观察的成员事实。
  assert.equal(memberEventOfNotice(base, { address: { platform: 'qq', account: '' }, sessionKey: 'qq:group:1' }), null);
});

test('连接状态映射成无会话的连接封套', () => {
  const opened = connectionEventOfStatus('qq', '10000', 'open', '已连接=true');
  assert.equal(opened.type, 'connection.opened');
  assert.equal(opened.sessionKey, null, '连接事件描述链路，不属于任何会话');
  assert.equal(opened.address.account, '10000');
  assert.deepEqual(opened.data, { reason: '已连接=true' });
  assert.match(opened.eventId, /^obs-/, '连接事件只对本次观测有意义');

  const closed = connectionEventOfStatus('qq', null, 'error', 'network');
  assert.equal(closed.type, 'connection.closed');
  assert.equal(closed.address.account, '');
  assert.deepEqual(closed.data, { reason: 'network' });
  assert.equal(connectionEventOfStatus('qq', null, 'connecting'), null);
  assert.equal(connectionEventOfStatus('', null, 'open'), null);
});
