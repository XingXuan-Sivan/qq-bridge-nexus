import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  CHARS_LIST_LIMIT,
  createTurnArchive,
  summarizePrompt,
  summarizeReply,
} from '../src/observability/turn-archive.mjs';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'turn-archive-'));
}

test('回复指标：分条数、字数、单条最长都按条算', () => {
  const summary = summarizeReply(['在的', '刚看到']);
  assert.equal(summary.segments, 2);
  assert.equal(summary.chars, 5);
  assert.equal(summary.maxChars, 3);
  assert.deepEqual(summary.charsList, [2, 3]);
});

test('回复指标：空串与 null 不算一条', () => {
  const summary = summarizeReply(['', null, '嗯']);
  assert.equal(summary.segments, 1);
  assert.equal(summary.chars, 1);
});

test('回复指标：单条字数清单有上限，但统计不受影响', () => {
  const texts = Array.from({ length: CHARS_LIST_LIMIT + 5 }, () => '好');
  const summary = summarizeReply(texts);
  assert.equal(summary.segments, CHARS_LIST_LIMIT + 5);
  assert.equal(summary.charsList.length, CHARS_LIST_LIMIT);
  assert.equal(summary.chars, CHARS_LIST_LIMIT + 5);
});

test('回复指标：数中文之间的空格，英文词之间的不算', () => {
  const summary = summarizeReply(['这个 不行', 'hello world']);
  assert.equal(summary.cjkSpaces, 1);
});

test('回复指标：总结腔与主持人腔各数自己的记号', () => {
  const summary = summarizeReply(['总之先这样吧，希望对你有帮助', '大家好，有什么问题随时问']);
  assert.equal(summary.summaryHits, 2);
  assert.equal(summary.hostHits, 2);
});

test('提示词指标：同类别的块字数相加，空块记进 omitted', () => {
  const prompt = summarizePrompt([
    { tag: 'identity', chars: 10, status: 'injected' },
    { tag: 'identity', chars: 5, status: 'injected' },
    { tag: 'memory', chars: 0, status: 'empty' },
    { id: 'style', tag: 'style', chars: 100, status: 'ref', mode: 'ref' },
    { id: 'mechanics', tag: 'mechanics', chars: 200, status: 'truncated', mode: 'full' },
  ]);
  assert.equal(prompt.tags.identity, 15);
  assert.deepEqual(prompt.collapsed, ['style']);
  assert.deepEqual(prompt.truncated, ['mechanics']);
  assert.deepEqual(prompt.omitted, ['memory']);
  assert.deepEqual(prompt.mode, { mechanics: 'full', style: 'ref' });
});

test('台账：一个回合一行，字段齐、且不含正文', () => {
  const dir = tempDir();
  const file = path.join(dir, 'turn-archive.jsonl');
  const archive = createTurnArchive({ file, now: () => 1000 });
  archive.record({
    turn: { turnId: 't1', key: 'qq:group:1', reason: 'atMention', terminal: 'replied', via: 'explicit', steps: 3, toolCalls: 2, promptChars: 900 },
    replyTexts: ['在的', '刚看到'],
    promptBlocks: [{ tag: 'style', chars: 300, status: 'injected' }],
  });
  const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].turnId, 't1');
  assert.equal(rows[0].at, 1000);
  assert.equal(rows[0].reply.segments, 2);
  assert.equal(rows[0].prompt.tags.style, 300);
  // 正文不落盘：整行里不许出现发出去的那两句话。
  assert.equal(fs.readFileSync(file, 'utf8').includes('刚看到'), false);
});

test('台账：没有 turnId 的回合不写', () => {
  const dir = tempDir();
  const file = path.join(dir, 'turn-archive.jsonl');
  const archive = createTurnArchive({ file });
  assert.equal(archive.record({ turn: null }), null);
  assert.equal(fs.existsSync(file), false);
});

test('台账：超过上限轮转，只留一份旧文件', () => {
  const dir = tempDir();
  const file = path.join(dir, 'turn-archive.jsonl');
  const archive = createTurnArchive({ file, now: () => 1, maxBytes: 1 });
  const row = (id) => ({ turn: { turnId: id, key: 'k', terminal: 'silent', steps: 0, toolCalls: 0 }, replyTexts: [] });
  archive.record(row('a'));
  archive.record(row('b'));
  const big = fs.readFileSync(file, 'utf8');
  archive.record(row('c'));
  assert.equal(fs.existsSync(`${file}.1`), true);
  assert.ok(big.length > 0);
});

