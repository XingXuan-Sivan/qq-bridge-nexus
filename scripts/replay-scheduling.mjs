#!/usr/bin/env node
// 调度台账重放：把 state/logs/nexus/ 按会话拼回时间线，核对「计划唤醒 → 真的开回合」是否闭合。
// 用法：
//   node scripts/replay-scheduling.mjs                # 全部会话汇总
//   node scripts/replay-scheduling.mjs --key qq:group:123
//   node scripts/replay-scheduling.mjs --runs         # 额外统计在场段（run）分布
//   node scripts/replay-scheduling.mjs --calibration  # 校准口径：唤醒密度、回看、跳过率（P5）
//   node scripts/replay-scheduling.mjs --strict       # 有未闭合的 plan 就 exit 1（CI 用）
//   node scripts/replay-scheduling.mjs --json
import fs from 'node:fs';
import { logRef } from '../src/observability/runtime-logs.mjs';
import { readEvents } from '../src/observability/log-store.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LEDGER = path.join(ROOT, 'state', 'logs');
const CLOSE_MS = 120_000;

const argv = process.argv.slice(2);
const opt = { key: null, strict: false, json: false, runs: false, calibration: false, ledger: LEDGER, limit: 200, since: 0, until: 0 };
for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i];
  if (a === '--key') opt.key = argv[++i];
  else if (a === '--strict') opt.strict = true;
  else if (a === '--json') opt.json = true;
  else if (a === '--runs') opt.runs = true;
  else if (a === '--calibration') { opt.calibration = true; opt.runs = true; }
  else if (a === '--ledger') opt.ledger = path.resolve(argv[++i] ?? '');
  else if (a === '--limit') opt.limit = Number(argv[++i]) || 200;
  else if (a === '--since') opt.since = Date.parse(argv[++i] ?? '') || 0;
  else if (a === '--until') opt.until = Date.parse(argv[++i] ?? '') || 0;
}

function readLedger(file) {
  if (file === LEDGER) return readEvents(file,'scheduling');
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
// `--since/--until` 用来只回放一个窗口（比如切到 social-v1 的那几个小时）：
// 台账是追加写的，整本一起算会把之前形态的数据掺进来，密度就被稀释了。
const inWindow = (row) => {
  const at = Number(row.at) || Date.parse(row.at) || 0;
  if (opt.since && at < opt.since) return false;
  if (opt.until && at > opt.until) return false;
  return true;
};
const selectedKey = opt.key && opt.ledger===LEDGER && !/^[a-f0-9]{12}$/.test(opt.key) ? logRef(opt.key) : opt.key;
const rows = readLedger(opt.ledger).filter((r) => inWindow(r) && (!selectedKey || r.key === selectedKey));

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
    calibration: opt.calibration ? calibrationOf(list) : null,
  });
}

/**
 * 校准口径（P5）：v1 / v2 的形态差异不只在参数，而在「多久开一次枪、段里多久看一次、跳过多大比例」。
 *
 *   · 唤醒密度：`open` / `turn_start` 次数 ÷ 台账覆盖的小时数；
 *   · 段内回看：`run_check` 次数 ÷ 段数，以及同一段内相邻两次回看的间隔；
 *   · 跳过率：节奏台账里 `pace` 行中 `action=hold` 且 `code=pace_skip` 的比例；
 *   · 段长与退场原因由 `--runs` 一起给出。
 */
