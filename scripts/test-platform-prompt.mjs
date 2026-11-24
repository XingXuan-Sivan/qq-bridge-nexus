import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { parsePlatformPrompt, deliveredMechanicsText, promptSectionText } from '../src/user-side/prompt.mjs';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../profiles/platforms/qq');

function read(fileName) {
  return fs.readFileSync(path.join(dir, fileName), 'utf8').replace(/^\uFEFF/, '');
}

test('mechanics carries platform facts and no strategy or tool protocol', () => {
  const text = read('mechanics.md');
  assert.ok(text.length > 900, `mechanics too short: ${text.length}`);
  for (const heading of ['【这个地方是什么样】', '【认人：只认 QQ 号】', '【内容形态】']) {
    assert.ok(text.includes(heading), `missing heading: ${heading}`);
  }
  // 语感与策略归 style.md；工具怎么调归核心与工具 schema。写进这里会在会话里出现两份。
  for (const foreign of ['【反 AI 味', '【保持主体性', '【该说/不该说', '【等、回', '【QQ 工具协议', 'op=', 'read_messages', 'send_message']) {
    assert.ok(!text.includes(foreign), `不属于平台事实的内容不应出现在 mechanics 里: ${foreign}`);
  }
  assert.ok(!text.includes('moe'), '与平台无关的外部站点不应出现在 mechanics 里');
});

test('mechanics is layered: facts stay resident, low-frequency forms stay ondemand', () => {
  const parsed = parsePlatformPrompt(read('mechanics.md'));
  assert.deepEqual(parsed.problems, []);
  assert.equal(parsed.segmented, true);

  for (const heading of ['【这个地方是什么样】', '【认人：只认 QQ 号】', '【内容形态】']) {
    assert.ok(parsed.sections.resident.includes(heading), `resident 层缺 ${heading}`);
  }
  for (const heading of ['【不常用的内容形态】']) {
    assert.ok(parsed.sections.ondemand.includes(heading), `ondemand 层缺 ${heading}`);
  }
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
  assert.ok(text.length > 1500 && text.length < 2600, `style length out of range: ${text.length}`);
  for (const heading of ['【反 AI 味', '【保持主体性】', '【该说/不该说】', '【分条与节奏】', '【记忆卫生】']) {
    assert.ok(text.includes(heading), `missing heading: ${heading}`);
  }
  for (const foreign of ['op=', 'until:', 'readThroughSeq', 'terminal=', 'read_messages', 'send_message', 'wait_for_messages', '【等、回']) {
    assert.ok(!text.includes(foreign), `机制语法不属于 style: ${foreign}`);
  }
});

test('factory copies match their live files byte for byte', () => {
  assert.equal(read('mechanics.default.md'), read('mechanics.md'), 'mechanics.default.md 必须与 mechanics.md 逐字一致');
  assert.equal(read('style.default.md'), read('style.md'), 'style.default.md 必须与 style.md 逐字一致');
});
