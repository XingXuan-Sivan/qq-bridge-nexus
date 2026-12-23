import { isMediaStrategy } from './config.mjs';

/**
 * 媒体组件注册表：统一决定「这个 kind 能用哪些策略」。
 *
 * 注册点是**扩展面**——新增 Agent 平台只注册 renderer，新增用户平台只注册 resolver，
 * 新增模态只需 `registerKind` 加一个 resolver。核心不认识任何具体组件。
 */

function bounded(task, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(task).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

const ANY_KIND = '*';

/** kind → 模态。渲染器按模态声明能力，避免「能收图」被误读成「能收视频」。 */
const KIND_MODALITY = {
  image: 'image',
  sticker: 'image',
  face: 'image',
  video: 'video',
  audio: 'audio',
  file: 'file',
  card: 'text',
};

export function modalityOf(kind) {
  return KIND_MODALITY[kind] ?? String(kind ?? '');
}

function asModalities(value, kinds) {
  const declared = Array.isArray(value) && value.length > 0 ? value : kinds.map((kind) => KIND_MODALITY[kind] ?? kind);
  return [...new Set(declared.map((item) => String(item).trim()).filter(Boolean))];
}

/** 通配 renderer 的同时通配所有模态。 */
function coversModality(entry, modality) {
  return entry.modalities.includes(ANY_KIND) || entry.modalities.includes(modality);
}

function asKinds(value) {
  if (value === ANY_KIND) return [ANY_KIND];
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error('register: kinds 必须是非空数组或 "*"');
  }
  return value.map((kind) => {
    if (typeof kind !== 'string' || !kind.trim()) throw new Error('register: kinds 里只能放非空字符串');
    return kind.trim();
  });
}

function asId(value, label) {
  const id = typeof value === 'string' ? value.trim() : '';
  if (!id) throw new Error(`register${label}: id 不能为空`);
  return id;
}

function matches(entry, kind) {
  return entry.kinds.includes(ANY_KIND) || entry.kinds.includes(kind);
}

/**
 * @param {object} [seed]
 * @param {Array<object>} [seed.kinds]         [{ id, describe, schema }]
 * @param {Array<object>} [seed.resolvers]     [{ id, kinds, available, resolve }]
 * @param {Array<object>} [seed.transformers]  [{ id, kinds, strategy, available, run }]
 * @param {Array<object>} [seed.processors]    [{ id, kinds, operation, available, run }]
 * @param {Array<object>} [seed.renderers]     [{ agent, kinds, available, render, limits }]
 */
