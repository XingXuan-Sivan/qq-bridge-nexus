// 插件内核（docs/spec/PLUGIN_KERNEL.md §2/§5/§6/§12，P2a）。
//
// 内核的职责只有四件事：发现并校验插件、把钩子分发给它们、给人格 provider 一个注册表、
// 在出错时保证主链不受影响。它**不认识**任何具体插件，也不解释插件的配置字段。
//
// 管理动作 enable / disable / reload 只改运行态与 `config.json` 的 `plugins` 段：
// 启停本身就是配置态，改完立即生效并跨重启保留，不存在「界面和文件各说一套」的第二种存储。
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { validateManifest, resolvePackageFile, KNOWN_HOOKS, PLUGIN_ID_RE, PROMPT_BLOCK_MAX_CHARS_LIMIT } from './manifest.mjs';
import { applyPluginConfig } from './config-schema.mjs';
import { normalizeConfig, LIMIT_SPECS } from './config.mjs';
import { createAuditLog } from './audit.mjs';
import { createPersonaRegistry } from './persona.mjs';
import { createPromptBlockRegistry } from './prompt-blocks.mjs';
import { createHostApi } from './host-api.mjs';
import { registerPluginGroup, unregisterPlugin as unregisterPluginActions } from '../actions/registry.mjs';
import { stageFromDirectory, stageFromZip, discardStaging, moveDirToTrash } from './install.mjs';
// 段形状校验用中立段模块：插件 onOutbound 返回的段必须过同一道校验，
// 否则插件可以用「改造出站」的名义把发不出去的段塞给适配器。
import { normalizeSegments } from '../user-side/segments.mjs';

const DISPOSE_TIMEOUT_MS = 2000;
const AUDIT_TAIL_BYTES = 64 * 1024;
const AUDIT_TAIL_LINES = 200;
// 入站替换文本上限：防止插件把一条短消息换成一大段，把后面的处理撑坏。
const INBOUND_TEXT_MAX = 4000;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function withTimeout(promise, timeoutMs, label) {
  let timer;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`${label} 超时 ${timeoutMs}ms`);
      error.code = 'PLUGIN_HOOK_TIMEOUT';
      reject(error);
    }, timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function isoNow() {
  return new Date().toISOString();
}

