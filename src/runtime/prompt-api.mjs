import { supportsRequestSystem } from './prompt-core-nodes.mjs';
import { buildPromptTree } from './prompt-tree.mjs';
import { NODE_ID_RE } from './prompt-vocab.mjs';

const PROFILES = ['wake', 'continuity', 'context'];

/**
 * 控制台用的管理视图：一次返回整棵树，不只返回当前档位可见的节点。
 * `switchable` 直接用建树算出的结果，页面不重复实现「深度/来源/必填」策略。
 */
export function promptTreeDocument({ nodes, enabled = {}, config = {}, stats = [], profile = 'wake' }) {
  const reasons = [...new Set(nodes.flatMap((node) => (Array.isArray(node.when?.reasons) ? node.when.reasons : [])))];
  const tree = buildPromptTree({ nodes, enabled, profiles: PROFILES, reasons });
  const byId = tree.byId;
  const deliveries = new Map(stats.map((item) => [item.id, item.deliveries]));
  const rows = tree.flat.map((node) => {
    const profiles = node.when?.profiles ?? ['wake'];
    const eligible = supportsRequestSystem(node) && node.delivery?.mode !== 'pull';
    const paths = new Set(profiles);
    if (profiles.includes('continuity')) paths.add('midturn');
    if (eligible) paths.add('continuity');
    let root = node;
    while (root.parent && byId.get(root.parent)) root = byId.get(root.parent);
    const switchReason = node.required
      ? 'required'
      : node.blocked === 'persona-off'
        ? 'persona-off'
        : node.switchable
          ? ''
          : (String(node.owner).startsWith('plugin:')) && node.depth > 1
            ? 'plugin-internal'
            : node.depth > 2
              ? 'depth'
              : 'readonly';
    return {
      id: node.id,
      parent: node.parent ?? null,
      depth: node.depth,
      anchor: root?.id ?? node.id,
      order: node.order ?? 100,
      label: node.label || node.id,
      tag: node.tag,
      section: node.sectionTag,
      source: node.owner,
      dynamic: typeof node.prepare === 'function',
      deliveries: deliveries.get(node.id) ?? {},
      profiles, paths: [...paths],
      channels: node.delivery?.mode === 'pull' ? ['pull'] : eligible ? ['message','system'] : ['message'],
      reasons: node.when?.reasons ?? [],
      fold: node.delivery?.fold ?? 'full',
      required: Boolean(node.required),
      enabled: node.enabled !== false,
      effectiveEnabled: node.effectiveEnabled !== false,
      switchable: Boolean(node.switchable) && !node.required,
      switchReason,
      hasChildren: Boolean(node.hasChildren),
      children: node.children.map((child) => child.id),
    };
  });
  const plugins = new Set(rows.filter((row) => String(row.source).startsWith('plugin:')).map((row) => row.source));
  return {
    profile,
    totalWarn: config.totalWarn,
    autoFold: config.autoFold,
    refreshWakes: config.refreshWakes,
    personaInjectChars: config.personaInjectChars,
    stats: {
      total: rows.length,
      switchable: rows.filter((row) => row.switchable).length,
      disabled: rows.filter((row) => !row.enabled).length,
      plugins: plugins.size,
      required: rows.filter((row) => row.required).length,
    },
    nodes: rows,
  };
}

/**
 * PATCH /api/prompt/config 的纯校验。返回归一化后的补丁；任何一条非法都整批拒绝。
 * `tree` 来自 promptTreeDocument，用于判断节点是否可关。
 */
export function validatePromptPatch(patch, tree) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('请求体必须是对象');
  const allowed = new Set(['totalWarn', 'autoFold', 'refreshWakes', 'personaInjectChars', 'changes']);
  for (const key of Object.keys(patch)) {
    if (!allowed.has(key)) throw new Error(`未知字段：${key}`);
  }
  const out = {};
  if (patch.totalWarn !== undefined) {
    if (!Number.isInteger(patch.totalWarn) || patch.totalWarn < 1000 || patch.totalWarn > 100000) {
      throw new Error('totalWarn 需为 1000–100000 的整数');
    }
    out.totalWarn = patch.totalWarn;
  }
  if (patch.autoFold !== undefined) {
    if (typeof patch.autoFold !== 'boolean') throw new Error('autoFold 需为布尔值');
    out.autoFold = patch.autoFold;
  }
  if (patch.refreshWakes !== undefined) {
    if (!Number.isInteger(patch.refreshWakes) || patch.refreshWakes < 1 || patch.refreshWakes > 10000) {
      throw new Error('refreshWakes 需为 1–10000 的整数');
    }
    out.refreshWakes = patch.refreshWakes;
  }
  if (patch.personaInjectChars !== undefined) {
    if (!Number.isInteger(patch.personaInjectChars) || patch.personaInjectChars < 1000 || patch.personaInjectChars > 20000) {
      throw new Error('personaInjectChars 需为 1000–20000 的整数');
    }
    out.personaInjectChars = patch.personaInjectChars;
  }
  if (patch.changes !== undefined) {
    if (!Array.isArray(patch.changes)) throw new Error('changes 需为数组');
    const byId = new Map(tree.nodes.map((row) => [row.id, row]));
    const seen = new Set();
    out.changes = patch.changes.map((change) => {
      if (!change || typeof change !== 'object' || Array.isArray(change)) throw new Error('changes 条目必须是对象');
      for (const field of Object.keys(change)) {
        if (field !== 'id' && field !== 'enabled') throw new Error(`未知字段：changes.${field}`);
      }
      const id = change.id;
      if (typeof id !== 'string' || !NODE_ID_RE.test(id)) throw new Error('节点 id 不合法');
      if (seen.has(id)) throw new Error(`change 重复：${id}`);
      seen.add(id);
      const row = byId.get(id);
      if (!row) throw new Error(`未知节点：${id}`);
      if (typeof change.enabled !== 'boolean') throw new Error(`change.enabled 必须是布尔值：${id}`);
      if (!row.switchable) throw new Error(`节点不可启停：${id}（${row.switchReason}）`);
      return { id, enabled: change.enabled };
    });
  }
  return out;
}
