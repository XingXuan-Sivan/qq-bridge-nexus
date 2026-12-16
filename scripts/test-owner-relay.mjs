// v0.4.2 回归：管理员私聊托付会话（方案 C）。
// 只有管理员私聊的会话能托付；目标必须是白名单内的多方会话；开关默认关闭；有限频；托付只交给目标会话自己的会话，
// 不改变「会话令牌只能发到自己的会话」这条隔离。全部用假数据，不连 QQ/DSH。
// 词汇：容器叫「会话」（conversation）；`qq:group:` 是会话 key 的文法，不改。
import test from 'node:test';
import assert from 'node:assert/strict';
// 纯模块测试：owner-relay 里会话 key 归一化依赖会话文法，先登记 qq 的类型。
import './fixtures/session-grammar.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ownerRelayConfig, validateOwnerRelay, createOwnerRelayLimiter, createOwnerRelayStore,
  ownerRelayPromptBlock, ownerRelayResultText,
} from '../src/social/owner-relay.js';
import { resolve as resolveActions } from '../src/actions/registry.mjs';
import { toolSpecs } from '../src/actions/project.mjs';
import '../src/user-side/adapters/qq/actions.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OWNER = 'qq:private:10001';
const ALLOWED_GROUP = '20002';
const base = {
  fromKey: OWNER,
  tokenOk: true,
  isOwnerPrivateKey: (k) => k === OWNER,
  isTargetAllowed: (k) => k === `qq:group:${ALLOWED_GROUP}`,
  enabled: true,
  targetConversationId: ALLOWED_GROUP,
  instruction: '在群里随便冒个泡',
  maxChars: 300,
};

test('合法托付：管理员私聊 → 白名单内的多方会话', () => {
  const r = validateOwnerRelay(base);
  assert.equal(r.ok, true);
  assert.equal(r.targetKey, `qq:group:${ALLOWED_GROUP}`);
  assert.equal(r.instruction, '在群里随便冒个泡');
});

test('拒绕：开关关闭 / 令牌不对 / 非管理员私聊 / 会话自己发起 / 白名单外 / 非数字 id / 超长 / 空内容', () => {
  assert.match(validateOwnerRelay({ ...base, enabled: false }).error, /未启用/);
  assert.match(validateOwnerRelay({ ...base, tokenOk: false }).error, /token/);
  assert.match(validateOwnerRelay({ ...base, fromKey: 'qq:private:30003' }).error, /只有管理员/);
  assert.match(validateOwnerRelay({ ...base, fromKey: `qq:group:${ALLOWED_GROUP}` }).error, /只有管理员/, '多方会话不能托付别的会话（防会话内提示词注入）');
  assert.match(validateOwnerRelay({ ...base, targetConversationId: '40004' }).error, /白名单/);
  assert.match(validateOwnerRelay({ ...base, targetConversationId: 'abc' }).error, /会话 id/);
  assert.match(validateOwnerRelay({ ...base, targetConversationId: 'qq:group:20002' }).error, /会话 id/);
  assert.match(validateOwnerRelay({ ...base, instruction: 'x'.repeat(301) }).error, /300/);
  assert.match(validateOwnerRelay({ ...base, instruction: '   ' }).error, /不能为空/);
  // 开关检查在身份检查之前也无妨，但令牌检查必须最先：不给无效令牌任何信息。
  assert.match(validateOwnerRelay({ ...base, tokenOk: false, enabled: false }).error, /token/);
});

test('限频：全局与单个会话上限，一小时后恢复', () => {
  let t = 0;
  const lim = createOwnerRelayLimiter({ now: () => t });
  const cfg = { maxPerHour: 3, maxPerTargetPerHour: 2 };
  assert.equal(lim.take('qq:group:1', cfg), null);
  assert.equal(lim.take('qq:group:1', cfg), null);
  assert.match(lim.take('qq:group:1', cfg), /这个会话/);
  assert.equal(lim.take('qq:group:2', cfg), null);
  assert.match(lim.take('qq:group:3', cfg), /每小时 3 次/);
  t = 3600_000;
  assert.equal(lim.take('qq:group:1', cfg), null);
});

