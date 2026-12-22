#!/usr/bin/env node
// 行为审计：读 `state/logs/traces/turn-archive.jsonl`，把「提示词改了之后实际发生了什么」算成几张表。
//
// 只读、离线、不连平台。默认看最近 7 天，`--days 0` 看全部。
// 判断口径固定在这里，运行期只负责计数——改口径要连历史数据一起重新理解，别偷偷改。

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
const DEFAULT_FILE = path.join(ROOT, 'state', 'logs', 'traces', 'turn-archive.jsonl');
const LONG_REPLY_CHARS = 80;

function parseArgs(argv) {
  const opts = { file: DEFAULT_FILE, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') opts.json = true;
    else if (arg === '--file') opts.file = path.resolve(argv[++i]);
    else if (arg === '--days') opts.days = Number(argv[++i]);
    else if (arg === '--compare-at') opts.compareAt = argv[++i] ?? '';
    else if (arg === '--hours') opts.hours = Number(argv[++i]);
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error(`不认识的参数：${arg}`);
  }
  if (opts.compareAt !== undefined && opts.days !== undefined) throw new Error('--compare-at 与 --days 不能同时使用');
  if (opts.compareAt === undefined && opts.hours !== undefined) throw new Error('--hours 需要 --compare-at');
  return opts;
}

function readRows(file) {
  let files = 0;
  const rows = [];
  let invalidRows = 0;
  for (const candidate of [file, `${file}.1`]) {
    let text;
    try {
      text = fs.readFileSync(candidate, 'utf8');
      files++;
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const row = JSON.parse(trimmed);
        if (Number.isSafeInteger(row?.at)) rows.push(row);
        else invalidRows += 1;
      } catch {
        invalidRows += 1;
      }
    }
  }
  rows.sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  return { rows, invalidRows, files };
}

