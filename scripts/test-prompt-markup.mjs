import test from 'node:test';
import assert from 'node:assert/strict';

import { parseMarkup, innerText, collectTags } from '../src/runtime/prompt-markup.mjs';

const codes = (result) => result.errors.map((error) => error.code);

test('资产：resident + ondemand 正常解析', () => {
  const result = parseMarkup('<resident>\n甲\n</resident>\n<ondemand>\n乙\n</ondemand>');
  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
  assert.equal(result.nodes.length, 2);
  assert.equal(result.nodes[0].tag, 'resident');
  assert.equal(result.nodes[1].tag, 'ondemand');
  assert.equal(innerText(result.nodes[0]).trim(), '甲');
});

test('资产：未闭合报 unclosed 且带行号', () => {
  const result = parseMarkup('前言\n\n<resident>\n甲\n');
  assert.equal(result.ok, false);
  assert.deepEqual(codes(result), ['unclosed']);
  assert.equal(result.errors[0].line, 3);
  assert.equal(result.errors[0].tag, 'resident');
});

test('资产：开标签打到一半（无 >）报 bad-tag-name', () => {
  const result = parseMarkup('<resident\n甲');
  assert.deepEqual(codes(result), ['bad-tag-name']);
  assert.equal(result.errors[0].line, 1);
});

test('资产：投递层重复报 delivery-duplicate', () => {
  const result = parseMarkup('<resident>甲</resident>\n<resident>乙</resident>\n<ondemand>丙</ondemand>');
  assert.deepEqual(codes(result), ['delivery-duplicate']);
  assert.equal(result.errors[0].line, 2);
});

test('资产：ondemand 在 resident 之前报 delivery-order', () => {
  const result = parseMarkup('<ondemand>丙</ondemand>\n<resident>甲</resident>');
  assert.deepEqual(codes(result), ['delivery-order']);
  assert.equal(result.errors[0].line, 1);
});

test('资产：投递层嵌套报 delivery-nested', () => {
  const result = parseMarkup('<resident>\n<ondemand>丙</ondemand>\n</resident>');
  assert.deepEqual(codes(result), ['delivery-nested']);
  assert.equal(result.errors[0].line, 2);
});

test('资产：出现保留标签报 reserved-tag', () => {
  for (const tag of ['style', 'actions', 'bridge-context']) {
    const result = parseMarkup(`<${tag}>x</${tag}>`);
    assert.deepEqual(codes(result), ['reserved-tag'], tag);
  }
});

test('资产：属性只允许 collapsed/truncated 且值只能是 1', () => {
  assert.deepEqual(codes(parseMarkup('<resident foo="1">x</resident>')), ['bad-attr']);
  assert.deepEqual(codes(parseMarkup('<resident collapsed="true">x</resident>')), ['bad-attr-value']);
  const ok = parseMarkup('<resident collapsed="1">x</resident>');
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(ok.nodes[0].attrs, { collapsed: '1' });
});

test('资产：不支持自闭合，但只算提醒不改 ok', () => {
  const result = parseMarkup('<resident/>');
  assert.deepEqual(codes(result), ['self-closing']);
  assert.equal(result.ok, true);
  assert.equal(result.nodes[0].children.length, 0);
});

test('资产：不能嵌套自己', () => {
  const result = parseMarkup('<resident>\n<resident>x</resident>\n</resident>');
  assert.ok(codes(result).includes('nested-same-tag'));
  const hit = result.errors.find((error) => error.code === 'nested-same-tag');
  assert.equal(hit.line, 2);
});

test('资产：对不上闭合报 unexpected-close 并给出应有的名字', () => {
  const result = parseMarkup('<resident>甲</ondemand>\n<ondemand>乙</ondemand>');
  assert.ok(codes(result).includes('unexpected-close'));
  const hit = result.errors.find((error) => error.code === 'unexpected-close');
  assert.equal(hit.expected, 'resident');
  assert.equal(hit.tag, 'ondemand');
});

test('资产：没有开标签的闭合报 unexpected-close 且 expected 为空', () => {
  const result = parseMarkup('</resident>');
  assert.deepEqual(codes(result), ['unexpected-close']);
  assert.equal(result.errors[0].expected, undefined);
});

test('正文里随手打的 < 当普通文本，不当标签也不报错', () => {
  const result = parseMarkup('<resident>\na < b\n1<2\n<!-- 注释 -->\n</resident>');
  assert.deepEqual(result.errors, []);
  assert.equal(result.ok, true);
  assert.ok(innerText(result.nodes[0]).includes('1<2'));
  assert.ok(innerText(result.nodes[0]).includes('<!-- 注释 -->'));
});

test('大写字母开头的标签名报 bad-tag-name 并当文本继续', () => {
  const result = parseMarkup('<resident>\n<Style>x</Style>\n</resident>');
  assert.ok(codes(result).length >= 1);
  assert.ok(codes(result).every((code) => code === 'bad-tag-name'));
  assert.equal(result.errors[0].line, 2);
  assert.ok(innerText(result.nodes[0]).includes('<Style>'));
});

test('装配：只有一个 bridge-context 且子节点都在词表里', () => {
  const result = parseMarkup('<bridge-context>\n<identity>甲</identity>\n\n<actions>乙</actions>\n</bridge-context>', {
    kind: 'assembly',
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(collectTags(result.nodes), ['bridge-context', 'identity', 'actions']);
});

test('装配：缺外层报 outer-missing', () => {
  const result = parseMarkup('<actions>乙</actions>', { kind: 'assembly' });
  assert.deepEqual(codes(result), ['outer-missing']);
});

test('装配：外层里出现非词表标签报 unknown-tag', () => {
  const result = parseMarkup('<bridge-context>\n<foo>甲</foo>\n</bridge-context>', { kind: 'assembly' });
  assert.deepEqual(codes(result), ['unknown-tag']);
  assert.equal(result.errors[0].line, 2);
});

test('装配：两个并列外层报 outer-missing（数量不为 1）', () => {
  const result = parseMarkup('<bridge-context><actions>甲</actions></bridge-context>\n<bridge-context><actions>乙</actions></bridge-context>', {
    kind: 'assembly',
  });
  assert.ok(codes(result).includes('outer-missing'));
  assert.equal(result.ok, false);
});

test('innerText 递归取全部原文，不含标签', () => {
  const result = parseMarkup('<resident>\n甲\n<ondemand>乙</ondemand>\n</resident>');
  const text = innerText(result.nodes[0]);
  assert.ok(text.includes('甲'));
  assert.ok(text.includes('乙'));
  assert.ok(!text.includes('<ondemand>'));
});
