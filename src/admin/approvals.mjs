// 审批总线：系统里所有「等一个人点头」的请求都走这一条记录、一个状态机、一个决定槽。
//
// 职责边界：本模块只做「登记 / 决定 / 收敛」，不解析人话、不发送消息、不碰 agent 传输。
// 请求有三个来源，但都落在同一张表里：
//   - agent 侧（工具调用、权限请求）：`open()`，type 为 'agent-operation'
//   - 系统自身与平台（好友申请、入群邀请）：`request()`，type 为 'system-request'
//   - 将来的扩展：同样走 `request()`，类型由 approval-types.mjs 注册
// 决定来自四个方向，全都要经过 decide/resolveExternal，因此重复决定必然是幂等的：
//   - QQ 私聊回复（适配层把人话翻成 { decision, ids } 后交给桥接）
//   - 控制台按钮（POST /api/approvals/:id/decide）
//   - 执行体自行结算（用户在 agent 应用里点同意 → 网关发 cancel 帧 → resolveExternal）
//   - 超时（按类型的 timeout 语义结算）

import { parseKey } from '../session/key.mjs';
import { approvalTypeOf } from './approval-types.mjs';
import { answered } from './question-reply.mjs';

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
 * @param {number|(()=>number)} opts.timeoutMs          默认超时毫秒数（条目可用 timeoutMs 覆盖；
 *                                                     传函数则每次登记时现取，配置改动即时生效）
 * @param {(entry:object)=>unknown} [opts.onExpire]   超时后的额外处理（桥接用于审计）
 * @param {(entry:object, state:string)=>unknown} [opts.onSettle] 任何终态收敛后的统一钩子
 *                                                     （桥接在这里落记录、广播、回调平台动作）
 * @param {() => number} [opts.now]
 * @param {number} [opts.startId]                     从持久化序号继续，编号跨重启不复用
 * @param {(seq:number)=>void} [opts.onAdvance]       编号前进后回调（桥接负责落盘）
 * @param {number} [opts.maxPerKey]                   同一会话最多同时挂起几条
 * @param {number} [opts.keepRecords]                 内存里最多保留多少条终态记录
 */
