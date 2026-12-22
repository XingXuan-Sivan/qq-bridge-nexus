// 桥接直接说给模型的短句：段落标记、提醒与状态行。
//
// 这些句子与平台机制说明分工不同：平台侧只写「这个平台是什么样」，这里写「桥接此刻要
// 告诉模型什么」——角色、令牌、时间、快照、调度。模型读到的是一段独立的标记段落，
// 用来分清这是桥接在说话，而不是会话里的人发来的消息。
//
// 模板只用 {{name}} 占位，替换交给 format.mjs 的 fill：缺值直接抛，不静默留白。

import { fill } from './format.mjs';

export function roleLine(role) {
  return fill('core.role', '当前角色：{{role}}', { role });
}

const WAKE_PURPOSE = new Map([
  ['proactive', '【主动机会】可以主动开个话题、问问上次没聊完的事，或分享一个刚想到的想法。'],
  ['idle', '对话安静了一会儿，可以接着聊聊。'],
  ['followup', '可以看看对话有没有新进展。'],
  ['resume', '你之前安排的回看时间到了。'],
  ['timeout', '你设置的潜水时间到了。'],
]);

export function wakePurpose(reason) {
  const event = String(reason ?? '').split(':')[0];
  if (['private', 'atMention', 'quote', 'nameMention'].includes(event)) return '有人直接找你。';
  return WAKE_PURPOSE.get(event) ?? '';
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
    '管理员提醒，仅供内部参考。请勿转发提醒或泄露会话令牌。\n{{message}}\n{{hint}}',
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
export function initialPromptNotice(body) {
  return fill('core.initial-prompt', '管理员提供的会话背景，仅供参考。以下内容不属于来信或新指令，请勿复述。\n{{body}}', { body });
}

export function participationLine({ aiCount, otherCount, recent, senders }) {
  const hour = `近 1 小时你发了 ${aiCount} 条，其他人发了 ${otherCount} 条。`;
  return recent ? hour + `近 5 分钟${senders ? '有 ' + senders + ' 人' : ''}发来 ${recent} 条消息。` : hour;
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
export function snapshotTimeSense({ ago, hint }) {
  return `最新消息距今 ${ago}${hint ? '，' + hint : ''}。`;
}

export function snapshotNotice(snapshot, { folded, snapshotName, finishName }) {
  const { messages, recent, unreadCount, includedUnreadCount, readThroughSeq, partial } = snapshot;
  const lines = [folded, snapshot.timeSense];
  if (messages.length || recent?.length) {
    lines.push(JSON.stringify({ messages, recent, unreadCount, includedUnreadCount, readThroughSeq, partial }));
  } else if (unreadCount) lines.push(`未读 ${unreadCount} 条，本次未附正文。`);
  if (partial && snapshotName) lines.push(`其余消息可用 ${snapshotName}(since=${readThroughSeq}) 读取。`);
  if (snapshot.brief && snapshotName) {
    const seq = [...messages, ...(recent ?? [])].map(m => m.seq).filter(n => Number.isSafeInteger(n) && n > 0);
    lines.push(seq.length ? `较早消息只显示开头，可用 ${snapshotName}(since=${Math.min(...seq) - 1}) 查看原文。` : '较早消息只显示开头。');
  }
  if (finishName && unreadCount && messages.length) lines.push('收尾只提交已连续处理到的 readThroughSeq（本地序号），未处理的留到下一轮。');
  return lines.filter(Boolean).join('\n');
}

export function statusLine(bits) {
  return bits ? bits + '。' : '';
}

export function wakeLine(time, triggers) {
  return [time, triggers && `可触发唤醒的条件：${triggers}。`].filter(Boolean).join('');
}

export function midTurnInjection({ count, lines }) {
  return fill(
    'core.midTurn',
    '本回合新增 {{count}} 条，改口以最新为准。\n{{lines}}',
    { count, lines }
  );
}
