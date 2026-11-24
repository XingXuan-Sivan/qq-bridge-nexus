// 「叫 AI 来说」的定时任务到点时，交给目标会话的那段说明。
// 和管理员托付一样：任何原因的唤醒都会带上它（唤醒原因可能在合并窗口里被升级成「私聊」等），
// 在最终投递时才取走；过期（默认 30 分钟没投出去）就丢弃，不会隔很久再冒出来。

import { scheduledDirectText, scheduledPromptText } from '../runtime/prompt-texts/notices/identity.mjs';

export function createScheduledNoteStore({ now = Date.now, ttlMs = 30 * 60_000, maxPerKey = 5 } = {}) {
  const notes = new Map(); // key -> [{ taskId, name, instruction, whenText, expiresAt }]
  const alive = (key) => {
    const list = (notes.get(key) ?? []).filter((n) => n.expiresAt > now());
    if (list.length) notes.set(key, list); else notes.delete(key);
    return list;
  };
  return {
    add(key, note) {
      const list = alive(key).filter((n) => n.taskId !== note.taskId);
      list.push({ ...note, expiresAt: now() + ttlMs });
      notes.set(key, list.slice(-maxPerKey));
    },
    peek: (key) => alive(key),
    take(key) { const list = alive(key); notes.delete(key); return list; },
    size: () => notes.size,
  };
}

/** 注入唤醒提示词末尾的块（来自管理员的登记，不是群友消息）。 */
export function scheduledPromptBlock(items) {
  if (!items.length) return '';
  const lines = items.map((x) => `#${x.taskId}「${x.name}」（${x.whenText}）：${x.instruction}`);
  return scheduledPromptText(lines.join('\n'));
}

/** 非二代模式（聊天 / agent）直接投递的提示词。 */
export function scheduledDirectPrompt(note) {
  return scheduledDirectText({
    task: note.taskId,
    name: note.name,
    when: note.whenText,
    instruction: note.instruction,
  });
}
