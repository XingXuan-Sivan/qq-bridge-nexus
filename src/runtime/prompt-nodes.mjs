// 提示词节点注册表。
//
// 一个节点就是一个可注册、可排序、可开关、可折叠、可记账的单位。
// 归属由调用方按来源填写，插件/平台不能自报；树形结构由 prompt-tree 负责。
//
// 两种时机：`prepare` 在唤醒开始时异步跑（取数、查库、走网络），有总预算、可取消；
// `render` 在装配时同步跑，只拼接 `ctx.prepared` 里已经拿到的结果。
// `auto/full/custom` 是折叠策略，声明在节点上，台账与强刷由投递层统一执行。

import {
  PROMPT_ANCHORS,
  NODE_ID_RE,
  PROMPT_PROFILES,
  DELIVERY_CHANNELS,
  DELIVERY_MODES,
  FOLD_POLICIES,
  NODE_SECTIONS,
  isReservedTag,
  bandOfNode,
} from '../runtime/prompt-vocab.mjs';

export const NODE_OWNER_RE = /^(core|persona|platform:[a-z0-9-]+|plugin:[a-z0-9-]+)$/;

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export function fail(message, code = 'PROMPT_NODE_INVALID') {
  const error = new TypeError(message);
  error.code = code;
  throw error;
}

function validateWhen(when) {
  if (when === undefined) return { profiles: ['wake'], reasons: [] };
  if (!isPlainObject(when)) fail('when 必须是对象');
  const profiles = when.profiles === undefined ? ['wake'] : when.profiles;
  if (!Array.isArray(profiles) || !profiles.length || profiles.some((p) => !PROMPT_PROFILES.includes(p))) {
    fail(`when.profiles 只能是 ${PROMPT_PROFILES.join(' / ')} 的非空子集`);
  }
  const reasons = when.reasons === undefined ? [] : when.reasons;
  if (!Array.isArray(reasons) || reasons.some((r) => typeof r !== 'string' || !r.trim())) fail('when.reasons 必须是字符串数组');
  return { profiles: [...profiles], reasons: [...reasons] };
}

function validateDelivery(delivery) {
  if (delivery === undefined) return { channel: 'context', mode: 'inject', fold: 'full' };
  if (!isPlainObject(delivery)) fail('delivery 必须是对象');
  const channel = delivery.channel ?? 'context';
  const mode = delivery.mode ?? 'inject';
  const fold = delivery.fold ?? 'full';
  if (!DELIVERY_CHANNELS.includes(channel)) fail(`delivery.channel 只能是 ${DELIVERY_CHANNELS.join(' / ')}`);
  if (!DELIVERY_MODES.includes(mode)) fail(`delivery.mode 只能是 ${DELIVERY_MODES.join(' / ')}`);
  if (!FOLD_POLICIES.includes(fold)) fail(`delivery.fold 只能是 ${FOLD_POLICIES.join(' / ')}`);
  return { channel, mode, fold };
}

function validateSection(section) {
  if (section === undefined || typeof section === 'boolean') return section;
  if (!NODE_SECTIONS.includes(section)) fail(`section 只能是 ${NODE_SECTIONS.join(' / ')} 或布尔值`);
  return section;
}

