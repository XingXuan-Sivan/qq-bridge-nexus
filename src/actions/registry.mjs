// 动作注册表：核心组、平台组、插件组在同一个表里，能力位决定哪些 op 真的可用。
//
// 一份声明只有一个作者：核心组的声明在 src/actions/groups/<key>.mjs，平台组的声明由平台
// 适配器 `registerGroup()` 交进来，插件组的声明在插件包 manifest 的 `actions` 段、由内核在
// activate 后 `registerPluginGroup()` 交进来。工具面、提示词、控制台三处都从 `resolve()`
// 派生，谁都不再保存第二份清单。
//
// 能力位来自平台声明（profiles/platforms/<id>/platform.yml 的 actions 段），核心只认
// 「名字」这一件事：声明了就是有，没声明就是没有；`defaultOff` 由平台自己关。
import { readPlatformActions } from '../platforms/index.mjs';
import { PLATFORMS_ROOT } from '../profiles/paths.mjs';
import { z } from './schema.mjs';
import groups from './groups/index.mjs';

const GROUP_KEY_RE = /^[a-z][a-z0-9_]{1,31}$/;
const OP_RE = /^[a-z][a-z0-9_]{1,39}$/;
const CORE_ORDER_BASE = 100;
const PLATFORM_ORDER_BASE = 200;
const PLUGIN_ORDER_BASE = 300;

/** 核心组：key → 声明。 */
const core = new Map();
/** 平台组：platformId → Map(key → 声明)。 */
const platform = new Map();
/** 插件组：pluginId → Map(key → 声明)。插件工具与平台无关，对所有平台都可见。 */
const plugin = new Map();
/** 已经报到 stderr 的缺失，避免每次读快照都刷一遍。 */
const reported = new Set();

function invalid(message) {
  throw new Error(message);
}

function normalizeGroup(raw, source, index) {
  const where = raw?.file ?? '声明';
  const key = String(raw?.key ?? '').trim();
  if (!GROUP_KEY_RE.test(key)) invalid(`动作组 key「${key || '(空)'}」不合法：只能是 a-z0-9_，2~32 字（${where}）`);
  const ops = Array.isArray(raw?.ops) ? raw.ops : [];
  if (!ops.length) invalid(`动作组 ${key} 没有任何 op（${where}）`);

  const seen = new Set();
  const normalizedOps = ops.map((item) => {
    const op = String(item?.op ?? '').trim();
    if (!OP_RE.test(op)) invalid(`动作组 ${key} 里的 op「${op || '(空)'}」不合法：只能是 a-z0-9_，2~40 字（${where}）`);
    if (seen.has(op)) invalid(`动作组 ${key} 里 op ${op} 声明了两次（${where}）`);
    seen.add(op);
    if (!Array.isArray(item?.requires) || item.requires.some((flag) => typeof flag !== 'string' || !flag)) {
      invalid(`动作 ${key}.${op} 的 requires 必须是能力位名字的数组（${where}）`);
    }
    const params = item.params ?? {};
    if (typeof params !== 'object' || Array.isArray(params)) invalid(`动作 ${key}.${op} 的 params 必须是对象（${where}）`);
    if (source === 'plugin') {
      for (const [field, schema] of Object.entries(params)) {
        if (['op', 'key', 'token', 'sessionKey', 'callId', 'signal', '__proto__', 'constructor', 'prototype'].includes(field)) {
          invalid(`插件动作 ${key}.${op} 不能声明保留字段 ${field}`);
        }
        if (!(schema instanceof z.ZodType)) invalid(`插件动作参数 ${field} 必须使用 ctx.actions.schema`);
      }
      z.toJSONSchema(z.strictObject(params), { io: 'input' });
    }
    const handle = source === 'platform' ? item.call : item.run;
    if (typeof handle !== 'function') {
      invalid(`动作 ${key}.${op} 缺少 ${source === 'platform' ? 'call' : 'run'} 函数（${where}）`);
    }
    if (item.enabled !== undefined && typeof item.enabled !== 'function') {
      invalid(`动作 ${key}.${op} 的 enabled 必须是函数（${where}）`);
    }
    return {
      op,
      label: String(item.label ?? op).trim() || op,
      summary: String(item.summary ?? '').trim(),
      description: String(item.description ?? '').trim(),
      requires: [...new Set(item.requires)],
      paramRequires: source === 'core' ? item.paramRequires : undefined,
      params,
      run: source === 'platform' ? null : item.run,
      call: source === 'platform' ? item.call : null,
      render: typeof item.render === 'function' ? item.render : null,
      failure: String(item.failure ?? '').trim(),
      enabled: typeof item.enabled === 'function' ? item.enabled : null,
      listed: item.listed !== false,
      file: where
    };
  });

  return {
    key,
    label: String(raw?.label ?? key).trim() || key,
    summary: String(raw?.summary ?? '').trim(),
    order: Number.isFinite(raw?.order) ? raw.order : (source === 'core' ? CORE_ORDER_BASE + index * 10 : source === 'plugin' ? PLUGIN_ORDER_BASE + index * 10 : PLATFORM_ORDER_BASE),
    source,
    ops: normalizedOps
  };
}

