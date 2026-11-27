// 调度配置：一份 schema、两档预设、一条解析链。
//
// 平台只声明「这个平台想怎么在场」，不声明「内核怎么调度」。所有取值都落在下面这张
// SCHEMA 里；不在表里的键一律报错，错误信息由本表现场生成（同段允许键 + 最近邻），
// 不做旧键→新键的映射——改完的键在运行时不存在。
//
// 预设只决定手感参数，不改变机制：`social-v1` 与 `social-v2` 的差别是
// 「触发多稀疏、说不说话、怎么说话」，不是两套实现。

/** 预设档位。默认 `social-v2`；平台档案可用 `scheduling.preset` 覆盖。 */
export const SCHEDULING_PRESETS = Object.freeze(['social-v1', 'social-v2']);

export const DEFAULT_PRESET = 'social-v2';

/** 字段表：`路径 → {type, 取值范围}`。控制台表单、严格校验、报错建议都读这一份。 */
export const SCHEDULING_SCHEMA = Object.freeze({
  'trigger.mode': { type: 'enum', values: ['everyMessage', 'mention+batch', 'batchOnly'] },
  // 触发面：哪些事件值得开一次回合。平台只决定「听什么」，不决定「怎么叫」。
  'trigger.events.private': { type: 'boolean' },
  'trigger.events.atMention': { type: 'boolean' },
  'trigger.events.quote': { type: 'boolean' },
  'trigger.events.nameMention': { type: 'boolean' },
  'trigger.events.question': { type: 'boolean' },
  'trigger.events.keyword': { type: 'boolean' },
  'trigger.events.poke': { type: 'boolean' },
  'trigger.events.anyMessage': { type: 'boolean' },
  'trigger.events.backlog': { type: 'boolean' },
  'trigger.events.silenceEnded': { type: 'boolean' },
  'trigger.events.idle': { type: 'boolean' },
  'trigger.events.probability': { type: 'probability' },
  'trigger.events.speakerIds': { type: 'idArray' },
  'trigger.events.keywords': { type: 'stringArray' },

  // 睡眠租约：不说话之后「什么时候再来」的兜底。模型可以用 deferred 指定更短的时间，
  // 这里管的是「没指定时」的默认值与「无限期潜水」的底线。
  'wake.infinite': { type: 'boolean' },
  'wake.sleepMs': { type: 'range', min: 0, max: 86400000 },
  'wake.noActionLimit': { type: 'count', min: 0, max: 100 },

  'batch.quietMs': { type: 'ms', min: 0, max: 600000 },
  'batch.maxWaitMs': { type: 'ms', min: 0, max: 600000 },

  // 一段的寿命：runMs 是硬顶，observeMs 是「段内静默多久结账」，checkMs 是段内回看节奏。
  'presence.runMs': { type: 'range', min: 0, max: 86400000 },
  'presence.checkMs': { type: 'range', min: 0, max: 600000 },
  'presence.maxExchanges': { type: 'count', min: 0, max: 100 },
  'presence.waitMs': { type: 'ms', min: 0, max: 600000 },
  'presence.observeMs': { type: 'ms', min: 0, max: 3600000 },

  'budget.wakesPerHour.idle': { type: 'count', min: 0, max: 600 },
  'budget.wakesPerHour.warm': { type: 'count', min: 0, max: 600 },
  'budget.wakesPerHour.hot': { type: 'count', min: 0, max: 600 },
  // 账号级的发言上限：从前是 config.json 的 limits.send，现在归平台调度段（0 = 不限）。
  'budget.sendPerMinute': { type: 'count', min: 0, max: 1000 },
  'budget.sendPerHour': { type: 'count', min: 0, max: 100000 },

  'spin.afterMs': { type: 'ms', min: 0, max: 86400000 },
  'spin.probability': { type: 'probability' },
  'spin.cooldownMs': { type: 'ms', min: 0, max: 86400000 },

  'pacing.skipProbability': { type: 'probability' },
  'pacing.cooldownMs': { type: 'ms', min: 0, max: 600000 },
  'pacing.replyDelayMs': { type: 'range', min: 0, max: 600000 },

  'steer.gapMs': { type: 'ms', min: 0, max: 600000 },
  'steer.graceMs': { type: 'ms', min: 0, max: 600000 },
  'steer.maxPerTurn': { type: 'count', min: 0, max: 20 },

  'interrupt.mode': { type: 'enum', values: ['steer', 'preempt', 'off'] },

  'delivery.mode': { type: 'enum', values: ['tool', 'forward'] },
  // 引用：要不要带「回复某条消息」的气泡。一对一没有「在回哪句」的歧义，私聊默认不带。
  'delivery.allowQuote': { type: 'boolean' },
  'delivery.noQuoteInPrivate': { type: 'boolean' },
  'delivery.gapMs': { type: 'range', min: 0, max: 60000 },
  'delivery.maxMessageChars': { type: 'count', min: 1, max: 20000 },
  'delivery.mergeHalves': { type: 'boolean' },
  'delivery.maxMessagesPerReply': { type: 'count', min: 0, max: 50 },
  'delivery.longGapProbability': { type: 'probability' },

  'turn.maxMs': { type: 'ms', min: 1000, max: 3600000 },
  // 有工具在跑时的静默上限：超过它没有任何动静就按超时结算（工具本身不会被中断）。
  'turn.toolSilenceMs': { type: 'ms', min: 30000, max: 1800000 },
  // 「稍后再说」的窗口：从前是行为段的 deferred 三键，现在与回合时长同属调度段。
  'turn.deferred.enabled': { type: 'boolean' },
  'turn.deferred.minQuietMs': { type: 'ms', min: 0, max: 3600000 },
  'turn.deferred.maxQuietMs': { type: 'ms', min: 0, max: 86400000 },
});

