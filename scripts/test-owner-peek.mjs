// 管理员私聊跨会话只读：只有 owner 私聊能用、只读视图只带消息（规则与记忆已随记忆进插件）。
import assert from 'node:assert/strict';
import './fixtures/session-grammar.mjs';
import { validateOwnerConversationAccess, peekView, PEEK_MAX } from '../src/social/owner-access.js';

const base = {
  fromKey: 'private:100000',
  tokenOk: true,
  isOwnerPrivateKey: (k) => k === 'private:100000',
  isTargetAllowed: (k) => k.endsWith(':group:1047096216'),
  enabled: true,
  targetConversationId: '1047096216',
};

// ① 没带令牌
assert.equal(validateOwnerConversationAccess({ ...base, tokenOk: false }).status, 403);

// ② 未启用：错误里点名开关，便于按提示去开
const disabled = validateOwnerConversationAccess({ ...base, enabled: false });
assert.equal(disabled.status, 403);
assert.match(disabled.error, /ownerGroupAccess/);

// ③ 只有管理员本人的私聊能用
const notOwner = validateOwnerConversationAccess({ ...base, fromKey: 'group:1047096216' });
assert.equal(notOwner.status, 403);
assert.match(notOwner.error, /管理员本人/);

// ④ 目标 id 必须是会话 id（数字、不以 0 开头）
assert.equal(validateOwnerConversationAccess({ ...base, targetConversationId: 'abc' }).status, 400);
assert.equal(validateOwnerConversationAccess({ ...base, targetConversationId: '0123456' }).status, 400);
assert.equal(validateOwnerConversationAccess({ ...base, targetConversationId: '' }).status, 400);

// ⑤ 目标必须在当前模式允许范围（白名单）内
const outside = validateOwnerConversationAccess({ ...base, isTargetAllowed: () => false });
assert.equal(outside.status, 403);
assert.match(outside.error, /白名单/);

// ⑥ 通过时给回标准会话键
const ok = validateOwnerConversationAccess(base);
assert.equal(ok.ok, true);
assert.ok(ok.targetKey.endsWith(':group:1047096216'), '返回标准会话键');

// ⑦ 只读视图：只有消息，没有规则与记忆字段
const view = peekView({
  recentMessages: Array.from({ length: 30 }, (_, i) => ({ time: 1700000000000 + i, sender: '群友', userId: '1', text: `m${i}` })),
  ownerRules: [{ id: 1, text: '旧规则' }],
}, { limit: 5 });
assert.equal(view.messages.length, 5, 'limit 生效');
assert.equal(view.messages[0].text, 'm25', '取最近 N 条');
assert.equal('rules' in view, false, '规则已随记忆进插件，只读视图不再带规则');
assert.equal('memory' in view, false, '记忆不再由核心注入');
assert.equal(peekView({ recentMessages: [] }).messages.length, 0);
assert.equal(peekView({}).messages.length, 0);
assert.equal(PEEK_MAX, 50);

console.log('ok: owner-peek');
