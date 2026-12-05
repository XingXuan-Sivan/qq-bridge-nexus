// 注入块注册表：按类别（tag）分组、时机筛选、档案筛选、单块上限、两条渲染路径的总量语义、插件块豁免默认上限。
// 注册表只产出装配部件，成品由 prompt-assembly 拼，所以断言落在 parts 上。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPromptBlockRegistry } from '../src/plugins/prompt-blocks.mjs';
import { assembleParts } from '../src/runtime/prompt-assembly.mjs';

const silentLog = () => {};

function registry(defs, { overrides = {}, perBlockDefault = 0, maxTotalChars = 0 } = {}) {
  const reg = createPromptBlockRegistry({ log: silentLog, maxTotalChars });
  for (const def of defs) {
    const { pluginId = 'core', ...rest } = def;
    reg.register(rest, pluginId);
  }
  reg.setOverrides(overrides, { perBlockDefault });
  return reg;
}

const tags = (out) => out.parts.map((part) => part.tag);

test('装配成品按词表排类别，类别内的 priority 只决定谁在前', () => {
  const reg = registry([
    { id: 'core-b', tag: 'actions', priority: 10, render: () => 'actions-10' },
    { id: 'core-a', tag: 'identity', priority: 50, render: () => 'identity-50' },
    { id: 'core-c', tag: 'notice', priority: 10, render: () => 'notice-10' },
  ]);
  const out = reg.renderProfileSync('wake', {});
  assert.deepEqual([...tags(out)].sort(), ['actions', 'identity', 'notice']);
  const text = assembleParts(out.parts).text;
  assert.ok(text.indexOf('notice-10') < text.indexOf('identity-50'));
  assert.ok(text.indexOf('identity-50') < text.indexOf('actions-10'));
});

test('同一类别的多个块合并成一段，装配器只包一次标签', () => {
  const reg = registry([
    { id: 'core-late', tag: 'memory', priority: 220, render: () => '印象' },
    { id: 'core-early', tag: 'memory', priority: 210, render: () => '话题' },
  ]);
  const out = reg.renderProfileSync('wake', {});
  const text = assembleParts(out.parts).text;
  assert.equal(text.match(/<memory>/g).length, 1);
  assert.ok(text.indexOf('话题') < text.indexOf('印象'));
});

test('timing=reason 只在该原因（含前缀）出现，其它原因整块跳过', () => {
  const reg = registry([
    { id: 'core-always', tag: 'actions', priority: 10, render: () => 'always' },
    { id: 'core-join', tag: 'actions', priority: 20, timing: 'reason', reasons: ['memberJoin'], render: () => 'join' },
    { id: 'core-timeout', tag: 'actions', priority: 30, timing: 'reason', reasons: ['timeout'], render: () => 'timeout' },
  ]);
  assert.equal(reg.renderProfileSync('wake', { reason: 'memberJoin:member_start' }).parts.map((p) => p.text).join('|'), 'always|join');
  assert.equal(reg.renderProfileSync('wake', { reason: 'timeout' }).parts.map((p) => p.text).join('|'), 'always|timeout');
  assert.equal(reg.renderProfileSync('wake', { reason: 'atMention' }).parts.map((p) => p.text).join('|'), 'always');
});

test('profiles 决定块出现在哪个提示词档案', () => {
  const reg = registry([
    { id: 'core-wake', tag: 'identity', priority: 10, profiles: ['wake'], render: () => 'wake-only' },
    { id: 'core-ctx', tag: 'situation', priority: 10, profiles: ['context'], render: () => 'ctx-only' },
    { id: 'core-both', tag: 'situation', priority: 20, profiles: ['wake', 'context'], render: () => 'both' },
  ]);
  assert.deepEqual(reg.renderProfileSync('wake', {}).parts.map((p) => p.text).sort(), ['both', 'wake-only']);
  assert.deepEqual(reg.renderProfileSync('context', {}).parts.map((p) => p.text).sort(), ['both', 'ctx-only']);
});

