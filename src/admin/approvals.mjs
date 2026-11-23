// 审批总线：一次工具调用产生的审批只有一条记录、一个状态机、一个决定槽。
//
// 职责边界：本模块只做「登记 / 决定 / 收敛」，不解析人话、不发送消息、不碰 agent 传输。
// 决定来自三个方向，全都要经过 decide/resolveExternal，因此重复决定必然是幂等的：
//   - QQ 私聊回复（适配层把人话翻成 { decision, id } 后交给桥接）
//   - 控制台按钮（POST /api/approvals/:id/decide）
//   - 执行体自行结算（用户在 agent 应用里点同意 → 网关发 cancel 帧 → resolveExternal）

import { parseKey } from '../session/key.mjs';

/** 状态机：pending 是所有记录的起点，其余五种都是终态。 */
export const APPROVAL_PENDING = 'pending';
export const APPROVAL_ALLOWED = 'allowed';
export const APPROVAL_DENIED = 'denied';
export const APPROVAL_EXPIRED = 'expired';
export const APPROVAL_CANCELLED = 'cancelled';
export const APPROVAL_OUTDATED = 'outdated';

export const APPROVAL_TERMINAL_STATES = [
  APPROVAL_ALLOWED, APPROVAL_DENIED, APPROVAL_EXPIRED, APPROVAL_CANCELLED, APPROVAL_OUTDATED,
];

const DECISION_STATE = { allow: APPROVAL_ALLOWED, deny: APPROVAL_DENIED };
const OUTCOME_STATE = {
  'allowed-once': APPROVAL_ALLOWED,
  rejected: APPROVAL_DENIED,
  cancelled: APPROVAL_CANCELLED,
};

function truncate(s, n) {
  const str = String(s ?? '');
  return str.length > n ? `${str.slice(0, n)}…（共 ${str.length} 字）` : str;
}

/** 把工具参数渲染成给人看的几行。优先显示命令/路径/URL 这类关键字段。 */
export function describeToolArgs(args, { redact = (s) => s, maxChars = 600 } = {}) {
  if (args === undefined || args === null) return null;
  let obj = args;
  if (typeof obj === 'string') {
    try { obj = JSON.parse(obj); } catch { return redact(truncate(obj, maxChars)); }
  }
  if (typeof obj !== 'object') return redact(truncate(String(obj), maxChars));
  const keyOrder = ['command', 'cmd', 'script', 'code', 'path', 'file_path', 'filePath', 'paths', 'url', 'cwd', 'content', 'pattern'];
  const keys = Object.keys(obj);
  keys.sort((a, b) => {
    const ia = keyOrder.indexOf(a); const ib = keyOrder.indexOf(b);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  });
  const lines = [];
  let used = 0;
  for (const k of keys) {
    let v = obj[k];
    if (typeof v !== 'string') v = JSON.stringify(v);
    const line = `${k}: ${redact(truncate(v, Math.max(80, maxChars - used)))}`;
    used += line.length;
    lines.push(line);
    if (used >= maxChars) { lines.push('…（其余参数省略）'); break; }
  }
  return lines.join('\n');
}

/**
 * 审批引用来自执行体，形状由适配器决定（DSH 是 `{ clientId, eventId }`，ACP 是 `{ requestId }`）。
 * 总线不解释引用内容，只要求它能稳定地序列化成一个身份字符串，用于「同一次请求只登记一次」。
 */
export function refKeyOf(ref) {
  if (ref === null || ref === undefined) return '';
  if (typeof ref === 'string') return ref;
  if (typeof ref !== 'object') return String(ref);
  const keys = Object.keys(ref).sort();
  return keys.map((k) => `${k}=${String(ref[k])}`).join('&');
}

/**
 * @param {object} opts
 * @param {number} opts.timeoutMs                     超时毫秒数
 * @param {(entry:object)=>unknown} [opts.onExpire]   超时回调（桥接负责回执与通知）
 * @param {() => number} [opts.now]
 * @param {number} [opts.startId]                     从持久化序号继续，编号跨重启不复用
 * @param {(seq:number)=>void} [opts.onAdvance]       编号前进后回调（桥接负责落盘）
 * @param {number} [opts.maxPerKey]                   同一会话最多同时挂起几条
 */
