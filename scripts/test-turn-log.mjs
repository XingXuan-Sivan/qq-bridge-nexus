// 回合台账：开账、收尾、步数与工具计数、turn-end 丢了时的兜底结账。
// 纯单元测试，只碰临时目录，不启动桥接。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTurnLog } from '../src/observability/turn-log.mjs';

const BASE = Date.parse('2026-11-24T00:00:00Z');

function tmpLog(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turn-log-'));
  const file = path.join(dir, 'turn-log.jsonl');
  let now = BASE;
  const log = createTurnLog({ file, now: () => now, ...opts });
  return {
    file,
    log,
    advance: (ms) => { now += ms; },
    rows: () => {
      if (!fs.existsSync(file)) return [];
      return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
    },
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

test('开账 → 收尾写一行，步数与工具次数按会话各自累计', (t) => {
  const h = tmpLog();
  t.after(h.cleanup);
  const turnId = h.log.start({ key: 'qq:group:1', sessionId: 's1', reason: 'atMention', tier: 'direct', promptChars: 1234 });
  assert.ok(turnId, '开账返回 turnId');
  assert.equal(h.log.turnIdOf('s1'), turnId);
  h.log.noteStep('s1');
  h.log.noteStep('s1');
  h.log.noteToolCall('s1');
  // 别的会话的事件不能算到这一轮头上。
  h.log.noteStep('s2');
  h.advance(5000);
  const row = h.log.finish('s1', { terminal: 'completed', via: 'turn/end' });
  assert.equal(row.terminal, 'completed');
  assert.equal(row.steps, 2);
  assert.equal(row.toolCalls, 1);
  assert.equal(row.promptChars, 1234);
  assert.equal(row.reason, 'atMention');
  assert.equal(row.tier, 'direct');
  assert.equal(row.endedAt - row.startedAt, 5000);
  assert.equal(h.log.turnIdOf('s1'), null, '收尾后不再有在途回合');
  assert.equal(h.rows().length, 1);
  assert.equal(h.rows()[0].turnId, turnId);
});

test('turn-end 丢了：同一会话再开一轮时，上一轮按 unknown/superseded 结掉', (t) => {
  const h = tmpLog();
  t.after(h.cleanup);
  const first = h.log.start({ key: 'qq:group:1', sessionId: 's1', reason: 'poke', tier: 'direct', promptChars: 10 });
  h.advance(60_000);
  const second = h.log.start({ key: 'qq:group:1', sessionId: 's1', reason: 'backlog', tier: 'ambient', promptChars: 20 });
  assert.notEqual(first, second);
  const rows = h.rows();
  assert.equal(rows.length, 1, '上一轮已经落盘');
  assert.equal(rows[0].turnId, first);
  assert.equal(rows[0].terminal, 'unknown');
  assert.equal(rows[0].via, 'superseded');
  h.log.finish('s1', { terminal: 'silent', via: 'turn/end' });
  assert.equal(h.rows()[1].terminal, 'silent', '终态值原样落盘');
});

test('开启就超过租约上限的回合会被 sweep 成 timeout/lease', (t) => {
  const h = tmpLog({ openTimeoutMs: 60_000 });
  t.after(h.cleanup);
  h.log.start({ key: 'qq:group:1', sessionId: 's1', reason: 'atMention', tier: 'direct', promptChars: 1 });
  h.advance(21 * 60_000);
  // 没有新回合也没有 turn-end：下一次开账时的 sweep 负责结账。
  h.log.start({ key: 'qq:group:1', sessionId: 's2', reason: 'atMention', tier: 'direct', promptChars: 1 });
  const rows = h.rows();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].sessionId, 's1');
  assert.equal(rows[0].terminal, 'timeout');
  assert.equal(rows[0].via, 'lease');
});

test('没收尾就没有行；缺 sessionId/key 时不开账', (t) => {
  const h = tmpLog();
  t.after(h.cleanup);
  assert.equal(h.log.start({ key: 'qq:group:1', sessionId: '', reason: 'poke' }), null);
  assert.equal(h.log.start({ key: '', sessionId: 's1', reason: 'poke' }), null);
  h.log.start({ key: 'qq:group:1', sessionId: 's1', reason: 'poke', tier: 'direct', promptChars: 5 });
  assert.equal(h.rows().length, 0, '回合还在跑，台账里没有半行');
  assert.equal(h.log.finish('s9', { terminal: 'completed' }), null, '没有在途回合时收尾是空操作');
});

test('超过体积上限时轮转到 .1（只留一份旧文件，最新的行一定在）', (t) => {
  const h = tmpLog({ maxBytes: 400 });
  t.after(h.cleanup);
  for (let i = 0; i < 6; i += 1) {
    h.log.start({ key: 'qq:group:1', sessionId: `s${i}`, reason: 'poke', tier: 'direct', promptChars: i });
    h.log.finish(`s${i}`, { terminal: 'completed', via: 'turn/end' });
  }
  assert.ok(fs.existsSync(`${h.file}.1`), '超过上限要轮转');
  const previous = fs.readFileSync(`${h.file}.1`, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const current = fs.readFileSync(h.file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const all = [...previous, ...current];
  assert.ok(all.length >= 2 && all.length <= 6, `两份文件合计 ${all.length} 行`);
  assert.equal(current.at(-1).promptChars, 5, '最新的回合一定还在当前文件里');
  assert.deepEqual(current.map((row) => row.terminal), current.map(() => 'completed'), '落盘的行都是完整行');
});