export function createMediaRegistry(seed = {}) {
  const kinds = new Map();
  const resolvers = [];
  const locators = [];
  const transformers = [];
  const renderers = [];
  const generators = [];
  const processors = [];

  const probes = new WeakMap();
  function enabled(entry, refresh = false) {
    const previous = probes.get(entry);
    if (previous && (previous.pending || (!refresh && Date.now() < previous.until))) return previous.ok;
    try {
      const value = entry.available();
      if (typeof value?.then !== 'function') return Boolean(value);
      const state = { ok: false, pending: null, until: 0 };
      probes.set(entry, state);
      state.pending = bounded(value, AbortSignal.timeout(4000)).then(ok => { state.ok = Boolean(ok); }, () => { state.ok = false; })
        .finally(() => { state.pending = null; state.until = Date.now() + 60000; });
    } catch { return false; }
    return false;
  }

  async function probe({ refresh = false, kinds: requested, sourceOnly = false } = {}) {
    const pool = sourceOnly ? [...locators, ...resolvers] : [...locators, ...resolvers, ...renderers, ...transformers, ...generators, ...processors];
    await Promise.all(pool.filter(entry => !requested || requested.some(kind => matches(entry, kind)))
      .map(entry => {
        enabled(entry, refresh);
        return probes.get(entry)?.pending;
      }));
  }

  function registerGenerator({ id, kinds: declared, available, run }) {
    id = asId(id, 'Generator');
    if (typeof run !== 'function' || generators.some(item => item.id === id)) throw new Error('无效或重复的生成器');
    const entry = { id, kinds: asKinds(declared), available: available ?? (() => true), run };
    generators.push(entry);
    return () => {
      const index = generators.indexOf(entry);
      if (index >= 0) generators.splice(index, 1);
    };
  }

  // 仅对调用方提供的字节工作，无法自行读取会话附件或指定文件路径。
  function registerProcessor({ id, operation, kinds: declared, available, priority, run }) {
    id = asId(id, 'Processor');
    if (typeof run !== 'function' || processors.some(item => item.id === id)) throw new Error('无效或重复的处理器');
    const entry = { id, operation: asId(operation, 'Operation'), kinds: asKinds(declared),
      available: available ?? (() => true), priority: Number(priority) || 0, run };
    processors.push(entry);
    processors.sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));
    return () => {
      const at = processors.indexOf(entry);
      if (at >= 0) processors.splice(at, 1);
    };
  }

  async function processBytes(operation, input, { signal, maxBytes = 64 * 1024 * 1024, timeoutMs = 30000 } = {}) {
    const limit = Math.min(maxBytes, 64 * 1024 * 1024);
    if (!Number.isSafeInteger(limit) || !Buffer.isBuffer(input?.bytes) || !input.bytes.length || input.bytes.length > limit) {
      throw new Error('媒体输入大小超出限制');
    }
    const deadline = AbortSignal.timeout(Math.min(timeoutMs, 120000));
    signal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const candidates = processors.filter(p => p.operation === operation && matches(p, input.kind));
    const pool = (await bounded(Promise.all(candidates.map(async entry => {
      const ready = enabled(entry);
      const probe = probes.get(entry);
      if (probe?.pending) await probe.pending;
      return (probe ? probe.ok : ready) && processors.includes(entry) ? entry : null;
    })), signal)).filter(Boolean);
    const run = async index => {
      signal.throwIfAborted();
      const current = pool[index];
      if (!current) throw new Error('没有可用的媒体处理器 ' + operation);
      let pending;
      const next = index + 1 < pool.length ? () => pending ??= run(index + 1) : undefined;
      const result = await bounded(current.run({ ...input, maxBytes: limit, signal, next }), signal);
      if (!Buffer.isBuffer(result?.bytes) || !result.bytes.length || result.bytes.length > limit) {
        throw new Error('媒体处理结果为空或超出限制');
      }
      return result;
    };
    return run(0);
  }

  function install(owner, definitions) {
    const lifecycle = new AbortController();
    const undo = [];
    const remove = () => {
      lifecycle.abort();
      while (undo.length) undo.pop()();
    };
    try {
      for (const { type, definition } of definitions) {
        const registration = { kind: registerKind, locator: registerLocator, resolver: registerResolver,
          processor: registerProcessor, transformer: registerTransformer, renderer: registerRenderer, generator: registerGenerator }[type];
        if (!registration || !/^[a-z0-9_-]+$/.test(definition.id)) throw new Error('无效的媒体组件');
        if (type === 'transformer' && (!isMediaStrategy(definition.strategy)
          || ['auto', 'direct', 'hint', 'address'].includes(definition.strategy))) {
          throw new Error('请指定处理策略，自定义策略使用 插件名.策略名');
        }
        const entry = { ...definition, id: owner + '.' + definition.id };
        for (const field of ['run', 'inspect', 'resolve', 'locate', 'render']) {
          if (typeof definition[field] !== 'function') continue;
          entry[field] = async (...args) => {
            const ctx = args.at(-1);
            const signal = ctx?.signal ? AbortSignal.any([ctx.signal, lifecycle.signal]) : lifecycle.signal;
            signal.throwIfAborted();
            const input = { ...ctx, signal };
            if (field === 'run' && type !== 'processor') {
              input.process = (operation, data) => processBytes(operation, data, { signal });
            }
            const result = await bounded(definition[field](...args.slice(0, -1), input), signal);
            signal.throwIfAborted();
            return result;
          };
        }
        undo.push(registration(entry));
      }
    } catch (error) { remove(); throw error; }
    return remove;
  }

  function registerKind({ id, describe, schema } = {}) {
    const key = asId(id, 'Kind');
    if (kinds.has(key)) throw new Error(`registerKind: "${key}" 已经注册过`);
    kinds.set(key, { id: key, describe: typeof describe === 'function' ? describe : () => '', schema: schema ?? null });
    return () => kinds.delete(key);
  }

  function registerResolver({ id, kinds: declared, platform, available, resolve, priority = 0 } = {}) {
    const entry = {
      priority: Number(priority) || 0,
      id: asId(id, 'Resolver'), platform,
      kinds: asKinds(declared),
      available: typeof available === 'function' ? available : () => true,
      resolve,
    };
    if (typeof resolve !== 'function') throw new Error('registerResolver: resolve 必须是函数');
    if (resolvers.some((r) => r.id === entry.id)) throw new Error(`registerResolver: "${entry.id}" 已经注册过`);
    resolvers.push(entry);
    resolvers.sort((a, b) => b.priority - a.priority || String(a.id ?? a.agent).localeCompare(String(b.id ?? b.agent)));
    return () => {
      const at = resolvers.indexOf(entry);
      if (at >= 0) resolvers.splice(at, 1);
    };
  }

  /**
   * 定位器：不取字节，只回答「这件东西此刻在本地哪个路径」。
   *
   * 这是「原处引用」的扩展点：平台能给出的本地缓存路径、工作区里的文件，都由它回答；
   * 返回 `{ path }` 或 `null`，路径是否可用由调用方再校验一次。
   */
  function registerLocator({ id, kinds: declared, platform, available, locate, priority = 0 } = {}) {
    const entry = {
      priority: Number(priority) || 0,
      id: asId(id, 'Locator'), platform,
      kinds: asKinds(declared),
      available: typeof available === 'function' ? available : () => true,
      locate,
    };
    if (typeof locate !== 'function') throw new Error('registerLocator: locate 必须是函数');
    if (locators.some((r) => r.id === entry.id)) throw new Error(`registerLocator: "${entry.id}" 已经注册过`);
    locators.push(entry);
    locators.sort((a, b) => b.priority - a.priority || String(a.id ?? a.agent).localeCompare(String(b.id ?? b.agent)));
    return () => {
      const at = locators.indexOf(entry);
      if (at >= 0) locators.splice(at, 1);
    };
  }

  function registerTransformer({ id, kinds: declared, strategy, fileInput = false, inspect, produces = 'text', available, run, priority = 0 } = {}) {
    if (produces !== 'text' && produces !== 'image') {
      throw new Error('registerTransformer: produces 只能是 text 或 image');
    }
    const entry = {
      priority: Number(priority) || 0,
      id: asId(id, 'Transformer'),
      kinds: asKinds(declared),
      fileInput,
      inspect: typeof inspect === 'function' ? inspect : undefined,
      strategy: asId(strategy, 'Transformer 的 strategy'),
      produces,
      available: typeof available === 'function' ? available : () => true,
      run,
    };
    if (typeof run !== 'function') throw new Error('registerTransformer: run 必须是函数');
    if (transformers.some((t) => t.id === entry.id)) throw new Error(`registerTransformer: "${entry.id}" 已经注册过`);
    transformers.push(entry);
    transformers.sort((a, b) => b.priority - a.priority || String(a.id ?? a.agent).localeCompare(String(b.id ?? b.agent)));
    return () => {
      const at = transformers.indexOf(entry);
      if (at >= 0) transformers.splice(at, 1);
    };
  }

  function registerRenderer({ agent, kinds: declared, modalities, available, render, limits, priority = 0 } = {}) {
    const entryKinds = asKinds(declared);
    const entry = {
      priority: Number(priority) || 0,
      agent: asId(agent, 'Renderer.agent'),
      kinds: entryKinds,
      modalities: asModalities(modalities, entryKinds),
      available: typeof available === 'function' ? available : () => true,
      render,
      limits: limits ?? null,
    };
    if (typeof render !== 'function') throw new Error('registerRenderer: render 必须是函数');
    if (renderers.some((r) => r.agent === entry.agent && r.priority === entry.priority && r.kinds.join() === entry.kinds.join())) {
      throw new Error(`registerRenderer: "${entry.agent}" 的这组 kinds 已经注册过`);
    }
    renderers.push(entry);
    renderers.sort((a, b) => b.priority - a.priority || String(a.id ?? a.agent).localeCompare(String(b.id ?? b.agent)));
    return () => {
      const at = renderers.indexOf(entry);
      if (at >= 0) renderers.splice(at, 1);
    };
  }

  registerKind({ id: 'image', describe: () => '图片' });
  registerKind({ id: 'sticker', describe: () => '表情' });
  registerKind({ id: 'face', describe: () => '系统表情' });
  registerKind({ id: 'video', describe: () => '视频' });
  registerKind({ id: 'audio', describe: () => '语音' });
  registerKind({ id: 'file', describe: () => '文件' });
  registerKind({ id: 'card', describe: () => '卡片' });

  for (const entry of seed.processors ?? []) registerProcessor(entry);
  for (const entry of seed.generators ?? []) registerGenerator(entry);
  for (const entry of seed.kinds ?? []) registerKind(entry);
  for (const entry of seed.resolvers ?? []) registerResolver(entry);
  for (const entry of seed.locators ?? []) registerLocator(entry);
  for (const entry of seed.transformers ?? []) registerTransformer(entry);
  for (const entry of seed.renderers ?? []) registerRenderer(entry);

  /** kind 是否登记过（未登记的 kind 仍合法，只是没有专属组件）。 */
  function knows(kind) {
    return kinds.has(kind);
  }

  /** 唯一能取这个 kind 的 resolver；没有返回 null。 */
  function resolverFor(kind, platform) {
    const fits = entry => matches(entry, kind) && enabled(entry);
    if (platform) {
      const scoped = resolvers.find(entry => entry.platform === platform && fits(entry));
      if (scoped) return scoped;
    }
    return resolvers.find(entry => (!entry.platform || !platform) && fits(entry)) ?? null;
  }

  /** 能定位这个 kind 本地路径的 locator（按注册顺序取第一个可用项）；没有返回 null。 */
  function locatorFor(kind, platform) {
    return locators.find((entry) => matches(entry, kind) && (!entry.platform || !platform || entry.platform === platform) && enabled(entry)) ?? null;
  }

  /** 这个 kind 可用的 transformer（按注册顺序，已过滤不可用项）。 */
  function transformersFor(kind) {
    return transformers.filter((entry) => matches(entry, kind) && enabled(entry));
  }

  /** 某个 Agent 平台能把这个 kind 直接变成原生 part 的 renderer；没有返回 null。 */
  function rendererFor(kind, agent) {
    const modality = modalityOf(kind);
    const fits = (entry) => matches(entry, kind) && coversModality(entry, modality) && enabled(entry);
    const exact = renderers.find((entry) => entry.agent === agent && fits(entry));
    if (exact) return exact;
    return renderers.find((entry) => entry.agent === ANY_KIND && fits(entry)) ?? null;
  }

  /**
   * 某个策略对应的 transformer；没有返回 null。
   *
   * `preferred` 是配置里 `kinds.<kind>.transformers` 的优先清单：同一策略可能有多个实现，
   * 用户点名的那几个按顺序优先；点了名但一个都不可用时返回 null（调用方据此说明原因），
   * 不会悄悄换成用户没选的组件。
   */
  function transformerChain(kind, strategy, preferred = []) {
    const pool = transformers.filter((entry) => matches(entry, kind) && entry.strategy === strategy && enabled(entry));
    const wanted = Array.isArray(preferred) ? preferred.filter((id) => typeof id === 'string' && id !== '') : [];
    if (!wanted.length) return pool;
    return [...new Set(wanted)].map(id => pool.find(entry => entry.id === id)).filter(Boolean);
  }

  function transformerFor(kind, strategy, preferred = []) {
    return transformerChain(kind, strategy, preferred)[0] ?? null;
  }

  /**
   * 某个 kind 当前可用的策略，按「越直接越优先」排序。
   *
   * `direct`  有 renderer 能直接下发；`transform` 有 transformer 能转成文本或新字节；
   * `path`    取不到字节时至少还能给本地路径（引用里有 path/file）；
   * `hint`    永远可用，是最后一层。
   */
  function strategiesFor(kind, agent = ANY_KIND) {
    const out = [];
    if (rendererFor(kind, agent)) out.push('direct');
    const pool = transformersFor(kind);
    for (const produces of ['text', 'image']) {
      for (const entry of pool) {
        if (entry.produces === produces && !out.includes(entry.strategy)) out.push(entry.strategy);
      }
    }
    out.push('address');
    out.push('hint');
    return out;
  }

  /**
   * 与 `strategiesFor` 的区别：只看「有没有注册」，不看 `available()`。
   *
   * 配置校验用的是这一份——用户可以先把策略写进配置，等组件装好再生效；
   * 但如果压根没有对应组件，写进配置就是永久的死配置，必须在保存阶段拒绝。
   */
  function registeredStrategies(kind) {
    // `auto` 永远可选：它表示「交给核心按能力与预算挑」，不绑定任何组件。
    const out = ['auto'];
    if (renderers.some((entry) => matches(entry, kind))) out.push('direct');
    for (const entry of transformers) if (matches(entry, kind) && !out.includes(entry.strategy)) out.push(entry.strategy);
    out.push('address');
    out.push('hint');
    return out;
  }

  /** 某个 transformer id 是否注册过（不看可用性）。 */
  function hasTransformer(id) {
    return transformers.some((entry) => entry.id === id);
  }

  /** 某个 transformer 是否声明处理这个 kind（不看可用性）。 */
  function transformerSupports(id, kind) {
    const entry = transformers.find((t) => t.id === id);
    return entry ? matches(entry, kind) : false;
  }

  /** 某个 resolver id 是否注册过（不看可用性）。 */
  function hasResolver(id) {
    return resolvers.some((entry) => entry.id === id);
  }

  /** 控制台「已注册组件」清单。 */
  function describeAll() {
    return {
      processors: processors.map(entry => ({ id: entry.id, operation: entry.operation, kinds: entry.kinds, available: enabled(entry) })),
      generators: generators.map(entry => ({ id: entry.id, kinds: entry.kinds, available: enabled(entry) })),
      kinds: [...kinds.values()].map((entry) => ({ id: entry.id, describe: entry.describe(), known: true, modality: modalityOf(entry.id) })),
      resolvers: resolvers.map((entry) => ({ id: entry.id, kinds: entry.kinds, available: enabled(entry) })),
      locators: locators.map((entry) => ({ id: entry.id, kinds: entry.kinds, available: enabled(entry) })),
      transformers: transformers.map((entry) => ({ id: entry.id, kinds: entry.kinds, strategy: entry.strategy, produces: entry.produces, available: enabled(entry) })),
      renderers: renderers.map((entry) => ({ agent: entry.agent, kinds: entry.kinds, modalities: entry.modalities, available: enabled(entry), limits: entry.limits })),
    };
  }

  return {
    probe, install, registerGenerator, registerProcessor, processBytes,
    generatorFor: id => generators.find(entry => entry.id === id && enabled(entry)),
    registerKind,
    registerResolver,
    registerLocator,
    registerTransformer,
    registerRenderer,
    knows,
    kinds: () => [...kinds.keys()],
    modalityOf,
    resolverFor,
    locatorFor,
    transformersFor,
    transformerFor,
    transformerChain,
    rendererFor,
    strategiesFor,
    registeredStrategies,
    hasTransformer,
    transformerSupports,
    hasResolver,
    describeAll,
  };
}
