import { supportsRequestSystem } from './prompt-core-nodes.mjs';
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
  const system = [];
  const plans = [];
  const referenced = new Set();
  const renderCtx = { ...ctx, referenced };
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
      channel: 'none', form: 'omit', systemChars: 0,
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
      reportNodes.push({ ...base, status: 'off', chars: 0, reason: node.enabled ? 'ancestor' : 'disabled' });
      // 子项保留各自的选择，预览也应显示本轮实际停用的全部节点。
      for (const child of node.children ?? []) renderNode(child);
      return { body: '', status: 'off' };
    }
    if (node.delivery?.mode === 'pull') {
      reportNodes.push({ ...base, status: 'omit', chars: 0, reason: 'pull' });
      return { body: '', status: 'omit' };
    }

    let own = '';
    if (node.sectionTag !== 'preset' && typeof node.render === 'function') {
      try {
        own = node.render(renderCtx) ?? '';
        if (typeof own !== 'string') own = String(own);
      } catch (error) {
        warnings.push({ id: node.id, code: 'render-error', message: error?.message ?? String(error) });
        reportNodes.push({ ...base, status: 'error', chars: 0, reason: 'render' });
        return { body: '', status: 'error' };
      }
    }

    // 只移动宿主节点自身的正文。挂在其下的扩展仍在消息内单独渲染。
    const resident = own && ctx.systemNodes?.has(node.id) && supportsRequestSystem(node);
    if (resident) {
      const text = `${sectionOpen(node, ctx)}\n${own}\n</${node.tag}>`;
      system.push({ id: node.id, text, version: createHash('sha256').update(text).digest('hex') });
      base.systemChars = text.length;
      base.channel = 'system';
      base.form = 'full';
    }
    const rule = ctx.ruleNodes?.has(node.id) === true;
    const refresh = ctx.refreshNodes?.has(node.id) === true;
    const reusable = node.owner?.startsWith('plugin:') || node.delivery?.fold === 'auto';
    const unchanged = !resident && !rule && !refresh && own && reusable && !node.required && !node.deliver && history?.unchanged(node, own);
    const plan = resident ? { mode:'system', ...(rule && fold ? { source:'auto', fold:'auto' } : {}) } : unchanged ? { mode:'omit' } : planForNode({
      node, text: own, fold, config, sessionId, key, forceFull: forceFull || bootstrap || refresh,
      input: ctx.stepInput, incremental: ctx.incremental, rule,
    });
    if (plan.source && plan.source !== 'full') plans.push({ ...plan, node, nodeId: node.id });
    if (plan.mode === 'ref') referenced.add(node.id);
    const self = plan.mode === 'ref' ? FOLD_TEXT : plan.mode === 'full' ? own : '';
    const parts = [self, ...(node.children ?? []).map(child => renderNode(child).body)].filter(Boolean);
    const inner = parts.join('\n\n');
    const empty = !resident && !inner && node.required && node.sectionTag === 'section';
    if (!resident && !inner && node.required) warnings.push({ id: node.id, code: 'required-empty' });
    const body = (inner || empty) && node.sectionTag === 'section'
      ? `${sectionOpen(node, ctx)}\n${inner}${inner ? '\n' : ''}</${node.tag}>` : inner;
    const status = resident ? 'planned' : node.sectionTag === 'preset' ? 'preset'
      : unchanged || plan.mode === 'elapsed' ? 'unchanged'
      : self ? plan.mode : inner ? 'full' : !own ? 'empty' : 'omit';
    const childChars = parts.slice(self ? 1 : 0).reduce((sum, part) => sum + part.length, 0);
    if (!resident && body) {
      base.channel = 'message';
      base.form = node.id === 'persona' && ctx.reminder ? 'reminder' : status === 'ref' ? 'ref' : 'full';
    }
    reportNodes.push({ ...base, status: base.form === 'reminder' ? 'reminder' : status, chars: body.length - childChars,
      reason: unchanged || plan.mode === 'elapsed' ? 'same-content' : empty ? 'required' : '' });
    return { body, status };
  }

  const roots = [];
  const tags = [];
  for (const root of tree.roots) {
    const result = renderNode(root);
    if (result.body) {
      roots.push(result.body);
      if (root.tag) tags.push(root.tag);
    }
  }
  if (roots.length === 0) fail('提示词树渲染为空，拒绝发送空提示词', 'PROMPT_EMPTY');

  const text = `<bridge-context>\n${roots.join('\n')}\n</bridge-context>`;
  const totalChars = text.length;
  let committed = false;
  return {
    text, system,
    report: {
      nodes: reportNodes,
      tags,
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
