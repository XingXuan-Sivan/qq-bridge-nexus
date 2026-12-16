import { DEFAULT_SEND_DELAY_CAP_MS } from './send-limit.mjs';

// 调度配置：一份 schema、两套预设、一条解析链。
//
// 平台只声明「这个平台想怎么在场」，不声明「内核怎么调度」。所有取值都落在下面这张
// SCHEMA 里；不在表里的键一律报错，错误信息由本表现场生成（同段允许键 + 最近邻），
// 不做旧键→新键的映射——改完的键在运行时不存在。
//
// 预设只决定手感参数，不改变机制：`social-v1` 与 `social-v2` 的差别是
// 「触发多稀疏、说不说话、怎么说话」，不是两套实现。

/** 预设。默认 `social-v2`；平台档案可用 `scheduling.preset` 覆盖。 */
export const SCHEDULING_PRESETS = Object.freeze(['social-v1', 'social-v2']);

export const DEFAULT_PRESET = 'social-v2';

/** 字段表：`路径 → {type, 取值范围}`。控制台表单、严格校验、报错建议都读这一份。 */
export const SCHEDULING_SCHEMA = Object.freeze({
  // 触发面：哪些事件值得开一次回合。平台只决定「听什么」，不决定「怎么叫」。
  'trigger.events.private': { type: 'boolean' },
  'trigger.events.atMention': { type: 'boolean' },
  'trigger.events.quote': { type: 'boolean' },
  'trigger.events.nameMention': { type: 'boolean' },
  'trigger.events.question': { type: 'boolean' },
  'trigger.events.keyword': { type: 'boolean' },
  'trigger.events.poke': { type: 'boolean' },
  'trigger.events.anyMessage': { type: 'boolean' },
  'trigger.ignoreOtherTargets': { type: 'boolean' },
  'trigger.backlogCount': { type: 'count', min: 1, max: 1000 },
  'trigger.events.backlog': { type: 'boolean' },
  'trigger.events.silenceEnded': { type: 'boolean' },
  'trigger.events.member': { type: 'boolean' },
  'trigger.events.probability': { type: 'probability' },
  'trigger.events.speakerIds': { type: 'idArray' },
  'trigger.events.keywords': { type: 'stringArray' },

  // 睡眠租约：不说话之后「什么时候再来」的兜底。模型可以用 deferred 指定更短的时间，
  // 这里管的是「没指定时」的默认值与「无限期潜水」的底线。
  'wake.pauseSpin': { type: 'boolean' },
  'wake.infinite': { type: 'boolean' },
  'wake.sleepMs': { type: 'range', min: 0, max: 86400000 },
  'wake.noActionLimit': { type: 'count', min: 0, max: 100 },

  'batch.directMs': { type: 'ms', min: 0, max: 60000 },
  'batch.quietMs': { type: 'ms', min: 0, max: 600000 },
  'batch.maxWaitMs': { type: 'ms', min: 0, max: 600000 },

  // 一段的寿命：runMs 是硬顶，observeMs 是「段内静默多久结账」。
  'presence.followMs': { type: 'ms', min: 0, max: 600000 },
  'presence.listenAfter': { type: 'count', min: 0, max: 20 },
  'presence.shortWaitMs': { type: 'ms', min: 0, max: 5000 },
  'presence.joinMs': { type: 'ms', min: 0, max: 60000 },
  'presence.reviewMs': { type: 'range', min: 0, max: 600000 },
  'presence.runMs': { type: 'range', min: 0, max: 86400000 },
  'presence.observeMs': { type: 'ms', min: 0, max: 3600000 },
  // 在场窗口：quietMs 是「最后一条来信之后要安静多久才叫醒」，requestMs 是 reply 窗口的默认长度；
  // requestMs 为 0 的预设等于没有这个能力（派生位不出现）。
  'presence.quietMs': { type: 'ms', min: 0, max: 600000 },
  'presence.requestMs': { type: 'ms', min: 0, max: 3600000 },

  // 唤醒预算：每小时最多被叫醒几次（0 = 不限），按平台账号计。
  'budget.wakesPerHour': { type: 'count', min: 0, max: 600 },
  // 发送按批减速，0 表示关闭对应减速条件。
  'budget.sendDelayCapMs': { type: 'ms', min: 0, max: 10000 },
  'budget.sendPerMinute': { type: 'count', min: 0, max: 1000 },

  // 冷场分两阶段：试探（刚聊完、有人在场）与主动开话题（长时间没人）。
  'spin.idle.enabled': { type: 'boolean' },
  'spin.idle.afterMs': { type: 'ms', min: 0, max: 86400000 },
  'spin.idle.probability': { type: 'probability' },
  'spin.idle.cooldownMs': { type: 'ms', min: 0, max: 86400000 },
  'spin.idle.retryAfterMs': { type: 'ms', min: 0, max: 86400000 },
  'spin.idle.maxProbes': { type: 'count', min: 0, max: 20 },
  'spin.proactive.enabled': { type: 'boolean' },
  'spin.proactive.afterMs': { type: 'ms', min: 0, max: 86400000 },
  'spin.proactive.probability': { type: 'probability' },
  'spin.proactive.intervalMs': { type: 'range', min: 60000, max: 129600000 },
  'spin.proactive.unansweredMs': { type: 'ms', min: 0, max: 86400000 },
  'spin.dynamic.enabled': { type: 'boolean' },
  'spin.dynamic.recentMs': { type: 'ms', min: 0, max: 86400000 },
  'spin.dynamic.recentFactor': { type: 'probability' },
  'spin.dynamic.nightStart': { type: 'count', min: 0, max: 23 },
  'spin.dynamic.nightEnd': { type: 'count', min: 0, max: 23 },
  'spin.dynamic.nightFactor': { type: 'probability' },
  'spin.dynamic.hourlyCount': { type: 'count', min: 0, max: 10000 },
  'spin.dynamic.frequentFactor': { type: 'probability' },

  'pacing.skipProbability': { type: 'probability' },
  'pacing.ambientIntervalMs': { type: 'ms', min: 0, max: 3600000 },
  'pacing.hotCooldownMs': { type: 'ms', min: 0, max: 600000 },
  'pacing.cooldownMs': { type: 'ms', min: 0, max: 600000 },
  'pacing.replyDelayMs': { type: 'range', min: 0, max: 600000 },

  'steer.gapMs': { type: 'ms', min: 0, max: 600000 },
  'steer.maxPerTurn': { type: 'count', min: 0, max: 20 },


  'delivery.mode': { type: 'enum', values: ['tool', 'forward'] },
  // 引用：要不要带「回复某条消息」的气泡。一对一没有「在回哪句」的歧义，私聊默认不带。
  'delivery.allowQuote': { type: 'boolean' },
  'delivery.noQuoteInPrivate': { type: 'boolean' },
  'delivery.gapMs': { type: 'range', min: 0, max: 60000 },
  'delivery.maxMessageChars': { type: 'count', min: 1, max: 20000 },
  'delivery.mergeHalves': { type: 'boolean' },
  'delivery.maxMessagesPerReply': { type: 'count', min: 0, max: 50 },
  'delivery.longGapProbability': { type: 'probability' },

  'turn.deferred.enabled': { type: 'boolean' },
  'messageInjection.wakeMessageLimit': { type: 'count', min: 0, max: 100 },
  'messageInjection.unreadLimit': { type: 'count', min: 1, max: 100 },
  'messageInjection.fullTextMessages': { type: 'count', min: 0, max: 20 },
  'messageInjection.wakeRecentLimit': { type: 'count', min: 0, max: 20 },
  'messageInjection.wakeMaxChars': { type: 'count', min: 500, max: 20000 },
  'messageInjection.staleChatMinutes': { type: 'count', min: 1, max: 600 },
  'messageInjection.staleSilentMinutes': { type: 'count', min: 5, max: 2880 },
  'messageInjection.inlineWakeMessages': { type: 'boolean' },
});

