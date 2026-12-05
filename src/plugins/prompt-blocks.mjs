// 具名注入块注册表。
//
// 每个块声明自己的类别（tag）、优先级、字符上限和 render()，内核按类别收进装配器。
// 与钩子的区别：钩子是「通知」，块是「内容」——块必须能单独关掉、单独限额，并且在
// 插件停用/重载/卸载时随之消失（注销按 pluginId 走）。
//
// 归属：owner 只由内核按 pluginId 决定，插件写不进来。
// 这里只负责「收块、排序、限额、渲染」，产出的是装配部件；成品由 prompt-assembly 拼。
//
// 三条渲染路径的边界：
//   render()            插件追加段，超总量时只裁插件贡献（内置块不参与）；
//   renderProfileSync() 唤醒/前导提示词，只做单块上限，总量只观测不裁；
//   renderBlockSync()   单独取一块（消息快照这类由调用方拼位置的段）。
//
// 修改已有块的三个动作（插件用，见 docs/design/PROMPT_STRUCTURE_SPEC.md §10）：
//   registerBlock  新增一块，进自己声明的类别；
//   override       整段替换或本轮不投，每块只允许一个；
//   decorate       在目标块上做变换或前后补话，可多个，按 order + pluginId 排序。
// 三者都不改变归属：被修饰的块仍算原贡献者，改它的人记在 contributors 里。

import { TAG_NAME_RE, isPromptTag } from '../runtime/prompt-vocab.mjs';
import { clipToBoundary } from '../runtime/prompt-assembly.mjs';

export const PROMPT_BLOCK_ID_RE = /^[a-z][a-z0-9-]{1,39}$/;

// 提示词档案：同一批块可以出现在不同用途的提示词里，块自己声明参与哪几种。
//   wake       = 唤醒提示词（buildWakePromptV2）
//   context    = 唤醒前的前导段（当前时间 + 插件注入块）
//   continuity = 段内续谈（deliverPromptNow 的 continuity 分支）：只给这一段的新消息，
//                块想跟着出现就声明 continuity，没声明的自然不出现。
export const PROMPT_BLOCK_PROFILES = ['wake', 'context', 'continuity'];

// 出现时机：every-wake 每次都试；reason 只在指定原因时试（支持 `memberJoin` 前缀匹配
// `memberJoin:member_start`）；on-event / on-change 由块自己按上下文决定是否为空
// （例如「令牌抄错了」「平台话术变了」），注册表不做筛选。
export const PROMPT_BLOCK_TIMINGS = ['every-wake', 'reason', 'on-event', 'on-change'];

/**
 * render 的返回值有两种写法：字符串（正文），或 `{ text, collapsed }`（折叠态）。
 * 空串 / 非字符串视为「本轮不注入」，不算失败。
 */
function readRender(value) {
  if (typeof value === 'string') return { text: value, collapsed: false, attrs: {} };
  if (value && typeof value === 'object' && typeof value.text === 'string') {
    const attrs = value.attrs && typeof value.attrs === 'object' ? value.attrs : {};
    return { text: value.text, collapsed: value.collapsed === true, attrs };
  }
  return { text: '', collapsed: false, attrs: {} };
}

function contributorOf(block) {
  return { id: block.id, owner: block.owner };
}

/** 同一容器内按 priority，再按 id 兜底保证稳定；容器顺序由装配器决定。 */
function sortBlocks(a, b) {
  return (a.priority - b.priority) || a.id.localeCompare(b.id);
}

/** 修饰顺序只由 order + pluginId 决定，与加载顺序无关；同 order 再按注册序兜底。 */
function sortDecorations(a, b) {
  return (a.order - b.order) || a.pluginId.localeCompare(b.pluginId) || (a.seq - b.seq);
}

