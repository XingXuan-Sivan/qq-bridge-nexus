// 折叠台账：只管「这次给全文还是给一行」，不产出文案，也不认识平台。
//
// 键是 `(key, sessionId, nodeId)`，只存指纹；正文不落盘。
// `full` 记下指纹并清零计数；`ref` 计数 +1；`omit` 不动。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { parseKey } from '../session/key.mjs';

export const FOLD_TEXT = '和上次一样，没有变化。';
export const FOLD_REFRESH_HOURS = 12;
export const FOLD_REFRESH_EVERY_WAKES = 30;
export const FOLD_REFRESH_EVERY_MS = FOLD_REFRESH_HOURS * 3600_000;

export function assetFingerprint(text) {
  return crypto.createHash('sha256').update(String(text ?? '')).digest('hex').slice(0, 16);
}

function normalize(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw)) {
    if (!parseKey(key) || !value || typeof value !== 'object' || !value.sessionId || typeof value.nodes !== 'object') continue;
    const nodes = {};
    for (const [id, item] of Object.entries(value.nodes)) {
      if (!item || !/^[0-9a-f]{16}$/.test(String(item.fp))) continue;
      nodes[id] = { fp: item.fp, at: Number(item.at) || 0, wakes: Math.max(0, Number(item.wakes) || 0), input: Math.max(0, Number(item.input) || 0) };
    }
    out[key] = { sessionId: String(value.sessionId), nodes };
  }
  return out;
}

/**
 * @param {{
 *   file: string,
 *   refreshWakes?: number,
 *   refreshHours?: number,
 *   now?: () => number,
 *   onError?: (e) => void,
 * }} opts
 */
export function createFoldLedger({
  file,
  refreshWakes = 30,
  refreshHours = FOLD_REFRESH_HOURS,
  now = Date.now,
  onError = () => {},
} = {}) {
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
     * @param {{ key, sessionId, nodeId, text, refreshWakes?, refreshHours? }} input
     * @returns {{ mode:'omit'|'full'|'ref', fp:string }}
     */
    decide({ key, sessionId, nodeId, text, refreshWakes: wakes, refreshHours: hours, input = 0, growth = Infinity }) {
      const fp = assetFingerprint(text);
      if (!String(text ?? '').trim()) return { mode: 'omit', fp };
      const rec = entries[key];
      const node = rec && rec.sessionId === String(sessionId) ? rec.nodes[nodeId] : null;
      const full = !node || (node.input > 0 && input - node.input >= growth) || node.fp !== fp || node.wakes >= (wakes ?? refreshWakes) || now() - node.at >= (hours ?? refreshHours) * 3600_000;
      return { mode: full ? 'full' : 'ref', fp };
    },
    /**
     * @param {{ key, sessionId, plans: Array<{nodeId, mode, fp}> }} input
     */
    markRendered({ key, sessionId, plans = [] }) {
      if (!parseKey(String(key)) || !sessionId) return;
      let rec = entries[key];
      if (rec && rec.sessionId !== String(sessionId)) rec = null;
      for (const plan of plans) {
        if (plan?.mode === 'system') {
          if (rec) delete rec.nodes[plan.nodeId];
          continue;
        }
        if (!plan || !plan.nodeId || typeof plan.fp !== 'string' || !plan.fp || !plan.mode || plan.mode === 'omit') continue;
        if (!rec) rec = entries[key] = { sessionId: String(sessionId), nodes: {} };
        const input = plan.input > 0 ? plan.input : 0;
        const prior = rec.nodes[plan.nodeId];
        if (plan.mode === 'full') rec.nodes[plan.nodeId] = { fp: plan.fp, at: now(), wakes: 0, input };
        else if (prior?.fp === plan.fp) {
          prior.wakes += 1;
          prior.input ||= input;
        }
      }
      if (rec) save();
    },
    forget(key) {
      if (entries[key]) {
        delete entries[key];
        save();
      }
    },
    get: (key) => (entries[key] ? JSON.parse(JSON.stringify(entries[key])) : null),
  };
}
