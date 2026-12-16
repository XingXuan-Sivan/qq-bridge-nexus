import { audioDefaults } from './audio.mjs';
// 媒体管线的配置形状：默认值、归一化、校验。
//
// 一条消息里的媒体最终怎么处理，由「模态（kind）× 策略（strategy）× 预算」决定；
// 这里只负责把 config.json 的 `media` 段变成可信对象，并保证「配了却不会生效」的
// 写法在保存阶段就被拒绝（未知的 transformer / resolver id、越界的预算）。

export const MEDIA_STRATEGIES = ['auto', 'direct', 'transcribe', 'extract', 'textify', 'list', 'address', 'hint'];

export const isMediaStrategy = value => MEDIA_STRATEGIES.includes(value)
  || /^[a-z0-9_-]{1,64}\.[a-z0-9_-]{1,64}$/.test(value);

export const MEDIA_BUDGET_BOUNDS = {
  maxItems: [0, 20],
  maxBytes: [64 * 1024, 64 * 1024 * 1024],
  maxPixels: [10_000, 200_000_000],
};

export const MEDIA_STORAGE_DAYS_BOUNDS = [1, 30];
export const MEDIA_STORAGE_BYTES_BOUNDS = [64 * 1024 * 1024, 8 * 1024 * 1024 * 1024];
export const MEDIA_OUTBOUND_BOUNDS = {
  maxBytes: [1024 * 1024, 64 * 1024 * 1024],
  maxItems: [1, 10],
};
export const MEDIA_DERIVE_FRAME_BOUNDS = { count: [1, 12], width: [480, 2560] };

const AUDIO_BOUNDS = {
  maxBytes: [65536, 64 * 1024 * 1024], maxSeconds: [1, 3600],
  maxPerMinute: [0, 100], maxPerHour: [0, 1000],
};

const DEFAULT_BUDGET = { maxItems: 3, maxBytes: 8_000_000, maxPixels: 4_000_000 };
const DEFAULT_STORAGE = { days: 3, maxBytes: 512 * 1024 * 1024 };
const DEFAULT_DERIVE = { frames: { count: 6, width: 1280 }, ffmpegPath: '' };
const DEFAULT_OUTBOUND = { maxBytes: 25 * 1024 * 1024, maxItems: 4 };