/** 控制台分组：顺序即页面顺序，一次渲染成一张卡。`page` 决定这一组落在哪一页。 */
export const SCHEDULING_GROUPS = Object.freeze([
  // 触发面是「听什么」，与语感、表情包同属行为表现页；存储仍在 scheduling 段。
  { id: 'trigger', title: '触发面', page: 'behavior', hint: '哪些事件值得开一次回合；模式决定「逐条看」还是「攒一批再看」。' },
  { id: 'wake', title: '睡眠租约', hint: '不说话之后什么时候再来：默认时长、无限潜水的底线、连续无动作的天花板。' },
  { id: 'batch', title: '攒批', hint: '连着几条消息合成一次唤醒的静默窗与最长等待。' },
  { id: 'presence', title: '在场', hint: '控制连发合并、段内回看、观察和自然退场的时间。' },
  { id: 'messageInjection', title: '消息注入', hint: '设置唤醒和续谈可见的消息范围、未读缓冲与时间感。' },
  { id: 'budget', title: '额度', hint: '唤醒额度只影响普通回看。短时连发会减速，消息仍按序发送。工具调用上限由 Agent 管理。' },
  { id: 'spin.idle', title: '冷场试探', hint: '聊过一轮后，安静一段时间再试着接话。' },
  { id: 'spin.proactive', title: '主动开话题', hint: '独立随机检查。来信只更新安静时长，忙碌或离线时跳过。' },
  { id: 'spin.dynamic', title: '主动发言动态调整', hint: '仅调整主动开话题的概率，不影响正常接话和冷场试探。' },
  { id: 'pacing', title: '节奏', hint: '回复前的等待、两次开口之间的冷却、对积压的选择性沉默。' },
  { id: 'steer', title: '中途插入', hint: '它正在跑回合时又来了消息：怎么并进去、最多插几次。' },
  { id: 'delivery', title: '发送形态', hint: '分条还是整段、要不要引用、条间间隔与单条长度。' },
  { id: 'turn', title: '回合', hint: 'Agent 负责结束回合。此处设置是否允许延后唤醒。' },
]);

/**
 * 字段的中文名与一句提醒：控制台不自己编文案，`schedulingFieldSpecs()` 直接取这一份。
 * 分组成员不在这里写，按路径前缀归组。
 */
