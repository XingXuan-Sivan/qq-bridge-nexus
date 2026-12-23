// 唤醒提示词台账：窗口统计、超阈值计数、按块聚合、最后一条、轮转与坏行隔离。
// 纯单元测试，只碰临时目录，不启动桥接。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPromptBudgetLog } from '../src/prompt-budget.mjs';

const HOUR = 3600_000;
const BASE = Date.parse('2026-11-18T00:00:00Z');

function tmpLog(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-budget-'));
  const file = path.join(dir, 'prompt-budget.jsonl');
  const log = createPromptBudgetLog({ file, ...opts });
  return { file, log, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function block(id, chars, mode = 'full', status = 'injected', owner = 'core', slot = 'behavior') {
  return { id, owner, slot, status, mode, chars };
}

function entry(at, { total = 1000, blocks } = {}) {
  return {
    at,
    key: 'qq:group:1',
    reason: 'atMention',
    sessionId: 's1',
    total,
    blocks: blocks ?? [block('core-mechanics', 200), block('core-style', 300)],
  };
}

test('窗口内样本：均值、峰值、超阈值次数与按块统计', (t) => {
  const { log, cleanup } = tmpLog({ now: () => BASE + 2 * HOUR });
  t.after(cleanup);
  log.record(entry(BASE, { total: 1000 }));
  log.record(entry(BASE + HOUR, {
    total: 3000,
    blocks: [
      block('core-mechanics', 200, 'ref'),
      block('core-style', 300, 'full'),
      block('core-snapshot', 900, 'full', 'injected', 'core', 'tail'),
    ],
  }));
  const stats = log.stats({ threshold: 2000 });
  assert.equal(stats.samples, 2);
  assert.equal(stats.avgChars, 2000);
  assert.equal(stats.maxChars, 3000);
  assert.equal(stats.overThreshold, 1, '只有超过阈值的那一轮计数');
  assert.equal(stats.windowHours, 24);
  const byId = Object.fromEntries(stats.blocks.map((item) => [item.id, item]));
  assert.deepEqual(
    { samples: byId['core-mechanics'].samples, full: byId['core-mechanics'].full, ref: byId['core-mechanics'].ref, fullRate: byId['core-mechanics'].fullRate },
    { samples: 2, full: 1, ref: 1, fullRate: 0.5 },
  );
  assert.deepEqual(
    { samples: byId['core-style'].samples, avgChars: byId['core-style'].avgChars },
    { samples: 2, avgChars: 300 },
  );
  assert.equal(byId['core-snapshot'].samples, 1, '只在出现过它的那一轮里计一次');
  assert.equal(stats.blocks[0].id, 'core-snapshot', '按平均字数降序');
});

test('窗口外的行不计入，但用 threshold=0 关闭超阈值计数', (t) => {
  const { log, cleanup } = tmpLog({ now: () => BASE + 30 * HOUR });
  t.after(cleanup);
  log.record(entry(BASE));
  log.record(entry(BASE + 29 * HOUR, { total: 50000 }));
  const stats = log.stats({ threshold: 0 });
  assert.equal(stats.samples, 1, '30 小时前的那一轮在窗口外');
  assert.equal(stats.overThreshold, 0, '阈值 0 = 不告警，不做计数');
});

test('last() 取最后一条有效行，坏行被丢弃', (t) => {
  const { file, log, cleanup } = tmpLog({ now: () => BASE + HOUR });
  t.after(cleanup);
  log.record(entry(BASE, { total: 700 }));
  // 坏行三种：缺 key、不是 JSON、没有块表（块表为空的行说明写入方漏了，按坏行处理）。
  fs.appendFileSync(file, '{"at": 1, "key": ""}\nnot json\n{"at": 5, "key": "qq:group:1", "total": 9}\n');
  log.record(entry(BASE + 600_000, { total: 900, blocks: [block('core-mechanics', 200, 'omit', 'empty')] }));
  const last = log.last();
  assert.equal(last.total, 900);
  assert.equal(last.blocks[0].mode, 'omit');
  assert.equal(log.stats().samples, 2, '坏行不进统计');
});

test('当前文件被轮转后，统计与 last() 仍跨两份文件工作', (t) => {
  // 上限取 1KB：几行之后必定轮转，后几行留在当前文件。
  const { file, log, cleanup } = tmpLog({ now: () => BASE + HOUR, maxBytes: 1024 });
  t.after(cleanup);
  for (let i = 0; i < 8; i += 1) log.record(entry(BASE + i * 60_000, { total: 1000 + i }));
  assert.ok(fs.existsSync(`${file}.1`), '超过上限要轮转到 .1');
  const stats = log.stats();
  assert.equal(stats.samples, 8, '轮转后统计口径不变');
  assert.equal(log.last().total, 1007);
});

test('没写过文件时 stats 全零、last 为空', (t) => {
  const { log, cleanup } = tmpLog({ now: () => BASE });
  t.after(cleanup);
  assert.deepEqual(log.last(), null);
  const stats = log.stats();
  assert.equal(stats.samples, 0);
  assert.equal(stats.avgChars, 0);
  assert.equal(stats.maxChars, 0);
  assert.equal(stats.overThreshold, 0);
  assert.deepEqual(stats.blocks, []);
});

test('分开统计空结果和追加，过滤非本时机并在窗口到期后刷新', () => {
  let at = BASE;
  const { log, cleanup } = tmpLog({ now: () => at });
  try {
    for (const [k, status, chars] of [['wake', 'no-match', 0], ['continuity', 'timing', 0], ['midturn', 'full', 17]]) {
      log.record({ ...entry(at, { blocks: [block('probe', chars, chars ? 'full' : 'omit', status)] }), k });
    }
    const { deliveries } = log.stats().blocks[0];
    assert.equal(deliveries.wake.included, 0);
    assert.equal(deliveries.wake.last.status, 'no-match');
    assert.equal(deliveries.midturn.included, 1);
    assert.equal(deliveries.continuity, undefined);
    at += HOUR * 25;
    assert.equal(log.stats().samples, 0);
  } finally { cleanup(); }
});
