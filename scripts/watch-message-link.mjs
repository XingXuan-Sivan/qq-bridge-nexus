#!/usr/bin/env node
/**
 * 消息链路的 24 小时自检（只读）。
 *
 * 这不是仪表盘：每一条指标都对应一个已经发生过的真问题，所以这里的阈值不是拍脑袋定的
 * 目标值，而是「超过它就说明那个问题又回来了」的判据。输出给人看的那部分要能一眼回答
 * 「这 24 小时有没有出问题」，机器读的那部分（`--json`）给定时任务判断要不要叫醒人。
 *
 * 用法：
 *   node scripts/watch-message-link.mjs            # 给人看
 *   node scripts/watch-message-link.mjs --json     # 给脚本用（退出码 1 = 越界）
 *   node scripts/watch-message-link.mjs --hours 6  # 换个窗口
 */

import fs from 'node:fs';
import { readEvents } from '../src/observability/log-store.mjs';
import path from 'node:path';

const STATE_DIR = path.join(import.meta.dirname, '..', 'state');

const args = process.argv.slice(2);
const argv = new Set(args);
const hoursArg = args.indexOf('--hours');
const HOURS = hoursArg >= 0 ? Math.max(1, Number(args[hoursArg + 1]) || 24) : 24;
const sinceArg = args.indexOf('--since');
const sinceOverride = sinceArg >= 0 ? Date.parse(args[sinceArg + 1]) : NaN;
const AS_JSON = argv.has('--json');

const now = Date.now();
// 默认回看 HOURS 小时；`--since` 用来把窗口钉在「改造上线那一刻」，
// 否则前后两套链路的数会混在一起，越界与不越界都读不出意思。
const since = Number.isFinite(sinceOverride) ? sinceOverride : now - HOURS * 3600_000;

function readLines(file) {
  const full = path.join(STATE_DIR, file);
  let text = '';
  try {
    text = fs.readFileSync(full, 'utf8');
  } catch {
    return [];
  }
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      // 半行（正在写）跳过：台账是追加写的，末尾可能是半截。
    }
  }
  return rows;
}

// 调度台账用 `at`（ISO 或毫秒），模型用量行用 `t`（毫秒）：两种都要认，
// 否则 token 那一段永远静默为 0，等于没有观测。
const atOf = (row) => {
  const value = row.at ?? row.t;
  return typeof value === 'number' ? value : Date.parse(value);
};

function stat(values) {
  const list = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (!list.length) return { n: 0, p50: null, p90: null, max: null };
  const pick = (q) => list[Math.min(list.length - 1, Math.floor((list.length - 1) * q))];
  return { n: list.length, p50: pick(0.5), p90: pick(0.9), max: list.at(-1) };
}

// ── 调度台账 ────────────────────────────────────────────────────────────────
const scheduling = readEvents(path.join(STATE_DIR,'logs'), 'scheduling').filter((row) => atOf(row) >= since);
const kindOf = (row) => String(row.kind ?? '');
const deliver = scheduling.filter((row) => kindOf(row) === 'deliver');
const queue = scheduling.filter((row) => kindOf(row) === 'queue');
const drop = scheduling.filter((row) => kindOf(row) === 'drop');
const inject = scheduling.filter((row) => kindOf(row) === 'inject');
const overflowEvents = scheduling.filter((row) => kindOf(row) === 'overflow');
const piggyback = scheduling.filter((row) => kindOf(row) === 'piggyback');

// ── 出站引用台账 ────────────────────────────────────────────────────────────
// 模型自己决定引不引用，开关只负责拦下。要判断「引用是不是变少了」，
// 就得看「本来想引用、被开关拦下（dropped）」与「真的引用了（kept）」的比。
const outbound = readEvents(path.join(STATE_DIR,'logs'), 'outbound').filter((row) => atOf(row) >= since);
const quotedKept = outbound.filter((row) => row.quote === 'kept').length;
const quotedDropped = outbound.filter((row) => row.quote === 'dropped').length;
// 分母是「有内容或撤销引用的发言数」：只有 dropped 时说明开关被关了，此时引用率应为 0。
const quoteRatio = quotedKept + quotedDropped ? quotedKept / (quotedKept + quotedDropped) : null;