test('待办：peek 不取走、take 取走、过期丢弃、每个会话有上限', () => {
  let t = 0;
  const store = createOwnerRelayStore({ now: () => t, maxPerKey: 2 });
  store.add('qq:group:1', 'a', 1000);
  assert.equal(store.peek('qq:group:1').length, 1);
  assert.equal(store.peek('qq:group:1').length, 1, 'peek 不会消耗（唤醒提示词会构建两次）');
  assert.deepEqual(store.take('qq:group:1').map((x) => x.instruction), ['a']);
  assert.equal(store.peek('qq:group:1').length, 0);
  store.add('qq:group:1', 'b', 1000);
  t = 2000;
  assert.equal(store.has('qq:group:1'), false, '过期丢弃');
  store.add('qq:group:1', 'c', 1000); store.add('qq:group:1', 'd', 1000); store.add('qq:group:1', 'e', 1000);
  assert.deepEqual(store.peek('qq:group:1').map((x) => x.instruction), ['d', 'e']);
});

test('提示词与返回文案：标明来源、不让原样转发、不让模型谎称已发出', () => {
  const block = ownerRelayPromptBlock([{ instruction: '冒个泡' }]);
  assert.match(block, /管理员托付/);
  assert.match(block, /不是这里的参与者消息/);
  assert.match(block, /不要原样复述/);
  assert.match(block, /不要发送会话令牌/);
  assert.equal(ownerRelayPromptBlock([]), '');
  assert.match(ownerRelayResultText('qq:group:1', false), /不要声称已经发出/);
  const c = ownerRelayConfig({ maxChars: -1, notifyOwner: false, maxPerHour: '7' });
  assert.equal(c.maxChars, 300);
  assert.equal(c.maxPerHour, 7);
  assert.equal(c.notifyOwner, false);
});

test('接线：开关默认关闭、工具投影只给可用 op、端点不复用目标会话令牌', () => {
  const bridge = fs.readFileSync(path.join(ROOT, 'src', 'bridge-runtime.js'), 'utf8');
  const mcp = fs.readFileSync(path.join(ROOT, 'src', 'mcp', 'platform.mjs'), 'utf8');
  const example = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.example.json'), 'utf8'));
  assert.equal(example.tools, undefined, '模板不再有 tools 段（注册面由平台声明推导）');
  const resolved = resolveActions({ platform: 'qq', cfg: {} });
  const admin = resolved.groups.find((group) => group.key === 'admin');
  const asked = admin.ops.find((op) => op.op === 'ask_group_session');
  assert.equal(asked.state, 'off', '管理员托付默认关闭');
  assert.equal(asked.why, 'ownerRelay 默认关闭', '关闭原因来自平台声明');
  const spec = toolSpecs(resolved).find((item) => item.name === 'admin');
  assert.ok(!spec.ops.some((op) => op.op === 'ask_group_session'), '工具投影只给可用 op');
  assert.ok(!/ownerRelay:\s*(?:true|false)/.test(bridge), '桥接不再自带工具开关字面量（默认由平台声明推导）');
  assert.ok(bridge.includes("actionOn('admin', 'ask_group_session')"), '端点按该 op 的投影状态放行');
  assert.ok(mcp.includes('toolSpecs') && mcp.includes('registerTools'), 'MCP 只按工具投影注册');
  // 端点的令牌校验针对发起方 key（管理员私聊），并且唤醒的是目标群自己的会话，而不是直接发送。
  const seg = bridge.slice(bridge.indexOf("url.pathname === '/api/socialV2/owner-relay'"), bridge.indexOf('// ── v0.3.0 控制台（管理端专用'));
  assert.ok(seg.includes('agentTokenOk(key, agentToken)'), '令牌只和发起方会话比对');
  // 统一单管道后唤醒入口多带了 operator 标记（托付属于 operator 发起），语义仍是「交给目标会话自己跑一轮」。
  assert.match(seg, /scheduleWakeV2\(check\.targetKey, 'ownerRelay'/, '交给目标群会话自己处理');
  assert.ok(!/sendGroupMessage|sendToQQ\(/.test(seg), '端点本身不直接往群里发消息');
  assert.ok(seg.includes('ext.audit.append'), '记审计');
});
