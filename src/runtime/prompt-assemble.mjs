import { createHash } from 'node:crypto';
import { commitPlans, FOLD_TEXT, planForNode } from './prompt-delivery.mjs';
import { fail } from './prompt-nodes.mjs';

function attrsText(node, ctx) {
  const raw = typeof node.sectionAttrs === 'function' ? node.sectionAttrs(ctx) : node.sectionAttrs;
  if (!raw) return '';
  if (typeof raw === 'string') return raw.startsWith(' ') ? raw : ` ${raw}`;
  const parts = [];
  for (const [key, value] of Object.entries(raw)) {
    if (value === false || value === null || value === undefined) continue;
    if (value === true) parts.push(key);
    else parts.push(`${key}="${String(value).replaceAll('"', '&quot;')}"`);
  }
  return parts.length ? ` ${parts.join(' ')}` : '';
}

function sectionOpen(node, ctx) {
  return `<${node.tag}${attrsText(node, ctx)}>`;
}

// 一份模型上下文只留最近受理的节点指纹。预览与失败投递不修改历史。
export function createPromptHistory() {
  const sessions = new Map();
  function begin(key, scope, incremental) {
    if (!sessions.has(key)) sessions.set(key, { nodes: new Map() });
    const before = sessions.get(key);
    const prior = incremental && before?.scope === scope ? before.nodes : new Map();
    const nodes = new Map(prior);
    return {
      unchanged(node, text) {
        const digest = createHash('sha256').update(text).digest('hex');
        const prev = prior.get(node.id);
        nodes.set(node.id, { digest, render: new WeakRef(node.render) });
        return prev?.digest === digest && prev.render.deref() === node.render;
      },
      valid: () => sessions.get(key) === before,
      commit() {
        for (const [id, record] of nodes) if (!record.render.deref()) nodes.delete(id);
        if (sessions.get(key) === before) sessions.set(key, { scope, nodes });
      },
    };
  }
  return { begin, forget: key => sessions.delete(key) };
}

/**
 * 纯装配：渲染、计划、包装、报告；不写台账。
 * @param {{ tree, config?, fold?, key?, sessionId?, ctx?, bootstrap?, forceFull? }} input
 */