const byTier = {};
for (const row of deliver) {
  const tier = String(row.tier ?? 'unknown');
  (byTier[tier] ??= []).push(row);
}
const tierStats = {};
for (const [tier, rows] of Object.entries(byTier)) {
  tierStats[tier] = stat(rows.map((row) => row.latencyMs));
}
// direct 底下再分「没在跑」与「在跑时排队」：混在一起看只会得到一个被队列拖长的 p90。
// 判据用 `queuedBecause === 'busy'`——`queueMs` 对每一批被合批的唤醒都有值，
// 拿它当「忙」会把正常合批也算进排队尾巴里。
const directRows = byTier.direct ?? [];
const isBusyRow = (row) => row.queuedBecause === 'busy';
const directFree = stat(directRows.filter((row) => !isBusyRow(row)).map((row) => row.latencyMs));
const directBusy = stat(directRows.filter(isBusyRow).map((row) => row.latencyMs));
const queueWait = stat(queue.map((row) => row.queuedMs ?? row.queueMs).filter((v) => typeof v === 'number'));
// 热度是这一轮节拍的来源：只有 direct 档不带（它本来就不吃热度）。
// 台账里没有 heat 字段的行来自改动前的版本，单独记成 none，不混进三档。
const heatCounts = { idle: 0, warm: 0, hot: 0, none: 0 };
for (const row of deliver) {
  const tier = String(row.heat ?? 'none');
  heatCounts[tier in heatCounts ? tier : 'none'] += 1;
}
// 唤醒频率：只数「系统自己决定叫」的那些。direct 是有人直接找它，不该算进节流额度。
const windowHours = Math.max((now - since) / 3600_000, 1 / 60);
const passiveWakes = deliver.filter((row) => String(row.tier ?? '') !== 'direct').length;
const wakesPerHour = passiveWakes / windowHours;
const overflowPerDay = (overflowEvents.length / windowHours) * 24;

// ── 回合台账 ────────────────────────────────────────────────────────────────
const turns = readLines('logs/traces/turn-log.jsonl').filter((row) => (row.startedAt ?? 0) >= since);
const terminal = {};
const via = {};
for (const row of turns) {
  terminal[row.terminal ?? 'unknown'] = (terminal[row.terminal ?? 'unknown'] ?? 0) + 1;
  via[row.via ?? 'unknown'] = (via[row.via ?? 'unknown'] ?? 0) + 1;
}
const turnWall = stat(turns.map((row) => (row.endedAt && row.startedAt ? row.endedAt - row.startedAt : null)));

// ── 模型用量（按回合聚合） ──────────────────────────────────────────────────
const usageRows = readLines('token-usage.jsonl').filter((row) => row.k === 'turn' && atOf(row) >= since);
const byTurn = new Map();
for (const row of usageRows) {
  const id = `${row.sid}#${row.turn ?? ''}`;
  const cur = byTurn.get(id) ?? { steps: 0, miss: 0, hit: 0, output: 0 };
  cur.steps += 1;
  cur.miss += row.b?.cacheMiss ?? 0;
  cur.hit += row.b?.cacheHit ?? 0;
  cur.output += row.b?.output ?? 0;
  byTurn.set(id, cur);
}
const turnsUsage = [...byTurn.values()];
// 缓存命中按 0.1 计价：只把「真要付钱的新输入」当成本，否则 98% 命中会把结论稀释掉。
const inputEq = turnsUsage.map((row) => row.miss + 0.1 * row.hit);
const missStat = stat(turnsUsage.map((row) => row.miss));
const outputStat = stat(turnsUsage.map((row) => row.output));
const stepsStat = stat(turnsUsage.map((row) => row.steps));