function median(list) {
  if (!list.length) return 0;
  const sorted = [...list].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function pct(n, total) {
  if (!total) return '—';
  return `${Math.round((n / total) * 100)}%`;
}

function rate(list, predicate) {
  return list.filter(predicate).length;
}

export function summarize(rows, { now = Date.now(), days = 7 } = {}) {
  const from = days > 0 ? now - days * 24 * 3600_000 : 0;
  const window = rows.filter((row) => (row.at ?? 0) >= from);
  const turns = window.length;

  const byReason = new Map();
  for (const row of window) {
    const reason = row.reason || '(空)';
    const bucket = byReason.get(reason) ?? { reason, turns: 0, replied: 0, silent: 0, deferred: 0, steps: [], toolCalls: [] };
    bucket.turns += 1;
    if (row.terminal === 'replied') bucket.replied += 1;
    else if (row.terminal === 'silent') bucket.silent += 1;
    else if (row.terminal === 'deferred') bucket.deferred += 1;
    bucket.steps.push(Number(row.steps) || 0);
    bucket.toolCalls.push(Number(row.toolCalls) || 0);
    byReason.set(reason, bucket);
  }

  const replies = window.map((row) => row.reply ?? {}).filter((reply) => (reply.segments ?? 0) > 0);
  const segments = replies.map((reply) => reply.segments ?? 0);
  const singleChars = replies.map((reply) => reply.maxChars ?? 0);
  const longTurns = rate(replies, (reply) => (reply.maxChars ?? 0) > LONG_REPLY_CHARS);
  const spaceTurns = rate(replies, (reply) => (reply.cjkSpaces ?? 0) > 0);
  const summaryTurns = rate(replies, (reply) => (reply.summaryHits ?? 0) > 0);
  const hostTurns = rate(replies, (reply) => (reply.hostHits ?? 0) > 0);

  const tagChars = new Map();
  const collapsed = new Map();
  const truncated = new Map();
  const modes = { mechanics: new Map(), style: new Map() };
  for (const row of window) {
    const prompt = row.prompt ?? {};
    for (const [tag, chars] of Object.entries(prompt.tags ?? {})) {
      const bucket = tagChars.get(tag) ?? { tag, sum: 0, turns: 0 };
      bucket.sum += Number(chars) || 0;
      bucket.turns += 1;
      tagChars.set(tag, bucket);
    }
    for (const tag of prompt.collapsed ?? []) collapsed.set(tag, (collapsed.get(tag) ?? 0) + 1);
    for (const tag of prompt.truncated ?? []) truncated.set(tag, (truncated.get(tag) ?? 0) + 1);
    for (const kind of ['mechanics', 'style']) {
      const mode = prompt.mode?.[kind];
      if (!mode) continue;
      modes[kind].set(mode, (modes[kind].get(mode) ?? 0) + 1);
    }
  }

  return {
    window: { days, turns, from, to: now },
    byReason: [...byReason.values()].map((bucket) => ({
      reason: bucket.reason,
      turns: bucket.turns,
      replied: bucket.replied,
      silent: bucket.silent,
      deferred: bucket.deferred,
      medianSteps: median(bucket.steps),
      medianToolCalls: median(bucket.toolCalls),
    })).sort((a, b) => b.turns - a.turns),
    reply: {
      repliedTurns: replies.length,
      medianSegments: median(segments),
      medianMaxChars: median(singleChars),
      longTurns,
      longRate: pct(longTurns, replies.length),
      spaceTurns,
      spaceRate: pct(spaceTurns, replies.length),
      summaryTurns,
      summaryRate: pct(summaryTurns, replies.length),
      hostTurns,
      hostRate: pct(hostTurns, replies.length),
    },
    prompt: {
      tags: [...tagChars.values()].map((bucket) => ({ tag: bucket.tag, avgChars: Math.round(bucket.sum / Math.max(1, turns)) })).sort((a, b) => b.avgChars - a.avgChars),
      collapsed: [...collapsed.entries()].map(([tag, times]) => ({ tag, times })).sort((a, b) => b.times - a.times),
      truncated: [...truncated.entries()].map(([tag, times]) => ({ tag, times })).sort((a, b) => b.times - a.times),
      modes: Object.fromEntries(Object.entries(modes).map(([kind, map]) => [kind, Object.fromEntries(map)])),
    },
  };
}

// 终态与文本回执独立计数。媒体和动作也可能产生已回复终态。
function outcomes(rows) {
  const replied = rate(rows, r => r.terminal === 'replied');
  const silent = rate(rows, r => r.terminal === 'silent');
  const deferred = rate(rows, r => r.terminal === 'deferred');
  const known = rows.filter(r => Number.isSafeInteger(r.reply?.segments) && r.reply.segments >= 0);
  const lengths = rows.map(r => r.promptChars).filter(n => Number.isSafeInteger(n) && n > 0);
  return {
    turns: rows.length, replied, silent, deferred, other: rows.length - replied - silent - deferred,
    sentText: rate(known, r => r.reply.segments > 0), missingTextStats: rows.length - known.length,
    repliedWithoutText: rate(known, r => r.terminal === 'replied' && r.reply.segments === 0),
    medianPromptChars: lengths.length ? median(lengths) : null, promptSamples: lengths.length,
  };
}

function compareWindows({ rows, invalidRows, files }, { compareAt, hours = 2 }) {
  if (!files) throw new Error('未找到回合归档文件，无法对照。请检查 --file 和读取权限。');
  const at = Date.parse(compareAt);
  const span = hours * 3600_000;
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.test(compareAt) ||
      !Number.isFinite(at) || new Date(compareAt.slice(0, 10)).toISOString().slice(0, 10) !== compareAt.slice(0, 10)) {
    throw new Error('--compare-at 需要含时区的 ISO 时间，如 2026-12-22T12:00:00+08:00');
  }
  if (!Number.isSafeInteger(span) || span <= 0 || Math.abs(at) + span > 8.64e15) throw new Error('--hours 需要有效的正数');

  function select(from, to) {
    const all = rows.filter(r => r.at >= from && r.at < to);
    const valid = all.filter(r => [r.key, r.reason].every(v => typeof v === 'string' && v.trim()));
    const groups = Map.groupBy(valid, r => JSON.stringify([r.key, r.reason]));
    return { from, to, turns: all.length, ungrouped: all.length - valid.length, groups };
  }
  const before = select(at - span, at);
  const after = select(at, at + span);
  const common = [...before.groups.keys()].filter(k => after.groups.has(k));
  function describe({ from, to, turns, ungrouped, groups }) {
    const matched = common.flatMap(k => groups.get(k));
    // 完整原因参与匹配，输出只保留类型，去除昵称、关键词等后缀。
    const reasonType = r => r.reason.match(/^[a-zA-Z][\w-]*(?=:|$)/)?.[0] ?? '其他';
    const byReason = Map.groupBy(matched, reasonType);
    const unmatched = [...groups].filter(([k]) => !before.groups.has(k) || !after.groups.has(k)).flatMap(([,v]) => v);
    return {
      from: new Date(from).toISOString(), to: new Date(to).toISOString(), turns, ungrouped,
      unmatchedGroups: groups.size - common.length, unmatchedTurns: turns - ungrouped - matched.length,
      unmatchedByReason: [...Map.groupBy(unmatched, reasonType)].map(([reason, sample]) => ({ reason, ...outcomes(sample) })),
      matched: outcomes(matched),
      byReason: [...byReason].map(([reason, sample]) => ({ reason, ...outcomes(sample) })),
    };
  }
  const warnings = [];
  if (!common.length) warnings.push('没有可对照的共同分组');
  if (after.to > Date.now()) warnings.push('变更后的观察窗口尚未结束');
  if (!rows.length || rows[0].at > before.from) warnings.push('无法确认窗口起点之前的归档覆盖情况');
  if (invalidRows) warnings.push('归档存在坏行或时间缺失');
  return { invalidRows, warnings, matchedGroups: common.length, before: describe(before), after: describe(after) };
}

