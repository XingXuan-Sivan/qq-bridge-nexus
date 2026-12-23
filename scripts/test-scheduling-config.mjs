// 平台调度配置（SPEC §5、TASKS B1）：预设、严格校验、R1 能力派生、沿用上一份有效值。
//
// 这里只测配置层：读 platform.yml 的 `scheduling:` 段、翻译成引擎策略。
// 「引擎会不会按策略行动」由 test-scheduling / test-dispatcher / test-heat 覆盖。

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  DEFAULT_PRESET, DEFAULT_SCHEDULING, SCHEDULING_SCHEMA, SCHEDULING_PRESETS, behaviorSchedulingSpecs, behaviorSchedulingValues,
  presetOfScheduling, quoteAllowedFor, quoteDropReasonFor, resolveSchedulingConfig,
  schedulingFieldSpecs, schedulingPatchFromFlat, schedulingPresetDiff, schedulingToFlat, toEnginePolicy,
} from '../src/scheduling/config.mjs';
import { readPlatformScheduling, writePlatformScheduling } from '../src/platforms/index.mjs';

let failures = 0;
const test = (name, run) => {
  try { run(); console.log('PASS', name); } catch (error) { failures++; console.error('FAIL', name, '—', error?.message ?? error); }
};

test('旧平均间隔兼容，显式关闭保留，新范围优先', () => {
  const old = { spin: { idle: { afterMs: 0, probability: 0 }, proactive: { cooldownMs: 1200000 } } };
  const { spin } = resolveSchedulingConfig(old).config;
  assert.equal(spin.idle.afterMs, 0);
  assert.equal(spin.idle.probability, 0);
  assert.deepEqual(spin.proactive.intervalMs, { min: 600000, max: 1800000 });
  const flat = schedulingPatchFromFlat({ 'spin.proactive.cooldownMs': 1200000 });
  assert.deepEqual(flat.spin.proactive.intervalMs, spin.proactive.intervalMs);
  old.spin.proactive.intervalMs = { min: 120000, max: 300000 };
  assert.deepEqual(resolveSchedulingConfig(old).config.spin.proactive.intervalMs, old.spin.proactive.intervalMs);
  assert.throws(() => resolveSchedulingConfig({ spin: { proactive: { intervalMs: { min: 900000, max: 600000 } } } }));
});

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
  assert.deepEqual(v1.presence.runMs, { min: 900000, max: 1800000 });
  assert.deepEqual(v2.presence.runMs, { min: 1800000, max: 1800000 });
  assert.deepEqual(v2.presence.observeMs, 300000);
  assert.equal(v1.delivery.mode, 'forward');
  assert.equal(v2.delivery.mode, 'tool');
  assert.equal(v1.delivery.allowQuote, false);
  assert.equal(v2.delivery.allowQuote, true);
  assert.equal(v1.delivery.noQuoteInPrivate, true);
  assert.equal(v2.delivery.noQuoteInPrivate, true);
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
  const { config, problems } = resolveSchedulingConfig({ batch: { quietMs: -5 } });
  assert.equal(config.batch.quietMs, 0);
  assert.equal(problems.length, 1);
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
  assert.equal(policy.batching.ambient.quietMs, 8000);
  assert.deepEqual(policy.batching.direct, { quietMs: 8000, maxWaitMs: 8000 });
  assert.deepEqual(policy.batching.ambient, { quietMs: 8000, maxWaitMs: 8000 });
  assert.equal(policy.presence.observeMs, 300000);
  assert.equal(policy.steer.maxPerTurn, 3);
  assert.equal('maxMs' in policy.turn, false);
});

