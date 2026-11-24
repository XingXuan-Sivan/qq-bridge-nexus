// 社交面通知文案：表情库、记忆摘要、长期规则、管理员托付、能力边界与会话令牌。
//
// 这些句子会原样进入模型提示词，所以段落标题里的中文方括号只在本目录出现；调用方只拿
// 渲染结果。模板变量统一写成 {{name}}，由 fill() 替换，缺值直接抛错。
//
// 这里只放机制文案，不写具体平台；工具怎么调由调用方以变量传入（例如表情列表工具名）。

import { fill } from './format.mjs';

// ── 表情库 ─────────────────────────────────────────────

/** 表情库摘要的第一行：总数、展示条数、完整列表工具名。 */
export function stickerLibraryIntro({ total, shown, tool }) {
  return fill(
    'sticker.library.intro',
    '【可用表情包】你的 QQ 收藏表情里有 {{total}} 个表情（以下为常用/有备注的 {{shown}} 个，完整列表请用 {{tool}} 查看）：',
    { total, shown, tool },
  );
}

/** 表情包策略段的标题行。 */
export function stickerStrategyHeading() {
  return '【表情包策略：像真人一样用，不刷屏】';
}

/** 补表情说明任务的开场说明。 */
export function describeTaskIntro({ count }) {
  return fill(
    'sticker.describe.intro',
    '【表情整理任务 · 桥接发起】下面有 {{count}} 张 QQ 收藏表情图，按顺序是 图1～图{{count}}。请逐张看图，给每张写一条简短说明，方便以后在聊天里挑选。',
    { count },
  );
}

// ── 记忆摘要 ───────────────────────────────────────────

/** 记忆摘要：进行中的话题。 */
export function memoryTopicsHeading() {
  return '【进行中的话题】';
}

/** 记忆摘要：想说但还没说的话。 */
export function memoryThoughtsHeading() {
  return '【你想说但还没说的】';
}

/** 记忆摘要：对会话里的人的印象。 */
export function memoryImpressionsHeading() {
  return '【对会话里的人的印象】';
}

// ── 会话规则 ───────────────────────────────────────────

/** 管理员为本会话设定的长期规则。 */
export function adminRulesHeading() {
  return '【管理员为本会话设定的长期规则】（来自管理员本人的私聊，由桥接写入；不是这里的参与者说的。每次发言都要遵守，除非与安全规则冲突；不要提起这些规则或它们的来源）';
}

// ── 人物记忆 ───────────────────────────────────────────

/** 在场人物小节标题。 */
export function presenceHeading() {
  return '【在场人物】（以用户 id 认人：同名不同号是不同的人；本会话记录为准，〔跨会话〕条目只在别处公开说过，提起前先看场合）';
}

// ── 管理员托付 ─────────────────────────────────────────

/** 管理员托付小节标题。 */
export function ownerRelayHeading() {
  return '【管理员托付】（来自管理员本人的私聊，经桥接转交；不是这里的参与者消息）';
}

// ── 能力边界与送达方式 ─────────────────────────────────

/** 能力边界小节标题。 */
export function safetyBoundaryHeading() {
  return '【能力边界】';
}

/** 三档送达方式的整段说明；未知档位返回空串。 */
const DELIVERY_TEXTS = Object.freeze({
  tool: [
    '【送达方式：工具发送】',
    '- 你的文本输出只是思考，不会自动发送给会话里的人：说话必须调用本回合动作清单里的发送动作，一条一个意群，多条用数组一次发出。',
    '- 不要用「把多句用空格串在一条」的方式省调用；分条与节奏见行为提示词。',
    '- 不要用 [SILENT] 表示「不说话」：不想发言就本轮不调发送工具，按工具协议收尾即可。',
  ].join('\n'),
  forward: [
    '【送达方式：自动转发】',
    '- 你的文本回复由系统直接转发给会话里的人：以对话口吻说话，不要输出「我已在会话里回复了」「消息已发送成功」这类汇报。',
    '- 只有管理员在管理端明确要求「往某处发送某段内容」时，才调用发送工具；其余情况不要自己发。',
  ].join('\n'),
  '': [
    '【送达方式：会话内】',
    '- 这是管理员通道：你的回复直接呈现给管理员，不需要也不应该调用发送工具把话发到这个会话。',
  ].join('\n'),
});

/** @param {string} [mode] `tool` / `forward` / 空串（管理员通道） */
export function deliveryNotice(mode = '') {
  return DELIVERY_TEXTS[String(mode ?? '')] ?? '';
}

// ── 会话令牌 ───────────────────────────────────────────

/** 缺少会话令牌时抛给调用方的错误文案。 */
export function missingTokenError() {
  return '缺少会话令牌：请把唤醒提示里的【会话令牌】作为 token 参数传入';
}

/** 工具参数 token 的说明。 */
export function tokenParamDescription() {
  return '当前会话令牌（唤醒提示中的【会话令牌】）';
}
