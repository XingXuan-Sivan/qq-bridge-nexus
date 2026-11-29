// 「表情」协议（src/markup/directives.mjs + src/stickers/protocol.mjs）的离线测试：
// 只验语法与意图归一，不发消息、不碰表情库。
import test from 'node:test';
import assert from 'node:assert/strict';

import { registerDirective, registeredDirectives } from '../src/markup/directives.mjs';
import {
  STICKER_DIRECTIVE,
  ensureStickerDirective,
  normalizeStickerIntent,
  readStickerRequests,
} from '../src/stickers/protocol.mjs';

test('单独一行的标记被剥掉，正文按原顺序保留', () => {
  const out = readStickerRequests('行\n[[表情:吃瓜]]\n好耶');
  assert.equal(out.text, '行\n好耶');
  assert.deepEqual(out.requests, [{ intent: '吃瓜', raw: '[[表情:吃瓜]]' }]);
});

test('标记在前、在后、夹在中间都能剥掉，且不留空行', () => {
  assert.equal(readStickerRequests('[[表情:无语]]\n真的服了').text, '真的服了');
  assert.equal(readStickerRequests('服了\n\n[[表情:无语]]').text, '服了');
  assert.equal(
    readStickerRequests('前\n[[表情:笑]]\n中\n[[表情:哭]]\n后').text,
    '前\n中\n后',
    '同一名字只认第一个，第二个摘掉（不重复执行）',
  );
});

test('写在句子中间也认：只摘标记，句子其余部分照留', () => {
  const out = readStickerRequests('今天[[表情:无语]]真服了');
  assert.equal(out.text, '今天真服了');
  assert.deepEqual(out.requests, [{ intent: '无语', raw: '[[表情:无语]]' }]);

  const tail = readStickerRequests('这价听着心里发毛 [[表情:惊讶]]');
  assert.equal(tail.text, '这价听着心里发毛');
  assert.deepEqual(tail.requests, [{ intent: '惊讶', raw: '[[表情:惊讶]]' }]);
});

test('代码块与行内代码里的不认', () => {
  const fenced = '写法是这样：\n```\n[[表情:吃瓜]]\n```\n别写错';
  assert.equal(readStickerRequests(fenced).text, fenced);
  assert.deepEqual(readStickerRequests(fenced).requests, []);
  const inline = '记住 `[[表情:吃瓜]]` 这一行';
  assert.equal(readStickerRequests(inline).text, inline);
});

test('转义写法去掉反斜杠后保留为正文', () => {
  const out = readStickerRequests('\\[[表情:吃瓜]]');
  assert.equal(out.text, '[[表情:吃瓜]]');
  assert.deepEqual(out.requests, []);

  const inline = readStickerRequests('示范：\\[[表情:吃瓜]] 这样写');
  assert.equal(inline.text, '示范：[[表情:吃瓜]] 这样写');
  assert.deepEqual(inline.requests, []);
});

test('全角括号与全角冒号也认', () => {
  const out = readStickerRequests('［［表情：吃瓜］］');
  assert.equal(out.text, '');
  assert.deepEqual(out.requests, [{ intent: '吃瓜', raw: '［［表情：吃瓜］］' }]);
});

test('未注册的指令只摘标记，不漏进聊天', () => {
  const parsed = readStickerRequests('好\n[[语音:在吗]]');
  assert.equal(parsed.text, '好');
  assert.deepEqual(parsed.requests, []);

  const inline = readStickerRequests('行 [[语音:在吗]] 收');
  assert.equal(inline.text, '行  收');
  assert.deepEqual(inline.requests, []);
});

test('参数超长或为空按正文保留（这是写法错误，不是一次请求）', () => {
  const long = `[[表情:${'啊'.repeat(40)}]]`;
  assert.equal(readStickerRequests(long).text, long);
  assert.equal(readStickerRequests('[[表情:]]').text, '[[表情:]]');
  assert.equal(readStickerRequests('[[表情]]').text, '[[表情]]');
});

test('同一行写两个标记：只认第一个，第二个摘掉', () => {
  const two = '[[表情:吃瓜]][[表情:笑]]';
  assert.equal(readStickerRequests(two).text, '');
  assert.deepEqual(readStickerRequests(two).requests, [{ intent: '吃瓜', raw: '[[表情:吃瓜]]' }]);

  const inline = '两个 [[表情:吃瓜]] 与 [[表情:笑]]';
  assert.equal(readStickerRequests(inline).text, '两个  与');
  assert.deepEqual(readStickerRequests(inline).requests, [{ intent: '吃瓜', raw: '[[表情:吃瓜]]' }]);
});

test('意图归一：合并空白、剥成对引号、压到 32 字', () => {
  assert.equal(normalizeStickerIntent('  吃   瓜  '), '吃 瓜');
  assert.equal(normalizeStickerIntent('“吃瓜”'), '吃瓜');
  assert.equal(normalizeStickerIntent('「无语」'), '无语');
  assert.equal(normalizeStickerIntent('"笑"'), '笑');
  assert.equal(normalizeStickerIntent('《告辞》'), '告辞');
  assert.equal(normalizeStickerIntent('“”),'), '“”),', '不成对的引号不动');
  const long = '啊'.repeat(40);
  assert.equal(normalizeStickerIntent(long).length, 32);
});

test('只取表情指令，其他已注册指令不影响', () => {
  registerDirective('测试指令', { parse: (arg) => ({ arg }) });
  const out = readStickerRequests('[[测试指令:x]]\n[[表情:笑]]\n正文');
  assert.equal(out.text, '正文');
  assert.deepEqual(out.requests, [{ intent: '笑', raw: '[[表情:笑]]' }]);
});

test('注册表：重名在启动期报错，表情在首次 import 时就已注册', () => {
  assert.ok(registeredDirectives().includes(STICKER_DIRECTIVE));
  assert.throws(() => registerDirective(STICKER_DIRECTIVE, { parse: (arg) => ({ arg }) }), /已经注册过/);
  assert.equal(ensureStickerDirective().name, STICKER_DIRECTIVE, '重复 ensure 无副作用');
  assert.throws(() => registerDirective('a:b', {}), /不合法/);
});

test('空白文本与纯标记文本', () => {
  assert.deepEqual(readStickerRequests('   '), { text: '', requests: [] });
  assert.deepEqual(readStickerRequests('[[表情:吃瓜]]'), { text: '', requests: [{ intent: '吃瓜', raw: '[[表情:吃瓜]]' }] });
});
