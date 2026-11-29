import test from 'node:test';
import assert from 'node:assert/strict';

import { PROMPT_TAGS, TAG_NAME_RE, isReservedTag, isPromptTag } from '../src/runtime/prompt-vocab.mjs';

test('PROMPT_TAGS 是 12 个唯一小写标签，顺序即装配顺序', () => {
  assert.equal(PROMPT_TAGS.length, 12);
  assert.equal(new Set(PROMPT_TAGS).size, 12);
  assert.deepEqual([...PROMPT_TAGS], [
    'notice',
    'identity',
    'persona',
    'safety',
    'mechanics',
    'style',
    'situation',
    'memory',
    'resources',
    'snapshot',
    'actions',
    'plugin',
  ]);
  for (const tag of PROMPT_TAGS) assert.ok(TAG_NAME_RE.test(tag), tag);
});

test('每个标签名都自己是合法的', () => {
  for (const tag of PROMPT_TAGS) assert.equal(isPromptTag(tag), true);
  assert.equal(isPromptTag('bridge-context'), false);
  assert.equal(isReservedTag('bridge-context'), true);
  assert.equal(isReservedTag('resident'), true);
  assert.equal(isReservedTag('plugin-extra'), false);
});

test('标签名规则：小写开头、2–40 位', () => {
  assert.ok(TAG_NAME_RE.test('a1'));
  assert.ok(!TAG_NAME_RE.test('a'));
  assert.ok(!TAG_NAME_RE.test('A1'));
  assert.ok(!TAG_NAME_RE.test('-a'));
  assert.ok(!TAG_NAME_RE.test('a'.repeat(41)));
});
