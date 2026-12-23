// 插件事件契约：封套形状、身份稳定性、段投影、投递回执。
//
// 这些断言是插件作者能依赖的全部：类型闭集、字段白名单、只读、以及「同一条消息
// 在实时与补收里是同一个 eventId」。任何一条不成立，外部接入方就得自己造观测 id。
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ENVELOPE_VERSION,
  EVENT_TYPES,
  buildConnectionEvent,
  buildMemberEvent,
  buildMessageDelivery,
  buildMessageReceived,
  projectSegments,
} from '../src/plugins/event-envelope.mjs';

const ADDRESS = { platform: 'qq', account: 'main', conversation: { type: 'group', id: '123456' } };

test('事件类型是冻结闭集', () => {
  assert.equal(Object.isFrozen(EVENT_TYPES), true);
  assert.deepEqual(
    [...EVENT_TYPES].sort(),
    ['connection.closed', 'connection.opened', 'member.joined', 'member.left', 'member.updated', 'message.delivery', 'message.received'],
  );
  assert.equal(ENVELOPE_VERSION, 1);
});

test('封套深冻结，观察者拿不到可写引用', () => {
  const env = buildMessageReceived({
    address: ADDRESS,
    sessionKey: 'qq@main:group:123456',
    messageId: '9001',
    source: 'live',
    occurredAt: 1000,
    author: { id: '7', name: '星苒', role: 'member' },
    text: '你好',
    segments: [{ type: 'text', data: { text: '你好' } }],
  });
  assert.equal(env.version, 1);
  assert.equal(env.type, 'message.received');
  assert.equal(Object.isFrozen(env), true);
  assert.equal(Object.isFrozen(env.data), true);
  assert.equal(Object.isFrozen(env.data.segments), true);
  assert.equal(Object.isFrozen(env.data.segments[0].data), true);
  assert.equal(Object.isFrozen(env.address.conversation), true);
  assert.throws(() => { env.data.text = '被改了'; }, TypeError);
  assert.throws(() => { env.data.segments.push({ type: 'text', data: { text: 'x' } }); }, TypeError);
});

test('同一平台消息在实时与补收里得到同一个 eventId', () => {
  const live = buildMessageReceived({
    address: ADDRESS, sessionKey: 'k', messageId: '9001', source: 'live',
    occurredAt: 1000, author: { id: '7' }, text: 'a', segments: [{ type: 'text', data: { text: 'a' } }],
  });
  const history = buildMessageReceived({
    address: ADDRESS, sessionKey: 'k', messageId: '9001', source: 'history',
    occurredAt: 1000, author: { id: '7' }, text: 'a', segments: [{ type: 'text', data: { text: 'a' } }],
  });
  assert.match(live.eventId, /^evt-[0-9a-f]{16}$/);
  assert.equal(live.eventId, history.eventId);
  assert.equal(live.data.source, 'live');
  assert.equal(history.data.source, 'history');

  // 不同账号的同号会话不能撞身份
  const other = buildMessageReceived({
    address: { platform: 'qq', account: 'alt', conversation: { type: 'group', id: '123456' } },
    sessionKey: 'qq@alt:group:123456', messageId: '9001', source: 'live',
    occurredAt: 1000, author: { id: '7' }, text: 'a', segments: [],
  });
  assert.notEqual(other.eventId, live.eventId);
});

test('没有稳定平台 id 时只给本次观测 id，并显式标记', () => {
  const first = buildMessageReceived({
    address: ADDRESS, sessionKey: 'k', messageId: '', source: 'live', author: { id: '7' }, text: 'x', segments: [],
  });
  const second = buildMessageReceived({
    address: ADDRESS, sessionKey: 'k', messageId: '', source: 'live', author: { id: '7' }, text: 'x', segments: [],
  });
  assert.match(first.eventId, /^obs-\d+$/);
  assert.notEqual(first.eventId, second.eventId);
  assert.equal(first.data.stable, false);
  assert.equal(first.data.messageId, null);
});

test('平台没给时间时 occurredAt 为 null，不用宿主时间冒充', () => {
  const env = buildMessageReceived({
    address: ADDRESS, sessionKey: 'k', messageId: '1', source: 'live',
    occurredAt: null, author: { id: '7' }, text: 'x', segments: [],
  });
  assert.equal(env.data.occurredAt, null);
  assert.match(env.observedAt, /^\d{4}-\d{2}-\d{2}T/);
});

test('段按类型白名单投影：本地路径、地址、凭据一律不出去', () => {
  const segments = projectSegments([
    { type: 'text', data: { text: '看图' } },
    { type: 'image', data: { file: 'D:/secret/a.png', url: 'https://x/y?rkey=token', size: 12 } },
    { type: 'file', data: { name: '报告.pdf', file: 'D:/secret/b.pdf', url: 'https://x/z?k=t' } },
    { type: 'reply', data: { messageId: '42', text: '被引用原文', file: 'D:/x' } },
    { type: 'mention', data: { target: '10001', name: '小王' } },
    { type: 'forward', data: { id: 'f-1', title: '聊天记录' } },
    { type: 'record', data: { file: 'D:/v/silk.amr', duration: 3 } },
  ]);
  assert.deepEqual(segments.map((s) => s.type), ['text', 'image', 'file', 'reply', 'mention', 'forward', 'record']);
  assert.deepEqual(segments[1].data, { size: 12 });
  assert.deepEqual(segments[2].data, { name: '报告.pdf' });
  assert.deepEqual(segments[3].data, { messageId: '42' });
  assert.deepEqual(segments[4].data, { target: '10001' });
  assert.deepEqual(segments[5].data, { id: 'f-1' });
  assert.deepEqual(segments[6].data, { duration: 3 });
});