/** 控制台分组：顺序即页面顺序，一次渲染成一张卡。`page` 决定这一组落在哪一页。 */
export const SCHEDULING_GROUPS = Object.freeze([
  // 触发面是「听什么」，与语感、表情包同属行为表现页；存储仍在 scheduling 段。
  { id: 'trigger', title: '触发面', page: 'behavior', hint: '哪些事件值得开一次回合；模式决定「逐条看」还是「攒一批再看」。' },
  { id: 'wake', title: '睡眠租约', hint: '不说话之后什么时候再来：默认时长、无限潜水的底线、连续无动作的天花板。' },
  { id: 'batch', title: '攒批', hint: '连着几条消息合成一次唤醒的静默窗与最长等待。' },
  { id: 'presence', title: '在场', hint: '一段的寿命：跑多久、隔多久回看一眼、最多来回几次、段内静默多久结账。' },
  { id: 'budget', title: '额度', hint: '每小时的唤醒上限（0 = 不限），以及账号级的每分钟/每小时发言上限。' },
  { id: 'spin', title: '冷场与试探', hint: '安静多久可以主动冒个泡、冒泡的概率与冷却。' },
  { id: 'pacing', title: '节奏', hint: '回复前的等待、两次开口之间的冷却、对积压的选择性沉默。' },
  { id: 'steer', title: '插话', hint: '回合进行中又来了消息：怎么追加、最多插几次。' },
  { id: 'delivery', title: '发送形态', hint: '分条还是整段、要不要引用、条间间隔与单条长度。' },
  { id: 'turn', title: '回合', hint: '单回合时长上限，以及「稍后再说」的窗口。' },
]);

/**
 * 字段的中文名与一句提醒：控制台不自己编文案，`schedulingFieldSpecs()` 直接取这一份。
 * 分组成员不在这里写（按路径前缀归组，`interrupt` 归「插话」）。
 */
