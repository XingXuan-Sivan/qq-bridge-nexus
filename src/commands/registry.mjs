// 命令注册表（契约见 docs/spec/COMMAND_REGISTRY.md）。
//
// 只做四件事：声明校验、路径匹配、判定、覆盖读写。handler 由调用方提供（内置在
// src/commands/，插件在自己的 index.mjs），本模块不 import 桥接的任何东西。
//
// 命令的层级由 path 表达：`['person', 'name']` 既是 `/person name` 的写法，也让 `/person`
// 自动成为一个组。组是派生出来的，不需要为了「能整组关掉」再单独声明一次。

export const COMMAND_SCOPES = ['all', 'private', 'group'];
export const COMMAND_PERMISSIONS = ['all', 'admin', 'owner'];

const SEGMENT_RE = /^[a-z][a-z0-9_-]{0,23}$/;
const MAX_DEPTH = 4;

function declarationError(message) {
  const error = new Error(message);
  error.code = 'invalid';
  return error;
}

function normalizePath(raw) {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_DEPTH) {
    throw declarationError(`命令 path 必须是 1–${MAX_DEPTH} 段数组：${JSON.stringify(raw)}`);
  }
  return raw.map((segment) => {
    const value = String(segment ?? '').trim().toLowerCase();
    if (!SEGMENT_RE.test(value)) throw declarationError(`命令路径段不合法：${JSON.stringify(segment)}（小写字母开头，字母/数字/_/-，≤24 字符）`);
    return value;
  });
}

/**
 * @param {object} options
 * @param {(msg:string)=>void} [options.log]
 */
