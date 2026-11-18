import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { parsePlatformPrompt, deliveredPromptText, promptSectionText } from '../src/user-side/prompt.mjs';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../profiles/platforms/qq');

function read(fileName) {
  return fs.readFileSync(path.join(dir, fileName), 'utf8').replace(/^\uFEFF/, '');
}

test('platform prompt file carries the QQ sections and nothing from the other two layers', () => {
  const text = read('prompt.md');
  // 平台层只有平台话术：QQ 场景规则、认人、工具协议、操作即动作、群管禁令、发送禁令，约 6k。
  assert.ok(text.length > 4000, `prompt too short: ${text.length}`);
  for (const heading of [
    '【QQ 场景规则】',
    '【认人：只认 QQ 号】',
    '【QQ 工具协议',
    '【操作即动作，不是 API】',
    '【群聊不是客服队列】',
    '【不要当群管家/主持人】',
    '【发送与汇报禁令',
  ]) {
    assert.ok(text.includes(heading), `missing heading: ${heading}`);
  }
  // 安全边界与送达方式归能力档，节奏与等待归行为档案：写进这里就会在会话里出现两份。
  for (const foreign of ['【安全边界', '【送达方式：', '【等、回与沉睡前观察】', '【反 AI 味', '【记忆卫生】']) {
    assert.ok(!text.includes(foreign), `能力档/行为档案段落不应出现在平台提示词里: ${foreign}`);
  }
  assert.ok(!text.includes('id: persona'), 'persona 键不应出现在平台提示词里');
  assert.ok(!text.includes('{{model}}'), '模型变量不应出现在平台提示词里');
  assert.ok(!/^\s*You are a coding agent/m.test(text), '身份底稿不应出现在平台提示词里');
  assert.ok(!text.trimEnd().endsWith('config:'), '文件尾部不应混入 YAML 键');
});

test('platform prompt is layered: hard rules stay resident, low-frequency ops stay ondemand', () => {
  const text = read('prompt.md');
  const parsed = parsePlatformPrompt(text);
  assert.deepEqual(parsed.problems, []);
  assert.equal(parsed.segmented, true);

  // 每轮都在的硬规则与安全边界：不能掉进按需层，否则「省 token」会变成「安全约束消失」。
  for (const heading of ['【QQ 场景规则】', '【认人：只认 QQ 号】', '【模式切换只能由管理员确认】', '【发送与汇报禁令']) {
    assert.ok(parsed.sections.resident.includes(heading), `resident 层缺 ${heading}`);
  }
  // 高频原语进 boot：每轮都可能用到，靠首轮整段给一次 + 台账重投。
  for (const heading of ['【发送】', '【会话令牌】', '【先读已有消息】', '【已读水位】', '【唤醒与自主权】', '【等待与收尾】', '【轻量记忆】']) {
    assert.ok(parsed.sections.boot.includes(heading), `boot 层缺 ${heading}`);
  }
  // 低频 op 进 ondemand，boot 里必须留一条能取到它的路（B1：可以少给，不能给不到）。
  for (const heading of ['【看图】', '【引用与点名】', '【合并转发】', '【拍一拍】', '【表情包】', '【偷图收藏】', '【发语音']) {
    assert.ok(parsed.sections.ondemand.includes(heading), `ondemand 层缺 ${heading}`);
  }
  assert.ok(parsed.sections.boot.includes('section=ondemand'), 'boot 层必须写明 ondemand 的取法');

  // 投递的那一份确实比全文短：分层不省字符就是白分。
  assert.ok(
    deliveredPromptText(parsed).length < promptSectionText(parsed, 'full').length,
    'resident + boot 必须短于全文',
  );
});

test('factory copy is the same file as the live prompt', () => {
  assert.equal(read('prompt.default.md'), read('prompt.md'), 'prompt.default.md 必须与 prompt.md 逐字一致');
});
