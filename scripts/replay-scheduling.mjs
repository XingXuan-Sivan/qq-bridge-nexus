#!/usr/bin/env node
// 调度台账重放：把 state/scheduling.jsonl 按会话拼回时间线，核对「计划唤醒 → 真的开回合」是否闭合。
// 用法：
//   node scripts/replay-scheduling.mjs                # 全部会话汇总
//   node scripts/replay-scheduling.mjs --key qq:group:123
//   node scripts/replay-scheduling.mjs --runs         # 额外统计在场段（run）分布
//   node scripts/replay-scheduling.mjs --strict       # 有未闭合的 plan 就 exit 1（CI 用）
//   node scripts/replay-scheduling.mjs --json
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LEDGER = path.join(ROOT, 'state', 'scheduling.jsonl');
const CLOSE_MS = 120_000;

const argv = process.argv.slice(2);
const opt = { key: null, strict: false, json: false, runs: false, limit: 200 };
for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i];
  if (a === '--key') opt.key = argv[++i];
  else if (a === '--strict') opt.strict = true;
  else if (a === '--json') opt.json = true;
  else if (a === '--runs') opt.runs = true;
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
    const at = Number(row.at) || 0;
    if (row.kind === 'plan') pendingAt = at;
    else if (OPENING.has(row.kind) && pendingAt) {
      latencies.push(Math.max(0, at - pendingAt));
      pendingAt = 0;
    } else if (row.kind === 'deny' && pendingAt) {
      // 预算/准入拒绝也算这一枪有了着落，只是没开回合。
      latencies.push(Math.max(0, at - pendingAt));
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
    runs: opt.runs ? runStatsOf(list) : null,
  });
}

/**
 * 段（run）：一次发言之后到结账之间的连续在场。
 *
 * run_start / run_end 成对出现；只有 start 没有 end 的段说明还在场里（或者进程是在段中途被
 * 掐掉的），单独计数，不当成错误——段本来就可能跨好几个回合。
 */
function runStatsOf(list) {
  const runs = new Map();
  for (const row of list) {
    const runId = Number(row.runId) || 0;
    if (!runId) continue;
    if (row.kind === 'run_start') {
      const prev = runs.get(runId) ?? {};
      runs.set(runId, {
        runId,
        startedAt: row.startedAt ?? row.at ?? prev.startedAt ?? 0,
        endedAt: prev.endedAt ?? 0,
        endReason: prev.endReason ?? '',
        exchanges: prev.exchanges ?? 1,
      });
    } else if (row.kind === 'run_end') {
      const prev = runs.get(runId) ?? { startedAt: 0, exchanges: 0 };
      const endedAt = row.at ?? 0;
      runs.set(runId, {
        runId,
        startedAt: prev.startedAt ?? 0,
        endedAt,
        endReason: typeof row.endReason === 'string' ? row.endReason : '',
        exchanges: Number(row.exchanges) || prev.exchanges || 0,
        runMs: Number.isFinite(Number(row.runMs)) ? Number(row.runMs) : Math.max(0, endedAt - (prev.startedAt ?? 0)),
      });
    }
  }
  const all = [...runs.values()];
  const ended = all.filter((r) => r.endedAt > 0);
  const exchanges = all.map((r) => r.exchanges || 0).sort((a, b) => a - b);
  const durations = ended.map((r) => (Number.isFinite(r.runMs) ? r.runMs : Math.max(0, r.endedAt - r.startedAt))).sort((a, b) => a - b);
  const reasons = Object.create(null);
  for (const r of ended) reasons[r.endReason || '(unknown)'] = (reasons[r.endReason || '(unknown)'] ?? 0) + 1;
  const pick = (arr, p) => (arr.length ? arr[Math.min(arr.length - 1, Math.floor(arr.length * p))] : 0);
  return {
    total: all.length,
    ended: ended.length,
    open: all.length - ended.length,
    exchanges: { p50: pick(exchanges, 0.5), max: exchanges.at(-1) ?? 0 },
    runMs: { p50: pick(durations, 0.5), max: durations.at(-1) ?? 0 },
    endReason: reasons,
  };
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
    if (s.runs) {
      const reasons = Object.entries(s.runs.endReason).map(([k, v]) => `${k}=${v}`).join(' ');
      console.log(`    段：${s.runs.total} 段（未结 ${s.runs.open}）；交接 p50=${s.runs.exchanges.p50} max=${s.runs.exchanges.max}；时长 p50=${s.runs.runMs.p50}ms max=${s.runs.runMs.max}ms${reasons ? `；结束原因 ${reasons}` : ''}`);
    }
  }
  const stale = summary.reduce((n, s) => n + s.staleUnclosed, 0);
  console.log(`合计未闭合且超时：${stale}`);
  if (opt.strict && stale > 0) {
    console.error('存在超过阈值仍未开回合的计划唤醒：引擎可能在丢枪。');
    process.exitCode = 1;
  }
}