function printComparison({ invalidRows, warnings, matchedGroups, before, after }) {
  for (const warning of warnings) console.log('注意，'+warning+'。');
  console.log(`按回合归档时间匹配，会话与触发原因相同的组共 ${matchedGroups} 个。整份台账无法解析或缺时间 ${invalidRows} 行。`);
  for (const [name, side] of [['变更前', before], ['变更后', after]]) {
    console.log(`${name} [${side.from}, ${side.to}) 共 ${side.turns} 回合，未匹配 ${side.unmatchedTurns} 回合（${side.unmatchedGroups} 组），缺会话或原因 ${side.ungrouped} 回合`);
    for (const s of side.unmatchedByReason) {
      console.log(`  未匹配 ${s.reason} ${s.turns} 回合，沉默 ${s.silent}，有文本回执 ${s.sentText}，缺文本统计 ${s.missingTextStats}`);
    }
    for (const s of [side.matched, ...side.byReason]) {
      console.log(`  ${s.reason ?? '已匹配'} ${s.turns} 回合，回复 ${s.replied}，沉默 ${s.silent}，延后 ${s.deferred}，其他终态 ${s.other}，有文本回执 ${s.sentText}，回复无文本 ${s.repliedWithoutText}，缺文本统计 ${s.missingTextStats}，提示词字数中位 ${s.medianPromptChars ?? '—'}（${s.promptSamples} 回合）`);
    }
  }
  console.log('对照仅统计两侧共有组内的全部回合，组内数量可不同。无文本可能是媒体或动作。归档无法判定漏答、质量或费用。');
}

function printReport(report, { file }) {
  const { window: win, reply, prompt, byReason } = report;
  console.log(`行为审计（${win.days > 0 ? `最近 ${win.days} 天` : '全部'}）：${win.turns} 个回合`);
  if (!win.turns) {
    console.log(`没有数据。先让桥接跑几轮，或在另一个目录上用 --file 指向别的台账。`);
    console.log(`看的位置：${file}`);
    return;
  }

  console.log('\n按叫醒原因：');
  console.log('  原因            回合  回复   沉默   延后  步数中位  工具中位');
  for (const row of byReason) {
    console.log(`  ${row.reason.padEnd(14)} ${String(row.turns).padStart(4)}  ${String(row.replied).padStart(4)}  ${String(row.silent).padStart(5)}  ${String(row.deferred).padStart(5)}  ${String(row.medianSteps).padStart(7)}  ${String(row.medianToolCalls).padStart(7)}`);
  }

  console.log('\n回复形态（只统计真说了话的回合）：');
  console.log(`  发言回合 ${reply.repliedTurns}；分条数中位 ${reply.medianSegments}；单条最长中位 ${reply.medianMaxChars} 字`);
  console.log(`  单条超 ${LONG_REPLY_CHARS} 字 ${reply.longTurns} 个回合（${reply.longRate}）`);
  console.log(`  中文里用空格断句 ${reply.spaceTurns} 个（${reply.spaceRate}）`);
  console.log(`  总结腔 ${reply.summaryTurns} 个（${reply.summaryRate}）；主持人腔 ${reply.hostTurns} 个（${reply.hostRate}）`);

  console.log('\n提示词（各类别平均字数）：');
  for (const row of prompt.tags) console.log(`  ${row.tag.padEnd(12)} ${String(row.avgChars).padStart(6)}`);
  if (prompt.collapsed.length) console.log(`  折叠过：${prompt.collapsed.map((row) => `${row.tag}×${row.times}`).join(' ')}`);
  if (prompt.truncated.length) console.log(`  被截断/超限：${prompt.truncated.map((row) => `${row.tag}×${row.times}`).join(' ')}`);
  const modes = Object.entries(prompt.modes).map(([kind, map]) => `${kind} ${Object.entries(map).map(([mode, n]) => `${mode}×${n}`).join(' ')}`);
  if (modes.length) console.log(`  投递方式：${modes.join('；')}`);
  console.log('\n口径：分条数=这一轮发了几条；单条最长=最长那条的字数；空格断句=两个汉字之间夹空格；');
  console.log('      总结腔/主持人腔只数记号词命中，不代表语气好坏。');
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log('用法：node scripts/audit-prompt-behavior.mjs [--days 7 | --compare-at <含时区的 ISO 时间> --hours 2] [--file <台账>] [--json]');
    process.exit(0);
  }
  const data = readRows(opts.file);
  const compare = opts.compareAt !== undefined;
  const report = compare ? compareWindows(data, opts) : summarize(data.rows, opts);
  if (opts.json) console.log(JSON.stringify(report, null, 2));
  else if (compare) printComparison(report);
  else printReport(report, { file: opts.file });
}
