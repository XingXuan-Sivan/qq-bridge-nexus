// 空平台闸门（DEV-016）：新平台只写一行 conversationTypes，也必须能开箱跑起来。
//
// 做法：在真实 bridge 的临时副本里，把 QQ 平台的档案换成「只有声明、没有正文」的目录，
// 删掉 mechanics / style / tools 与两份出厂副本，再跑一次完整唤醒渲染。
// 断言分三层：
//   1. 平台投递段必须为空——这是「平台侧什么都没写」的直接证据；
//   2. 整篇不得出现 QQ 专有词、旧工具名、工具参数语法，长度 < 4000；
//   3. 行为退回 DEFAULT_BEHAVIOR，且核心段仍然非空（缺档案不崩、不空）。
// 核心自己还残留「群 / 私聊」（safety-prompt 与工具 schema，P2 的债），
// 用计数基线钉住：新增一处就红，清掉之后把基线调低。
import assert from 'node:assert/strict';
import test from 'node:test';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import { DEFAULT_BEHAVIOR } from '../src/session/behavior.mjs';

const KEY = 'qq:private:1000000002';

// 只有声明：会话类型标出哪个是私聊、哪个是群，其余一概不写。
const DECL = 'conversationTypes:\n  private: direct\n  group: group\n';

// 空平台目录：正文、出厂副本、工具声明全部删掉。
const FILES = {
  'profiles/platforms/qq/platform.yml': DECL,
  'profiles/platforms/qq/mechanics.md': null,
  'profiles/platforms/qq/mechanics.default.md': null,
  'profiles/platforms/qq/style.md': null,
  'profiles/platforms/qq/style.default.md': null,
  'profiles/platforms/qq/tools.yml': null,
};

// 核心侧平台词：零基线。核心的机制文本不该假设会话是群聊还是私聊。
// 只查「真的在讲平台形态」的几个词；单独的「群」不算 —— 「意群」是分条术语，
// 按字面统计会把它误判成平台假设。
const CORE_PLATFORM_PATTERNS = Object.freeze(['群聊', '群里', '群友', '群名片', '私聊']);

// 平台专有词：一个与平台无关的最小目录不该带出这些。
const PLATFORM_ONLY_WORDS = ['QQ', '戳', '表情包'];

const OLD_TOOL_NAMES = [
  'read_messages',
  'send_message',
  'conversation_state',
  'mark_read',
  'set_wake_config',
];

const TOOL_SYNTAX = [/\bop\s*=/, /\btimeoutMs\s*=/, /\bthroughSeq\s*=/];

test('a platform that only declares conversationTypes still renders a clean wake prompt', async () => {
  const h = await bridgeHarness({ files: FILES });
  try {
    const text = h.buildWakePromptV2(KEY, 'atMention');

    // 1. 平台投递段：没有 mechanics，平台贡献必须是零。
    assert.equal(h.platformPromptTextFor(KEY), '', '没有 mechanics.md 时平台投递段必须为空');
    for (const marker of ['<platform-shape>', '<identity-rule>', '<content-shapes>', '<rare-shapes>']) {
      assert.ok(!text.includes(marker), `平台机制说明的标题不应出现在空平台渲染里: ${marker}`);
    }

    // 2. 整篇：不夹带平台专有词，不教工具怎么调，不超预算。
    for (const word of PLATFORM_ONLY_WORDS) {
      assert.ok(!text.includes(word), `空平台渲染里出现了平台专有词「${word}」`);
    }
    for (const tool of OLD_TOOL_NAMES) {
      assert.ok(!text.includes(tool), `空平台渲染里出现了旧工具名 ${tool}`);
    }
    for (const pattern of TOOL_SYNTAX) {
      assert.ok(!pattern.test(text), `空平台渲染里出现了工具参数语法 ${pattern.source}`);
    }
    assert.ok(text.length > 500, `渲染结果太短（${text.length}），核心段可能为空`);
    assert.ok(text.length < 4000, `渲染结果 ${text.length} 字，超过唤醒提示预算`);
    // 只有声明、没有工具表时，动作清单本来就不该有；核心的边界说明必须在。
    assert.ok(text.includes('能力边界：'), '核心段（能力边界）不见了');

    // 3. 缺档案时行为退回内核默认，不能读到上一份有效值。
    const behavior = h.behaviorOf(KEY);
    const triggers = h.triggerEventsOf(KEY);
    // 空平台没声明 send 工具 → 内核按 R1 派生 social-v1：每条消息都算叫到、不掷骰子、拍一拍不叫。
    assert.equal(triggers.anyMessage, false, '没有 send 能力时退到一代语义：文本直发、普通消息按概率入场');
    assert.equal(triggers.poke, false, '一代没有拍一拍触发面');
    assert.equal(triggers.probability, 0.1, '一代按 10% 的普通消息进活跃');
    assert.equal(behavior.prompt, '', 'prompt 应退回空串');
    // behaviorOf 的值来自 VM，跨 realm 的普通对象不能直接 deepStrictEqual，先 JSON 归一化。
    assert.deepEqual(
      JSON.parse(JSON.stringify(behavior)),
      JSON.parse(JSON.stringify(DEFAULT_BEHAVIOR)),
      '行为应整体等于 DEFAULT_BEHAVIOR',
    );

    // 4. 核心侧平台词：一处都不许有。核心代码只写机制，形态判断是平台的事。
    const remaining = [];
    for (const word of CORE_PLATFORM_PATTERNS) {
      const count = text.split(word).length - 1;
      if (count > 0) remaining.push(`${word}×${count}`);
    }
    assert.deepEqual(
      remaining,
      [],
      `空平台渲染里出现了核心侧平台词：${remaining.join('、')}\n`
        + text.split('\n').filter((line) => CORE_PLATFORM_PATTERNS.some((w) => line.includes(w))).join('\n'),
    );
    console.log('核心侧平台词：0 处');
  } finally {
    await h.close();
  }
});
