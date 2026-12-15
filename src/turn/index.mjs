/**
 * 回合契约：一个会话在同一时刻只有一个回合，回合必须有明确去向。
 *
 * 模型不再「在回合里挂着等消息」。它只有三种收尾方式：
 *   replied  —— 说了话（由发送自动补齐，不必显式声明）
 *   silent   —— 看过了，决定不说
 *   deferred —— 现在不说，但要在某个时刻被重新叫起来
 * 只依据回合事件或会话生命周期收尾，耗时和沉默都不代表任务结束。
 */

export const TURN_TERMINALS = Object.freeze(['replied', 'silent', 'deferred', 'failed', 'timeout', 'unknown']);

export const TURN_SETTLED_TERMINALS = Object.freeze(['replied', 'silent', 'deferred']);

/** 延后唤醒的窗口：秒级空转没有意义，太远的承诺也不该被当真。 */
export const DEFERRED_MIN_MS = 60_000;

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

/**
 * @param {object} options
 * @param {() => number} [options.now]
 * @param {number} [options.deferredMaxMs]
 * @param {(turn: object) => void} [options.onSettle] 回合结账回调（把去向告诉调用方）
 * @param {(error: unknown) => void} [options.onError]
 */
export function createTurns({
  now = () => Date.now(),
  deferredMaxMs = DEFERRED_MAX_MS,
  onSettle = null,
  onError = null,
} = {}) {
  /** key -> 在途回合 */
  const active = new Map();
  const waited = new WeakSet();
  // 等待资格绑定回合对象，重开同一个会话也不会复用旧额度。
  function reserveWait(key) {
    const turn = active.get(key);
    if (!turn || waited.has(turn)) return false;
    waited.add(turn);
    return true;
  }

  function report(error) {
    if (typeof onError === 'function') {
      try {
        onError(error);
      } catch {
        // 观测回调自己失败不能影响回合收敛。
      }
    }
  }

  function settle(key, { terminal, via, readThroughSeq = null, deferred = null, leave = false } = {}) {
    const turn = active.get(key);
    if (!turn) return null;
    active.delete(key);
    const record = {
      key,
      sessionId: turn.sessionId,
      grantId: turn.grantId,
      reason: turn.reason,
      tier: turn.tier,
      terminal: terminalOf(terminal),
      via,
      ...(leave ? { leave: true } : {}),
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

  /**
   * 开账。同一会话若还有未结账的回合，先把它按「去向不明」结掉：宁可承认上一个回合没交代清楚，
   * 也不能让两个回合同时改同一份状态。
   */
  function open(key, { sessionId = null, reason = '', tier = '', agentTurn = null, grantId = null } = {}) {
    if (!key) return null;
    if (active.has(key)) settle(key, { terminal: 'unknown', via: 'superseded' });
    const openedAt = now();
    const turn = {
      key,
      sessionId,
      reason,
      tier,
      openedAt,
      lastActivityAt: openedAt,
      agentTurn,
      grantId,
    };
    active.set(key, turn);
    return turn;
  }

  // 受理和执行体开始事件分属两条链路。已绑定的回合不能被迟到的旧编号替换。
  function bind(key, sessionId, agentTurn) {
    const turn = active.get(key);
    if (!turn || turn.sessionId !== sessionId || agentTurn == null) return false;
    turn.agentTurn ??= agentTurn;
    return turn.agentTurn === agentTurn;
  }

  function touch(key) {
    const turn = active.get(key);
    if (!turn) return false;
    turn.lastActivityAt = now();
    return true;
  }

  /**
   * 模型显式收尾。`until` 写得能解释才记成延后，否则按「说不清」处理：
   * 收尾本身仍然生效，但不给它开一个远期唤醒。
   */
  function finish(key, { terminal = 'silent', readThroughSeq = null, until = null, onEvent = null, leave = false } = {}) {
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
    return settle(key, { terminal: TURN_SETTLED_TERMINALS.includes(wanted) ? wanted : 'silent', via: 'explicit', readThroughSeq, leave });
  }

  /** 收到 turn/end：模型这一轮已经结束了，按「说了话」收尾（真正说没说话由调用方判定）。 */
  function settleByEvent(key, { terminal = 'replied', readThroughSeq = null } = {}) {
    return settle(key, { terminal, via: 'turn/end', readThroughSeq });
  }

  function get(key) {
    const turn = active.get(key);
    if (!turn) return null;
    return { ...turn };
  }

  function dispose() {
    for (const key of [...active.keys()]) {
      settle(key, { terminal: 'unknown', via: 'shutdown' });
    }
  }

  // 即使同一毫秒内收尾再打开，也能判定异步操作是否仍属于原回合。
  function currentCheck(key) {
    const turn = active.get(key);
    return () => Boolean(turn && active.get(key) === turn);
  }

  return { currentCheck, reserveWait, open, bind, touch, finish, settleByEvent, settle, get, dispose, activeCount: () => active.size };
}
