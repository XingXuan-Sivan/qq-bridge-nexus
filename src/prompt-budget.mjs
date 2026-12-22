// 唤醒提示词台账：每次模型受理投递记一行，按注入块记账，只记体量与投递方式，正文一个字都不存。
//
// 记录形状（每一行都是一个唤醒的快照）：
//   { at, k:'wake'|'continuity'|'midturn', key, reason, sessionId, total,
//     blocks: [{ id, owner, tag, status, mode, chars }, …] }
//   · total  模型真正收到的总字符数（含快照与调度交代等不进块的部分）
//   · mode   这一块本次是给了全文（full）、提醒（reminder）、一行引用（ref），还是压根没渲染（omit）
//   · status 注册表报告的状态：injected / truncated / empty / skipped
//
// 为什么不按「平台/行为」两个汇总字段记：块会改名、会新增、会按平台不同，汇总字段一旦
// 写死就把台账绑在了某一版块表上；按块记之后，加块不用改台账，「这轮谁占了字」也能直接答。
//
// 文件按大小轮转到 `<file>.1`（只留一份旧文件）；统计窗口按 `at` 过滤，轮转不影响 24h 口径。

import fs from 'node:fs';
import path from 'node:path';

/** 唤醒提示词总量告警阈值（字符）。0 = 不告警。 */
export const PROMPT_TOTAL_WARN_CHARS = 20000;
/** 单个台账文件的上限，超过就轮转到 `<file>.1`。 */
export const PROMPT_BUDGET_MAX_BYTES = 4 * 1024 * 1024;

const MODES = new Set(['full', 'ref', 'reminder', 'omit']);
const STATUSES = new Set(['pending', 'confirmed', 'reminder', 'injected', 'truncated', 'empty', 'skipped', 'full', 'ref', 'omit', 'preset',
  'error', 'off', 'timing', 'unchanged', 'no-trigger', 'no-match', 'unbound', 'disabled', 'unavailable', 'timeout']);

function toBlock(raw) {
  const id = typeof raw?.id === 'string' ? raw.id : '';
  if (!id) return null;
  return {
    id,
    owner: typeof raw.owner === 'string' ? raw.owner : '',
    tag: typeof raw.tag === 'string' ? raw.tag : '',
    status: STATUSES.has(raw.status) ? raw.status : 'skipped',
    mode: MODES.has(raw.mode) ? raw.mode : 'omit',
    ...(raw.channel ? { channel: raw.channel, systemChars: Math.max(0, Number(raw.systemChars) || 0) } : {}),
    chars: Math.max(0, Math.round(Number(raw.chars) || 0)),
  };
}

/** 一行必须同时带 `at`、`key` 与块表才算数：损坏行直接丢弃，不让半行污染统计。 */
function normalizeRow(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const at = Number(raw.at);
  const key = typeof raw.key === 'string' ? raw.key : '';
  if (!Number.isFinite(at) || at <= 0 || !key) return null;
  const blocks = [];
  for (const item of Array.isArray(raw.blocks) ? raw.blocks : []) {
    const block = toBlock(item);
    if (block) blocks.push(block);
  }
  if (blocks.length === 0) return null;
  return {
    at,
    k: ['continuity', 'midturn'].includes(raw.k) ? raw.k : 'wake',
    key,
    reason: typeof raw.reason === 'string' ? raw.reason : '',
    sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : '',
    total: Math.max(0, Math.round(Number(raw.total) || 0)),
    blocks,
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

  /** 按块聚合：每块出现几次、平均多少字、峰值多少字、全文/引用/未渲染各几次。 */
  function tallyBlocks(rows) {
    const table = new Map();
    for (const row of rows) {
      for (const block of row.blocks) {
        if (block.status === 'timing') continue;
        let entry = table.get(block.id);
        if (!entry) {
          entry = { id: block.id, owner: block.owner, tag: block.tag, samples: 0, chars: 0, maxChars: 0, full: 0, ref: 0, reminder: 0, omit: 0, deliveries: {} };
          table.set(block.id, entry);
        }
        const counts = entry.deliveries[row.k] ??= { attempts: 0, included: 0 };
        counts.attempts++;
        if ((block.chars || block.systemChars) && block.mode !== 'omit') counts.included++;
        if (!counts.last || row.at >= counts.last.at) {
          counts.last = { at: row.at, status: block.status, mode: block.mode, chars: block.chars,
            ...(block.channel ? { channel:block.channel, systemChars:block.systemChars } : {}) };
        }
        entry.samples += 1;
        entry.chars += block.chars;
        if (block.chars > entry.maxChars) entry.maxChars = block.chars;
        entry[block.mode] += 1;
        if (block.owner) entry.owner = block.owner;
        if (block.tag) entry.tag = block.tag;
      }
    }
    return [...table.values()]
      .map((entry) => ({
        id: entry.id,
        owner: entry.owner,
        tag: entry.tag,
        samples: entry.samples,
        avgChars: Math.round(entry.chars / Math.max(1, entry.samples)),
        maxChars: entry.maxChars,
        full: entry.full,
        ref: entry.ref,
        reminder: entry.reminder,
        omit: entry.omit,
        deliveries: entry.deliveries,
        fullRate: entry.samples ? entry.full / entry.samples : 0,
      }))
      .sort((a, b) => b.avgChars - a.avgChars);
  }

  /** 窗口内的统计。`threshold` 只影响 `overThreshold` 的计数，不改写任何一行历史。 */
  function stats({ threshold = PROMPT_TOTAL_WARN_CHARS } = {}) {
    const key = [stamp(), threshold].join('|');
    const cutoff = now() - windowMs;
    if (cache && cache.key === key && cache.oldest >= cutoff) return cache.value;
    const rows = readRows().filter((row) => row.at >= cutoff);
    const totals = rows.map((row) => row.total);
    const limit = Number(threshold) > 0 ? Number(threshold) : 0;
    const value = {
      windowHours: Math.round(windowMs / 3600_000),
      samples: rows.length,
      avgChars: rows.length ? Math.round(totals.reduce((sum, n) => sum + n, 0) / rows.length) : 0,
      maxChars: totals.reduce((max, n) => Math.max(max, n), 0),
      overThreshold: limit > 0 ? totals.filter((n) => n > limit).length : 0,
      blocks: tallyBlocks(rows),
    };
    cache = { key, value, oldest: rows.reduce((min, row) => Math.min(min, row.at), Infinity) };
    return value;
  }

  /** 最近一次唤醒（控制台「本轮实际」列）；当前文件为空时回落到旧文件。 */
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