const ICON_MIME = {
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

// 包内资源允许的类型：说明文档里引用的图片 + 插件页面会用到的静态文件。
const ASSET_MIME = {
  ...ICON_MIME,
  '.gif': 'image/gif',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
};

/**
 * 把包内图标读成 data URL。清单已校验过槽位与大小，这里只负责编码；
 * 读不到或后缀不在白名单时返回 null，控制台用默认字形。
 */
function iconDataUrl(dir, rel) {
  const resolved = resolvePackageFile(dir, rel);
  if (!resolved) return null;
  const mime = ICON_MIME[path.extname(resolved.abs).toLowerCase()];
  if (!mime) return null;
  try {
    return `data:${mime};base64,${fs.readFileSync(resolved.abs).toString('base64')}`;
  } catch {
    return null;
  }
}

/**
 * Windows 记事本等编辑器会给 JSON 加 BOM，`JSON.parse` 会把 BOM 当成非法字符。
 * 插件清单是用户手写的，读的时候统一剥掉，避免「文件看着没错但插件装不上」。
 */
function readJsonFile(file) {
  const text = fs.readFileSync(file, 'utf8');
  return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
}

/**
 * 把监听事件的绝对路径翻译成插件 id；不在 plugins/ 下或不是合法 id 的一律忽略。
 * 提成顶层函数是为了单测能直接覆盖路径边界（不依赖 fs.watch 的平台行为）。
 */
export function pluginIdFromPath(pluginDir, filePath) {
  const relative = path.relative(pluginDir, filePath);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null;
  const [top] = relative.split(path.sep);
  if (!top || top.startsWith('.') || !PLUGIN_ID_RE.test(top)) return null;
  return top;
}

/**
 * @param {object} options
 * @param {string} options.rootDir      安装插件目录（`plugins/`）
 * @param {string} [options.builtinRoot] 内置插件目录（`builtin-plugins/`）
 * @param {string} options.stateDir     桥接 state 目录
 * @param {object} options.config       `config.json` 的 `plugins` 段（规范化前的原始对象）
 * @param {(config: object) => void} options.saveConfig 把插件配置写回 `config.json` 的 `plugins` 段
 * @param {(message: string) => void} options.log
 * @param {object} [options.deps]       { commandRegistry, adapterRegistry, transportRegistry, agentRegistry, sendMessage, hasSession, fetch, now, random }
 */
export async function createPluginKernel({ rootDir, builtinRoot = null, stateDir, log, config: initialConfig = null, saveConfig = null, deps = {} }) {
  const logLine = (message) => log?.(message);
  const loaded = normalizeConfig(initialConfig);
  const config = loaded.config;
  const warnings = [...(loaded.warnings ?? [])];
  const builtinDir = builtinRoot ? path.resolve(builtinRoot) : null;
  const persist = (next) => {
    if (typeof saveConfig !== 'function') throw new Error('插件内核未接线 saveConfig');
    saveConfig(next);
  };
  const persistErrorText = () => '写入 config.json 的 plugins 段失败';

  /**
   * 把单个插件的启用状态写回配置（plugins.<id>.enabled）。
   * 启停本身就是配置态：控制台点一次就跨重启生效，不另设「写回配置」的开关。
   * 已经是目标值时不动文件（缺省 true，所以刚装好的插件停用一次才会出现条目）。
   * @returns {{ ok: boolean, changed?: boolean, error?: string }}
   */
  function persistEnabled(id, enabled) {
    const raw = structuredClone(config);
    if ((raw.plugins?.[id]?.enabled !== false) === enabled) return { ok: true, changed: false };
    raw.plugins[id] = { ...(raw.plugins[id] ?? {}), enabled };
    const { config: next, warnings } = normalizeConfig(raw);
    if (warnings.length) return { ok: false, error: warnings.join('；') };
    try {
      persist(next);
    } catch (error) {
      return { ok: false, error: `${persistErrorText()}：${error?.message ?? error}` };
    }
    Object.assign(config, next);
    return { ok: true, changed: true };
  }

  const auditFile = path.join(stateDir, 'plugins', 'audit.jsonl');
  const audit = createAuditLog({
    file: auditFile,
    maxBytes: config.audit.maxBytes,
    keep: config.audit.keep,
    enabled: config.audit.enabled,
    log: logLine,
  });
  const persona = createPersonaRegistry({
    log: logLine,
    stateFile: path.join(stateDir, 'persona-cache.json'),
    ttlMs: config.persona.cache.ttlMs,
    minRefreshGapMs: config.persona.cache.minRefreshGapMs,
    staleMaxMs: config.persona.cache.staleMaxMs,
    now: deps.now,
  });
  // 具名注入块：与宿主共用同一个注册表。插件的新增块与内核块因此享有同一套类别顺序、
  // 同一套「已读未读」判断和同一个预览出口；各自建表会让两边看见不同的提示词。
  const promptBlockRegistry = deps.promptBlocks ?? createPromptBlockRegistry({
    log: logLine,
    maxTotalChars: config.limits.maxPromptAppendChars,
  });
  // 定时任务类型：id → { id, label, description, validate, run, pluginId }。
  // 只允许插件注册；同一 id 先到先得，重复注册记日志并忽略，避免两个插件抢同一个类型。
  const taskTypeIndex = new Map();

  const entries = [];
  const entryById = new Map();
  const hookIndex = new Map(KNOWN_HOOKS.map((hook) => [hook, []]));
  // 管理动作串行化：reload 期间不能让另一个 reload/enable 插进来，否则 hookIndex 会被写乱。
  let queue = Promise.resolve();

  // ── 文件监听（P2c）─────────────────────────────────────────────
  // 默认关。开启后只重载「变更文件所属的那一个插件」，其余插件不受影响；
  // 同一个插件 500ms 内的多次事件合并成一次重载（编辑器保存经常连发好几个）。
  const WATCH_DEBOUNCE_MS = 500;
  let watcher = null;
  const watchTimers = new Map();

  /** 把监听事件的绝对路径翻译成插件 id；不在 plugins/ 下或不是合法 id 的一律忽略。 */
  function pluginIdForEvent(filePath) {
    return pluginIdFromPath(rootDir, filePath);
  }

  function stopWatching() {
    for (const timer of watchTimers.values()) clearTimeout(timer);
    watchTimers.clear();
    if (!watcher) return;
    try { watcher.close(); } catch { /* 关不掉也不影响退出 */ }
    watcher = null;
  }

  function startWatching() {
    if (!config.watch || watcher) return;
    try {
      watcher = fs.watch(rootDir, { recursive: true }, (_event, filename) => {
        const id = pluginIdForEvent(path.join(rootDir, String(filename ?? '')));
        if (!id) return;
        const existing = watchTimers.get(id);
        if (existing) clearTimeout(existing);
        watchTimers.set(id, setTimeout(() => {
          watchTimers.delete(id);
          const entry = entryById.get(id);
          // 已卸载/停用/本身坏掉的插件不自动重载：避免「删目录」把 failed 状态反复刷成 reload-failed。
          if (!entry || entry.status === 'disabled' || entry.status === 'invalid') return;
          withLock(() => doReload(id)).catch((error) => logLine(`⚠️ [plugins] 监听重载 ${id} 失败：${error?.message ?? error}`));
        }, WATCH_DEBOUNCE_MS));
      });
      watcher.on('error', (error) => {
        logLine(`⚠️ [plugins] 文件监听出错，已停止（后续只能手动重载）：${error?.message ?? error}`);
        stopWatching();
      });
      logLine(`[plugins] 文件监听已开启（${rootDir}，默认关，仅开发时建议开）`);
    } catch (error) {
      watcher = null;
      logLine(`⚠️ [plugins] 文件监听不可用，已降级为手动重载：${error?.message ?? error}`);
    }
  }

  function withLock(fn) {
    const run = queue.then(fn, fn);
    queue = run.catch(() => {});
    return run;
  }

  function createEntry(id, previous) {
    const entry = {
      id,
      name: previous?.name ?? id,
      version: previous?.version ?? null,
      builtin: previous?.builtin ?? false,
      status: 'invalid',
      error: null,
      manifest: null,
      hooks: [],
      commands: [],
      dispose: null,
      transports: [],
      agentProviders: [],
      consoleRoutes: [],
      icon: null,
      actions: [],
      config: config.plugins[id]?.config ?? {},
      updatedAt: null,
      stats: {
        hookCalls: 0,
        hookErrors: 0,
        lastHookAt: null,
        lastErrorAt: null,
        reloads: 0,
        ...(previous?.stats ?? {}),
      },
    };
    return entry;
  }

  function indexEntry(entry) {
    const existing = entryById.get(entry.id);
    if (!existing) entries.push(entry);
    else entries[entries.indexOf(existing)] = entry;
    entryById.set(entry.id, entry);
  }

  function removeHookEntries(id) {
    for (const list of hookIndex.values()) {
      for (let i = list.length - 1; i >= 0; i -= 1) {
        if (list[i].id === id) list.splice(i, 1);
      }
    }
  }

  /** 把 persona 注册真正落到注册表（config.json 里 plugins.persona.providers 的白名单也在这里判）。 */
  function commitPersona(provider, pluginId) {
    const allowed = config.persona.providers;
    // 空数组 = 所有注册成功的 provider 都可用；列了 id 就只有列表里的，其余忽略并记日志。
    if (allowed.length && !allowed.includes(String(provider?.id))) {
      logLine(`[plugins] ${pluginId} 的人格 provider "${provider?.id}" 未在 config.json 的 plugins.persona.providers 中启用，已忽略`);
      return;
    }
    persona.register(provider, pluginId);
  }

  /** 校验并登记一个插件任务类型；返回规范化后的定义，失败返回 null（只记日志不抛，避免拖垮 activate）。 */
  function commitTaskType(definition, pluginId) {
    const id = String(definition?.id ?? '');
    const label = String(definition?.label ?? '').trim();
    if (!PLUGIN_ID_RE.test(id)) {
      logLine(`⚠️ [plugins] ${pluginId} 注册任务类型失败：id「${id}」不合法（小写字母开头，1–40 位）`);
      return null;
    }
    if (!label || label.length > 40) {
      logLine(`⚠️ [plugins] ${pluginId} 注册任务类型 ${id} 失败：label 必填且不超过 40 字`);
      return null;
    }
    if (typeof definition?.run !== 'function') {
      logLine(`⚠️ [plugins] ${pluginId} 注册任务类型 ${id} 失败：缺少 run(task, ctx)`);
      return null;
    }
    if (taskTypeIndex.has(id)) {
      logLine(`⚠️ [plugins] 任务类型 ${id} 已被 ${taskTypeIndex.get(id).pluginId} 注册，忽略 ${pluginId} 的重复注册`);
      return null;
    }
    if (definition.validate !== undefined && typeof definition.validate !== 'function') {
      logLine(`⚠️ [plugins] ${pluginId} 注册任务类型 ${id} 失败：validate 必须是函数`);
      return null;
    }
    const entry = {
      id,
      label,
      description: String(definition.description ?? '').slice(0, 200),
      validate: typeof definition.validate === 'function' ? definition.validate : null,
      run: definition.run,
      pluginId,
    };
    taskTypeIndex.set(id, entry);
    return entry;
  }

  function unregisterTaskTypes(pluginId) {
    for (const [id, entry] of taskTypeIndex) {
      if (entry.pluginId === pluginId) taskTypeIndex.delete(id);
    }
  }

  // 插件页面接口：key 是 `<pluginId> <METHOD> <path>`。同插件重复注册在 activate 阶段就抛错，
  // 这样插件是 failed 而不是「一半接口生效」。
  const consoleRoutes = new Map();
  const CONSOLE_METHODS = new Set(['GET', 'POST', 'PATCH', 'DELETE']);

  function prepareConsoleRoute(definition, pluginId) {
    if (!definition || typeof definition !== 'object') throw new Error('console.route 需要 { method, path, handler }');
    const method = String(definition.method ?? 'GET').toUpperCase();
    if (!CONSOLE_METHODS.has(method)) throw new Error(`console.route 不支持 ${method}`);
    const routePath = String(definition.path ?? '');
    if (!routePath.startsWith('/') || routePath.includes('..') || routePath.includes('?')) {
      throw new Error(`console.route 的 path 非法：${routePath}`);
    }
    if (typeof definition.handler !== 'function') throw new Error('console.route 缺少 handler');
    return { pluginId, method, path: routePath, handler: definition.handler };
  }

  function registerPendingConsoleRoute(definition, pluginId, pending) {
    const route = prepareConsoleRoute(definition, pluginId);
    if (pending.consoleRoutes.some((item) => item.method === route.method && item.path === route.path)) {
      throw new Error(`console.route 重复注册：${route.method} ${route.path}`);
    }
    pending.consoleRoutes.push(route);
    return true;
  }

  function unregisterConsoleRoutes(pluginId) {
    for (const [key, route] of consoleRoutes) {
      if (route.pluginId === pluginId) consoleRoutes.delete(key);
    }
  }

  /**
   * 执行插件页面接口（桥接把 `/plugin-api/<id><path>` 转过来）。
   *
   * @param {string} pluginId
   * @param {string} method
   * @param {string} routePath 已去掉前缀的路径
   * @param {{ query?: object, body?: unknown, headers?: object }} input
   * @returns {Promise<{ status: number, json?: unknown, text?: string }>}
   */
  async function handleConsoleRoute(pluginId, method, routePath, { query = {}, body = null, headers = {} } = {}) {
    const entry = entryById.get(pluginId);
    if (!entry || entry.status !== 'active') return { status: 404, json: { error: '插件未加载' } };
    const route = consoleRoutes.get(`${pluginId} ${String(method).toUpperCase()} ${routePath}`);
    if (!route) {
      // 同一个路径注册了别的方法时回 405：插件拿不到的方法错误会被误当成「路径写错」。
      const otherMethod = [...consoleRoutes.keys()].some((key) => key.startsWith(`${pluginId} `) && key.endsWith(` ${routePath}`));
      return otherMethod ? { status: 405, json: { error: '方法不允许' } } : { status: 404, json: { error: '接口不存在' } };
    }
    let result;
    try {
      result = await withTimeout(
        Promise.resolve().then(() => route.handler({ query, body, headers })),
        config.limits.hookTimeoutMs,
        `${pluginId}.console`,
      );
    } catch (error) {
      audit.append('error', { id: pluginId, where: `console ${routePath}`, message: error?.message ?? String(error) });
      return { status: 500, json: { error: '插件接口出错' } };
    }
    if (!result || typeof result !== 'object') return { status: 204 };
    const status = Number.isInteger(result.status) ? result.status : 200;
    if (result.json !== undefined) {
      const text = JSON.stringify(result.json);
      if (Buffer.byteLength(text) > 256 * 1024) return { status: 500, json: { error: '插件接口返回过大' } };
      return { status, json: result.json };
    }
    if (typeof result.text === 'string') {
      if (Buffer.byteLength(result.text) > 256 * 1024) return { status: 500, json: { error: '插件接口返回过大' } };
      return { status, text: result.text };
    }
    return { status };
  }

  // ── 通用能力：Agent 调用（ctx.agent） ──────────────────────────────────────
  // 一次 Agent 调用的文本上限：比一条消息大得多，但不允许把整份对话塞进去。
  const AGENT_TEXT_MAX = 12000;

  // Agent 调用按插件串行：一个插件同时只跑一个 turn，插件不用自己处理并发。
  const agentBusy = new Map();
  // activate 期间插件还没有 entry，正在构建的插件同样要允许调用 Agent。
  const building = new Set();
  // 动作表默认用核心注册表；测试与宿主都可以用 deps.actionRegistry 覆盖。
  const actionRegistry = deps.actionRegistry ?? { registerPluginGroup, unregisterPlugin: unregisterPluginActions };

  function enqueueAgent(pluginId, task) {
    const previous = agentBusy.get(pluginId) ?? Promise.resolve();
    const run = previous.then(task, task);
    agentBusy.set(pluginId, run.then(() => {}, () => {}));
    return run;
  }

  function assertActivePlugin(pluginId, capability) {
    if (building.has(pluginId)) return entryById.get(pluginId) ?? null;
    const entry = entryById.get(pluginId);
    if (!entry || entry.status !== 'active') throw new Error(`插件 ${pluginId} 当前不是 active，不能调用 ${capability}`);
    return entry;
  }

  function normalizeAgentText(text) {
    const prompt = typeof text === 'string' ? text.trim() : '';
    if (!prompt) throw new Error('Agent 文本不能为空');
    if (prompt.length > AGENT_TEXT_MAX) throw new Error(`Agent 文本不超过 ${AGENT_TEXT_MAX} 字`);
    return prompt;
  }

  /**
   * `ctx.agent.ask()`：一次性问答。preset 原样交给桥接校验，内核不认识 preset 名。
   */
  async function askAgent(pluginId, text, options = {}) {
    assertActivePlugin(pluginId, 'ctx.agent.ask');
    if (typeof deps.askAgent !== 'function') throw new Error('桥接没有提供 Agent 能力');
    const prompt = normalizeAgentText(text);
    const label = typeof options?.label === 'string' ? options.label.trim().slice(0, 40) : '';
    const timeoutMs = Math.max(1000, Math.min(300000, Number(options?.timeoutMs) || 120000));
    const queued = agentBusy.has(pluginId);
    const startedAt = Date.now();
    try {
      const result = await enqueueAgent(pluginId, () => deps.askAgent({ pluginId, label, text: prompt, timeoutMs, preset: options?.preset }));
      audit.append('agent-ask', { plugin: pluginId, ok: true, ms: Date.now() - startedAt, chars: prompt.length, label, queued });
      return { text: String(result?.text ?? '') };
    } catch (error) {
      audit.append('agent-ask', { plugin: pluginId, ok: false, ms: Date.now() - startedAt, chars: prompt.length, label, queued, reason: String(error?.message ?? error) });
      throw error;
    }
  }

  /**
   * `ctx.agent.session()`：多轮会话。sessionId 只读（诊断 + 日志），插件不能拿它当句柄；
   * 每轮 prompt 与 ask 共用同一个按插件串行的队列。
   */
  async function openAgentSession(pluginId, options = {}) {
    assertActivePlugin(pluginId, 'ctx.agent.session');
    if (typeof deps.agentSession !== 'function') throw new Error('桥接没有提供 Agent 能力');
    const label = typeof options?.label === 'string' ? options.label.trim().slice(0, 40) : '';
    const handle = await deps.agentSession({ pluginId, label, preset: options?.preset });
    return {
      sessionId: String(handle?.sessionId ?? ''),
      preset: String(handle?.preset ?? ''),
      workspace: handle?.workspace ?? null,
      prompt: async (text, promptOptions = {}) => {
        const prompt = normalizeAgentText(text);
        return enqueueAgent(pluginId, () => handle.prompt(prompt, promptOptions));
      },
      close: () => handle.close(),
    };
  }

  async function disposeEntry(entry) {
    removeHookEntries(entry.id);
    if (entry.dispose) {
      try {
        await withTimeout(Promise.resolve().then(() => entry.dispose()), DISPOSE_TIMEOUT_MS, `${entry.id}.dispose`);
      } catch (error) {
        logLine(`⚠️ [plugins] ${entry.id} 清理失败：${error?.message ?? error}`);
      }
      entry.dispose = null;
    }
    persona.unregister(entry.id);
    // 命令与注入块按 pluginId 批量注销：卸载/停用/重载后旧内容不能继续进 prompt。
    deps.commandRegistry?.unregisterPlugin?.(entry.id);
    promptBlockRegistry.unregisterPlugin(entry.id);
    actionRegistry.unregisterPlugin?.(entry.id);
    unregisterTaskTypes(entry.id);
    deps.adapterRegistry?.unregisterPlugin?.(entry.id);
    // 插件提供的平台：先注销再 close。注销后新建的事件不会再路由到它，
    // 而 close() 有 2s 上限——一个写坏的 socket 不能把整个进程的退出拖住。
    const transports = deps.transportRegistry?.unregisterTransportsByOwner?.(entry.id) ?? [];
    for (const transport of transports) {
      if (typeof transport.close !== 'function') continue;
      try {
        await withTimeout(Promise.resolve().then(() => transport.close()), DISPOSE_TIMEOUT_MS, `${entry.id}.${transport.id}.close`);
      } catch (error) {
        logLine(`⚠️ [plugins] ${entry.id} 的平台 ${transport.id} 关闭失败：${error?.message ?? error}`);
      }
    }
    // 插件提供的 Agent 平台：按 owner 批量注销。没有 close 可等（连接层句柄归
    // runtime.mjs 的进程单例，换执行体才重置），但有两条硬拒绝：内置平台不能按 owner 清，
    // 正在当「当前执行体」的平台也不能随插件卸载 —— 这类拒绝只记日志，不阻断卸载。
    try {
      deps.agentRegistry?.unregisterByOwner?.(entry.id);
    } catch (error) {
      logLine(`⚠️ [plugins] ${entry.id} 的 Agent 平台未注销：${error?.message ?? error}`);
    }
    entry.commands = [];
    entry.blocks = [];
    entry.decorations = [];
    entry.overrides = [];
    entry.memories = [];
    entry.taskTypes = [];
    entry.transports = [];
    entry.agentProviders = [];
    entry.consoleRoutes = [];
    unregisterConsoleRoutes(entry.id);
    entry.consoleRoutes = [];
    entry.actions = [];
    entry.hooks = [];
    if (entry.status === 'active') entry.status = 'stopped';
    entry.updatedAt = isoNow();
  }

  /**
   * 构建一个新实例：读清单 → 校验 →（未禁用时）import + activate。
   * 关键点：钩子与 persona 都先收在 `pending` 里，**不碰全局索引**；调用方确认成功后再 commit。
   * 这样 reload 失败时旧实例原封不动，persona 也不会被半成品 provider 顶掉。
   */
  async function buildInstance(dirName, { builtin = false } = {}) {
    const pluginDir = path.join(builtin && builtinDir ? builtinDir : rootDir, dirName);
    const manifestFile = path.join(pluginDir, 'plugin.json');

    let raw;
    try {
      raw = readJsonFile(manifestFile);
    } catch (error) {
      return { ok: false, error: `读取 plugin.json 失败: ${error?.message ?? error}` };
    }

    const checked = validateManifest(raw, dirName, pluginDir);
    if (!checked.ok) return { ok: false, error: checked.errors.join('；') };
    const manifest = checked.manifest;

    // 启用状态只有一份：配置里的 plugins.<id>.enabled（启停动作会先把它写回去）。
    if (config.plugins[dirName]?.enabled === false) {
      return { ok: true, status: 'disabled', builtin, dir: pluginDir, manifest, hooks: [], personas: [], memories: [], dispose: null };
    }

    const mainPath = resolvePackageFile(pluginDir, manifest.files.main)?.abs;
    if (!mainPath) {
      return { ok: false, error: `入口不存在: ${manifest.files.main}`, manifest };
    }

    let mod;
    try {
      // ESM 有 import 缓存：不换 URL 的话，改了磁盘上的文件重载还是旧代码。
      const stat = fs.statSync(mainPath);
      mod = await import(`${pathToFileURL(mainPath).href}?v=${stat.mtimeMs}`);
    } catch (error) {
      return { ok: false, error: `import 失败: ${error?.message ?? error}`, manifest };
    }

    const activate = mod.activate ?? mod.default?.activate;
    if (typeof activate !== 'function') {
      return { ok: false, error: '入口必须导出 activate(ctx)', manifest };
    }

    const pending = { hooks: [], personas: [], commands: [], blocks: [], decorations: [], overrides: [], taskTypes: [], memories: [], adapters: [], transports: [], agentProviders: [], consoleRoutes: [], actions: [] };
    const ctx = createHostApi({
      id: dirName,
      version: manifest.version,
      permissions: manifest.permissions,
      config: config.plugins[dirName]?.config ?? {},
      stateDir,
      log: logLine,
      deps: {
        registerPersona: (provider, pluginId) => pending.personas.push({ provider, pluginId }),
        registerPromptBlock: (definition, pluginId) => {
          // 模板优先：声明了 template 就用文件正文，没有才用代码里的 render()。
          let prepared = definition;
          if (definition && typeof definition.template === 'string') {
            try {
              const text = fs.readFileSync(path.join(pluginDir, definition.template), 'utf8');
              prepared = { ...definition, render: () => text.trim() };
            } catch (error) {
              logLine(`⚠️ [plugins] ${pluginId} 读取块模板 ${definition.template} 失败：${error?.message ?? error}`);
              return false;
            }
          }
          pending.blocks.push({ definition: prepared, pluginId });
          return true;
        },
        registerPromptDecorate: (definition, pluginId) => {
          pending.decorations.push({ definition, pluginId });
          return true;
        },
        registerPromptOverride: (definition, pluginId) => {
          pending.overrides.push({ definition, pluginId });
          return true;
        },
        unregisterPersona: (pluginId) => persona.unregister(pluginId),
        registerTaskType: (definition, pluginId) => {
          pending.taskTypes.push({ definition, pluginId });
          return true;
        },
        registerPluginCommand: (definition, pluginId) => {
          pending.commands.push({ definition, pluginId });
          return true;
        },
        registerAdapter: (kind, adapter, pluginId) => {
          pending.adapters.push({ kind, adapter, pluginId });
          return true;
        },
        unregisterAdapters: (pluginId) => deps.adapterRegistry?.unregisterPlugin?.(pluginId),
        registerTransport: (definition, pluginId) => {
          pending.transports.push({ definition, pluginId });
          return true;
        },
        listTransports: () => deps.transportRegistry?.list?.() ?? [],
        unregisterTransport: (pluginId) => deps.transportRegistry?.unregisterTransportsByOwner?.(pluginId) ?? [],
        registerConsoleRoute: (definition, pluginId) => registerPendingConsoleRoute(definition, pluginId, pending),
        // 动作注册只登记声明，真正入表在 commit（那时才确定插件是 active）；
        // 与清单 `actions` 段的一致性校验在 activate 之后统一做。
        registerPluginActions: (definition, pluginId) => {
          if (pending.actions.length) throw new Error('一个插件只能注册一个动作组');
          pending.actions.push({ definition, pluginId });
          return true;
        },
        askAgent: (pluginId, text, options) => askAgent(pluginId, text, options),
        agentSession: (pluginId, options) => openAgentSession(pluginId, options),
        agentInfo: (pluginId, key) => (typeof deps.agentInfo === 'function' ? deps.agentInfo(pluginId, key) : null),
        // Agent 平台直接进注册表（不在这里建连接层）：`createRuntime` 只在它被选为
        // 当前执行体时由 runtime.mjs 调一次，拿的是 `platforms.agents.<id>` 的活配置。
        registerAgentProvider: (definition, pluginId) => {
          pending.agentProviders.push({ definition, pluginId });
          return true;
        },
        listAgentPlatforms: () => deps.agentRegistry?.list?.() ?? [],
        sendToQQ: deps.sendToQQ,
        sendMessage: deps.sendMessage,
        hasSession: deps.hasSession,
        fetch: deps.fetch,
        now: deps.now,
        random: deps.random,
      },
    });

    let result;
    building.add(dirName);
    try {
      result = await activate(ctx);
    } catch (error) {
      return { ok: false, error: `activate 失败: ${error?.message ?? error}`, manifest };
    } finally {
      building.delete(dirName);
    }

    let dispose = null;
    if (result && typeof result === 'object') {
      if (typeof result.dispose === 'function') dispose = result.dispose;
      const hooks = result.hooks ?? {};
      for (const [hookName, handler] of Object.entries(hooks)) {
        if (!KNOWN_HOOKS.includes(hookName)) {
          logLine(`⚠️ [plugins] ${dirName} 注册了未知钩子 "${hookName}"，已忽略`);
          continue;
        }
        if (!manifest.hooks.includes(hookName)) {
          logLine(`⚠️ [plugins] ${dirName} 注册了未在清单声明的钩子 "${hookName}"，已忽略`);
          continue;
        }
        if (typeof handler !== 'function') continue;
        if (pending.hooks.some((item) => item.name === hookName)) continue;
        pending.hooks.push({ name: hookName, handler });
      }
    }

    const declared = manifest.prompt ?? { blocks: [], decorates: [], overrides: [] };
    const problems = [];
    const known = new Set(promptBlockRegistry.list().map((item) => item.id));
    const declaredBlocks = new Set((declared.blocks ?? []).map((item) => item.id));
    const registeredBlocks = new Set(pending.blocks.map((item) => item.definition?.id));
    for (const id of declaredBlocks) {
      if (!registeredBlocks.has(id)) problems.push(`声明了块 ${id} 但没注册`);
    }
    for (const id of registeredBlocks) {
      if (!declaredBlocks.has(id)) problems.push(`注册了未声明的块 ${id}`);
    }
    const targetKey = (target) => (target?.block ? target.block : `tag:${target?.tag}`);
    const declaredDecorations = new Set((declared.decorates ?? []).map((item) => targetKey(item.target)));
    const registeredDecorations = new Set(pending.decorations.map((item) => targetKey(item.definition?.target)));
    for (const key of declaredDecorations) {
      if (!registeredDecorations.has(key)) problems.push(`声明了修饰 ${key} 但没注册`);
    }
    for (const key of registeredDecorations) {
      if (!declaredDecorations.has(key)) problems.push(`注册了未声明的修饰 ${key}`);
    }
    const declaredOverrides = new Set((declared.overrides ?? []).map((item) => item.target?.block));
    const registeredOverrides = new Set(pending.overrides.map((item) => item.definition?.target?.block));
    for (const id of declaredOverrides) {
      if (!registeredOverrides.has(id)) problems.push(`声明了覆盖 ${id} 但没注册`);
    }
    for (const id of registeredOverrides) {
      if (!declaredOverrides.has(id)) problems.push(`注册了未声明的覆盖 ${id}`);
    }
    // 目标块必须在装配前就存在：修饰/覆盖一个不存在的块是静默无效，必须当错误。
    for (const item of [...pending.decorations, ...pending.overrides]) {
      const id = item.definition?.target?.block;
      if (id && !known.has(id)) problems.push(`找不到要改的块 ${id}`);
    }
    if (problems.length) {
      return { ok: false, error: `插件提示词声明与实际注册不一致：${problems.join('；')}`, manifest };
    }

    // 动作组同理：清单里声明的 group/op 必须与运行时注册的一模一样，否则工具面会与
    // 插件作者以为的不一致——宁可在激活时判失败，也不要静默少注册或多出一个工具。
    const declaredActions = manifest.actions;
    const registeredAction = pending.actions[0]?.definition ?? null;
    if (declaredActions && !registeredAction) {
      return { ok: false, error: '插件动作声明与实际注册不一致：清单声明了 actions 段但没注册', manifest };
    }
    if (!declaredActions && registeredAction) {
      return { ok: false, error: '插件动作声明与实际注册不一致：注册了动作组但清单没有 actions 段', manifest };
    }
    if (declaredActions && registeredAction) {
      const actionProblems = [];
      if (registeredAction.key !== declaredActions.key) {
        actionProblems.push(`组名 ${registeredAction.key ?? '(空)'} 与清单的 ${declaredActions.key} 不一致`);
      }
      const declaredOps = new Set(declaredActions.ops.map((item) => item.op));
      const registeredOps = new Set((registeredAction.ops ?? []).map((item) => item.op));
      for (const op of declaredOps) if (!registeredOps.has(op)) actionProblems.push(`声明了动作 ${op} 但没注册`);
      for (const op of registeredOps) if (!declaredOps.has(op)) actionProblems.push(`注册了未声明的动作 ${op}`);
      if (actionProblems.length) {
        return { ok: false, error: `插件动作声明与实际注册不一致：${actionProblems.join('；')}`, manifest };
      }
    }

    return { ok: true, status: 'active', builtin, dir: pluginDir, manifest, hooks: pending.hooks, personas: pending.personas, commands: pending.commands, blocks: pending.blocks, decorations: pending.decorations, overrides: pending.overrides, taskTypes: pending.taskTypes, memories: pending.memories, adapters: pending.adapters, transports: pending.transports, agentProviders: pending.agentProviders, consoleRoutes: pending.consoleRoutes, actions: pending.actions, dispose };
  }

  /** 提交实例：替换元数据、挂钩子、注册 provider。调用前必须已经 dispose 旧实例。 */
  function commit(entry, desc) {
    entry.manifest = desc.manifest;
    entry.name = desc.manifest.name;
    entry.version = desc.manifest.version;
    entry.builtin = desc.builtin === true;
    entry.status = desc.status;
    entry.error = null;
    entry.hooks = [];
    entry.commands = [];
    entry.blocks = [];
    entry.decorations = [];
    entry.overrides = [];
    entry.memories = [];
    entry.taskTypes = [];
    entry.adapters = [];
    entry.transports = [];
    entry.agentProviders = [];
    entry.consoleRoutes = [];
    entry.actions = [];
    entry.dir = desc.dir ?? null;
    entry.icon = desc.manifest?.files?.icon ? iconDataUrl(desc.dir, desc.manifest.files.icon) : null;
    entry.dispose = desc.dispose ?? null;
    entry.updatedAt = isoNow();

    if (desc.status === 'active') {
      for (const { name, handler } of desc.hooks) {
        hookIndex.get(name).push({ id: entry.id, handler });
        entry.hooks.push(name);
      }
      for (const { provider, pluginId } of desc.personas) commitPersona(provider, pluginId);
      for (const { definition, pluginId } of desc.commands ?? []) {
        try {
          // 插件不强制写 id：用 pluginId:name 兜底，既唯一又能在审计里看出归属。
          const registered = deps.commandRegistry?.register?.({
            ...definition,
            id: definition.id ?? `${pluginId}:${definition.name}`,
            source: 'plugin',
            pluginId,
          });
          if (registered) entry.commands.push(definition.name);
        } catch (error) {
          logLine(`⚠️ [plugins] ${entry.id} 注册命令 ${definition?.name ?? '?'} 失败：${error?.message ?? error}`);
        }
      }
      for (const { definition, pluginId } of desc.actions ?? []) {
        try {
          const registered = actionRegistry.registerPluginGroup?.(pluginId, definition);
          if (registered) entry.actions.push(registered.key);
        } catch (error) {
          // 与 transport 同处置：id 冲突拒绝注册并留审计，插件其余部分照常跑。
          audit.append('action-denied', { plugin: pluginId, group: definition?.key ?? null, reason: String(error?.message ?? error) });
          logLine(`⚠️ [plugins] ${entry.id} 注册动作组 ${definition?.key ?? '?'} 失败：${error?.message ?? error}`);
        }
      }
      for (const { definition, pluginId } of desc.blocks ?? []) {
        try {
          if (promptBlockRegistry.register(definition, pluginId)) entry.blocks.push(definition.id);
        } catch (error) {
          logLine(`⚠️ [plugins] ${entry.id} 注册注入块 ${definition?.id ?? '?'} 失败：${error?.message ?? error}`);
        }
      }
      for (const { definition, pluginId } of desc.decorations ?? []) {
        try {
          if (promptBlockRegistry.decorate(definition, pluginId)) {
            entry.decorations.push(definition.target?.block ?? definition.target?.tag ?? '?');
          }
        } catch (error) {
          logLine(`⚠️ [plugins] ${entry.id} 注册注入块修饰失败：${error?.message ?? error}`);
        }
      }
      for (const { definition, pluginId } of desc.overrides ?? []) {
        try {
          if (promptBlockRegistry.override(definition, pluginId)) {
            entry.overrides.push(definition.target?.block ?? '?');
          }
        } catch (error) {
          logLine(`⚠️ [plugins] ${entry.id} 注册注入块覆盖失败：${error?.message ?? error}`);
        }
      }
      for (const { definition, pluginId } of desc.taskTypes ?? []) {
        const registered = commitTaskType(definition, pluginId);
        if (registered) entry.taskTypes.push(registered.id);
      }
      for (const { kind, adapter, pluginId } of desc.adapters ?? []) {
        try {
          const registered = deps.adapterRegistry?.register?.(kind, adapter, pluginId);
          if (registered) entry.adapters.push(`${kind}/${registered.id}`);
        } catch (error) {
          logLine(`⚠️ [plugins] ${entry.id} 注册适配器 ${kind}/${adapter?.id ?? '?'} 失败：${error?.message ?? error}`);
        }
      }
      for (const { definition, pluginId } of desc.transports ?? []) {
        // create(config) 在这里调而不是在插件 activate 里：平台实例应当拿到插件自己的
        // 配置（控制台可改），而 activate 阶段拿到的还是启动时的快照。
        let instance = null;
        try {
          instance = typeof definition?.create === 'function' ? definition.create(config.plugins[pluginId]?.config ?? {}) : null;
        } catch (error) {
          logLine(`⚠️ [plugins] ${pluginId} 创建平台 ${definition?.id ?? '?'} 失败：${error?.message ?? error}`);
          continue;
        }
        try {
          const registered = deps.transportRegistry?.register?.({ ...definition, instance }, pluginId);
          if (registered) entry.transports.push(registered.id);
        } catch (error) {
          // id 与内置平台或别的插件冲突时到这里：拒绝注册并留审计，插件其余部分照常跑。
          audit.append('transport-denied', { plugin: pluginId, platform: definition?.id ?? null, reason: String(error?.message ?? error) });
          logLine(`⚠️ [plugins] ${entry.id} 注册平台 ${definition?.id ?? '?'} 失败：${error?.message ?? error}`);
        }
      }
      for (const { definition, pluginId } of desc.agentProviders ?? []) {
        try {
          // 注册表自己校两件事：id 文法、createRuntime；
          // 被顶掉的 id（内置或别的插件）在这里抛，拒绝后插件其余部分照常跑。
          const registered = deps.agentRegistry?.register?.(definition, pluginId);
          if (registered) entry.agentProviders.push(registered.id);
        } catch (error) {
          audit.append('agent-provider-denied', { plugin: pluginId, platform: definition?.id ?? null, reason: String(error?.message ?? error) });
          logLine(`⚠️ [plugins] ${entry.id} 注册 Agent 平台 ${definition?.id ?? '?'} 失败：${error?.message ?? error}`);
        }
      }
      for (const route of desc.consoleRoutes ?? []) {
        consoleRoutes.set(`${route.pluginId} ${route.method} ${route.path}`, route);
        entry.consoleRoutes.push(`${route.method} ${route.path}`);
      }
      audit.append('activate', { plugin: entry.id, version: entry.version });
      logLine(`[plugins] 已加载 ${entry.id}@${entry.version}${entry.hooks.length ? `（${entry.hooks.join('/')}）` : ''}`);
    } else {
      audit.append('disable', { plugin: entry.id, reason: 'config-or-runtime' });
      logLine(`[plugins] ${entry.id} 处于停用状态`);
    }
  }

  async function loadOne(dirName, { builtin = false } = {}) {
    const desc = await buildInstance(dirName, { builtin });
    const entry = createEntry(dirName, entryById.get(dirName));
    if (!desc.ok) {
      entry.status = 'invalid';
      entry.error = desc.error;
      entry.builtin = builtin;
      entry.manifest = desc.manifest ?? null;
      entry.updatedAt = isoNow();
      audit.append('error', { plugin: dirName, error: entry.error });
      logLine(`⚠️ [plugins] ${dirName} 加载失败：${entry.error}`);
      indexEntry(entry);
      return entry;
    }
    commit(entry, desc);
    indexEntry(entry);
    return entry;
  }

  function summarize(entry) {
    return {
      id: entry.id,
      name: entry.name,
      version: entry.version,
      builtin: entry.builtin === true,
      enabled: config.plugins[entry.id]?.enabled !== false,
      dir: entry.dir ?? null,
      description: entry.manifest?.description ?? '',
      tags: [...(entry.manifest?.tags ?? [])],
      platforms: [...(entry.manifest?.platforms ?? [])],
      coreVersion: entry.manifest?.coreVersion ?? '',
      icon: entry.icon ?? null,
      hasDetail: Boolean(entry.manifest?.files?.detail),
      console: entry.manifest?.files?.console ?? null,
      menus: (entry.manifest?.ui?.menus ?? []).map((menu) => ({ label: menu.label, group: menu.group, order: menu.order, icon: menu.icon ?? null })),
      origin: readOrigin(entry.id),
      permissions: [...(entry.manifest?.permissions ?? [])],
      status: entry.status,
      error: entry.error,
      hooks: [...entry.hooks],
      commands: [...entry.commands],
      blocks: [...(entry.blocks ?? [])],
      decorations: [...(entry.decorations ?? [])],
      overrides: [...(entry.overrides ?? [])],
      taskTypes: [...(entry.taskTypes ?? [])],
      actions: [...(entry.actions ?? [])],
      transports: [...(entry.transports ?? [])],
      agentProviders: [...(entry.agentProviders ?? [])],
      updatedAt: entry.updatedAt,
      counters: { ...entry.stats },
    };
  }

  /** 安装来源：只有安装来的插件才有这个文件，内置插件返回 null。 */
  function readOrigin(id) {
    try {
      return readJsonFile(path.join(stateDir, 'plugins', id, 'origin.json'));
    } catch {
      return null;
    }
  }

  function writeOrigin(id, origin) {
    const file = path.join(stateDir, 'plugins', id, 'origin.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(origin, null, 2)}\n`);
  }

  function readAuditTail() {
    try {
      const stat = fs.statSync(auditFile);
      const start = Math.max(0, stat.size - AUDIT_TAIL_BYTES);
      const fd = fs.openSync(auditFile, 'r');
      try {
        const buffer = Buffer.alloc(stat.size - start);
        fs.readSync(fd, buffer, 0, buffer.length, start);
        const lines = buffer.toString('utf8').split('\n').filter(Boolean);
        return lines.slice(-AUDIT_TAIL_LINES).map((line) => {
          try {
            return JSON.parse(line);
          } catch {
            return { raw: line };
          }
        });
      } finally {
        fs.closeSync(fd);
      }
    } catch (error) {
      if (error?.code === 'ENOENT') return [];
      throw error;
    }
  }

  async function init() {
    for (const warning of warnings) logLine(`⚠️ [plugins] ${warning}`);
    if (!config.enabled) {
      logLine('[plugins] 已在 config.json 的 plugins.enabled 中禁用，不加载任何插件');
      return;
    }

    // plugins/ 是运行时目录：第一次启动时建出来，免得安装或监听因为目录缺失而失败。
    fs.mkdirSync(rootDir, { recursive: true });

    const discovered = [];
    for (const [root, builtin] of [[builtinDir, true], [rootDir, false]]) {
      if (!root) continue;
      let names;
      try {
        names = fs.readdirSync(root, { withFileTypes: true })
          // 隐藏目录一律不扫：暂存在 state/_staging，这里剩下的都是真插件。
          .filter((dirent) => dirent.isDirectory() && !dirent.name.startsWith('.'))
          .map((dirent) => dirent.name)
          .sort();
      } catch (error) {
        if (error?.code === 'ENOENT') {
          logLine(`[plugins] 插件目录不存在（${root}），跳过`);
          continue;
        }
        throw error;
      }
      for (const name of names) discovered.push({ name, builtin });
    }

    // 同一个 id 出现在两个目录时以内置为准：安装目录里的那份不加载，也不删（留给用户自己处理）。
    const seen = new Set();
    let picked = [];
    for (const item of discovered) {
      if (seen.has(item.name)) {
        logLine(`⚠️ [plugins] 插件 id "${item.name}" 重复，忽略${item.builtin ? '内置' : '安装'}目录里的这一份`);
        continue;
      }
      seen.add(item.name);
      picked.push(item);
    }
    if (picked.length > config.limits.maxPlugins) {
      logLine(`⚠️ [plugins] 共发现 ${picked.length} 个插件，超过上限 ${config.limits.maxPlugins}，其余忽略`);
      picked = picked.slice(0, config.limits.maxPlugins);
    }

    for (const item of picked) {
      await loadOne(item.name, { builtin: item.builtin });
    }
    startWatching();
  }

  /** 分发一个钩子；每个钩子独立超时 + 捕获，返回各插件的结果（失败的不返回）。 */
  /** 调用单个插件的钩子：超时与异常在这里收口，调用方只关心返回值。 */
  async function invokeHook(hookName, id, handler, payload) {
    const entry = entryById.get(id);
    if (!entry || entry.status !== 'active') return { ok: false, skipped: true };
    entry.stats.hookCalls += 1;
    entry.stats.lastHookAt = isoNow();
    const startedAt = Date.now();
    try {
      const value = await withTimeout(
        Promise.resolve().then(() => handler(payload)),
        config.limits.hookTimeoutMs,
        `${id}.${hookName}`,
      );
      return { ok: true, value };
    } catch (error) {
      const timedOut = error?.code === 'PLUGIN_HOOK_TIMEOUT';
      const message = `${hookName}: ${error?.message ?? error}`;
      if (entry) {
        entry.stats.hookErrors += 1;
        entry.stats.lastErrorAt = isoNow();
        entry.error = message;
      }
      audit.append(timedOut ? 'timeout' : 'error', {
        plugin: id,
        hook: hookName,
        durationMs: Date.now() - startedAt,
        error: error?.message ?? String(error),
      });
      logLine(`⚠️ [plugins] ${id}.${hookName} ${timedOut ? '超时' : '失败'}：${error?.message ?? error}`);
      return { ok: false, error };
    }
  }

  async function callHook(hookName, payload) {
    // 快照：管理动作可能在分发过程中改 hookIndex，直接遍历会漏掉或重复调用。
    const list = [...(hookIndex.get(hookName) ?? [])];
    const results = [];
    for (const { id, handler } of list) {
      const result = await invokeHook(hookName, id, handler, payload);
      if (result.ok && result.value !== undefined) results.push({ id, value: result.value });
    }
    return results;
  }

  /**
   * 唤醒前的记忆加工：`onBeforeWake` 只处理注入什么，不处理放在哪。
   * 链式执行，后一个插件拿到前一个改过的文本；抛错/超时保留上一步的结果。
   * 返回 `{ text, changedBy }`，`text` 为空表示这段不注入了。
   */
  async function beforeWake(payload) {
    const list = [...(hookIndex.get('onBeforeWake') ?? [])];
    let text = typeof payload?.text === 'string' ? payload.text : '';
    let changedBy = null;
    for (const { id, handler } of list) {
      const result = await invokeHook('onBeforeWake', id, handler, { ...payload, text });
      if (!result.ok || result.value === undefined || result.value === null) continue;
      const value = result.value;
      if (typeof value === 'string') {
        if (value !== text) { text = value; changedBy = id; }
        continue;
      }
      if (typeof value === 'object' && typeof value.text === 'string' && value.text !== text) {
        text = value.text;
        changedBy = id;
      }
    }
    return { text: String(text ?? '').slice(0, PROMPT_BLOCK_MAX_CHARS_LIMIT), changedBy };
  }

  /**
   * 出站装饰：按注册顺序链式执行，后一个插件拿到前一个改过的文本。
   * 任何一步抛错/超时都保留上一步的结果（最差是原文）——装饰失败绝不能让消息发不出去。
   * 返回值 { text, dropped, changedBy }；`dropped` 表示这一段不发了。
   */
  async function decorateReply(payload) {
    const list = [...(hookIndex.get('onReplyDecorate') ?? [])];
    let text = String(payload?.text ?? '');
    let dropped = false;
    let changedBy = null;
    for (const { id, handler } of list) {
      const result = await invokeHook('onReplyDecorate', id, handler, { ...payload, text });
      if (!result.ok || result.value === undefined || result.value === null) continue;
      const value = result.value;
      if (typeof value === 'string') {
        if (value !== text) { text = value; changedBy = id; }
        continue;
      }
      if (typeof value !== 'object') continue;
      if (value.drop === true) { dropped = true; changedBy = id; break; }
      if (typeof value.text === 'string' && value.text !== text) { text = value.text; changedBy = id; }
    }
    return { text, dropped, changedBy };
  }

  /**
   * 入站过滤：`{ drop:true }` 丢掉整条消息，`{ text }` 替换正文。
   * 只有申请了 `inbound:filter` 的插件允许返回这两种动作；只观察的插件不受影响。
   * `filters.inbound` 默认 false —— 关着时完全不调用钩子，行为与没有插件时一致。
   */
  async function filterInbound(payload) {
    if (!config.filters?.inbound) return { dropped: false, text: null, changedBy: null };
    const list = [...(hookIndex.get('onInbound') ?? [])];
    let text = typeof payload?.text === 'string' ? payload.text : '';
    let changedBy = null;
    for (const { id, handler } of list) {
      const entry = entryById.get(id);
      const permissions = entry?.manifest?.permissions ?? [];
      const allowed = Array.isArray(permissions) && permissions.includes('inbound:filter');
      const result = await invokeHook('onInbound', id, handler, { ...payload, text });
      if (!result.ok || result.value === undefined || result.value === null) continue;
      const value = result.value;
      if (typeof value !== 'object') continue;
      const wantsDrop = value.drop === true;
      const wantsText = typeof value.text === 'string' && value.text !== text;
      if (!wantsDrop && !wantsText) continue;
      if (!allowed) {
        audit.append('inbound-denied', { plugin: id, reason: '缺少 inbound:filter 权限' });
        logLine(`⚠️ [plugins] ${id} 返回了入站过滤动作，但未申请 inbound:filter，已忽略`);
        continue;
      }
      if (wantsText && value.text.length > INBOUND_TEXT_MAX) {
        audit.append('inbound-denied', { plugin: id, reason: `替换文本超过 ${INBOUND_TEXT_MAX} 字` });
        logLine(`⚠️ [plugins] ${id} 的入站替换文本超过 ${INBOUND_TEXT_MAX} 字，已忽略`);
        continue;
      }
      if (wantsDrop) return { dropped: true, text, changedBy: id };
      text = value.text;
      changedBy = id;
    }
    return { dropped: false, text: changedBy ? text : null, changedBy };
  }

  /**
   * 出站改造：在降级与发送之前，让插件按注册顺序改中立段。
   *
   * 与 onReplyDecorate 的区别：那边只能改**文本**，这边能改**段**（比如把图片换成本地
   * 缓存地址）。两者都不能绕过能力判断 —— 返回的段会在这里重新过一遍形状校验，
   * 而降级与发送在内核完成（见 src/user-side/outbound.mjs）。
   *
   * 返回值 `{ segments, dropped, changedBy }`；`dropped` 表示这条不发。
   * 插件抛错/超时/返回非法段一律忽略并保留上一步结果 —— 改造失败不能让消息发不出去。
   */
  async function decorateOutbound(payload) {
    const list = [...(hookIndex.get('onOutbound') ?? [])];
    let segments;
    try {
      segments = normalizeSegments(payload?.segments ?? []);
    } catch (error) {
      throw new Error(`出站消息段不合法：${error?.message ?? error}`);
    }
    if (!list.length) return { segments, dropped: false, changedBy: null };

    let changedBy = null;
    for (const { id, handler } of list) {
      // onOutbound 不需要额外权限：能返回段就能改，能力边界由降级（内核）与准入把关；
      // 所以这里不查 manifest.permissions（不像 onInbound 那样要 inbound:filter）。
      const result = await invokeHook('onOutbound', id, handler, { ...payload, segments });
      if (!result.ok || result.value === undefined || result.value === null) continue;
      const value = result.value;
      if (value === false || (typeof value === 'object' && value.drop === true)) {
        return { segments: [], dropped: true, changedBy: id };
      }
      // 只接 `{ segments }` 或裸数组：其它返回形状无法判定意图，忽略比猜安全。
      const candidate = Array.isArray(value) ? value : (Array.isArray(value?.segments) ? value.segments : null);
      if (!candidate) continue;
      try {
        segments = normalizeSegments(candidate);
        changedBy = id;
      } catch (error) {
        audit.append('outbound-denied', { plugin: id, reason: String(error?.message ?? error) });
        logLine(`⚠️ [plugins] ${id} 改造的出站段不合法，已忽略：${error?.message ?? error}`);
      }
    }
    return { segments, dropped: false, changedBy };
  }

  /** 观察型钩子：不等待、不向主链抛错。 */
  function notify(hookName, payload) {
    if (!(hookIndex.get(hookName)?.length)) return;
    void callHook(hookName, payload).catch(() => {});
  }

  function personaResolve(key) {
    return persona.resolve(key);
  }

  /** 当前人格 provider 的只读引用（控制台「外部人格」列表/编辑用；可能为 null）。 */
  function personaProvider() {
    return persona.provider();
  }

  /** 并列的目录 provider（控制台统一人格列表用）。 */
  function personaProviders() {
    return persona.providers();
  }

  function personaProviderById(id) {
    return persona.providerById(id);
  }

  /** 唤醒时把人格卡刷新一次（异步、有超时、失败保留旧缓存）。 */
  function personaWarm(key, options) {
    return persona.warm(key, options);
  }

  /**
   * 换绑：把 provider 侧的「本会话用哪张卡」改成 id（控制台保存会话人格时同步用）。
   * 解析顺序是 provider 优先于会话级选择，所以只改档案不改绑定的话，控制台看起来「切了没反应」。
   */
  function personaBind(key, options) {
    return persona.bind(key, options);
  }

  /** 解绑：会话改成本地卡或不再挂卡时用，避免 provider 的旧卡继续压回控制台的选择。 */
  function personaUnbind(key) {
    return persona.unbind(key);
  }

  /** 已注册的插件任务类型（控制台建任务时用）。 */
  function taskTypes() {
    return [...taskTypeIndex.values()].map(({ id, label, description, pluginId }) => ({ id, label, description, pluginId }));
  }

  function hasTaskType(id) {
    return taskTypeIndex.has(String(id));
  }

  /**
   * 校验插件任务类型的输入并返回要存进任务的 payload。
   * 插件可以不给 validate：那就默认接受 `payload` 原样（必须是 JSON 可序列化对象，由调用方限制大小）。
   */
  function validateTaskType(id, input) {
    const entry = taskTypeIndex.get(String(id));
    if (!entry) throw new Error(`未知任务类型：${id}`);
    if (!entry.validate) {
      const payload = input?.payload ?? null;
      if (payload != null && (typeof payload !== 'object' || Array.isArray(payload))) {
        throw new Error('这个任务类型的 payload 必须是对象');
      }
      return payload;
    }
    const payload = entry.validate(input ?? {});
    if (payload != null && (typeof payload !== 'object' || Array.isArray(payload))) {
      throw new Error(`任务类型 ${id} 的 validate 必须返回对象或 null`);
    }
    return payload ?? null;
  }

  /** 执行一个插件任务（每个发送对象调用一次）；抛错由调度器记 failed。 */
  async function runTaskType(id, task, context = {}) {
    const entry = taskTypeIndex.get(String(id));
    if (!entry) throw new Error(`任务类型 ${id} 未注册（插件可能未启用）`);
    return entry.run(task, { ...context, log: logLine });
  }

  function status() {
    const personaStatus = persona.status();
    // 没有 provider 时 persona 直接为 null：否则控制台会看到一个只有缓存统计、没有 id 的「半个人格来源」。
    const personaInfo = personaStatus.provider
      ? {
          ...personaStatus.provider,
          keys: personaStatus.keys,
          cards: personaStatus.cards,
          stale: personaStatus.stale,
          degraded: personaStatus.degraded,
          lastError: personaStatus.lastError,
          lastErrorAt: personaStatus.lastErrorAt,
          lastRefreshAt: personaStatus.lastRefreshAt,
          failures: personaStatus.failures,
        }
      : null;
    return {
      enabled: config.enabled,
      dir: rootDir,
      builtinDir,
      watch: config.watch,
      watching: Boolean(watcher),
      filters: { inbound: config.filters.inbound },
      install: { enabled: config.install.enabled, maxBytes: config.install.maxBytes },
      // 市场索引源随状态一起下发：控制台打开插件页就能画源下拉与两个 AI 开关，不必再多一次请求。
      market: {
        indexes: config.market.indexes.map((item) => ({ url: item.url, title: item.title, active: item.url === config.market.active })),
        tools: { ...config.market.tools },
      },
      limits: { ...config.limits },
      audit: { enabled: config.audit.enabled, file: path.relative(path.dirname(rootDir), auditFile), maxBytes: config.audit.maxBytes, keep: config.audit.keep },
      // provider 的基本信息平铺在 persona 下（控制台不用再往下挖一层），但不再保留一份嵌套副本。
      persona: personaInfo,
      promptBlocks: promptBlockRegistry.status(),
      taskTypes: taskTypes(),
      plugins: entries.map(summarize),
    };
  }

  /** 文件修改时间：清单与入口取较大者，只用于「文件修改于」；读不到就是 null。 */
  function fileStampOf(entry) {
    const dir = path.join(entry.builtin && builtinDir ? builtinDir : rootDir, entry.id);
    const files = [path.join(dir, 'plugin.json')];
    const main = entry.manifest?.files?.main;
    if (main) files.push(path.join(dir, main));
    let latest = 0;
    for (const file of files) {
      try {
        latest = Math.max(latest, fs.statSync(file).mtimeMs);
      } catch {
        // 清单在、入口不在是加载错误，不在这里重复报。
      }
    }
    return latest > 0 ? new Date(latest).toISOString() : null;
  }

  /** 单插件详情：manifest、权限、钩子、计数、审计尾部。 */
  function detail(id) {
    const entry = entryById.get(id);
    if (!entry) return null;
    return {
      ...summarize(entry),
      manifest: entry.manifest,
      permissions: entry.manifest?.permissions ?? [],
      apiVersion: entry.manifest?.apiVersion ?? null,
      fileUpdatedAt: fileStampOf(entry),
      config: entry.config,
      configSchema: entry.manifest?.configSchema ?? null,
      source: {
        dir: path.join(entry.builtin && builtinDir ? builtinDir : rootDir, id),
        main: entry.manifest?.files?.main ?? null,
      },
      audit: readAuditTail().filter((item) => item.plugin === id).slice(-20),
    };
  }

  /** 说明文档原文：清单没有 files.detail 或文件读不出来都算没有。 */
  function readDetail(id) {
    const entry = entryById.get(id);
    const rel = entry?.manifest?.files?.detail;
    const resolved = entry ? resolvePackageFile(entry.dir, rel) : null;
    if (!resolved) return { ok: false, error: '插件没有说明文档' };
    try {
      return { ok: true, markdown: fs.readFileSync(resolved.abs, 'utf8') };
    } catch {
      return { ok: false, error: '说明文档读取失败' };
    }
  }

  /** 包内资源：只服务清单声明过的指针与相对引用过的图片，任何失败都是 404。 */
  function readAsset(id, rel) {
    const entry = entryById.get(id);
    const resolved = entry ? resolvePackageFile(entry.dir, rel) : null;
    if (!resolved) return null;
    const mime = ASSET_MIME[path.extname(resolved.abs).toLowerCase()];
    if (!mime) return null;
    try {
      return { bytes: fs.readFileSync(resolved.abs), mime };
    } catch {
      return null;
    }
  }

  async function doReload(id) {
    const existing = entryById.get(id);
    const installed = path.join(rootDir, id, 'plugin.json');
    const inBuiltin = Boolean(builtinDir && fs.existsSync(path.join(builtinDir, id, 'plugin.json')));
    if (!existing && !inBuiltin && !fs.existsSync(installed)) {
      return { ok: false, error: `插件不存在: ${id}` };
    }
    const desc = await buildInstance(id, { builtin: existing ? existing.builtin === true : inBuiltin });
    if (!desc.ok) {
      if (existing) {
        existing.error = desc.error;
        existing.stats.lastErrorAt = isoNow();
      }
      audit.append('reload-failed', { plugin: id, error: desc.error });
      logLine(`⚠️ [plugins] ${id} 重载失败，保留旧实例：${desc.error}`);
      return { ok: false, error: desc.error, plugin: existing ? summarize(existing) : null };
    }

    const entry = existing ?? createEntry(id);
    if (existing) await disposeEntry(existing);
    commit(entry, desc);
    entry.stats.reloads += 1;
    indexEntry(entry);
    audit.append('reload', { plugin: id, version: entry.version, status: entry.status });
    return { ok: true, plugin: summarize(entry) };
  }

  /**
   * 安装：暂存 → 读清单 → 校验 → 原子改名到 plugins/<id> → 加载；任何一步失败都回滚。
   * `origin` 是安装来源记录（市场安装传入索引源与条目名），只并入 origin.json，不参与落盘判断。
   */
  // source 是 Buffer 就是上传的 zip，是字符串就是服务器本地目录（市场装仓库子目录时走这条）。
  async function doInstall({ source, name = null, origin = null }) {
    if (!config.enabled) return { ok: false, error: '插件内核已在 config.json 的 plugins.enabled 中禁用' };
    if (!config.install.enabled) return { ok: false, error: '安装已在 config.json 的 plugins.install.enabled 中关闭' };

    const stagingRoot = path.join(stateDir, '_staging');
    let staged;
    try {
      staged = Buffer.isBuffer(source)
        ? stageFromZip({ stagingRoot, buffer: source, maxBytes: config.install.maxBytes })
        : stageFromDirectory({ stagingRoot, sourcePath: source, maxBytes: config.install.maxBytes });
    } catch (error) {
      const message = error?.message ?? String(error);
      audit.append('install-failed', { plugin: null, error: message });
      logLine(`⚠️ [plugins] 安装失败：${message}`);
      return { ok: false, error: message };
    }

    let installedId = null;
    let replacedDir = null;
    try {
      let raw;
      try {
        raw = readJsonFile(path.join(staged.dir, 'plugin.json'));
      } catch (error) {
        throw new Error(`plugin.json 不可读：${error?.message ?? error}`);
      }
      const id = typeof raw?.id === 'string' ? raw.id.trim() : '';
      if (!PLUGIN_ID_RE.test(id)) throw new Error(`plugin.json 的 id 不合法：${id || '(空)'}`);
      const checked = validateManifest(raw, id, staged.dir);
      if (!checked.ok) throw new Error(`清单校验失败：${checked.errors.join('；')}`);
      const target = path.join(rootDir, id);
      if (builtinDir && fs.existsSync(path.join(builtinDir, id))) throw new Error('内置插件不能被覆盖');
      // 同名安装件走替换：旧目录先整体进回收站，新目录再原子改名占位。
      if (fs.existsSync(target)) replacedDir = moveDirToTrash({ sourceDir: target, trashRoot: path.join(stateDir, '_trash') });

      fs.renameSync(staged.dir, target);
      installedId = id;
      const desc = await buildInstance(id);
      if (!desc.ok) throw new Error(`加载失败：${desc.error}`);

      const entry = createEntry(id);
      commit(entry, desc);
      indexEntry(entry);
      const originInfo = isPlainObject(origin) ? origin : {};
      writeOrigin(id, {
        source: typeof originInfo.source === 'string' ? originInfo.source : (Buffer.isBuffer(source) ? 'zip' : 'directory'),
        ref: typeof originInfo.ref === 'string'
          ? originInfo.ref
          : String(name ?? (Buffer.isBuffer(source) ? 'plugin.zip' : source)),
        ...(typeof originInfo.remote === 'string' && originInfo.remote ? { remote: originInfo.remote } : {}),
        ...(typeof originInfo.market === 'string' && originInfo.market ? { market: originInfo.market } : {}),
        version: entry.version,
        installedAt: isoNow(),
      });
      audit.append('install', { plugin: id, version: entry.version, kind: Buffer.isBuffer(source) ? 'zip' : 'dir', replaced: Boolean(replacedDir) });
      logLine(`[plugins] 已${replacedDir ? '替换' : '安装'} ${id}@${entry.version}`);
      return { ok: true, plugin: summarize(entry), replaced: Boolean(replacedDir) };
    } catch (error) {
      const message = error?.message ?? String(error);
      if (installedId) {
        try {
          moveDirToTrash({ sourceDir: path.join(rootDir, installedId), trashRoot: path.join(stateDir, '_trash') });
        } catch (rollbackError) {
          logLine(`⚠️ [plugins] 回滚 ${installedId} 失败：${rollbackError?.message ?? rollbackError}`);
        }
      }
      // 替换失败时把旧版本原样放回去，别让一次坏包把已在跑的插件弄丢。
      if (replacedDir && installedId) {
        try {
          fs.renameSync(replacedDir, path.join(rootDir, installedId));
        } catch (restoreError) {
          logLine(`⚠️ [plugins] 恢复旧版本 ${installedId} 失败：${restoreError?.message ?? restoreError}`);
        }
      }
      audit.append('install-failed', { plugin: installedId, error: message });
      logLine(`⚠️ [plugins] 安装失败：${message}`);
      return { ok: false, error: message };
    } finally {
      discardStaging(staged.staging);
    }
  }

  /** 卸载：目录与它的运行数据先整体移到 state/_trash（不硬删），失败则不动运行中的实例。 */
  async function doUninstall(id) {
    if (!PLUGIN_ID_RE.test(id)) return { ok: false, error: `非法插件 id：${id}` };
    const entry = entryById.get(id);
    if (entry?.builtin) return { ok: false, error: '内置插件不能卸载' };
    const dir = path.join(rootDir, id);
    const dataDir = path.join(stateDir, 'plugins', id);
    if (!entry && !fs.existsSync(dir) && !fs.existsSync(dataDir)) return { ok: false, error: `插件不存在: ${id}` };

    const trashRoot = path.join(stateDir, '_trash');
    let trashPath = null;
    try {
      if (fs.existsSync(dir)) trashPath = moveDirToTrash({ sourceDir: dir, trashRoot });
      if (fs.existsSync(dataDir)) {
        // 运行数据跟着插件目录进同一个回收站目录：卸载后还能整体找回。
        if (!trashPath) trashPath = moveDirToTrash({ sourceDir: dataDir, trashRoot });
        else fs.renameSync(dataDir, path.join(trashPath, 'data'));
      }
    } catch (error) {
      const message = `移动插件目录失败：${error?.message ?? error}`;
      audit.append('uninstall-failed', { plugin: id, error: message });
      return { ok: false, error: message };
    }
    if (entry) {
      await disposeEntry(entry);
      const index = entries.indexOf(entry);
      if (index >= 0) entries.splice(index, 1);
      entryById.delete(id);
    }
    const relativeTrash = trashPath ? path.relative(stateDir, trashPath) : null;
    audit.append('uninstall', { plugin: id, detail: relativeTrash });
    logLine(`[plugins] 已卸载 ${id}${relativeTrash ? `（移到 ${relativeTrash}）` : ''}`);
    return { ok: true, id, trash: relativeTrash };
  }

  async function shutdown() {
    // 先停监听：退出过程中触发的文件事件不应该再排队重载。
    stopWatching();
    // 再发 onShutdown、拆实例：钩子还挂在索引上，插件才能在退出前做最后一次清理。
    await callHook('onShutdown', {});
    for (const entry of entries) {
      if (entry.status !== 'active') continue;
      await disposeEntry(entry);
    }
    audit.append('deactivate', { plugins: entries.filter((entry) => entry.status === 'stopped').map((entry) => entry.id) });
  }

  return {
    init,
    notify,
    decorateReply,
    decorateOutbound,
    beforeWake,
    filterInbound,
    personaResolve,
    personaProvider,
    personaProviders,
    personaProviderById,
    personaWarm,
    personaBind,
    personaUnbind,
    taskTypes,
    hasTaskType,
    validateTaskType,
    runTaskType,
    status,
    detail,
    readDetail,
    readAsset,
    /** 插件页面接口：桥接把 /plugin-api/<id><path> 转进来。 */
    handleConsoleRoute,
    shutdown,

    /** 重载单个插件：新实例构建成功才替换旧的；失败时旧实例继续跑。 */
    reload(id) {
      return withLock(() => doReload(String(id)));
    },

    /** 重载全部（顺序执行，任一失败不影响其它）。 */
    reloadAll() {
      return withLock(async () => {
        const results = [];
        for (const entry of [...entries]) {
          const result = await doReload(entry.id);
          results.push({ id: entry.id, ok: result.ok, error: result.error ?? null });
        }
        return { ok: results.every((item) => item.ok), results };
      });
    },

    /** 启用：先把 plugins.<id>.enabled 写回配置，再构建实例；落盘失败就不动运行态。 */
    enable(id) {
      const key = String(id);
      return withLock(async () => {
        if (!config.enabled) return { ok: false, error: '插件内核已在 config.json 的 plugins.enabled 中禁用' };
        const persisted = persistEnabled(key, true);
        if (!persisted.ok) return { ok: false, error: persisted.error };
        const existing = entryById.get(key);
        if (existing?.status === 'active') return { ok: true, plugin: summarize(existing) };
        const desc = await buildInstance(key, { builtin: Boolean(existing?.builtin) });
        if (!desc.ok) {
          // 构建失败就把持久值退回去：一次失败不该让插件在重启后仍被当成「已启用」。
          if (persisted.changed) persistEnabled(key, false);
          audit.append('enable-failed', { plugin: key, error: desc.error });
          return { ok: false, error: desc.error };
        }
        const entry = existing ?? createEntry(key);
        if (existing) await disposeEntry(existing);
        commit(entry, desc);
        indexEntry(entry);
        audit.append('enable', { plugin: key, status: entry.status });
        return { ok: true, plugin: summarize(entry) };
      });
    },

    /** 停用：同样先写回配置，再拆实例。 */
    disable(id) {
      const key = String(id);
      return withLock(async () => {
        const existing = entryById.get(key);
        if (!existing) return { ok: false, error: `插件不存在: ${key}` };
        const persisted = persistEnabled(key, false);
        if (!persisted.ok) return { ok: false, error: persisted.error };
        await disposeEntry(existing);
        existing.status = 'disabled';
        existing.updatedAt = isoNow();
        audit.append('disable', { plugin: key });
        return { ok: true, plugin: summarize(existing) };
      });
    },

    /** 安装插件：source 传本地目录路径，或上传的 zip 字节（Buffer）；origin 记录来源（市场安装用）。 */
    install({ source, name = null, origin = null } = {}) {
      return withLock(() => doInstall({ source, name, origin }));
    },

    /** 安装来源记录（origin.json 原样返回，缺失为 null）。 */
    origin(id) {
      return readOrigin(String(id));
    },

    /** 当前生效的插件配置（归一后），只读语义：调用方不得改这份对象。 */
    get config() {
      return config;
    },

    /** 卸载插件：目录进 state/_trash，实例被拆掉。 */
    uninstall(id) {
      return withLock(() => doUninstall(String(id)));
    },

    /**
     * 控制台改配置：只接受白名单字段（watch / filters.inbound / limits / install.enabled /
     * persona.providers / market.tools），校验失败整份不落盘。
     * 生效边界：watch、filters、limits、install 立即生效；persona.providers 在下一次插件重载时生效。
     * 插件启停不从这里走：enable/disable 自己写 plugins.<id>.enabled。
     */
    /**
     * 写单个插件的 config（config.json 的 plugins.<id>.config）。
     * 有 configSchema 时先填默认值并按 schema 校验；没有 schema 的插件原样透传。
     * 写完默认重载该插件；禁用中的插件只落盘、不启动。
     */
    async updatePluginConfig(id, patch = {}, { reload = true } = {}) {
      const entry = entryById.get(id);
      if (!entry) return { ok: false, error: `插件不存在: ${id}` };
      if (!isPlainObject(patch)) return { ok: false, error: '配置必须是对象' };
      const schema = entry.manifest?.configSchema ?? null;
      const merged = { ...(isPlainObject(entry.config) ? entry.config : {}), ...patch };
      const applied = applyPluginConfig(schema, merged);
      if (!applied.ok) return { ok: false, error: applied.errors.join('；'), errors: applied.errors };
      const raw = structuredClone(config);
      raw.plugins[id] = { ...(raw.plugins[id] ?? {}), config: applied.value };
      const { config: next, warnings } = normalizeConfig(raw);
      if (warnings.length) return { ok: false, error: warnings.join('；'), warnings };
      try {
        persist(next);
      } catch (error) {
        return { ok: false, error: `${persistErrorText()}：${error?.message ?? error}` };
      }
      Object.assign(config, next);
      entry.config = applied.value;
      audit.append('config', { plugin: id });
      let reloaded = false;
      let warning = '';
      if (reload && entry.status === 'active') {
        const result = await doReload(id);
        reloaded = Boolean(result.ok);
        if (!result.ok) warning = `配置已保存，但插件重载失败：${result.error ?? '未知错误'}`;
      }
      return { ok: true, config: applied.value, reloaded, warning };
    },

    /** 只校验不落盘：弹窗里的“测试”用它检查配置是否合规。 */
    testPluginConfig(id, patch = {}) {
      const entry = entryById.get(id);
      if (!entry) return { ok: false, error: `插件不存在: ${id}` };
      if (!isPlainObject(patch)) return { ok: false, error: '配置必须是对象' };
      const applied = applyPluginConfig(entry.manifest?.configSchema ?? null, { ...(entry.config ?? {}), ...patch });
      return applied.ok
        ? { ok: true, valid: true, config: applied.value }
        : { ok: false, valid: false, error: applied.errors.join('；'), errors: applied.errors };
    },

    async updateSettings(patch = {}) {
      if (!isPlainObject(patch)) return { ok: false, error: '请求体必须是对象' };
      const raw = structuredClone(config);
      if (patch.watch !== undefined) raw.watch = patch.watch;
      if (isPlainObject(patch.filters) && patch.filters.inbound !== undefined) raw.filters.inbound = patch.filters.inbound;
      if (isPlainObject(patch.limits)) {
        for (const key of Object.keys(LIMIT_SPECS)) {
          if (patch.limits[key] !== undefined) raw.limits[key] = patch.limits[key];
        }
      }
      if (isPlainObject(patch.install) && patch.install.enabled !== undefined) raw.install.enabled = patch.install.enabled;
      if (isPlainObject(patch.persona) && patch.persona.providers !== undefined) raw.persona.providers = patch.persona.providers;
      if (isPlainObject(patch.market)) {
        if (Array.isArray(patch.market.indexes)) raw.market.indexes = patch.market.indexes;
        if (typeof patch.market.active === 'string') raw.market.active = patch.market.active;
        if (isPlainObject(patch.market.tools)) {
          for (const key of Object.keys(raw.market.tools)) {
            if (patch.market.tools[key] !== undefined) raw.market.tools[key] = patch.market.tools[key];
          }
        }
      }

      const { config: next, warnings } = normalizeConfig(raw);
      if (warnings.length) return { ok: false, error: warnings.join('；'), warnings };
      try {
        persist(next);
      } catch (error) {
        return { ok: false, error: `${persistErrorText()}：${error?.message ?? error}` };
      }

      const watchChanged = next.watch !== config.watch;
      Object.assign(config, next);
      if (watchChanged) {
        if (config.watch) startWatching();
        else stopWatching();
      }
      const restartRequired = Boolean(patch.persona);
      audit.append('settings', { detail: Object.keys(patch).join(',') });
      return { ok: true, config: structuredClone(config), restartRequired, warnings: [] };
    },

    config,
  };
}
