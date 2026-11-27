// 内置段落块化的端到端测试：
// - core-memory 关掉后，wake prompt 里不再出现记忆摘要；
// - core-memory 的 maxChars 能单独收紧，且不乱码、不截半句以外的内容。
// 这里走 bridgeHarness 真跑 buildWakePromptV2，避免只测注册表而漏掉桥接接线。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const KEY = 'qq:group:1047096216';

function seedSocial(bridge) {
  bridge.localMemory.add({ key: KEY, category: 'topic', content: '周末去哪玩' });
  bridge.localMemory.add({ key: KEY, category: 'thought', content: '想问问他上次说的那家店', extra: { motivation: 'curiosity' } });
  bridge.localMemory.add({ key: KEY, category: 'impression', content: '', extra: { target: '小明', traits: ['爱迟到', '会做饭'], interactionCount: 12 } });
  bridge.localMemory.add({ key: KEY, category: 'rule', content: '不要在群里提工作' });
}

async function capture(config, behavior = {}, files = {}) {
  const bridge = await bridgeHarness({
    config: { socialV2: { enabled: true }, ...config },
    behavior,
    files,
    savedState: { sessions: {}, socialV2: { conversations: {} } },
  });
  try {
    seedSocial(bridge);
    return bridge.buildWakePromptV2(KEY, 'followup');
  } finally {
    await bridge.close();
  }
}

test('core-memory：默认注入记忆摘要，关掉后整段消失，maxChars 可单独收紧', async () => {
  const enabled = await capture({});
  assert.match(enabled, /【进行中的话题】/, '默认应包含记忆摘要段');
  assert.match(enabled, /周末去哪玩/);

  const disabled = await capture({ promptBlocks: { 'core-memory': { enabled: false } } });
  assert.doesNotMatch(disabled, /【进行中的话题】/, '关掉后不应再出现该段');
  assert.doesNotMatch(disabled, /周末去哪玩/);
  assert.ok(disabled.length < enabled.length, '关掉一块后 prompt 应变短');

  const clipped = await capture({ promptBlocks: { 'core-memory': { maxChars: 120 } } });
  assert.match(clipped, /【进行中的话题】/, '限额只截断，不应整段消失');
  assert.ok(clipped.length < enabled.length, '限额后 prompt 应变短');
  assert.ok(clipped.length > disabled.length, '限额后仍应保留一部分摘要');
});

// S2：记忆走 memory provider（默认为 local-digest）。
// 判据：关 provider 后无记忆段、注入上限可收紧。
test('memory：local-digest 可关、注入上限可配', async () => {
  const enabled = await capture({});
  assert.match(enabled, /【进行中的话题】/);

  const byProvider = await capture({ memory: { providers: { 'local-digest': { enabled: false } } } });
  assert.doesNotMatch(byProvider, /【进行中的话题】/, '关掉 local-digest 后不应有记忆段');
  assert.ok(byProvider.length < enabled.length);

  const clipped = await capture({ memory: { inject: { maxChars: 120 } } });
  assert.ok(clipped.length < enabled.length, '注入上限应收紧记忆段');
  assert.ok(clipped.length > byProvider.length, '只截断，不应整段消失');
  assert.ok(!clipped.includes('小明'), '超出上限的印象行应被截掉');

});

test('core-stickers：默认不给表情清单；打开后给清单，也能单独关掉该块', async () => {
  const marker = '【表情包策略：像真人一样用，不刷屏】';
  const stickers = [{ id: 'st1', resId: 'st1', url: 'https://public.invalid/a.png', md5: 'st1', desc: '开心小猫', tags: ['开心'] }];
  const files = { 'state/stickers.json': stickers };
  const byDefault = await capture({}, {}, files);
  assert.ok(byDefault.includes(marker), '默认就给「怎么发」，不再要求清单开关');

  const noList = await capture({}, { sticker: { injectCount: 0 } }, files);
  assert.ok(noList.includes(marker), 'injectCount=0 仍然给策略句');
  assert.ok(!noList.includes('开心小猫'), 'injectCount=0 不给清单');

  const enabled = await capture({}, { sticker: { injectCount: 8 } }, files);
  assert.ok(enabled.includes('开心小猫'), '给了张数才附清单');

  const disabled = await capture({ promptBlocks: { 'core-stickers': { enabled: false } } }, { sticker: { injectCount: 8 } }, files);
  assert.ok(!disabled.includes(marker), '关掉后不应再出现表情策略段');
  assert.match(disabled, /【进行中的话题】/, '关掉表情块不应影响记忆段');
  assert.ok(disabled.length < enabled.length, '关掉一块后 prompt 应变短');
});

test('core-skills：技能只以「名字 + 一句说明」进提示，关掉后整段消失', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'qq-bridge-skills-'));
  await mkdir(path.join(dir, 'demo-skill'), { recursive: true });
  await writeFile(path.join(dir, 'demo-skill', 'SKILL.md'), '---\nname: demo-skill\ndescription: 一段演示用技能说明\n---\n正文很长，不应该整段进提示词。\n', 'utf8');
  try {
    const enabled = await capture({ skills: { dirs: [dir] } });
    assert.match(enabled, /可用技能（需要时用文件工具读对应 SKILL\.md 看全文/, '应有一行固定标题');
    assert.match(enabled, /- demo-skill：一段演示用技能说明/, '技能应以单行形式出现');
    assert.doesNotMatch(enabled, /正文很长，不应该整段进提示词/, 'SKILL.md 正文不应被整段注入');

    const disabled = await capture({ skills: { dirs: [dir] }, promptBlocks: { 'core-skills': { enabled: false } } });
    assert.doesNotMatch(disabled, /可用技能（需要时用文件工具读/, '关掉后不应再出现技能段');
    assert.ok(disabled.length < enabled.length, '关掉技能块后 prompt 应变短');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