export function assemblePrompt({ tree, history = null, config = {}, fold, key = '', sessionId = '', ctx = {}, bootstrap = false, forceFull = false }) {
  if (!tree || !Array.isArray(tree.roots) || tree.roots.length === 0) {
    fail('提示词树为空，拒绝发送空提示词', 'PROMPT_EMPTY');
  }
  const plans = [];
  const reportNodes = [];
  const warnings = [];

  function anchorOf(node) {
    let cursor = node;
    while (cursor.parent) {
      const parent = tree.byId.get(cursor.parent);
      if (!parent) break;
      cursor = parent;
    }
    return cursor.id;
  }

  function renderNode(node) {
    const base = {
      id: node.id,
      label: node.label,
      source: node.owner,
      tag: node.tag,
      section: node.sectionTag,
      depth: node.depth,
      anchor: anchorOf(node),
      order: node.order ?? null,
    };
    if (!node.available) {
      reportNodes.push({ ...base, status: 'timing', chars: 0, reason: '' });
      return { body: '', status: 'timing' };
    }
    if (!node.effectiveEnabled) {
      reportNodes.push({ ...base, status: 'off', chars: 0, reason: 'ancestor' });
      return { body: '', status: 'off' };
    }
    if (node.delivery?.mode === 'pull') {
      reportNodes.push({ ...base, status: 'omit', chars: 0, reason: 'pull' });
      return { body: '', status: 'omit' };
    }

    let own = '';
    if (node.sectionTag !== 'preset' && typeof node.render === 'function') {
      try {
        own = node.render(ctx) ?? '';
        if (typeof own !== 'string') own = String(own);
      } catch (error) {
        warnings.push({ id: node.id, code: 'render-error', message: error?.message ?? String(error) });
        reportNodes.push({ ...base, status: 'error', chars: 0, reason: 'render' });
        return { body: '', status: 'error' };
      }
    }

    const childBodies = [];
    for (const child of node.children ?? []) {
      const result = renderNode(child);
      if (result.body) childBodies.push(result.body);
    }

    if (node.children?.length) {
      const parts = [own, ...childBodies].filter((part) => part !== '');
      const body = parts.join('\n\n');
      if (!body && !node.required) {
        reportNodes.push({ ...base, status: 'empty', chars: 0, reason: '' });
        return { body: '', status: 'empty' };
      }
      if (!body && node.required) warnings.push({ id: node.id, code: 'required-empty' });
      const wrapped = body ? `${sectionOpen(node, ctx)}\n${body}\n</${node.tag}>` : `${sectionOpen(node, ctx)}</${node.tag}>`;
      reportNodes.push({ ...base, status: node.sectionTag === 'preset' ? 'preset' : 'full', chars: wrapped.length, reason: '' });
      return { body: wrapped, status: 'full' };
    }

    if (node.sectionTag === 'preset') {
      reportNodes.push({ ...base, status: 'preset', chars: 0, reason: '' });
      return { body: '', status: 'preset' };
    }

    if (!own && node.required && node.sectionTag === 'section') {
      warnings.push({ id: node.id, code: 'required-empty' });
      const wrapped = `${sectionOpen(node, ctx)}\n</${node.tag}>`;
      reportNodes.push({ ...base, status: 'empty', chars: wrapped.length, reason: 'required' });
      return { body: wrapped, status: 'empty' };
    }

    // 只对上下文资料去重。必要规则、当前来信与自定义投递节点保留自身语义。
    const reusable = node.owner?.startsWith('plugin:') || node.delivery?.fold === 'auto';
    const refresh = ctx.refreshNodes?.has(node.id);
    if (!refresh && own && reusable && !node.required && !node.deliver && history?.unchanged(node, own)) {
      reportNodes.push({ ...base, status: 'unchanged', chars: 0, reason: 'same-content' });
      return { body: '', status: 'unchanged' };
    }
    const plan = planForNode({ node, text: own, fold, config, sessionId, key, forceFull: forceFull || bootstrap || refresh });
    const status = !own ? 'empty' : plan.mode;
    if (plan.mode === 'omit' || !own) {
      if (node.required) warnings.push({ id: node.id, code: 'required-empty' });
      reportNodes.push({ ...base, status: node.required ? 'empty' : status, chars: 0, reason: '' });
      return { body: '', status };
    }

    const body = plan.mode === 'ref' ? FOLD_TEXT : own;
    const wrapped = node.sectionTag === 'section' ? `${sectionOpen(node, ctx)}\n${body}\n</${node.tag}>` : body;
    if (plan.source !== 'full') {
      plans.push({ ...plan, node, nodeId: node.id, fold: node.delivery?.fold });
    }
    reportNodes.push({ ...base, status: plan.mode, chars: wrapped.length, reason: '' });
    return { body: wrapped, status: plan.mode };
  }

  const roots = [];
  for (const root of tree.roots) {
    const result = renderNode(root);
    if (result.body) roots.push(result.body);
  }
  if (roots.length === 0) fail('提示词树渲染为空，拒绝发送空提示词', 'PROMPT_EMPTY');

  const text = `<bridge-context>\n${roots.join('\n')}\n</bridge-context>`;
  const totalChars = text.length;
  let committed = false;
  return {
    text,
    report: {
      nodes: reportNodes,
      tags: tree.roots.filter((root) => root.tag).map((root) => root.tag),
      totalChars,
      totalWarn: config.totalWarn ?? 20000,
      overWarn: totalChars > (config.totalWarn ?? 20000),
      warnings,
      plans,
      profile: tree.profile,
      reason: tree.reason,
      generatedAt: new Date().toISOString(),
    },
    commit() {
      if (committed) return;
      committed = true;
      history?.commit();
      commitPlans({ fold, key, sessionId, plans, ctx });
    },
  };
}
