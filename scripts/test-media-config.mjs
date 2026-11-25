// #5 媒体配置：默认值、归一化、校验（未知 kind 通过，未知组件与越界值拒绝）。
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MEDIA_STRATEGIES,
  budgetOf,
  defaultMediaConfig,
  normalizeMediaConfig,
  strategyOf,
  validateMediaConfig,
} from '../src/media/config.mjs';
import { createMediaRegistry } from '../src/media/registry.mjs';

function registry() {
  const reg = createMediaRegistry();
  reg.registerResolver({ id: 'qq', kinds: ['*'], available: () => true, resolve: async () => ({}) });
  reg.registerTransformer({ id: 'shrink', kinds: ['image'], strategy: 'auto', available: () => true, run: async () => ({}) });
  // 声明的策略对 audio 成立，但对 image 不成立；可用性故意为 false，验证校验不看可用性。
  reg.registerTransformer({ id: 'whisper', kinds: ['audio'], strategy: 'transcribe', available: () => false, run: async () => ({}) });
  return reg;
}

test('默认配置：预算、存储天数与空组件表', () => {
  const config = defaultMediaConfig();
  assert.deepEqual(config.defaults.budget, { maxItems: 3, maxBytes: 8_000_000, maxPixels: 4_000_000 });
  assert.equal(config.defaults.strategy, 'auto');
  assert.equal(config.storage.days, 3);
  assert.equal(config.storage.maxBytes, 512 * 1024 * 1024);
  assert.deepEqual(config.derive.frames, { count: 6, width: 1280 });
  assert.deepEqual(config.outbound, { maxBytes: 25 * 1024 * 1024, maxItems: 4 });
  assert.deepEqual(config.kinds, {});
  assert.deepEqual(config.transformers, {});
  assert.deepEqual(config.resolvers, {});
  assert.equal(validateMediaConfig({}).ok, true, '空配置必须是合法的');
});

test('归一化：未知 kind 原样保留，数值收敛到区间', () => {
  const config = normalizeMediaConfig({
    defaults: { budget: { maxItems: 999, maxBytes: 1, maxPixels: 'x' } },
    kinds: { holo: { strategy: 'hint' }, image: { strategy: 'nope' } },
    storage: { days: 99, maxBytes: 1 },
  });
  assert.equal(config.defaults.budget.maxItems, 20);
  assert.equal(config.defaults.budget.maxBytes, 64 * 1024);
  assert.equal(config.defaults.budget.maxPixels, 4_000_000);
  assert.deepEqual(config.kinds.holo, { strategy: 'hint' }, '未知模态的配置必须保留');
  assert.equal(config.kinds.image, undefined, '未知策略被丢掉，不留下死配置');
  assert.equal(config.storage.days, 30);
  assert.equal(config.storage.maxBytes, 64 * 1024 * 1024);
});

test('校验：未知 kind 通过，未知 transformer / resolver 拒绝', () => {
  const reg = registry();
  const unknownKind = validateMediaConfig({ kinds: { holo: { strategy: 'hint' } } }, { registry: reg });
  assert.equal(unknownKind.ok, true);
  assert.deepEqual(unknownKind.errors, []);

  const badTransformer = validateMediaConfig({ transformers: { ghost: {} } }, { registry: reg });
  assert.equal(badTransformer.ok, false);
  assert.equal(badTransformer.errors[0].path, 'media.transformers.ghost');
  assert.match(badTransformer.errors[0].message, /没有注册名为「ghost」的处理器/);

  const badResolver = validateMediaConfig({ resolvers: { ftp: {} } }, { registry: reg });
  assert.equal(badResolver.ok, false);
  assert.equal(badResolver.errors[0].path, 'media.resolvers.ftp');
});

test('校验：处理器必须注册且真的处理该模态', () => {
  const reg = registry();
  const wrongKind = validateMediaConfig({ kinds: { image: { transformers: ['whisper'] } } }, { registry: reg });
  assert.equal(wrongKind.ok, false);
  assert.match(wrongKind.errors[0].message, /处理器「whisper」不处理「image」/);

  const unknown = validateMediaConfig({ kinds: { image: { transformers: ['ghost'] } } }, { registry: reg });
  assert.equal(unknown.ok, false);
  assert.match(unknown.errors[0].message, /没有注册名为「ghost」的处理器/);

  // 可用性为 false 的组件仍是「已注册」，配置可以写，等它可用时生效。
  const registered = validateMediaConfig({ kinds: { audio: { transformers: ['whisper'] } } }, { registry: reg });
  assert.equal(registered.ok, true);
});

test('校验：策略必须是该模态支持的那几个', () => {
  const reg = registry();
  const ok = validateMediaConfig({ kinds: { image: { strategy: 'auto' } } }, { registry: reg });
  assert.equal(ok.ok, true);
  const bad = validateMediaConfig({ kinds: { image: { strategy: 'transcribe' } } }, { registry: reg });
  assert.equal(bad.ok, false);
  assert.match(bad.errors[0].message, /不支持策略「transcribe」/);
  assert.match(bad.errors[0].message, /address \/ hint/, '提示里要列出真正可选的策略');
  assert.deepEqual(MEDIA_STRATEGIES.includes('nope'), false);
});

test('校验：预算与缓存天数越界拒绝，并指出具体字段', () => {
  const cases = [
    [{ storage: { days: 0 } }, 'media.storage.days'],
    [{ storage: { days: 31 } }, 'media.storage.days'],
    [{ storage: { days: 1.5 } }, 'media.storage.days'],
    [{ defaults: { budget: { maxItems: 21 } } }, 'media.defaults.budget.maxItems'],
    [{ defaults: { budget: { maxBytes: 1 } } }, 'media.defaults.budget.maxBytes'],
    [{ defaults: { budget: { maxPixels: -1 } } }, 'media.defaults.budget.maxPixels'],
    [{ defaults: { strategy: 'nope' } }, 'media.defaults.strategy'],
  ];
  for (const [raw, path] of cases) {
    const result = validateMediaConfig(raw);
    assert.equal(result.ok, false, `${path} 应该被拒绝`);
    assert.equal(result.errors[0].path, path);
  }
});

test('策略与预算的读取：逐模态覆盖，缺省回落默认值', () => {
  const config = normalizeMediaConfig({ defaults: { strategy: 'hint' }, kinds: { image: { strategy: 'auto' } } });
  assert.equal(strategyOf(config, 'image'), 'auto');
  assert.equal(strategyOf(config, 'video'), 'hint');
  assert.equal(strategyOf(normalizeMediaConfig({ kinds: { image: { strategy: 'bogus' } } }), 'image'), 'auto');
  assert.deepEqual(budgetOf(config), { maxItems: 3, maxBytes: 8_000_000, maxPixels: 4_000_000 });
  assert.deepEqual(budgetOf(null), { maxItems: 3, maxBytes: 8_000_000, maxPixels: 4_000_000 });
});