export const SCHEDULING_FIELDS = Object.freeze({
  'trigger.mode': { label: '触发模式', hint: 'everyMessage 逐条看；mention+batch 被点到或攒够一批再看；batchOnly 只攒批。' },
  'trigger.events.private': { label: '私聊必回' },
  'trigger.events.atMention': { label: '被 @ 时' },
  'trigger.events.quote': { label: '被引用或回复时' },
  'trigger.events.nameMention': { label: '提到名字时' },
  'trigger.events.question': { label: '有人提问时' },
  'trigger.events.keyword': { label: '命中关键词时' },
  'trigger.events.poke': { label: '被拍一拍时' },
  'trigger.events.anyMessage': { label: '任何消息都算', hint: '一代手感：群里每句话都可能开一次回合。' },
  'trigger.events.backlog': { label: '积压时补看' },
  'trigger.events.silenceEnded': { label: '冷场结束时' },
  'trigger.events.idle': { label: '长期安静时主动开口' },
  'trigger.events.probability': { label: '额外触发概率', hint: '0 = 只看上面这些事件。' },
  'trigger.events.speakerIds': { label: '只认这些人的消息', hint: 'QQ 号，一行一个；空 = 所有人。' },
  'trigger.events.keywords': { label: '触发关键词', hint: '一行一个。' },

  'wake.infinite': { label: '允许无限期潜水', hint: '关掉就必须在 sleepMs 之内安排下一次。' },
  'wake.sleepMs': { label: '不说话后默认睡多久' },
  'wake.noActionLimit': { label: '连续无动作上限', hint: '连续这么多次醒来都没说话，就不再自己醒来。' },

  'batch.quietMs': { label: '攒批静默窗', hint: '最后一条消息之后静这么久才合并处理。' },
  'batch.maxWaitMs': { label: '攒批最长等待', hint: '从第一条算起，超过这个时间不再等。' },

  'presence.runMs': { label: '在场时长', hint: '一段最多能聊多久，到点结账退场。' },
  'presence.checkMs': { label: '段内回看间隔' },
  'presence.maxExchanges': { label: '一段最多来回几次' },
  'presence.waitMs': { label: '说完一句后等回复' },
  'presence.observeMs': { label: '说完话后的观察窗', hint: '窗内还算在场，窗过了就退场。' },

  'budget.wakesPerHour.idle': { label: '冷场唤醒 / 小时', hint: '0 = 不限。' },
  'budget.wakesPerHour.warm': { label: '温和唤醒 / 小时' },
  'budget.wakesPerHour.hot': { label: '热闹时唤醒 / 小时' },
  'budget.sendPerMinute': { label: '每分钟最多发几条', hint: '账号级上限；0 = 不限。' },
  'budget.sendPerHour': { label: '每小时最多发几条' },

  'spin.afterMs': { label: '安静多久后可冒泡' },
  'spin.probability': { label: '冒泡概率' },
  'spin.cooldownMs': { label: '冒泡冷却', hint: '上一次试探之后至少隔这么久。' },

  'pacing.skipProbability': { label: '选择性沉默概率', hint: '积压越多越容易先不说话。' },
  'pacing.cooldownMs': { label: '两次开口的最小间隔' },
  'pacing.replyDelayMs': { label: '回复前等待' },

  'steer.gapMs': { label: '插话最小间隔' },
  'steer.graceMs': { label: '收尾宽限' },
  'steer.maxPerTurn': { label: '单回合最多插几次', hint: '0 = 不插话。' },
  'interrupt.mode': { label: '插话方式', hint: 'steer 顺着说；preempt 打断重来；off 不插。' },

  'delivery.mode': { label: '发送方式', hint: 'tool 调工具发；forward 走平台转发。' },
  'delivery.allowQuote': { label: '允许引用', hint: '关掉后模型给了 replyTo 也会被丢掉。' },
  'delivery.noQuoteInPrivate': { label: '私聊不引用', hint: '一对一没有「在回哪句」的歧义，默认不带引用气泡。' },
  'delivery.gapMs': { label: '分条间隔' },
  'delivery.maxMessageChars': { label: '单条最长字数' },
  'delivery.mergeHalves': { label: '两半合并发送' },
  'delivery.maxMessagesPerReply': { label: '一次最多几条', hint: '0 = 不按条数截断。' },
  'delivery.longGapProbability': { label: '长间隔概率', hint: '偶尔拉长条间间隔，看起来更像人在打字。' },

  'turn.maxMs': { label: '单回合上限' },
  'turn.toolSilenceMs': { label: '工具有动静的间隔上限', hint: '工具还在跑时，超过这么久没有任何动静就按超时结算；工具本身不会被中断。' },
  'turn.deferred.enabled': { label: '允许「稍后再说」', hint: '关掉就只能当场回或当场沉默。' },
  'turn.deferred.minQuietMs': { label: '至少延后多久', hint: '太短的「一会儿」不算延后。' },
  'turn.deferred.maxQuietMs': { label: '最多延后多久', hint: '0 = 不能用「安静多久」这种说法。' },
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
  'trigger.mode': Object.freeze({ everyMessage: '每条都看', 'mention+batch': '被点到或攒批', batchOnly: '只攒批' }),
  'interrupt.mode': Object.freeze({ steer: '顺着说', preempt: '打断重来', off: '不插话' }),
  'delivery.mode': Object.freeze({ tool: '调工具发送', forward: '平台自动转发' }),
});

