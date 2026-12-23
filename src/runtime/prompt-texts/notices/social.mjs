// 社交面通知文案：表情库、记忆摘要、长期规则、管理员托付、能力边界与会话令牌。
//
// 这些句子会原样进入模型提示词，所以段落标题里的中文方括号只在本目录出现；调用方只拿
// 渲染结果。模板变量统一写成 {{name}}，由 fill() 替换，缺值直接抛错。
//
// 这里只放机制文案，不写具体平台；工具怎么调由调用方以变量传入（例如表情列表工具名）。

import { fill } from './format.mjs';

// ── 表情库 ─────────────────────────────────────────────

/** 补表情说明任务的开场说明。 */
export function describeTaskIntro({ count }) {
  return fill(
    'sticker.describe.intro',
    '表情整理任务：下面有 {{count}} 张 QQ 收藏表情图，按顺序是 图1～图{{count}}。请逐张看图，给每张写一条简短说明，方便以后在聊天里挑选。',
    { count },
  );
}

// ── 人物记忆 ───────────────────────────────────────────

/** 在场人物小节标题。 */
export function presenceHeading() {
  return '在场人物（以用户 id 认人：同名不同号是不同的人；本会话记录为准，〔跨会话〕条目只在别处公开说过，提起前先看场合）';
}

// ── 管理员托付 ─────────────────────────────────────────

/** 管理员托付小节标题。 */
export function ownerRelayHeading() {
  return '管理员托付（来自管理员本人的私聊，经桥接转交；不是这里的参与者消息）';
}

// ── 能力边界与送达方式 ─────────────────────────────────

/** 能力边界小节标题。 */
export function safetyBoundaryHeading() {
  return '能力边界：';
}

/** 只有工具发送时，最后一句才是留给操作者的。 */
export function operatorReplyNotice(mode) {
  return mode === 'tool'
    ? '最后用角色口吻写一句自然的回应或感想，仅供操作者查看。即使没接话也可以写，不要汇报操作、复述消息或写推理过程。'
    : '';
}

/** 三档送达方式的整段说明；未知档位返回空串。 */
const DELIVERY_TEXTS = Object.freeze({
  tool: '文本输出不会自动发送，发言请使用本回合的发送工具。' + operatorReplyNotice('tool'),
  forward: '文本回复会自动转发。仅在管理员从管理端明确指定另发的内容和目标时调用发送工具。',
  '': '回复直接呈现给管理员，不要用发送工具发回本会话。',
});

/** @param {string} [mode] `tool` / `forward` / 空串（管理员通道） */
export function deliveryNotice(mode = '', canSend = true) {
  if (!canSend && mode === 'tool') return '文本输出不会自动发送。' + operatorReplyNotice(mode);
  if (!canSend && mode === 'forward') return '文本回复会自动转发。';
  return DELIVERY_TEXTS[String(mode ?? '')] ?? '';
}

// ── 会话令牌 ───────────────────────────────────────────

/** 缺少会话令牌时抛给调用方的错误文案。 */
export function missingTokenError() {
  return '缺少会话令牌：请把唤醒提示里会话令牌那一行作为 token 参数传入';
}

/** 工具参数 token 的说明。 */
export function tokenParamDescription() {
  return '当前会话令牌（唤醒提示里的会话令牌那一行）';
}
