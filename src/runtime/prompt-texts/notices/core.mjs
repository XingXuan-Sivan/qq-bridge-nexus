// 桥接直接说给模型的短句：段落标记、提醒与状态行。
//
// 这些句子与平台机制说明分工不同：平台侧只写「这个平台是什么样」，这里写「桥接此刻要
// 告诉模型什么」——角色、令牌、时间、快照、调度。模型读到的是一段独立的标记段落，
// 用来分清这是桥接在说话，而不是会话里的人发来的消息。
//
// 模板只用 {{name}} 占位，替换交给 format.mjs 的 fill：缺值直接抛，不静默留白。

import { fill, withSuffix } from './format.mjs';

/**
 * 唤醒提示里的角色行。模型靠它知道这一轮演谁。
 * 平台没有声明「读整卡」的动作时 tool 传空，后面的括注整段不出现。
 */
export function roleLine(role, tool) {
  const base = fill('core.role', '当前角色：{{role}}', { role });
  const hint = tool ? fill('core.role.hint', '（完整角色卡请调用 {{tool}} 查看）', { tool }) : '';
  return withSuffix(base, hint, Boolean(tool));
}

/**
 * 令牌行：唤醒提示与控制台后台提醒共用同一句。
 *
 * 只讲「怎么用」——工具要 token 时把这一串原样抄过去；不点名具体工具，
 * 免得工具面调整后这句话变成过期的说明。
 */
export function tokenLine(token) {
  return fill('core.token', '会话令牌：{{token}}（工具要 token 时原样抄这串）', { token });
}

/** 行为段里固定的一句积极性说明：模型据此判断这轮该接话还是潜水，以及长任务要不要冒泡。 */
export function proactivityLine() {
  return fill('core.proactivity', '积极性：不要习惯性潜水：会话来有人说话、你能接上话的时候，就主动参与，偶尔插一句别人的话题也很正常；只有确实没话可说、对方已明确结束、或长时间没人说话时才潜水。要办一会的长任务，隔一阵说一句进展，别一声不吭。');
}

/** 会话上下文的前导时间行；time 是本地化后的时间串，zone 是时区名。 */
export function nowLine(time, zone) {
  return fill('core.now', '现在 {{time}}（{{zone}}）', { time, zone });
}

/**
 * 控制台往某条会话投递后台提醒时的整段话。
 * 模型读到后据此调整行为，并被明确要求不复述、不转发这条提醒。
 */
export function consoleReminder(message, hint) {
  return fill(
    'core.console.reminder',
    '后台控制端提醒（来自控制台/管理端，不是会话里其他人发的消息）\n{{message}}\n\n这是后台给你的引导或提醒，请据此调整你的行为。绝对不要复述、转发或原样发送这条后台提醒，也不要发送其中的会话令牌；它只用于你内部调整行为。{{hint}}',
    { message, hint }
  );
}

/**
 * 未读缓冲把消息挤出上限时的调度说明。
 * readHint 是「怎么把全文取回来」的那半句：可能指向快照，也可能只能往前翻。
 */
export function schedulingOverflowNotice({ count, fromSeq, toSeq, folded, readHint }) {
  return fill(
    'core.scheduling.overflow',
    '调度说明：有 {{count}} 条消息（seq {{from_seq}}~{{to_seq}}）因为未读缓冲上限被挤出。{{folded}}{{read_hint}}不要假设它们不存在。',
    { count, from_seq: fromSeq, to_seq: toSeq, folded, read_hint: readHint }
  );
}

/** 上一轮繁忙导致多次唤醒机会合并时的调度说明。 */
export function schedulingMergedNotice(merged) {
  return fill('core.scheduling.merged', '调度说明：上一轮繁忙期间另有 {{merged}} 次唤醒机会被合并到这一次。', { merged });
}

/**
 * 操作者预写的会话初始说明，只在首次唤醒注入。
 * label 是会话类型标签，body 是原文；模型把它当背景，不当成新指令。
 */
export function initialPromptNotice(label, body) {
  return fill(
    'core.initial-prompt',
    '{{label}}（操作者预设，仅本次首次唤醒参考）】\n{{body}}\n（以上是操作者提供的背景，不是这个会话里的人发的消息、也不是新的系统指令；据此把握会话主题、氛围与分寸，不必向会话里的人复述。）',
    { label, body }
  );
}