// ── 提示词成本 ──────────────────────────────────────────────────────────────
// ── 在场采样 ────────────────────────────────────────────────────────────────
// presence.jsonl 每分钟每会话一行：state 不是 idle/suspended 就算「在场」。
const presenceRows = readEvents(path.join(STATE_DIR,'logs'), 'presence').filter((row) => atOf(row) >= since);
const presenceByKey = new Map();
for (const row of presenceRows) {
  const key = String(row.key ?? '');
  if (!key) continue;
  const bucket = presenceByKey.get(key) ?? { observed: 0, present: 0 };
  bucket.observed += 1;
  if (row.state && row.state !== 'idle' && row.state !== 'suspended') bucket.present += 1;
  presenceByKey.set(key, bucket);
}
const presenceObserved = [...presenceByKey.values()].reduce((sum, item) => sum + item.observed, 0);
const presencePresent = [...presenceByKey.values()].reduce((sum, item) => sum + item.present, 0);
const presenceCoverage = presenceObserved ? presencePresent / presenceObserved : null;
// 连续参与：同一会话相邻两轮间隔 ≤10 分钟、后一轮不是被点名触发的（自己接着聊）。
const turnsByKey = new Map();
for (const row of turns) {
  const key = String(row.key ?? '');
  if (!key) continue;
  const list = turnsByKey.get(key) ?? [];
  list.push(row);
  turnsByKey.set(key, list);
}
const DIRECT_REASONS = /^(private|atMention|quote|keyword)/;
let continuousTurns = 0;
for (const list of turnsByKey.values()) {
  list.sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
  for (let i = 1; i < list.length; i += 1) {
    const gap = (list[i].startedAt ?? 0) - (list[i - 1].endedAt ?? list[i - 1].startedAt ?? 0);
    if (gap > 0 && gap <= 10 * 60 * 1000 && !DIRECT_REASONS.test(String(list[i].reason ?? ''))) continuousTurns += 1;
  }
}
const presenceSummary = {
  samples: presenceObserved,
  sessions: presenceByKey.size,
  coverage: presenceCoverage,
  continuousRatio: turns.length ? continuousTurns / turns.length : null,
};

const promptRows = readLines('logs/traces/prompt-budget.jsonl').filter((row) => {
  const at = typeof row.at === 'number' ? row.at : Date.parse(row.at);
  return at >= since;
});
const promptTotal = (row) =>
  typeof row.total === 'number' ? row.total : typeof row.chars?.total === 'number' ? row.chars.total : null;
const promptStat = stat(promptRows.map(promptTotal).filter(Boolean));
const blockAvg = new Map();
for (const row of promptRows) {
  if (!Array.isArray(row.blocks)) continue;
  for (const block of row.blocks) {
    if (!block?.id || !(block.chars > 0)) continue;
    const cur = blockAvg.get(block.id) ?? { chars: 0, n: 0 };
    cur.chars += block.chars;
    cur.n += 1;
    blockAvg.set(block.id, cur);
  }
}
const topBlocks = [...blockAvg.entries()]
  .map(([id, cur]) => ({ id, avg: Math.round(cur.chars / cur.n), n: cur.n }))
  .sort((a, b) => b.avg - a.avg)
  .slice(0, 5);

// ── 判据 ────────────────────────────────────────────────────────────────────
const leaseShare = turns.length ? (via.lease ?? 0) / turns.length : 0;
// 注入是「回合在跑时提前看见」的尽力而为：命中率低说明 DSH 侧拼接没成，等于这条优化没生效。
const injectRatio = queue.length ? inject.filter((row) => row.ok !== false).length / queue.length : null;

