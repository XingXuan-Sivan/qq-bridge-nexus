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

const KEY = 'qq:private:2897715886';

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

// DEV-016 基线：核心侧平台词在空平台渲染里的出现次数（P2 清到 0 后删掉）。
// 来源：src/runtime/safety-prompt.mjs:19 / :50（群友、群聊与私聊），
//       src/bridge.js:2474（群里有你能接的话题）；工具声明缺失时 act 的说明不会出现，
//       所以只保留渲染里真的看得见的这几处。
const CORE_PLATFORM_WORDS = Object.freeze({ 群: 5, 私聊: 1 });

// 平台专有词：一个与平台无关的最小目录不该带出这些。
const PLATFORM_ONLY_WORDS = ['QQ', '戳', '表情包'];

const OLD_TOOL_NAMES = [
  'read_messages',
  'send_message',
  'conversation_state',
  'mark_read',
  'set_wake_config',
  'wait_for_messages',
];

const TOOL_SYNTAX = [/\bop\s*=/, /\btimeoutMs\s*=/, /\bthroughSeq\s*=/];

test('a platform that only declares conversationTypes still renders a clean wake prompt', async () => {
  const h = await bridgeHarness({ files: FILES });
  try {
    const text = h.buildWakePromptV2(KEY, 'atMention');

    // 1. 平台投递段：没有 mechanics，平台贡献必须是零。
    assert.equal(h.platformPromptTextFor(KEY), '', '没有 mechanics.md 时平台投递段必须为空');
    for (const marker of ['【这个地方是什么样】', '【认人：只认 QQ 号】', '【内容形态】', '【不常用的内容形态】']) {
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
    assert.ok(text.includes('【能力边界】'), '核心段（能力边界）不见了');

    // 3. 缺档案时行为退回内核默认，不能读到上一份有效值。
    const behavior = h.behaviorOf(KEY);
    assert.equal(behavior.wake.poke, false, 'poke 应退回默认 false');
    assert.equal(behavior.wake.name, false, 'name 应退回默认 false');
    assert.equal(behavior.wake.probability, 0, 'probability 应退回默认 0');
    assert.equal(behavior.prompt, '', 'prompt 应退回空串');
    // behaviorOf 的值来自 VM，跨 realm 的普通对象不能直接 deepStrictEqual，先 JSON 归一化。
    assert.deepEqual(
      JSON.parse(JSON.stringify(behavior)),
      JSON.parse(JSON.stringify(DEFAULT_BEHAVIOR)),
      '行为应整体等于 DEFAULT_BEHAVIOR',
    );

    // 4. 核心侧平台词：只许持平或减少（P2 的债，见文件头）。
    const counts = {};
    for (const word of Object.keys(CORE_PLATFORM_WORDS)) {
      counts[word] = text.split(word).length - 1;
      assert.ok(
        counts[word] <= CORE_PLATFORM_WORDS[word],
        `核心侧平台词「${word}」从 ${CORE_PLATFORM_WORDS[word]} 处增到 ${counts[word]} 处：\n`
          + text.split('\n').filter((line) => line.includes(word)).join('\n'),
      );
    }
    const remaining = Object.values(counts).reduce((sum, n) => sum + n, 0);
    console.log(`核心侧平台词剩余 ${remaining} 处（P2 债，目标 0）`);
  } finally {
    await h.close();
  }
});
