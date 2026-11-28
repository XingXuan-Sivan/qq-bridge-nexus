// 审批类型登记表：类型决定展示名与「超时之后该怎么办」，标签只在这里写一次。
//
// 核心不认识任何具体平台：QQ 的好友申请只是 `system-request` 的一个实例，平台名字
// 只出现在它的处理器里。将来要加类型（例如「插件请求」）时注册一条即可，控制台从
// `GET /api/approvals/types` 拿标签，不会在页面里再写一遍中文。

const registry = new Map();

/**
 * @param {object} spec
 * @param {string} spec.id        类型标识（进条目、进记录）
 * @param {string} spec.label     给人看的名字
 * @param {'reject'|'expire'} [spec.timeout] 超时语义：到点替人拒绝，或只标记失效
 */
export function registerApprovalType({ id, label, timeout = 'reject' } = {}) {
  const typeId = String(id ?? '').trim();
  if (!typeId) throw new Error('审批类型需要 id');
  const spec = { id: typeId, label: String(label ?? typeId), timeout: timeout === 'expire' ? 'expire' : 'reject' };
  registry.set(typeId, spec);
  return spec;
}

export function approvalTypeOf(id) {
  return registry.get(String(id ?? '')) ?? { id: String(id ?? ''), label: String(id ?? '未知'), timeout: 'reject' };
}

export function approvalTypeList() {
  return [...registry.values()];
}

// 内置三种：agent 应用内发起（工具/权限请求）、系统自身发起（好友、入群、将来的平台请求）、
// agent 的提问（问所在会话的人，不转发）。审批超时替用户拒绝一次工具调用是合理的；
// 替用户拒绝一个真实好友申请不是，所以后者只标记失效；提问到点只能是「没有答案」。
registerApprovalType({ id: 'agent-operation', label: 'Agent 操作', timeout: 'reject' });
registerApprovalType({ id: 'system-request', label: '系统请求', timeout: 'expire' });
registerApprovalType({ id: 'question', label: '提问', timeout: 'expire' });