test('正文被改写后 segments 与 text 说的是同一件事', () => {
  const segments = [
    { type: 'reply', data: { messageId: '42' } },
    { type: 'text', data: { text: '原始正文' } },
    { type: 'image', data: { size: 1 } },
  ];
  const env = buildMessageReceived({
    address: ADDRESS, sessionKey: 'k', messageId: '9', source: 'live',
    occurredAt: 1000, author: { id: '7' }, text: '改写后的正文', segments,
  });
  assert.equal(env.data.text, '改写后的正文');
  assert.deepEqual(env.data.segments[0], { type: 'text', data: { text: '改写后的正文' } });
  assert.equal(env.data.segments.some((s) => s.data?.text === '原始正文'), false);
  assert.deepEqual(env.data.segments.map((s) => s.type), ['text', 'reply', 'image']);
});

test('未改写时保留原段顺序', () => {
  const segments = [
    { type: 'reply', data: { messageId: '42' } },
    { type: 'text', data: { text: '原文' } },
  ];
  const env = buildMessageReceived({
    address: ADDRESS, sessionKey: 'k', messageId: '9', source: 'live',
    occurredAt: 1000, author: { id: '7' }, text: '原文', segments,
  });
  assert.deepEqual(env.data.segments.map((s) => s.type), ['reply', 'text']);
});

test('投递回执三态与 attemptId', () => {
  const ok = buildMessageDelivery({
    address: ADDRESS, sessionKey: 'k', attemptId: 'att-1', origin: 'reply',
    status: 'accepted', messageId: '777', segments: [{ type: 'text', data: { text: 'hi' } }],
  });
  assert.equal(ok.type, 'message.delivery');
  assert.equal(ok.data.status, 'accepted');
  assert.equal(ok.data.messageId, '777');
  assert.equal(ok.data.origin, 'reply');
  assert.match(ok.eventId, /^evt-[0-9a-f]{16}$/);

  const unknown = buildMessageDelivery({
    address: ADDRESS, sessionKey: 'k', attemptId: 'att-2', origin: 'notice', status: 'unknown',
    error: { code: 'outbound_timeout', message: '超时' },
  });
  assert.equal(unknown.data.status, 'unknown');
  assert.equal(unknown.data.error.code, 'outbound_timeout');
  assert.equal(unknown.data.messageId, null);
  assert.deepEqual(unknown.data.segments, []);
  assert.notEqual(ok.eventId, unknown.eventId);
});

test('成员与连接事件共用同一外层结构', () => {
  const member = buildMemberEvent({
    type: 'member.joined',
    address: ADDRESS,
    sessionKey: 'qq@main:group:123456',
    member: { id: '10001', name: '小王', card: '小王' },
    actor: { id: '10001' },
  });
  assert.equal(member.version, 1);
  assert.deepEqual(member.data.member, { id: '10001', name: '小王', card: '小王' });
  assert.deepEqual(member.data.actor, { id: '10001' });

  const conn = buildConnectionEvent({ type: 'connection.opened', platform: 'qq', account: 'main' });
  assert.equal(conn.sessionKey, null);
  assert.deepEqual(conn.address.conversation, null);
  assert.equal(conn.data.reason, null);
});

test('未知事件类型直接报错，不做前缀通配', () => {
  assert.throws(() => buildConnectionEvent({ type: 'session.connected', platform: 'qq' }), /未知事件类型/);
  assert.throws(() => buildMemberEvent({ type: 'member.kicked', address: ADDRESS, member: { id: '1' } }), /未知事件类型/);
});

test('需要稳定身份的事件缺会话时报错，而不是解引用崩溃', () => {
  const noConversation = { platform: 'qq', account: 'main' };
  assert.throws(() => buildMessageReceived({ address: noConversation, messageId: '1', text: 'x' }), /需要会话/);
  assert.throws(
    () => buildMemberEvent({ type: 'member.joined', address: noConversation, identity: 'g1:1', member: { id: '1' } }),
    /需要会话/,
  );
  // 没有稳定身份时只给观测序号，不需要会话地址
  assert.match(buildMessageReceived({ address: noConversation, text: 'x' }).eventId, /^obs-\d+$/);
});

test('投递回执的字段就是插件能看到的那几个', () => {
  const env = buildMessageDelivery({ address: ADDRESS, attemptId: 'att-1', status: 'accepted' });
  assert.deepEqual(
    Object.keys(env.data).sort(),
    ['attemptId', 'error', 'messageId', 'origin', 'segments', 'status'],
  );
});
