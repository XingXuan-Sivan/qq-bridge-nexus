// 行为配置：一条解析链（会话覆盖 → 平台 behavior 段 → 内核兜底），没有「预设」这一层。
//
// 两组字段各管一件事：delivery 怎么发、sticker 用不用表情。
// 时间与节拍（触发面、刷新频率、拟人等待、冷场节奏、在场窗口、延后回话的窗口）全归调度段
// （src/scheduling/config.mjs）：改平台只换语感，不换调度。
// prompt 是平台语感提示词，内核没有默认文本，缺省为空串。
// 校验只做「形状与取值」；解析永远成功——缺什么往下取，不存在「档案不存在」这种故障态。

export const BEHAVIOR_GROUPS = Object.freeze([
  'delivery', 'sticker',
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

/** 内核兜底：只回直接指向（私聊 / @ / 引用 / 关键词），其余全关。触发面在调度配置里，不在这。 */
export const DEFAULT_BEHAVIOR = deepFreeze({
  delivery: {
    ack: '',
    commands: true,
    slang: 'none',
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
  prompt: '',
});

// ── 平台自定义字段 ───────────────────────────────────────────────────────────
// 平台可以在 platform.yml 里用 `behaviorFields:` 声明自己独有的行为字段，值写在
// `behavior.platform.<name>`。内核只为它们提供类型与表单，不给语义——「本平台才有的口径」
// 归平台自己解释（提示词、发送链路），内核只保证「存得进去、读得出来、校验得住」。
export const PLATFORM_GROUP = 'platform';

/** 自定义字段可用的类型（与内置字段共用同一套校验函数，但不支持 range）。 */
export const PLATFORM_FIELD_TYPES = Object.freeze([
  'boolean', 'probability', 'ms', 'count', 'bytes', 'string', 'stringArray', 'idArray', 'enum',
]);

const PLATFORM_NAME_RE = /^[a-z][A-Za-z0-9_]{0,39}$/;

/** 声明里的类型是否能被识别；返回 `null` 表示合法。 */
function declarationProblem(declaration) {
  if (!declaration || typeof declaration !== 'object' || Array.isArray(declaration)) return '必须是对象';
  const name = declaration.name;
  if (typeof name !== 'string' || !PLATFORM_NAME_RE.test(name)) {
    return `name 必须是小写字母开头的标识符（收到 ${JSON.stringify(name)}）`;
  }
  if (!PLATFORM_FIELD_TYPES.includes(declaration.type)) {
    return `type 只能是 ${PLATFORM_FIELD_TYPES.join(' / ')}（收到 ${JSON.stringify(declaration.type)}）`;
  }
  if (declaration.type === 'enum' && !(Array.isArray(declaration.values) && declaration.values.length)) {
    return 'type: enum 时必须给 values';
  }
  return null;
}

/**
 * 规范化平台声明的自定义字段清单：补默认值、查重、校验类型。
 * 坏声明直接抛错——平台档案写错应该在启动/读档案时就报出来，而不是等模型读到怪值。
 */
export function normalizeBehaviorFields(raw, { source = '平台 behaviorFields' } = {}) {
  if (raw === undefined || raw === null) return Object.freeze([]);
  if (!Array.isArray(raw)) throw new Error(`${source} 必须是列表`);
  const seen = new Set();
  const out = [];
  raw.forEach((declaration, index) => {
    const problem = declarationProblem(declaration);
    if (problem) throw new Error(`${source} 第 ${index + 1} 项${problem}`);
    const { name, type } = declaration;
    if (seen.has(name)) throw new Error(`${source} 的字段名重复：「${name}」`);
    seen.add(name);
    const item = { name, type };
    if (typeof declaration.label === 'string' && declaration.label) item.label = declaration.label;
    if (typeof declaration.hint === 'string' && declaration.hint) item.hint = declaration.hint;
    if (type === 'enum') item.values = declaration.values.map((value) => String(value));
    if (declaration.default !== undefined) item.default = declaration.default;
    if (declaration.requires && typeof declaration.requires === 'object') {
      const requires = {};
      for (const key of ['capability', 'event', 'conversationType']) {
        const value = declaration.requires[key];
        if (typeof value === 'string' && value) requires[key] = value;
      }
      if (Object.keys(requires).length) item.requires = Object.freeze(requires);
    }
    out.push(Object.freeze(item));
  });
  return Object.freeze(out);
}

/** 自定义字段的内核兜底值：声明没写 default 时按类型取零值。 */
function platformDefaultOf(declaration) {
  if (declaration.default !== undefined) return declaration.default;
  if (declaration.type === 'boolean') return false;
  if (declaration.type === 'string') return '';
  if (declaration.type === 'stringArray' || declaration.type === 'idArray') return [];
  if (declaration.type === 'enum') return declaration.values[0];
  return 0;
}

function checkPlatformValue(path, type, value, declaration) {
  if (type === 'boolean') {
    if (typeof value !== 'boolean') throw new Error(`「${path}」必须是 true 或 false`);
    return value;
  }
  if (type === 'probability') return checkProbability(value, path);
  if (type === 'ms') return checkMs(value, path);
  if (type === 'count') return checkCount(value, path);
  if (type === 'bytes') return checkBytes(value, path);
  if (type === 'string') {
    if (typeof value !== 'string') throw new Error(`「${path}」必须是字符串`);
    return value;
  }
  if (type === 'enum') {
    const text = String(value);
    if (!declaration.values.includes(text)) throw new Error(`「${path}」只能是 ${declaration.values.join(' / ')}`);
    return text;
  }
  return checkStringArray(value, path);
}

/**
 * 校验 `behavior.platform` 这一段：给了声明就按声明校验名字与类型，没给就只保证
 * 「标量或字符串数组」——合并链路里会把上游对象整段带过来，那里没有声明可依。
 */
function normalizePlatform(raw, { fields = [], source = '行为配置', fillDefaults = true } = {}) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${source}.${PLATFORM_GROUP} 必须是对象`);
  const declared = new Map(fields.map((item) => [item.name, item]));
  const out = {};
  for (const [name, value] of Object.entries(raw)) {
    const path = `${PLATFORM_GROUP}.${name}`;
    // null 表示「取上一层」，交给 mergeBehavior 回落。
    if (value === null) continue;
    if (!PLATFORM_NAME_RE.test(name)) throw new Error(`${source} 不支持字段「${path}」`);
    const declaration = declared.get(name);
    if (!declaration) {
      if (fields.length) throw new Error(`${source} 不支持字段「${path}」`);
      if (Array.isArray(value)) {
        if (!value.every((item) => typeof item === 'string')) throw new Error(`「${path}」必须是字符串列表`);
        out[name] = Object.freeze(value.slice());
        continue;
      }
      if (!['string', 'number', 'boolean'].includes(typeof value)) throw new Error(`「${path}」只能是标量或字符串列表`);
      out[name] = value;
      continue;
    }
    out[name] = checkPlatformValue(path, declaration.type, value, declaration);
  }
  for (const declaration of fields) {
    if (fillDefaults && !(declaration.name in out)) out[declaration.name] = platformDefaultOf(declaration);
  }
  return out;
}

// 字段级门控见下方 FIELD_REQUIRES（要等 FIELD_TYPES 定义完才能算）。

// 字段类型表：校验与表单共用一份，避免「能存进去但读不出来」。
const FIELD_TYPES = Object.freeze({
  'delivery.ack': 'string',
  'delivery.commands': 'boolean',
  'delivery.slang': 'slang',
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
});

// 字段级门控：核心字段也可以「平台没这个能力就不出现」（SPEC §3.4）。
// 空的能力清单视为「老档案，一律放行」；事件由平台声明，没声明就不显示。
export const FIELD_REQUIRES = Object.freeze(Object.fromEntries(
  Object.keys(FIELD_TYPES)
    .filter((path) => path.startsWith('sticker.'))
    .map((path) => [path, Object.freeze({ capability: 'sticker' })]),
));

/**
 * 一条字段的 `requires` 在当前平台放不放行。`gates` 形如
 * `{ capabilities: [...], events: [...], conversationTypes: [...] }`。
 *
 * 能力清单为空 = 老档案没声明，放行（与 `capabilityAllows` 同口径）；
 * 事件/会话类型没有这种兜底——平台声明了才可能出字段。
 */
export function gateAllows(requires, { capabilities = [], events = [], conversationTypes = [] } = {}) {
  if (!requires) return true;
  const list = (values) => (Array.isArray(values) ? values : []);
  if (requires.capability) {
    const declared = list(capabilities);
    if (declared.length && !declared.includes(requires.capability)) return false;
  }
  if (requires.event && !list(events).includes(requires.event)) return false;
  if (requires.conversationType && !list(conversationTypes).includes(requires.conversationType)) return false;
  return true;
}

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
export function normalizeBehavior(raw, { source = '行为配置', fields = [] } = {}) {
  if (raw === undefined || raw === null) return DEFAULT_BEHAVIOR;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${source} 必须是对象`);
  const out = {};
  for (const key of Object.keys(raw)) {
    if (BEHAVIOR_GROUPS.includes(key)) {
      out[key] = normalizeGroup(key, raw[key], source);
      continue;
    }
    if (key === PLATFORM_GROUP) {
      const platform = normalizePlatform(raw[key], { fields, source });
      if (platform) out[key] = platform;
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
  if (fields.length || out[PLATFORM_GROUP]) {
    const platform = normalizePlatform(out[PLATFORM_GROUP], { fields, source });
    // 声明了自定义字段就必须有这一段：值取声明里的 default，方便页面与提示词直接读。
    out[PLATFORM_GROUP] = platform ?? Object.fromEntries(fields.map((item) => [item.name, platformDefaultOf(item)]));
  }
  out[BEHAVIOR_PROMPT_KEY] = out[BEHAVIOR_PROMPT_KEY] ?? '';
  return deepFreeze(out);
}

/**
 * 校验一份「会话覆盖」：只认写了的字段，不补默认值，`null` 表示取上一层。
 *
 * 与 `normalizeBehavior` 的区别是不补缺省——覆盖层缺的字段必须交给平台默认，
 * 否则会话一旦保存覆盖，就把平台后续的调整整段冻住了。空对象视为没有覆盖。
 */
export function normalizeBehaviorOverride(raw, { source = '会话覆盖', fields = [] } = {}) {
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
    if (key === PLATFORM_GROUP) {
      const platform = normalizePlatform(raw[key], { fields, source, fillDefaults: false });
      if (platform && Object.keys(platform).length) out[key] = platform;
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
export function mergeBehavior(base, override, { fields = [] } = {}) {
  const left = base && typeof base === 'object' ? base : DEFAULT_BEHAVIOR;
  if (override === undefined || override === null) return normalizeBehavior(left, { fields });
  if (typeof override !== 'object' || Array.isArray(override)) throw new Error('行为覆盖必须是对象');
  for (const key of Object.keys(override)) {
    if (key === BEHAVIOR_PROMPT_KEY) continue;
    if (key === PLATFORM_GROUP) continue;
    if (!BEHAVIOR_GROUPS.includes(key)) throw new Error(`行为覆盖 不支持字段「${key}」`);
  }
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
  // 平台自定义字段：平台默认 + 会话覆盖逐键合并（覆盖里没写的保留平台值）。
  if (left[PLATFORM_GROUP] || override[PLATFORM_GROUP] || fields.length) {
    merged[PLATFORM_GROUP] = {
      ...(left[PLATFORM_GROUP] ?? {}),
      ...(override[PLATFORM_GROUP] ?? {}),
    };
  }
  const prompt = override[BEHAVIOR_PROMPT_KEY] === undefined || override[BEHAVIOR_PROMPT_KEY] === null
    ? (typeof left[BEHAVIOR_PROMPT_KEY] === 'string' ? left[BEHAVIOR_PROMPT_KEY] : '')
    : override[BEHAVIOR_PROMPT_KEY];
  merged[BEHAVIOR_PROMPT_KEY] = prompt;
  return normalizeBehavior(merged, { source: '行为覆盖', fields });
}

// ── 控制台表单声明 ───────────────────────────────────────────────────────────
// 字段名就是扁平值里的名字（`maxListCount`、`injectList`），表单只有一层；
// 嵌套对象只在这一层拼。标签一律写成问句，不暴露字段名。

const GROUP_TITLES = Object.freeze({
  delivery: { title: '发出去的方式', hint: '回执、命令与黑话。' },
  sticker: { title: '表情包', hint: '用不用收藏表情、列表给多少、收藏频率与单张体积上限。' },
});

const FIELD_LABELS = Object.freeze({
  'delivery.ack': { label: '收到消息先回一句回执', hint: '留空 = 不回执。' },
  'delivery.commands': { label: '斜杠命令直接执行、不经模型', hint: '' },
  'delivery.slang': { label: '黑话提示给谁看', hint: 'none 不注入 / group 只群聊 / all 全部。' },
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
 * 扁平字段名就是字段名：`sticker.enabled` 与 `delivery` 没有重名，控制台表单的 name 天然唯一。
 * 以后真撞名了再在这里登记别名，别在页面上做映射。
 */
function flatNameOf(field) {
  return field;
}

/** 自定义字段的表单声明：类型映射与内置字段同一套，名字统一加 `platform.` 前缀。 */
function platformSpecOf(declaration) {
  const item = {
    type: declaration.type === 'enum' ? 'select' : specTypeOf(PLATFORM_GROUP, declaration.type),
    name: `${PLATFORM_GROUP}.${declaration.name}`,
    label: declaration.label ?? declaration.name,
    ...(declaration.hint ? { hint: declaration.hint } : {}),
  };
  if (declaration.type === 'probability') Object.assign(item, { min: 0, max: 1, step: 0.05 });
  if (declaration.type === 'ms') Object.assign(item, { min: 0, step: 100, unit: '毫秒' });
  if (declaration.type === 'count') Object.assign(item, { min: 0, step: 1 });
  if (declaration.type === 'bytes') Object.assign(item, { min: 0, step: 1024 });
  if (declaration.type === 'idArray') Object.assign(item, { placeholder: '一行一个号' });
  if (declaration.type === 'enum') {
    Object.assign(item, { options: declaration.values.map((value) => ({ value, label: value })) });
  }
  return item;
}

/**
 * 控制台表单用：分组标题 + 扁平字段声明（字段名与扁平值一一对应）。
 *
 * `fields` 是平台在 `platform.yml` 里声明的自定义字段；`gates` 带能力/事件/会话类型，
 * 用来收起这个平台没有的字段（内置的 `sticker.*` 也走同一道门）。
 */
export function behaviorFieldSpecs({ fields: declarations = [], gates = {} } = {}) {
  const fields = [];
  const groups = [];
  for (const group of BEHAVIOR_GROUPS) {
    const meta = GROUP_TITLES[group];
    const visible = [];
    for (const path of Object.keys(FIELD_TYPES)) {
      const [g, field] = path.split('.');
      if (g !== group) continue;
      if (!gateAllows(FIELD_REQUIRES[path], gates)) continue;
      const flat = flatNameOf(field);
      if (FIELD_TYPES[path] === 'range') {
        visible.push(specOf(path, `${flat}_min`, { label: `${FIELD_LABELS[path].label}（最短）` }));
        visible.push(specOf(path, `${flat}_max`, { label: `${FIELD_LABELS[path].label}（最长）`, min: 0 }));
        continue;
      }
      visible.push(specOf(path, flat));
    }
    if (!visible.length) continue;
    groups.push({ id: group, title: meta.title, hint: meta.hint });
    fields.push({ type: 'section', label: meta.title, hint: meta.hint });
    fields.push(...visible);
  }
  const custom = declarations.filter((item) => gateAllows(item.requires, gates));
  if (custom.length) {
    fields.push({ type: 'section', label: '这个平台自己的', hint: '平台档案里声明的字段，内核只做校验。' });
    fields.push(...custom.map(platformSpecOf));
  }
  return { groups, fields };
}

// ── 扁平值 ───────────────────────────────────────────────────────────────────
// 控制台的表单只有一层：`maxListCount`、`injectList` 这类名字直接就是字段名。
// 嵌套形状只在这里出现一次——读方向 `behaviorToFlat`，写方向 `behaviorPatchFromFlat`
// 认增量、`applyBehaviorPatch` 合并。页面不解析路径，也不拼嵌套对象。

/** 扁平字段名 → `{ group, field, part }`；`part` 只对区间字段有值。 */
const FLAT_FIELDS = (() => {
  const map = new Map();
  for (const path of Object.keys(FIELD_TYPES)) {
    const [group, field] = path.split('.');
    const flat = flatNameOf(field);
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
export function behaviorFieldNames(options = {}) {
  return behaviorFieldSpecs(options).fields.filter((item) => item.type !== 'section').map((item) => item.name);
}

/** 自定义字段的扁平名：`platform.<name>`，和内置字段（直接是字段名）一样不含点歧义。 */
function flatNameOfDeclaration(name) {
  return `${PLATFORM_GROUP}.${name}`;
}

/** 内置 + 声明的扁平字段映射；`part` 只对区间字段有值。 */
function flatFieldsOf(declarations = []) {
  const map = new Map(FLAT_FIELDS);
  for (const declaration of declarations) {
    const name = flatNameOfDeclaration(declaration.name);
    if (map.has(name)) throw new Error(`行为字段名重复：「${name}」`);
    map.set(name, { group: PLATFORM_GROUP, field: declaration.name, part: null, declaration });
  }
  return map;
}

/** 行为对象 → 扁平值。区间字段拆成 `<field>_min` / `<field>_max`。 */
export function behaviorToFlat(behavior = DEFAULT_BEHAVIOR, { fields: declarations = [] } = {}) {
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
  const platform = source[PLATFORM_GROUP] ?? {};
  for (const declaration of declarations) {
    const value = platform[declaration.name];
    values[flatNameOfDeclaration(declaration.name)] = Array.isArray(value)
      ? value.slice()
      : value ?? platformDefaultOf(declaration);
  }
  return values;
}

/**
 * 表单的扁平值 → 只含这些字段的增量。校验严格：未知字段、错类型、越界都抛错，
 * 不补默认值——避免把没提交的字段写回默认。
 */
export function behaviorPatchFromFlat(values = {}, { fields: declarations = [] } = {}) {
  if (!values || typeof values !== 'object' || Array.isArray(values)) throw new Error('行为值必须是对象');
  const entries = flatFieldsOf(declarations);
  const patch = {};
  for (const [name, raw] of Object.entries(values)) {
    const entry = entries.get(name);
    if (!entry) throw new Error(`不支持的行为字段「${name}」`);
    const { group, field, part, declaration } = entry;
    if (declaration) {
      const path = `${PLATFORM_GROUP}.${field}`;
      patch[group] = patch[group] ?? {};
      patch[group][field] = checkPlatformValue(path, declaration.type, raw, declaration);
      continue;
    }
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
export function applyBehaviorPatch(current, patch, { fields = [] } = {}) {
  const base = current && typeof current === 'object' ? current : DEFAULT_BEHAVIOR;
  const next = {};
  for (const group of BEHAVIOR_GROUPS) next[group] = { ...(base[group] ?? DEFAULT_BEHAVIOR[group]) };
  if (base[PLATFORM_GROUP]) next[PLATFORM_GROUP] = { ...base[PLATFORM_GROUP] };
  for (const [group, fields_] of Object.entries(patch ?? {})) {
    if (group === PLATFORM_GROUP) {
      next[PLATFORM_GROUP] = { ...(next[PLATFORM_GROUP] ?? {}), ...(fields_ ?? {}) };
      continue;
    }
    for (const [field, value] of Object.entries(fields_ ?? {})) {
      const prev = next[group]?.[field];
      next[group][field] = prev && typeof prev === 'object' && !Array.isArray(prev)
        && value && typeof value === 'object' && !Array.isArray(value)
        ? { ...prev, ...value }
        : value;
    }
  }
  return normalizeBehavior(next, { fields });
}
