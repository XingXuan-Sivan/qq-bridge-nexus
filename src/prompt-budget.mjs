// 唤醒提示词台账：一行一唤醒，只记体量与投递方式，不记正文。
//
// 三个问题都从这里回答：
//   · 常规轮规则层还剩多少字（platform + behavior）
//   · 规则层多久完整投递一次（mode=full 占比）
//   · 唤醒提示词总量有没有越过告警阈值（越线只告警，不裁块）
//
// 文件按大小轮转，只保留一份旧文件；统计窗口内按 `at` 过滤，轮转不影响 24h 口径。

import fs from 'node:fs';
import path from 'node:path';

/** 唤醒提示词总量告警阈值（字符）。0 = 不告警。 */
export const PROMPT_TOTAL_WARN_CHARS = 20000;
/** 单个台账文件的上限，超过就轮转到 `<file>.1`。 */
export const PROMPT_BUDGET_MAX_BYTES = 4 * 1024 * 1024;

const MODES = new Set(['full', 'ref', 'omit']);

function toChars(raw) {
  const out = {};
  for (const name of ['platform', 'behavior', 'snapshot', 'memory', 'total']) {
    out[name] = Math.max(0, Math.round(Number(raw?.[name]) || 0));
  }
  return out;
}

function toMode(raw) {
  return {
    platform: MODES.has(raw?.platform) ? raw.platform : 'omit',
    behavior: MODES.has(raw?.behavior) ? raw.behavior : 'omit',
  };
}

/** 一行必须是「唤醒记录」才算数：损坏行直接丢弃，不让半行污染统计。 */
function normalizeRow(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const at = Number(raw.at);
  const key = typeof raw.key === 'string' ? raw.key : '';
  if (!Number.isFinite(at) || at <= 0 || !key) return null;
  return {
    at,
    key,
    reason: typeof raw.reason === 'string' ? raw.reason : '',
    sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : '',
    chars: toChars(raw.chars),
    mode: toMode(raw.mode),
  };
}

function parseLine(line) {
  const text = String(line ?? '').trim();
  if (!text) return null;
  try {
    return normalizeRow(JSON.parse(text));
  } catch {
    return null;
  }
}

/**
 * @param {{
 *   file: string,
 *   now?: () => number,
 *   windowMs?: number,
 *   maxBytes?: number,
 *   onError?: (error: Error) => void,
 * }} opts
 */
export function createPromptBudgetLog({
  file,
  now = () => Date.now(),
  windowMs = 24 * 3600_000,
  maxBytes = PROMPT_BUDGET_MAX_BYTES,
  onError = () => {},
} = {}) {
  const previous = `${file}.1`;
  let cache = null;

  function rotate() {
    let size = 0;
    try { size = fs.statSync(file).size; } catch (error) { if (error?.code !== 'ENOENT') onError(error); return; }
    if (size < maxBytes) return;
    try { fs.rmSync(previous, { force: true }); } catch (error) { if (error?.code !== 'ENOENT') onError(error); }
    try { fs.renameSync(file, previous); } catch (error) { onError(error); }
  }

  function record(entry = {}) {
    const row = normalizeRow({ ...entry, at: entry.at ?? now() });
    if (!row) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      rotate();
      fs.appendFileSync(file, `${JSON.stringify(row)}\n`, { encoding: 'utf8', mode: 0o600 });
      cache = null;
    } catch (error) {
      onError(error);
    }
  }

  function readRows() {
    const rows = [];
    for (const target of [previous, file]) {
      let text = '';
      try {
        text = fs.readFileSync(target, 'utf8');
      } catch (error) {
        if (error?.code !== 'ENOENT') onError(error);
        continue;
      }
      for (const line of text.split('\n')) {
        const row = parseLine(line);
        if (row) rows.push(row);
      }
    }
    return rows;
  }

  function stamp() {
    return [previous, file].map((target) => {
      try {
        const stat = fs.statSync(target);
        return `${stat.size}:${stat.mtimeMs}`;
      } catch {
        return '-';
      }
    }).join('|');
  }

  function tally(rows, mode) {
    const counts = { full: 0, ref: 0, omit: 0 };
    for (const row of rows) counts[row.mode[mode]] += 1;
    return {
      ...counts,
      fullRate: rows.length ? counts.full / rows.length : 0,
    };
  }

  /**
   * 窗口内的统计。`threshold` 只影响 `overThreshold` 的计数，不改写任何一行历史。
   */
  function stats({ threshold = PROMPT_TOTAL_WARN_CHARS } = {}) {
    const key = stamp();
    if (cache && cache.key === key) return cache.value;
    const cutoff = now() - windowMs;
    const rows = readRows().filter((row) => row.at >= cutoff);
    const totalChars = rows.reduce((sum, row) => sum + row.chars.total, 0);
    const limit = Number(threshold) > 0 ? Number(threshold) : 0;
    const value = {
      windowHours: Math.round(windowMs / 3600_000),
      samples: rows.length,
      avgChars: rows.length ? Math.round(totalChars / rows.length) : 0,
      maxChars: rows.reduce((max, row) => Math.max(max, row.chars.total), 0),
      overThreshold: limit > 0 ? rows.filter((row) => row.chars.total > limit).length : 0,
      platform: tally(rows, 'platform'),
      behavior: tally(rows, 'behavior'),
    };
    cache = { key, value };
    return value;
  }

  /** 最后一次唤醒（控制台「本轮实际」列用）；当前文件为空时回落到旧文件。 */
  function last() {
    for (const target of [file, previous]) {
      let text = '';
      try {
        text = fs.readFileSync(target, 'utf8');
      } catch (error) {
        if (error?.code !== 'ENOENT') onError(error);
        continue;
      }
      const lines = text.split('\n');
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const row = parseLine(lines[i]);
        if (row) return row;
      }
    }
    return null;
  }

  return { record, stats, last };
}
