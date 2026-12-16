import { describeAgentError } from './agent-errors.mjs';

// 受理回执和事件流可交错，提交前先登记。仅有匹配的回合终态能结束验证。
export function createModelDispatch({ health, route, prompt, onError, now = Date.now }) {
  const pending = new Map();
  const seen = new Set();
  const blocked = { ok: false, error: { code: 'MODEL_PAUSED', message: '模型服务等待自动恢复' } };
  function remove(sid, item, reason) {
    const list = pending.get(sid);
    if (!list?.includes(item)) return;
    list.splice(list.indexOf(item), 1);
    if (!list.length) pending.delete(sid);
    const incidentId = health.finish(item.ticket, reason);
    if (reason?.kind === 'error') onError(item.ticket.key, describeAgentError(reason.error), incidentId);
  }
  function observe(sid, event, snapshot = false) {
    const token = event.turn == null ? null : JSON.stringify([sid, event.turn]);
    if (token && seen.has(token)) return;
    if (token && event.kind === 'turn-end' && !snapshot) {
      seen.add(token);
      if (seen.size > 4096) seen.delete(seen.values().next().value);
    }
    const list = pending.get(sid);
    if (!list) return;
    const bound = event.turn == null ? null : list.find(i => i.turn === event.turn);
    if (event.kind === 'turn-start' && !bound) {
      const item = list.find(i => i.turn == null);
      if (item) item.turn = event.turn;
    }
    if (event.kind !== 'turn-end') return;
    const item = bound ?? (!snapshot && (event.turn == null || list[0].turn == null) ? list[0] : null);
    if (item) remove(sid, item, event.reason);
  }
  const cleanup = setInterval(() => {
    for (const [sid, list] of pending) for (const item of [...list]) {
      if (now() - item.at >= 15 * 60000) remove(sid, item);
    }
  }, 60000);
  cleanup.unref();
  async function submit(sid, content, { key, direct, injection } = {}) {
    const ticket = health.begin(route(key), { key, direct, injection });
    if (!ticket) return blocked;
    const item = { ticket, at: now() };
    const list = pending.get(sid) ?? [];
    list.push(item);
    pending.set(sid, list);
    try {
      const accepted = await prompt(sid, { content });
      if (!accepted?.ok) remove(sid, item, { kind: 'error', error: accepted?.error });
      else if (injection || accepted.isCommand) remove(sid, item);
      return accepted;
    } catch (error) {
      remove(sid, item, { kind: 'error', error });
      throw error;
    }
  }
  return { submit, observe, close() { clearInterval(cleanup); health.close(); } };
}
