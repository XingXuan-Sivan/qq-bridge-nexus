// 行为配置：一条解析链（会话覆盖 → 平台 behavior 段 → 内核兜底），没有「预设」这一层。
//
// 七组字段各管一件事：wake 谁能叫起一轮、pacing 什么时候发、suppress 什么时候宁可不说、
// delivery 怎么发、sticker 用不用表情、send 分条与限速、deferred 什么时候说「一会儿再说」。
// prompt 是平台语感提示词，内核没有默认文本，缺省为空串。
// 校验只做「形状与取值」；解析永远成功——缺什么往下取，不存在「档案不存在」这种故障态。

export const BEHAVIOR_GROUPS = Object.freeze([
  'wake', 'pacing', 'suppress', 'delivery', 'sticker', 'send', 'deferred',
]);

const SLANG_VALUES = Object.freeze(['none', 'group', 'all']);

function freezeRange(range) {
  return Object.freeze({ min: range.min, max: range.max });
}

function deepFreeze(value) {
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
    return Object.freeze(value);
  }
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) deepFreeze(item);
    return Object.freeze(value);
  }
  return value;
}

/** 内核兜底：只回直接指向（私聊 / @ / 引用 / 关键词），其余全关。 */
export const DEFAULT_BEHAVIOR = deepFreeze({
  wake: {
    private: true,
    at: true,
    quote: true,
    name: false,
    question: false,
    keyword: [],
    speakerIds: [],
    poke: false,
    anyMessage: false,
    backlog: false,
    silenceEnded: false,
    idle: false,
    probability: 0,
  },
  pacing: {
    replyDelayMs: { min: 0, max: 0 },
    presenceWindowMs: { min: 0, max: 0 },
    probeAfterMs: 0,
    idleAfterMs: 0,
    idleEveryMs: { min: 0, max: 0 },
  },
  suppress: {
    skipProbability: 0,
    idleSkipProbability: 1,
    cooldownMs: 0,
  },
  delivery: {
    ack: '',
    commands: true,
    slang: 'none',
    merge: false,
    forwardFinal: false,
  },
  // 表情包：开关、列表上限、是否进提示词（进去时随机抽几张）、收藏频率与单张体积上限。
  sticker: {
    enabled: false,
    maxListCount: 100,
    includeInPrompt: false,
    injectList: false,
    promptMaxStickers: 8,
    maxBytes: 10 * 1024 * 1024,
    collectEnabled: false,
    collectMaxPerMinute: 2,
    collectMaxPerHour: 10,
    collectMaxRemarkChars: 20,
  },
  // 分条：一次回几条、隔多久、单条多长。每分钟/每小时上限是账号级保护，留在系统配置的 limits.send。
  send: {
    burstEnabled: false,
    allowQuote: true,
    burstMaxMessages: 8,
    burstIntervalMs: { min: 1000, max: 3000 },
    longGapProbability: 0,
    longGapMs: { min: 5000, max: 10000 },
    maxMessageChars: 500,
    maxGapMs: 10000,
    gapBaseMs: 800,
    gapPerCharMs: 20,
  },
  // 延后回话：能不能说「一会儿再说」，以及「一会儿」的上下限。
  deferred: {
    enabled: true,
    minQuietMs: 0,
    maxQuietMs: 600000,
  },
  prompt: '',
});