export const SCHEDULING_FIELDS = Object.freeze({
  'trigger.events.private': { label: '私聊必回' },
  'trigger.events.atMention': { label: '被 @ 时' },
  'trigger.events.quote': { label: '被引用或回复时' },
  'trigger.events.nameMention': { label: '提到名字时' },
  'trigger.events.question': { label: '有人提问时' },
  'trigger.events.keyword': { label: '命中关键词时' },
  'trigger.events.poke': { label: '被拍一拍时' },
  'trigger.events.anyMessage': { label: '任何消息都算', hint: '开启后普通消息都可触发，点名与直接回复优先。' },
  'trigger.ignoreOtherTargets': { label: '旁听明确发给别人的消息', hint: '明确提及或引用其他人时只保留上下文。明确找我或指定等待的目标仍可介入。' },
  'trigger.backlogCount': { label: '积压补看条数', hint: '仅在打开积压补看后生效。默认只按触发条件和概率入场。' },
  'trigger.events.backlog': { label: '积压时补看', hint: '关闭时未触发的消息仅保留在收件箱，段内仍按回看策略处理。' },
  'trigger.events.silenceEnded': { label: '冷场结束时' },
  'trigger.events.member': { label: '成员变动', hint: '有人入群/退群/改名片时写一句到会话流。' },
  'trigger.events.probability': { label: '普通消息入场概率', hint: '仅在段外、没有其他触发时抽取。0.05 表示 5% 的查看机会，角色仍可沉默。' },
  'trigger.events.speakerIds': { label: '指定发言人触发', hint: '平台用户标识，每行一个。留空则不按发言人触发。' },
  'trigger.events.keywords': { label: '触发关键词', hint: '一行一个。' },

  'wake.pauseSpin': { label: '有限潜水期间暂停主动发言', hint: '无限潜水只取消到期回看。要完全禁止主动发言，请关闭会话的主动行为。' },
  'wake.infinite': { label: '允许无限期潜水', hint: '关掉就必须在 sleepMs 之内安排下一次。' },
  'wake.sleepMs': { label: '不说话后默认睡多久' },
  'wake.noActionLimit': { label: '连续无动作上限', hint: '连续这么多次醒来都没说话，就不再自己醒来。' },

  'batch.directMs': { label: '直接来信首轮合批', hint: '从首条私聊、提及或引用起算，后续不延长。0 立即处理，段内接话不受影响。' },
  'batch.quietMs': { label: '攒批静默窗', hint: '最后一条消息之后静这么久才合并处理。' },
  'batch.maxWaitMs': { label: '攒批最长等待', hint: '从第一条算起，超过这个时间不再等。' },

  'presence.followMs': { label: '原发言人接话窗', hint: '回复后，原发言人无需再次点名，可优先接续一批消息。角色再次发言才重新计时。0 仅按普通回看处理。' },
  'presence.listenAfter': { label: '连续旁听降频阈值', hint: '连续几轮没有发言后，普通群聊的回看间隔加倍，最高四倍。点名和接话照常响应。填 0 关闭。' },
  'presence.shortWaitMs': { label: '回合内短等上限', hint: '每轮最多等一次新消息，最长 5 秒。填 0 关闭。' },
  'presence.joinMs': { label: '续句静默窗', hint: '给连发的补充留出时间，最长等到攒批上限。新点名可提前介入。' },
  'presence.reviewMs': { label: '段内普通消息回看间隔', hint: '在场时按这个随机间隔集中查看普通消息，均为 0 时立即处理。直接找你的消息优先。' },
  'presence.runMs': { label: '在场时长', hint: '一段最多能聊多久，到点结账退场。' },
  'presence.observeMs': { label: '说完话后的观察窗', hint: '从自己发言算起。旁人的闲聊不续期，0 表示只按段时长退场。' },
  'presence.quietMs': { label: '回复前的短静默', hint: '最后一条来信之后静这么久才叫醒；0 = 立刻。' },
  'presence.requestMs': { label: '在场窗口上限', hint: '一次在场最多持续多久；0 = 该预设不提供在场。' },

  'budget.wakesPerHour': { label: '唤醒 / 小时', hint: '0 = 不限。' },
  'budget.sendDelayCapMs': { label: '减速间隔上限', hint: '默认 5 秒。已有停顿计入间隔，填 0 关闭日常发送减速。' },
  'budget.sendPerMinute': { label: '账号每分钟减速阈值', hint: '按最近 60 秒的实际发送次数逐级放慢。分条分别计数，填 0 关闭。' },

  'spin.idle.afterMs': { label: '安静多久后可试探' },
  'spin.idle.probability': { label: '试探概率', hint: '到点后按这个概率决定要不要再看一眼。' },
  'spin.idle.cooldownMs': { label: '试探冷却', hint: '两轮试探之间的最短间隔，从实际发出试探时计算。' },
  'spin.idle.retryAfterMs': { label: '试探无回应后多久再试', hint: '0 表示不追加。' },
  'spin.idle.maxProbes': { label: '最多追加几次', hint: '0 表示试探一次就退。' },
  'spin.proactive.afterMs': { label: '安静多久后可主动开话题' },
  'spin.proactive.probability': { label: '开话题概率', hint: '0.3 表示每次符合条件时有 30% 的机会交给模型判断。' },
  'spin.idle.enabled': { label: '启用冷场试探', hint: '仅在实际参与聊天后试探。' },
  'spin.proactive.enabled': { label: '启用主动开话题', hint: '只在主动和被动行为均允许的会话检查。模型可以保持沉默。' },
  'spin.proactive.intervalMs': { label: '随机检查间隔', hint: '首次和以后每次检查都在此范围内随机取值。' },
  'spin.proactive.unansweredMs': { label: '无人回应冷却', hint: '主动发言后若没有新来信，至少等待这么久。0 表示关闭。' },
  'spin.dynamic.enabled': { label: '动态降低开话题概率', hint: '0.3 表示每次符合条件时有 30% 的机会交给模型判断。', hint: '各项系数相乘。1 保持原概率，0 暂停。' },
  'spin.dynamic.recentMs': { label: '近期发言窗口' },
  'spin.dynamic.recentFactor': { label: '近期说过话时的系数' },
  'spin.dynamic.nightStart': { label: '夜间开始（时）', hint: '使用服务所在时区，按 24 小时制。' },
  'spin.dynamic.nightEnd': { label: '夜间结束（时）', hint: '允许跨午夜，起止相同则不调整。' },
  'spin.dynamic.nightFactor': { label: '夜间系数' },
  'spin.dynamic.hourlyCount': { label: '近一小时发言条数阈值', hint: '达到后降低开话题概率。0 表示关闭。' },
  'spin.dynamic.frequentFactor': { label: '频繁发言时的系数' },

  'pacing.skipProbability': { label: '选择性沉默概率', hint: '积压越多越容易先不说话。' },
  'pacing.ambientIntervalMs': { label: '普通消息回看最小间隔', hint: '同一会话无人明确找我时，两次普通回看间隔内只收消息。0 不限制。' },
  'pacing.hotCooldownMs': { label: '热聊发言冷却', hint: '最近发过言且会话热闹时，普通接话至少间隔这么久。0 只用常规冷却。' },
  'pacing.cooldownMs': { label: '两次开口的最小间隔' },
  'pacing.replyDelayMs': { label: '回复前等待' },

  'steer.gapMs': { label: '两条插入之间的最小间隔' },
  'steer.maxPerTurn': { label: '消息中途插入上限', hint: '它正在跑回合时，新消息最多插进去几条；0 = 一律等回合结束。' },

  'delivery.mode': { label: '发送方式', hint: 'tool 调工具发；forward 走平台转发。' },
  'delivery.allowQuote': { label: '允许引用', hint: '关掉后模型给了 replyTo 也会被丢掉。' },
  'delivery.noQuoteInPrivate': { label: '私聊不引用', hint: '一对一没有「在回哪句」的歧义，默认不带引用气泡。' },
  'delivery.gapMs': { label: '分条间隔' },
  'delivery.maxMessageChars': { label: '单条最长字数' },
  'delivery.mergeHalves': { label: '两半合并发送' },
  'delivery.maxMessagesPerReply': { label: '一次最多几条', hint: '0 = 不按条数截断。' },
  'delivery.longGapProbability': { label: '长间隔概率', hint: '偶尔拉长条间间隔，看起来更像人在打字。' },

  'turn.deferred.enabled': { label: '允许「稍后再说」', hint: '关掉就只能当场回或当场沉默。' },
  'messageInjection.wakeMessageLimit': { label: '内联的未读条数', hint: '0 表示不内联正文，只告诉模型未读条数与读取水位。取的是最新这些条。' },
  'messageInjection.unreadLimit': { label: '未读缓冲上限', hint: '本地最多留多少条未读；超过丢最旧。内联条数不能大于它。' },
  'messageInjection.fullTextMessages': { label: '其中末尾给全文的条数', hint: '越靠近现在的消息越该看全：这一段给完整正文，更早的只给一行开头。' },
  'messageInjection.wakeRecentLimit': { label: '顺带的近期条数', hint: '近期已读消息用于理解上下文；0 表示不带。' },
  'messageInjection.wakeMaxChars': { label: '内联总字数上限', hint: '超出后先保最新：更早的只留一行摘要，再放不下的折成折叠摘要。' },
  'messageInjection.staleChatMinutes': { label: '多久算不实时（分钟）', hint: '最新一条超过这个时长，提示词会要求别用「刚」这类实时语气。' },
  'messageInjection.staleSilentMinutes': { label: '多久算旧账（分钟）', hint: '超过这个时长按旧账处理：默认不回、只收尾。不得小于上一项。' },
  'messageInjection.inlineWakeMessages': { label: '唤醒时内联消息正文', hint: '关闭后通过收件箱按需读取消息和附件。' },
});

