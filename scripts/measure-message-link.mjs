#!/usr/bin/env node
// 消息链路基线测量。
//
// 用途：重构前后要比的是同一组数，不能凭印象。这里只读运行台账
// （state/*.jsonl）与 DSH 会话归档，算成一份固定的 JSON，供改造后逐项对比。
//
// 不打印、不落盘任何消息正文：会话归档里只取事件类型、工具名、时间戳。
//
// 用法：
//   node scripts/measure-message-link.mjs
//   node scripts/measure-message-link.mjs --sessions "C:\Users\x\.dsh\sessions\--...--"
//   node scripts/measure-message-link.mjs --since 2026-11-17T00:00:00Z --out state/message-link-baseline.json

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATE = path.join(ROOT, 'state');

function argOf(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const next = process.argv[i + 1];
  return next && !next.startsWith('--') ? next : true;
}

const SINCE = (() => {
  const raw = argOf('since', null);
  if (!raw || raw === true) return 0;
  const at = Date.parse(raw);
  return Number.isFinite(at) ? at : 0;
})();

const OUT = String(argOf('out', path.join(STATE, 'message-link-baseline.json')));

function readJsonl(file) {
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      rows.push(JSON.parse(trimmed));
    } catch {
      // 台账是追加写的，最后一行可能是半条，忽略即可。
    }
  }
  return rows;
}

function pick(list, q) {
  if (!list.length) return null;
  const sorted = [...list].sort((a, b) => a - b);
  const at = Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * q)));
  return sorted[at];
}

function stat(list) {
  if (!list.length) return { n: 0, p50: null, p90: null, p99: null, max: null, sum: null, mean: null };
  const sum = list.reduce((a, b) => a + b, 0);
  return {
    n: list.length,
    p50: pick(list, 0.5),
    p90: pick(list, 0.9),
    p99: pick(list, 0.99),
    max: Math.max(...list),
    sum,
    mean: Math.round(sum / list.length),
  };
}