export function createApprovalBus({ timeoutMs, onExpire, now = Date.now, startId = 0, onAdvance, maxPerKey = 10 } = {}) {
  let seq = Number.isSafeInteger(startId) && startId > 0 ? startId : 0;
  const entries = new Map(); // id -> entry
  const byRef = new Map(); // refKey -> id
  const toolCalls = new Map(); // sessionId -> Map<callId, { name, args, at }>

  function normKey(raw) {
    const parsed = parseKey(String(raw ?? ''));
    return parsed ? parsed.key : raw;
  }

  function noteToolCall(sessionId, callId, name, args) {
    if (!sessionId || callId === null || callId === undefined) return;
    let m = toolCalls.get(sessionId);
    if (!m) { m = new Map(); toolCalls.set(sessionId, m); }
    m.set(String(callId), { name: String(name ?? ''), args, at: now() });
    if (m.size > 200) m.delete(m.keys().next().value);
  }

  function lookupToolCall(sessionId, callId) {
    if (!sessionId || callId === null || callId === undefined) return undefined;
    return toolCalls.get(sessionId)?.get(String(callId));
  }

  function terminal(entry, state, extra = {}) {
    entry.state = state;
    entry.settledAt = now();
    Object.assign(entry, extra);
    if (entry.timer !== null) { clearTimeout(entry.timer); entry.timer = null; }
    return entry;
  }

  /**
   * 登记一次审批。同一个引用重复登记返回原条目（事件流重连会重放同一条请求）。
   * @returns {{ entry:object, duplicate:boolean }}
   */
  function open({ sessionKey, sessionId, ref, requestId, toolName, callId, reason, displayReason, args } = {}) {
    const refKey = refKeyOf(ref);
    const known = refKey === '' ? undefined : byRef.get(refKey);
    if (known !== undefined) {
      const entry = entries.get(known);
      if (entry !== undefined) return { entry, duplicate: true };
    }
    const key = normKey(sessionKey);
    const sameKey = [...entries.values()].filter((e) => e.key === key && e.state === APPROVAL_PENDING);
    if (sameKey.length >= maxPerKey) {
      const evicted = sameKey.sort((a, b) => a.id - b.id)[0];
      terminal(evicted, APPROVAL_CANCELLED, { settledBy: { source: 'evicted' } });
      byRef.delete(evicted.refKey);
    }
    seq += 1;
    try { onAdvance?.(seq); } catch { /* 落盘失败不该阻断审批 */ }
    const call = lookupToolCall(sessionId, callId);
    const entry = {
      id: seq,
      key,
      sessionId,
      ref,
      refKey,
      requestId: requestId ?? null,
      toolName: String(toolName ?? call?.name ?? ''),
      callId: callId === null || callId === undefined ? null : String(callId),
      args: args ?? (call ? call.args : undefined),
      argsKnown: call !== undefined || args !== undefined,
      reason: String(reason ?? ''),
      displayReason: displayReason ?? null,
      state: APPROVAL_PENDING,
      createdAt: now(),
      expiresAt: now() + timeoutMs,
      settledAt: null,
      settledBy: null,
      revertible: false,
      timer: null,
    };
    entry.timer = setTimeout(() => {
      const live = entries.get(entry.id);
      if (live !== entry || entry.state !== APPROVAL_PENDING) return;
      terminal(entry, APPROVAL_EXPIRED);
      if (refKey !== '') byRef.delete(refKey);
      void Promise.resolve(onExpire?.(entry)).catch(() => {});
    }, timeoutMs);
    entry.timer.unref?.();
    entries.set(entry.id, entry);
    if (refKey !== '') byRef.set(refKey, entry.id);
    return { entry, duplicate: false };
  }

  /** 编号 → 条目（含终态）。 */
  function get(id) {
    return entries.get(Number(id)) ?? null;
  }

  function settle(entry, state, { actor = null, source = '', decision = null } = {}) {
    terminal(entry, state, { settledBy: { actor, source, decision } });
    entry.revertible = source !== 'expire';
    if (entry.refKey !== '') byRef.delete(entry.refKey);
    return entry;
  }

  /**
   * 做出决定。只有 pending 能被决定，其余状态一律 `already-settled` 并带回当前状态。
   * @returns {{ ok:boolean, state:string, entry:object|null }}
   */
  function decide(id, { decision, actor = null, source = '' } = {}) {
    const entry = get(id);
    if (entry === null) return { ok: false, state: 'missing', entry: null };
    const target = DECISION_STATE[decision];
    if (target === undefined) return { ok: false, state: 'invalid-decision', entry };
    if (entry.state !== APPROVAL_PENDING) return { ok: false, state: 'already-settled', entry };
    settle(entry, target, { actor, source, decision });
    return { ok: true, state: target, entry };
  }

  /**
   * 执行体自己结算了这次审批（网关发来取消帧，或适配器读到终态）。
   * 同样幂等：已经不是 pending 就保持原状态，不覆盖先到者的结论。
   */
  function resolveExternal(id, outcome = 'cancelled') {
    const entry = get(id);
    if (entry === null) return { ok: false, state: 'missing', entry: null };
    const target = OUTCOME_STATE[outcome];
    if (target === undefined) return { ok: false, state: 'invalid-outcome', entry };
    if (entry.state !== APPROVAL_PENDING) return { ok: false, state: 'already-settled', entry };
    settle(entry, target, { source: 'execution-body', decision: outcome });
    return { ok: true, state: target, entry };
  }

  /** 回执下发失败时把条目放回 pending，让 owner 可以重试（每条只能回滚一次）。 */
  function revert(id) {
    const entry = get(id);
    if (entry === null || entry.state === APPROVAL_PENDING || entry.revertible !== true) return null;
    entry.state = APPROVAL_PENDING;
    entry.settledAt = null;
    entry.settledBy = null;
    entry.revertible = false;
    if (entry.refKey !== '') byRef.set(entry.refKey, entry.id);
    return entry;
  }

  /** 会话失效：挂起的审批不再有意义，统一作废。 */
  function markOutdated(id) {
    const entry = get(id);
    if (entry === null || entry.state !== APPROVAL_PENDING) return null;
    settle(entry, APPROVAL_OUTDATED, { source: 'session' });
    return entry;
  }

  function pendingOf(sessionKey) {
    const key = normKey(sessionKey);
    return [...entries.values()].filter((e) => e.key === key && e.state === APPROVAL_PENDING).sort((a, b) => a.id - b.id);
  }

  /** 会话重置：把该会话的挂起项全部作废并返回，供调用方回执。 */
  function forgetSession(sessionId) {
    toolCalls.delete(sessionId);
    const dropped = [];
    for (const entry of entries.values()) {
      if (entry.sessionId !== sessionId || entry.state !== APPROVAL_PENDING) continue;
      settle(entry, APPROVAL_CANCELLED, { source: 'session' });
      dropped.push(entry);
    }
    return dropped;
  }

  /** 连接断开：该连接上所有挂起请求都已经不可达，统一收敛为 cancelled。 */
  function cancelByRefPrefix(prefix) {
    const dropped = [];
    for (const entry of entries.values()) {
      if (entry.state !== APPROVAL_PENDING || !entry.refKey.startsWith(prefix)) continue;
      settle(entry, APPROVAL_CANCELLED, { source: 'disconnect' });
      dropped.push(entry);
    }
    return dropped;
  }

  function list({ sessionKey, state } = {}) {
    const key = sessionKey === undefined ? null : normKey(sessionKey);
    return [...entries.values()]
      .filter((e) => (key === null || e.key === key) && (state === undefined || e.state === state))
      .sort((a, b) => a.id - b.id);
  }

  /** 进程退出：不作废状态、只回收定时器与引用，返回值仅供审计。 */
  function drain() {
    const all = [...entries.values()];
    for (const entry of all) { if (entry.timer !== null) { clearTimeout(entry.timer); entry.timer = null; } }
    return all;
  }

  return {
    open,
    get,
    decide,
    resolveExternal,
    revert,
    markOutdated,
    settleExpired: (id) => {
      const entry = get(id);
      if (entry === null || entry.state !== APPROVAL_PENDING) return null;
      settle(entry, APPROVAL_EXPIRED, { source: 'expire' });
      void Promise.resolve(onExpire?.(entry)).catch(() => {});
      return entry;
    },
    pendingOf,
    forgetSession,
    cancelByRefPrefix,
    list,
    drain,
    noteToolCall,
    lookupToolCall,
    get lastId() { return seq; },
  };
}