/**
 * 挂在行为表现页上的调度字段。
 *
 * 触发面整组跟着 `SCHEDULING_GROUPS` 走；两个引用开关是单字段例外——
 * 它们只在平台有引用能力时才说得通，跟「说成什么样」放在一起比留在调度页更清楚。
 * 存储仍是同一份 `scheduling:` 段，写盘走同一条校验，页面只是换个地方放。
 */
const BEHAVIOR_PAGE_FIELDS = Object.freeze(new Set(['delivery.allowQuote', 'delivery.noQuoteInPrivate']));

/**
 * 能力/事件门控：没声明就不出这一项。
 *
 * `capabilities` 为空表示「没声明过能力」，按老档案兼容一律放行（与 `capabilityAllows` 一致）；
 * `events` 没有这个兜底——没有 `events:` 就是没有这类事件，直接不显示，免得给出一个没有意义的开关。
 */
const FIELD_GATES = Object.freeze({
  'trigger.events.atMention': { capability: 'at' },
  'trigger.events.quote': { capability: 'quote' },
  'trigger.events.poke': { event: 'poke' },
  'trigger.events.member': { event: 'memberJoin' },
  'delivery.allowQuote': { capability: 'quote' },
  'delivery.noQuoteInPrivate': { capability: 'quote' },
});

/**
 * 引用闸门：平台有能力、开关允许，且不是「私聊不带」的那一侧。
 *
 * 出站两条路径（文本 / 表情）都读这一份，免得漏掉一个口子。返回 false 时调用方
 * 用 `quoteDropReason()` 取原因，写进台账与发送结果，让模型知道为什么没引用上。
 */
export function quoteAllowedFor(delivery = {}, { capable = false, private: isPrivate = false } = {}) {
  if (!capable || delivery?.allowQuote !== true) return false;
  if (isPrivate && delivery?.noQuoteInPrivate === true) return false;
  return true;
}

/** 引用被丢掉的原因：`disabled` 开关/能力不允许，`private` 私聊默认不带。 */
export function quoteDropReasonFor(delivery = {}, { capable = false } = {}) {
  if (!capable || delivery?.allowQuote !== true) return 'disabled';
  return 'private';
}

/**
 * 枚举值的中文说法：只给控制台的下拉用，校验仍然认 `SCHEDULING_FIELDS[path].values`。
 * 没登记的值原样显示——加新档时忘了写标签也只是难看，不会写坏档案。
 */
const SCHEDULING_VALUE_LABELS = Object.freeze({
  'delivery.mode': Object.freeze({ tool: '调工具发送', forward: '平台自动转发' }),
});

/**
 * 两档预设。数值取自 bridge 两代的真实默认值（一代 `social.*`、二代 `socialV2.*`），
 * 不是「调出来的好看值」：换平台时先照抄，跑过真实群再按需覆盖。
 */
const MESSAGE_INJECTION = Object.freeze({
  inlineWakeMessages: true,
  wakeMessageLimit: 20,
  unreadLimit: 30,
  fullTextMessages: 6,
  wakeRecentLimit: 4,
  wakeMaxChars: 6000,
  staleChatMinutes: 10,
  staleSilentMinutes: 120,
});