export function createPromptBlockRegistry({ log = () => {}, maxTotalChars = null, now = () => Date.now() } = {}) {
  // id -> { id, pluginId, owner, label, tag, priority, maxChars, enabled, render, calls, failures,
  //         lastError, lastRunAt, lastChars, lastStatus, truncated, skipped }
  const blocks = new Map();
  // 修饰：{ pluginId, target, order, before, after, transform, seq }
  const decorations = [];
  // id -> { pluginId, render?, disable? }
  const replacements = new Map();
  const stats = { renders: 0, injected: 0, skipped: 0 };
  let decorationSeq = 0;
  // id -> { enabled?: boolean, maxChars?: number|null }，来自 config.json.promptBlocks。
  let overrides = {};
  // config.limits.promptBlocks.perBlockDefault：只兜底没有单独配上限的内置块。
  let perBlockDefault = 0;

  function validate(definition, pluginId = 'core') {
    if (!definition || typeof definition !== 'object') return '定义必须是对象';
    if (typeof definition.id !== 'string' || !PROMPT_BLOCK_ID_RE.test(definition.id)) return `注入块 id 非法：${definition.id}`;
    if (typeof definition.render !== 'function') return 'render 必须是函数';
    if (definition.priority !== undefined && !Number.isFinite(definition.priority)) return 'priority 必须是数字';
    if (definition.maxChars !== undefined && definition.maxChars !== null && (!Number.isInteger(definition.maxChars) || definition.maxChars < 1)) return 'maxChars 必须是正整数或 null';
    if (definition.tag !== undefined) {
      if (typeof definition.tag !== 'string' || !TAG_NAME_RE.test(definition.tag)) return `tag 非法：${definition.tag}`;
      // 内核块落系统标签，插件块用自己起的名字：占系统标签会把别人的段落挤进同一个目录。
      if (pluginId === 'core' ? !isPromptTag(definition.tag) : isPromptTag(definition.tag)) {
        return pluginId === 'core'
          ? `tag 必须是系统标签：${definition.tag}`
          : `tag 不能占用系统标签：${definition.tag}`;
      }
    }
    if (definition.into !== undefined) {
      if (typeof definition.into !== 'string' || !TAG_NAME_RE.test(definition.into)) return `into 非法：${definition.into}`;
      const target = definition.into;
      if (!isPromptTag(target) && ![...blocks.values()].some((block) => block.tag === target)) {
        return `into 目标不存在：${target}（只能是系统标签或已注册的块标签）`;
      }
      if (target === (definition.tag ?? definition.id)) return `tag 与 into 不能同名：${target}`;
    }
    if (definition.timing !== undefined && !PROMPT_BLOCK_TIMINGS.includes(definition.timing)) return `timing 非法：${definition.timing}`;
    if (definition.timing === 'reason' && !(Array.isArray(definition.reasons) && definition.reasons.length)) return 'timing=reason 的块必须写明 reasons';
    if (definition.profiles !== undefined && (!Array.isArray(definition.profiles) || definition.profiles.some((p) => !PROMPT_BLOCK_PROFILES.includes(p)))) return `profiles 只能是 ${PROMPT_BLOCK_PROFILES.join(' / ')} 的子集`;
    if (definition.settings !== undefined && !Array.isArray(definition.settings)) return 'settings 必须是数组';
    // 归属由内核按 pluginId 定，插件不得自报。
    if (definition.owner !== undefined) return 'owner 由内核按插件 id 填写，不要自己写';
    return null;
  }

  /** 修饰与替换的 target：`{ block }` 给三个动作，`{ tag }` 只给 decorate。 */
  function validateTarget(target, { allowTag }) {
    if (!target || typeof target !== 'object') return 'target 必须是对象';
    const hasBlock = typeof target.block === 'string' && target.block;
    const hasTag = typeof target.tag === 'string' && target.tag;
    if (hasBlock && hasTag) return 'target 只能选一种：{ block } 或 { tag }';
    if (!hasBlock && !hasTag) return 'target 要写明 { block } 或 { tag }';
    if (hasTag) {
      if (!allowTag) return '这个动作只支持 { block } 目标';
      if (typeof target.tag !== 'string' || !TAG_NAME_RE.test(target.tag)) return `target.tag 非法：${target.tag}`;
    }
    if (hasBlock && !PROMPT_BLOCK_ID_RE.test(target.block)) return `target.block 非法：${target.block}`;
    return null;
  }

  function validateDecorate(definition) {
    if (!definition || typeof definition !== 'object') return '定义必须是对象';
    const targetError = validateTarget(definition.target, { allowTag: true });
    if (targetError) return targetError;
    if (definition.order !== undefined && !Number.isFinite(definition.order)) return 'order 必须是数字';
    for (const key of ['before', 'after']) {
      if (definition[key] !== undefined && typeof definition[key] !== 'string') return `${key} 必须是字符串`;
    }
    if (definition.transform !== undefined && typeof definition.transform !== 'function') return 'transform 必须是函数';
    if (definition.before === undefined && definition.after === undefined && definition.transform === undefined) {
      return 'decorate 至少要给 before / after / transform 之一';
    }
    return null;
  }

  function validateOverride(definition) {
    if (!definition || typeof definition !== 'object') return '定义必须是对象';
    const targetError = validateTarget(definition.target, { allowTag: false });
    if (targetError) return targetError;
    const disable = definition.disable === true;
    const hasRender = typeof definition.render === 'function';
    if (disable && hasRender) return 'override 不能同时 disable 与 render';
    if (!disable && !hasRender) return 'override 要写明 render() 或 disable: true';
    return null;
  }

  /** 块声明的「出现时机」是否适用本轮原因。reason 支持前缀（memberJoin → memberJoin:member_start）。 */
  function timingMatches(block, reason) {
    if (block.timing !== 'reason') return true;
    const value = String(reason ?? '');
    return block.reasons.some((r) => value === r || value.startsWith(`${r}:`));
  }

  /** 生效值：有覆盖用覆盖，否则用注册时的默认值。`maxChars: null` = 不限。 */
  function effective(block) {
    const override = overrides[block.id] || {};
    let maxChars = override.maxChars !== undefined ? override.maxChars : block.maxCharsDefault;
    // 全局默认上限只兜底「内置块且没有单独配上限」的情况：插件块内部各段有自己的预算，
    // 在这里再切一刀会让插件作者无法表达“整块不限”。
    if (maxChars === null && perBlockDefault > 0 && block.owner === 'core') maxChars = perBlockDefault;
    return {
      enabled: override.enabled !== undefined ? override.enabled : block.enabledDefault,
      maxChars,
    };
  }

  function register(definition, pluginId) {
    const error = validate(definition, pluginId);
    if (error) {
      log(`⚠️ [plugins] ${pluginId} 注册注入块失败：${error}`);
      return false;
    }
    if (blocks.has(definition.id)) {
      log(`⚠️ [plugins] 注入块 "${definition.id}" 已被 ${blocks.get(definition.id).pluginId} 注册，忽略 ${pluginId} 的重复注册`);
      return false;
    }
    blocks.set(definition.id, {
      id: definition.id,
      pluginId,
      owner: pluginId === 'core' ? 'core' : `plugin:${pluginId}`,
      label: typeof definition.label === 'string' && definition.label.trim() ? definition.label.trim() : definition.id,
      priority: definition.priority ?? 100,
      tag: definition.tag ?? definition.id,
      into: definition.into ?? null,
      timing: definition.timing ?? 'every-wake',
      reasons: Array.isArray(definition.reasons) ? [...definition.reasons] : [],
      profiles: Array.isArray(definition.profiles) && definition.profiles.length ? [...definition.profiles] : ['wake'],
      settings: Array.isArray(definition.settings) ? [...definition.settings] : [],
      enabledDefault: true,
      maxCharsDefault: definition.maxChars ?? null,
      render: definition.render,
      calls: 0,
      failures: 0,
      lastError: null,
      lastRunAt: null,
      lastChars: 0,
      lastStatus: 'idle',
      truncated: 0,
      skipped: 0,
    });
    return true;
  }

  function decorate(definition, pluginId) {
    const error = validateDecorate(definition);
    if (error) {
      log(`⚠️ [plugins] ${pluginId} 注册修饰失败：${error}`);
      return false;
    }
    decorationSeq += 1;
    decorations.push({
      pluginId,
      target: definition.target.tag
        ? { tag: definition.target.tag }
        : { block: definition.target.block },
      order: definition.order ?? 100,
      before: definition.before,
      after: definition.after,
      transform: definition.transform,
      seq: decorationSeq,
    });
    return true;
  }

  function override(definition, pluginId) {
    const error = validateOverride(definition);
    if (error) {
      log(`⚠️ [plugins] ${pluginId} 注册覆盖失败：${error}`);
      return false;
    }
    const id = definition.target.block;
    if (replacements.has(id)) {
      log(`⚠️ [plugins] 块 "${id}" 已被 ${replacements.get(id).pluginId} 覆盖；一个块只允许一个 override，叠加请用 decorate`);
      return false;
    }
    replacements.set(id, {
      pluginId,
      render: definition.render,
      disable: definition.disable === true,
    });
    return true;
  }

  function unregisterPlugin(pluginId) {
    for (const [id, block] of blocks) {
      if (block.pluginId !== pluginId) continue;
      blocks.delete(id);
      // 配置里的开关与上限是「按块 id」存的，块没了这一条就再没人认领。
      delete overrides[id];
    }
    for (let i = decorations.length - 1; i >= 0; i -= 1) {
      if (decorations[i].pluginId === pluginId) decorations.splice(i, 1);
    }
    for (const [id, item] of replacements) {
      if (item.pluginId === pluginId) replacements.delete(id);
    }
  }

  /**
   * 整体替换覆盖表（bridge 在配置变更与启动时调用）。
   * @param {object} next config.json.promptBlocks
   * @param {{perBlockDefault?: number}} options config.limits.promptBlocks.perBlockDefault
   */
  function setOverrides(next = {}, options = {}) {
    overrides = {};
    perBlockDefault = Number(options?.perBlockDefault) > 0 ? Number(options.perBlockDefault) : 0;
    if (!next || typeof next !== 'object') return;
    for (const [id, value] of Object.entries(next)) {
      if (!PROMPT_BLOCK_ID_RE.test(id) || !value || typeof value !== 'object') continue;
      const conf = {};
      if (typeof value.enabled === 'boolean') conf.enabled = value.enabled;
      if (value.maxChars === null) conf.maxChars = null;
      else if (Number.isInteger(value.maxChars) && value.maxChars > 0) conf.maxChars = value.maxChars;
      if (Object.keys(conf).length) overrides[id] = conf;
    }
  }

  function list() {
    return [...blocks.values()]
      .sort(sortBlocks)
      .map(({ render, enabledDefault, maxCharsDefault, ...rest }) => {
        const live = effective({ ...rest, enabledDefault, maxCharsDefault });
        return { ...rest, enabled: live.enabled, maxChars: live.maxChars };
      });
  }

  function begin(block) {
    block.calls += 1;
    block.lastRunAt = new Date(now()).toISOString();
  }

  function finish(block, status, chars) {
    block.lastStatus = status;
    block.lastChars = chars;
    if (status === 'truncated') block.truncated += 1;
    if (status === 'budget') block.skipped += 1;
  }

  /** 按段落边界截断；切不出干净边界就整块省略。返回 null 表示这一块不投。 */
  function fit(block, text, limit) {
    if (limit === null || text.length <= limit) return text;
    const clipped = clipToBoundary(text, limit);
    if (clipped === null) return null;
    return clipped;
  }

  /** 这一块要不要投：override 的 disable 优先。 */
  function isDisabledByReplacement(block) {
    const item = replacements.get(block.id);
    return Boolean(item && item.disable);
  }

  /**
   * 五步流水线：自身 render → override → decorate.transform → before/after → 交给 fit 截断。
   * 返回 { text, contributors }；text 为空串表示这一轮不投。
   * 抛错由调用方按「块失败」处理，不影响别的块。
   */
  function applyPipeline(block, context) {
    const contributors = [contributorOf(block)];
    let text;
    let collapsed = false;
    let attrs = {};
    const item = replacements.get(block.id);
    if (item && item.render) {
      const value = item.render(context);
      if (value && typeof value.then === 'function') throw new Error('覆盖渲染不接受 Promise 返回值');
      const out = readRender(value);
      text = out.text;
      collapsed = out.collapsed;
      attrs = out.attrs;
      contributors.push({ id: item.pluginId, owner: `plugin:${item.pluginId}`, role: 'override' });
    } else {
      const value = block.render(context);
      if (value && typeof value.then === 'function') throw new Error('同步渲染不接受 Promise 返回值');
      const out = readRender(value);
      text = out.text;
      collapsed = out.collapsed;
      attrs = out.attrs;
    }
    const hits = decorations
      .filter((d) => (d.target.block ? d.target.block === block.id : d.target.tag === block.tag))
      .sort(sortDecorations);
    if (!hits.length) return { text, contributors, collapsed, attrs };
    const before = [];
    const after = [];
    for (const d of hits) {
      if (d.before !== undefined) before.push(d.before);
      if (d.transform) {
        const value = d.transform(text, context);
        if (value && typeof value.then === 'function') throw new Error('修饰不接受 Promise 返回值');
        text = toText(value);
      }
      if (d.after !== undefined) after.push(d.after);
      contributors.push({ id: d.pluginId, owner: `plugin:${d.pluginId}`, role: 'decorate' });
    }
    const pieces = [...before];
    if (text.trim()) pieces.push(text);
    pieces.push(...after);
    return { text: pieces.join('\n'), contributors, collapsed: collapsed && pieces.length === 1, attrs };
  }

  /**
   * 渲染所有块，产出装配部件（插件追加段）。单个块失败只记在它自己头上，不影响其它块；
   * 设了 maxTotalChars 时超出的部分**只裁插件贡献**：按部件顺序从后往前整块省略，
   * 内置块不参与裁剪（裁掉内核块会让「这一轮为什么醒来」这类信息消失）。
   */
  async function render(context = {}) {
    const ordered = [...blocks.values()].sort(sortBlocks);
    const parts = [];
    const report = [];
    let total = 0;
    stats.renders += 1;

    for (const block of ordered) {
      const live = effective(block);
      if (!live.enabled) {
        report.push({ id: block.id, owner: block.owner, tag: block.tag, status: 'off', chars: 0 });
        continue;
      }
      if (isDisabledByReplacement(block)) {
        report.push({ id: block.id, owner: block.owner, tag: block.tag, status: 'empty', chars: 0 });
        continue;
      }
      begin(block);
      let staged;
      try {
        staged = applyPipeline(block, context);
      } catch (error) {
        block.failures += 1;
        block.lastError = String(error?.message ?? error).slice(0, 300);
        finish(block, 'error', 0);
        report.push({ id: block.id, owner: block.owner, tag: block.tag, status: 'error', chars: 0 });
        continue;
      }
      const text = staged.text;
      if (!text.trim()) {
        finish(block, 'empty', 0);
        report.push({ id: block.id, owner: block.owner, tag: block.tag, status: 'empty', chars: 0 });
        continue;
      }
      const fitted = fit(block, text, live.maxChars);
      if (fitted === null) {
        stats.skipped += 1;
        finish(block, 'budget', 0);
        report.push({ id: block.id, owner: block.owner, tag: block.tag, status: 'budget', chars: 0 });
        continue;
      }
      parts.push({
        tag: block.tag,
        into: block.into,
        text: fitted,
        priority: block.priority,
        collapsed: staged.collapsed === true,
        truncated: fitted.length < text.length,
        contributors: staged.contributors,
        attrs: staged.attrs ?? {},
        pluginOwned: block.owner !== 'core',
      });
      total += fitted.length;
      stats.injected += 1;
      const status = fitted.length < text.length ? 'truncated' : 'injected';
      finish(block, status, fitted.length);
      report.push({ id: block.id, owner: block.owner, tag: block.tag, status, chars: fitted.length });
    }

    if (maxTotalChars !== null && maxTotalChars > 0 && total > maxTotalChars) {
      let dropped = 0;
      for (let i = parts.length - 1; i >= 0 && total > maxTotalChars; i -= 1) {
        if (!parts[i].pluginOwned) continue;
        total -= parts[i].text.length;
        dropped += 1;
        const hit = report.find((item) => item.id === parts[i].contributors[0].id);
        if (hit) {
          hit.status = 'budget';
          hit.chars = 0;
        }
        parts.splice(i, 1);
      }
      if (dropped) log(`⚠️ [plugins] 注入总量超过 ${maxTotalChars} 字，已省略 ${dropped} 个插件块`);
    }

    return { parts, blocks: report, chars: total };
  }

  /**
   * 渲染单个块（同步）。给内置段落的块化用：`buildWakePromptV2Core` 是同步函数，
   * 而内置 render 只做字符串拼装，没有异步需求。返回 Promise 的 render 会被判为失败，
   * 避免「偷偷异步」导致文本悄悄变成空串。
   */
  function renderBlockSync(id, context = {}) {
    const block = blocks.get(id);
    if (!block) return { id, status: 'missing', text: '', chars: 0 };
    const live = effective(block);
    if (!live.enabled) return { id, owner: block.owner, tag: block.tag, status: 'off', text: '', chars: 0 };
    if (isDisabledByReplacement(block)) {
      return { id, pluginId: block.pluginId, owner: block.owner, tag: block.tag, status: 'empty', text: '', chars: 0 };
    }
    let text = '';
    begin(block);
    try {
      text = applyPipeline(block, context).text;
    } catch (error) {
      block.failures += 1;
      block.lastError = String(error?.message ?? error).slice(0, 300);
      finish(block, 'error', 0);
      return { id, pluginId: block.pluginId, owner: block.owner, tag: block.tag, status: 'error', text: '', chars: 0 };
    }
    if (!text.trim()) {
      finish(block, 'empty', 0);
      return { id, pluginId: block.pluginId, owner: block.owner, tag: block.tag, status: 'empty', text: '', chars: 0 };
    }
    const fitted = fit(block, text, live.maxChars);
    if (fitted === null) {
      stats.skipped += 1;
      finish(block, 'budget', 0);
      return { id, pluginId: block.pluginId, owner: block.owner, tag: block.tag, status: 'budget', text: '', chars: 0 };
    }
    stats.injected += 1;
    const status = fitted.length < text.length ? 'truncated' : 'injected';
    finish(block, status, fitted.length);
    return {
      id,
      pluginId: block.pluginId,
      owner: block.owner,
      tag: block.tag,
      status,
      text: fitted,
      chars: fitted.length,
    };
  }

  /**
   * 按「档案」同步渲染一组块：唤醒提示词走这一条路。
   *
   * 与 render() 的区别：
   * - 只渲染声明了该 profile 的块，并按 timing 过滤本轮不适用原因；
   * - 不做总量裁剪：越靠后的块越接近「这一轮看什么」，总量栅栏会先牺牲消息快照。
   *   总量由调用方记台账并告警（见 src/prompt-budget.mjs），文本一个字都不动。
   *
   * 产出的是装配部件，不是成品：类别顺序、合并、包标签都由 prompt-assembly 负责。
   */
  function renderProfileSync(profile = 'wake', context = {}) {
    const ordered = [...blocks.values()]
      .filter((block) => block.profiles.includes(profile))
      .sort(sortBlocks);
    const parts = [];
    const report = [];
    let total = 0;
    stats.renders += 1;

    for (const block of ordered) {
      const live = effective(block);
      if (!live.enabled) {
        report.push({ id: block.id, owner: block.owner, tag: block.tag, status: 'off', chars: 0 });
        continue;
      }
      if (!timingMatches(block, context.reason)) {
        report.push({ id: block.id, owner: block.owner, tag: block.tag, status: 'timing', chars: 0 });
        continue;
      }
      if (isDisabledByReplacement(block)) {
        report.push({ id: block.id, owner: block.owner, tag: block.tag, status: 'empty', chars: 0 });
        continue;
      }
      begin(block);
      let staged;
      try {
        staged = applyPipeline(block, context);
      } catch (error) {
        block.failures += 1;
        block.lastError = String(error?.message ?? error).slice(0, 300);
        finish(block, 'error', 0);
        report.push({ id: block.id, owner: block.owner, tag: block.tag, status: 'error', chars: 0 });
        continue;
      }
      const text = staged.text;
      if (!text.trim()) {
        finish(block, 'empty', 0);
        report.push({ id: block.id, owner: block.owner, tag: block.tag, status: 'empty', chars: 0 });
        continue;
      }
      const fitted = fit(block, text, live.maxChars);
      if (fitted === null) {
        stats.skipped += 1;
        finish(block, 'budget', 0);
        report.push({ id: block.id, owner: block.owner, tag: block.tag, status: 'budget', chars: 0 });
        continue;
      }
      parts.push({
        tag: block.tag,
        into: block.into,
        text: fitted,
        priority: block.priority,
        collapsed: staged.collapsed === true,
        truncated: fitted.length < text.length,
        contributors: staged.contributors,
        attrs: staged.attrs ?? {},
        pluginOwned: block.owner !== 'core',
      });
      total += fitted.length;
      stats.injected += 1;
      const status = fitted.length < text.length ? 'truncated' : 'injected';
      finish(block, status, fitted.length);
      report.push({ id: block.id, owner: block.owner, tag: block.tag, status, chars: fitted.length });
    }

    return { profile, parts, blocks: report, chars: total };
  }

  function status() {
    const items = list();
    return {
      total: items.length,
      maxTotalChars,
      renders: stats.renders,
      injected: stats.injected,
      skipped: stats.skipped,
      decorations: decorations.map(({ pluginId, target, order, before, after }) => ({
        pluginId,
        target,
        order,
        before: before !== undefined,
        after: after !== undefined,
      })),
      replacements: [...replacements].map(([block, item]) => ({ block, pluginId: item.pluginId, disable: item.disable })),
      blocks: items.map(({ id, pluginId, owner, label, priority, tag, into, timing, reasons, profiles, enabled, maxChars, calls, failures, lastError, lastRunAt, lastChars, lastStatus, truncated }) => ({
        id, pluginId, owner, label, priority, tag, into, timing, reasons, profiles, enabled, maxChars, calls, failures, lastError, lastRunAt, lastChars, lastStatus, truncated,
      })),
    };
  }

  return { register, decorate, override, unregisterPlugin, setOverrides, list, render, renderBlockSync, renderProfileSync, status };
}
