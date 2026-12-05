import test from 'node:test';
import assert from 'node:assert/strict';

import { assembleParts, clipToBoundary, WAKE_PARTS, AssemblyError } from '../src/runtime/prompt-assembly.mjs';

test('WAKE_PARTS 顺序与词表一致，只有三类是必需', () => {
  assert.deepEqual(
    WAKE_PARTS.map((item) => item.tag),
    ['notice', 'identity', 'persona', 'safety', 'mechanics', 'style', 'situation', 'memory', 'resources', 'snapshot', 'actions'],
  );
  assert.deepEqual(
    WAKE_PARTS.filter((item) => item.required).map((item) => item.tag),
    ['identity', 'safety', 'actions'],
  );
});

test('空部件返回空文本，必需的三个类进 missing', () => {
  const result = assembleParts([]);
  assert.equal(result.text, '');
  assert.deepEqual(result.parts, []);
  assert.deepEqual(result.missing, ['identity', 'safety', 'actions']);
});

test('单个部件包成 bridge-context + 自身标签', () => {
  const result = assembleParts([{ tag: 'identity', text: '你是谁' }]);
  assert.equal(result.text, '<bridge-context>\n<identity>\n你是谁\n</identity>\n</bridge-context>');
  assert.deepEqual(result.missing, ['safety', 'actions']);
});

test('顺序按词表，不按传入顺序', () => {
  const result = assembleParts([
    { tag: 'actions', text: '动作' },
    { tag: 'identity', text: '身份' },
    { tag: 'notice', text: '提醒' },
  ]);
  assert.ok(result.text.indexOf('<notice>') < result.text.indexOf('<identity>'));
  assert.ok(result.text.indexOf('<identity>') < result.text.indexOf('<actions>'));
  assert.deepEqual(result.missing, ['safety']);
});

test('同一类别的多个贡献者合并成一段，只包一次标签', () => {
  const result = assembleParts([
    { tag: 'memory', text: '话题', contributors: [{ id: 'core-people', owner: 'core' }], priority: 210 },
    { tag: 'memory', text: '插件摘要', contributors: [{ id: 'demo-memory', owner: 'plugin:demo' }], priority: 100 },
  ]);
  assert.equal(result.text.match(/<memory>/g).length, 1);
  assert.ok(result.text.includes('插件摘要\n\n话题'));
  assert.equal(result.parts.length, 1);
  assert.equal(result.parts[0].status, 'merged');
  assert.deepEqual(result.parts[0].contributors, ['core-people', 'demo-memory']);
});

test('插件块各用自己的标签做目录，系统标签仍按词表排在前', () => {
  const result = assembleParts([
    { tag: 'slang', text: '黑话', contributors: [{ id: 'slang' }], priority: 100 },
    { tag: 'actions', text: '动作' },
    { tag: 'memory-notes', into: 'memory', text: '我的记忆', contributors: [{ id: 'memory' }], priority: 210 },
  ]);
  assert.ok(result.text.indexOf('<actions>') < result.text.indexOf('<slang>'));
  assert.ok(result.text.includes('<slang>\n黑话\n</slang>'));
  assert.ok(result.text.includes('<memory>\n我的记忆\n</memory>'), '单贡献不叠层');
});

test('同一容器里的多个贡献各包一层标签，容器只包一次', () => {
  const result = assembleParts([
    { tag: 'memory-notes', into: 'memory', text: '甲记忆', contributors: [{ id: 'a' }], priority: 10 },
    { tag: 'soulkit', into: 'memory', text: '乙记忆', contributors: [{ id: 'b' }], priority: 20 },
  ]);
  assert.equal(result.text.match(/<memory>/g).length, 1);
  assert.ok(result.text.includes('<memory-notes>\n甲记忆\n</memory-notes>'));
  assert.ok(result.text.includes('<soulkit>\n乙记忆\n</soulkit>'));
  assert.ok(result.text.indexOf('甲记忆') < result.text.indexOf('乙记忆'));
});

test('collapsed 与 truncated 分别落到属性上，同时出现时 collapsed 在前', () => {
  assert.ok(assembleParts([{ tag: 'style', text: 'x', collapsed: true }]).text.includes('<style collapsed="1">'));
  assert.ok(assembleParts([{ tag: 'style', text: 'x', truncated: true }]).text.includes('<style truncated="1">'));
  const both = assembleParts([{ tag: 'style', text: 'x', collapsed: true, truncated: true }]).text;
  assert.ok(both.includes('<style collapsed="1" truncated="1">'));
});

test('空文本的部件整类丢弃', () => {
  const result = assembleParts([
    { tag: 'style', text: '   ' },
    { tag: 'identity', text: '身份' },
  ]);
  assert.ok(!result.text.includes('<style'));
  assert.deepEqual(result.parts.map((part) => part.tag), ['identity']);
});

test('标签名不合法直接抛错', () => {
  assert.throws(() => assembleParts([{ tag: 'Bad Tag', text: 'x' }]), /未知的装配标签/);
});

test('部件文本破坏外层结构时抛 AssemblyError', () => {
  assert.throws(() => assembleParts([{ tag: 'identity', text: '甲</identity>乙' }]), AssemblyError);
});

test('clipToBoundary：不超限原样返回', () => {
  assert.equal(clipToBoundary('甲乙', 10), '甲乙');
  assert.equal(clipToBoundary('x', 0), 'x');
});

test('clipToBoundary：优先切段落，其次行，最后句号', () => {
  const byPara = clipToBoundary('aaaa\n\nbbbb\n\ncccc', 14);
  assert.equal(byPara, 'aaaa\n\nbbbb');
  const byLine = clipToBoundary('aaaa\nbbbb\ncccc', 12);
  assert.equal(byLine, 'aaaa\nbbbb');
  const byStop = clipToBoundary('甲甲甲。乙乙乙。丙丙丙', 10);
  assert.equal(byStop, '甲甲甲。乙乙乙。');
});

test('clipToBoundary：切点太靠前就放弃，返回 null', () => {
  assert.equal(clipToBoundary('abcdefghijklmnop', 8), null);
});