// 字段类型表：校验与表单共用一份，避免「能存进去但读不出来」。
const FIELD_TYPES = Object.freeze({
  'wake.private': 'boolean',
  'wake.at': 'boolean',
  'wake.quote': 'boolean',
  'wake.name': 'boolean',
  'wake.question': 'boolean',
  'wake.keyword': 'stringArray',
  'wake.speakerIds': 'idArray',
  'wake.poke': 'boolean',
  'wake.anyMessage': 'boolean',
  'wake.backlog': 'boolean',
  'wake.silenceEnded': 'boolean',
  'wake.idle': 'boolean',
  'wake.probability': 'probability',
  'pacing.replyDelayMs': 'range',
  'pacing.presenceWindowMs': 'range',
  'pacing.probeAfterMs': 'ms',
  'pacing.idleAfterMs': 'ms',
  'pacing.idleEveryMs': 'range',
  'suppress.skipProbability': 'probability',
  'suppress.idleSkipProbability': 'probability',
  'suppress.cooldownMs': 'ms',
  'delivery.ack': 'string',
  'delivery.commands': 'boolean',
  'delivery.slang': 'slang',
  'delivery.merge': 'boolean',
  'delivery.forwardFinal': 'boolean',
  'sticker.enabled': 'boolean',
  'sticker.maxListCount': 'count',
  'sticker.includeInPrompt': 'boolean',
  'sticker.injectList': 'boolean',
  'sticker.promptMaxStickers': 'count',
  'sticker.maxBytes': 'bytes',
  'sticker.collectEnabled': 'boolean',
  'sticker.collectMaxPerMinute': 'count',
  'sticker.collectMaxPerHour': 'count',
  'sticker.collectMaxRemarkChars': 'count',
  'send.burstEnabled': 'boolean',
  'send.allowQuote': 'boolean',
  'send.burstMaxMessages': 'count',
  'send.burstIntervalMs': 'range',
  'send.longGapProbability': 'probability',
  'send.longGapMs': 'range',
  'send.maxMessageChars': 'count',
  'send.maxGapMs': 'ms',
  'send.gapBaseMs': 'ms',
  'send.gapPerCharMs': 'ms',
  'deferred.enabled': 'boolean',
  'deferred.minQuietMs': 'ms',
  'deferred.maxQuietMs': 'ms',
});

export const BEHAVIOR_PROMPT_KEY = 'prompt';

function fieldPath(group, field) {
  return `${group}.${field}`;
}

function checkProbability(value, path) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`「${path}」必须是 0~1 的数`);
  }
  return value;
}

function checkMs(value, path) {
  if (!Number.isInteger(value) || value < 0) throw new Error(`「${path}」必须是非负整数（毫秒）`);
  return value;
}

function checkCount(value, path) {
  if (!Number.isInteger(value) || value < 0) throw new Error(`「${path}」必须是非负整数`);
  return value;
}

// 单张表情的字节数：窄了会挡住正常表情，宽了 base64 会撑爆网关单条消息上限。
const MIN_BYTES = 256 * 1024;
const MAX_BYTES = 40 * 1024 * 1024;

function checkBytes(value, path) {
  checkCount(value, path);
  return Math.min(MAX_BYTES, Math.max(MIN_BYTES, value));
}

function checkRange(value, path) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`「${path}」必须是范围`);
  const min = checkMs(value.min, `${path}.min`);
  const max = checkMs(value.max, `${path}.max`);
  if (min > max) throw new Error(`「${path}」的 min 不能大于 max`);
  return { min, max };
}

function checkStringArray(value, path) {
  if (!Array.isArray(value)) throw new Error(`「${path}」必须是数组`);
  return value.map((item) => {
    const text = String(item ?? '').trim();
    if (!text) throw new Error(`「${path}」里不能有空值`);
    return text;
  });
}

