// 用户平台的「运行事实」：会话数、近 7 天活跃会话、最近一次入站。
//
// 输入是运行时的会话表（`Map<key, state>`），不是磁盘上的会话档案：
//   档案回答「桥接记得哪些会话」，这里要回答「此刻在管哪些会话」。
// 与具体平台无关：平台维度从会话 key 解析，不写死 QQ。

import { parseKey } from '../session/key.mjs';

export const PLATFORM_ACTIVITY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * @param {Iterable<[string, {lastIncomingAt?: number}>} conversations
 * @param {{ now?: number, windowMs?: number }} [options]
 * @returns {Record<string, { sessions: number, activeSessions: number, lastActivityAt: number|null }>}
 */
export function summarizePlatformActivity(conversations, { now = Date.now(), windowMs = PLATFORM_ACTIVITY_WINDOW_MS } = {}) {
  const out = {};
  if (!conversations || typeof conversations[Symbol.iterator] !== 'function') return out;
  for (const [rawKey, state] of conversations) {
    const parsed = parseKey(rawKey);
    if (!parsed) continue;
    const bucket = out[parsed.platform] ?? { sessions: 0, activeSessions: 0, lastActivityAt: null };
    bucket.sessions += 1;
    const lastAt = Number(state?.lastIncomingAt) || 0;
    if (lastAt > 0) {
      if (now - lastAt <= windowMs) bucket.activeSessions += 1;
      if (!bucket.lastActivityAt || lastAt > bucket.lastActivityAt) bucket.lastActivityAt = lastAt;
    }
    out[parsed.platform] = bucket;
  }
  return out;
}