export const SCHEDULING_PRESET_VALUES = Object.freeze({
  'social-v1': Object.freeze({
    trigger: {
      ignoreOtherTargets: true, backlogCount: 3,
      events: {
        private: true, atMention: true, quote: true, nameMention: false,
        question: false, keyword: true, poke: false, anyMessage: false,
        backlog: false, silenceEnded: false, member: true,
        probability: 0.1, speakerIds: [], keywords: ['机器人', '小助手', 'ai', 'bot'],
      },
    },
    wake: { infinite: true, pauseSpin: true, sleepMs: { min: 300000, max: 7200000 }, noActionLimit: 3 },
    batch: { directMs: 0, quietMs: 0, maxWaitMs: 0 },
    presence: { followMs: 0, joinMs: 0, listenAfter: 0, shortWaitMs: 0, reviewMs: { min: 10000, max: 30000 }, runMs: { min: 900000, max: 1800000 }, observeMs: 0, quietMs: 0, requestMs: 0 },
    messageInjection: { ...MESSAGE_INJECTION },
    budget: { sendDelayCapMs: DEFAULT_SEND_DELAY_CAP_MS, wakesPerHour: 0, sendPerMinute: 8 },
    spin: {
      idle: { enabled: true, afterMs: 360000, probability: 0.25, cooldownMs: 1800000, retryAfterMs: 120000, maxProbes: 1 },
      proactive: { enabled: true, afterMs: 1800000, probability: 0.2, intervalMs: { min: 2700000, max: 5400000 }, unansweredMs: 7200000 },
      dynamic: { enabled: true, recentMs: 1800000, recentFactor: 0.5, nightStart: 23, nightEnd: 8, nightFactor: 0.3, hourlyCount: 5, frequentFactor: 0.3 }
    },
    pacing: { hotCooldownMs: 15000, ambientIntervalMs: 0, skipProbability: 0.15, cooldownMs: 0, replyDelayMs: { min: 2000, max: 8000 } },
    steer: { gapMs: 800, maxPerTurn: 0 },
    delivery: { mode: 'forward', allowQuote: false, noQuoteInPrivate: true, gapMs: { min: 1000, max: 3000 }, maxMessageChars: 500, mergeHalves: false, maxMessagesPerReply: 8, longGapProbability: 0.1 },
    turn: { deferred: { enabled: true } },
  }),
  'social-v2': Object.freeze({
    trigger: {
      ignoreOtherTargets: true, backlogCount: 3,
      events: {
        private: true, atMention: true, quote: true, nameMention: true,
        question: true, keyword: true, poke: true, anyMessage: false,
        backlog: false, silenceEnded: true, member: true,
        probability: 0.05, speakerIds: [], keywords: ['机器人', '小助手', 'ai', 'bot'],
      },
    },
    wake: { infinite: true, pauseSpin: true, sleepMs: { min: 300000, max: 7200000 }, noActionLimit: 3 },
    batch: { directMs: 8000, quietMs: 8000, maxWaitMs: 8000 },
    // 回复后优先听原发言人的下一批补充，其他来信共享有限的观察窗。
    presence: { followMs: 60000, joinMs: 2500, listenAfter: 2, shortWaitMs: 5000, reviewMs: { min: 0, max: 0 }, runMs: { min: 1800000, max: 1800000 }, observeMs: 300000, quietMs: 10000, requestMs: 300000 },
    messageInjection: { ...MESSAGE_INJECTION },
    budget: { sendDelayCapMs: DEFAULT_SEND_DELAY_CAP_MS, wakesPerHour: 12, sendPerMinute: 8 },
    spin: {
      idle: { enabled: true, afterMs: 360000, probability: 0.25, cooldownMs: 1800000, retryAfterMs: 120000, maxProbes: 0 },
      proactive: { enabled: true, afterMs: 900000, probability: 0.3, intervalMs: { min: 1800000, max: 5400000 }, unansweredMs: 7200000 },
      dynamic: { enabled: true, recentMs: 1800000, recentFactor: 0.5, nightStart: 23, nightEnd: 8, nightFactor: 0.3, hourlyCount: 5, frequentFactor: 0.3 }
    },
    pacing: { hotCooldownMs: 15000, ambientIntervalMs: 60000, skipProbability: 0, cooldownMs: 0, replyDelayMs: { min: 1200, max: 3000 } },
    steer: { gapMs: 800, maxPerTurn: 3 },
    delivery: { mode: 'tool', allowQuote: true, noQuoteInPrivate: true, gapMs: { min: 1000, max: 3000 }, maxMessageChars: 500, mergeHalves: false, maxMessagesPerReply: 8, longGapProbability: 0.2 },
    turn: { deferred: { enabled: true } },
  }),
});

export const DEFAULT_SCHEDULING = SCHEDULING_PRESET_VALUES[DEFAULT_PRESET];

function clone(value) {
  if (Array.isArray(value)) return value.map(clone);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = clone(v);
    return out;
  }
  return value;
}

// 旧档案使用平均间隔。显式范围优先，旧的 0 沿用静默阈值作为均值。
function migrateSpin(flat) {
  const key = 'spin.proactive.cooldownMs';
  if (!Object.hasOwn(flat, key)) return flat;
  const out = { ...flat };
  const old = out[key];
  delete out[key];
  if (typeof old !== 'number' || !Number.isFinite(old)) throw new Error(key + ' 必须是数字');
  const mean = Math.max(60000, old || out['spin.proactive.afterMs'] || 900000);
  out['spin.proactive.intervalMs'] ??= { min: Math.max(60000, Math.round(mean / 2)), max: Math.round(mean * 1.5) };
  return out;
}