export function defaultMediaConfig() {
  return {
    defaults: { strategy: 'auto', budget: { ...DEFAULT_BUDGET } },
    kinds: {},
    generators: [],
    audio: { ...audioDefaults },
    transformers: {},
    resolvers: {},
    source: { maxBytes: 64 * 1024 * 1024, timeoutMs: 30000 },
    storage: { ...DEFAULT_STORAGE },
    derive: { frames: { ...DEFAULT_DERIVE.frames }, ffmpegPath: '' },
    outbound: { ...DEFAULT_OUTBOUND },
  };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function clampInt(value, [min, max], fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function stringMap(raw) {
  const out = {};
  if (!isPlainObject(raw)) return out;
  for (const [key, value] of Object.entries(raw)) {
    if (typeof key !== 'string' || key === '') continue;
    if (isPlainObject(value)) out[key] = { ...value };
  }
  return out;
}

/**
 * 把用户写的 `media` 段补成完整形状。未知 `kind` 原样保留（开放词表），
 * 数值一律收敛到合法区间，非对象字段按空对象处理。
 */
export function normalizeMediaConfig(raw) {
  const base = defaultMediaConfig();
  const source = isPlainObject(raw) ? raw : {};
  const defaults = isPlainObject(source.defaults) ? source.defaults : {};
  const budget = isPlainObject(defaults.budget) ? defaults.budget : {};

  const config = {
    defaults: {
      strategy: MEDIA_STRATEGIES.includes(defaults.strategy) ? defaults.strategy : base.defaults.strategy,
      budget: {
        maxItems: clampInt(budget.maxItems, MEDIA_BUDGET_BOUNDS.maxItems, DEFAULT_BUDGET.maxItems),
        maxBytes: clampInt(budget.maxBytes, MEDIA_BUDGET_BOUNDS.maxBytes, DEFAULT_BUDGET.maxBytes),
        maxPixels: clampInt(budget.maxPixels, MEDIA_BUDGET_BOUNDS.maxPixels, DEFAULT_BUDGET.maxPixels),
      },
    },
    kinds: {},
    generators: Array.isArray(source.generators) ? [...new Set(source.generators.filter(v => typeof v === 'string'))] : [],
    transformers: stringMap(source.transformers),
    resolvers: stringMap(source.resolvers),
    source: {
      maxBytes: clampInt(source.source?.maxBytes, [65536, 256 * 1024 * 1024], base.source.maxBytes),
      timeoutMs: clampInt(source.source?.timeoutMs, [1000, 120000], base.source.timeoutMs),
    },
    storage: {
      days: clampInt(source.storage?.days, MEDIA_STORAGE_DAYS_BOUNDS, DEFAULT_STORAGE.days),
      maxBytes: clampInt(source.storage?.maxBytes, MEDIA_STORAGE_BYTES_BOUNDS, DEFAULT_STORAGE.maxBytes),
    },
    derive: {
      frames: {
        count: clampInt(source.derive?.frames?.count, MEDIA_DERIVE_FRAME_BOUNDS.count, DEFAULT_DERIVE.frames.count),
        width: clampInt(source.derive?.frames?.width, MEDIA_DERIVE_FRAME_BOUNDS.width, DEFAULT_DERIVE.frames.width),
      },
      ffmpegPath: typeof source.derive?.ffmpegPath === 'string' ? source.derive.ffmpegPath.trim() : '',
    },
    outbound: {
      maxBytes: clampInt(source.outbound?.maxBytes, MEDIA_OUTBOUND_BOUNDS.maxBytes, DEFAULT_OUTBOUND.maxBytes),
      maxItems: clampInt(source.outbound?.maxItems, MEDIA_OUTBOUND_BOUNDS.maxItems, DEFAULT_OUTBOUND.maxItems),
    },
  };

  config.audio = {
    enabled: source.audio?.enabled === true,
    dir: typeof source.audio?.dir === 'string' && source.audio.dir.trim() ? source.audio.dir.trim() : audioDefaults.dir,
    defaultVolume: Math.min(4, Math.max(0.1, Number(source.audio?.defaultVolume) || 1)),
  };
  for (const [field, bounds] of Object.entries(AUDIO_BOUNDS)) {
    config.audio[field] = clampInt(source.audio?.[field], bounds, audioDefaults[field]);
  }
  if (isPlainObject(source.kinds)) {
    for (const [kind, entry] of Object.entries(source.kinds)) {
      if (!isPlainObject(entry)) continue;
      const item = {};
      if (isMediaStrategy(entry.strategy)) item.strategy = entry.strategy;
      if (Array.isArray(entry.transformers)) {
        item.transformers = entry.transformers.filter((id) => typeof id === 'string' && id !== '');
      }
      if (Object.keys(item).length > 0) config.kinds[kind] = item;
    }
  }
  return config;
}

/**
 * 校验用户提交的 `media` 段。返回 `{ ok, errors }`，`errors` 里每项是
 * `{ path, message }`，`path` 直接拼给控制台提示。
 *
 * 传了 registry 才会检查「已注册」这件事：没有注册表的调用方只能做结构校验，
 * 所以桥接里永远带着 registry 校验。
 */
export function validateMediaConfig(raw, { registry = null } = {}) {
  const errors = [];
  const config = normalizeMediaConfig(raw);
  const source = isPlainObject(raw) ? raw : {};

  const rawDefaults = isPlainObject(source.defaults) ? source.defaults : {};
  if (rawDefaults.strategy !== undefined && !MEDIA_STRATEGIES.includes(rawDefaults.strategy)) {
    errors.push({ path: 'media.defaults.strategy', message: `未知策略「${rawDefaults.strategy}」，可选：${MEDIA_STRATEGIES.join(' / ')}` });
  }
  const rawBudget = isPlainObject(rawDefaults.budget) ? rawDefaults.budget : {};
  for (const [key, [min, max]] of Object.entries(MEDIA_BUDGET_BOUNDS)) {
    if (rawBudget[key] === undefined) continue;
    const n = Number(rawBudget[key]);
    if (!Number.isInteger(n) || n < min || n > max) {
      errors.push({ path: `media.defaults.budget.${key}`, message: `必须是 ${min}–${max} 之间的整数` });
    }
  }

  const checkInt = (value, [min, max], path, unit) => {
    if (value === undefined) return;
    const n = Number(value);
    if (!Number.isInteger(n) || n < min || n > max) {
      errors.push({ path, message: `必须是 ${min}–${max} 之间的整数${unit}` });
    }
  };
  for (const [field, bounds] of Object.entries(AUDIO_BOUNDS)) {
    checkInt(source.audio?.[field], bounds, 'media.audio.' + field, '');
  }
  const volume = source.audio?.defaultVolume;
  if (volume !== undefined && !(Number(volume) >= 0.1 && Number(volume) <= 4)) {
    errors.push({ path: 'media.audio.defaultVolume', message: '音量必须在 0.1–4 之间' });
  }
  const endpoint = source.transformers?.whisper?.endpoint;
  if (endpoint) {
    try {
      const url = new URL(endpoint);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error();
    } catch {
      errors.push({ path: 'media.transformers.whisper.endpoint', message: '请填写不含账号和密码的 HTTP 或 HTTPS 地址' });
    }
  }
  checkInt(source.source?.maxBytes, [65536, 256 * 1024 * 1024], 'media.source.maxBytes', '');
  checkInt(source.source?.timeoutMs, [1000, 120000], 'media.source.timeoutMs', '毫秒');
  checkInt(source.storage?.days, MEDIA_STORAGE_DAYS_BOUNDS, 'media.storage.days', '（天）');
  checkInt(source.storage?.maxBytes, MEDIA_STORAGE_BYTES_BOUNDS, 'media.storage.maxBytes', '');
  checkInt(source.derive?.frames?.count, MEDIA_DERIVE_FRAME_BOUNDS.count, 'media.derive.frames.count', '');
  checkInt(source.derive?.frames?.width, MEDIA_DERIVE_FRAME_BOUNDS.width, 'media.derive.frames.width', '');
  checkInt(source.outbound?.maxBytes, MEDIA_OUTBOUND_BOUNDS.maxBytes, 'media.outbound.maxBytes', '');
  checkInt(source.outbound?.maxItems, MEDIA_OUTBOUND_BOUNDS.maxItems, 'media.outbound.maxItems', '');

  if (registry) {
    for (const [kind, entry] of Object.entries(isPlainObject(source.kinds) ? source.kinds : {})) {
      if (!isPlainObject(entry)) continue;
      if (entry.strategy !== undefined && entry.strategy !== 'auto') {
        const available = registry.registeredStrategies(kind);
        if (!available.includes(entry.strategy)) {
          errors.push({ path: `media.kinds.${kind}.strategy`, message: `「${kind}」不支持策略「${entry.strategy}」，可选：${available.join(' / ')}` });
        }
      }
      if (Array.isArray(entry.transformers)) {
        for (const id of entry.transformers) {
          if (typeof id !== 'string' || id === '') {
            errors.push({ path: `media.kinds.${kind}.transformers`, message: '处理器 id 必须是非空字符串' });
          } else if (!registry.hasTransformer(id)) {
            errors.push({ path: `media.kinds.${kind}.transformers`, message: `没有注册名为「${id}」的处理器` });
          } else if (!registry.transformerSupports(id, kind)) {
            errors.push({ path: `media.kinds.${kind}.transformers`, message: `处理器「${id}」不处理「${kind}」` });
          }
        }
      }
    }
    for (const id of Object.keys(isPlainObject(source.transformers) ? source.transformers : {})) {
      if (!registry.hasTransformer(id)) {
        errors.push({ path: `media.transformers.${id}`, message: `没有注册名为「${id}」的处理器` });
      }
    }
    for (const id of Object.keys(isPlainObject(source.resolvers) ? source.resolvers : {})) {
      if (!registry.hasResolver(id)) {
        errors.push({ path: `media.resolvers.${id}`, message: `没有注册名为「${id}」的取数源` });
      }
    }
  }

  return { ok: errors.length === 0, errors, config };
}

/** 某个模态最终用哪条策略：按 `kinds.<kind>.strategy` → `defaults.strategy`。 */
export function strategyOf(config, kind) {
  const own = config?.kinds?.[kind]?.strategy;
  return own || config?.defaults?.strategy || 'auto';
}

/** 预算归一：调用方拿到的永远是完整数字。 */
export function budgetOf(config) {
  const budget = config?.defaults?.budget ?? {};
  return {
    maxItems: clampInt(budget.maxItems, MEDIA_BUDGET_BOUNDS.maxItems, DEFAULT_BUDGET.maxItems),
    maxBytes: clampInt(budget.maxBytes, MEDIA_BUDGET_BOUNDS.maxBytes, DEFAULT_BUDGET.maxBytes),
    maxPixels: clampInt(budget.maxPixels, MEDIA_BUDGET_BOUNDS.maxPixels, DEFAULT_BUDGET.maxPixels),
  };
}
