import assert from 'node:assert/strict';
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
    { tag: 'style', chars: 100, status: 'collapsed' },
    { tag: 'mechanics', chars: 200, status: 'truncated' },
  ], { style: { mode: 'ref' }, mechanics: { mode: 'full' } });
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
    blockPlan: { style: { mode: 'full' } },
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
