// 提问的回答解析（src/admin/question-reply.mjs）。
//
// 这层不认平台：通知里展示什么序号，解析就只认那些序号；选项正文一律不当答案。
import test from 'node:test';
import assert from 'node:assert/strict';

import { answered, isAnswerWord, parseQuestionReply, questionNumbering, resolveAnswer } from '../src/admin/question-reply.mjs';

const questions = (count, options = 2) => Array.from({ length: count }, (_, i) => ({
  id: `q${i + 1}`,
  question: `问题 ${i + 1}`,
  options: Array.from({ length: options }, (_, at) => ({ label: `选项${at + 1}` })),
}));

test('序号：单问一律数字，多问按数字/字母逐问轮换，选项超过 26 退回数字', () => {
  assert.deepEqual(questionNumbering(questions(1)).map((n) => n.labels.join('')), ['12']);
  assert.deepEqual(questionNumbering(questions(3)).map((n) => n.labels.join('')), ['12', 'AB', '12']);
  const many = questionNumbering([
    { id: 'q1', question: 'a', options: Array.from({ length: 27 }, (_, i) => ({ label: `x${i}` })) },
    { id: 'q2', question: 'b', options: [{ label: 'y' }] },
  ]);
  assert.equal(many[0].style, 'digit', '超过 26 个选项时字母排不下，改回数字');
  assert.equal(many[1].style, 'alpha');
});

test('解析：只有「答 #N」开头才算回答，别的消息一律不动', () => {
  assert.equal(parseQuestionReply('答'), null);
  assert.equal(parseQuestionReply('好的我答一下'), null);
  assert.equal(isAnswerWord('答 #7 1'), true);
  assert.equal(isAnswerWord('答案是 1'), false);

  assert.deepEqual(parseQuestionReply('答 #7 1'), { id: 7, mode: 'single', body: '1' });
  assert.deepEqual(parseQuestionReply('答7 1'), { id: 7, mode: 'single', body: '1' });
  assert.deepEqual(parseQuestionReply('答 #7 问题2 A'), { id: 7, mode: 'per-question', questionIndex: 1, body: 'A' });
  assert.deepEqual(parseQuestionReply('答 #7 第2问 A'), { id: 7, mode: 'per-question', questionIndex: 1, body: 'A' });
  assert.deepEqual(parseQuestionReply('答 #7\n1\nA'), { id: 7, mode: 'lines', lines: ['1', 'A'] });
  assert.deepEqual(parseQuestionReply('答 #7'), { id: 7, mode: 'lines', lines: [] }, '只写了编号时按行模式处理，由调用方提示补答');
  assert.deepEqual(parseQuestionReply('答 #7 第三个问题我自己定'), { id: 7, mode: 'single', body: '第三个问题我自己定' });
});

test('取值：序号命中选项就给 selected，否则整段当自定义回答，空串不算答', () => {
  const numbers = [{ style: 'digit', labels: ['1', '2'] }];
  const alpha = [{ style: 'alpha', labels: ['A', 'B'] }];
  assert.deepEqual(resolveAnswer(questions(1)[0], numbers[0].labels, '2'), { id: 'q1', selected: ['选项2'] });
  assert.deepEqual(resolveAnswer(questions(1)[0], alpha[0].labels, 'b'), { id: 'q1', selected: ['选项2'] }, '字母不区分大小写');
  assert.deepEqual(resolveAnswer(questions(1)[0], numbers[0].labels, '都行'), { id: 'q1', selected: [], custom: '都行' });
  assert.equal(resolveAnswer(questions(1)[0], numbers[0].labels, '   '), null);
  assert.deepEqual(resolveAnswer(questions(1)[0], numbers[0].labels, '3'), { id: 'q1', selected: [], custom: '3' }, '没有第 3 项就当自定义回答');
  assert.equal(answered({ id: 'q1', selected: ['选项1'] }), true);
  assert.equal(answered({ id: 'q1', selected: [], custom: '' }), false);
});
