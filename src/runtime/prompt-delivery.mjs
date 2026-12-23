import { fail } from './prompt-nodes.mjs';
import { assetFingerprint, FOLD_TEXT, FOLD_REFRESH_HOURS } from './prompt-fold.mjs';

export { FOLD_TEXT };
export { FOLD_REFRESH_HOURS };

function normalizeCustomPlan(value, nodeId) {
  const raw = typeof value === 'string' ? { mode: value } : value;
  if (!raw || typeof raw !== 'object') fail(`custom 节点 ${nodeId} 的 deliver 必须返回 full/ref/omit`, 'PROMPT_DELIVERY_INVALID');
  const mode = raw.mode;
  if (!['full', 'ref', 'omit'].includes(mode)) fail(`custom 节点 ${nodeId} 返回了非法 mode：${mode}`, 'PROMPT_DELIVERY_INVALID');
  return { mode, fp: typeof raw.fp === 'string' ? raw.fp : '' };
}

/**
 * 只算计划，不写任何持久状态。
 * @param {{ node, text, fold, config, sessionId, key, forceFull }} input
 * @returns {{ mode:'full'|'ref'|'omit', fp:string, source:'full'|'auto'|'custom' }}
 */
export function planForNode({ node, text, fold, config, sessionId, key, forceFull = false, input = 0, incremental = false, rule = false }) {
  const mode = node.delivery?.mode ?? 'inject';
  if (mode === 'pull') return { mode: 'omit', fp: '', source: 'auto', fold: 'auto' };
  if (!text) return { mode: 'omit', fp: '', source: 'auto', fold: 'auto' };

  const policy = node.delivery?.fold ?? 'full';
  if (policy === 'full') return { mode: 'full', fp: '', source: 'full', fold: 'full' };
  if (policy === 'custom') {
    const value = node.deliver?.({ key, sessionId, node, text, forceFull });
    const plan = normalizeCustomPlan(value, node.id);
    return { ...plan, node, source: 'custom', fold: 'custom' };
  }
  if (!fold?.decide) return { mode: 'full', fp: '', source: 'full', fold: 'full' };
  if (policy !== 'auto') fail(`节点 ${node.id} 的 fold 非法：${policy}`, 'PROMPT_DELIVERY_INVALID');

  if (forceFull || !incremental && config?.autoFold === false) {
    return { mode: 'full', fp: assetFingerprint(text), input, source: 'auto', fold: 'auto' };
  }
  const decision = fold.decide({
    key,
    sessionId,
    nodeId: node.id,
    text, input, growth: rule ? 12_000 : Infinity,
    refreshWakes: config?.refreshWakes,
    refreshHours: FOLD_REFRESH_HOURS,
  });
  return { mode: incremental && rule && decision.mode === 'ref' ? 'elapsed' : decision.mode,
    fp: decision.fp, input, source: 'auto', fold: 'auto' };
}

/**
 * 发送成功后提交。预览不调用它。
 * @param {{ fold, key, sessionId, plans, afterDeliver? }} input
 */
export function commitPlans({ fold, key, sessionId, plans, ctx }) {
  const auto = plans.filter((plan) => plan.source === 'auto' && plan.fold === 'auto' && plan.mode !== 'omit');
  if (auto.length) {
    fold.markRendered({
      key,
      sessionId,
      plans: auto.map((plan) => ({ nodeId: plan.nodeId, mode: plan.mode, fp: plan.fp, input: plan.input })),
    });
  }
  for (const plan of plans) {
    if (plan.source !== 'custom' || plan.mode === 'omit') continue;
    plan.node.afterDeliver?.(ctx, plan);
  }
}
