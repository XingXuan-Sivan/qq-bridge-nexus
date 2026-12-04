// 插件配置的默认值与边界校验（docs/spec/PLUGIN_KERNEL.md §7）。
//
// 配置只有一份：`config.json > plugins`。本模块不读文件、不写文件，只做两件事：
//   1. 把任意输入规范成内核可用的形状；
//   2. 任何一处越界都只影响那一项：取默认值 + 一条告警，不阻断其它配置。
// 插件自己的字段内核不解释，原样交给插件（深拷贝，防止插件之间共享引用）。
import { PLUGIN_ID_RE } from './manifest.mjs';

const LIMIT_SPECS = Object.freeze({
  hookTimeoutMs: { min: 100, max: 10000, def: 2000 },
  maxPlugins: { min: 1, max: 128, def: 32 },
  maxPromptAppendChars: { min: 0, max: 20000, def: 4000 },
});
export { LIMIT_SPECS };

const AUDIT_SPECS = Object.freeze({
  maxBytes: { min: 64 * 1024, max: 50 * 1024 * 1024, def: 5 * 1024 * 1024 },
  keep: { min: 1, max: 10, def: 3 },
});

// provider 只决定「用哪个外部人格源」；TTL/间隔/旧卡上限是缓存策略，属于内核，不属于单个 provider。
const PERSONA_SPECS = Object.freeze({
  ttlMs: { min: 60 * 1000, max: 60 * 60 * 1000, def: 5 * 60 * 1000 },
  minRefreshGapMs: { min: 5 * 1000, max: 5 * 60 * 1000, def: 30 * 1000 },
  staleMaxMs: { min: 60 * 60 * 1000, max: 7 * 24 * 60 * 60 * 1000, def: 24 * 60 * 60 * 1000 },
});

// 安装即执行代码，所以这是唯一一个「默认关掉也能接受」的开关；默认开着是为了本地开发顺手。
const INSTALL_SPECS = Object.freeze({
  maxBytes: { min: 1024 * 1024, max: 50 * 1024 * 1024, def: 5 * 1024 * 1024 },
});

// 市场只认 https 源（本机调试放行回环地址）；默认源是本仓库 dev 分支的 market/index.json。
const MARKET_SPECS = Object.freeze({
  maxIndexes: 8,
  urlMax: 2048,
  titleMax: 60,
});
const DEFAULT_MARKET_SOURCE = Object.freeze({
  url: 'https://raw.githubusercontent.com/XingXuan-Sivan/qq-bridge-nexus/dev/market/index.json',
  title: 'QQ Bridge 插件市场',
});
export { MARKET_SPECS };

function isLoopbackUrl(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'https:') return true;
    return parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost');
  } catch {
    return false;
  }
}

export function defaultConfig() {
  return {
    enabled: true,
    // 文件监听默认关：开发时开、生产关，避免「保存到一半」触发半成品重载（P2c）。
    watch: false,
    limits: {
      hookTimeoutMs: LIMIT_SPECS.hookTimeoutMs.def,
      maxPlugins: LIMIT_SPECS.maxPlugins.def,
      maxPromptAppendChars: LIMIT_SPECS.maxPromptAppendChars.def,
    },
    audit: {
      enabled: true,
      maxBytes: AUDIT_SPECS.maxBytes.def,
      keep: AUDIT_SPECS.keep.def,
    },
    // 外部人格源白名单：空数组 = 所有注册成功的 provider 都可用；列了 id 就只有列表里的（其余注册被内核忽略）。
    persona: {
      providers: [],
      cache: {
        ttlMs: PERSONA_SPECS.ttlMs.def,
        minRefreshGapMs: PERSONA_SPECS.minRefreshGapMs.def,
        staleMaxMs: PERSONA_SPECS.staleMaxMs.def,
      },
    },
    // 安装/卸载是「往桥接里放代码」的管理入口：只对控制台令牌开放，每次操作写审计。
    install: {
      enabled: true,
      maxBytes: INSTALL_SPECS.maxBytes.def,
    },
    // 入站过滤默认关：打开后插件才能丢消息或改文字，默认行为保持逐字节不变（P4 入站过滤链）。
    filters: {
      inbound: false,
    },
    // 市场索引源：第一个是默认源。分类由索引作者填的自由文本决定，内核不认识任何分类取值。
    // tools.install 默认关：安装会往磁盘写可执行代码，交给用户显式打开。
    market: {
      indexes: [{ url: DEFAULT_MARKET_SOURCE.url, title: DEFAULT_MARKET_SOURCE.title }],
      active: DEFAULT_MARKET_SOURCE.url,
      tools: {
        search: true,
        install: false,
      },
    },
    plugins: {},
  };
}