/** 保留 schema 中的区间叶子，整个范围按一个字段校验。 */
function flatten(raw, prefix = '', out = {}) {
  for (const [key, value] of Object.entries(raw)) {
    const path = prefix ? `${prefix}.${key}` : key;
    const isLeaf = Boolean(SCHEDULING_SCHEMA[path]);
    if (!isLeaf && value && typeof value === 'object' && !Array.isArray(value)) flatten(value, path, out);
    else out[path] = value;
  }
  return prefix ? out : migrateSpin(out);
}

/** 扁平路径写回嵌套对象。 */
function assign(target, path, value) {
  const parts = path.split('.');
  let node = target;
  for (const part of parts.slice(0, -1)) {
    if (!node[part] || typeof node[part] !== 'object') node[part] = {};
    node = node[part];
  }
  node[parts[parts.length - 1]] = value;
}

/** 最近的合法键：只用于报错时的「你是不是想写」，不改变取值。 */
function nearestKey(path) {
  const keys = Object.keys(SCHEDULING_SCHEMA);
  let best = '';
  let bestScore = Infinity;
  for (const key of keys) {
    const score = editDistance(path, key);
    if (score < bestScore) {
      bestScore = score;
      best = key;
    }
  }
  return bestScore <= Math.max(2, Math.floor(path.length / 3)) ? best : '';
}

function editDistance(a, b) {
  const dp = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const tmp = dp[j];
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return dp[b.length];
}

/** 同段允许的键（报错时给出，用户不用翻文档）。 */
function siblingsOf(path) {
  const prefix = path.includes('.') ? `${path.slice(0, path.lastIndexOf('.'))}.` : '';
  return Object.keys(SCHEDULING_SCHEMA)
    .filter((key) => key.startsWith(prefix) && key !== path)
    .map((key) => key.slice(prefix.length));
}

function checkValue(path, rule, value, problems) {
  if (rule.type === 'enum') {
    if (!rule.values.includes(value)) {
      throw new Error(`「${path}」只能是 ${rule.values.join(' / ')}，收到「${value}」`);
    }
    return value;
  }
  if (rule.type === 'boolean') {
    if (typeof value !== 'boolean') throw new Error(`「${path}」必须是 true / false`);
    return value;
  }
  if (rule.type === 'stringArray' || rule.type === 'idArray') {
    if (!Array.isArray(value)) throw new Error(`「${path}」必须是列表`);
    const items = value.map((item) => String(item).trim()).filter(Boolean);
    if (rule.type === 'idArray' && items.some((item) => !/^\d+$/.test(item))) {
      throw new Error(`「${path}」只能放数字 id`);
    }
    return [...new Set(items)];
  }
  if (rule.type === 'range') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`「${path}」必须是 {min,max}`);
    const min = checkValue(`${path}.min`, { type: 'ms', min: rule.min, max: rule.max }, value.min, problems);
    const max = checkValue(`${path}.max`, { type: 'ms', min: rule.min, max: rule.max }, value.max, problems);
    if (min > max) throw new Error(`「${path}」的 min 不能大于 max`);
    return { min, max };
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`「${path}」必须是数字`);
  if (rule.type === 'probability' && (value < 0 || value > 1)) throw new Error(`「${path}」必须在 0~1 之间`);
  if (path.startsWith('messageInjection.') && (!Number.isInteger(value) || value < rule.min || value > rule.max)) {
    throw new Error(path + ' 必须是 ' + rule.min + ' 到 ' + rule.max + ' 之间的整数');
  }
  const clamped = Math.min(rule.max ?? value, Math.max(rule.min ?? value, value));
  if (clamped !== value) problems.push(`${path}=${value} 超出 ${rule.min}~${rule.max}，按 ${clamped} 生效`);
  if (rule.type === 'ms' || rule.type === 'count') return Math.round(clamped);
  return clamped;
}

/**
 * 解析一份调度配置：预设打底 → 平台档案覆盖 → 严格校验。
 *
 * @param {object} [raw] 平台档案的 `scheduling:` 段（可含 `preset`）
 * @param {{preset?: string, source?: string}} [opts]
 * @returns {{config: object, preset: string, problems: string[]}}
 */
export function resolveSchedulingConfig(raw = {}, { preset, source = '平台档案' } = {}) {
  const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  // 档案里写的比调用方给的建议更具体：`preset` 参数只是「没写时用哪档」的默认值。
  const chosen = String(body.preset ?? preset ?? DEFAULT_PRESET).trim() || DEFAULT_PRESET;
  if (!SCHEDULING_PRESETS.includes(chosen)) {
    throw new Error(`${source} 的 preset「${chosen}」不存在（可选：${SCHEDULING_PRESETS.join(' / ')}）`);
  }
  const config = clone(SCHEDULING_PRESET_VALUES[chosen]);
  const problems = [];
  const flat = flatten(body);
  for (const [path, value] of Object.entries(flat)) {
    if (path === 'preset') continue;
    const rule = SCHEDULING_SCHEMA[path];
    if (!rule) {
      const near = nearestKey(path);
      const hint = near ? `，是不是「${near}」？` : '';
      throw new Error(`${source} 不支持字段「${path}」${hint}；同段可用：${siblingsOf(path).join('、') || '（无）'}`);
    }
    assign(config, path, checkValue(path, rule, value, problems));
  }
  const inject = config.messageInjection;
  if (inject.wakeMessageLimit > inject.unreadLimit) throw new Error('wakeMessageLimit 不能大于 unreadLimit');
  if (inject.staleSilentMinutes < inject.staleChatMinutes) throw new Error('staleSilentMinutes 不能小于 staleChatMinutes');
  return { config, preset: chosen, problems };
}

/**
 * 调度配置 → 引擎策略（dispatcher / pace / heat 读的那一份）。
 *
 * 只翻译当前引擎真的会读的字段；`presence` / `steer` / `delivery` / `turn`
 * 原样带出，由调度器与投递口按需读取。
 */