export function createPromptRegistry({ log = () => {} } = {}) {
  const nodes = new Map();

  function validate(definition, owner) {
    if (!isPlainObject(definition)) fail('定义必须是对象');
    if (typeof definition.id !== 'string' || !NODE_ID_RE.test(definition.id)) fail(`节点 id 非法：${definition.id}`);
    const depth = definition.id.split('.').length;
    if (depth > 3) fail(`节点 id 最多三段（根/顶层/子/孙）：${definition.id}`);
    if (!NODE_OWNER_RE.test(owner)) fail(`节点归属非法：${owner}`);

    const isCore = owner === 'core';
    const isPlugin = owner.startsWith('plugin:');
    const isPlatform = owner.startsWith('platform:');
    const topLevel = !definition.id.includes('.');
    const anchor = definition.id.split('.')[0];

    if (isCore && topLevel && !PROMPT_ANCHORS.includes(definition.id)) fail(`核心顶层节点必须是锚点：${definition.id}`);
    if ((isPlugin || isPlatform) && isReservedTag(definition.id)) fail(`不能占用保留名：${definition.id}`);
    if (isPlugin && topLevel && definition.order !== undefined) fail('插件顶层节点不得声明 order（位次由插件区决定）');
    if (isPlatform && topLevel && !['mechanics', 'style'].includes(definition.id)) fail(`平台顶层只能是 mechanics/style：${definition.id}`);
    if (definition.parent !== undefined && definition.parent !== null && typeof definition.parent !== 'string') fail('parent 必须是字符串或 null');
    if (definition.order !== undefined && (!Number.isInteger(definition.order) || definition.order < 1 || definition.order > 10000)) fail('order 必须是 1–10000 的整数');
    if (definition.label !== undefined && (typeof definition.label !== 'string' || !definition.label.trim())) fail('label 必须是非空字符串');
    if (definition.render !== undefined && typeof definition.render !== 'function') fail('render 必须是函数');
    if (definition.prepare !== undefined && typeof definition.prepare !== 'function') fail('prepare 必须是函数');
    if (definition.sectionAttrs !== undefined && typeof definition.sectionAttrs !== 'function') fail('sectionAttrs 必须是函数');
    if (definition.deliver !== undefined && typeof definition.deliver !== 'function') fail('deliver 必须是函数');
    if (definition.afterDeliver !== undefined && typeof definition.afterDeliver !== 'function') fail('afterDeliver 必须是函数');
    if (definition.required !== undefined && typeof definition.required !== 'boolean') fail('required 必须是布尔值');
    if (definition.enabled !== undefined) fail('enabled 是用户配置，不在注册时声明');

    const when = validateWhen(definition.when);
    const delivery = validateDelivery(definition.delivery);
    const section = validateSection(definition.section);

    if (delivery.fold === 'custom' && typeof definition.deliver !== 'function') fail('fold=custom 必须提供 deliver(ctx, text)');
    if (delivery.fold !== 'custom' && (definition.deliver || definition.afterDeliver)) fail('只有 fold=custom 才能声明 deliver/afterDeliver');
    if (isCore && !definition.render && !topLevel) fail('核心非顶层节点必须提供 render');
    if (isCore && topLevel && definition.render === undefined && !['actions', 'persona'].includes(definition.id)) fail('核心顶层叶必须提供 render');

    if (definition.parent) {
      const parent = nodes.get(definition.parent);
      if (!parent && !PROMPT_ANCHORS.includes(definition.parent)) fail(`parent 不存在：${definition.parent}`);
      if (definition.parent === 'persona') fail('persona 不能有子节点');
      const attach = isPlugin && PROMPT_ANCHORS.includes(definition.parent) && definition.parent !== 'persona';
      if (parent && parent.owner !== owner && !attach) fail(`跨来源 parent：${definition.parent} 属于 ${parent.owner}`);
      if (!attach && parent && definition.id.split('.').length !== parent.id.split('.').length + 1) fail(`节点层级与 parent 不匹配：${definition.id}`);
    } else if (definition.id.includes('.')) {
      // 省略 parent 时按 id 前缀补父节点，父节点可以稍后注册。
      const parentId = definition.id.split('.').slice(0, -1).join('.');
      if (!nodes.has(parentId) && !PROMPT_ANCHORS.includes(parentId) && !isCore) fail(`父节点不存在：${parentId}`);
    }

    return { when, delivery, section, topLevel, anchor, depth };
  }

  function register(definition, owner = 'core') {
    const meta = validate(definition, owner);
    if (nodes.has(definition.id)) {
      const existing = nodes.get(definition.id);
      fail(`节点 id 重复：${definition.id}（已由 ${existing.owner} 注册）`);
    }
    if (owner === 'core' && meta.topLevel && meta.depth !== 1) fail(`核心顶层 id 不能带点：${definition.id}`);

    const node = Object.freeze({
      id: definition.id,
      owner,
      source: owner,
      label: typeof definition.label === 'string' && definition.label.trim() ? definition.label.trim() : definition.id,
      parent: definition.parent ?? (definition.id.includes('.') ? definition.id.split('.').slice(0, -1).join('.') : null),
      order: definition.order ?? (owner.startsWith('plugin:') ? 1000 : 100),
      section: meta.section,
      band: bandOfNode(definition.id),
      when: meta.when,
      delivery: meta.delivery,
      render: definition.render ?? (() => ''),
      prepare: definition.prepare ?? null,
      sectionAttrs: definition.sectionAttrs,
      deliver: definition.deliver,
      afterDeliver: definition.afterDeliver,
      required: definition.required === true,
    });
    nodes.set(node.id, node);
    return node;
  }

  function unregisterOwner(owner) {
    let removed = 0;
    for (const [id, node] of nodes) {
      if (node.owner !== owner) continue;
      nodes.delete(id);
      removed += 1;
    }
    return removed;
  }

  function unregister(id) {
    return nodes.delete(id);
  }

  function get(id) {
    return nodes.get(id) ?? null;
  }

  function list() {
    return [...nodes.values()];
  }

  function clear() {
    nodes.clear();
  }

  return { register, unregister, unregisterOwner, get, list, clear, status: list };
}

export function createCoreRegistry(options) {
  return createPromptRegistry(options);
}
