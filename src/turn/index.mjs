/**
 * 回合契约：一个会话在同一时刻只有一个回合，回合必须有明确去向。
 *
 * 模型不再「在回合里挂着等消息」。它只有三种收尾方式：
 *   replied  —— 说了话（由发送自动补齐，不必显式声明）
 *   silent   —— 看过了，决定不说
 *   deferred —— 现在不说，但要在某个时刻被重新叫起来
 * 说不清去向的回合由这里兜底收敛：工具活动停止后仍不收尾、或超过总上限，
 * 就按超时结账，并如实记成 timeout/unknown，不假装它正常结束。
 *
 * 时间与定时器都由调用方注入，模块本身不碰全局时钟，测试才能一步一步推。
 */

export const TURN_TERMINALS = Object.freeze(['replied', 'silent', 'deferred', 'failed', 'timeout', 'unknown']);

export const TURN_SETTLED_TERMINALS = Object.freeze(['replied', 'silent', 'deferred']);

/** 工具活动停止多久算「模型已经不知道自己在干嘛」。 */
export const TURN_INACTIVITY_MS = 45_000;

/**
 * 有工具在飞的时候，静默窗口放宽到多久。
 *
 * 一条 `pwsh` 跑一百秒、一次大文件上传、一次慢查询都是正常的；用 45 秒去卡它，
 * 会把「工具还在跑」误判成「回合死了」，于是模型稍后交回来的去向会撞上「没有在途回合」。
 */
export const TURN_TOOL_INACTIVITY_MS = 120_000;

/** 单个回合的硬上限：超过就结账，避免一个回合挂死整条链路。 */
export const TURN_MAX_MS = 300_000;

/** 延后唤醒的上限：超过这个时间的 until 一律钳断，防止模型开出不合理的远期承诺。 */
export const DEFERRED_MAX_MS = 600_000;

/** `quiet:300s` / `quiet:5m` / `after:90s` 这类写法只描述「等多久」，不描述「等谁说什么」。 */
const UNTIL_RE = /^(?:quiet|after):\s*(\d+)\s*(ms|s|m)?$/i;

const UNIT_MS = { ms: 1, s: 1000, m: 60_000 };

/**
 * 把模型写的 `until` 解释成毫秒。写不清楚就返回 null —— 调用方据此把它当普通收尾，
 * 不猜模型想等多久。
 */
export function parseUntil(until, { maxMs = DEFERRED_MAX_MS } = {}) {
  if (typeof until === 'number' && Number.isFinite(until)) {
    return Math.min(Math.max(0, Math.round(until)), maxMs);
  }
  const text = String(until ?? '').trim();
  if (!text) return null;
  const match = UNTIL_RE.exec(text);
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) return null;
  const unit = (match[2] ?? 's').toLowerCase();
  return Math.min(value * (UNIT_MS[unit] ?? 1000), maxMs);
}

function terminalOf(value) {
  return TURN_TERMINALS.includes(value) ? value : 'unknown';
}