/** 核心组：由 src/actions/groups/index.mjs 在模块加载时交进来。 */
export function defineGroup(raw) {
  const group = normalizeGroup(raw, 'core', core.size);
  if (core.has(group.key)) invalid(`核心动作组 ${group.key} 声明了两次（${group.file}）`);
  core.set(group.key, group);
  return group;
}

/** 平台组：适配器在加载期登记，key 与核心组或同平台其他组重名即失败。 */
export function registerGroup(platformId, raw) {
  const id = String(platformId ?? '').trim();
  if (!id) invalid('平台动作组必须声明平台 id');
  const group = normalizeGroup(raw, 'platform', 0);
  if (core.has(group.key)) invalid(`平台动作组 ${group.key} 与核心组重名（${group.file}）`);
  for (const table of plugin.values()) {
    if (table.has(group.key)) invalid(`平台动作组 ${group.key} 与插件组重名`);
  }
  const table = platform.get(id) ?? new Map();
  if (table.has(group.key)) invalid(`平台 ${id} 的动作组 ${group.key} 声明了两次（${group.file}）`);
  table.set(group.key, group);
  platform.set(id, table);
  return group;
}

/** 测试用：清空平台组（核心组由声明文件决定，不在这里重置）。 */
export function resetPlatformGroups() {
  platform.clear();
  reported.clear();
}

/**
 * 插件组：内核在插件激活后登记，一个插件最多一个组，与核心组及其它插件重名即失败。
 * 插件工具对所有平台可见，因此不进 `platform` 表。
 */
export function registerPluginGroup(pluginId, raw) {
  const id = String(pluginId ?? '').trim();
  if (!id) invalid('插件动作组必须声明插件 id');
  const group = normalizeGroup(raw, 'plugin', plugin.size);
  if (core.has(group.key)) invalid(`插件动作组 ${group.key} 与核心组重名（${group.file}）`);
  for (const table of platform.values()) {
    if (table.has(group.key)) invalid(`插件动作组 ${group.key} 与平台组重名`);
  }
  for (const [owner, table] of plugin) {
    if (table.has(group.key)) invalid(`插件动作组 ${group.key} 与插件 ${owner} 重名（${group.file}）`);
  }
  const table = plugin.get(id) ?? new Map();
  if (table.has(group.key)) invalid(`插件 ${id} 的动作组 ${group.key} 声明了两次（${group.file}）`);
  table.set(group.key, group);
  plugin.set(id, table);
  return group;
}

/** 插件卸载/重载时撤销它登记的全部动作组。 */
export function unregisterPlugin(pluginId) {
  const id = String(pluginId ?? '').trim();
  if (!id) return [];
  const table = plugin.get(id);
  if (!table) return [];
  const keys = [...table.keys()];
  plugin.delete(id);
  return keys;
}

/** 某个插件登记的动作组（重载前的一致性校验用）。 */
export function pluginGroupsOf(pluginId) {
  return [...(plugin.get(String(pluginId ?? '').trim())?.values() ?? [])];
}

/** 测试用：清空插件组。 */
export function resetPluginGroups() {
  plugin.clear();
}

/** 某个平台的全部组声明：核心在前、平台其次、插件最后，各自按 order 再按 key。 */
export function groupsOf(platformId) {
  const sort = (list) => [...list].sort((a, b) => a.order - b.order || a.key.localeCompare(b.key));
  const pluginGroups = [...plugin.values()].flatMap((table) => [...table.values()]);
  return [
    ...sort([...core.values()]),
    ...sort([...(platform.get(String(platformId ?? '').trim())?.values() ?? [])]),
    ...sort(pluginGroups)
  ];
}

function declaredActions(platformId) {
  return readPlatformActions({ root: PLATFORMS_ROOT, id: platformId });
}