function calibrationOf(list) {
  const first = Number(list[0]?.at) || 0;
  const last = Number(list.at(-1)?.at) || 0;
  const hours = first && last > first ? (last - first) / 3_600_000 : 0;

  const opens = list.filter((r) => OPENING.has(r.kind)).length;
  const paceRows = list.filter((r) => r.kind === 'pace');
  const skipped = paceRows.filter((r) => r.action === 'hold' && r.code === 'pace_skip').length;
  const skippedBy = Object.create(null);
  for (const r of paceRows) {
    if (r.action !== 'hold') continue;
    skippedBy[r.code || '(unknown)'] = (skippedBy[r.code || '(unknown)'] ?? 0) + 1;
  }

  const checksByRun = new Map();
  for (const r of list) {
    if (r.kind !== 'run_check') continue;
    const runId = Number(r.runId) || 0;
    if (!runId) continue;
    if (!checksByRun.has(runId)) checksByRun.set(runId, []);
    checksByRun.get(runId).push(Number(r.at) || 0);
  }
  const gaps = [];
  for (const ats of checksByRun.values()) {
    ats.sort((a, b) => a - b);
    for (let i = 1; i < ats.length; i += 1) gaps.push(Math.max(0, ats[i] - ats[i - 1]));
  }
  gaps.sort((a, b) => a - b);
  const pick = (arr, p) => (arr.length ? arr[Math.min(arr.length - 1, Math.floor(arr.length * p))] : 0);

  return {
    hours: Math.round(hours * 100) / 100,
    opensPerHour: hours > 0 ? Math.round((opens / hours) * 10) / 10 : 0,
    paceTotal: paceRows.length,
    skipRate: paceRows.length ? Math.round((skipped / paceRows.length) * 1000) / 1000 : 0,
    holdCodes: skippedBy,
    checks: { runs: checksByRun.size, perRun: checksByRun.size ? Math.round(([...checksByRun.values()].reduce((n, a) => n + a.length, 0) / checksByRun.size) * 10) / 10 : 0 },
    checkGapMs: { p50: pick(gaps, 0.5), max: gaps.at(-1) ?? 0 },
  };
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
  process.stdout.write(`${JSON.stringify({ ledger: opt.ledger, keys: summary, totalEvents: rows.length }, null, 2)}\n`);
} else {
  console.log(`台账：${path.relative(ROOT, opt.ledger)}`);
  console.log(`事件：${rows.length} 条，会话：${summary.length} 个${opt.key ? `（只看 ${opt.key}）` : ''}`);
  for (const s of summary.slice(0, opt.limit)) {
    const c = Object.entries(s.counts).map(([k, v]) => `${k}=${v}`).join(' ');
    console.log(`  ${s.key}  ${s.events} 事件  ${c}`);
    console.log(`    计划→开回合 p50=${s.latencyMs.p50}ms p90=${s.latencyMs.p90}ms max=${s.latencyMs.max}ms；未闭合 ${s.unclosed}（其中超 ${CLOSE_MS / 1000}s ${s.staleUnclosed}）`);
    if (s.runs) {
      const reasons = Object.entries(s.runs.endReason).map(([k, v]) => `${k}=${v}`).join(' ');
      console.log(`    段：${s.runs.total} 段（未结 ${s.runs.open}）；交接 p50=${s.runs.exchanges.p50} max=${s.runs.exchanges.max}；时长 p50=${s.runs.runMs.p50}ms max=${s.runs.runMs.max}ms${reasons ? `；结束原因 ${reasons}` : ''}`);
    }
    if (s.calibration) {
      const c = s.calibration;
      const codes = Object.entries(c.holdCodes).map(([k, v]) => `${k}=${v}`).join(' ');
      console.log(`    校准：${c.hours}h 内唤醒 ${c.opensPerHour}/h；段内回看 ${c.checks.perRun} 次/段（间隔 p50=${c.checkGapMs.p50}ms max=${c.checkGapMs.max}ms）；跳过率 ${(c.skipRate * 100).toFixed(1)}%（${codes || '无'}）`);
    }
  }
  const stale = summary.reduce((n, s) => n + s.staleUnclosed, 0);
  console.log(`合计未闭合且超时：${stale}`);
  if (opt.strict && stale > 0) {
    console.error('存在超过阈值仍未开回合的计划唤醒：引擎可能在丢枪。');
    process.exitCode = 1;
  }
}