function normalizeGroup(group, raw, source) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${source} 不支持字段「${group}」`);
  const base = DEFAULT_BEHAVIOR[group];
  const out = {};
  for (const key of Object.keys(raw)) {
    const path = fieldPath(group, key);
    if (!Object.hasOwn(FIELD_TYPES, path)) throw new Error(`${source} 不支持字段「${path}」`);
    const value = raw[key];
    // null 表示「取上一层」，校验层直接略过，由 mergeBehavior 负责回落。
    if (value === null) continue;
    const type = FIELD_TYPES[path];
    if (type === 'boolean') {
      if (typeof value !== 'boolean') throw new Error(`「${path}」必须是 true 或 false`);
      out[key] = value;
    } else if (type === 'probability') {
      out[key] = checkProbability(value, path);
    } else if (type === 'ms') {
      out[key] = checkMs(value, path);
    } else if (type === 'count') {
      out[key] = checkCount(value, path);
    } else if (type === 'bytes') {
      out[key] = checkBytes(value, path);
    } else if (type === 'range') {
      out[key] = checkRange(value, path);
    } else if (type === 'string') {
      if (typeof value !== 'string') throw new Error(`「${path}」必须是字符串`);
      out[key] = value;
    } else if (type === 'slang') {
      if (!SLANG_VALUES.includes(value)) throw new Error(`「delivery.slang」只能是 none / group / all`);
      out[key] = value;
    } else if (type === 'stringArray') {
      out[key] = checkStringArray(value, path);
    } else if (type === 'idArray') {
      out[key] = checkStringArray(value, path).map((item) => String(item));
    }
  }
  return { ...base, ...out };
}

/**
 * 规范化一份行为配置：补全缺省字段、校验未知字段与取值、深冻结。
 *
 * `source` 只进报错文案（「会话覆盖」「platform.yml 的 behavior 段」），方便定位是哪一层写错。
 */
export function normalizeBehavior(raw, { source = '行为配置' } = {}) {
  if (raw === undefined || raw === null) return DEFAULT_BEHAVIOR;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${source} 必须是对象`);
  const out = {};
  for (const key of Object.keys(raw)) {
    if (BEHAVIOR_GROUPS.includes(key)) {
      out[key] = normalizeGroup(key, raw[key], source);
      continue;
    }
    if (key === BEHAVIOR_PROMPT_KEY) {
      const value = raw[key];
      if (value === null) {
        out[key] = '';
        continue;
      }
      if (typeof value !== 'string') throw new Error(`「${BEHAVIOR_PROMPT_KEY}」必须是字符串`);
      out[key] = value;
      continue;
    }
    throw new Error(`${source} 不支持字段「${key}」`);
  }
  for (const group of BEHAVIOR_GROUPS) out[group] = out[group] ?? { ...DEFAULT_BEHAVIOR[group] };
  out[BEHAVIOR_PROMPT_KEY] = out[BEHAVIOR_PROMPT_KEY] ?? '';
  return deepFreeze(out);
}

/**
 * 校验一份「会话覆盖」：只认写了的字段，不补默认值，`null` 表示取上一层。
 *
 * 与 `normalizeBehavior` 的区别是不补缺省——覆盖层缺的字段必须交给平台默认，
 * 否则会话一旦保存覆盖，就把平台后续的调整整段冻住了。空对象视为没有覆盖。
 */
