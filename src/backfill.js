// 断线期间错过的 QQ 消息：连接恢复后用历史消息接口补收。
//
// 背景（实测）：Mac 合盖睡眠期间（18:51～19:27），群里有人 @ 了 AI 两次，NapCat 醒来后没有把这些消息
// 当作事件推给桥接，AI 也就一直不知道。OneBot 的 get_group_msg_history / get_friend_msg_history
// 能拉到这段时间的消息（字段和消息事件一样），所以连接恢复后由桥接补收一次。
//
// 怎么判断「断过」：NapCat / SnowLuma 每 30 秒发一次心跳。两次事件包之间隔了超过 gapMs（默认 2 分钟），
// 就认为中间断过；最后一次收到事件包的时间会定期写进 state/upstream-seen.json，桥接本身停过 / 睡过也能发现。
//
// 安全：补收的消息只当聊天内容记下，**不执行任何命令、审批、确认码、角色切换**（迟到的命令照样执行很危险）；
// 管理员私聊里补收到的命令只提醒管理员「没有执行，需要的话重发」。
// 太旧的（默认 6 小时以前）只记下不唤醒；只在二代仿真里补收（其它模式会逐条回复旧消息）。

import fs from 'node:fs';
import { atomicWriteJsonFile } from './lib/json-store.js';
import { backfillNoticeText } from './runtime/prompt-texts/notices/identity.mjs';

export const BACKFILL_DEFAULTS = Object.freeze({
  enabled: true,
  gapMs: 120_000,          // 两次事件包隔了这么久，就认为中间断过
  settleMs: 3_000,         // 等账号状态与连接趋稳后再拉历史
  maxAgeMinutes: 360,      // 比这更早的消息只记下，不唤醒 AI
  maxPerConversation: 50,  // 每个会话最多补几条
  lookbackMs: 60_000,      // 从断线前最后一个事件包再往前多看一点，防止边界上的消息漏掉（重复的按消息 ID 去掉）
});

/** 规范化用户侧平台的 `backfill` 选项（扁平视图下的 `options.backfill`）；非法值回到默认。 */
export function normalizeBackfillConfig(raw) {
  const c = raw && typeof raw === 'object' ? raw : {};
  const num = (v, min, max, d) => (Number.isFinite(Number(v)) && Number(v) >= min && Number(v) <= max ? Number(v) : d);
  return {
    enabled: c.enabled !== false,
    gapMs: Math.round(num(c.gapMs, 60_000, 3_600_000, BACKFILL_DEFAULTS.gapMs)),
    settleMs: Math.round(num(c.settleMs, 0, 120_000, BACKFILL_DEFAULTS.settleMs)),
    maxAgeMinutes: num(c.maxAgeMinutes, 5, 7 * 24 * 60, BACKFILL_DEFAULTS.maxAgeMinutes),
    maxPerConversation: Math.round(num(c.maxPerConversation, 1, 100, BACKFILL_DEFAULTS.maxPerConversation)),
    lookbackMs: Math.round(num(c.lookbackMs, 0, 600_000, BACKFILL_DEFAULTS.lookbackMs)),
  };
}

/**
 * 记最后一次收到事件包的时间，发现断档。
 * notePacket() 返回 { since, gapMs }（since = 断档前最后一个事件包的时间）或 null。
 * 时间每 60 秒最多落盘一次（state/upstream-seen.json），桥接重启后第一次收到事件包也能发现断档。
 */
export function createUpstreamGapTracker({ file, gapMs = BACKFILL_DEFAULTS.gapMs, now = Date.now, onError = () => {} } = {}) {
  let last = 0;
  let savedAt = 0;
  try { last = Number(JSON.parse(fs.readFileSync(file, 'utf8'))?.lastPacketAt) || 0; } catch (error) { if (error?.code !== 'ENOENT') onError(error); }
  const unavailable = new Set();
  let interrupted = last > 0; // 进程重启后第一包也要检查短暂断档
  function save(t) {
    try {
      atomicWriteJsonFile(file, { lastPacketAt: t });
      savedAt = t;
    } catch (error) { onError(error); }
  }
  function notePacket(threshold = gapMs) {
    if (unavailable.size) return null;
    const t = now();
    const prev = last;
    last = t;
    const gap = prev ? t - prev : 0;
    const recovered = interrupted && prev > 0 && t >= prev;
    interrupted = false;
    if (recovered || gap > threshold) { save(t); return { since: prev, gapMs: gap }; }
    if (t - savedAt >= 60_000) save(t);
    return null;
  }
  return {
    notePacket,
    noteLink(source, up) {
      if (up === false) {
        if (!unavailable.size) {
          if (!last) last = now();
          save(last);
          interrupted = true;
        }
        unavailable.add(source);
      } else if (up === true && unavailable.delete(source) && !unavailable.size) {
        return notePacket();
      }
      return null;
    },
    available: () => !unavailable.size,
    lastPacketAt: () => last,
  };
}