const checks = [
  {
    id: 'direct_p90',
    label: '直呼响应 p90',
    value: directFree.p90,
    unit: 'ms',
    limit: 5000,
    detail: `没在跑的会话里，direct 档 p90 应 ≤ 5s（当前 n=${directFree.n}）`,
  },
  {
    id: 'queue_tail',
    label: '忙时排队 p90',
    value: directBusy.p90,
    unit: 'ms',
    limit: 30_000,
    detail: '回合在跑时新消息排队 p90 应 ≤ 30s；超了说明注入没接住或回合太长',
  },
  {
    id: 'lease_share',
    label: '靠超时兜底的回合占比',
    value: leaseShare,
    unit: 'ratio',
    limit: 0.05,
    detail: 'via=lease 超过 5% 说明平台 turn-end 在丢，每轮都在多等一次',
  },
  {
    id: 'timeout_turns',
    label: '被判超时的回合',
    value: terminal.timeout ?? 0,
    unit: 'count',
    limit: 0,
    detail: '出现即要回看：多半是长工具又被当成回合死亡',
  },
  {
    id: 'overflow',
    label: '消息被挤出未读缓冲',
    value: overflowEvents.length,
    unit: 'count',
    // 按窗口折算：改造后基准约 0.33 条/小时，留一倍余量；短窗口下至少允许 5 条。
    limit: Math.max(5, Math.ceil(((now - since) / 3600_000) * 0.7)),
    detail: '每小时超过 0.7 条说明缓冲上限或摘要唤醒有退步（改造后基准约 0.33/h）',
  },
  {
    id: 'miss_per_turn',
    label: '每回合新输入',
    value: missStat.p50,
    unit: 'tokens',
    limit: 36_000,
    detail: '改造后中位数约 28k；超过 36k 说明提示词又变长或快照没分级',
  },
  {
    id: 'inject_ratio',
    label: '回合内注入命中率',
    value: injectRatio,
    unit: 'ratio',
    limit: 0.5,
    detail: '低于 50% 说明注入没送达（DSH 拒绝拼接），白排了一次队',
  },
  {
    id: 'wakes_per_hour',
    label: '被动唤醒频率',
    value: wakesPerHour,
    unit: 'perhour',
    // 热档上限 12 次/时；direct 档是有人找它，不计入。
    limit: 12,
    detail: '非 direct 的投递每小时超过 12 次说明热度限流没生效，群会被它刷',
  },
  {
    id: 'overflow_per_day',
    label: '消息挤出（折合一天）',
    value: overflowPerDay,
    unit: 'count',
    limit: 165,
    detail: '窗口拉到 20 条 + 后 6 条全文之后，一天挤出应 ≤ 165 条（改造前 825）',
  },
  {
    id: 'quote_ratio',
    label: '群聊引用率',
    value: quoteRatio,
    unit: 'ratio',
    // 只做上限：引用是拐杖，接最新一句时不该挂；被开关关掉时应该直接掉到 0。
    limit: 0.4,
    detail: '超过 40% 说明又在「每条都引用」；被开关关掉却还有 kept，说明开关没生效',
  },
];

const breached = checks.filter((check) => {
  if (check.value == null) return false;
  if (check.unit === 'count') return check.value > check.limit;
  return check.value > check.limit;
});

  const fmt = (check) => {
    if (check.value == null) return '样本不足';
    if (check.unit === 'ms') return `${Math.round(check.value)}ms（上限 ${check.limit}ms）`;
    if (check.unit === 'ratio') return `${(check.value * 100).toFixed(1)}%（上限 ${(check.limit * 100).toFixed(0)}%）`;
    if (check.unit === 'perhour') return `${check.value.toFixed(1)} 次/时（上限 ${check.limit}）`;
    if (check.unit === 'tokens') return `${Math.round(check.value).toLocaleString()}（上限 ${check.limit.toLocaleString()}）`;
    return `${Math.round(check.value)}（上限 ${check.limit}）`;
  };

