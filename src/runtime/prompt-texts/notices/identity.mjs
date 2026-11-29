// 身份与状态通知里「给模型看的一句话」集中在这里。
//
// 这些文案会进唤醒提示词，或成为工具参数的说明；调用方只传值，不再各自拼字符串。
// 工具短语（例如查黑话的那个动作）由调用方作为变量传入：本目录属于机制文本，
// 闸门不允许出现工具参数语法，也不该教模型怎么调工具。
//
// 变量名必须小写开头（fill 的匹配规则）；缺值会直接抛错，不落成空白。

import { fill } from './format.mjs';

/** 工具 schema 里 token 参数的说明。 */
export const TOKEN_FIELD_HINT = '会话令牌（见唤醒提示里的令牌行）';

/** 令牌抄错时返回给 AI 的拒绝理由（不含正确令牌）。 */
export function nearTokenErrorText(dist) {
  return fill(
    'identity.nearTokenError',
    '未授权：会话令牌抄错了（和本会话的令牌有 {{dist}} 位不一样）。请从最新一条唤醒提示的【会话令牌】逐字复制，不要沿用之前对话里写过的令牌。',
    { dist },
  );
}

/** 下一次唤醒最前面的提醒：桥接刚给这个会话换过新令牌。 */
export function tokenNoticeRotatedText() {
  return fill(
    'identity.tokenNoticeRotated',
    '【令牌提醒 · 桥接提供】你之前调用工具时用的会话令牌抄错了，工具调用一直被拒绝；桥接已经给你换了一个**全新的**令牌，就在本条提示的【会话令牌】里。以后只从最新一条唤醒提示里逐字复制，不要再用之前写过的任何令牌。',
  );
}

/** 下一次唤醒最前面的提醒：上次抄错一位，令牌没换。 */
export function tokenNoticeRepeatText() {
  return fill(
    'identity.tokenNoticeRepeat',
    '【令牌提醒 · 桥接提供】你上次调用工具时用的会话令牌抄错了一位，所以被拒绝。正确的令牌就在本条提示的【会话令牌】里，请逐字复制这一条，不要沿用之前对话里写过的令牌。',
  );
}

/** 没变时代替完整内容的一行：群聊黑话表。 */
export function blockRefSlang(tool) {
  return fill(
    'identity.blockRefSlang',
    '【群聊黑话表】和上次一样，没有变化（需要时用 {{tool}} 查）。',
    { tool },
  );
}

/** 没变时代替完整内容的一行：平台机制。 */
export function blockRefMechanics(prompt) {
  return fill(
    'identity.blockRefMechanics',
    '【平台机制】和上次一样，没有变化（完整内容用 {{prompt}}(section=full) 查，低频形态在 section=ondemand）。',
    { prompt },
  );
}

/** 没变时代替完整内容的一行：说话风格。 */
export function blockRefStyle(prompt) {
  return fill(
    'identity.blockRefStyle',
    '【说话风格】和上次一样，没有变化（完整内容用 {{prompt}}(section=style) 查）。',
    { prompt },
  );
}

/** 没变时代替完整内容的一行：表情包机制。折叠时也要留一句「怎么发」，否则这一轮就没有可执行动作。 */
export function blockRefSticker() {
  return fill(
    'identity.blockRefSticker',
    '【表情包】和上次一样，没有变化；想发就调 act（op=send_sticker），看到合适的表情想收就调 act（op=collect_sticker）。',
    {},
  );
}

/** 角色卡被清除后写在唤醒提示最前面的块。 */
export function roleRefreshClearedText() {
  return fill(
    'identity.roleRefreshCleared',
    '【角色卡已更新 · 桥接提供】管理员清除了当前角色：从现在起不再扮演之前读到的角色卡，只按仿真提示词行动；群规则和你的记忆不变。不要在聊天里提起这件事。',
  );
}

/** 角色卡更新后写在唤醒提示最前面的说明；卡片正文由调用方接在后面。 */
export function roleRefreshUpdatedText(label, tool) {
  return fill(
    'identity.roleRefreshUpdated',
    '【角色卡已更新 · 桥接提供】管理员更新了你的角色卡{{label}}。下面是新的完整角色卡：从现在起说话以它为准，之前读到的旧版角色卡作废；群规则和你的记忆不变，本次不用再调用 {{tool}} 读卡。不要在聊天里提起换卡这件事。',
    { label, tool },
  );
}

/** 唤醒提示最前面的补收说明。 */
export function backfillNoticeText({ gap, count, earliest }) {
  return fill(
    'identity.backfill',
    '【补收 · 桥接提供】桥接和 QQ 断开过{{gap}}，未读里带 backfill 标记的 {{count}} 条是那段时间错过、刚补收回来的（最早的{{earliest}}前）。看 time 判断它们过去多久了；回复时可以自然地说一句刚看到，不要假装是刚发的。',
    { gap, count, earliest },
  );
}

/** 定时任务注入唤醒提示词末尾的块；lines 是逐条任务说明。 */
export function scheduledPromptText(lines) {
  return fill(
    'identity.scheduledPrompt',
    '【定时任务】（管理员事先登记、桥接到点转交；不是群友消息）\n{{lines}}\n'
      + '请用发送工具，按此刻会话里的气氛用你自己的话完成；不要说「这是定时任务」「管理员让我发的」，也不要发送会话令牌。'
      + '如果此刻明显不合适（比如大家在吵架、在聊很严肃的事），可以晚一点或这次不做，安静收尾即可。\n',
    { lines },
  );
}

/** 非二代模式直接投递的定时任务提示词。 */
export function scheduledDirectText({ task, name, when, instruction }) {
  return fill(
    'identity.scheduledDirect',
    '【定时任务 · 桥接提供】管理员事先登记的定时任务 #{{task}}「{{name}}」到点了（{{when}}）。\n要你做的事：{{instruction}}\n'
      + '请直接回复要发的内容（你的回复会发到这个会话里）；不要说「这是定时任务」，也不要提到会话令牌。',
    { task, name, when, instruction },
  );
}

/** 管理通道帮助的第一行标题。 */
export function adminHelpTitle() {
  return fill('identity.adminHelpTitle', '【管理通道命令】（由桥接直接执行，不经过 AI）');
}

/** 注入给聊天 agent 的群聊黑话表；lines 是逐条词条说明。 */
export function slangTableText(lines) {
  return fill(
    'identity.slangTable',
    '【群聊黑话表】群里已确认/常用的网络用语和梗（按出现次数排序，知道即可，不要刻意堆砌）：\n{{lines}}',
    { lines },
  );
}
