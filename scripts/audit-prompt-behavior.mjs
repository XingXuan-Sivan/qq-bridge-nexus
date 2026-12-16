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
  const opts = { file: DEFAULT_FILE, days: 7, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') opts.json = true;
    else if (arg === '--file') opts.file = path.resolve(argv[++i]);
    else if (arg === '--days') opts.days = Number(argv[++i]);
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error(`不认识的参数：${arg}`);
  }
  return opts;
}

function readRows(file) {
  const rows = [];
  for (const candidate of [file, `${file}.1`]) {
    if (!fs.existsSync(candidate)) continue;
    const text = fs.readFileSync(candidate, 'utf8');
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        rows.push(JSON.parse(trimmed));
      } catch {
        // 半行（进程被杀）跳过，不为了坏行否定整份台账。
      }
    }
  }
  rows.sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  return rows;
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
    console.log('用法：node scripts/audit-prompt-behavior.mjs [--days 7] [--file <台账>] [--json]');
    process.exit(0);
  }
  const report = summarize(readRows(opts.file), { days: opts.days });
  if (opts.json) console.log(JSON.stringify(report, null, 2));
  else printReport(report, { file: opts.file });
}
