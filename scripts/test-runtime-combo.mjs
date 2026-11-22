// 运行期组合语义：行为由平台 behavior 段 + 会话覆盖决定、预设由 Agent 平台是否装桥接预设决定、
// 受众由准入（admission）决定。
//
// 这三条一旦被写死成「装了 Agent 工具就只能闭门当 Agent」，就再也组合不出
// 「带人格的 Agent 进群聊」；这里用 bridge 内部函数把边界钉住。
//
// 已删除的能力（别在这里补断言）：`effectiveMode()` / `passiveAllowed()` / `modeOfBehavior()` /
// 平台条目 `defaultBehavior` / 行为档案预设名（`social-v1`、`social-v2`、`none`）。
// 覆盖点：`behaviorOf()` / `behaviorNameOf()`（本文件）、准入判定 `canEverRun()`（本文件 + test-admission）、
// 行为合并与校验（test-behavior）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const GROUP = 'qq:group:456';
const PRIVATE = 'qq:private:123';
const STRANGER_GROUP = 'qq:group:999';

test('行为与预设解耦：装了桥接预设 + 会话覆盖行为，两者互不改写', async () => {
  const h = await bridgeHarness();
  try {
    // 会话覆盖是「对象」（只覆盖写了的字段），不再是 social-v2 这类预设名。
    h.state.profiles[GROUP] = { agentPreset: 'injected', behavior: { wake: { anyMessage: true } } };
    assert.equal(h.behaviorOf(GROUP).wake.anyMessage, true);
    assert.equal(h.behaviorOf(GROUP).wake.at, true, '没写的字段跟随平台 behavior 段');
    assert.equal(h.behaviorNameOf(GROUP), '会话覆盖');
    assert.equal(h.agentPresetOf(GROUP), 'injected');
    // 预设换成执行体默认（直通）也不会动行为：两条轴独立。
    h.state.profiles[PRIVATE] = { agentPreset: 'agent-default', behavior: { wake: { anyMessage: true } } };
    assert.equal(h.behaviorOf(PRIVATE).wake.anyMessage, true);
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

test('未单独覆盖行为的会话用平台 behavior 段的默认值', async () => {
  const h = await bridgeHarness();
  try {
    // 平台级 defaultBehavior 已随行为档案层删除：默认值直接读 profiles/platforms/qq/platform.yml 的 behavior 段。
    h.state.profiles[GROUP] = { behavior: null };
    assert.equal(h.behaviorNameOf(GROUP), 'qq 平台默认');
    assert.equal(h.behaviorOf(GROUP).wake.at, true);
    assert.equal(h.behaviorOf(GROUP).wake.idle, false);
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
    // 行为名只反映「平台默认 / 会话覆盖」，不再有 chat/reserved/reserved2 这类模式投影。
    assert.equal(h.behaviorNameOf(GROUP), 'qq 平台默认');
    // 直通档只由档案里的 agent-default 触发，且此时不装预设。
    h.state.profiles[GROUP] = { behavior: null, agentPreset: 'agent-default' };
    assert.equal(h.agentPresetOf(GROUP), 'agent-default');
    assert.equal(h.modePreset(GROUP), undefined);
  } finally {
    await h.close();
  }
});
