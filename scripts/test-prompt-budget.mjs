// 唤醒提示词台账：窗口统计、超阈值计数、full 率、最后一条、轮转与坏行隔离。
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

function entry(at, { platform = 'full', behavior = 'full', total = 1000, mode } = {}) {
  return {
    at,
    key: 'qq:group:1',
    reason: 'atMention',
    sessionId: 's1',
    chars: { platform: 200, behavior: 300, snapshot: 400, memory: 100, total },
    mode: mode ?? { platform, behavior },
  };
}

test('窗口内样本：均值、峰值、超阈值次数与两种模式的 full 率', (t) => {
  const { log, cleanup } = tmpLog({ now: () => BASE + 2 * HOUR });
  t.after(cleanup);
  log.record(entry(BASE, { platform: 'full', behavior: 'full', total: 1000 }));
  log.record(entry(BASE + HOUR, { platform: 'ref', behavior: 'full', total: 3000 }));
  const stats = log.stats({ threshold: 2000 });
  assert.equal(stats.samples, 2);
  assert.equal(stats.avgChars, 2000);
  assert.equal(stats.maxChars, 3000);
  assert.equal(stats.overThreshold, 1, '只有超过阈值的那一轮计数');
  assert.deepEqual(stats.platform, { full: 1, ref: 1, omit: 0, fullRate: 0.5 });
  assert.deepEqual(stats.behavior, { full: 2, ref: 0, omit: 0, fullRate: 1 });
  assert.equal(stats.windowHours, 24);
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
  fs.appendFileSync(file, '{"at": 1, "key": ""}\nnot json\n');
  log.record(entry(BASE + 600_000, { total: 900, platform: 'omit' }));
  const last = log.last();
  assert.equal(last.chars.total, 900);
  assert.equal(last.mode.platform, 'omit');
  assert.equal(log.stats().samples, 2, '坏行不进统计');
});

test('当前文件被轮转后，统计与 last() 仍跨两份文件工作', (t) => {
  // 一行约 207 字节：上限取 700 只能轮转一次，第三行后换到 .1，后三行留在当前文件。
  const { file, log, cleanup } = tmpLog({ now: () => BASE + HOUR, maxBytes: 700 });
  t.after(cleanup);
  for (let i = 0; i < 6; i += 1) log.record(entry(BASE + i * 60_000, { total: 1000 + i }));
  assert.ok(fs.existsSync(`${file}.1`), '超过上限要轮转到 .1');
  const stats = log.stats();
  assert.equal(stats.samples, 6, '轮转后统计口径不变');
  assert.equal(log.last().chars.total, 1005);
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
});