export function toEnginePolicy(config) {
  const cfg = config ?? DEFAULT_SCHEDULING;
  const perHour = cfg.budget?.wakesPerHour ?? DEFAULT_SCHEDULING.budget.wakesPerHour;
  return {
    batching: {
      direct: { quietMs: cfg.batch.directMs, maxWaitMs: cfg.batch.directMs },
      ambient: { quietMs: cfg.batch.quietMs, maxWaitMs: cfg.batch.maxWaitMs },
    },
    pacing: {
      direct: { capacity: 3, refillMs: 20000 },
      ambient: { capacity: 6, refillMs: 300000 },
      cooldownMs: cfg.pacing.cooldownMs,
      hotCooldownMs: cfg.pacing.hotCooldownMs,
      ambientIntervalMs: cfg.pacing.ambientIntervalMs,
      replyDelayMs: cfg.pacing.replyDelayMs,
    },
    backlog: { enabled: cfg.trigger.events.backlog, wakeAfter: cfg.trigger.backlogCount },
    heat: {
      windowMs: 180000,
      hotMessages: 5,
      maxWakesPerHour: perHour,
      ambientCapacity: 3,
      injectAmbient: true,
    },
    trigger: cfg.trigger,
    wake: cfg.wake,
    messageInjection: cfg.messageInjection,
    budget: cfg.budget,
    presence: cfg.presence,
    spin: cfg.spin,
    steer: cfg.steer,
    delivery: cfg.delivery,
    turn: cfg.turn,
    skipProbability: cfg.pacing.skipProbability,
  };
}

/** 下拉选项：两套预设 + 自定义（只有当前值不等于任何预设时才落到这一项）。 */
export const SCHEDULING_PRESET_CHOICES = Object.freeze([
  { value: 'social-v2', label: '仿真二代' },
  { value: 'social-v1', label: '仿真一代' },
  { value: 'custom', label: '自定义' },
]);

/** 配置 → 扁平值（区间仍是一整块 `{min,max}`，数组仍是数组）。控件层的拆合归页面。 */
export function schedulingToFlat(config = DEFAULT_SCHEDULING) {
  return clone(flatten(config));
}

function sameValue(a, b) {
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    return ka.every((key) => sameValue(a[key], b[key]));
  }
  return a === b;
}

/** 当前值正好等于哪个预设；都不等于时返回 `custom`。 */
export function presetOfScheduling(config = DEFAULT_SCHEDULING) {
  const flat = flatten(config);
  for (const name of SCHEDULING_PRESETS) {
    const presetFlat = flatten(SCHEDULING_PRESET_VALUES[name]);
    if (Object.keys(presetFlat).every((path) => sameValue(flat[path], presetFlat[path]))) return name;
  }
  return 'custom';
}

/**
 * 与某个预设的差异（只留不同的叶子，嵌套形状）。
 *
 * 写盘时用：预设本身写 `preset:`，其余只落与预设不同的键，档案里看得见「改了什么」。
 */
export function schedulingPresetDiff(config = DEFAULT_SCHEDULING, preset = DEFAULT_PRESET) {
  const base = SCHEDULING_PRESET_VALUES[preset] ?? SCHEDULING_PRESET_VALUES[DEFAULT_PRESET];
  const flat = flatten(config);
  const baseFlat = flatten(base);
  const diff = {};
  for (const [path, value] of Object.entries(flat)) {
    if (sameValue(value, baseFlat[path])) continue;
    assign(diff, path, clone(value));
  }
  return diff;
}

/**
 * 扁平值 → 嵌套补丁（控制台 PUT 的 `values`）。
 *
 * 未登记的键当场报错，与 `resolveSchedulingConfig` 同一套说辞：页面不该把拼错的键静默丢掉。
 */
export function schedulingPatchFromFlat(values = {}) {
  if (!values || typeof values !== 'object' || Array.isArray(values)) throw new Error('values 必须是对象');
  const patch = {};
  for (const [path, value] of Object.entries(migrateSpin(values))) {
    const rule = SCHEDULING_SCHEMA[path];
    if (!rule) {
      const near = nearestKey(path);
      const hint = near ? `，是不是「${near}」？` : '';
      throw new Error(`不支持字段「${path}」${hint}；同段可用：${siblingsOf(path).join('、') || '（无）'}`);
    }
    assign(patch, path, value);
  }
  return patch;
}

/** 字段归哪一组：按路径首段。 */
function groupOf(path) {
  if (path.startsWith('spin.')) return path.split('.').slice(0, 2).join('.');
  return path.split('.')[0];
}

function groupPageOf(group) {
  return SCHEDULING_GROUPS.find((item) => item.id === group)?.page ?? 'scheduling';
}

/** 字段落在哪一页：整组跟着组走，`BEHAVIOR_PAGE_FIELDS` 里的单字段例外。 */
function pageOf(path) {
  if (BEHAVIOR_PAGE_FIELDS.has(path)) return 'behavior';
  return groupPageOf(groupOf(path));
}

function gateAllows(path, { capabilities = [], events = [] } = {}) {
  const gate = FIELD_GATES[path];
  if (!gate) return true;
  if (gate.capability) {
    const list = Array.isArray(capabilities) ? capabilities : [];
    // 空清单 = 没声明过能力：老档案一律放行，声明了才严格按清单。
    if (list.length && !list.includes(gate.capability)) return false;
  }
  if (gate.event) {
    const list = Array.isArray(events) ? events : [];
    if (!list.includes(gate.event)) return false;
  }
  return true;
}

