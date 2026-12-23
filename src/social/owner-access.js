// 管理员私聊的跨会话只读能力（默认关闭，开关是 admin 组的 owner_peek_group 动作）：
//   只读查看白名单会话的最近消息（admin（op=owner_peek_group））。
//
// 不改变的边界：
//   · 只有管理员本人私聊（private:<ownerId>）的令牌能用；目标只能是当前模式允许范围（白名单）内的会话；
//   · 只读：查看不会标记目标会话的已读进度，也不能代目标会话发言——在会话里说话仍然走托付（admin（op=ask_group_session））；
//   · 每次查看都记审计。
//
// 本模块只放纯逻辑（校验、只读视图），桥接负责接线。

import { key } from '../session/key.mjs';

/** 查看时最多返回多少条最近消息。 */
export const PEEK_MAX = 50;

/**
 * 校验跨会话请求的发起方与目标。
 * @returns {{ok:true, targetKey:string} | {ok:false, status:number, error:string}}
 */
export function validateOwnerConversationAccess({ fromKey, tokenOk, isOwnerPrivateKey, isTargetAllowed, enabled, targetConversationId }) {
  if (!tokenOk) return { ok: false, status: 403, error: 'agent token 无效或缺失' };
  if (!enabled) return { ok: false, status: 403, error: '工具未启用：管理员跨会话只读查看（socialV2.tools.ownerGroupAccess）' };
  if (!isOwnerPrivateKey(fromKey)) return { ok: false, status: 403, error: '只有管理员本人的私聊会话可以查看其它会话' };
  const cid = String(targetConversationId ?? '').trim();
  // 目标 id 的形态仍是平台地址（QQ 群号）；换成别的平台时这一层随适配器一起改。
  if (!/^[1-9]\d{0,11}$/.test(cid)) return { ok: false, status: 400, error: 'targetConversationId 必须是会话 id（数字）' };
  const targetKey = key('group', cid);
  if (!isTargetAllowed(targetKey)) return { ok: false, status: 403, error: '目标会话不在白名单（或当前模式允许范围）内' };
  return { ok: true, targetKey };
}

/** 给管理员私聊会话看的只读视图。只挑需要的字段，不带令牌等内部状态。 */
export function peekView(st, { limit = 20, peekMax = PEEK_MAX } = {}) {
  const n = Math.min(peekMax, Math.max(1, Number(limit) || 20));
  const msgs = (Array.isArray(st?.recentMessages) ? st.recentMessages : []).slice(-n).map((m) => ({
    time: m?.time ? new Date(m.time).toISOString() : null,
    sender: m?.isSelf ? '（我）' : String(m?.sender ?? m?.userId ?? ''),
    userId: m?.userId != null ? String(m.userId) : null,
    text: String(m?.plain ?? m?.text ?? ''),
    hasMedia: !!m?.hasMedia,
  }));
  return { messages: msgs };
}
