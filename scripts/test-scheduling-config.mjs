// 平台调度配置（SPEC §5、TASKS B1）：预设、严格校验、R1 能力派生、沿用上一份有效值。
//
// 这里只测配置层：读 platform.yml 的 `scheduling:` 段、翻译成引擎策略。
// 「引擎会不会按策略行动」由 test-scheduling / test-dispatcher / test-heat 覆盖。

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_PRESET, DEFAULT_SCHEDULING, SCHEDULING_PRESETS, resolveSchedulingConfig, toEnginePolicy } from '../src/scheduling/config.mjs';
import { readPlatformScheduling } from '../src/platforms/index.mjs';

let failures = 0;
const test = (name, run) => {
  try { run(); console.log('PASS', name); } catch (error) { failures++; console.error('FAIL', name, '—', error?.message ?? error); }
};

// 临时平台目录：platform.yml 与 tools.yml 都按真实形状写。
function sandbox({ platform, tools }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-sched-'));
  const dir = path.join(root, 'qq');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'platform.yml'), platform);
  if (tools !== undefined) fs.writeFileSync(path.join(dir, 'tools.yml'), tools);
  return { root, dir };
}

const TOOLS_SEND = `version: 1
tools:
  - flag: send_message
    label: 发消息
    risk: send
`;
const TOOLS_READ = `version: 1
tools:
  - flag: get_messages
    label: 读消息
    risk: read
`;

test('预设只有两档，默认 social-v2', () => {
  assert.deepEqual([...SCHEDULING_PRESETS], ['social-v1', 'social-v2']);
  assert.equal(DEFAULT_PRESET, 'social-v2');
});

test('两档预设的关键差异落在引擎策略上', () => {
  const v1 = resolveSchedulingConfig({}, { preset: 'social-v1' }).config;
  const v2 = resolveSchedulingConfig({}).config;
  assert.equal(v1.trigger.mode, 'everyMessage');
  assert.equal(v2.trigger.mode, 'mention+batch');
  assert.deepEqual(v1.presence.runMs, { min: 900000, max: 1800000 });
  assert.deepEqual(v2.presence.runMs, { min: 1800000, max: 1800000 });
  assert.deepEqual(v2.presence.observeMs, 300000);
  assert.equal(v1.delivery.mode, 'forward');
  assert.equal(v2.delivery.mode, 'tool');
  assert.equal(v1.delivery.quoteProbability, 0);
  assert.equal(v2.delivery.quoteProbability, 0.15);
  assert.equal(toEnginePolicy(v1).skipProbability, 0.15);
  assert.equal(toEnginePolicy(v2).skipProbability, 0);
});

test('显式 preset 永远优先于派生', () => {
  const explicit = resolveSchedulingConfig({ preset: 'social-v1' }, { preset: 'social-v2' });
  assert.equal(explicit.preset, 'social-v1');
});

test('不认识的 preset 当场报错', () => {
  assert.throws(() => resolveSchedulingConfig({ preset: 'social-v3' }), /preset/);
});

test('拼错的键当场报错，并给出最近邻', () => {
  assert.throws(
    () => resolveSchedulingConfig({ batch: { quiteMs: 1000 } }),
    (error) => /不支持字段「batch\.quiteMs」/.test(error.message) && /batch\.quietMs/.test(error.message),
  );
});

test('数值越界按边界生效并留下提示，不静默忽略', () => {
  const { config, problems } = resolveSchedulingConfig({ turn: { maxMs: 99999999 }, batch: { quietMs: -5 } });
  assert.equal(config.turn.maxMs, 3600000);
  assert.equal(config.batch.quietMs, 0);
  assert.equal(problems.length, 2);
});

test('R1：没有 send 能力的平台默认落到 social-v1', () => {
  const { root } = sandbox({ platform: 'version: 1\nid: qq\nlabel: QQ\n', tools: TOOLS_READ });
  const got = readPlatformScheduling({ root, id: 'qq' });
  assert.equal(got.preset, 'social-v1');
  assert.equal(got.config.delivery.mode, 'forward');
});

test('R1：声明了 send 工具的平台默认落到 social-v2', () => {
  const { root } = sandbox({ platform: 'version: 1\nid: qq\nlabel: QQ\n', tools: TOOLS_SEND });
  const got = readPlatformScheduling({ root, id: 'qq' });
  assert.equal(got.preset, 'social-v2');
  assert.equal(got.config.delivery.mode, 'tool');
});

