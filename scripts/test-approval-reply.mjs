// 审批回复解析（src/admin/approval-reply.mjs）：只回答「这是不是在处理审批、处理哪几条」。
//
// 解析失败必须是「不是审批回复」而不是「猜一条」：一句普通聊天被当成决定，比漏掉更难查。
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseApprovalReply, isApprovalWord } from '../src/admin/approval-reply.mjs';

test('裸词表示「处理那唯一一条」，编号为 null 由调用方判重', () => {
  assert.deepEqual(parseApprovalReply('通过'), { decision: 'allow', ids: null });
  assert.deepEqual(parseApprovalReply('拒绝'), { decision: 'deny', ids: null });
  assert.deepEqual(parseApprovalReply('  approve  '), { decision: 'allow', ids: null });
  assert.deepEqual(parseApprovalReply('deny'), { decision: 'deny', ids: null });
});

test('编号列表：中英文逗号、顿号、空格、全角井号都认', () => {
  assert.deepEqual(parseApprovalReply('通过 #2'), { decision: 'allow', ids: [2] });
  assert.deepEqual(parseApprovalReply('通过 #1，#3'), { decision: 'allow', ids: [1, 3] });
  assert.deepEqual(parseApprovalReply('拒绝 #2,#6'), { decision: 'deny', ids: [2, 6] });
  assert.deepEqual(parseApprovalReply('通过＃4'), { decision: 'allow', ids: [4] });
  assert.deepEqual(parseApprovalReply('通过 #1、#3  #5'), { decision: 'allow', ids: [1, 3, 5] });
  assert.deepEqual(parseApprovalReply('通过 #2 #2'), { decision: 'allow', ids: [2] }, '重复编号去重');
});

test('all 只认单独出现的 all（大小写不敏感）', () => {
  assert.deepEqual(parseApprovalReply('通过 all'), { decision: 'allow', ids: 'all' });
  assert.deepEqual(parseApprovalReply('拒绝 ALL'), { decision: 'deny', ids: 'all' });
  assert.equal(parseApprovalReply('通过 all the things'), null, 'all 后面还有别的词就不算');
});

test('不是审批回复的句子一律 null：宁可漏判，也不猜', () => {
  for (const text of ['', '   ', '今天的天气不错', '通过一下', '#3', 'all', '不许通过', '通过 #abc', '拒绝 #1 好耶']) {
    assert.equal(parseApprovalReply(text), null, `不该解析：${JSON.stringify(text)}`);
  }
});

test('isApprovalWord 只按整句词面判定（给「答复提问」分流用）', () => {
  assert.equal(isApprovalWord('通过'), true);
  assert.equal(isApprovalWord('NO'), true);
  assert.equal(isApprovalWord('通过 #1'), false);
  assert.equal(isApprovalWord('好的'), false);
});
