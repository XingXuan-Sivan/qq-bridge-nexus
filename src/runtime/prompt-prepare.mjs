// 提示词节点的取数阶段：唤醒开始时就并发跑，跑在装配之前。
//
// 为什么要单独一步：`render` 必须是同步纯函数（装配不能阻塞、不能中途失败），
// 所以「查库、走网络、读缓存」这类慢活不能塞进 render。节点把取数写成 `prepare`，
// 宿主给它一个总预算和一个取消信号，拿到什么就算什么。
//
// 预算是一次唤醒内所有节点共用的：一个慢节点不能把整次唤醒拖到超时。
// 超出预算的节点不会报错，只是这一轮没有数据 —— render 拿到 undefined 自行降级。

function collectPreparedNodes(tree) {
  const out = [];
  const walk = (node) => {
    if (!node) return;
    if (node.available !== false && node.effectiveEnabled !== false && typeof node.prepare === 'function') out.push(node);
    for (const child of node.children ?? []) walk(child);
  };
  for (const root of tree?.roots ?? []) walk(root);
  return out;
}

/**
 * @param {object} input
 * @param {object} input.tree            已按会话构建好的提示词树
 * @param {string} [input.sessionKey]    当前会话
 * @param {string|null} [input.reason]   唤醒原因
 * @param {object|null} [input.trigger]  触发细节（透传给节点）
 * @param {number} [input.budgetMs]      本轮总预算
 * @param {AbortSignal|null} [input.signal] 外部取消（会话切走、请求结束）
 * @param {(message: string) => void} [input.log]
 * @returns {Promise<{ prepared: object, outcomes: object, warnings: object[], timedOut: boolean }>}
 */
export async function preparePrompt({
  tree,
  sessionKey = '',
  reason = null,
  trigger = null,
  role = null,
  budgetMs = 700,
  signal = null,
  log = () => {},
} = {}) {
  const nodes = collectPreparedNodes(tree);
  const prepared = {};
  const outcomes = {};
  const warnings = [];
  if (!nodes.length) return { prepared, outcomes, warnings, timedOut: false };

  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason ?? undefined);
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }

  // settled 与 prepared 分开：跑完了却没数据（返回 undefined）不是超时，
  // 否则告警面板会把「本来就没内容」和「被预算砍掉」说成同一件事。
  const settled = new Set();
  const tasks = nodes.map((node) => (async () => {
    try {
      // 只接受固定状态码。节点的正文、查询和异常内容不进入投递统计。
      const report = (code) => {
        if (!controller.signal.aborted && !settled.has(node.id) &&
            ['no-trigger', 'no-match', 'unbound', 'disabled', 'unavailable', 'timeout'].includes(code)) {
          outcomes[node.id] = code;
        }
      };
      const value = await node.prepare({ sessionKey, reason, trigger, ...(role !== null ? { role } : {}),
        budgetMs, signal: controller.signal, report });
      if (value !== undefined && !controller.signal.aborted) prepared[node.id] = value;
    } catch (error) {
      if (controller.signal.aborted) return;
      outcomes[node.id] = 'error';
      warnings.push({ id: node.id, owner: node.owner ?? null, code: 'prepare-error', message: String(error?.message ?? error) });
    } finally {
      // 被 abort 打断的不算跑完：它确实没交数据，按超时报。
      if (!controller.signal.aborted) settled.add(node.id);
    }
  })());

  let timedOut = false;
  let timer = null;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      resolve();
    }, budgetMs);
  });
  await Promise.race([Promise.all(tasks), deadline]);
  clearTimeout(timer);
  signal?.removeEventListener?.('abort', onAbort);

  if (timedOut) {
    for (const node of nodes) {
      if (settled.has(node.id)) continue;
      outcomes[node.id] = 'timeout';
      warnings.push({ id: node.id, owner: node.owner ?? null, code: 'prepare-timeout', message: `超出本轮 ${budgetMs}ms 预算` });
    }
    log(`[plugins] 提示词取数超出本轮 ${budgetMs}ms 预算，缺数据的节点按无数据处理`);
  }
  return { prepared: { ...prepared }, outcomes: { ...outcomes }, warnings, timedOut };
}
