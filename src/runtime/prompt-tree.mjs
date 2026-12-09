// 建树：把注册表里的节点收成「根 → 顶层锚点/插件区 → 子节点」。
//
// 规则见 docs/design/PROMPT_STRUCTURE_NODES.md §2.3 / §4.3：
//   - 顶层位次由 PROMPT_ANCHORS 决定；插件顶层进插件区（snapshot 之后、resources 之前）；
//   - order 只在同一父节点内生效；插件顶层不允许声明 order；
//   - 组节点不是注册出来的，有子节点的前缀自动成为组；
//   - section = 顶层 / 有子节点 / 显式 true；preset 走执行体通道；
//   - 跨来源 parent 只允许「插件挂到核心锚点」，且只 append。

import { PROMPT_ANCHORS, PROMPT_PROFILES, bandOfNode } from './prompt-vocab.mjs';

export class PromptTreeError extends Error {
  constructor(message, code = 'PROMPT_TREE_INVALID') {
    super(message);
    this.name = 'PromptTreeError';
    this.code = code;
  }
}

const fail = (message, code) => {
  throw new PromptTreeError(message, code);
};

const PLUGIN_ZONE_INDEX = PROMPT_ANCHORS.indexOf('snapshot') + 0.5;

function isPluginOwner(owner) {
  return String(owner).startsWith('plugin:');
}

function whenMatches(node, profiles, reasons) {
  if (!node.when) return true;
  if (!(node.when.profiles ?? []).some((p) => profiles.includes(p))) return false;
  if (!(node.when.reasons ?? []).length) return true;
  const value = String(reasons[0] ?? '');
  return node.when.reasons.some((r) => value === r || value.startsWith(`${r}:`));
}

function compareNodes(a, b) {
  return (a.order - b.order)
    || String(a.source).localeCompare(String(b.source))
    || a.id.localeCompare(b.id);
}

/** 顶层排序：锚点按固定序；插件区在 snapshot 之后、resources 之前；其余（平台）按 owner/id。 */
function topLevelRank(node) {
  const index = PROMPT_ANCHORS.indexOf(node.id);
  if (index >= 0) return { group: 0, index };
  if (isPluginOwner(node.owner)) return { group: 1, index: PLUGIN_ZONE_INDEX };
  return { group: 2, index: 1000 };
}

function compareTopLevel(a, b) {
  const ra = topLevelRank(a);
  const rb = topLevelRank(b);
  if (ra.index !== rb.index) return ra.index - rb.index;
  return String(a.owner).localeCompare(String(b.owner)) || a.id.localeCompare(b.id);
}

/**
 * @param {object} args
 * @param {Array} args.nodes 注册表 list()
 * @param {Record<string, boolean>} [args.enabled] 用户开关（缺省 true）
 * @param {string[]} [args.profiles]
 * @param {string[]} [args.reasons]
 */