/** 配置项既可以是数字，也可以是「现取」的函数；取不到有效值就用兜底。 */
function resolveMs(value, fallback) {
  const raw = typeof value === 'function' ? Number(value()) : Number(value);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

/**
 * @param {object} options
 * @param {() => number} [options.now]
 * @param {Function} [options.setTimeout]
 * @param {Function} [options.clearTimeout]
 * @param {number} [options.inactivityMs]
 * @param {number | (() => number)} [options.maxMs] 单回合硬上限；给函数则每次开账现取（平台调度段可热改）
 * @param {number | (() => number)} [options.toolInactivityMs] 工具有动静的间隔上限；给函数则每次重排现取
 * @param {number} [options.deferredMaxMs]
 * @param {(turn: object) => void} [options.onSettle] 回合结账回调（把去向告诉调用方）
 * @param {(error: unknown) => void} [options.onError]
 */
export function createTurns({
  now = () => Date.now(),
  setTimeout: setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimeout: clearTimer = (handle) => clearTimeout(handle),
  inactivityMs = TURN_INACTIVITY_MS,
  toolInactivityMs = TURN_TOOL_INACTIVITY_MS,
  maxMs = TURN_MAX_MS,
  deferredMaxMs = DEFERRED_MAX_MS,
  onSettle = null,
  onError = null,
} = {}) {
  /** key -> 在途回合 */
  const active = new Map();

  function report(error) {
    if (typeof onError === 'function') {
      try {
        onError(error);
      } catch {
        // 观测回调自己失败不能影响回合收敛。
      }
    }
  }

  function disarm(turn) {
    if (turn.deadlineTimer) {
      clearTimer(turn.deadlineTimer);
      turn.deadlineTimer = null;
    }
    if (turn.inactivityTimer) {
      clearTimer(turn.inactivityTimer);
      turn.inactivityTimer = null;
    }
  }

  function settle(key, { terminal, via, readThroughSeq = null, deferred = null } = {}) {
    const turn = active.get(key);
    if (!turn) return null;
    disarm(turn);
    active.delete(key);
    const record = {
      key,
      sessionId: turn.sessionId,
      reason: turn.reason,
      tier: turn.tier,
      terminal: terminalOf(terminal),
      via,
      openedAt: turn.openedAt,
      endedAt: now(),
      steps: 0,
      readThroughSeq: Number.isFinite(readThroughSeq) ? readThroughSeq : null,
      deferred,
    };
    if (typeof onSettle === 'function') {
      try {
        onSettle(record);
      } catch (error) {
        report(error);
      }
    }
    return record;
  }

  function arm(turn) {
    turn.inactivityTimer = null;
    rearmInactivity(turn);
    const remaining = Math.max(1000, turn.deadlineAt - now());
    turn.deadlineTimer = setTimer(() => {
      settle(turn.key, { terminal: 'timeout', via: 'deadline' });
    }, remaining);
    turn.deadlineTimer?.unref?.();
  }

  /**
   * 开账。同一会话若还有未结账的回合，先把它按「去向不明」结掉：宁可承认上一个回合没交代清楚，
   * 也不能让两个回合同时改同一份状态。
   */
  function open(key, { sessionId = null, reason = '', tier = '' } = {}) {
    if (!key) return null;
    if (active.has(key)) settle(key, { terminal: 'unknown', via: 'superseded' });
    const openedAt = now();
    // 上限允许是函数：平台调度段的 `turn.maxMs` 可以在运行时改，下一次开账就要按新值算，
    // 不能等到重启进程才生效。
    const cap = typeof maxMs === 'function' ? Number(maxMs()) : Number(maxMs);
    const turn = {
      key,
      sessionId,
      reason,
      tier,
      openedAt,
      lastActivityAt: openedAt,
      deadlineAt: openedAt + Math.max(1000, Number.isFinite(cap) && cap > 0 ? cap : TURN_MAX_MS),
      toolPending: false,
      inactivityTimer: null,
      deadlineTimer: null,
    };
    active.set(key, turn);
    arm(turn);
    return turn;
  }

  /** 有工具在动：把「静默太久」的计时往后推，但硬上限不动。 */
  function rearmInactivity(turn) {
    if (turn.inactivityTimer) {
      clearTimer(turn.inactivityTimer);
      turn.inactivityTimer = null;
    }
    // 工具没回来的时候给更长的窗口：一条 `pwsh` / 大文件上传跑上两分钟是正常的，
    // 用 45 秒的静默窗口去卡它，等于把「工具还在跑」误判成「回合死了」。
    // 两个窗口都可以由平台调度段热改，所以每次重排现取。
    const base = turn.toolPending
      ? resolveMs(toolInactivityMs, TURN_TOOL_INACTIVITY_MS)
      : resolveMs(inactivityMs, TURN_INACTIVITY_MS);
    turn.inactivityTimer = setTimer(() => {
      settle(turn.key, { terminal: 'timeout', via: 'inactivity' });
    }, Math.max(1000, base));
    turn.inactivityTimer?.unref?.();
  }

  function touch(key) {
    const turn = active.get(key);
    if (!turn) return false;
    turn.lastActivityAt = now();
    rearmInactivity(turn);
    return true;
  }

  /**
   * 标记「这个回合手上有没有还没返回的工具」。
   *
   * 工具在飞的时候不换窗口，`touch` 会被随后的工具事件反复推后；
   * 这里只负责在「工具刚开始」和「工具刚结束」这两个时刻改窗口长度。
   */
  function setToolPending(key, pending) {
    const turn = active.get(key);
    if (!turn) return false;
    const next = pending === true;
    if (turn.toolPending === next) return true;
    turn.toolPending = next;
    turn.lastActivityAt = now();
    rearmInactivity(turn);
    return true;
  }

  /**
   * 模型显式收尾。`until` 写得能解释才记成延后，否则按「说不清」处理：
   * 收尾本身仍然生效，但不给它开一个远期唤醒。
   */
  function finish(key, { terminal = 'silent', readThroughSeq = null, until = null, onEvent = null } = {}) {
    const turn = active.get(key);
    if (!turn) return null;
    const wanted = terminalOf(terminal);
    if (wanted === 'deferred') {
      const ms = parseUntil(until, { maxMs: deferredMaxMs });
      if (ms === null) {
        return settle(key, { terminal: 'silent', via: 'explicit', readThroughSeq });
      }
      return settle(key, {
        terminal: 'deferred',
        via: 'explicit',
        readThroughSeq,
        deferred: { delayMs: ms, untilAt: now() + ms, onEvent: onEvent === 'directed' ? 'directed' : 'any' },
      });
    }
    return settle(key, { terminal: TURN_SETTLED_TERMINALS.includes(wanted) ? wanted : 'silent', via: 'explicit', readThroughSeq });
  }

  /** 收到 turn/end：模型这一轮已经结束了，按「说了话」收尾（真正说没说话由调用方判定）。 */
  function settleByEvent(key, { terminal = 'replied', readThroughSeq = null } = {}) {
    return settle(key, { terminal, via: 'turn/end', readThroughSeq });
  }

  function get(key) {
    const turn = active.get(key);
    if (!turn) return null;
    return { ...turn, inactivityTimer: undefined, deadlineTimer: undefined };
  }

  function sweep() {
    const at = now();
    const expired = [];
    for (const [key, turn] of active) {
      if (at - turn.openedAt >= maxMs) {
        const record = settle(key, { terminal: 'timeout', via: 'deadline' });
        if (record) expired.push(record);
      }
    }
    return expired;
  }

  function dispose() {
    for (const key of [...active.keys()]) {
      settle(key, { terminal: 'unknown', via: 'shutdown' });
    }
  }

  return { open, touch, setToolPending, finish, settleByEvent, settle, get, sweep, dispose, activeCount: () => active.size };
}