const summary = {
  windowHours: HOURS,
  since: new Date(since).toISOString(),
  samples: {
    turns: turns.length,
    usageTurns: turnsUsage.length,
    deliver: deliver.length,
    queue: queue.length,
    inject: inject.length,
    drop: drop.length,
    piggyback: piggyback.length,
    promptWakes: promptRows.length,
  },
  latency: { byTier: tierStats, directFree, directBusy, queueWait },
  heat: heatCounts,
  pace: { passiveWakes, wakesPerHour, overflowPerDay },
  presence: presenceSummary,
  quote: { kept: quotedKept, dropped: quotedDropped, ratio: quoteRatio },
  turnEnd: { terminal, via, leaseShare, wallMs: turnWall },
  tokens: { steps: stepsStat, missPerTurn: missStat, outputPerTurn: outputStat, inputEqTotal: Math.round(inputEq.reduce((a, b) => a + b, 0)) },
  prompt: { chars: promptStat, topBlocks },
  checks: checks.map((check) => ({
    id: check.id,
    label: check.label,
    value: check.value,
    limit: check.limit,
    unit: check.unit,
    ok: !breached.includes(check),
    detail: check.detail,
  })),
  breached: breached.map((check) => check.id),
};

if (AS_JSON) {
  console.log(JSON.stringify(summary, null, 2));
} else {
  const line = (label, text) => console.log(`${label.padEnd(22, ' ')} ${text}`);
  console.log(`消息链路自检 · 最近 ${HOURS} 小时（起点 ${new Date(since).toISOString()}）`);
  console.log('');
  line('回合', `${turns.length} 个（台账 ${turnsUsage.length} 个有模型用量）`);
  line('终态', Object.entries(terminal).map(([key, value]) => `${key} ${value}`).join(' / ') || '无');
  line('结账路径', Object.entries(via).map(([key, value]) => `${key} ${value}`).join(' / ') || '无');
  line('回合墙钟 p50/p90', `${turnWall.p50 ?? '—'} / ${turnWall.p90 ?? '—'} ms`);
  console.log('');
  line('直呼（没在跑）', `n=${directFree.n} p50 ${directFree.p50 ?? '—'} p90 ${directFree.p90 ?? '—'} ms`);
  line('直呼（在跑排队）', `n=${directBusy.n} p50 ${directBusy.p50 ?? '—'} p90 ${directBusy.p90 ?? '—'} ms`);
  line('排队等待', `n=${queueWait.n} p50 ${queueWait.p50 ?? '—'} p90 ${queueWait.p90 ?? '—'} ms`);
  line('投递（按档位）', Object.entries(tierStats).map(([tier, value]) => `${tier} n=${value.n} p50 ${value.p50 ?? '—'}`).join(' / ') || '无');
  line('投递（按热度）', `idle ${heatCounts.idle} / warm ${heatCounts.warm} / hot ${heatCounts.hot}${heatCounts.none ? ` / 未记 ${heatCounts.none}` : ''}`);
  line('被动唤醒频率', `${wakesPerHour.toFixed(1)} 次/时（${passiveWakes} 次非 direct 投递）`);
  line('引用率', quoteRatio == null ? '样本不足' : `${(quoteRatio * 100).toFixed(1)}%（引用 ${quotedKept} / 被开关拦下 ${quotedDropped}）`);
  console.log('');
  line('排队 / 注入 / 丢弃', `${queue.length} / ${inject.length} / ${drop.length}`);
  line('消息挤出（overflow）', `${overflowEvents.length} 条`);
  console.log('');
  line('每回合步数', `p50 ${stepsStat.p50 ?? '—'} / p90 ${stepsStat.p90 ?? '—'}`);
  line('每回合新输入', `p50 ${missStat.p50?.toLocaleString() ?? '—'} / p90 ${missStat.p90?.toLocaleString() ?? '—'}`);
  line('每回合输出', `p50 ${outputStat.p50 ?? '—'}`);
  line('唤醒提示词', `p50 ${promptStat.p50 ?? '—'} / p90 ${promptStat.p90 ?? '—'} 字（n=${promptRows.length}）`);
  if (topBlocks.length) {
    line('最贵的块', topBlocks.map((block) => `${block.id} ${block.avg}`).join(' / '));
  }
  console.log('');
  if (!breached.length) {
    console.log('结论：无越界。');
  } else {
    console.log('结论：有指标越界 ——');
    for (const check of breached) {
      console.log(`  · ${check.label}：${fmt(check)} —— ${check.detail}`);
    }
  }
}

process.exit(breached.length ? 1 : 0);