test('关掉的块不出现，空串块不出现', () => {
  const reg = registry(
    [
      { id: 'core-on', tag: 'identity', priority: 10, render: () => 'on' },
      { id: 'core-off', tag: 'identity', priority: 20, render: () => 'off' },
      { id: 'core-empty', tag: 'identity', priority: 30, render: () => '' },
    ],
    { overrides: { 'core-off': { enabled: false } } },
  );
  const out = reg.renderProfileSync('wake', {});
  assert.deepEqual(out.parts.map((p) => p.text), ['on']);
  assert.equal(out.blocks.find((b) => b.id === 'core-empty').status, 'empty');
});

test('单块上限按段落边界截断；切不出干净边界就整块省略', () => {
  const reg = registry(
    [
      { id: 'core-long', tag: 'style', priority: 10, maxChars: 40, render: () => `${'甲'.repeat(30)}\n\n${'乙'.repeat(30)}` },
      { id: 'core-nobreak', tag: 'style', priority: 20, maxChars: 20, render: () => '丙'.repeat(50) },
      { id: 'core-own', tag: 'style', priority: 30, maxChars: 35, render: () => `${'甲'.repeat(30)}\n\n${'乙'.repeat(30)}` },
      { id: 'plugin-block', pluginId: 'demo', tag: 'demo-extra', priority: 40, render: () => '丁'.repeat(50) },
    ],
    { perBlockDefault: 20 },
  );
  const out = reg.renderProfileSync('wake', {});
  const byId = Object.fromEntries(out.blocks.map((b) => [b.id, b]));
  assert.equal(byId['core-long'].chars, 30, '切在段落边界，不切半句');
  assert.equal(byId['core-long'].status, 'truncated');
  assert.equal(byId['core-nobreak'].status, 'budget', '没有可切边界就整块省略');
  assert.equal(byId['core-own'].chars, 30, '显式上限同样只切在边界上');
  assert.equal(byId['core-own'].status, 'truncated');
  assert.equal(byId['plugin-block'].chars, 50, '插件块不吃 perBlockDefault');
});

test('唤醒路径不做总量裁剪：超过阈值照常全给，总量由调用方记台账', () => {
  const reg = registry([
    { id: 'core-a', tag: 'identity', priority: 10, render: () => 'a'.repeat(10) },
    { id: 'core-b', tag: 'identity', priority: 20, render: () => 'b'.repeat(10) },
  ], { maxTotalChars: 15 });
  const out = reg.renderProfileSync('wake', {});
  assert.deepEqual(out.parts.map((p) => p.text), ['a'.repeat(10), 'b'.repeat(10)]);
  assert.equal(out.chars, 20);
});

test('超总预算只省略插件块，内核块照常全给', async () => {
  const reg = registry([
    { id: 'core-a', tag: 'identity', priority: 10, render: () => 'a'.repeat(10) },
    { id: 'plugin-b', pluginId: 'demo', tag: 'plugin', priority: 20, render: () => 'b'.repeat(10) },
  ], { maxTotalChars: 15 });
  const out = await reg.render({});
  assert.deepEqual(out.parts.map((p) => p.text), ['a'.repeat(10)], '内核块不参与裁剪');
  assert.equal(out.blocks.find((b) => b.id === 'plugin-b').status, 'budget');
});

test('块抛错只影响自己，status 记 error', () => {
  const reg = registry([
    { id: 'core-ok', tag: 'identity', priority: 10, render: () => 'ok' },
    { id: 'core-bad', tag: 'identity', priority: 20, render: () => { throw new Error('boom'); } },
  ]);
  const out = reg.renderProfileSync('wake', {});
  assert.deepEqual(out.parts.map((p) => p.text), ['ok']);
  assert.equal(out.blocks.find((b) => b.id === 'core-bad').status, 'error');
});