test('冷却与冷场参数进引擎策略：cooldownMs 可覆盖，skip/spin 各自落位', () => {
  const v2 = resolveSchedulingConfig({}).config;
  assert.equal(v2.pacing.cooldownMs, 0);
  assert.equal(toEnginePolicy(v2).pacing.cooldownMs, 0);

  const policy = toEnginePolicy(resolveSchedulingConfig({
    pacing: { cooldownMs: 8000, skipProbability: 0.3 },
    spin: { idle: { probability: 0.5, cooldownMs: 600000 } },
  }).config);
  assert.equal(policy.pacing.cooldownMs, 8000);
  assert.equal(policy.skipProbability, 0.3);
  assert.equal(policy.spin.idle.probability, 0.5);
  assert.equal(policy.spin.idle.cooldownMs, 600000);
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

test('发送节奏与延后回话也在调度段：预设值落位、可选 0、进引擎策略', () => {
  const v1 = resolveSchedulingConfig({}, { preset: 'social-v1' }).config;
  const v2 = resolveSchedulingConfig({}).config;
  assert.equal(v1.budget.sendPerMinute, 8);
  assert.equal(v1.budget.sendDelayCapMs, 5000);
  assert.equal(v2.budget.sendPerMinute, 8);
  assert.equal(v2.budget.sendDelayCapMs, 5000);
  // 0 = 不限：不是「没填」，必须原样留下。
  assert.equal(resolveSchedulingConfig({ budget: { sendPerMinute: 0, sendDelayCapMs: 0 } }).config.budget.sendPerMinute, 0);

  // 「稍后再说」只留开关；时长上下界统一走睡眠租约，不再各存一份。
  for (const config of [v1, v2]) {
    assert.deepEqual(config.turn.deferred, { enabled: true });
  }
  const closed = resolveSchedulingConfig({ turn: { deferred: { enabled: false } } }).config;
  assert.equal(closed.turn.deferred.enabled, false);
  assert.equal(closed.turn.deferred.minQuietMs, undefined, '时长边界不再单独存');

  const policy = toEnginePolicy(v2);
  assert.equal(policy.budget.sendPerMinute, 8);
  assert.deepEqual(policy.turn.deferred, { enabled: true });
});

test('扁平往返与档位判定：覆盖全部配置项、改一个就是自定义、差异只留改过的', () => {
  const v2 = resolveSchedulingConfig({}).config;
  const flat = schedulingToFlat(v2);
  assert.deepEqual(Object.keys(flat).sort(), Object.keys(SCHEDULING_SCHEMA).sort());
  assert.equal(flat['budget.sendPerMinute'], 8);
  assert.equal(flat['turn.deferred.enabled'], true);
  assert.deepEqual(flat['presence.runMs'], { min: 1800000, max: 1800000 }, '区间是一整块，不拆成 min/max 键');

  // 扁平 → 嵌套：键就是 schema 路径。
  const patch = schedulingPatchFromFlat({ 'batch.quietMs': 2500, 'trigger.events.keywords': ['甲', '乙'] });
  assert.deepEqual(patch, { batch: { quietMs: 2500 }, trigger: { events: { keywords: ['甲', '乙'] } } });
  assert.throws(() => schedulingPatchFromFlat({ 'batch.qiuetMs': 1 }), /不支持字段「batch\.qiuetMs」，是不是「batch\.quietMs」/);

  // 档位：逐字段比对，改任何一个都算自定义。
  assert.equal(presetOfScheduling(v2), 'social-v2');
  assert.equal(presetOfScheduling(resolveSchedulingConfig({}, { preset: 'social-v1' }).config), 'social-v1');
  const tweaked = resolveSchedulingConfig({ budget: { sendPerMinute: 3 } }).config;
  assert.equal(presetOfScheduling(tweaked), 'custom');

  // 差异：只留与预设不同的叶子，形状仍是嵌套的。
  assert.deepEqual(schedulingPresetDiff(v2, 'social-v2'), {});
  assert.deepEqual(schedulingPresetDiff(tweaked, 'social-v2'), { budget: { sendPerMinute: 3 } });
});

test('调度页字段声明：十二组卡片（触发面搬去行为页）、字段带中文标签与预设值，区间拆成两格', () => {
  const config = resolveSchedulingConfig({ batch: { quietMs: 2500 } }).config;
  const spec = schedulingFieldSpecs(config, { preset: 'social-v2' });
  const sections = spec.filter((item) => item.type === 'section');
  assert.equal(sections.length, 12);
  assert.deepEqual(sections.map((item) => item.name), [
    'section.wake', 'section.batch', 'section.presence', 'section.budget',
    'section.spin.idle', 'section.spin.proactive', 'section.spin.dynamic', 'section.pacing', 'section.steer', 'section.delivery', 'section.turn', 'section.messageInjection',
  ]);
  for (const section of sections) assert.equal(section.card, true, '每组是一张卡');
  assert.equal(spec.some((item) => String(item.name ?? '').startsWith('trigger.')), false, '触发面不在调度页');

  const byName = new Map(spec.filter((item) => item.name && item.type !== 'section').map((item) => [item.name, item]));
  // 区间拆成两格（毫秒），两格都带预设值与「改过没有」。
  assert.equal(byName.get('presence.runMs.min').type, 'number');
  assert.equal(byName.get('presence.runMs.min').unit, '毫秒');
  assert.equal(byName.get('presence.runMs.min').presetValue, 1800000);
  assert.equal(byName.get('batch.quietMs').value, 2500);
  assert.equal(byName.get('batch.quietMs').presetValue, 8000);
  assert.equal(byName.get('batch.quietMs').changed, true);
  assert.equal(byName.get('batch.maxWaitMs').changed, false);
  // 枚举 / 开关 / 数组各有各的控件。
  assert.equal(byName.get('delivery.mode').type, 'select');
  // 下拉必须带 options（value + 中文 label）：只给 values 会渲染成一个空下拉。
  assert.deepEqual(byName.get('delivery.mode').options, [
    { value: 'tool', label: '调工具发送' },
    { value: 'forward', label: '平台自动转发' },
  ]);
  for (const field of spec.filter((item) => item.type === 'select')) {
    assert.ok(Array.isArray(field.options) && field.options.length > 0, `${field.name} 的 options 不能为空`);
    for (const option of field.options) {
      assert.equal(typeof option.value, 'string');
      assert.ok(option.label && option.label !== option.value, `${field.name} 的选项要有中文说法`);
    }
  }
  assert.equal(byName.get('wake.infinite').type, 'switch');
  assert.equal(byName.get('spin.proactive.afterMs').type, 'number');
  assert.equal(byName.get('budget.sendPerMinute').label, '账号每分钟减速阈值');
  // 每个字段都有可读标签，页面不解析路径。
  for (const field of spec.filter((item) => item.name && item.type !== 'section')) {
    assert.equal(typeof field.label, 'string');
    assert.equal('path' in field, false);
  }
});

test('行为页的触发面：按平台能力与事件门控，值仍是调度段那份', () => {
  const config = resolveSchedulingConfig({}).config;
  const full = behaviorSchedulingSpecs(config, { preset: 'social-v2', capabilities: ['at', 'quote'], events: ['poke'] });
  const names = full.filter((item) => item.type !== 'section').map((item) => item.name);
  assert.ok(names.includes('trigger.events.atMention'));
  assert.ok(names.includes('trigger.events.quote'));
  assert.ok(names.includes('trigger.events.poke'));
  assert.ok(names.includes('delivery.allowQuote'));
  assert.ok(names.includes('delivery.noQuoteInPrivate'));
  assert.equal(full.filter((item) => item.type === 'section').map((item) => item.name).join(','), 'section.trigger,section.quote');

  // 没声明 at：那一格不出现（不是显示成「关」）。
  const noAt = behaviorSchedulingSpecs(config, { preset: 'social-v2', capabilities: ['quote'], events: ['poke'] });
  assert.equal(noAt.some((item) => item.name === 'trigger.events.atMention'), false);
  // 没声明 quote：两个引用开关一起消失，整张「引用」卡也不出现。
  const noQuote = behaviorSchedulingSpecs(config, { preset: 'social-v2', capabilities: ['at'], events: ['poke'] });
  assert.equal(noQuote.some((item) => item.name === 'delivery.allowQuote'), false);
  assert.equal(noQuote.some((item) => item.name === 'delivery.noQuoteInPrivate'), false);
  assert.equal(noQuote.some((item) => item.name === 'section.quote'), false);
  // 没声明 poke 事件：拍一拍不出现。
  const noEvents = behaviorSchedulingSpecs(config, { preset: 'social-v2', capabilities: ['at', 'quote'], events: [] });
  assert.equal(noEvents.some((item) => item.name === 'trigger.events.poke'), false);

  // 扁平值同口径：门控掉的字段也不带出去。
  const values = behaviorSchedulingValues(config, { capabilities: ['at'], events: [] });
  assert.equal(values['trigger.events.atMention'], true);
  assert.equal('trigger.events.poke' in values, false);
  assert.equal('delivery.allowQuote' in values, false);
  assert.equal(typeof values['trigger.events.private'], 'boolean');
});

test('写盘：只把与预设不同的部分写回 platform.yml，改回预设后只剩 preset 一行', () => {
  const { root, dir } = sandbox({
    platform: 'version: 1\nid: qq\nlabel: QQ\nscheduling:\n  preset: social-v2\nbehavior:\n  prompt: ""\n',
    tools: TOOLS_SEND,
  });
  const first = writePlatformScheduling({
    root,
    id: 'qq',
    preset: 'social-v2',
    values: { 'batch.quietMs': 2500, 'budget.sendPerMinute': 5, 'trigger.events.keywords': ['甲', '乙'] },
  });
  assert.equal(first.preset, 'social-v2');
  assert.equal(first.config.batch.quietMs, 2500);
  const text = fs.readFileSync(path.join(dir, 'platform.yml'), 'utf8');
  assert.match(text, /scheduling:\n {2}preset: social-v2\n/);
  assert.match(text, / {4}quietMs: 2500/);
  assert.match(text, / {6}keywords: \["甲", "乙"\]/, '数组写成 JSON 数组仍是合法 YAML');
  assert.doesNotMatch(text, /maxWaitMs/, '与预设相同的字段不落盘');
  assert.match(text, /behavior:\n {2}prompt: ""/, '后面的段原样保留');

  // 清空差异 = 回到预设：档案里只剩 preset。
  writePlatformScheduling({ root, id: 'qq', preset: 'social-v2', values: {} });
  const reverted = fs.readFileSync(path.join(dir, 'platform.yml'), 'utf8');
  assert.match(reverted, /scheduling:\n {2}preset: social-v2\n/);
  assert.doesNotMatch(reverted, /quietMs/);
});

test('引用闸门：能力 + 开关 + 私聊三件事各管一段，出站两条路径共用', () => {
  const on = { allowQuote: true, noQuoteInPrivate: true };
  assert.equal(quoteAllowedFor(on, { capable: true, private: false }), true, '群聊、有能力、开关开着：带引用');
  assert.equal(quoteAllowedFor(on, { capable: true, private: true }), false, '私聊默认不带');
  assert.equal(quoteDropReasonFor(on, { capable: true }), 'private', '私聊丢引用报 private');

  const off = { allowQuote: false, noQuoteInPrivate: true };
  assert.equal(quoteAllowedFor(off, { capable: true, private: false }), false, '开关关掉群聊也不带');
  assert.equal(quoteDropReasonFor(off, { capable: true }), 'disabled');

  const noCap = { allowQuote: true, noQuoteInPrivate: false };
  assert.equal(quoteAllowedFor(noCap, { capable: false, private: false }), false, '平台没有引用能力就不带');
  assert.equal(quoteDropReasonFor(noCap, { capable: false }), 'disabled');

  // 私聊显式允许时（关掉「私聊不引用」）应当带引用。
  assert.equal(quoteAllowedFor({ allowQuote: true, noQuoteInPrivate: false }, { capable: true, private: true }), true);
});

if (failures > 0) {
  console.error(`\n调度配置回归失败 ${failures} 项`);
  process.exitCode = 1;
} else {
  console.log('\n调度配置回归全部通过');
}