/** 最近处理过的消息 ID（按会话），用来给补收去重。有界。 */
export function createSeenMessageIds({ max = 500 } = {}) {
  const byKey = new Map();
  return {
    add(key, id) {
      if (id == null || id === '') return;
      let set = byKey.get(key);
      if (!set) { set = new Set(); byKey.set(key, set); }
      set.add(String(id));
      if (set.size > max) for (const old of set) { set.delete(old); if (set.size <= max) break; }
    },
    has: (key, id) => id != null && !!byKey.get(key)?.has(String(id)),
  };
}

/**
 * 补收时不能照常处理的消息：管理命令、审批回复。
 * 这些消息补收时一律不执行、也不交给 AI（迟到的批准确认照样执行很危险）。
 */
export function isCommandLike(text) {
  const t = String(text ?? '').trim();
  if (!t) return false;
  if (t.startsWith('/')) return true;
  if (/^\d{4,8}$/.test(t)) return true; // 审批编号 / 管理指令的裸数字回复
  if (/^#?\d{0,4}\s*(同意|批准|允许|拒绝|驳回|取消|确认|yes|no|y|n|ok)\s*[。.!！]?$/i.test(t)) return true;
  return false;
}

/** 消息纯文本（统一事件已由段拼出，不带引用原文），用来判断是不是命令。 */
export function plainTextOf(event) {
  const text = event?.message?.text;
  return typeof text === 'string' ? text : '';
}

/**
 * 从历史消息里挑出要补收的。
 * @param {object[]} events history.get 返回的统一事件（time 已是毫秒）
 * @param {{ key, since, now, selfId, seen, config }} opts
 * @returns {{ items: object[], skippedCommands: object[] }} items 按时间先后；每条带 ageMs / tooOld
 */
export function selectBackfill(events, { key, since, now = Date.now(), selfId, seen, config } = {}) {
  const c = normalizeBackfillConfig(config);
  const from = Number(since) - c.lookbackMs;
  const maxAgeMs = c.maxAgeMinutes * 60_000;
  const items = [];
  const skippedCommands = [];
  const uniq = new Set();
  for (const event of Array.isArray(events) ? events : []) {
    const t = Number(event?.time);
    if (event?.timeSource === 'host' || !Number.isFinite(t) || t <= 0 || t < from || t > now + 60_000) continue;
    const self = selfId ?? event?.self?.id;
    if (!self || !event?.sender?.id || String(event.sender.id) === String(self)) continue;
    if (event.self?.id && String(event.self.id) !== String(self)) continue;
    const id = event?.message?.id;
    if (id == null || !String(id).trim() || uniq.has(String(id)) || seen?.has(key, id)) continue;
    uniq.add(String(id));
    const ageMs = Math.max(0, now - t);
    const item = { event, timeMs: t, ageMs, tooOld: ageMs > maxAgeMs };
    if (isCommandLike(plainTextOf(event))) skippedCommands.push(item);
    else items.push(item);
  }
  items.sort((a, b) => a.timeMs - b.timeMs);
  return { items: items.slice(-c.maxPerConversation), skippedCommands };
}

/** 「约 37 分钟」「约 2 小时 5 分」。 */
export function describeDuration(ms) {
  const min = Math.max(1, Math.round(Number(ms) / 60_000));
  if (min < 60) return `约 ${min} 分钟`;
  const h = Math.floor(min / 60); const m = min % 60;
  return `约 ${h} 小时${m ? ` ${m} 分` : ''}`;
}

/** 给 AI 的唤醒提示：未读里有补收的消息。 */
export function backfillNoticeBlock({ gapMs, count, earliestAgeMs, directSeq, resumed }) {
  return backfillNoticeText({
    gap: describeDuration(gapMs),
    count,
    earliest: describeDuration(earliestAgeMs),
    directSeq, resumed,
  });
}