export function normalizeBehaviorOverride(raw, { source = '会话覆盖' } = {}) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${source}必须是对象`);
  const out = {};
  for (const key of Object.keys(raw)) {
    if (BEHAVIOR_GROUPS.includes(key)) {
      const value = raw[key];
      if (value === null) continue;
      if (typeof value !== 'object' || Array.isArray(value)) throw new Error(`${source}.${key} 必须是对象`);
      const normalized = normalizeGroup(key, value, source);
      const picked = {};
      for (const field of Object.keys(value)) {
        if (value[field] === null) continue;
        if (!Object.hasOwn(normalized, field)) throw new Error(`${source} 不支持字段「${fieldPath(key, field)}」`);
        picked[field] = normalized[field];
      }
      if (Object.keys(picked).length) out[key] = picked;
      continue;
    }
    if (key === BEHAVIOR_PROMPT_KEY) {
      if (raw[key] === null) continue;
      if (typeof raw[key] !== 'string') throw new Error(`「${BEHAVIOR_PROMPT_KEY}」必须是字符串`);
      out[BEHAVIOR_PROMPT_KEY] = raw[key];
      continue;
    }
    throw new Error(`${source} 不支持字段「${key}」`);
  }
  return Object.keys(out).length ? deepFreeze(out) : null;
}

/**
 * 逐字段合并：`override` 里写了的覆盖 `base`，数组整体替换，`null` 取 `base`。
 * 合并结果再走一次 normalize，保证形状完整且冻结。
 */
export function mergeBehavior(base, override) {
  const left = base && typeof base === 'object' ? base : DEFAULT_BEHAVIOR;
  if (override === undefined || override === null) return normalizeBehavior(left);
  if (typeof override !== 'object' || Array.isArray(override)) throw new Error('行为覆盖必须是对象');
  const merged = {};
  for (const group of BEHAVIOR_GROUPS) {
    const from = left[group] && typeof left[group] === 'object' ? left[group] : DEFAULT_BEHAVIOR[group];
    const over = override[group];
    const next = { ...from };
    if (over && typeof over === 'object' && !Array.isArray(over)) {
      for (const [key, value] of Object.entries(over)) {
        if (value === null) continue;
        next[key] = value;
      }
    } else if (over !== undefined && over !== null) {
      throw new Error(`「${group}」必须是对象`);
    }
    merged[group] = next;
  }
  const prompt = override[BEHAVIOR_PROMPT_KEY] === undefined || override[BEHAVIOR_PROMPT_KEY] === null
    ? (typeof left[BEHAVIOR_PROMPT_KEY] === 'string' ? left[BEHAVIOR_PROMPT_KEY] : '')
    : override[BEHAVIOR_PROMPT_KEY];
  merged[BEHAVIOR_PROMPT_KEY] = prompt;
  return normalizeBehavior(merged, { source: '行为覆盖' });
}

// ── 控制台表单声明 ───────────────────────────────────────────────────────────
// 字段名用下划线路径（`wake_at`、`pacing_replyDelayMs_min`），`path` 是同义的点号路径，
// 控制台据此把扁平表单值还原成嵌套对象。标签一律写成问句，不暴露字段名。

const GROUP_TITLES = Object.freeze({
  wake: { title: '什么样的消息会回', hint: '勾选哪些消息能叫起一轮回合；都不勾就只在私聊里回。' },
  pacing: { title: '回复快慢与在场节奏', hint: '0 表示不做限制；毫秒。' },
  suppress: { title: '什么时候宁可不说', hint: '只会让回答更少，不会更多。' },
  delivery: { title: '发出去的方式', hint: '回执、命令、黑话与回合结束的收尾。' },
  sticker: { title: '表情包', hint: '用不用收藏表情、列表给多少、收藏频率与单张体积上限。' },
  send: { title: '分条', hint: '一次回几条、隔多久、单条多长。' },
  deferred: { title: '延后回话', hint: '想等一会儿再回时，至少要等多久、最多能等多久；毫秒。' },
});

const FIELD_LABELS = Object.freeze({
  'wake.private': { label: '私聊消息', hint: '一对一里每条都算叫到你。' },
  'wake.at': { label: '被 @ 或被引用', hint: '群里点名最明确的一种。' },
  'wake.quote': { label: '被回复引用', hint: '别人引用你某条消息时。' },
  'wake.name': { label: '消息里叫到名字', hint: '按昵称子串匹配。' },
  'wake.question': { label: '看着像在问问题', hint: '启发式判断，不是严格语法分析。' },
  'wake.keyword': { label: '出现这些关键词', hint: '一行一个，命中任意一个就算。', type: 'textarea' },
  'wake.speakerIds': { label: '这些成员说话', hint: '一行一个 QQ 号。' },
  'wake.poke': { label: '被拍一拍', hint: '' },
  'wake.anyMessage': { label: '每条消息', hint: '一对一路线全回的场合才开；群里开会很吵。' },
  'wake.backlog': { label: '群里有人说话、没点名', hint: '关掉就只在被明确叫到时才开回合。' },
  'wake.silenceEnded': { label: '潜水到期或手动静默结束', hint: '' },
  'wake.idle': { label: '没人说话够久时主动开口', hint: '需要配合下面的「冷场判定」与「冷场复查间隔」。' },
  'wake.probability': { label: '每条消息随手冒泡的概率', hint: '0~1；0 表示不冒泡。' },
  'pacing.replyDelayMs': { label: '回复前先等多久', hint: '拟人等待，只应用一次。' },
  'pacing.presenceWindowMs': { label: '说了话之后保持在场多久', hint: '0 = 不限；在场期内才会跟群里的闲话。' },
  'pacing.probeAfterMs': { label: '在场时冷场多久试探一次', hint: '0 = 关。' },
  'pacing.idleAfterMs': { label: '没人说话多久算冷场', hint: '0 = 关；配合「没人说话够久时主动开口」。' },
  'pacing.idleEveryMs': { label: '冷场后每隔多久再看一眼', hint: '随机区间。' },
  'suppress.skipProbability': { label: '背对消息时选择沉默的概率', hint: '0~1；越热闹越容易少说。' },
  'suppress.idleSkipProbability': { label: '冷场时选择沉默的概率', hint: '1 = 永不主动开口。' },
  'suppress.cooldownMs': { label: '两次发言之间至少隔多久', hint: '毫秒；0 = 不限制。' },
  'delivery.ack': { label: '收到消息先回一句回执', hint: '留空 = 不回执。' },
  'delivery.commands': { label: '斜杠命令直接执行、不经模型', hint: '' },
  'delivery.slang': { label: '黑话提示给谁看', hint: 'none 不注入 / group 只群聊 / all 全部。' },
  'delivery.merge': { label: '同一时间的多条消息合并成一轮', hint: '' },
  'delivery.forwardFinal': { label: '回合结束把模型的最终文字自动发出去', hint: '工具已经发过就跳过。' },
  'sticker.enabled': { label: '允许发表情包', hint: '关掉就只发文字。' },
  'sticker.maxListCount': { label: '表情列表最多给多少个', hint: '超过就截断。' },
  'sticker.includeInPrompt': { label: '把表情清单放进提示词', hint: '关掉就等模型自己想用。' },
  'sticker.injectList': { label: '随机给几张表情清单', hint: '打开时每次随机抽下面几张（不是固定那几张）。' },
  'sticker.promptMaxStickers': { label: '打开时随机给几张', hint: '按备注随机抽，不按使用次数排序。' },
  'sticker.maxBytes': { label: '单张表情的体积上限', hint: '字节；超过的不收。' },
  'sticker.collectEnabled': { label: '允许自动收藏别人的表情', hint: '' },
  'sticker.collectMaxPerMinute': { label: '每分钟最多收藏几张', hint: '' },
  'sticker.collectMaxPerHour': { label: '每小时最多收藏几张', hint: '' },
  'sticker.collectMaxRemarkChars': { label: '收藏备注最多几个字', hint: '' },
  'send.burstEnabled': { label: '分条发送', hint: '关掉就合成一条发。' },
  'send.allowQuote': { label: '允许引用', hint: '关掉就完全不引用（@ 不受影响）；开着由模型自己决定。' },
  'send.burstMaxMessages': { label: '一次最多分成几条', hint: '' },
  'send.burstIntervalMs': { label: '条与条之间隔多久', hint: '随机区间；毫秒。' },
  'send.longGapProbability': { label: '出现一次长停顿的概率', hint: '0~1；0 表示不停顿。' },
  'send.longGapMs': { label: '长停顿时长', hint: '随机区间；毫秒。' },
  'send.maxMessageChars': { label: '单条消息最长多少字', hint: '超过就切；0 不限制。' },
  'send.maxGapMs': { label: '两条之间最长隔多久', hint: '毫秒。' },
  'send.gapBaseMs': { label: '两条之间的基础间隔', hint: '毫秒。' },
  'send.gapPerCharMs': { label: '每多一个字多等多久', hint: '毫秒。' },
  'deferred.enabled': { label: '允许把回话延后', hint: '关掉就只能当场回或当场沉默。' },
  'deferred.minQuietMs': { label: '延后回话至少等多久', hint: '毫秒；太短的「一会儿」不算延后。' },
  'deferred.maxQuietMs': { label: '延后回话最多等多久', hint: '毫秒；0 表示不能用「安静多久」这种说法。' },
});

function specTypeOf(path, type) {
  if (type === 'boolean') return 'switch';
  if (type === 'string') return 'text';
  // 数组字段一律按「一行一个」编辑：文本域 ↔ 数组的转换只在页面的两个取值函数里。
  if (type === 'stringArray' || type === 'idArray') return 'textarea';
  if (type === 'slang') return 'select';
  return 'number';
}

function specOf(path, name, extra = {}) {
  const type = FIELD_TYPES[path];
  const meta = FIELD_LABELS[path] ?? {};
  const item = {
    type: extra.type ?? specTypeOf(path, type),
    name,
    label: meta.label ?? path,
    ...(meta.hint ? { hint: meta.hint } : {}),
  };
  if (type === 'probability') Object.assign(item, { min: 0, max: 1, step: 0.05 });
  if (type === 'ms') Object.assign(item, { min: 0, step: 100 });
  if (type === 'count') Object.assign(item, { min: 0, step: 1 });
  if (type === 'bytes') Object.assign(item, { min: 0, step: 1024 });
  if (type === 'idArray') Object.assign(item, { placeholder: '一行一个号' });
  if (type === 'slang') Object.assign(item, { options: SLANG_VALUES.map((value) => ({ value, label: value })) });
  return Object.assign(item, extra);
}

/**
 * 扁平字段名默认就是字段名；跨组重名时在这里另登记一个名字。
 * 控制台表单只有一层 name，必须全局唯一（`sticker.enabled` 已占用 `enabled`）。
 */
const FLAT_NAME_ALIASES = Object.freeze({
  'deferred.enabled': 'deferredEnabled',
});

function flatNameOf(path, field) {
  return FLAT_NAME_ALIASES[path] ?? field;
}

/** 控制台表单用：分组标题 + 扁平字段声明（字段名与扁平值一一对应）。 */
export function behaviorFieldSpecs() {
  const fields = [];
  const groups = [];
  for (const group of BEHAVIOR_GROUPS) {
    const meta = GROUP_TITLES[group];
    groups.push({ id: group, title: meta.title, hint: meta.hint });
    fields.push({ type: 'section', label: meta.title, hint: meta.hint });
    for (const path of Object.keys(FIELD_TYPES)) {
      const [g, field] = path.split('.');
      if (g !== group) continue;
      const flat = flatNameOf(path, field);
      if (FIELD_TYPES[path] === 'range') {
        fields.push(specOf(path, `${flat}_min`, { label: `${FIELD_LABELS[path].label}（最短）` }));
        fields.push(specOf(path, `${flat}_max`, { label: `${FIELD_LABELS[path].label}（最长）`, min: 0 }));
        continue;
      }
      fields.push(specOf(path, flat));
    }
  }
  return { groups, fields };
}

// ── 扁平值 ───────────────────────────────────────────────────────────────────
// 控制台的表单只有一层：`replyDelayMs_min`、`skipProbability` 这类名字直接就是字段名。
// 嵌套形状只在这里出现一次——读方向 `behaviorToFlat`，写方向 `behaviorPatchFromFlat`
// 认增量、`applyBehaviorPatch` 合并。页面不解析路径，也不拼嵌套对象。

/** 扁平字段名 → `{ group, field, part }`；`part` 只对区间字段有值。 */
const FLAT_FIELDS = (() => {
  const map = new Map();
  for (const path of Object.keys(FIELD_TYPES)) {
    const [group, field] = path.split('.');
    const flat = flatNameOf(path, field);
    if (FIELD_TYPES[path] === 'range') {
      map.set(`${flat}_min`, { group, field, part: 'min' });
      map.set(`${flat}_max`, { group, field, part: 'max' });
      continue;
    }
    map.set(flat, { group, field, part: null });
  }
  const seen = new Set();
  for (const name of map.keys()) {
    if (seen.has(name)) throw new Error(`行为字段名重复：「${name}」`);
    seen.add(name);
  }
  return map;
})();

/** 控制台的扁平字段名清单（顺序与 `behaviorFieldSpecs()` 一致，不含分组标题）。 */
export function behaviorFieldNames() {
  return behaviorFieldSpecs().fields.filter((item) => item.type !== 'section').map((item) => item.name);
}

/** 行为对象 → 扁平值。区间字段拆成 `<field>_min` / `<field>_max`。 */
export function behaviorToFlat(behavior = DEFAULT_BEHAVIOR) {
  const source = behavior && typeof behavior === 'object' ? behavior : DEFAULT_BEHAVIOR;
  const values = {};
  for (const [name, { group, field, part }] of FLAT_FIELDS) {
    const groupValue = source[group] ?? DEFAULT_BEHAVIOR[group];
    const value = groupValue?.[field];
    if (part) {
      const range = value && typeof value === 'object' ? value : { min: 0, max: 0 };
      values[name] = Number.isFinite(range[part]) ? range[part] : 0;
      continue;
    }
    values[name] = Array.isArray(value) ? value.slice() : value ?? DEFAULT_BEHAVIOR[group][field];
  }
  return values;
}

/**
 * 表单的扁平值 → 只含这些字段的增量。校验严格：未知字段、错类型、越界都抛错，
 * 不补默认值——避免把没提交的字段写回默认。
 */
export function behaviorPatchFromFlat(values = {}) {
  if (!values || typeof values !== 'object' || Array.isArray(values)) throw new Error('行为值必须是对象');
  const patch = {};
  for (const [name, raw] of Object.entries(values)) {
    const entry = FLAT_FIELDS.get(name);
    if (!entry) throw new Error(`不支持的行为字段「${name}」`);
    const { group, field, part } = entry;
    const path = fieldPath(group, field);
    const type = FIELD_TYPES[path];
    let value = raw;
    if (type === 'boolean') {
      if (typeof value !== 'boolean') throw new Error(`「${path}」必须是 true 或 false`);
    } else if (type === 'probability') {
      value = checkProbability(value, path);
    } else if (type === 'ms') {
      value = checkMs(value, path);
    } else if (type === 'count') {
      value = checkCount(value, path);
    } else if (type === 'bytes') {
      value = checkBytes(value, path);
    } else if (type === 'string') {
      if (typeof value !== 'string') throw new Error(`「${path}」必须是字符串`);
    } else if (type === 'slang') {
      if (!SLANG_VALUES.includes(value)) throw new Error(`「${path}」只能是 ${SLANG_VALUES.join(' / ')}`);
    } else if (type === 'stringArray' || type === 'idArray') {
      value = checkStringArray(value, path);
    } else if (type === 'range') {
      value = checkMs(value, `${path}.${part}`);
    }
    patch[group] = patch[group] ?? {};
    if (part) {
      const prev = patch[group][field] ?? {};
      patch[group][field] = { ...prev, [part]: value };
      continue;
    }
    patch[group][field] = value;
  }
  return patch;
}

/** 把增量合并进当前行为（区间字段按半边合并），再一次 normalize。 */
export function applyBehaviorPatch(current, patch) {
  const base = current && typeof current === 'object' ? current : DEFAULT_BEHAVIOR;
  const next = {};
  for (const group of BEHAVIOR_GROUPS) next[group] = { ...(base[group] ?? DEFAULT_BEHAVIOR[group]) };
  for (const [group, fields] of Object.entries(patch ?? {})) {
    for (const [field, value] of Object.entries(fields ?? {})) {
      const prev = next[group]?.[field];
      next[group][field] = prev && typeof prev === 'object' && !Array.isArray(prev)
        && value && typeof value === 'object' && !Array.isArray(value)
        ? { ...prev, ...value }
        : value;
    }
  }
  return normalizeBehavior(next);
}
