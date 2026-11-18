// 行为提示词与平台话术的读写（P10.9.1）+ 注入模式归一。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  normalizeBehavior, writeBehaviorData, readBehaviorDocument,
  duplicateBehavior, removeBehaviorFile, listBehaviorFiles,
} from '../src/behaviors/index.mjs';
import {
  readPlatformPrompt, writePlatformPrompt, restorePlatformPrompt,
  listPlatformPrompts, renderPlatformText, parsePlatformPrompt,
  promptSectionText, deliveredPromptText,
} from '../src/user-side/prompt.mjs';

function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cap-prompt-'));
}

/** 一份合法的三层话术（三层都非空，顺序 resident → boot → ondemand）。 */
function layered({ resident = '你好 {displayName}', boot = '【工具】先看群再回。', ondemand = '【低频】拍一拍偶尔用。' } = {}) {
  return [
    '<!-- section: resident -->', resident, '<!-- /section -->', '',
    '<!-- section: boot -->', boot, '<!-- /section -->', '',
    '<!-- section: ondemand -->', ondemand, '<!-- /section -->', '',
  ].join('\n');
}

test('行为档案带 prompt：写入、读回、列表', () => {
  const root = tmpRoot();
  writeBehaviorData({
    root, id: 'b1',
    data: { version: 1, platform: 'qq', kind: 'social-v2', label: '测试行为', description: '', prompt: '【引擎】先说结论。', config: { wake: { defaultMode: 'diving' } } },
  });
  const doc = readBehaviorDocument({ root, id: 'b1' });
  assert.equal(doc.prompt, '【引擎】先说结论。');
  assert.deepEqual(listBehaviorFiles({ root }).map((item) => item.id), ['b1']);
});

test('prompt 超长与未知字段被拒', () => {
  assert.throws(() => normalizeBehavior('x', { version: 1, platform: 'qq', kind: 'social-v1', label: 'x', prompt: 'a'.repeat(20001), config: {} }), /prompt/);
  assert.throws(() => normalizeBehavior('x', { version: 1, platform: 'qq', kind: 'social-v1', label: 'x', unknown: 1, config: {} }), /未知顶层字段/);
});

test('克隆与删除：目标重名拒绝、删除后文件消失', () => {
  const root = tmpRoot();
  writeBehaviorData({ root, id: 'src', data: { version: 1, platform: 'qq', kind: 'social-v2', label: '源', description: '', prompt: 'P', config: {} } });
  duplicateBehavior({ root, fromId: 'src', toId: 'copy' });
  assert.equal(readBehaviorDocument({ root, id: 'copy' }).prompt, 'P');
  assert.throws(() => duplicateBehavior({ root, fromId: 'src', toId: 'copy' }), /已存在/);
  removeBehaviorFile({ root, id: 'copy' });
  assert.throws(() => readBehaviorDocument({ root, id: 'copy' }));
});

test('平台话术：写入带备份、出厂副本可还原、占位符渲染', () => {
  const root = tmpRoot();
  writePlatformPrompt({ root, id: 'qq', text: layered() });
  const first = readPlatformPrompt({ root, id: 'qq' });
  assert.equal(first.segmented, true);
  assert.equal(promptSectionText(first, 'resident'), '你好 {displayName}');
  assert.equal(first.isFactory, true);
  writePlatformPrompt({ root, id: 'qq', text: layered({ resident: '改过的正文' }) });
  assert.equal(readPlatformPrompt({ root, id: 'qq' }).isFactory, false);
  const restored = restorePlatformPrompt({ root, id: 'qq' });
  assert.equal(promptSectionText(restored, 'resident'), '你好 {displayName}');
  assert.deepEqual(listPlatformPrompts({ root }).map((item) => item.id), ['qq']);
  assert.equal(renderPlatformText('{platform}·{owner}', { platform: 'QQ', owner: '管理员' }), 'QQ·管理员');
});

test('分段：层正文与投递正文一致，full 按层顺序拼回', () => {
  const parsed = parsePlatformPrompt(layered({ boot: '【工具】A', ondemand: '【低频】B' }));
  assert.equal(parsed.segmented, true);
  assert.deepEqual(parsed.problems, []);
  assert.equal(promptSectionText(parsed, 'ondemand'), '【低频】B');
  assert.equal(deliveredPromptText(parsed), `${parsed.sections.resident}\n\n${parsed.sections.boot}`);
  assert.equal(promptSectionText(parsed, 'full'), [parsed.sections.resident, parsed.sections.boot, parsed.sections.ondemand].join('\n\n'));
  assert.throws(() => promptSectionText(parsed, 'summary'), /section 只能是/);
});

test('分段结构坏了只能降级：不丢规则，但结构问题全部报出来', () => {
  const broken = [
    '<!-- section: boot -->', '【工具】', '<!-- section: resident -->', '【场景】', '<!-- /section -->',
  ].join('\n');
  const parsed = parsePlatformPrompt(broken);
  assert.equal(parsed.segmented, false);
  assert.ok(parsed.problems.some((item) => item.includes('没有闭合')));
  // 降级成单层：去掉注释的全文都在 resident 里，规则不会「看着在、其实没投」。
  assert.equal(parsed.sections.resident, '【工具】\n【场景】');
  assert.equal(parsed.sections.boot, '');
  const plain = parsePlatformPrompt('没有分层标记的全文');
  assert.equal(plain.segmented, false);
  assert.deepEqual(plain.problems, []);
  assert.equal(plain.sections.resident, '没有分层标记的全文');
});

test('平台话术 id、正文长度与分段结构在写口校验', () => {
  const root = tmpRoot();
  assert.throws(() => writePlatformPrompt({ root, id: 'Bad Id', text: layered() }), /id 不合法/);
  assert.throws(() => writePlatformPrompt({ root, id: 'qq', text: 'x'.repeat(40001) }), /超过/);
  assert.throws(() => writePlatformPrompt({ root, id: 'qq', text: '你好' }), /分层标记/);
  assert.throws(() => writePlatformPrompt({ root, id: 'qq', text: layered({ boot: '' }) }), /boot 层是空的/);
});