export function buildPromptTree({ nodes, enabled = {}, profiles = ['wake'], reasons = [] } = {}) {
  if (!Array.isArray(nodes)) fail('nodes 必须是数组');
  if (!Array.isArray(profiles) || !profiles.length) fail('profiles 不能为空');
  for (const profile of profiles) {
    if (!PROMPT_PROFILES.includes(profile)) fail(`未知 profile：${profile}`);
  }

  const byId = new Map();
  for (const node of nodes) {
    if (!node || typeof node.id !== 'string') fail('节点缺少 id');
    if (byId.has(node.id)) fail(`节点 id 重复：${node.id}`, 'PROMPT_TREE_DUPLICATE');
    byId.set(node.id, { ...node, children: [] });
  }

  // 有子节点但没显式注册的前缀，自动补组节点。
  for (const node of [...byId.values()]) {
    const parts = node.id.split('.');
    for (let i = 1; i < parts.length; i += 1) {
      const prefix = parts.slice(0, i).join('.');
      if (byId.has(prefix)) continue;
      const owner = node.owner;
      byId.set(prefix, {
        id: prefix,
        owner,
        source: owner,
        label: prefix,
        parent: i === 1 ? null : parts.slice(0, i - 1).join('.'),
        order: 100,
        section: true,
        band: bandOfNode(prefix),
        when: { profiles: [], reasons: [] },
        delivery: { channel: 'context', mode: 'inject', fold: 'full' },
        render: () => '',
        sectionAttrs: undefined,
        deliver: undefined,
        afterDeliver: undefined,
        required: false,
        synthetic: true,
        children: [],
      });
    }
  }

  // 父子归属与唯一性校验。
  for (const node of byId.values()) {
    if (node.parent === null || node.parent === undefined) continue;
    const parent = byId.get(node.parent);
    if (!parent) fail(`parent 不存在：${node.parent}`, 'PROMPT_TREE_PARENT');
    const attach = isPluginOwner(node.owner) && PROMPT_ANCHORS.includes(parent.id) && parent.id !== 'persona';
    if (parent.owner !== node.owner && !attach) fail(`跨来源 parent：${node.id} → ${node.parent}`);
    if (parent.id === 'persona') fail('persona 不能有子节点');
    if (!attach && node.id.split('.').length !== parent.id.split('.').length + 1) fail(`层级与 parent 不匹配：${node.id}`);
  }

  // 挂到父节点；顶层按锚点/插件区收。
  const roots = [];
  for (const node of byId.values()) {
    if (node.parent === null || node.parent === undefined) {
      roots.push(node);
      continue;
    }
    const parent = byId.get(node.parent);
    parent.children.push(node);
  }

  const visible = [];
  for (const node of byId.values()) {
    if (!whenMatches(node, profiles, reasons)) continue;
    visible.push(node);
  }
  const visibleSet = new Set(visible);

  // 只保留「自己可见」或「有可见后代」的节点；组节点随子节点出现。
  function prune(node, isRoot = false) {
    node.available = visibleSet.has(node);
    node.children = node.children.filter((child) => prune(child, false));
    const own = node.available;
    const hasChildren = node.children.length > 0;
    // 合成组没有自己的 when/正文，它的存在只由可见子节点决定；不能因为组本身
    // 不匹配 profile 就把整棵子树标成 timing。
    if (node.synthetic && hasChildren) node.available = true;
    if (node.synthetic && !hasChildren) return false;
    if (!own && !hasChildren && !isRoot) return false;
    return own || hasChildren;
  }

  const keptRoots = roots.filter((root) => prune(root, true));
  keptRoots.sort(compareTopLevel);

  // 计算 section/tag/depth/enabled，并做最终唯一性检查。
  const tags = new Set();
  const flat = [];
  const seen = new Set();

  function walk(node, depth, inheritedEnabled) {
    if (seen.has(node.id)) fail(`树中出现环：${node.id}`);
    seen.add(node.id);
    node.depth = depth;
    const ownEnabled = enabled[node.id] !== false;
    node.enabled = ownEnabled;
    node.effectiveEnabled = inheritedEnabled && ownEnabled;
    const explicitSection = node.section === true || node.section === 'section';
    const inline = node.section === false || node.section === 'inline';
    node.sectionTag = node.section === 'preset' ? 'preset' : (inline ? 'inline' : ((depth === 1 || node.children.length > 0) || explicitSection ? 'section' : 'inline'));
    node.tag = node.tag || node.id.split('.')[0];
    if (depth === 1) {
      if (tags.has(node.tag)) fail(`顶层标签名重复：${node.tag}`, 'PROMPT_TREE_DUPLICATE');
      tags.add(node.tag);
    }
    node.hasChildren = node.children.length > 0;
    const pluginTop = typeof node.owner === 'string' && node.owner.startsWith('plugin:') && depth === 1 && !node.synthetic;
    const platformLine = typeof node.owner === 'string' && node.owner.startsWith('platform:');
    node.switches = node.owner === 'persona'
      || (node.owner === 'core' && depth <= 2)
      || (platformLine && (depth === 1 || (depth === 2 && (node.parent === 'mechanics' || node.parent === 'style'))))
      || pluginTop;
    node.blocked = node.owner === 'core' && depth > 1 && enabled.persona === false ? 'persona-off' : '';
    node.switchable = node.switches && !node.blocked;
    flat.push(node);
    node.children.sort(compareNodes);
    for (const child of node.children) walk(child, depth + 1, node.effectiveEnabled);
  }

  for (const root of keptRoots) walk(root, 1, true);
  return { roots: keptRoots, flat, byId, enabled };
}

/** 取某节点在树中的顶层位次（0 = 不在树里）。 */
export function anchorIndex(node) {
  if (!node) return 0;
  return PROMPT_ANCHORS.indexOf(node.id) + 1;
}
