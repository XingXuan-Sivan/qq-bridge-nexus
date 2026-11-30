import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { parsePlatformPrompt, deliveredMechanicsText, promptSectionText } from '../src/user-side/prompt.mjs';
import { checkContract, mergeContract } from '../src/runtime/prompt-contract.mjs';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../profiles/platforms/qq');

function read(fileName) {
  return fs.readFileSync(path.join(dir, fileName), 'utf8').replace(/^\uFEFF/, '');
}

test('mechanics carries platform facts and no strategy or tool protocol', () => {
  const text = read('mechanics.md');
  // 下限只用来防「整篇被清空」，不是字数规格：标签之间的空行可有可无，不算内容。
  assert.ok(text.length > 850, `mechanics too short: ${text.length}`);
  const checked = checkContract(text, { required: ['platform-shape', 'identity-rule', 'content-shapes'], recommended: ['rare-shapes'] });
  assert.deepEqual(checked.missing, [], `缺小节：${checked.missing.join(' / ')}`);
  assert.deepEqual(checked.malformed, []);
  assert.deepEqual(checked.unknown, []);
  // 语感与策略归 style.md；工具怎么调归核心与工具 schema。写进这里会在会话里出现两份。
  for (const foreign of ['op=', 'until:', 'readThroughSeq', 'read_messages', 'send_message', '【']) {
    assert.ok(!text.includes(foreign), `不属于平台事实的内容不应出现在 mechanics 里: ${foreign}`);
  }
  assert.ok(!text.includes('moe'), '与平台无关的外部站点不应出现在 mechanics 里');
});

test('mechanics is layered: facts stay resident, low-frequency forms stay ondemand', () => {
  const parsed = parsePlatformPrompt(read('mechanics.md'));
  assert.deepEqual(parsed.problems, []);
  assert.equal(parsed.segmented, true);
  assert.equal(parsed.format, 2);

  for (const tag of ['platform-shape', 'identity-rule', 'content-shapes']) {
    assert.ok(parsed.sections.resident.includes(`<${tag}>`), `resident 层缺 <${tag}>`);
  }
  assert.ok(parsed.sections.ondemand.includes('<rare-shapes>'), 'ondemand 层缺 <rare-shapes>');
  for (const topic of ['引用', '合并转发', '拍一拍', '表情包', '语音条']) {
    assert.ok(parsed.sections.ondemand.includes(topic), `ondemand 层缺 ${topic}`);
  }
  assert.ok(parsed.sections.resident.length < 1000, `resident 层超过 1000 字：${parsed.sections.resident.length}`);
  assert.ok(
    deliveredMechanicsText(parsed).length < promptSectionText(parsed, 'full').length,
    'resident 必须短于全文',
  );
});

test('style stays on voice and strategy, without mechanism syntax', () => {
  const text = read('style.md');
  assert.ok(text.length > 1500 && text.length < 6000, `style length out of range: ${text.length}`);
  const checked = mergeContract({ style: { maxChars: 8000 } });
  const result = checkContract(text, checked.style);
  assert.deepEqual(result.malformed, []);
  for (const tag of ['anti-ai', 'agency', 'when-to-speak', 'pacing', 'memory-hygiene']) {
    assert.ok(text.includes(`<${tag}>`), `missing section: <${tag}>`);
  }
  for (const foreign of ['op=', 'until:', 'readThroughSeq', 'terminal=', 'read_messages', 'send_message', '【']) {
    assert.ok(!text.includes(foreign), `机制语法不属于 style: ${foreign}`);
  }
});

test('factory copies match their live files byte for byte', () => {
  assert.equal(read('mechanics.default.md'), read('mechanics.md'), 'mechanics.default.md 必须与 mechanics.md 逐字一致');
  assert.equal(read('style.default.md'), read('style.md'), 'style.default.md 必须与 style.md 逐字一致');
});