test('显式写 preset 时，连没有 send 工具的平台也能压成 social-v2', () => {
  const { root } = sandbox({ platform: 'version: 1\nid: qq\nlabel: QQ\nscheduling:\n  preset: social-v2\n', tools: TOOLS_READ });
  assert.equal(readPlatformScheduling({ root, id: 'qq' }).preset, 'social-v2');
});

test('写坏的档案沿用上一份有效值，不把群聊打回内核默认', () => {
  const { root, dir } = sandbox({ platform: 'version: 1\nid: qq\nlabel: QQ\nscheduling:\n  preset: social-v1\n', tools: TOOLS_READ });
  assert.equal(readPlatformScheduling({ root, id: 'qq' }).preset, 'social-v1');
  // 改成非法键：解析失败要沿用上一次成功的 social-v1。
  fs.writeFileSync(path.join(dir, 'platform.yml'), 'version: 1\nid: qq\nlabel: QQ\nscheduling:\n  preset: social-v2\n  nope: 1\n');
  const got = readPlatformScheduling({ root, id: 'qq' });
  assert.equal(got.preset, 'social-v1');
  assert.equal(got.problems.length > 0, true, '失败原因要带出来');
});

test('平台档案整个缺失时退回内核默认', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-sched-miss-'));
  const got = readPlatformScheduling({ root, id: 'qq' });
  assert.equal(got.preset, DEFAULT_PRESET);
  assert.deepEqual(got.config, DEFAULT_SCHEDULING);
});

test('引擎策略只翻译当前会被读的字段，未接上的机制原样带出', () => {
  const policy = toEnginePolicy(resolveSchedulingConfig({}).config);
  assert.equal(policy.adaptiveDebounce, true);
  assert.deepEqual(policy.batching.direct, { quietMs: 0, maxWaitMs: 0 });
  assert.deepEqual(policy.batching.ambient, { quietMs: 4000, maxWaitMs: 8000 });
  assert.equal(policy.presence.observeMs, 300000);
  assert.equal(policy.steer.maxPerTurn, 3);
  assert.equal(policy.turn.maxMs, 600000);
});

test('冷却与冷场参数进引擎策略：cooldownMs 可覆盖，skip/spin 各自落位', () => {
  const v2 = resolveSchedulingConfig({}).config;
  assert.equal(v2.pacing.cooldownMs, 0);
  assert.equal(toEnginePolicy(v2).pacing.cooldownMs, 0);

  const policy = toEnginePolicy(resolveSchedulingConfig({
    pacing: { cooldownMs: 8000, skipProbability: 0.3 },
    spin: { probability: 0.5, cooldownMs: 600000 },
  }).config);
  assert.equal(policy.pacing.cooldownMs, 8000);
  assert.equal(policy.skipProbability, 0.3);
  assert.equal(policy.spin.probability, 0.5);
  assert.equal(policy.spin.cooldownMs, 600000);
});

test('区间键按整体覆盖，不会被拆成未知子键', () => {
  const { config, problems } = resolveSchedulingConfig({
    presence: { runMs: { min: 1000, max: 2000 } },
    delivery: { gapMs: { min: 500, max: 900 } },
  });
  assert.deepEqual(config.presence.runMs, { min: 1000, max: 2000 });
  assert.deepEqual(config.delivery.gapMs, { min: 500, max: 900 });
  assert.equal(problems.length, 0);

  // 平台档案里同样按整体覆盖：读回来就是这一份，而不是 holdMs.min 这种子键。
  const { root } = sandbox({
    platform: 'version: 1\nid: qq\nlabel: QQ\nscheduling:\n  preset: social-v2\n  presence:\n    runMs:\n      min: 1000\n      max: 2000\n',
    tools: TOOLS_SEND,
  });
  const got = readPlatformScheduling({ root, id: 'qq' });
  assert.deepEqual(got.config.presence.runMs, { min: 1000, max: 2000 });
});

if (failures > 0) {
  console.error(`\n调度配置回归失败 ${failures} 项`);
  process.exitCode = 1;
} else {
  console.log('\n调度配置回归全部通过');
}
