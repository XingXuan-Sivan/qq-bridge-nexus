// 管理员私聊的跨会话能力（默认关闭，开关 socialV2.tools.ownerGroupAccess）：
//   ① 只读查看白名单会话：最近消息 + 该会话的记忆摘要 + 长期规则（admin（op=owner_peek_group））；
//   ② 给会话设长期规则（admin（op=owner_group_rule））：由**桥接**写进目标会话的记忆（ownerRules 字段），
//      每次唤醒目标会话时注入，会话自己的记忆工具改不动、清不掉。
//
// 不改变的边界：
//   · 只有管理员本人私聊（private:<ownerId>）的令牌能用；目标只能是当前模式允许范围（白名单）内的会话；
//   · 只读：查看不会标记目标会话的已读进度，也不能代目标会话发言 —— 在会话里说话仍然走托付（admin（op=ask_group_session））；
//   · 规则是「说话习惯」类的长期约束，不能改模式、权限或任何安全设置（那些只能走管理通道命令）；
//   · 每次查看、增删规则都记审计。
//
// 本模块只放纯逻辑（校验、规则增删、提示词文案、只读视图），桥接负责接线。
//
// 词汇：容器词用「会话」（conversation）；工具名 `admin（op=owner_group_rule）` / `admin（op=owner_peek_group）`
// 与开关 `ownerGroupAccess` 是 0.1.x 的公开面，保持不变。

import { key } from '../session/key.mjs';
import { adminRulesHeading } from '../runtime/prompt-texts/notices/social.mjs';

export const CONVERSATION_RULE_LIMITS = Object.freeze({
  maxRules: 10,   // 每个会话最多几条长期规则
  maxChars: 200,  // 每条规则最长字数
  peekMax: 50,    // 查看时最多返回多少条最近消息
});

/**
 * 校验跨会话请求的发起方与目标。
 * @returns {{ok:true, targetKey:string} | {ok:false, status:number, error:string}}
 */
export function validateOwnerConversationAccess({ fromKey, tokenOk, isOwnerPrivateKey, isTargetAllowed, enabled, targetConversationId }) {
  if (!tokenOk) return { ok: false, status: 403, error: 'agent token 无效或缺失' };
  if (!enabled) return { ok: false, status: 403, error: '工具未启用：管理员跨会话查看/会话规则（socialV2.tools.ownerGroupAccess）' };
  if (!isOwnerPrivateKey(fromKey)) return { ok: false, status: 403, error: '只有管理员本人的私聊会话可以查看其它会话或设定会话规则' };
  const cid = String(targetConversationId ?? '').trim();
  // 目标 id 的形态仍是平台地址（QQ 群号）；换成别的平台时这一层随适配器一起改。
  if (!/^[1-9]\d{0,11}$/.test(cid)) return { ok: false, status: 400, error: 'targetConversationId 必须是会话 id（数字）' };
  const targetKey = key('group', cid);
  if (!isTargetAllowed(targetKey)) return { ok: false, status: 403, error: '目标会话不在白名单（或当前模式允许范围）内' };
  return { ok: true, targetKey };
}

/** 从持久化数据恢复规则列表：丢掉坏条目，按 id 去重，限制条数。 */
export function normalizeRules(raw, { maxRules = CONVERSATION_RULE_LIMITS.maxRules, maxChars = CONVERSATION_RULE_LIMITS.maxChars } = {}) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const r of raw) {
    const id = Number(r?.id);
    const text = String(r?.text ?? '').trim();
    if (!Number.isInteger(id) || id <= 0 || !text || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, text: text.slice(0, maxChars), at: Number(r?.at) || 0 });
  }
  return out.slice(-maxRules);
}

/** 新增一条规则。相同文字不重复添加。返回 { rules, rule, duplicate } 或 { error }。 */
export function addRule(rules, text, { now = Date.now(), maxRules = CONVERSATION_RULE_LIMITS.maxRules, maxChars = CONVERSATION_RULE_LIMITS.maxChars } = {}) {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!t) return { error: '规则内容不能为空' };
  if (t.length > maxChars) return { error: `规则不能超过 ${maxChars} 字` };
  const list = normalizeRules(rules, { maxRules, maxChars });
  const dup = list.find((r) => r.text === t);
  if (dup) return { rules: list, rule: dup, duplicate: true };
  if (list.length >= maxRules) return { error: `这个会话的长期规则已达上限（${maxRules} 条），请先删掉不用的` };
  const rule = { id: list.reduce((m, r) => Math.max(m, r.id), 0) + 1, text: t, at: now };
  return { rules: [...list, rule], rule, duplicate: false };
}

/** 删除一条规则。返回 { rules, removed } 或 { error }。 */
export function removeRule(rules, ruleId) {
  const id = Number(ruleId);
  const list = normalizeRules(rules);
  const removed = list.find((r) => r.id === id);
  if (!removed) return { error: `没有编号为 ${ruleId} 的规则` };
  return { rules: list.filter((r) => r.id !== id), removed };
}

/** 注入给目标会话的提示词片段（放在记忆摘要最前面）。 */
export function rulesPromptBlock(rules) {
  const list = normalizeRules(rules);
  if (!list.length) return '';
  return [
    adminRulesHeading(),
    ...list.map((r) => `${r.id}. ${r.text}`),
  ].join('\n');
}

/** 给管理员私聊会话看的只读视图。只挑需要的字段，不带令牌等内部状态。 */
export function peekView(st, { limit = 20, peekMax = CONVERSATION_RULE_LIMITS.peekMax, memoryText = '' } = {}) {
  const n = Math.min(peekMax, Math.max(1, Number(limit) || 20));
  const msgs = (Array.isArray(st?.recentMessages) ? st.recentMessages : []).slice(-n).map((m) => ({
    time: m?.time ? new Date(m.time).toISOString() : null,
    sender: m?.isSelf ? '（我）' : String(m?.sender ?? m?.userId ?? ''),
    userId: m?.userId != null ? String(m.userId) : null,
    text: String(m?.plain ?? m?.text ?? ''),
    hasMedia: !!m?.hasMedia,
  }));
  return { messages: msgs, memory: memoryText, rules: normalizeRules(st?.ownerRules) };
}

/** 返回给私聊会话（模型）的规则操作结果文案。 */
export function conversationRuleResultText(targetKey, action, rule) {
  if (action === 'add') return `已给 ${targetKey} 设定长期规则 #${rule.id}：「${rule.text}」。之后该会话每次被唤醒都会看到它。`;
  if (action === 'remove') return `已删除 ${targetKey} 的长期规则 #${rule.id}：「${rule.text}」。`;
  return '';
}

/** 私聊通知管理员的文案。 */
export function conversationRuleNoticeText(targetKey, action, rule) {
  return action === 'add'
    ? `📌 已给 ${targetKey} 设定长期规则 #${rule.id}：「${rule.text}」`
    : `🗑 已删除 ${targetKey} 的长期规则 #${rule.id}：「${rule.text}」`;
}
