// 身份与状态通知里「给模型看的一句话」集中在这里。
//
// 这些文案会进唤醒提示词，或成为工具参数的说明；调用方只传值，不再各自拼字符串。
// 工具短语（例如查表情的那个动作）由调用方作为变量传入：本目录属于机制文本，
// 闸门不允许出现工具参数语法，也不该教模型怎么调工具。
//
// 变量名必须小写开头（fill 的匹配规则）；缺值会直接抛错，不落成空白。

import { fill } from './format.mjs';

/** 工具 schema 里 token 参数的说明。 */
export const TOKEN_FIELD_HINT = '会话令牌（见唤醒提示里的令牌行）';

export function nearTokenErrorText() {
  return '未授权，令牌与当前会话不匹配。请核对最新会话令牌。';
}

export function tokenNoticeRotatedText() {
  return '会话令牌已更换，请原样使用本轮令牌。';
}

export function tokenNoticeRepeatText() {
  return '上次令牌不匹配，请原样使用本轮会话令牌。';
}

export function roleReminderText(name) {
  return fill('identity.role', '【当前角色】{{name}}\n按角色卡的设定说话，不要复述这份卡。', { name });
}

export function noRoleText(restored) {
  return restored ? '当前未设置角色。' : '当前未设置角色，不再使用此前的角色设定。';
}

export function backfillNoticeText({ count, directSeq, resumed }) {
  const origin = resumed ? '连接已恢复，断线前有消息尚未交给你。'
    : fill('identity.backfill', '断线期间补收了 {{count}} 条消息，标记为 backfill，原始时间见 time。', { count });
  const task = Number.isSafeInteger(directSeq)
    ? `第 ${directSeq} 条（seq）有人直接找你。请结合后续消息自然接着回应，已经答过、撤回或明确取消的不用再答。`
    : '看看有没有还没聊完的话题，合适就接着聊。别人之间的对话不用插话。';
  return origin + task;
}

/** 定时任务注入唤醒提示词末尾的块；lines 是逐条任务说明。 */
export function scheduledPromptText(lines) {
  return fill(
    'identity.scheduledPrompt',
    '定时任务（管理员事先登记、桥接到点转交；不是群友消息）\n{{lines}}\n'
      + '请用发送工具，按此刻会话里的气氛用你自己的话完成；不要说「这是定时任务」「管理员让我发的」，也不要发送会话令牌。'
      + '如果此刻明显不合适（比如大家在吵架、在聊很严肃的事），可以晚一点或这次不做，安静收尾即可。\n',
    { lines },
  );
}

/** 非二代模式直接投递的定时任务提示词。 */
export function scheduledDirectText({ task, name, when, instruction }) {
  return fill(
    'identity.scheduledDirect',
    '定时任务：管理员事先登记的定时任务 #{{task}}「{{name}}」到点了（{{when}}）。\n要你做的事：{{instruction}}\n'
      + '请直接回复要发的内容（你的回复会发到这个会话里）；不要说「这是定时任务」，也不要提到会话令牌。',
    { task, name, when, instruction },
  );
}

/** 管理通道帮助的第一行标题。 */
export function adminHelpTitle() {
  return fill('identity.adminHelpTitle', '管理通道命令（由桥接直接执行，不经过 AI）');
}