/**
 * 两档预设。数值取自 bridge 两代的真实默认值（一代 `social.*`、二代 `socialV2.*`），
 * 不是「调出来的好看值」：换平台时先照抄，跑过真实群再按需覆盖。
 */
export const SCHEDULING_PRESET_VALUES = Object.freeze({
  'social-v1': Object.freeze({
    trigger: {
      mode: 'everyMessage',
      events: {
        private: true, atMention: true, quote: true, nameMention: false,
        question: false, keyword: true, poke: false, anyMessage: true,
        backlog: false, silenceEnded: false, idle: false,
        probability: 0.1, speakerIds: [], keywords: ['机器人', '小助手', 'ai', 'bot'],
      },
    },
    wake: { infinite: true, sleepMs: { min: 300000, max: 7200000 }, noActionLimit: 3 },
    batch: { quietMs: 0, maxWaitMs: 15000 },
    presence: { runMs: { min: 900000, max: 1800000 }, checkMs: { min: 10000, max: 30000 }, maxExchanges: 12, waitMs: 0, observeMs: 0 },
    budget: { wakesPerHour: { idle: 0, warm: 0, hot: 0 }, sendPerMinute: 8, sendPerHour: 60 },
    spin: { afterMs: 360000, probability: 0.25, cooldownMs: 1800000 },
    pacing: { skipProbability: 0.15, cooldownMs: 0, replyDelayMs: { min: 2000, max: 8000 } },
    steer: { gapMs: 800, graceMs: 60000, maxPerTurn: 0 },
    interrupt: { mode: 'off' },
    delivery: { mode: 'forward', allowQuote: false, noQuoteInPrivate: true, gapMs: { min: 1000, max: 3000 }, maxMessageChars: 500, mergeHalves: false, maxMessagesPerReply: 8, longGapProbability: 0.1 },
    turn: { maxMs: 60000, toolSilenceMs: 120000, deferred: { enabled: true, minQuietMs: 60000, maxQuietMs: 600000 } },
  }),
  'social-v2': Object.freeze({
    trigger: {
      mode: 'mention+batch',
      events: {
        private: true, atMention: true, quote: true, nameMention: true,
        question: true, keyword: true, poke: true, anyMessage: false,
        backlog: true, silenceEnded: true, idle: false,
        probability: 0, speakerIds: [], keywords: ['机器人', '小助手', 'ai', 'bot'],
      },
    },
    wake: { infinite: true, sleepMs: { min: 300000, max: 7200000 }, noActionLimit: 3 },
    batch: { quietMs: 4000, maxWaitMs: 8000 },
    // 说完话只留观察窗：窗内还在场，窗过了就退场，普通消息照常按触发面叫醒。
    presence: { runMs: { min: 1800000, max: 1800000 }, checkMs: { min: 30000, max: 30000 }, maxExchanges: 12, waitMs: 45000, observeMs: 300000 },
    budget: { wakesPerHour: { idle: 4, warm: 8, hot: 12 }, sendPerMinute: 10, sendPerHour: 140 },
    spin: { afterMs: 1800000, probability: 0.2, cooldownMs: 5400000 },
    pacing: { skipProbability: 0, cooldownMs: 0, replyDelayMs: { min: 1200, max: 3000 } },
    steer: { gapMs: 800, graceMs: 60000, maxPerTurn: 3 },
    interrupt: { mode: 'steer' },
    delivery: { mode: 'tool', allowQuote: true, noQuoteInPrivate: true, gapMs: { min: 800, max: 6000 }, maxMessageChars: 500, mergeHalves: false, maxMessagesPerReply: 8, longGapProbability: 0.2 },
    turn: { maxMs: 600000, toolSilenceMs: 120000, deferred: { enabled: true, minQuietMs: 60000, maxQuietMs: 600000 } },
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

/** 扁平路径 → 值（schema 里登记的叶子不再下钻，`presence.holdMs` 这种区间仍是一整块）。 */
function flatten(raw, prefix = '', out = {}) {
  for (const [key, value] of Object.entries(raw)) {
    const path = prefix ? `${prefix}.${key}` : key;
    const isLeaf = Boolean(SCHEDULING_SCHEMA[path]);
    if (!isLeaf && value && typeof value === 'object' && !Array.isArray(value)) flatten(value, path, out);
    else out[path] = value;
  }
  return out;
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
  return { config, preset: chosen, problems };
}

/**
 * 调度配置 → 引擎策略（dispatcher / pace / heat 读的那一份）。
 *
 * 只翻译当前引擎真的会读的字段；`presence` / `observe` / `steer` / `delivery` / `turn`
 * 原样带出，等对应机制接上再读，避免「写进去却悄悄不生效」。
 */
export function toEnginePolicy(config) {
  const cfg = config ?? DEFAULT_SCHEDULING;
  const perHour = cfg.budget?.wakesPerHour ?? DEFAULT_SCHEDULING.budget.wakesPerHour;
  return {
    adaptiveDebounce: true,
    batching: {
      // 被人直接找上门不攒批：延迟只会让「在吗」变成「人呢」。
      direct: { quietMs: 0, maxWaitMs: 0 },
      ambient: { quietMs: cfg.batch.quietMs, maxWaitMs: cfg.batch.maxWaitMs },
    },
    pacing: {
      direct: { capacity: 3, refillMs: 20000 },
      ambient: { capacity: 6, refillMs: 300000 },
      cooldownMs: cfg.pacing.cooldownMs,
      replyDelayMs: cfg.pacing.replyDelayMs,
    },
    backlog: { enabled: true, wakeAfter: 3, quietMs: 60000 },
    heat: {
      windowMs: 180000,
      hotMessages: 5,
      maxWakesPerHour: perHour,
      ambientCapacity: 3,
      injectAmbient: true,
    },
    trigger: cfg.trigger,
    wake: cfg.wake,
    budget: cfg.budget,
    presence: cfg.presence,
    spin: cfg.spin,
    steer: cfg.steer,
    interrupt: cfg.interrupt,
    delivery: cfg.delivery,
    turn: cfg.turn,
    skipProbability: cfg.pacing.skipProbability,
  };
}

/** 下拉选项：两档预设 + 自定义（只有当前值不等于任何预设时才落到这一项）。 */
export const SCHEDULING_PRESET_CHOICES = Object.freeze([
  { value: 'social-v2', label: '二代手感（social-v2）' },
  { value: 'social-v1', label: '一代手感（social-v1）' },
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

/** 当前值正好等于哪一档预设；都不等于时返回 `custom`。 */
export function presetOfScheduling(config = DEFAULT_SCHEDULING) {
  const flat = flatten(config);
  for (const name of SCHEDULING_PRESETS) {
    const presetFlat = flatten(SCHEDULING_PRESET_VALUES[name]);
    if (Object.keys(presetFlat).every((path) => sameValue(flat[path], presetFlat[path]))) return name;
  }
  return 'custom';
}

/**
 * 与某档预设的差异（只留不同的叶子，嵌套形状）。
 *
 * 写盘时用：档位本身写 `preset:`，其余只落与预设不同的键，档案里看得见「改了什么」。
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
  for (const [path, value] of Object.entries(values)) {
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

/** 字段归哪一组：`interrupt` 归「插话」，其余按路径首段。 */
function groupOf(path) {
  const head = path.split('.')[0];
  return head === 'interrupt' ? 'steer' : head;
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
      out.push({ type: 'section', name: `section.${group}`, card: true, label: info.title, hint: info.hint });
    }
    out.push(...specItemsOf(path, rule, { flat, base }));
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

