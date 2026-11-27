// 运行期组合语义：行为由平台 behavior 段 + 会话覆盖决定、预设由 Agent 平台是否装桥接预设决定、
// 受众由准入（admission）决定。
//
// 这三条一旦被写死成「装了 Agent 工具就只能闭门当 Agent」，就再也组合不出
// 「带人格的 Agent 进群聊」；这里用 bridge 内部函数把边界钉住。
//
// 已删除的能力（别在这里补断言）：`effectiveMode()` / `passiveAllowed()` / `modeOfBehavior()` /
// 平台条目 `defaultBehavior` / 行为档案预设名（`social-v1`、`social-v2`、`none`）。
// 覆盖点：`behaviorOf()`（本文件）、准入判定 `canEverRun()`（本文件 + test-admission）、
// 行为合并与校验（test-behavior）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import { normalizeBehaviorOverride } from '../src/session/behavior.mjs';

const GROUP = 'qq:group:456';
const PRIVATE = 'qq:private:123';
const STRANGER_GROUP = 'qq:group:999';

test('行为与预设解耦：装了桥接预设 + 会话覆盖行为，两者互不改写', async () => {
  const h = await bridgeHarness();
  try {
    // 会话覆盖是「对象」（只覆盖写了的字段），不再是 social-v2 这类预设名。
    // 触发面已经搬到平台调度，这里用行为段自己的字段验证覆盖语义。
    h.state.profiles[GROUP] = { agentPreset: 'injected', behavior: { sticker: { inviteProbability: 7 } } };
    assert.equal(h.behaviorOf(GROUP).sticker.inviteProbability, 7);
    assert.equal(h.behaviorOf(GROUP).delivery.commands, true, '没写的字段跟随平台 behavior 段');
    assert.equal(h.agentPresetOf(GROUP), 'injected');
    // 预设换成执行体默认（直通）也不会动行为：两条轴独立。
    h.state.profiles[PRIVATE] = { agentPreset: 'agent-default', behavior: { sticker: { inviteProbability: 9 } } };
    assert.equal(h.behaviorOf(PRIVATE).sticker.inviteProbability, 9);
    assert.equal(h.agentPresetOf(PRIVATE), 'agent-default');
  } finally {
    await h.close();
  }
});

test('Agent 会话的受众：没进名单的群被拦下，owner 私聊照常', async () => {
  const h = await bridgeHarness();
  try {
    // `passiveAllowed` 已随准入模型删除：判据换成 canEverRun（owner 私钥永久豁免，见 admission.mjs）。
    assert.equal(h.canEverRun(STRANGER_GROUP), false, '没有准入的会话进群等于把本机执行面暴露给群聊');
    assert.equal(h.canEverRun(PRIVATE), true, 'owner 私聊是 Agent 会话的正当入口');
  } finally {
    await h.close();
  }
});

test('触发面与行为段分家：什么消息能叫起回合由平台调度决定', async () => {
  const h = await bridgeHarness();
  try {
    // 平台默认预设是 social-v2：@/引用/提问/拍一拍/关键词/积压/潜水结束开着，随机冒泡关着。
    assert.equal(h.triggerEventsOf(GROUP).atMention, true);
    assert.equal(h.triggerEventsOf(GROUP).idle, false);
    assert.equal(h.triggerEventsOf(GROUP).probability, 0);
    // 行为覆盖只影响「怎么回」：延后回话已归调度段，写进行为档案会被拒收。
    assert.throws(
      () => normalizeBehaviorOverride({ deferred: { minQuietMs: 70000 } }),
      /不支持字段「deferred」/,
      '延后回话的时长归 scheduling.turn.deferred，行为段不再收',
    );
    assert.equal(h.behaviorOf(GROUP).deferred, undefined, '行为段没有 deferred');
    assert.equal(h.triggerEventsOf(GROUP).atMention, true, '改行为不动触发面');
  } finally {
    await h.close();
  }
});

test('未单独指定预设的会话走 Agent 平台申报的默认注入方式', async () => {
  const h = await bridgeHarness();
  try {
    h.state.profiles[GROUP] = { behavior: null };
    assert.equal(h.canEverRun(GROUP), true, '夹具名单里的群仍可跑');
    // 缺省注入：装桥接预设，权限条目交给执行体自带目录。
    assert.equal(h.agentPresetOf(GROUP), 'injected');
    assert.equal(h.modePreset(GROUP), 'bridge');
    // 直通档只由档案里的 agent-default 触发，且此时不装预设。
    h.state.profiles[GROUP] = { behavior: null, agentPreset: 'agent-default' };
    assert.equal(h.agentPresetOf(GROUP), 'agent-default');
    assert.equal(h.modePreset(GROUP), undefined);
  } finally {
    await h.close();
  }
});