export function createCommandRegistry({ log = () => {} } = {}) {
  /** @type {Map<string, object>} id → 节点；组也是节点，由子路径自动补齐。 */
  const nodes = new Map();
  /** @type {Map<string, string>} 路径键 → id；匹配与冲突检测都走它。 */
  const paths = new Map();
  // 控制台的逐条调整（权限 / 启用）按 id 存；注册元数据本身不可变。
  let overrides = new Map();

  const idOf = (path) => path.join('.');
  const keyOf = (path) => path.join(' ');
  const parentIdOf = (id) => (id.includes('.') ? id.slice(0, id.lastIndexOf('.')) : '');
  const childrenOf = (id) => [...nodes.values()]
    .filter((node) => parentIdOf(node.id) === id)
    .sort((a, b) => a.id.localeCompare(b.id));
  // 类型看「有没有 handler」，不看有没有子命令：组是入口，命令是执行体，两者互斥。
  const typeOf = (node) => (node.handler ? 'command' : 'group');

  /** 沿着路径向上的祖先链（不含自身），从根开始。 */
  function ancestorsOf(id) {
    const chain = [];
    let cursor = parentIdOf(id);
    while (cursor) {
      const node = nodes.get(cursor);
      if (node) chain.unshift(node);
      cursor = parentIdOf(cursor);
    }
    return chain;
  }

  /** 组节点：只承载层级与说明；权限/能力在组上不参与判定。 */
  function ensureGroup(path) {
    const key = keyOf(path);
    const known = paths.get(key);
    if (known) return nodes.get(known);
    const id = idOf(path);
    const node = {
      id,
      path: [...path],
      // 控制台展示用最后一段；完整写法由 path 拼出来（`/person name`）。
      name: path[path.length - 1],
      help: '',
      args: '',
      permission: 'all',
      scope: 'all',
      capabilities: Object.freeze([]),
      handler: null,
      source: 'bridge',
      pluginId: null,
      declared: false,
    };
    nodes.set(id, node);
    paths.set(key, id);
    if (path.length > 1) ensureGroup(path.slice(0, -1));
    return node;
  }

  function defaultPermissionFor(source) {
    // 插件命令默认只给 owner：要放进群里必须显式写 all，避免插件悄悄对所有人开放。
    return source === 'plugin' ? 'owner' : 'all';
  }

  /**
   * @param {{
   *   path: string[], help: string, args?: string,
   *   scope?: 'all'|'private'|'group', permission?: 'all'|'admin'|'owner',
   *   capabilities?: string[], handler?: ((ctx:object)=>Promise<any>)|null,
   *   source?: 'bridge'|'plugin', pluginId?: string|null,
   * }} input
   * @returns {object|false} 注册成功的节点；插件路径冲突返回 false
   */
  function register(input) {
    const path = normalizePath(input?.path);
    const key = keyOf(path);
    const source = input?.source === 'plugin' ? 'plugin' : 'bridge';
    const pluginId = source === 'plugin' ? String(input?.pluginId ?? '').trim() || null : null;
    if (source === 'plugin' && !pluginId) throw declarationError('插件命令必须带 pluginId');
    const id = source === 'plugin' ? `${pluginId}:${idOf(path)}` : idOf(path);
    const scope = input?.scope ?? 'all';
    const permission = input?.permission ?? defaultPermissionFor(source);
    const capabilities = [...new Set((input?.capabilities ?? []).map((cap) => String(cap ?? '').trim()).filter(Boolean))];
    const handler = input?.handler ?? null;
    if (!COMMAND_SCOPES.includes(scope)) throw declarationError(`命令 ${id} 的 scope 不合法：${scope}`);
    if (!COMMAND_PERMISSIONS.includes(permission)) throw declarationError(`命令 ${id} 的 permission 不合法：${permission}`);
    if (handler !== null && typeof handler !== 'function') throw declarationError(`命令 ${id} 的 handler 必须是函数`);
    if (!String(input?.help ?? '').trim()) throw declarationError(`命令 ${id} 缺少 help`);

    // 同一个写法只能属于一个来源：插件抢不走内置命令，内置也不会被插件覆盖。
    const occupied = paths.get(key);
    if (occupied) {
      const existing = nodes.get(occupied);
      if (existing?.declared) {
        if (source === 'plugin') {
          log(`[commands] 命令路径冲突：${key} 已被占用，忽略插件 ${pluginId}`);
          return false;
        }
        throw declarationError(`命令路径重复：/${key}`);
      }
    }

    // 先补齐祖先组，保证 /person 这类入口在只注册子命令时也能用。
    for (let depth = 1; depth < path.length; depth += 1) ensureGroup(path.slice(0, depth));

    const node = {
      id,
      path: [...path],
      name: path[path.length - 1],
      help: String(input.help ?? '').trim(),
      args: String(input.args ?? '').trim(),
      permission,
      scope,
      capabilities: Object.freeze(capabilities),
      handler,
      source,
      pluginId,
      declared: true,
    };
    nodes.set(id, node);
    paths.set(key, id);
    return node;
  }

  /** 文本匹配：从最多 4 段向下取最长的已注册路径，段必须整词相等。 */
  function match(text) {
    const raw = String(text ?? '').trim();
    if (!raw.startsWith('/')) return null;
    const body = raw.slice(1).trim();
    if (!body) return null;
    const words = body.split(/\s+/);
    for (let depth = Math.min(MAX_DEPTH, words.length); depth >= 1; depth -= 1) {
      const key = words.slice(0, depth).join(' ').toLowerCase();
      const id = paths.get(key);
      if (!id) continue;
      const node = nodes.get(id);
      if (!node) continue;
      let rest = body;
      for (let index = 0; index < depth; index += 1) rest = rest.replace(/^\S+\s*/, '');
      return { node, arg: rest.trim() };
    }
    return null;
  }

  const overrideOf = (id) => overrides.get(id) ?? {};

  function effectivePermission(id) {
    const node = nodes.get(String(id ?? ''));
    if (!node) return null;
    return overrideOf(node.id).permission ?? node.permission;
  }

  /** 自身或任一祖先组被关闭。 */
  function effectiveEnabled(node) {
    if (overrideOf(node.id).enabled === false) return false;
    return ancestorsOf(node.id).every((ancestor) => overrideOf(ancestor.id).enabled !== false);
  }

  /**
   * 判定一条命令当前能不能执行。
   * @returns {null|{reason:'disabled'|'scope'|'permission'|'capability', cap?:string}}
   */
  function judge(node, ctx = {}) {
    if (!effectiveEnabled(node)) return { reason: 'disabled' };
    if (node.scope !== 'all' && node.scope !== ctx.kind) return { reason: 'scope' };
    const permission = effectivePermission(node.id);
    if (permission !== 'all') {
      const role = ctx?.actor?.role ?? 'user';
      const allowed = permission === 'owner' ? role === 'owner' : (role === 'owner' || role === 'admin');
      if (!allowed) return { reason: 'permission' };
    }
    for (const cap of node.capabilities) {
      if (typeof ctx.actor?.can !== 'function' || !ctx.actor.can(cap)) return { reason: 'capability', cap };
    }
    return null;
  }

  async function dispatch(text, ctx = {}) {
    const hit = match(text);
    if (!hit) return { handled: false };
    const { node, arg } = hit;
    const denial = judge(node, ctx);
    if (denial) return { handled: true, denied: true, matchedId: node.id, reason: denial.reason, cap: denial.cap };
    // 组：没有 handler，回它的子树清单（由闸门渲染）。
    if (!node.handler) return { handled: true, matchedId: node.id, group: node.id };
    try {
      const result = await node.handler({
        ...ctx,
        text: String(text ?? '').trim(),
        arg,
        commandName: `/${node.path.join(' ')}`,
      });
      return { handled: true, matchedId: node.id, result };
    } catch (error) {
      log(`[commands] ${node.id} 执行失败：${error?.message ?? error}`);
      return { handled: true, matchedId: node.id, error };
    }
  }

  /** 给控制台/接口用：去掉 handler，附带有效字段；组节点不带权限与参数。 */
  function list() {
    // 保持注册顺序：控制台的树与 /help 的清单都按声明顺序排，读起来跟作者的意图一致。
    return [...nodes.values()]
      .map((node) => {
        const override = overrideOf(node.id);
        const base = {
          id: node.id,
          parentId: parentIdOf(node.id),
          path: [...node.path],
          name: node.name,
          command: `/${node.path.join(' ')}`,
          type: typeOf(node),
          help: node.help,
          enabled: override.enabled !== false,
          effectiveEnabled: effectiveEnabled(node),
          overridden: Object.keys(override).length > 0,
          source: node.source,
          pluginId: node.pluginId,
        };
        if (!node.handler) return base;
        return {
          ...base,
          args: node.args,
          scope: node.scope,
          permission: override.permission ?? node.permission,
          defaultPermission: node.permission,
          capabilities: [...node.capabilities],
        };
      });
  }

  function viewOf(id) {
    return list().find((item) => item.id === id) ?? null;
  }

  function stageOverride(target, id, patch, force) {
    const node = nodes.get(String(id ?? ''));
    if (!node) {
      const error = new Error(`没有这条命令：${id}`);
      error.code = 'unknown';
      throw error;
    }
    if (!force && ancestorsOf(node.id).some((ancestor) => overrideOf(ancestor.id).enabled === false)) {
      const error = new Error('所属命令组已关闭，先开启整组再改这里');
      error.code = 'locked';
      throw error;
    }
    const current = { ...target.get(node.id) };
    if ('permission' in patch) {
      if (!node.handler) {
        const error = new Error('命令组没有可调整的权限');
        error.code = 'invalid';
        throw error;
      }
      const value = patch.permission;
      if (value == null || value === node.permission) delete current.permission;
      else if (!COMMAND_PERMISSIONS.includes(value)) {
        const error = new Error(`权限不合法：${value}`);
        error.code = 'invalid';
        throw error;
      } else current.permission = value;
    }
    if ('enabled' in patch) {
      if (patch.enabled == null || patch.enabled === true) delete current.enabled;
      else current.enabled = false;
    }
    if (Object.keys(current).length) target.set(node.id, current);
    else target.delete(node.id);
  }

  function setOverride(id, patch = {}, { force = false } = {}) {
    stageOverride(overrides, id, patch, force);
    return viewOf(id);
  }

  // 同步持久化成功后一次替换，校验与写盘失败都保留旧的运行态。
  function saveOverrides(changes, persist) {
    if (!Array.isArray(changes) || !changes.length) throw new Error('没有要保存的修改');
    const draft = new Map(overrides);
    const seen = new Set();
    for (const change of changes) {
      if (typeof change?.id !== 'string' || !change.id || seen.has(change.id)) throw new Error('命令 ID 缺失或重复');
      const { id, ...patch } = change;
      if (!Object.keys(patch).length || Object.keys(patch).some(key => !['permission', 'enabled'].includes(key))
        || ('enabled' in patch && typeof patch.enabled !== 'boolean')
        || ('permission' in patch && !COMMAND_PERMISSIONS.includes(patch.permission))) {
        throw new Error(`命令 ${id} 的设置无效`);
      }
      seen.add(id);
      stageOverride(draft, id, patch, true);
    }
    // 本批可以先开启父组再编辑子项，也可先修改子项再关闭父组。始终关闭的祖先仍锁定子项。
    for (const id of seen) {
      if (ancestorsOf(id).some(a => overrides.get(a.id)?.enabled === false && draft.get(a.id)?.enabled === false)) {
        throw Object.assign(new Error('所属命令组已关闭，先开启整组再改这里'), { code: 'locked' });
      }
    }
    persist(Object.fromEntries(draft));
    overrides = draft;
  }

  /** 启动时套用 config.json 里存的覆盖；未知 id 只记日志。 */
  function loadOverrides(map = {}) {
    for (const [id, patch] of Object.entries(map ?? {})) {
      try {
        setOverride(id, patch, { force: true });
      } catch (error) {
        log(`[commands] 忽略无效覆盖 ${id}：${error?.message ?? error}`);
      }
    }
  }

  function overrideSnapshot() {
    return Object.fromEntries([...overrides.entries()].map(([id, patch]) => [id, { ...patch }]));
  }

  function drop(id) {
    const node = nodes.get(id);
    if (node) paths.delete(keyOf(node.path));
    nodes.delete(id);
    overrides.delete(id);
  }

  function pruneEmptyGroups() {
    let changed = true;
    while (changed) {
      changed = false;
      for (const node of [...nodes.values()]) {
        if (node.declared || childrenOf(node.id).length) continue;
        drop(node.id);
        changed = true;
      }
    }
  }

  function unregister(id) {
    if (!nodes.has(String(id ?? ''))) return false;
    drop(String(id));
    pruneEmptyGroups();
    return true;
  }

  function unregisterPlugin(pluginId) {
    const ids = [...nodes.values()].filter((node) => node.pluginId === pluginId).map((node) => node.id);
    return ids.filter((id) => unregister(id)).length;
  }

  function get(id) {
    return nodes.get(String(id ?? '')) ?? null;
  }

  return {
    register,
    match,
    dispatch,
    judge,
    list,
    get,
    effectivePermission,
    ancestorsOf: (id) => ancestorsOf(String(id ?? '')),
    childrenOf: (id) => childrenOf(String(id ?? '')),
    typeOf: (id) => {
      const node = nodes.get(String(id ?? ''));
      return node ? typeOf(node) : null;
    },
    unregister,
    unregisterPlugin,
    setOverride,
    saveOverrides,
    loadOverrides,
    overrideSnapshot,
    get size() { return nodes.size; },
  };
}
