// 内置段落块化的端到端测试：
// - 每个内置块能被单独关掉、单独收紧上限；
// - 关掉一块不留空行，也不带走其它块。
// 这里走 bridgeHarness 真跑 buildWakePromptV2，避免只测注册表而漏掉桥接接线。
import test from 'node:test';
import assert from 'node:assert/strict';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const KEY = 'qq:group:1000000007';

async function capture(config, behavior = {}, files = {}) {
  const bridge = await bridgeHarness({
    config: { socialV2: { enabled: true }, ...config },
    behavior,
    files,
    savedState: { sessions: {}, socialV2: { conversations: {} } },
  });
  try {
    return bridge.buildWakePromptV2(KEY, 'followup');
  } finally {
    await bridge.close();
  }
}

test('core-stickers：一个块一个标题；许可常驻，提醒只是多一行', async () => {
  // 只认块内机制行：语感那节也讲表情包，拿关键词当存在标记会误判。
  const markers = ['- 发：', '- 收：', '- 可用表情：', '- 表情包发送提醒：'];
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
  assert.match(always, /收藏里有 1 个表情/);
  assert.match(always, /- 发：想配一张时，单独调 sticker（op=send_sticker）/);
  assert.match(always, /- 可用表情：开心小猫。/);
  assert.match(always, /- 收：用 sticker（op=collect_sticker） 收进收藏/);
  assert.match(always, /<situation>[\s\S]*表情包发送提醒：不要一直不发表情包[\s\S]*<\/situation>/, '收/发提醒进 <situation>');
  assert.ok(always.includes('- 表情包发送提醒：不要一直不发表情包。对方刚发来表情、这话有情绪/梗、或许多轮没配过，就用 sticker（op=send_sticker） 主动发送。按照概率（1）本轮应当发送表情包。'));
  assert.ok(always.indexOf('- 收：') < always.indexOf('- 发：'), '说明顺序：收 → 发');
  assert.ok(always.indexOf('- 发：') < always.indexOf('- 可用表情：'), '说明顺序：发 → 可用表情');

  // 参考上限 0：不列名字，机制与提醒照给。
  const noSample = await capture({}, { sticker: { enabled: true, nudgeChance: 1, samplePerTurn: 0 } }, files);
  assert.equal(noSample.includes('- 可用表情：'), false, '上限 0 就不给参考');
  assert.match(noSample, /- 发：/);

  // p=0：没有提醒，但许可还在 —— 机制照给，标记照样能发。
  const never = await capture({}, { sticker: { enabled: true, nudgeChance: 0 } }, files);
  assert.match(never, /收藏里有 1 个表情/);
  assert.match(never, /- 发：/);
  assert.match(never, /- 收：/);
  assert.equal(never.includes('表情包发送提醒'), false, '概率 0 就不提醒');

  const disabled = await capture({ prompt: { nodes: { 'resources.stickers': { enabled: false }, 'situation.sticker-nudge': { enabled: false } } } }, { sticker: { enabled: true, nudgeChance: 1 } }, files);
  assert.equal(markers.some((line) => disabled.includes(line)), false, '关掉后不应再出现表情块');
  assert.ok(disabled.length < always.length, '关掉一块后 prompt 应变短');
});

test('core-skills：技能只以「名字 + 一句说明」进提示，关掉后整段消失', async () => {
  // 技能只有一个来源：技能库（extensions/skills/<id>/SKILL.md）。夹具把仓库搬到临时目录，
  // 所以这里用 files 直接写进临时仓库里的技能库。
  const files = {
    'extensions/skills/demo-skill/SKILL.md': '---\nname: demo-skill\ndescription: 一段演示用技能说明\n---\n正文很长，不应该整段进提示词。\n',
  };
  const enabled = await capture({}, {}, files);
  assert.match(enabled, /可用技能（需要时用文件工具读对应 SKILL\.md 看全文/, '应有一行固定标题');
  assert.match(enabled, /- demo-skill：一段演示用技能说明/, '技能应以单行形式出现');
  assert.doesNotMatch(enabled, /正文很长，不应该整段进提示词/, 'SKILL.md 正文不应被整段注入');

  const disabled = await capture({ prompt: { nodes: { 'resources.skills': { enabled: false } } } }, {}, files);
  assert.doesNotMatch(disabled, /可用技能（需要时用文件工具读/, '关掉后不应再出现技能段');
  assert.ok(disabled.length < enabled.length, '关掉技能块后 prompt 应变短');
});

test('展示唤醒目的，不把主动机会和冷场合并成同一段话', async () => {
  const h = await bridgeHarness();
  try {
    const key = 'qq:group:456';
    const reason = r => h.buildWakePromptV2(key,r);
    assert.match(reason('proactive'), /【主动机会】可以主动开个话题/);
    assert.match(reason('idle'), /对话安静了一会儿/);
    assert.doesNotMatch(reason('proactive'), /ambient|新增 0 条|被叫醒不等于|积极性：|第一次见面/);
    assert.doesNotMatch(reason('ownerRelay'), /有人直接找你/);
    assert.match(reason('atMention'), /有人直接找你。/);
  } finally { await h.close(); }
});

for (const [key, kinds, directed] of [
  ['qq:private:123', ['poke'], false],
  ['qq:private:123', ['poke', 'message'], false],
  ['qq:private:123', ['message'], true],
  ['qq:group:456', ['message'], true],
  ['qq:group:456', ['poke'], false],
]) {
  test('续谈按会话和实际消息选文案 ' + [key, kinds, directed].join(' '), async () => {
    const h = await bridgeHarness({ savedState: { sessions: {}, socialV2: { conversations: {} } } });
    h.setReady(true);
    try {
      h.getSocialV2State(key).unread = kinds.map((kind, i) => ({
        seq: i + 1, sender: '小林', userId: '123', kind, text: kind === 'poke' ? '拍了拍你' : '后来呢',
      }));
      const out = await h.deliverPromptNow(key, '', {
        wakeReason: 'poke', continuity: { lastLine: '看过了\n你觉得呢', exchanges: 2, directed },
      });
      assert.equal(out.ok, true);
      const text = h.calls.prompts.at(-1).content.map(part => part.text).join('\n');
      assert.ok(text.includes('新增 ' + kinds.length + ' 条。'));
      assert.equal(text.includes('有人直接找你。'),directed);
      assert.doesNotMatch(text, /先看大家|再次点名|顺着刚才的话题/);
      if (key.includes('private')) assert.doesNotMatch(text, /先看大家|再次点名/);
      assert.match(text, /你上次发出的消息.*\n- 看过了\n- 你觉得呢/);
    } finally {
      await h.close();
    }
  });
}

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
    assert.match(text, /刚说到那家店/, '续期正文要跟着出现');
    assert.match(text, /收藏里有 1 个表情/, '声明了 continuity 的表情块跟着出现');
    assert.ok(text.includes('表情包发送提醒：不要一直不发表情包'), '续期照常掷提醒');
    assert.doesNotMatch(text, /会话令牌：/, '只声明 wake 的块不跟着出现');
  } finally {
    await bridge.close();
  }
});
