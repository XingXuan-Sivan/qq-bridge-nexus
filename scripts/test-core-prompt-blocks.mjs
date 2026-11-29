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

test('core-stickers：一个块一个标题；许可常驻，提醒只是多一行', async () => {
  // 只认块内机制行：语感那节也以【表情包】开头，拿标题当存在标记会误判。
  const markers = ['- 发：', '- 收：', '- 可用表情：', '- 提醒：'];
  const stickers = [{ id: 'st1', resId: 'st1', url: 'https://public.invalid/a.png', md5: 'st1', desc: '开心小猫', tags: ['开心'] }];
  const files = { 'state/stickers.json': stickers };

  // 关掉整个能力：库里有图也不开口。
  const off = await capture({}, { sticker: { enabled: false } }, files);
  assert.equal(markers.some((line) => off.includes(line)), false, '关掉就没有表情块');

  // 库是空的：没有东西可发，也就没有块。
  const empty = await capture({}, { sticker: { enabled: true, nudgeChance: 1 } }, { 'state/stickers.json': [] });
  assert.equal(markers.some((line) => empty.includes(line)), false, '收藏为空就没有表情块');

  // p=100：不掷骰子，机制 + 参考名字 + 收一起给，提醒带一个当轮参考当例子。
  const always = await capture({}, { sticker: { enabled: true, nudgeChance: 1 } }, files);
  assert.match(always, /【表情包】收藏里有 1 个表情/);
  assert.match(always, /- 发：想配一张时，在正文里写 \[\[表情:吃瓜\]\]/);
  assert.match(always, /- 可用表情：开心小猫。/);
  assert.match(always, /- 收：用 act（op=collect_sticker） 收进收藏/);
  assert.match(always, /- 提醒：这一轮可以配一张表情，比如 \[\[表情:开心小猫\]\]。/);
  assert.ok(always.indexOf('- 收：') < always.indexOf('- 发：'), '说明顺序：收 → 发');
  assert.ok(always.indexOf('- 发：') < always.indexOf('- 可用表情：'), '说明顺序：发 → 可用表情');

  // 参考上限 0：不列名字，机制与提醒照给。
  const noSample = await capture({}, { sticker: { enabled: true, nudgeChance: 1, samplePerTurn: 0 } }, files);
  assert.equal(noSample.includes('- 可用表情：'), false, '上限 0 就不给参考');
  assert.match(noSample, /- 发：/);

  // p=0：没有提醒，但许可还在 —— 机制照给，标记照样能发。
  const never = await capture({}, { sticker: { enabled: true, nudgeChance: 0 } }, files);
  assert.match(never, /【表情包】收藏里有 1 个表情/);
  assert.match(never, /- 发：/);
  assert.match(never, /- 收：/);
  assert.equal(never.includes('- 提醒：'), false, '概率 0 就不提醒');

  const disabled = await capture({ promptBlocks: { 'core-stickers': { enabled: false } } }, { sticker: { enabled: true, nudgeChance: 1 } }, files);
  assert.equal(markers.some((line) => disabled.includes(line)), false, '关掉后不应再出现表情块');
  assert.match(disabled, /【进行中的话题】/, '关掉表情块不应影响记忆段');
  assert.ok(disabled.length < always.length, '关掉一块后 prompt 应变短');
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

// 段内续期：不再是另写一段话术，正文与唤醒共用同一条块渲染链路。
// 判据：正文块在；声明过 continuity 的表情块跟着出现且照常掷提醒；只声明 wake 的块不重复出现。
test('core-continuity：续期走同一条块渲染，声明 continuity 的块跟着出现', async () => {
  const WAKE_KEY = 'qq:group:456';
  const files = { 'state/stickers.json': [{ id: 'a1', resId: 'a1', url: 'https://public.invalid/a1.png', md5: 'a1', desc: '吃瓜' }] };
  const bridge = await bridgeHarness({
    behavior: { sticker: { enabled: true, nudgeChance: 1 } },
    files,
    savedState: { sessions: {}, socialV2: { conversations: {} } },
  });
  bridge.setReady(true);
  try {
    const out = await bridge.deliverPromptNow(WAKE_KEY, '', { wakeReason: 'poke', continuity: { lastLine: '刚说到那家店', exchanges: 2 } });
    assert.equal(out.ok, true, JSON.stringify(out));
    const text = (bridge.calls.prompts.at(-1)?.content ?? []).map((part) => String(part?.text ?? '')).join('\n');
    assert.match(text, /（接着上面那段说。）/, '续期正文要跟着出现');
    assert.match(text, /【表情包】收藏里有 1 个表情/, '声明了 continuity 的表情块跟着出现');
    assert.match(text, /- 提醒：这一轮可以配一张表情，比如 \[\[表情:吃瓜\]\]。/, '续期照常掷提醒');
    assert.doesNotMatch(text, /【会话令牌】/, '只声明 wake 的块不跟着出现');
    assert.doesNotMatch(text, /【进行中的话题】/, '记忆块也不跟着出现');
  } finally {
    await bridge.close();
  }
});
