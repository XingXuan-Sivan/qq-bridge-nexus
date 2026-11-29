// 不常变的资产只在变化时完整注入：台账只管「这次该给全文还是给一行」，不产出文案。
//
// 背景：每次唤醒都把长段静态正文原样再塞一遍，这些文字会永久留在会话历史里，会话又一直不重建，
// 于是历史越来越长；每一步都要把整段历史重读一遍。
//
// 做法：按「会话 + 资产名 + 内容指纹」记下每个会话上次完整拿到的是哪一版。
//   · 内容没变 → ref，由调用方投一句 `FOLD_TEXT` 并把所在块标成 collapsed="1"；
//   · 内容变了 / 会话换了 / 距上次完整给出满 N 次唤醒或 M 小时 / 上下文被压缩 → full。
// 只存指纹，不存内容。角色卡由 role-refresh.js 单独管。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { parseKey } from '../session/key.mjs';

/** 满多少次唤醒强制完整给一次（防止早先那次全文被对端压缩掉后只剩一句「和上次一样」）。 */
export const FOLD_REFRESH_EVERY_WAKES = 30;
/** 满多久强制完整给一次。 */
export const FOLD_REFRESH_EVERY_MS = 12 * 3600_000;
/** 折叠态的正文：块的标签还在，内容换成这一句。 */
export const FOLD_TEXT = '和上次一样，没有变化。';

export function assetFingerprint(text) {
  return crypto.createHash('sha256').update(String(text ?? '')).digest('hex').slice(0, 16);
}

function normalize(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw)) {
    if (!parseKey(key) || !value || typeof value !== 'object' || !value.sessionId || typeof value.assets !== 'object') continue;
    const assets = {};
    for (const [name, item] of Object.entries(value.assets)) {
      if (!item || !/^[0-9a-f]{16}$/.test(String(item.fp))) continue;
      assets[name] = { fp: item.fp, at: Number(item.at) || 0, wakes: Math.max(0, Number(item.wakes) || 0) };
    }
    out[key] = { sessionId: String(value.sessionId), assets };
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
export function createFoldLedger({ file, refresh = () => ({ every: FOLD_REFRESH_EVERY_WAKES, ms: FOLD_REFRESH_EVERY_MS }), now = Date.now, onError = () => {} } = {}) {
  let entries = {};
  try {
    entries = normalize(JSON.parse(fs.readFileSync(file, 'utf8')));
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

  return {
    /**
     * 这次给全文还是折叠。返回 `{ mode, fp }`，`mode` 是 `omit`（没内容）/ `full`（全文）/ `ref`（折叠）。
     * 只判断，不产出文本，也不记账。
     */
    decide(key, sessionId, name, text) {
      const fp = assetFingerprint(text);
      if (!String(text ?? '').trim()) return { mode: 'omit', fp };
      const rec = entries[key];
      const asset = rec && rec.sessionId === String(sessionId) ? rec.assets[name] : null;
      const { every, ms } = refresh();
      const full = !asset || asset.fp !== fp || asset.wakes >= every || now() - asset.at >= ms;
      return { mode: full ? 'full' : 'ref', fp };
    },
    /**
     * 这次唤醒已经投出去了：full 记下指纹并清零计数，ref 计数 +1，omit 不动。
     * 一次唤醒传一张 `{ 名字: { mode, fp } }`，只落盘一次。
     * 没有指纹（`fp` 为空串）表示这次没走台账：策略设成全量、或这段根本不归台账管。
     */
    markRendered(key, sessionId, plans = {}) {
      if (!parseKey(String(key)) || !sessionId) return;
      let rec = entries[key];
      if (rec && rec.sessionId !== String(sessionId)) rec = null;
      for (const [name, plan] of Object.entries(plans)) {
        if (!plan || typeof plan.fp !== 'string' || !plan.fp || !plan.mode || plan.mode === 'omit') continue;
        if (!rec) rec = entries[key] = { sessionId: String(sessionId), assets: {} };
        if (plan.mode === 'full') rec.assets[name] = { fp: plan.fp, at: now(), wakes: 0 };
        else if (rec.assets[name]) rec.assets[name].wakes += 1;
      }
      if (rec) save();
    },
    /** 会话上下文被压缩 / 重置后：下次全部完整给。 */
    forget(key) {
      if (entries[key]) {
        delete entries[key];
        save();
      }
    },
    get: (key) => (entries[key] ? JSON.parse(JSON.stringify(entries[key])) : null),
  };
}
