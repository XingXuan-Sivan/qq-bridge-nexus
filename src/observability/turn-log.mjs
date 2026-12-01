// 回合台账：一次投递一行，记下「这一轮从投递到收尾」的全过程。
//
// 与另外两本账的分工（三者按 id 互相串得起来，不重复记同一件事）：
//   · token-usage.jsonl：按模型 step 记用量，行里带 turnId 指回本账；
//   · scheduling.jsonl：按叫醒决策记「为什么叫、等了多久」；
//   · 本账：按回合记「叫醒之后发生了什么」——结束信号从哪来、用了多少步、调了几次工具。
//
// 结束信号三级收敛里的「谁收的尾」靠 `via` 区分（见 docs/spec/MESSAGE_LINK.md §5.3）：
// 显式终态（`/api/turn/finish`）/ 平台 turn-end / 租约超时 / 被下一次投递顶掉。

import fs from 'node:fs';
import path from 'node:path';

/** 单个台账文件的上限，超过就轮转到 `<file>.1`（只留一份旧文件）。 */
export const TURN_LOG_MAX_BYTES = 8 * 1024 * 1024;
/** 未收尾的回合最多记这么久；超过按超时结账，防止进程长期运行后无穷堆积。 */
export const TURN_OPEN_TIMEOUT_MS = 15 * 60 * 1000;

const VIA_VALUES = new Set(['turn/end', 'explicit', 'lease', 'superseded']);

/**
 * @param {{
 *   file: string,
 *   now?: () => number,
 *   maxBytes?: number,
 *   openTimeoutMs?: number,
 *   onError?: (error: Error) => void,
 * }} opts
 */
export function createTurnLog({
  file,
  now = () => Date.now(),
  maxBytes = TURN_LOG_MAX_BYTES,
  openTimeoutMs = TURN_OPEN_TIMEOUT_MS,
  onError = () => {},
} = {}) {
  const previous = `${file}.1`;
  /** sessionId → 未收尾的回合 */
  const open = new Map();
  let local = 0;

  function rotate() {
    let size = 0;
    try { size = fs.statSync(file).size; } catch (error) { if (error?.code !== 'ENOENT') onError(error); return; }
    if (size < maxBytes) return;
    try { fs.rmSync(previous, { force: true }); } catch (error) { if (error?.code !== 'ENOENT') onError(error); }
    try { fs.renameSync(file, previous); } catch (error) { onError(error); }
  }

  function append(row) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      rotate();
      fs.appendFileSync(file, `${JSON.stringify(row)}\n`, { encoding: 'utf8', mode: 0o600 });
    } catch (error) {
      onError(error);
    }
    return row;
  }

  function settle(record, { terminal, via, endedAt, runExchanges, runEndReason }) {
    const row = {
      turnId: record.turnId,
      key: record.key,
      sessionId: record.sessionId,
      reason: record.reason ?? '',
      tier: record.tier ?? '',
      startedAt: record.startedAt,
      endedAt,
      terminal,
      via: VIA_VALUES.has(via) ? via : 'turn/end',
      steps: record.steps,
      toolCalls: record.toolCalls,
      promptChars: record.promptChars,
      // 这一段连续在场：段号、这是第几次交接、这一轮是不是续段、段为什么结束。
      runId: record.runId || 0,
      runExchanges: Number.isFinite(Number(runExchanges)) ? Number(runExchanges) : (record.runExchanges || 0),
      continuity: record.continuity === true,
      runEndReason: typeof runEndReason === 'string' ? runEndReason : '',
    };
    return append(row);
  }

  function sweep(at = now()) {
    for (const [sessionId, record] of open) {
      if (at - record.startedAt < openTimeoutMs) continue;
      open.delete(sessionId);
      settle(record, { terminal: 'timeout', via: 'lease', endedAt: at });
    }
  }

  /**
   * 开一个回合。同一会话已有未收尾的回合时先按 `unknown` 结掉 —— 那是上一轮的
   * turn-end 丢了（重连快照没带上），不结掉就会把两轮的步数算在一起。
   */
  function start({ key, sessionId, reason, tier, promptChars, runId, runExchanges, continuity }) {
    if (!sessionId || !key) return null;
    const at = now();
    sweep(at);
    const prev = open.get(sessionId);
    if (prev) {
      open.delete(sessionId);
      settle(prev, { terminal: 'unknown', via: 'superseded', endedAt: at });
    }
    local += 1;
    const record = {
      turnId: `${at.toString(36)}-${local.toString(36)}`,
      key,
      sessionId,
      reason: typeof reason === 'string' ? reason : '',
      tier: typeof tier === 'string' ? tier : '',
      startedAt: at,
      steps: 0,
      toolCalls: 0,
      promptChars: Number(promptChars) || 0,
      runId: Math.max(0, Math.trunc(Number(runId) || 0)),
      runExchanges: Math.max(0, Math.trunc(Number(runExchanges) || 0)),
      continuity: continuity === true,
    };
    open.set(sessionId, record);
    return record.turnId;
  }

  function noteStep(sessionId) {
    const record = open.get(sessionId);
    if (record) record.steps += 1;
  }

  function noteToolCall(sessionId) {
    const record = open.get(sessionId);
    if (record) record.toolCalls += 1;
  }

  function finish(sessionId, { terminal = 'unknown', via = 'turn/end', runExchanges, runEndReason } = {}) {
    const record = open.get(sessionId);
    if (!record) return null;
    open.delete(sessionId);
    return settle(record, { terminal, via, endedAt: now(), runExchanges, runEndReason });
  }

  function turnIdOf(sessionId) {
    return open.get(sessionId)?.turnId ?? null;
  }

  function size() {
    return open.size;
  }

  return { start, finish, noteStep, noteToolCall, turnIdOf, sweep, size };
}