export function createApprovalBus({
  timeoutMs = 5 * 60 * 1000,
  onExpire,
  onSettle,
  now = Date.now,
  startId = 0,
  onAdvance,
  maxPerKey = 10,
  keepRecords = 200,
} = {}) {
  let seq = Number.isSafeInteger(startId) && startId > 0 ? startId : 0;
  const entries = new Map(); // id -> entry（挂起 + 最近 keepRecords 条终态）
  const byRef = new Map(); // refKey -> id
  const toolCalls = new Map(); // sessionId -> Map<callId, { name, args, at }>

  function defaultTimeoutMs() {
    const value = typeof timeoutMs === 'function' ? timeoutMs() : timeoutMs;
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : 5 * 60 * 1000;
  }

  function normKey(raw) {
    const parsed = parseKey(String(raw ?? ''));
    return parsed ? parsed.key : raw;
  }

  let callSeq = 0;

  function noteToolCall(sessionId, callId, name, args) {
    if (!sessionId || callId === null || callId === undefined) return;
    let m = toolCalls.get(sessionId);
    if (!m) { m = new Map(); toolCalls.set(sessionId, m); }
    callSeq += 1;
    m.set(String(callId), { callId: String(callId), name: String(name ?? ''), args, at: now(), seq: callSeq });
    if (m.size > 200) m.delete(m.keys().next().value);
  }

  function lookupToolCall(sessionId, callId) {
    if (!sessionId || callId === null || callId === undefined) return undefined;
    return toolCalls.get(sessionId)?.get(String(callId));
  }

  /**
   * 最近一次工具调用：审批帧只带工具名、没带 callId 时用它补上参数。
   * 平台事件里工具调用通常先于审批请求到达（同一批帧内 1–3ms），所以「同名 + 最近」是稳的；
   * 找不到就照旧按「参数未知」处理，绝不编造。
   */
  function latestToolCall(sessionId, name) {
    const m = sessionId ? toolCalls.get(sessionId) : undefined;
    if (!m) return undefined;
    let best;
    for (const call of m.values()) {
      if (name && call.name !== String(name)) continue;
      if (!best || call.seq > best.seq) best = call;
    }
    return best;
  }

  function argsText(args) {
    try {
      return JSON.stringify(args) ?? '';
    } catch {
      return '';
    }
  }

  /** 提问单：只保留展示与作答需要的字段，不让执行体的额外结构漏进记录。 */
  function normalizeQuestions(questions) {
    if (!Array.isArray(questions)) return null;
    return questions.map((q) => ({
      id: String(q?.id ?? ''),
      question: String(q?.question ?? ''),
      options: Array.isArray(q?.options)
        ? q.options.map((o) => ({ label: String(o?.label ?? '') }))
        : [],
    }));
  }

  function stopTimer(entry) {
    if (entry.timer !== null) { clearTimeout(entry.timer); entry.timer = null; }
  }

  function armTimer(entry, ms) {
    stopTimer(entry);
    entry.expiresAt = now() + ms;
    entry.timer = setTimeout(() => onTimeout(entry), ms);
    entry.timer.unref?.();
  }

  /** 超时：类型决定「替人拒绝」还是「只标记失效」。 */
  function onTimeout(entry) {
    if (entry.state !== APPROVAL_PENDING || entries.get(entry.id) !== entry) return;
    const spec = approvalTypeOf(entry.type);
    // 提问的草稿随超时一起作废：半份答案没有意义，执行体要的是「没人答」或完整答案。
    if (entry.type === 'question') entry.answers = [];
    if (spec.timeout === 'expire') {
      settle(entry, APPROVAL_EXPIRED, { by: { kind: 'timeout' }, source: 'expire' });
    } else {
      settle(entry, APPROVAL_DENIED, { by: { kind: 'timeout' }, decision: 'deny', source: 'expire' });
    }
    void Promise.resolve(onExpire?.(entry)).catch(() => {});
  }

  /** 终态收敛的唯一出口：写 settledBy、摘引用、清定时器，并通知桥接。 */
  function settle(entry, state, { by = null, decision = null, source = '' } = {}) {
    if (entry.state !== APPROVAL_PENDING) return entry;
    stopTimer(entry);
    entry.state = state;
    entry.settledAt = now();
    entry.settledBy = { by, decision, source, at: entry.settledAt };
    entry.revertible = source !== 'expire';
    if (entry.refKey !== '') byRef.delete(entry.refKey);
    trim();
    // 放到下一个宏任务：让调用方（decideApproval）先跑完「回执执行体 → 失败则 revert」，
    // 回滚过的条目在 onSettle 里会看到 state 仍是 pending，于是既不记录也不广播。
    const t = setTimeout(() => {
      if (entry.state === APPROVAL_PENDING) return;
      void Promise.resolve(onSettle?.(entry, state)).catch(() => {});
    }, 0);
    t.unref?.();
    return entry;
  }

  /** 只保留最近 keepRecords 条终态；更早的已经在记录文件里，进程内不再需要。 */
  function trim() {
    const terminal = [...entries.values()].filter((e) => e.state !== APPROVAL_PENDING).sort((a, b) => a.id - b.id);
    while (terminal.length > keepRecords) {
      const old = terminal.shift();
      entries.delete(old.id);
    }
  }

  /**
   * 登记一次审批。同一个引用重复登记返回原条目（事件流重连会重放同一条请求）。
   * @returns {{ entry:object, duplicate:boolean }}
   */
  function open({
    sessionKey, sessionId, ref, requestId,
    toolName, callId, reason, displayReason, args,
    type = 'agent-operation', origin = 'agent', platform = null, account = null,
    title = '', detail = '', questions = null, answers = null, respond = null, timeoutMs: ownTimeoutMs = null,
  } = {}) {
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
      settle(evicted, APPROVAL_CANCELLED, { by: { kind: 'system' }, source: 'evicted' });
    }
    seq += 1;
    try { onAdvance?.(seq); } catch { /* 落盘失败不该阻断审批 */ }
    let call = lookupToolCall(sessionId, callId);
    let boundCallId = callId;
    if (call === undefined && (callId === null || callId === undefined || String(callId) === '')) {
      call = latestToolCall(sessionId, toolName);
      if (call !== undefined) boundCallId = call.callId;
    }
    // 详情优先用调用方给的说明；没有就用参数原文——记录要能回答「当时到底批准了什么」。
    const sourceArgs = args !== undefined ? args : call?.args;
    const detailText = String(detail ?? '').trim() || (sourceArgs !== undefined ? argsText(sourceArgs) : '');
    const entry = {
      id: seq,
      key,
      type: String(type),
      origin: String(origin),
      platform: platform ?? null,
      account: account ?? null,
      sessionId,
      ref,
      refKey,
      requestId: requestId ?? null,
      toolName: String(toolName ?? call?.name ?? ''),
      callId: boundCallId === null || boundCallId === undefined || String(boundCallId) === '' ? null : String(boundCallId),
      title: String(title ?? ''),
      detail: detailText,
      questions: normalizeQuestions(questions),
      answers: Array.isArray(answers)
        ? answers.map((a) => ({
          id: String(a?.id ?? ''),
          selected: Array.isArray(a?.selected) ? a.selected.map((s) => String(s)) : [],
          custom: String(a?.custom ?? ''),
        }))
        : [],
      args: args ?? (call ? call.args : undefined),
      argsKnown: call !== undefined || args !== undefined,
      reason: String(reason ?? ''),
      displayReason: displayReason ?? null,
      state: APPROVAL_PENDING,
      createdAt: now(),
      expiresAt: now() + defaultTimeoutMs(),
      settledAt: null,
      settledBy: null,
      revertible: false,
      respond: typeof respond === 'function' ? respond : null,
      timer: null,
    };
    const ttl = Number(ownTimeoutMs) > 0 ? Number(ownTimeoutMs) : defaultTimeoutMs();
    entries.set(entry.id, entry);
    if (refKey !== '') byRef.set(refKey, entry.id);
    armTimer(entry, ttl);
    return { entry, duplicate: false };
  }

  /**
   * 系统/平台发起的请求（好友申请、入群邀请等）。与工具审批共用条目与状态机，
   * 区别只在类型：超时只标记失效，且决定后由 `respond` 回调发起方。
   */
  function request(opts = {}) {
    return open({ type: 'system-request', origin: opts.origin ?? 'platform', ...opts }).entry;
  }

  /** 编号 → 条目（含终态记录）。 */
  function get(id) {
    return entries.get(Number(id)) ?? null;
  }

  /**
   * 做出决定。只有 pending 能被决定，其余状态一律 `already-settled` 并带回当前状态。
   * @returns {{ ok:boolean, state:string, entry:object|null }}
   */
  function decide(id, { decision, by = null, source = '' } = {}) {
    const entry = get(id);
    if (entry === null) return { ok: false, state: 'missing', entry: null };
    const target = DECISION_STATE[decision];
    if (target === undefined) return { ok: false, state: 'invalid-decision', entry };
    if (entry.state !== APPROVAL_PENDING) return { ok: false, state: 'already-settled', entry };
    settle(entry, target, { by, decision, source });
    return { ok: true, state: target, entry };
  }

  /**
   * 回答一条提问：把这一条并进 `entry.answers` 草稿。
   * 只有全部问题都有答案才收敛（allowed + 完整 answers），否则条目仍是 pending，
   * 执行体拿不到半份答案。`by` 是「谁答的」，进 settledBy。
   * @returns {{ ok:boolean, state:string, complete:boolean, missing:string[], entry:object|null }}
   */
  function answer(id, incoming = [], { by = null, source = 'qq' } = {}) {
    const entry = get(id);
    if (entry === null) return { ok: false, state: 'missing', complete: false, missing: [], entry: null };
    if (entry.type !== 'question') return { ok: false, state: 'not-question', complete: false, missing: [], entry };
    if (entry.state !== APPROVAL_PENDING) {
      return { ok: false, state: 'already-settled', complete: false, missing: [], entry };
    }
    const questions = entry.questions ?? [];
    const next = entry.answers.map((a) => ({ ...a }));
    for (const item of Array.isArray(incoming) ? incoming : []) {
      const qid = String(item?.id ?? '');
      if (!questions.some((q) => q.id === qid)) continue;
      const custom = String(item?.custom ?? '').trim();
      const selected = custom === ''
        ? (Array.isArray(item?.selected) ? item.selected.map((s) => String(s)) : [])
        : [];
      const value = { id: qid, selected, custom };
      const at = next.findIndex((a) => a.id === qid);
      if (at >= 0) next[at] = value; else next.push(value);
    }
    entry.answers = next;
    const missing = questions.filter((q) => !answered(next.find((a) => a.id === q.id))).map((q) => q.id);
    if (missing.length > 0) return { ok: true, state: APPROVAL_PENDING, complete: false, missing, entry };
    settle(entry, APPROVAL_ALLOWED, { by, decision: 'answer', source });
    return { ok: true, state: APPROVAL_ALLOWED, complete: true, missing: [], entry };
  }

  /**
   * 执行体自己结算了这次审批（网关发来取消帧，或适配器读到终态）。
   * 同样幂等：已经不是 pending 就保持原状态，不覆盖先到者的结论。
   */
  function resolveExternal(id, outcome = 'cancelled', { by = { kind: 'execution-body' } } = {}) {
    const entry = get(id);
    if (entry === null) return { ok: false, state: 'missing', entry: null };
    const target = OUTCOME_STATE[outcome];
    if (target === undefined) return { ok: false, state: 'invalid-outcome', entry };
    if (entry.state !== APPROVAL_PENDING) return { ok: false, state: 'already-settled', entry };
    settle(entry, target, { by, decision: outcome, source: 'execution-body' });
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
    armTimer(entry, defaultTimeoutMs());
    return entry;
  }

  /** 会话失效：挂起的审批不再有意义，统一作废。 */
  function markOutdated(id) {
    const entry = get(id);
    if (entry === null || entry.state !== APPROVAL_PENDING) return null;
    settle(entry, APPROVAL_OUTDATED, { by: { kind: 'system' }, source: 'session' });
    return entry;
  }

  /** 会话内挂起的条目（`canDecide` 由调用方判：谁能批不归总线管）。 */
  function pendingOf(sessionKey) {
    const key = normKey(sessionKey);
    return [...entries.values()].filter((e) => e.key === key && e.state === APPROVAL_PENDING).sort((a, b) => a.id - b.id);
  }

  /** 全部挂起条目（跨会话），供决定者按自己可见的范围筛选。 */
  function pendingAll() {
    return [...entries.values()].filter((e) => e.state === APPROVAL_PENDING).sort((a, b) => a.id - b.id);
  }

  /** 会话重置：把该会话的挂起项全部作废并返回，供调用方回执。 */
  function forgetSession(sessionId) {
    toolCalls.delete(sessionId);
    const dropped = [];
    for (const entry of entries.values()) {
      if (entry.sessionId !== sessionId || entry.state !== APPROVAL_PENDING) continue;
      settle(entry, APPROVAL_CANCELLED, { by: { kind: 'system' }, source: 'session' });
      dropped.push(entry);
    }
    return dropped;
  }

  /** 连接断开：该连接上所有挂起请求都已经不可达，统一收敛为 cancelled。 */
  function cancelByRefPrefix(prefix) {
    const dropped = [];
    for (const entry of entries.values()) {
      if (entry.state !== APPROVAL_PENDING || !entry.refKey.startsWith(prefix)) continue;
      settle(entry, APPROVAL_CANCELLED, { by: { kind: 'system' }, source: 'disconnect' });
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

  /** 已处理记录：按时间倒序，供控制台列表。 */
  function history(limit = 50) {
    const n = Math.max(1, Math.min(500, Number(limit) || 50));
    return [...entries.values()]
      .filter((e) => e.state !== APPROVAL_PENDING)
      .sort((a, b) => b.id - a.id)
      .slice(0, n);
  }

  /** 清空终态记录（内存）。挂起项不动：它们还挂着别人的调用。 */
  function clearHistory() {
    let removed = 0;
    for (const entry of [...entries.values()]) {
      if (entry.state === APPROVAL_PENDING) continue;
      entries.delete(entry.id);
      removed += 1;
    }
    return removed;
  }

  /** 启动时载入记录文件里的终态条目，让「通过 #17」对已处理条目能回「已处理」。 */
  function loadHistory(records = []) {
    let loaded = 0;
    for (const r of records) {
      const id = Number(r?.id);
      if (!Number.isSafeInteger(id) || id <= 0 || entries.has(id)) continue;
      if (id > seq) seq = id;
      entries.set(id, {
        id,
        key: String(r.key ?? ''),
        type: String(r.type ?? 'agent-operation'),
        origin: String(r.origin ?? ''),
        platform: r.platform ?? null,
        account: r.account ?? null,
        sessionId: r.sessionId ?? null,
        ref: null,
        refKey: '',
        requestId: null,
        toolName: String(r.toolName ?? ''),
        callId: null,
        title: String(r.title ?? ''),
        detail: String(r.detail ?? ''),
        questions: normalizeQuestions(r.questions),
        answers: Array.isArray(r.answers)
          ? r.answers.map((a) => ({
            id: String(a?.id ?? ''),
            selected: Array.isArray(a?.selected) ? a.selected.map((s) => String(s)) : [],
            custom: String(a?.custom ?? ''),
          }))
          : [],
        args: undefined,
        argsKnown: false,
        reason: '',
        displayReason: null,
        state: String(r.state ?? APPROVAL_DENIED),
        createdAt: Number(r.createdAt) || 0,
        expiresAt: Number(r.expiresAt) || 0,
        settledAt: Number(r.settledAt) || 0,
        settledBy: r.settledBy ?? null,
        revertible: false,
        respond: null,
        timer: null,
        fromHistory: true,
      });
      loaded += 1;
    }
    trim();
    return loaded;
  }

  /** 进程退出：不作废状态、只回收定时器与引用，返回值仅供审计。 */
  function drain() {
    const all = [...entries.values()];
    for (const entry of all) stopTimer(entry);
    return all;
  }

  return {
    open,
    request,
    get,
    decide,
    answer,
    resolveExternal,
    revert,
    markOutdated,
    settleExpired: (id) => {
      const entry = get(id);
      if (entry === null || entry.state !== APPROVAL_PENDING) return null;
      settle(entry, APPROVAL_EXPIRED, { by: { kind: 'timeout' }, source: 'expire' });
      void Promise.resolve(onExpire?.(entry)).catch(() => {});
      return entry;
    },
    pendingOf,
    pendingAll,
    forgetSession,
    cancelByRefPrefix,
    list,
    history,
    clearHistory,
    loadHistory,
    drain,
    noteToolCall,
    lookupToolCall,
    get lastId() { return seq; },
  };
}
