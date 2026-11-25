// 文本化：文本类文件直接给内容，不是文本就明确拒绝（让核心退到地址档）。
//
// 「猜错的代价比不给更糟」是这个模块的全部理由：二进制被当文字塞进上下文，
// 模型会当成乱码内容去理解，而给路径它至少能自己读。
import assert from 'node:assert/strict';
import test from 'node:test';

import { looksTextual, textifyTransformer } from '../src/media/transformers/textify.mjs';

function run(transformer, materialized, extra = {}) {
  return transformer.run({ materialized, ...extra });
}

test('① 文本文件读成内容；超长截断并说明原长', async () => {
  const textify = textifyTransformer({ maxChars: 10 });
  const long = await run(textify, { bytes: Buffer.from('hello world, this is a note'), mime: 'text/plain' }, { name: 'note.txt' });
  assert.match(long.text, /^hello worl/);
  assert.match(long.text, /已截断，原文件 27 字符/);

  const short = await run(textify, { bytes: Buffer.from('短文本'), mime: 'text/plain' }, { name: 'a.md' });
  assert.equal(short.text, '短文本');
});

test('② 扩展名或 mime 说得清才算文本', () => {
  assert.equal(looksTextual('a.json', ''), true);
  assert.equal(looksTextual('', 'application/json'), true);
  assert.equal(looksTextual('a.bin', 'application/octet-stream'), false);
  assert.equal(looksTextual('a.docx', ''), false, 'docx 要解析器，不是这条链路的事');
});

test('③ 二进制内容即使叫 .txt 也拒绝', async () => {
  const textify = textifyTransformer();
  const binary = Buffer.concat([Buffer.from('PK'), Buffer.from([0, 1, 2, 3, 0, 4, 5])]);
  await assert.rejects(() => run(textify, { bytes: binary, mime: 'text/plain' }, { name: 'fake.txt' }), /不像文本|不是文本/);
});

test('④ 非文本类型与空字节各自有明确原因', async () => {
  const textify = textifyTransformer();
  await assert.rejects(() => run(textify, { bytes: Buffer.from('x'), mime: 'image/png' }, { name: 'a.png' }), /不是文本类文件/);
  await assert.rejects(() => run(textify, { bytes: Buffer.alloc(0), mime: 'text/plain' }, { name: 'empty.txt' }), /没有取到/);
});

test('⑤ 非 UTF-8 不解码，说清编码问题', async () => {
  const textify = textifyTransformer();
  const gbk = Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0xca, 0xc0, 0xbd, 0xe7]); // “你好世界” 的 GBK
  await assert.rejects(() => run(textify, { bytes: gbk, mime: 'text/plain' }, { name: 'gbk.txt' }), /编码|不像文本/);
});