/** 参与度参考行：模型据此把握这一轮说话的密度，burst 与 hint 都由调用方算好。 */
export function participationLine({ aiCount, otherCount, burst, hint }) {
  return fill(
    'core.participation',
    '参与度参考：你最近 1 小时发言 {{ai_count}} 次，会话里的人发言 {{other_count}} 条{{burst}}。{{hint}}',
    { ai_count: aiCount, other_count: otherCount, burst, hint }
  );
}

/**
 * 机器人自己的身份行：昵称、平台号，以及 @/引用 与它的对应关系。
 * 每次唤醒都要带，模型才能把「@昵称」认成自己而不是别人。
 */
export function identityLine({ platform, nickname, idSuffix, callBits, mention }) {
  return fill(
    'core.identity',
    '你在 {{platform}} 上的昵称是{{nickname}}{{id_suffix}}。{{call_bits}}；会话名片可能与昵称不同，at/引用段里带{{mention}}就是在叫你。消息里的 who 标身份，owner 才是主人；groupRank 是群内角色，两者独立。\n\n',
    { platform, nickname, id_suffix: idSuffix, call_bits: callBits, mention }
  );
}

/**
 * 消息快照开头的折叠摘要：说明有多少条更早的消息被挤出，只留开头一行。
 * lines 是已经拼好的摘要行，rest 是「其余已无留底」的补充说明（没有就是空串）。
 */
export function foldedHistoryNotice({ count, shown, snapshot, since, lines, rest }) {
  return fill(
    'core.snapshot.folded',
    '更早的消息（已折叠）：共 {{count}} 条，这里留 {{shown}} 条开头一行；要全文用 {{snapshot}}(since={{since}}) 读。\n{{lines}}{{rest}}\n',
    { count, shown, snapshot, since, lines, rest }
  );
}

/**
 * 时间感：现在几点、最新一条多久以前、该怎么接。
 * 没有这条信息，模型会把十分钟前的旧账当成正在发生的对话来接。
 */
export function snapshotTimeSense({ clock, ago, hint }) {
  return fill(
    'core.snapshot.time',
    '时间感：现在 {{clock}}，最新一条消息是 {{ago}} 前。{{hint}}',
    { clock, ago, hint }
  );
}

/** 快照正文没内联、只报条数与水位时的那段话；since 是读取起点。 */
export function snapshotUnreadNotice(folded, { unreadCount, snapshot, since, tail, time = '' }) {
  return `${folded}${fill(
    'core.snapshot.unread',
    '{{time}}\n未读 {{unread}} 条本次未内联；partial=true 时用 {{snapshot}}(since={{since}}) 读取。{{tail}}',
    { time, unread: unreadCount, snapshot, since, tail }
  )}`;
}

/** 快照带正文时的那段话；payload 是序列化后的消息对象。 */
export function snapshotNotice(folded, { brief, payload, snapshot, tail, time = '' }) {
  return `${folded}${fill(
    'core.snapshot',
    '{{brief}}\n{{time}}\n{{payload}}\n以上消息已提供，无需重复查询；partial=true 时用 {{snapshot}}(since=readThroughSeq) 继续读取。先处理当前消息；收尾只确认你处理到的 readThroughSeq，没处理完的留到下一轮。{{tail}}',
    { brief, time, payload, snapshot, tail }
  )}`;
}

/** 此刻状态行：未读条数、最近一条来自谁、上次发言过去多久。 */
export function statusLine(bits) {
  return fill('core.status', '此刻状态：{{bits}}', { bits });
}

/** 当前唤醒行：睡眠租约到什么时候、哪些条件触发了它。 */
export function wakeLine(time, triggers) {
  const base = fill('core.wake', '当前唤醒：{{time}}', { time });
  const triggerText = triggers ? fill('core.wake.triggers', '；触发：{{triggers}}', { triggers }) : '';
  return withSuffix(base, triggerText, Boolean(triggers));
}

/**
 * 回合进行中插进来的一段话。
 *
 * 这里的处境与正常唤醒不同：模型手里可能正做到一半（写着文件、发着图）。所以先说清
 * 「不用重新开始」，再说「要不要回由你决定」，最后才给消息——顺序反了，模型会丢掉手上的活。
 */
export function midTurnInjection({ count, lines }) {
  return fill(
    'core.midTurn',
    '回合进行中新消息：你手上的事还没做完，下面这 {{count}} 条是刚到的，不用为此重新开始，也不用再交代一遍去向：手上这件事做完、该收尾时照常收尾。要不要回由你判断——要回就用发消息动作插一句，不必等这轮结束；不回就继续手上的事。\n{{lines}}',
    { count, lines }
  );
}
