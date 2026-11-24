#!/usr/bin/env node
// 影子期对账（B1）：未读缓冲里有什么，入站事件流里就该有什么。
//
// 这两条路现在是同一份 seq 的两个副本：缓冲在 `state/session-runtime.json`，
// 事件流在 `state/inbox/<key>/events-*.jsonl`。任何一条消息只出现在一边，
// 就说明双写点漏了或者写挂了 —— 在切到事件流做真源之前必须先把差异清零。
//
// 用法：
//   node scripts/inbox-parity.mjs                # 人读表格 + 有差异时退出码 1
//   node scripts/inbox-parity.mjs --json         # 机器读
//   node scripts/inbox-parity.mjs --limit 200    # 每个会话比对最近多少条（默认取未读缓冲长度上限 100）

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInbox } from '../src/inbox/index.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATE_DIR = path.join(ROOT, 'state');
const RUNTIME_FILE = path.join(STATE_DIR, 'session-runtime.json');
const INBOX_DIR = path.join(STATE_DIR, 'inbox');

function argOf(flag, fallback) {
  const index = process.argv.indexOf(flag);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const LIMIT = Number(argOf('--limit', 100)) || 100;
const AS_JSON = process.argv.includes('--json');

function textOf(entry) {
  const body = Array.isArray(entry?.body) ? entry.body : [];
  return body.filter((seg) => seg?.type === 'text').map((seg) => String(seg.text ?? '')).join(' ').trim();
}

function loadRuntime() {
  try {
    return JSON.parse(fs.readFileSync(RUNTIME_FILE, 'utf8'));
  } catch (error) {
    throw new Error(`读不到 ${RUNTIME_FILE}：${error?.message ?? error}`);
  }
}

function main() {
  const runtime = loadRuntime();
  const conversations = runtime?.conversations && typeof runtime.conversations === 'object' ? runtime.conversations : {};
  const keys = Object.keys(conversations).sort();
  if (!keys.length) {
    console.log('运行态里没有会话，没什么可对账的。');
    return 0;
  }
  if (!fs.existsSync(INBOX_DIR)) {
    console.log(`⚠️ ${path.relative(ROOT, INBOX_DIR)} 还不存在：影子双写还没跑过（或一次唤醒都没发生）。`);
    return 1;
  }
  const inbox = createInbox({ dir: INBOX_DIR, onError: () => {} });
  const rows = [];
  let missingTotal = 0;
  for (const key of keys) {
    const st = conversations[key] ?? {};
    const unread = (Array.isArray(st.unread) ? st.unread : []).slice(-LIMIT);
    const { events, lastSeq } = inbox.listSince(key, 0, { limit: 100000, respectCursor: false });
    // 影子双写是后来才开的行为：开启之前积压在缓冲里的消息本来就没有事件。
    // 以该会话第一条事件的时间为界，只对界内的消息要求「两条路都在」。
    const startAt = events.length ? Math.min(...events.map((event) => Number(event.at) || 0)) : 0;
    const inWindow = startAt
      ? unread.filter((item) => (Number(item?.time) || 0) >= startAt - 60_000)
      : [];
    const bufferSeqs = inWindow.map((item) => Number(item?.seq) || 0).filter(Boolean);
    const bufferLast = Number(st.lastUnreadSeq) || 0;
    const bySeq = new Map();
    for (const event of events) if (event.kind !== 'digest') bySeq.set(Number(event.seq), event);
    const missing = bufferSeqs.filter((seq) => !bySeq.has(seq));
    // digest 覆盖掉的老消息不算漏写：它们确实进过事件流，只是已经被折叠。
    const trulyMissing = missing.filter((seq) => !events.some((event) => event.kind === 'digest' && seq >= event.fromSeq && seq <= event.toSeq));
    const textMismatch = [];
    for (const item of inWindow) {
      const event = bySeq.get(Number(item?.seq));
      if (!event) continue;
      const expected = String(item?.text ?? '').trim().slice(0, 40);
      const actual = textOf(event).slice(0, 40);
      if (expected && actual && !actual.startsWith(expected.slice(0, 20))) textMismatch.push(Number(item.seq));
    }
    missingTotal += trulyMissing.length;
    rows.push({
      key,
      noData: !events.length,
      bufferLast,
      inboxLast: lastSeq,
      lastSeqEqual: !events.length ? true : lastSeq === bufferLast,
      bufferSamples: bufferSeqs.length,
      inboxSamples: bySeq.size,
      missing: trulyMissing,
      digestCovered: missing.filter((seq) => !trulyMissing.includes(seq)).length,
      textMismatch,
    });
  }
  rows.sort((left, right) => (right.missing.length - left.missing.length) || left.key.localeCompare(right.key));
  if (AS_JSON) {
    console.log(JSON.stringify({ at: new Date().toISOString(), limit: LIMIT, keys: rows.length, missingTotal, rows }, null, 2));
    return missingTotal ? 1 : 0;
  }
  const head = ['会话', '缓冲末 seq', '事件流末 seq', '缓冲样本', '事件流样本', '缺', '摘要覆盖', '正文不符'];
  const table = rows.map((row) => [
    row.key,
    String(row.bufferLast),
    row.noData ? '—' : `${row.inboxLast}${row.lastSeqEqual ? '' : ' ✗'}`,
    String(row.bufferSamples),
    row.noData ? '（无事件）' : String(row.inboxSamples),
    row.missing.length ? `${row.missing.length}${row.missing.length <= 5 ? ` (${row.missing.join(',')})` : ''}` : '0',
    String(row.digestCovered),
    row.textMismatch.length ? row.textMismatch.join(',') : '0',
  ]);
  const widths = head.map((cell, index) => Math.max(cell.length, ...table.map((row) => row[index].length)));
  const line = (cells) => cells.map((cell, index) => (index === 0 ? cell.padEnd(widths[index]) : cell.padStart(widths[index]))).join('  ');
  console.log(line(head));
  console.log(widths.map((width) => '-'.repeat(width)).join('  '));
  for (const row of table) console.log(line(row));
  const bad = rows.filter((row) => row.missing.length || !row.lastSeqEqual || row.textMismatch.length);
  console.log('');
  console.log(`会话 ${rows.length} 个；缺事件 ${missingTotal} 条；末 seq 不一致 ${rows.filter((row) => !row.lastSeqEqual).length} 个；正文不符 ${rows.filter((row) => row.textMismatch.length).length} 个。`);
  if (bad.length) {
    console.log('⚠️ 有差异：先看这些会话的双写点是否走的是 appendSocialV2Message / appendSocialV2Poke。');
    return 1;
  }
  console.log('✅ 影子期一致。');
  return 0;
}

process.exitCode = main();
