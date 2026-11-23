// 媒体管线的配置形状：默认值、归一化、校验。
//
// 一条消息里的媒体最终怎么处理，由「模态（kind）× 策略（strategy）× 预算」决定；
// 这里只负责把 config.json 的 `media` 段变成可信对象，并保证「配了却不会生效」的
// 写法在保存阶段就被拒绝（未知的 transformer / resolver id、越界的预算）。

export const MEDIA_STRATEGIES = ['auto', 'direct', 'transcribe', 'hint', 'path'];

export const MEDIA_BUDGET_BOUNDS = {
  maxItems: [0, 20],
  maxBytes: [64 * 1024, 64 * 1024 * 1024],
  maxPixels: [10_000, 200_000_000],
};

export const MEDIA_CACHE_DAYS_BOUNDS = [1, 30];

const DEFAULT_BUDGET = { maxItems: 3, maxBytes: 8_000_000, maxPixels: 4_000_000 };

export function defaultMediaConfig() {
  return {
    defaults: { strategy: 'auto', budget: { ...DEFAULT_BUDGET } },
    kinds: {},
    transformers: {},
    resolvers: {},
    cache: { days: 3 },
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
    transformers: stringMap(source.transformers),
    resolvers: stringMap(source.resolvers),
    cache: { days: clampInt(source.cache?.days, MEDIA_CACHE_DAYS_BOUNDS, base.cache.days) },
  };

  if (isPlainObject(source.kinds)) {
    for (const [kind, entry] of Object.entries(source.kinds)) {
      if (!isPlainObject(entry)) continue;
      const item = {};
      if (MEDIA_STRATEGIES.includes(entry.strategy)) item.strategy = entry.strategy;
      if (Array.isArray(entry.transformers)) {
        item.transformers = entry.transformers.filter((id) => typeof id === 'string' && id !== '');
      }
      if (kind === 'video' && entry.maxFrames !== undefined) item.maxFrames = clampInt(entry.maxFrames, [1, 12], 6);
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

  const rawCache = isPlainObject(source.cache) ? source.cache : {};
  if (rawCache.days !== undefined) {
    const [min, max] = MEDIA_CACHE_DAYS_BOUNDS;
    const n = Number(rawCache.days);
    if (!Number.isInteger(n) || n < min || n > max) {
      errors.push({ path: 'media.cache.days', message: `必须是 ${min}–${max} 之间的整数（天）` });
    }
  }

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
  return MEDIA_STRATEGIES.includes(own) ? own : config?.defaults?.strategy ?? 'auto';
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
