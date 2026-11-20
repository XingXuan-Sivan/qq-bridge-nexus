// 运行期组合语义：引擎由行为档案决定、预设由 Agent 平台是否装桥接预设决定、受众由行为决定。
//
// 这三条一旦被写死成「装了 Agent 工具就只能闭门当 Agent」，就再也组合不出
// 「带人格的 Agent 进群聊」；这里用 bridge 内部函数把边界钉住。
import test from 'node:test';
import assert from 'node:assert/strict';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const GROUP = 'qq:group:456';
const PRIVATE = 'qq:private:123';

test('行为与预设解耦：装了桥接预设 + 仿真行为，引擎仍按行为投影成 reserved2', async () => {
  const h = await bridgeHarness();
  try {
    h.state.profiles[GROUP] = { agentPreset: 'injected', behavior: 'social-v2' };
    assert.equal(h.effectiveMode(GROUP), 'reserved2');
    assert.equal(h.agentPresetOf(GROUP), 'injected');
    h.state.profiles[PRIVATE] = { agentPreset: 'injected', behavior: 'social-v2' };
    assert.equal(h.effectiveMode(PRIVATE), 'reserved2');
  } finally {
    await h.close();
  }
});

test('Agent 会话的受众：群聊被拦下，owner 私聊照常', async () => {
  const h = await bridgeHarness();
  try {
    h.state.profiles[GROUP] = { behavior: 'none' };
    assert.equal(h.passiveAllowed(GROUP), false, '没有行为的会话进群等于把本机执行面暴露给群聊');
    h.state.profiles[PRIVATE] = { behavior: 'none' };
    assert.equal(h.passiveAllowed(PRIVATE), true, 'owner 私聊是 Agent 会话的正当入口');
  } finally {
    await h.close();
  }
});

test('未单独指定行为的会话走用户平台条目的 defaultBehavior', async () => {
  const h = await bridgeHarness({ config: { platforms: { users: { qq: { defaultBehavior: 'social-v1' } } } } });
  try {
    h.state.profiles[GROUP] = { behavior: 'inherit' };
    assert.equal(h.effectiveMode(GROUP), 'reserved');
  } finally {
    await h.close();
  }
});

test('未单独指定预设的会话走 Agent 平台申报的默认注入方式', async () => {
  const h = await bridgeHarness();
  try {
    h.state.profiles[GROUP] = { behavior: 'none' };
    assert.equal(h.passiveAllowed(GROUP), false);
    // 缺省注入：装桥接预设，权限条目交给执行体自带目录。
    assert.equal(h.agentPresetOf(GROUP), 'injected');
    assert.equal(h.modePreset(GROUP), 'bridge');
    assert.equal(h.effectiveMode(GROUP), 'chat');
    // 直通档只由档案里的 agent-default 触发，且此时不装预设。
    h.state.profiles[GROUP] = { behavior: 'none', agentPreset: 'agent-default' };
    assert.equal(h.agentPresetOf(GROUP), 'agent-default');
    assert.equal(h.modePreset(GROUP), undefined);
  } finally {
    await h.close();
  }
});