function clampInteger(value, spec, label, warnings) {
  if (value === undefined) return spec.def;
  const number = Number(value);
  if (!Number.isFinite(number)) {
    warnings.push(`${label} 不是数字，用默认值 ${spec.def}`);
    return spec.def;
  }
  const integer = Math.trunc(number);
  if (integer < spec.min || integer > spec.max) {
    warnings.push(`${label}=${integer} 越界（${spec.min}–${spec.max}），用默认值 ${spec.def}`);
    return spec.def;
  }
  return integer;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 把任意输入（可能是 null / 坏结构）规范成可用的配置对象。
 * 未知键直接丢弃：旧配置项不识别、也不提示。
 * @returns {{ config: object, warnings: string[] }}
 */
export function normalizeConfig(raw) {
  const warnings = [];
  const config = defaultConfig();

  if (raw === null || raw === undefined) return { config, warnings };
  if (!isPlainObject(raw)) {
    warnings.push('插件配置必须是对象，已用默认配置');
    return { config, warnings };
  }

  if (raw.enabled !== undefined) {
    if (typeof raw.enabled === 'boolean') config.enabled = raw.enabled;
    else warnings.push('enabled 必须是布尔值，已按 true 处理');
  }

  const rawLimits = isPlainObject(raw.limits) ? raw.limits : {};
  for (const [key, spec] of Object.entries(LIMIT_SPECS)) {
    config.limits[key] = clampInteger(rawLimits[key], spec, `limits.${key}`, warnings);
  }

  const rawAudit = isPlainObject(raw.audit) ? raw.audit : {};
  for (const [key, spec] of Object.entries(AUDIT_SPECS)) {
    config.audit[key] = clampInteger(rawAudit[key], spec, `audit.${key}`, warnings);
  }
  if (rawAudit.enabled !== undefined) {
    if (typeof rawAudit.enabled === 'boolean') config.audit.enabled = rawAudit.enabled;
    else warnings.push('audit.enabled 必须是布尔值，已按 true 处理');
  }

  if (raw.plugins !== undefined) {
    if (!isPlainObject(raw.plugins)) {
      warnings.push('plugins 必须是对象，已忽略');
    } else {
      for (const [id, entry] of Object.entries(raw.plugins)) {
        if (!PLUGIN_ID_RE.test(id)) {
          warnings.push(`plugins 里的 "${id}" 不是合法插件 id，已忽略`);
          continue;
        }
        if (!isPlainObject(entry)) {
          warnings.push(`plugins.${id} 必须是对象，已忽略`);
          continue;
        }
        if (entry.enabled !== undefined && typeof entry.enabled !== 'boolean') {
          warnings.push(`plugins.${id}.enabled 必须是布尔值，已按 true 处理`);
        }
        if (entry.config !== undefined && !isPlainObject(entry.config)) {
          warnings.push(`plugins.${id}.config 必须是对象，已忽略该项`);
          continue;
        }
        config.plugins[id] = {
          enabled: entry.enabled === undefined ? true : entry.enabled !== false,
          config: structuredClone(entry.config ?? {}),
        };
      }
    }
  }

  const rawPersona = isPlainObject(raw.persona) ? raw.persona : {};
  if (rawPersona.providers !== undefined) {
    if (!Array.isArray(rawPersona.providers)) {
      warnings.push('persona.providers 必须是数组，已忽略');
    } else {
      for (const item of rawPersona.providers) {
        if (typeof item !== 'string' || !item.trim()) {
          warnings.push(`persona.providers 里的 ${JSON.stringify(item)} 不是非空字符串，已忽略`);
          continue;
        }
        const id = item.trim();
        if (!config.persona.providers.includes(id)) config.persona.providers.push(id);
      }
    }
  }
  const rawCache = isPlainObject(rawPersona.cache) ? rawPersona.cache : {};
  for (const [key, spec] of Object.entries(PERSONA_SPECS)) {
    config.persona.cache[key] = clampInteger(rawCache[key], spec, `persona.cache.${key}`, warnings);
  }

  const rawInstall = isPlainObject(raw.install) ? raw.install : {};
  if (rawInstall.enabled !== undefined) {
    if (typeof rawInstall.enabled === 'boolean') config.install.enabled = rawInstall.enabled;
    else warnings.push('install.enabled 必须是布尔值，已按 true 处理');
  }
  config.install.maxBytes = clampInteger(rawInstall.maxBytes, INSTALL_SPECS.maxBytes, 'install.maxBytes', warnings);

  if (raw.watch !== undefined) {
    if (typeof raw.watch === 'boolean') config.watch = raw.watch;
    else warnings.push('watch 必须是布尔值，已按 false 处理');
  }

  const rawFilters = isPlainObject(raw.filters) ? raw.filters : {};
  if (rawFilters.inbound !== undefined) {
    if (typeof rawFilters.inbound === 'boolean') config.filters.inbound = rawFilters.inbound;
    else warnings.push('filters.inbound 必须是布尔值，已按 false 处理');
  }

  if (raw.market !== undefined && !isPlainObject(raw.market)) {
    warnings.push('market 必须是对象，已用默认源');
  }
  const rawMarket = isPlainObject(raw.market) ? raw.market : {};
  if (rawMarket.indexes !== undefined) {
    if (!Array.isArray(rawMarket.indexes)) {
      warnings.push('market.indexes 必须是数组，已用默认源');
    } else {
      const indexes = [];
      for (const item of rawMarket.indexes) {
        if (indexes.length >= MARKET_SPECS.maxIndexes) {
          warnings.push(`market.indexes 最多 ${MARKET_SPECS.maxIndexes} 个，多余条目已忽略`);
          break;
        }
        if (!isPlainObject(item) || typeof item.url !== 'string') {
          warnings.push(`market.indexes 里的 ${JSON.stringify(item)} 缺少 url，已忽略`);
          continue;
        }
        const url = item.url.trim();
        if (!url || url.length > MARKET_SPECS.urlMax || !isLoopbackUrl(url)) {
          warnings.push(`market.indexes 的 url 必须是 https（本机调试可用回环 http），已忽略：${url.slice(0, 120)}`);
          continue;
        }
        if (indexes.some((entry) => entry.url === url)) {
          warnings.push(`market.indexes 里的 ${url} 重复，已忽略`);
          continue;
        }
        const title = typeof item.title === 'string' ? item.title.trim() : '';
        indexes.push({ url, title: title ? title.slice(0, MARKET_SPECS.titleMax) : '' });
      }
      // 空数组是有效取值：表示用户不配任何源，市场页显示「没有配置索引源」。
      config.market.indexes = indexes;
    }
  }
  // 生效源写坏了就退回第一条：它不参与校验，免得一处手改把市场卡死。
  const wantedActive = typeof rawMarket.active === 'string' ? rawMarket.active.trim() : '';
  config.market.active = config.market.indexes.some((entry) => entry.url === wantedActive)
    ? wantedActive
    : (config.market.indexes[0]?.url ?? '');

  const rawTools = isPlainObject(rawMarket.tools) ? rawMarket.tools : {};
  for (const key of Object.keys(config.market.tools)) {
    if (rawTools[key] === undefined) continue;
    if (typeof rawTools[key] === 'boolean') config.market.tools[key] = rawTools[key];
    else warnings.push(`market.tools.${key} 必须是布尔值，已按 ${config.market.tools[key]} 处理`);
  }

  return { config, warnings };
}
