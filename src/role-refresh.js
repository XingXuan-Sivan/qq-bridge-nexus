// 角色卡变更后让二代仿真会话重新读卡。
//
// 背景（用户反馈）：二代仿真的会话只在新建后的引导唤醒里调用一次 admin（op=get_prompt） 读完整角色卡，
// 之后每次唤醒只有一行「当前角色」名字。控制台切换人格、或改了当前人格的内容以后，
// 正在跑的会话一直按旧卡说话，直到会话重建 —— 看起来就像「切换失败」。
//
// 做法：按「会话 + 角色卡指纹」记下每个 QQ 会话最后读到的是哪一版卡。
// - 读到的时机：AI 自己调用 admin（op=get_prompt） 成功；或者桥接把新卡写进唤醒提示并被 DSH 接受。
// - 指纹对不上（换了人格、改了内容、清除了人格）或会话换了：下一次唤醒把新卡全文放在提示最前面。
// - 控制台切换时选「立即」：桥接对还没读到新卡的会话各安排一次唤醒（roleRefresh），不用等下一条消息。
// 压缩时保留上次受理的指纹，标记待恢复，不存卡片内容。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { parseKey } from './session/key.mjs';
import { roleReminderText, roleRestoreText, roleRefreshClearedText, roleRefreshUpdatedText } from './runtime/prompt-texts/notices/identity.mjs';

/** 切换人格时的生效方式。 */
export const ROLE_APPLY_MODES = ['nextWake', 'immediate'];

export function normalizeApplyMode(value) {
  return value === 'immediate' ? 'immediate' : 'nextWake';
}

/** 角色卡指纹：角色名 + 实际注入给二代的卡片文字。没有角色时也有固定指纹（清除人格同样要通知）。 */
export function roleFingerprint(name, hint) {
  return crypto.createHash('sha256').update(`${String(name ?? '')}\n${String(hint ?? '')}`).digest('hex').slice(0, 16);
}

/** 只有压缩前后的卡片相同时才使用恢复文案。 */
export function buildRoleRefreshBlock({ name = null, hint = '', reason = 'update' } = {}) {
  const card = String(hint ?? '').trim();
  if (reason === 'restore') {
    return card ? [roleRestoreText(name), card].join('\n\n') : roleRestoreText(null);
  }
  if (!card) {
    return roleRefreshClearedText();
  }
  const label = name ? `（当前角色：${name}）` : '';
  return [
    roleRefreshUpdatedText(label, 'admin（op=get_prompt）'),
    '',
    card,
  ].join('\n');
}

export function buildRoleReinforcement(name, hint) {
  return name && hint ? [roleReminderText(name), String(hint).trim()].join('\n\n') : '';
}

const REMIND_TURNS = 5;
const FULL_TURNS = 20;
const FULL_INPUT_DELTA = 12_000;
function normalizeEntries(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [key, v] of Object.entries(raw)) {
    if (!parseKey(key) || !v || typeof v !== 'object') continue;
    const sessionId = String(v.sessionId ?? '');
    const fp = String(v.fp ?? '');
    if (!sessionId || !/^[0-9a-f]{16}$/.test(fp)) continue;
    out[key] = { sessionId, fp, at: Number(v.at) || 0,
      ...(v.restorePending === true ? { restorePending: true } : {}),
      turns: Number.isSafeInteger(v.turns) && v.turns > 0 ? v.turns : 0,
      baseInput: Number(v.baseInput) > 0 ? Number(v.baseInput) : 0 };
  }
  return out;
}

/**
 * 每个 QQ 会话最后读到的角色卡版本（持久化，0600）。
 * @param {{ file: string, now?: () => number, onError?: (e: Error) => void }} opts
 */
export function createRoleRefreshTracker({ file, now = Date.now, onError = () => {} } = {}) {
  let entries = {};
  try {
    entries = normalizeEntries(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch (error) {
    if (error?.code !== 'ENOENT') onError(error);
  }
  function save() {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(entries), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (error) {
      onError(error);
    }
  }
  function refreshReason(key, sessionId, fp) {
    if (!sessionId) return null;
    const rec = entries[key];
    if (!rec || rec.sessionId !== String(sessionId) || rec.fp !== fp) return 'update';
    return rec.restorePending ? 'restore' : null;
  }
  return {
    refreshReason,
    needsRefresh(key, sessionId, fp) {
      return refreshReason(key, sessionId, fp) !== null;
    },
    // 重复的压缩通知不能把尚未投递的改动当成已读。无历史时以压缩当时的版本为准。
    markCompacted(key, sessionId, fp) {
      if (!parseKey(String(key)) || !sessionId || !/^[0-9a-f]{16}$/.test(fp)) return;
      const rec = entries[key];
      const previous = rec?.sessionId === String(sessionId) ? rec : { sessionId: String(sessionId), fp, at: 0 };
      entries[key] = { ...previous, restorePending: true, turns: 0, baseInput: 0 };
      save();
    },
    // 只把已受理的独立投递计入节奏。基准用单步上下文长度，避免重复累计缓存。
    deliveryPlan(key, sessionId, fp, input, name) {
      const rec = entries[key];
      if (!name || !rec) return {};
      const reason = refreshReason(key, sessionId, fp);
      if (reason === 'restore') return { full: true };
      if (reason) return {};
      const step = (rec.turns || 0) + 1;
      const growth = rec.baseInput && input > 0 ? input - rec.baseInput : 0;
      if (step >= FULL_TURNS || growth >= FULL_INPUT_DELTA) return { full: true };
      return step % REMIND_TURNS === 0 ? { reminder: roleReminderText(name) } : {};
    },
    advance(key, sessionId, fp, input) {
      if (!sessionId || this.needsRefresh(key, sessionId, fp)) return;
      const rec = entries[key];
      rec.turns = (rec.turns || 0) + 1;
      if (!rec.baseInput && input > 0) rec.baseInput = input;
      save();
    },
    /** 记下：这个会话已经读到这一版卡。 */
    markSeen(key, sessionId, fp, input = 0) {
      if (!parseKey(String(key)) || !sessionId || !/^[0-9a-f]{16}$/.test(String(fp))) return;
      entries[key] = { sessionId: String(sessionId), fp, at: now(), turns: 0, baseInput: input };
      save();
    },
    /**
     * 从一组会话里挑出还没读到这一版卡的（控制台「立即」用）。sessions = { key: sessionId }。
     * fp 可以是一个指纹，也可以是 (key) => 指纹：各会话可以用不同的卡，按会话各算各的。
     */
    stale(sessions, fp) {
      const fpOf = typeof fp === 'function' ? fp : () => fp;
      return Object.entries(sessions ?? {})
        .filter(([key, sid]) => this.needsRefresh(key, sid, fpOf(key)))
        .map(([key]) => key);
    },
    /** 重置会话或删除档案时丢弃旧版本和恢复标记。 */
    forget(key) { if (entries[key]) { delete entries[key]; save(); } },
    get(key) { return entries[key] ? { ...entries[key] } : null; },
    size: () => Object.keys(entries).length,
  };
}