/** 单个 schema 字段 → 一个或两个表单控件（区间拆 min/max）。 */
function specItemsOf(path, rule, { flat, base }) {
  const meta = SCHEDULING_FIELDS[path] ?? {};
  const label = meta.label ?? path;
  const changed = !sameValue(flat[path], base[path]);
  if (rule.type === 'range') {
    const value = flat[path] ?? { min: rule.min ?? 0, max: rule.max ?? 0 };
    const presetValue = base[path] ?? { min: rule.min ?? 0, max: rule.max ?? 0 };
    return [
      {
        type: 'number', name: `${path}.min`, label: `${label}（最短）`, hint: meta.hint ?? '',
        min: rule.min, max: rule.max, step: 1000, unit: '毫秒',
        value: value.min, presetValue: presetValue.min,
        changed: !sameValue(value.min, presetValue.min),
      },
      {
        type: 'number', name: `${path}.max`, label: `${label}（最长）`, hint: '',
        min: rule.min, max: rule.max, step: 1000, unit: '毫秒',
        value: value.max, presetValue: presetValue.max,
        changed: !sameValue(value.max, presetValue.max),
      },
    ];
  }
  if (rule.type === 'boolean') {
    return [{ type: 'switch', name: path, label, hint: meta.hint ?? '', value: flat[path] === true, presetValue: base[path] === true, changed }];
  }
  if (rule.type === 'enum') {
    // 控制台的 select 要 `options: [{ value, label }]`；只给 `values` 会渲染成一个空下拉。
    const labels = SCHEDULING_VALUE_LABELS[path] ?? {};
    const options = (rule.values ?? []).map((value) => ({ value, label: labels[value] ?? value }));
    return [{ type: 'select', name: path, label, hint: meta.hint ?? '', values: rule.values, options, value: flat[path], presetValue: base[path], changed }];
  }
  if (rule.type === 'stringArray' || rule.type === 'idArray') {
    return [{ type: 'textarea', name: path, label, hint: meta.hint ?? '', value: Array.isArray(flat[path]) ? flat[path] : [], presetValue: base[path] ?? [], changed }];
  }
  return [{
    type: 'number', name: path, label, hint: meta.hint ?? '',
    min: rule.min, max: rule.max,
    step: rule.type === 'probability' ? 0.05 : 1,
    unit: rule.type === 'ms' ? '毫秒' : '',
    value: flat[path], presetValue: base[path], changed,
  }];
}

/**
 * 调度页的字段清单（含分组标题）。
 *
 * 只出「调度页」的字段：触发面与引用开关挂在行为表现页（`behaviorSchedulingSpecs`），
 * 存储仍是同一份 `scheduling:` 段。
 */
export function schedulingFieldSpecs(config = DEFAULT_SCHEDULING, { preset = DEFAULT_PRESET } = {}) {
  const flat = flatten(config);
  const base = flatten(SCHEDULING_PRESET_VALUES[preset] ?? SCHEDULING_PRESET_VALUES[DEFAULT_PRESET]);
  const out = [];
  let current = '';
  for (const [path, rule] of Object.entries(SCHEDULING_SCHEMA)) {
    if (pageOf(path) !== 'scheduling') continue;
    const group = groupOf(path);
    if (group !== current) {
      current = group;
      const info = SCHEDULING_GROUPS.find((item) => item.id === group) ?? { id: group, title: group, hint: '' };
      out.push({ type: 'section', name: `section.${group}`, card: true, collapsed: group.startsWith('spin.'), label: info.title, hint: info.hint });
    }
    const items = specItemsOf(path, rule, { flat, base });
    if (group.startsWith('spin.') && ['ms', 'range'].includes(rule.type)) {
      for (const item of items) Object.assign(item, { scale: 60000, unit: '分钟' });
    }
    out.push(...items);
  }
  return out;
}

/**
 * 行为表现页上的调度字段：触发面 + 引用开关。
 *
 * 平台没声明 `at`/`quote` 能力时对应开关不出现；拍一拍要平台声明 `events: [poke]`。
 */
export function behaviorSchedulingSpecs(config = DEFAULT_SCHEDULING, { preset = DEFAULT_PRESET, capabilities = [], events = [] } = {}) {
  const flat = flatten(config);
  const base = flatten(SCHEDULING_PRESET_VALUES[preset] ?? SCHEDULING_PRESET_VALUES[DEFAULT_PRESET]);
  const gate = { capabilities, events };
  const trigger = SCHEDULING_GROUPS.find((item) => item.id === 'trigger');
  const out = [{ type: 'section', name: 'section.trigger', card: true, label: trigger?.title ?? '触发面', hint: trigger?.hint ?? '' }];
  for (const [path, rule] of Object.entries(SCHEDULING_SCHEMA)) {
    if (pageOf(path) !== 'behavior' || groupOf(path) !== 'trigger') continue;
    if (!gateAllows(path, gate)) continue;
    out.push(...specItemsOf(path, rule, { flat, base }));
  }
  const quoted = [];
  for (const [path, rule] of Object.entries(SCHEDULING_SCHEMA)) {
    if (!BEHAVIOR_PAGE_FIELDS.has(path)) continue;
    if (!gateAllows(path, gate)) continue;
    quoted.push(...specItemsOf(path, rule, { flat, base }));
  }
  if (quoted.length) {
    out.push({ type: 'section', name: 'section.quote', card: true, label: '引用', hint: '平台有引用能力才出现；0 = 不回引用。' });
    out.push(...quoted);
  }
  return out;
}

/** 行为表现页可写的调度扁平值：与 `behaviorSchedulingSpecs()` 的字段一一对应。 */
export function behaviorSchedulingValues(config = DEFAULT_SCHEDULING, { capabilities = [], events = [] } = {}) {
  const flat = flatten(config);
  const out = {};
  for (const [path, value] of Object.entries(flat)) {
    if (pageOf(path) !== 'behavior') continue;
    if (!gateAllows(path, { capabilities, events })) continue;
    out[path] = value;
  }
  return out;
}

