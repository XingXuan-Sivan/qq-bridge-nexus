// 卡片消息：中立段词表只认「标题 / 描述 / 链接 / 来源 / 应用」五个字段，
// 平台侧（QQ 的 json / xml / light_app）只负责把报文翻成这个形状。
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSegment, segmentsToText, cardText, SEGMENT_TYPES, CARD_LIMITS } from '../src/user-side/segments.mjs';
import { oneBotSegmentsToNeutral } from '../src/user-side/adapters/qq/inbound.mjs';

test('① 卡片段：字段截断与缺省 cardKind', () => {
  assert.ok(SEGMENT_TYPES.includes('card'), 'card 要进中立段词表');
  const seg = normalizeSegment({ type: 'card', data: { title: '标题', url: 'https://x.y', source: 'QQ音乐' } });
  assert.deepEqual(seg, { type: 'card', data: { title: '标题', url: 'https://x.y', source: 'QQ音乐', cardKind: 'other' } });
  const long = normalizeSegment({ type: 'card', data: { title: 'x'.repeat(500), desc: 'd'.repeat(500) } });
  assert.equal(long.data.title.length, CARD_LIMITS.title);
  assert.equal(long.data.desc.length, CARD_LIMITS.desc);
});

test('② 卡片段：三个字段全空即非法', () => {
  assert.throws(() => normalizeSegment({ type: 'card', data: { source: 'QQ音乐' } }), /card 段至少要有/);
});

test('③ 卡片的人话形态：标题 · 来源 + 链接', () => {
  assert.equal(cardText({ title: '标题', source: 'QQ音乐', url: 'https://x.y' }), '[卡片 · 标题 · QQ音乐] https://x.y');
  assert.equal(cardText({ title: '标题' }), '[卡片 · 标题]');
  assert.equal(cardText({}), '[卡片]');
  assert.equal(
    segmentsToText([{ type: 'card', data: { title: '标题', source: 'QQ音乐', url: 'https://x.y', cardKind: 'news' } }]),
    '[卡片 · 标题 · QQ音乐] https://x.y'
  );
});

test('④ QQ 的 json 卡片（structmsg）', () => {
  const payload = {
    app: 'com.tencent.structmsg',
    prompt: '[分享]标题A',
    meta: { news: { title: '标题A', desc: '描述A', jumpUrl: 'https://a.b', tag: 'QQ音乐' } },
  };
  const [seg] = oneBotSegmentsToNeutral([{ type: 'json', data: { data: JSON.stringify(payload) } }]);
  assert.equal(seg.type, 'card');
  assert.equal(seg.data.title, '标题A');
  assert.equal(seg.data.desc, '描述A');
  assert.equal(seg.data.url, 'https://a.b');
  assert.equal(seg.data.source, 'QQ音乐');
  assert.equal(seg.data.app, 'com.tencent.structmsg');
  assert.equal(seg.data.cardKind, 'news');
});

test('⑤ QQ 的 xml 卡片（brief / title / summary / url / source）', () => {
  const xml = '<msg serviceID="1" brief="[分享]标题B" url="https://c.d"><item><title>标题B</title><summary>描述B</summary></item><source name="QQ空间"/></msg>';
  const [seg] = oneBotSegmentsToNeutral([{ type: 'xml', data: { data: xml } }]);
  assert.equal(seg.type, 'card');
  assert.equal(seg.data.title, '标题B');
  assert.equal(seg.data.desc, '描述B');
  assert.equal(seg.data.url, 'https://c.d');
  assert.equal(seg.data.source, 'QQ空间');
  assert.equal(seg.data.cardKind, 'xml');
});

test('⑥ QQ 小程序卡片与解析失败兜底', () => {
  const app = JSON.stringify({ appname: '小程序名', prompt: '打开小程序' });
  const [light] = oneBotSegmentsToNeutral([{ type: 'light_app', data: { app } }]);
  assert.equal(light.type, 'card');
  assert.equal(light.data.title, '打开小程序');
  assert.equal(light.data.source, '小程序名');
  assert.equal(light.data.app, '小程序名', 'app 不能把整串 JSON 写进去');
  assert.equal(light.data.cardKind, 'light_app');
  const [broken] = oneBotSegmentsToNeutral([{ type: 'json', data: { data: 'not json' } }]);
  assert.deepEqual(broken, { type: 'text', data: { text: '[卡片消息]' } });
});

test('⑦ node 段与 forward 段是同一件事的两种写法', () => {
  const [send] = oneBotSegmentsToNeutral([{ type: 'node', data: { res_id: 'abc' } }]);
  const [recv] = oneBotSegmentsToNeutral([{ type: 'forward', data: { id: 'abc' } }]);
  assert.deepEqual(send, recv);
  assert.deepEqual(send, { type: 'forward', data: { id: 'abc' } });
});

test('⑧ 卡片正文带摘要：模型能看到卡片说了什么，而不是一行 [card]', () => {
  const text = segmentsToText([
    { type: 'card', data: { title: '标题', desc: '这是摘要正文', source: 'QQ音乐', url: 'https://x.y', cardKind: 'news' } },
  ]);
  assert.match(text, /这是摘要正文/);
  assert.match(text, /https:\/\/x\.y/);
  assert.ok(!text.includes('[card]'), '不允许退回段名占位');

  const long = segmentsToText([{ type: 'card', data: { title: 't', desc: 'd'.repeat(CARD_LIMITS.desc + 50) } }]);
  assert.ok(long.length < CARD_LIMITS.desc + 40, '摘要有上限，不能整段灌进提示');
});