/**
 * 一个 op 的可用性。三种原因分别是「平台没有」「平台默认关」「部署关掉」，
 * 都只影响这一个 op；整组没有可用 op 时组照常出现在快照里，只是没有工具。
 */
function stateOf(op, declared, cfg) {
  for (const flag of op.requires) {
    if (!declared.flags.has(flag)) return { state: 'unsupported', why: `平台未声明 ${flag}` };
  }
  for (const flag of op.requires) {
    if (declared.defaultOff.has(flag)) return { state: 'off', why: `${flag} 默认关闭` };
  }
  if (op.enabled && op.enabled(cfg) === false) return { state: 'off', why: '部署配置已关闭' };
  return { state: 'on', why: '' };
}

// 桥接与独立工具进程共用同一份预设投影。短等只影响参数，不单独注册动作。
export function withPresencePolicy(base, presence) {
  if (!(presence?.requestMs > 0)) return base;
  return {
    ...base,
    supports: [...base.supports, { id: 'presence', label: '在场' }],
    flags: new Set([...base.flags, 'presence', ...(presence.shortWaitMs > 0 ? ['shortWait'] : [])]),
  };
}

function resolveParams(op, declared) {
  if (!op.paramRequires) return op.params;
  return Object.fromEntries(Object.entries(op.params).filter(([name]) =>
    (op.paramRequires[name] ?? []).every(flag => declared.flags.has(flag) && !declared.defaultOff.has(flag))));
}

/**
 * 当前平台的动作全表（内部形状，含 params/run/call）。
 * `state` 只有 on/off/unsupported；快照、工具、提示词都是它的投影。
 *
 * `declared` 由调用方给：bridge 从自己那份平台根目录读（测试夹具会把它指到临时副本），
 * 独立进程从仓库根读。注册表本身不假设磁盘布局。
 */
export function resolve({ platform: platformId, cfg = {}, declared: given = null } = {}) {
  const id = String(platformId ?? '').trim();
  const declared = given ?? declaredActions(id);
  const rows = groupsOf(id).map((group) => ({
    ...group,
    ops: group.ops.map((op) => ({ ...op, params: resolveParams(op, declared), ...stateOf(op, declared, cfg) }))
  }));
  return {
    platform: id,
    declared: declared.supports.map((item) => ({ ...item, defaultOff: declared.defaultOff.has(item.id) })),
    reactions: declared.reactions,
    groups: rows
  };
}

/** 控制台与 HTTP 的快照：把内部字段（params/run/call/render）剥掉。 */
export function publicView(resolved) {
  return {
    platform: resolved.platform,
    declared: resolved.declared.map((item) => ({
      id: item.id,
      label: item.label,
      default: item.defaultOff ? 'off' : 'on'
    })),
    reactions: [...resolved.reactions],
    groups: resolved.groups.map((group) => ({
      key: group.key,
      label: group.label,
      source: group.source,
      order: group.order,
      summary: group.summary,
      ops: group.ops.map((op) => ({
        op: op.op,
        label: op.label,
        requires: [...op.requires],
        state: op.state,
        why: op.why
      }))
    }))
  };
}

export function snapshot(options) {
  return publicView(resolve(options));
}

/** 平台声明里能挂的反应种类（提示词据此决定要不要讲「顺手动作」）。 */
export function reactionsOf(platformId, declared = null) {
  const id = String(platformId ?? '').trim();
  return (declared ?? declaredActions(id)).reactions;
}

/**
 * 加载期体检：动作要的能力位平台没声明，逐条报到 stderr，同一份缺失只报一次。
 * 这是「声明了却没出现」唯一的自动提示——否则只能翻日志或看控制台。
 */
export function reportDeclaredIssues({ platform: platformId, cfg = {}, declared = null } = {}) {
  const id = String(platformId ?? '').trim();
  if (!id) return [];
  const issues = [];
  for (const group of resolve({ platform: id, cfg, declared }).groups) {
    for (const op of group.ops) {
      if (op.state !== 'unsupported') continue;
      const flag = op.requires.find((item) => op.why.includes(item));
      const mark = `${id}/${group.key}.${op.op}/${flag}`;
      if (reported.has(mark)) continue;
      reported.add(mark);
      issues.push({ group: group.key, op: op.op, flag });
      console.error(`[动作] ${group.key}.${op.op} 需要能力位 ${flag}，但平台 ${id} 的 platform.yml 未声明它——已跳过该 op`);
    }
  }
  return issues;
}

for (const group of groups) defineGroup(group);
