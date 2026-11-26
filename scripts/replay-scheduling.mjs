#!/usr/bin/env node
// 调度台账重放：把 state/scheduling.jsonl 按会话拼回时间线，核对「计划唤醒 → 真的开回合」是否闭合。
// 用法：
//   node scripts/replay-scheduling.mjs                # 全部会话汇总
//   node scripts/replay-scheduling.mjs --key qq:group:123
//   node scripts/replay-scheduling.mjs --strict       # 有未闭合的 plan 就 exit 1（CI 用）
//   node scripts/replay-scheduling.mjs --json
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LEDGER = path.join(ROOT, 'state', 'scheduling.jsonl');
const CLOSE_MS = 120_000;

const argv = process.argv.slice(2);
const opt = { key: null, strict: false, json: false, limit: 200 };
for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i];
  if (a === '--key') opt.key = argv[++i];
  else if (a === '--strict') opt.strict = true;
  else if (a === '--json') opt.json = true;
  else if (a === '--limit') opt.limit = Number(argv[++i]) || 200;
}

function readLedger(file) {
  if (!fs.existsSync(file)) return [];
  const out = [];
  const text = fs.readFileSync(file, 'utf8');
  for (const line of text.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    try {
      const row = JSON.parse(s);
      if (row && row.kind) out.push(row);
    } catch {
      // 坏行跳过：台账是运行期追加的，一行坏了不该让整次核对失败。
    }
  }
  return out;
}

const OPENING = new Set(['open', 'turn_start']);
const rows = readLedger(LEDGER).filter((r) => !opt.key || r.key === opt.key);

const byKey = new Map();
for (const row of rows) {
  const key = row.key ?? '(unknown)';
  if (!byKey.has(key)) byKey.set(key, []);
  byKey.get(key).push(row);
}

const summary = [];
for (const [key, list] of byKey) {
  list.sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  const counts = Object.create(null);
  for (const row of list) counts[row.kind] = (counts[row.kind] ?? 0) + 1;

  const latencies = [];
  const unclosed = [];
  let pendingAt = 0;
  for (const row of list) {
    if (row.kind === 'plan') pendingAt = row.at ?? 0;
    else if (OPENING.has(row.kind) && pendingAt) {
      latencies.push(Math.max(0, (row.at ?? 0) - pendingAt));
      pendingAt = 0;
    } else if (row.kind === 'deny' && pendingAt) {
      // 预算/准入拒绝也算这一枪有了着落，只是没开回合。
      latencies.push(Math.max(0, (row.at ?? 0) - pendingAt));
      pendingAt = 0;
    }
  }
  if (pendingAt) unclosed.push({ at: pendingAt, ageMs: Date.now() - pendingAt });

  latencies.sort((a, b) => a - b);
  const pct = (p) => (latencies.length ? latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * p))] : 0);
  summary.push({
    key,
    events: list.length,
    counts,
    closes: latencies.length,
    latencyMs: { p50: pct(0.5), p90: pct(0.9), max: latencies.at(-1) ?? 0 },
    unclosed: unclosed.length,
    staleUnclosed: unclosed.filter((u) => u.ageMs > CLOSE_MS).length,
  });
}

summary.sort((a, b) => b.events - a.events);

if (opt.json) {
  process.stdout.write(`${JSON.stringify({ ledger: LEDGER, keys: summary, totalEvents: rows.length }, null, 2)}\n`);
} else {
  console.log(`台账：${path.relative(ROOT, LEDGER)}`);
  console.log(`事件：${rows.length} 条，会话：${summary.length} 个${opt.key ? `（只看 ${opt.key}）` : ''}`);
  for (const s of summary.slice(0, opt.limit)) {
    const c = Object.entries(s.counts).map(([k, v]) => `${k}=${v}`).join(' ');
    console.log(`  ${s.key}  ${s.events} 事件  ${c}`);
    console.log(`    计划→开回合 p50=${s.latencyMs.p50}ms p90=${s.latencyMs.p90}ms max=${s.latencyMs.max}ms；未闭合 ${s.unclosed}（其中超 ${CLOSE_MS / 1000}s ${s.staleUnclosed}）`);
  }
  const stale = summary.reduce((n, s) => n + s.staleUnclosed, 0);
  console.log(`合计未闭合且超时：${stale}`);
  if (opt.strict && stale > 0) {
    console.error('存在超过阈值仍未开回合的计划唤醒：引擎可能在丢枪。');
    process.exitCode = 1;
  }
}
