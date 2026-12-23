// 回合台账读口：把 state/logs/traces/turn-log.jsonl 汇成一张表，回答「回合是怎么结束的、用了多少步」。
//
//   node scripts/stat-turnlog.mjs                 # 全部
//   node scripts/stat-turnlog.mjs --since 2026-11-24T00:00:00Z
//   node scripts/stat-turnlog.mjs --file <path>   # 指定台账文件（默认 state/logs/traces/turn-log.jsonl）
//
// 只读，不写任何文件。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function argOf(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  if (index < 0) return fallback;
  return process.argv[index + 1] ?? fallback;
}

const FILE = argOf('file', path.join(ROOT, 'state', 'logs', 'traces', 'turn-log.jsonl'));
const SINCE = argOf('since', null) ? Date.parse(argOf('since', '')) : null;

function readJsonl(file) {
  const rows = [];
  for (const target of [`${file}.1`, file]) {
    let text = '';
    try {
      text = fs.readFileSync(target, 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        rows.push(JSON.parse(line));
      } catch {
        // 进程中断留下的半行：跳过。
      }
    }
  }
  return rows;
}

const stat = (list) => {
  if (!list.length) return { n: 0, mean: 0, p50: 0, p90: 0, max: 0 };
  const sorted = [...list].sort((a, b) => a - b);
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1)))];
  const sum = sorted.reduce((acc, n) => acc + n, 0);
  return {
    n: sorted.length,
    mean: Math.round(sum / sorted.length),
    p50: Math.round(at(0.5)),
    p90: Math.round(at(0.9)),
    max: sorted[sorted.length - 1],
  };
};

const rows = readJsonl(FILE)
  .filter((row) => Number.isFinite(Number(row.startedAt)))
  .filter((row) => !SINCE || Number(row.startedAt) >= SINCE);

if (!rows.length) {
  console.log(`没有回合记录：${path.relative(ROOT, FILE)}（窗口 ${SINCE ? new Date(SINCE).toISOString() : '全部'}）`);
  process.exit(0);
}

const tally = (field) => {
  const out = {};
  for (const row of rows) {
    const key = String(row[field] ?? (field === 'terminal' ? 'unknown' : 'none'));
    out[key] = (out[key] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(out).sort((a, b) => b[1] - a[1]));
};

const byReason = new Map();
for (const row of rows) {
  const reason = String(row.reason || '（非唤醒投递）');
  const bucket = byReason.get(reason) ?? [];
  bucket.push(Number(row.steps) || 0);
  byReason.set(reason, bucket);
}

const duration = rows.map((row) => Math.max(0, Number(row.endedAt) - Number(row.startedAt)));
const steps = rows.map((row) => Number(row.steps) || 0);
const toolCalls = rows.map((row) => Number(row.toolCalls) || 0);
const promptChars = rows.map((row) => Number(row.promptChars) || 0);

console.log(`回合台账 ${path.relative(ROOT, FILE)}（${rows.length} 行${SINCE ? `，${new Date(SINCE).toISOString()} 起` : ''}）`);
console.log('');
console.log(`结束信号 via    ${JSON.stringify(tally('via'))}`);
console.log(`终态 terminal  ${JSON.stringify(tally('terminal'))}`);
console.log(`步数 steps     ${JSON.stringify(stat(steps))}`);
console.log(`工具 toolCalls ${JSON.stringify(stat(toolCalls))}`);
console.log(`时长 ms        ${JSON.stringify(stat(duration))}`);
console.log(`提示词字符     ${JSON.stringify(stat(promptChars))}`);
console.log('');
console.log('按唤醒原因（步数）：');
for (const [reason, list] of [...byReason.entries()].sort((a, b) => b[1].length - a[1].length)) {
  console.log(`  ${reason.padEnd(22, ' ')}${list.length} 回合 · 步数 ${JSON.stringify(stat(list))}`);
}