function atOf(value) {
  if (typeof value === 'number') return value;
  const parsed = Date.parse(String(value ?? ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

// ── 1. token 台账：每个模型 step 一行 ────────────────────────────────────
function measureTokens() {
  const rows = readJsonl(path.join(STATE, 'token-usage.jsonl')).filter((row) => atOf(row.t) >= SINCE);
  const turns = new Map();
  for (const row of rows) {
    const id = `${row.sid ?? ''}#${row.turn ?? ''}`;
    const bucket = turns.get(id) ?? { steps: 0, miss: 0, hit: 0, output: 0, reasoning: 0 };
    bucket.steps += 1;
    bucket.miss += Number(row.b?.cacheMiss ?? 0);
    bucket.hit += Number(row.b?.cacheHit ?? 0);
    bucket.output += Number(row.b?.output ?? 0);
    bucket.reasoning += Number(row.b?.reasoning ?? 0);
    turns.set(id, bucket);
  }
  const list = [...turns.values()];
  return {
    steps: stat(rows.map((row) => 1)),
    turnCount: list.length,
    stepPerTurn: stat(list.map((item) => item.steps)),
    cacheMiss: list.reduce((a, b) => a + b.miss, 0),
    cacheHit: list.reduce((a, b) => a + b.hit, 0),
    cacheHitRate: (() => {
      const hit = list.reduce((a, b) => a + b.hit, 0);
      const miss = list.reduce((a, b) => a + b.miss, 0);
      return hit + miss ? Number((hit / (hit + miss)).toFixed(4)) : null;
    })(),
    output: list.reduce((a, b) => a + b.output, 0),
    missPerTurn: stat(list.map((item) => item.miss)),
    outputPerTurn: stat(list.map((item) => item.output)),
    stepHistogram: (() => {
      const out = {};
      for (const item of list) {
        const bucket = item.steps >= 20 ? '20+' : String(item.steps);
        out[bucket] = (out[bucket] ?? 0) + 1;
      }
      return out;
    })(),
  };
}

// ── 2. 调度台账：唤醒与投递 ──────────────────────────────────────────────
function measureScheduling() {
  const rows = readJsonl(path.join(STATE, 'scheduling.jsonl')).filter((row) => atOf(row.at) >= SINCE);
  const byKind = {};
  const byKindMessages = {};
  const deliverByReason = new Map();
  const latency = [];
  for (const row of rows) {
    const kind = String(row.kind ?? 'unknown');
    // 按「事件条数」算，不按 count 求和：backlog 的 count 是当时的未读数，不是事件数。
    byKind[kind] = (byKind[kind] ?? 0) + 1;
    if (Number.isFinite(Number(row.count))) byKindMessages[kind] = (byKindMessages[kind] ?? 0) + Number(row.count);
    if (kind !== 'deliver') continue;
    const ms = Number(row.latencyMs);
    if (!Number.isFinite(ms)) continue;
    latency.push(ms);
    const reason = String(row.reason ?? 'unknown');
    const bucket = deliverByReason.get(reason) ?? [];
    bucket.push(ms);
    deliverByReason.set(reason, bucket);
  }
  return {
    events: rows.length,
    byKind,
    byKindMessages,
    deliver: stat(latency),
    deliverOver10s: latency.filter((ms) => ms >= 10_000).length,
    deliverOver60s: latency.filter((ms) => ms >= 60_000).length,
    deliverByReason: Object.fromEntries([...deliverByReason.entries()].map(([reason, list]) => [reason, stat(list)])),
    // 台账现在没有排队归因字段：这三个数在 B0 上线前恒为 null，用于验证补埋点是否生效。
    queuedBecause: rows.some((row) => Object.hasOwn(row, 'queuedBecause')) ? 'present' : 'absent',
  };
}

// ── 3. 提示词台账：每轮注入的字符量（按块） ──────────────────────────────
function measurePromptBudget() {
  const rows = readJsonl(path.join(STATE, 'prompt-budget.jsonl')).filter((row) => atOf(row.at) >= SINCE);
  const totals = rows.map((row) => Number(row.total ?? 0)).filter((n) => n > 0);
  const modes = {};
  const blockChars = new Map();
  for (const row of rows) {
    for (const block of Array.isArray(row.blocks) ? row.blocks : []) {
      const label = `${block.id}:${block.mode}`;
      modes[label] = (modes[label] ?? 0) + 1;
      const bucket = blockChars.get(block.id) ?? [];
      bucket.push(Number(block.chars) || 0);
      blockChars.set(block.id, bucket);
    }
  }
  return {
    wakes: rows.length,
    totalChars: stat(totals),
    modes,
    byReason: (() => {
      const map = new Map();
      for (const row of rows) {
        const reason = String(row.reason ?? 'unknown');
        const bucket = map.get(reason) ?? [];
        bucket.push(Number(row.total ?? 0));
        map.set(reason, bucket);
      }
      return Object.fromEntries([...map.entries()].map(([reason, list]) => [reason, stat(list)]));
    })(),
    blocks: Object.fromEntries([...blockChars.entries()].map(([id, list]) => [id, stat(list)])),
    // 按块记账的判据：行里有非空 blocks 数组。
    perBlock: rows.some((row) => Array.isArray(row.blocks) && row.blocks.length > 0) ? 'present' : 'absent',
  };
}

// ── 3b. 回合台账：结束信号、步数、工具次数 ──────────────────────────────
function measureTurnLog() {
  const rows = readJsonl(path.join(STATE, 'turn-log.jsonl')).filter((row) => atOf(row.startedAt) >= SINCE);
  const terminal = {};
  const via = {};
  const byReason = new Map();
  for (const row of rows) {
    terminal[row.terminal ?? 'unknown'] = (terminal[row.terminal ?? 'unknown'] ?? 0) + 1;
    via[row.via ?? 'none'] = (via[row.via ?? 'none'] ?? 0) + 1;
    const reason = String(row.reason || 'unspecified');
    const bucket = byReason.get(reason) ?? [];
    bucket.push(Number(row.steps) || 0);
    byReason.set(reason, bucket);
  }
  return {
    turns: rows.length,
    terminal,
    via,
    steps: stat(rows.map((row) => Number(row.steps) || 0)),
    toolCalls: stat(rows.map((row) => Number(row.toolCalls) || 0)),
    promptChars: stat(rows.map((row) => Number(row.promptChars) || 0)),
    byReason: Object.fromEntries([...byReason.entries()].map(([reason, list]) => [reason, stat(list)])),
    present: rows.length > 0 ? 'present' : 'absent',
  };
}

// ── 4. DSH 会话归档：回合内的工具行为 ────────────────────────────────────
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

// 归档是多帧 zstd：拼起来才是一条完整的事件流。
function readArchive(file) {
  const buf = fs.readFileSync(file);
  const offsets = [];
  let cursor = 0;
  for (;;) {
    const at = buf.indexOf(ZSTD_MAGIC, cursor);
    if (at < 0) break;
    offsets.push(at);
    cursor = at + 1;
  }
  if (!offsets.length) throw new Error('不是 zstd 归档');
  let text = '';
  for (let i = 0; i < offsets.length; i += 1) {
    const start = offsets[i];
    const end = i + 1 < offsets.length ? offsets[i + 1] : buf.length;
    try {
      text += zlib.zstdDecompressSync(buf.subarray(start, end)).toString('utf8');
    } catch {
      // 文件正在写时最后一段可能残缺。
    }
  }
  return text;
}

function defaultSessionDirs() {
  const base = path.join(os.homedir(), '.dsh', 'sessions');
  let entries = [];
  try {
    entries = fs.readdirSync(base, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory() && entry.name.includes('qq-bridge-nexus'))
    .map((entry) => path.join(base, entry.name));
}

function measureTurns(dirList) {
  const toolCalls = {};
  const readOps = {};
  const waits = [];
  const waitsByPurpose = { messages: [], reply: [] };
  const otherDurations = [];
  const turns = [];
  let sessions = 0;
  let events = 0;
  let turnEnds = 0;

  for (const dir of dirList) {
    let files = [];
    try {
      files = fs.readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => path.join(dir, entry.name, 'session.v4.jsonl.zstd'));
    } catch {
      continue;
    }
    for (const file of files) {
      if (!fs.existsSync(file)) continue;
      let text = '';
      try {
        text = readArchive(file);
      } catch {
        continue;
      }
      sessions += 1;
      // 工具的入参是一条 JSON 字符串；结果带 toolCallId，可以精确配对，不靠顺序猜。
      const pendingById = new Map();
      const pendingByOrder = [];
      let current = null;
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let event;
        try {
          event = JSON.parse(trimmed);
        } catch {
          continue;
        }
        events += 1;
        const at = atOf(event.time);
        if (at && at < SINCE) continue;
        if (event.type === 'turn/start') {
          current = { tools: 0, waitMs: 0 };
          turns.push(current);
        } else if (event.type === 'turn/end') {
          turnEnds += 1;
          current = null;
        } else if (event.type === 'tool/call') {
          const name = String(event.data?.name ?? 'unknown').replace(/^mcp__[^_]+__/, '');
          const rawArgs = event.data?.arguments;
          let args = rawArgs;
          if (typeof rawArgs === 'string') {
            try {
              args = JSON.parse(rawArgs);
            } catch {
              args = null;
            }
          }
          const op = args && typeof args === 'object' ? args.op : undefined;
          toolCalls[name] = (toolCalls[name] ?? 0) + 1;
          if (name === 'read_messages') readOps[String(op ?? 'unknown')] = (readOps[String(op ?? 'unknown')] ?? 0) + 1;
          const entry = { name, op, at, purpose: args?.purpose, callId: event.data?.callId };
          if (entry.callId) pendingById.set(String(entry.callId), entry);
          pendingByOrder.push(entry);
          if (current) current.tools += 1;
        } else if (event.type === 'tool/result') {
          const callId = event.data?.message?.toolCallId ?? event.data?.toolCallId;
          let done = callId ? pendingById.get(String(callId)) : undefined;
          if (done) {
            pendingById.delete(String(callId));
            const idx = pendingByOrder.indexOf(done);
            if (idx >= 0) pendingByOrder.splice(idx, 1);
          } else {
            done = pendingByOrder.shift();
          }
          if (!done || !done.at || !at) continue;
          const ms = at - done.at;
          if (!Number.isFinite(ms) || ms < 0) continue;
          if (done.name === 'read_messages' && done.op === 'wait_for_messages') {
            waits.push(ms);
            const purpose = done.purpose === 'reply' ? 'reply' : 'messages';
            waitsByPurpose[purpose].push(ms);
            if (current) current.waitMs += ms;
          } else {
            otherDurations.push(ms);
          }
        }
      }
    }
  }

  const perTurnTools = turns.map((item) => item.tools);
  return {
    sessions,
    events,
    turns: turns.length,
    turnEnds,
    tools: toolCalls,
    readOps,
    wait: stat(waits),
    waitTotalMs: waits.reduce((a, b) => a + b, 0),
    waitOver60s: waits.filter((ms) => ms >= 60_000).length,
    waitOver240s: waits.filter((ms) => ms >= 240_000).length,
    waitByPurpose: { messages: stat(waitsByPurpose.messages), reply: stat(waitsByPurpose.reply) },
    otherTool: stat(otherDurations),
    toolsPerTurn: stat(perTurnTools),
    turnsWithLongWait: turns.filter((item) => item.waitMs >= 120_000).length,
  };
}

const result = {
  generatedAt: new Date().toISOString(),
  window: { since: SINCE ? new Date(SINCE).toISOString() : 'all', until: new Date().toISOString() },
  token: measureTokens(),
  scheduling: measureScheduling(),
  prompt: measurePromptBudget(),
  turnLog: measureTurnLog(),
  turns: measureTurns((() => {
    const explicit = argOf('sessions', null);
    if (typeof explicit === 'string') return [explicit];
    return defaultSessionDirs();
  })()),
};

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, `${JSON.stringify(result, null, 2)}\n`, 'utf8');

function line(label, value) {
  return `${label.padEnd(26, ' ')}${value}`;
}

console.log(`基线已写入 ${path.relative(ROOT, OUT)}（窗口：${result.window.since} → ${result.window.until}）`);
console.log('');
console.log(line('turn 数', result.token.turnCount));
console.log(line('step/turn p50 / p90 / max', `${result.token.stepPerTurn.p50} / ${result.token.stepPerTurn.p90} / ${result.token.stepPerTurn.max}`));
console.log(line('cache 命中率', result.token.cacheHitRate));
console.log(line('单轮输入 miss 均值', result.token.missPerTurn.mean));
console.log(line('投递延迟 p50 / p90', `${result.scheduling.deliver.p50} / ${result.scheduling.deliver.p90} ms`));
console.log(line('调度事件（按类型）', JSON.stringify(result.scheduling.byKind)));
console.log(line('唤醒提示词字符 p50', result.prompt.totalChars.p50));
console.log(line('会话 / 回合', `${result.turns.sessions} / ${result.turns.turns}`));
console.log(line('wait 次数 / 累计', `${result.turns.wait.n} / ${Math.round(result.turns.waitTotalMs / 60000)} 分钟`));
console.log(line('wait p50 / p90 / max', `${result.turns.wait.p50} / ${result.turns.wait.p90} / ${result.turns.wait.max} ms`));
console.log(line('wait 超 60s / 240s', `${result.turns.waitOver60s} / ${result.turns.waitOver240s}`));
console.log(line('其它工具均值', `${result.turns.otherTool.mean} ms`));
console.log(line('工具/回合 p50 / max', `${result.turns.toolsPerTurn.p50} / ${result.turns.toolsPerTurn.max}`));
