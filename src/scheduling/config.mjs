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
  'delivery.quoteProbability': { type: 'probability' },
  'delivery.gapMs': { type: 'range', min: 0, max: 60000 },
  'delivery.maxMessageChars': { type: 'count', min: 1, max: 20000 },
  'delivery.mergeHalves': { type: 'boolean' },
  'delivery.maxMessagesPerReply': { type: 'count', min: 0, max: 50 },
  'delivery.longGapProbability': { type: 'probability' },

  'turn.maxMs': { type: 'ms', min: 1000, max: 3600000 },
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
    budget: { wakesPerHour: { idle: 0, warm: 0, hot: 0 } },
    spin: { afterMs: 360000, probability: 0.25, cooldownMs: 1800000 },
    pacing: { skipProbability: 0.15, cooldownMs: 0, replyDelayMs: { min: 2000, max: 8000 } },
    steer: { gapMs: 800, graceMs: 60000, maxPerTurn: 0 },
    interrupt: { mode: 'off' },
    delivery: { mode: 'forward', quoteProbability: 0, gapMs: { min: 1000, max: 3000 }, maxMessageChars: 500, mergeHalves: false, maxMessagesPerReply: 8, longGapProbability: 0.1 },
    turn: { maxMs: 60000 },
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
    budget: { wakesPerHour: { idle: 4, warm: 8, hot: 12 } },
    spin: { afterMs: 1800000, probability: 0.2, cooldownMs: 5400000 },
    pacing: { skipProbability: 0, cooldownMs: 0, replyDelayMs: { min: 1200, max: 3000 } },
    steer: { gapMs: 800, graceMs: 60000, maxPerTurn: 3 },
    interrupt: { mode: 'steer' },
    delivery: { mode: 'tool', quoteProbability: 0.15, gapMs: { min: 800, max: 6000 }, maxMessageChars: 500, mergeHalves: false, maxMessagesPerReply: 8, longGapProbability: 0.2 },
    turn: { maxMs: 600000 },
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
    presence: cfg.presence,
    spin: cfg.spin,
    steer: cfg.steer,
    interrupt: cfg.interrupt,
    delivery: cfg.delivery,
    turn: cfg.turn,
    skipProbability: cfg.pacing.skipProbability,
  };
}

/** 给控制台/show 用的扁平行：路径、类型、当前值、预设值。 */
export function schedulingFieldSpecs(config = DEFAULT_SCHEDULING) {
  const flat = flatten(config);
  return Object.entries(SCHEDULING_SCHEMA).map(([path, rule]) => ({
    path,
    type: rule.type,
    values: rule.values,
    min: rule.min,
    max: rule.max,
    value: flat[path],
  }));
}