test('台账：写盘失败只报错，不抛给调用方', () => {
  const dir = tempDir();
  const file = path.join(dir, 'nope', 'turn-archive.jsonl');
  const errors = [];
  // 把 state 目录占成文件，让 mkdir 失败。
  fs.writeFileSync(path.join(dir, 'nope'), '');
  const archive = createTurnArchive({ file, onError: (error) => errors.push(error) });
  assert.doesNotThrow(() => archive.record({ turn: { turnId: 'x', key: 'k' }, replyTexts: [] }));
  assert.equal(errors.length, 1);
});

test('行为对照：按归档时间划分半开窗口，先按会话和完整原因匹配，再匿名聚合', () => {
  const file = path.join(tempDir(), 'turn-archive.jsonl');
  const split = '2026-12-22T12:00:00+08:00';
  const at = Date.parse(split);
  const span = 7200_000;
  const row = (offset, extra) => JSON.stringify({
    at: at + offset, key: 'platform:private:123456', reason: 'speaker:昵称',
    terminal: 'silent', reply: { segments: 0 }, ...extra,
  });
  fs.writeFileSync(file + '.1', [
    row(-span - 1), row(-span, { promptChars: 200 }), row(-1, { terminal: 'unknown', reply: null }),
    row(-1, { key: '另一会话' }), row(-1, { key: '' }), 'null', '{',
  ].join('\n'));
  fs.writeFileSync(file, [
    row(0, { terminal: 'replied', reply: { segments: 2 } }), row(1, { terminal: 'replied' }),
    row(span - 1, { terminal: 'deferred' }), row(1, { reason: 'speaker:其他昵称' }), row(span),
  ].join('\n'));
  const script = path.join(import.meta.dirname, 'audit-prompt-behavior.mjs');
  const run = (...args) => spawnSync(process.execPath, [script, '--file', file, ...args], { encoding: 'utf8' });
  const args = ['--compare-at', split, '--hours', '2'];
  const json = run(...args, '--json');
  assert.equal(json.status, 0, json.stderr);
  const { invalidRows, matchedGroups, before, after } = JSON.parse(json.stdout);
  assert.equal(invalidRows, 2);
  assert.equal(matchedGroups, 1);
  assert.equal(before.from, '2026-12-22T02:00:00.000Z');
  assert.equal(after.from, before.to);
  assert.equal(after.to, '2026-12-22T06:00:00.000Z');
  assert.equal(before.ungrouped, 1);
  assert.equal(before.unmatchedTurns, 1);
  assert.equal(before.matched.turns, 2);
  assert.equal(before.matched.silent, 1);
  assert.equal(before.matched.other, 1);
  assert.equal(before.matched.missingTextStats, 1);
  assert.equal(before.matched.medianPromptChars, 200);
  assert.equal(after.unmatchedTurns, 1);
  assert.equal(after.unmatchedByReason[0].reason, 'speaker');
  assert.equal(after.unmatchedByReason[0].turns, 1);
  assert.notEqual(run(...args,'--file',file+'.missing').status,0);
  const future = JSON.parse(run('--compare-at','2099-01-01T00:00Z','--json').stdout);
  assert.equal(future.matchedGroups,0);
  assert.match(future.warnings.join(' '),/尚未结束/);
  assert.equal(after.matched.turns, 3);
  assert.equal(after.matched.deferred, 1);
  assert.equal(after.matched.sentText, 1);
  assert.equal(after.matched.repliedWithoutText, 1);
  assert.equal(after.byReason[0].reason, 'speaker');
  const text = run(...args);
  assert.equal(text.status, 0, text.stderr);
  assert.doesNotMatch(json.stdout + text.stdout, /123456|昵称|另一会话/);
  assert.equal(JSON.parse(run('--days', '0', '--json').stdout).window.turns, 10);
  assert.notEqual(run('--compare-at', '2026-12-22T12:00').status, 0);
  assert.notEqual(run('--compare-at', split, '--hours', '0').status, 0);
  assert.notEqual(run('--compare-at', split, '--days', '1').status, 0);
});
