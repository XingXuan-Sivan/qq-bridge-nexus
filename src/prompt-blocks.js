// 唤醒提示里「不常变的大块」只在变化时完整注入。
//
// 背景：每次唤醒都把长段静态正文原样再塞一遍，这些文字会永久留在会话历史里，会话又一直不重建，
// 于是历史越来越长；每一步都要把整段历史重读一遍。
//
// 做法：按「会话 + 资产名 + 内容指纹」记下每个会话上次完整拿到的是哪一版。
//   · 内容没变 → 按通道给一行引用或干脆不给，需要时用工具查；
//   · 内容变了 / 会话换了 / 距上次完整给出满 N 次唤醒或 M 小时 / 上下文被压缩（forget）→ 重新完整给一次。
// 只存指纹，不存内容。角色卡由 role-refresh.js 单独管。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { parseKey } from './session/key.mjs';
import { blockRefMechanics, blockRefSlang, blockRefSticker, blockRefStyle } from './runtime/prompt-texts/notices/identity.mjs';

/** 满多少次唤醒强制完整给一次（防止早先那次完整内容被对端压缩掉后只剩一句「和上次一样」）。 */
export const REFRESH_EVERY_WAKES = 30;
/** 满多久强制完整给一次。 */
export const REFRESH_EVERY_MS = 12 * 3600_000;

export function blockFingerprint(text) {
  return crypto.createHash('sha256').update(String(text ?? '')).digest('hex').slice(0, 16);
}

/** 没变时代替完整内容的一行。 */
export const BLOCK_REFS = {
  slang: blockRefSlang('slang（op=slang_query）'),
  sticker: blockRefSticker('act（op=list_stickers）', 'act（op=get_sticker_image）'),
  mechanics: blockRefMechanics('admin（op=get_prompt）'),
  style: blockRefStyle('admin（op=get_prompt）'),
};

function normalize(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [key, v] of Object.entries(raw)) {
    if (!parseKey(key) || !v || typeof v !== 'object' || !v.sessionId || typeof v.blocks !== 'object') continue;
    const blocks = {};
    for (const [name, b] of Object.entries(v.blocks)) {
      if (!b || !/^[0-9a-f]{16}$/.test(String(b.fp))) continue;
      blocks[name] = { fp: b.fp, at: Number(b.at) || 0, wakes: Math.max(0, Number(b.wakes) || 0) };
    }
    out[key] = { sessionId: String(v.sessionId), blocks };
  }
  return out;
}

/**
 * @param {{
 *   file: string,
 *   refresh?: () => { every: number, ms: number },
 *   now?: () => number,
 *   onError?: (e) => void,
 * }} opts
 */
export function createBlockTracker({ file, refresh = () => ({ every: REFRESH_EVERY_WAKES, ms: REFRESH_EVERY_MS }), now = Date.now, onError = () => {} } = {}) {
  let entries = {};
  try { entries = normalize(JSON.parse(fs.readFileSync(file, 'utf8'))); } catch (error) { if (error?.code !== 'ENOENT') onError(error); }
  function save() {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(entries), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (error) { onError(error); }
  }
  return {
    /**
     * 这次要不要完整给。返回 `{ full, fp, empty, track, delivery }`：
     * `delivery` 是「全量 / 一行引用」的初判，通道另有约束时由调用方覆写；
     * `track` 恒为 true，表示这份结果可以交给 `delivered()` 记账。
     * text 为空时 full=false、empty=true（没有内容可给）。
     */
    decide(key, sessionId, name, text) {
      const fp = blockFingerprint(text);
      if (!String(text ?? '').trim()) return { full: false, fp, empty: true, track: true, delivery: 'omit' };
      const rec = entries[key];
      const b = rec && rec.sessionId === String(sessionId) ? rec.blocks[name] : null;
      const { every, ms } = refresh();
      const full = !b || b.fp !== fp || b.wakes >= every || now() - b.at >= ms;
      return { full, fp, empty: false, track: true, delivery: full ? 'full' : 'ref' };
    },
    /**
     * 这次唤醒已送达：完整给的记下指纹并清零计数，其余计数 +1。
     * 一次唤醒传一张 map，只落盘一次；`track === false` 的条目不记账（不归本台账管）。
     */
    delivered(key, sessionId, plans = {}) {
      if (!parseKey(String(key)) || !sessionId) return;
      let rec = entries[key];
      if (rec && rec.sessionId !== String(sessionId)) rec = null;
      for (const [name, plan] of Object.entries(plans)) {
        if (!plan || plan.track !== true || plan.empty || typeof plan.fp !== 'string') continue;
        if (!rec) rec = entries[key] = { sessionId: String(sessionId), blocks: {} };
        if (plan.full) rec.blocks[name] = { fp: plan.fp, at: now(), wakes: 0 };
        else if (rec.blocks[name]) rec.blocks[name].wakes += 1;
      }
      if (rec) save();
    },
    /** 会话上下文被压缩 / 重置后：下次全部完整给。 */
    forget(key) {
      if (entries[key]) { delete entries[key]; save(); }
    },
    get: (key) => (entries[key] ? JSON.parse(JSON.stringify(entries[key])) : null),
  };
}
