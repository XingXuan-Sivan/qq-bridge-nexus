import assert from 'node:assert/strict';
import test from 'node:test';

import { defaultMediaConfig } from '../src/media/config.mjs';
import { createMediaRegistry } from '../src/media/registry.mjs';
import { capabilityOf, kindName, mediaInjectionPolicy, renderMediaAddress, renderMediaFailure, renderMediaHints, renderMediaText } from '../src/media/policy.mjs';
import { imageRenderer } from '../src/media/renderers/native.mjs';

function registryWithDsh() {
  const registry = createMediaRegistry();
  registry.registerRenderer(imageRenderer('dsh'));
  return registry;
}

test('capability 来自注册表：direct 由 renderer 声明，上限取 renderer 声明', () => {
  const registry = registryWithDsh();
  const capability = capabilityOf(registry, 'dsh');
  // 认识的模态都能给提示，所以 kinds 覆盖全部已知模态；「能不能直投」看 strategies。
  assert.equal(capability.kinds.size, registry.kinds().length);
  assert.ok(capability.strategies.get('image').includes('direct'));
  assert.deepEqual(capability.strategies.get('video'), ['address', 'hint']);
  assert.equal(capability.limits.maxItems, 20);
  // 别的 agent 没注册 renderer，就没有 direct 策略
  const other = capabilityOf(registry, 'acp');
  assert.deepEqual(other.strategies.get('image'), ['address', 'hint']);
});

test('私聊直投：预算内进 inline，条数超了进 dropped 并保留原因', () => {
  const registry = registryWithDsh();
  const config = defaultMediaConfig();
  const refs = [1, 2, 3, 4].map((index) => ({ kind: 'image', ref: { url: `https://public.invalid/${index}.png` } }));
  const plan = mediaInjectionPolicy({ chatKind: 'direct', directed: true, refs, config, capability: capabilityOf(registry, 'dsh') });
  assert.deepEqual(plan.inline.map((item) => item.index), [1, 2, 3]);
  assert.deepEqual(plan.dropped, [{ index: 4, kind: 'image', reason: 'items' }]);
  assert.equal(plan.hints.length, 0);
});

test('群聊未点名：不直投，但仍把地址给出来', () => {
  const registry = registryWithDsh();
  const config = defaultMediaConfig();
  const refs = [{ kind: 'image', ref: { url: 'https://public.invalid/a.png' } }, { kind: 'sticker', ref: { url: 'https://public.invalid/b.gif' } }];
  const plan = mediaInjectionPolicy({ chatKind: 'group', directed: false, refs, config, capability: capabilityOf(registry, 'dsh') });
  assert.equal(plan.inline.length, 0);
  assert.deepEqual(plan.addresses.map((item) => item.note), ['group', 'group']);
  const text = renderMediaAddress(plan.addresses[0], { type: 'remote', url: 'https://public.invalid/a.png' });
  assert.match(text, /图片 1：群聊未点名，链接 https:\/\/public\.invalid\/a\.png/);
});

test('群聊里 @ 或引用我时按私聊处理', () => {
  const registry = registryWithDsh();
  const config = defaultMediaConfig();
  const refs = [{ kind: 'image', ref: { url: 'https://public.invalid/a.png' } }];
  const plan = mediaInjectionPolicy({ chatKind: 'group', directed: true, refs, config, capability: capabilityOf(registry, 'dsh') });
  assert.deepEqual(plan.inline.map((item) => item.index), [1]);
});

test('没装处理器的模态走地址档，未知 kind 也不报错、不静默丢弃', () => {
  const registry = registryWithDsh();
  const config = defaultMediaConfig();
  const plan = mediaInjectionPolicy({
    chatKind: 'direct',
    directed: true,
    refs: [{ kind: 'video', ref: { url: 'https://public.invalid/a.mp4' } }, { kind: 'hologram', ref: { url: 'https://public.invalid/a.holo' } }],
    config,
    capability: capabilityOf(registry, 'dsh'),
  });
  assert.equal(plan.inline.length, 0);
  assert.deepEqual(plan.addresses.map((item) => item.kind), ['video', 'hologram']);
  assert.equal(plan.hints.length, 0);
  assert.equal(kindName('hologram'), 'hologram');
});

test('配置要求 hint 的模态不直投', () => {
  const registry = registryWithDsh();
  const config = defaultMediaConfig();
  config.kinds.image = { strategy: 'hint' };
  const plan = mediaInjectionPolicy({ chatKind: 'direct', directed: true, refs: [{ kind: 'image', ref: {} }], config, capability: capabilityOf(registry, 'dsh') });
  assert.equal(plan.inline.length, 0);
  assert.equal(plan.hints[0].reason, 'strategy');
});

test('字节与像素超预算进 dropped，不静默截断', () => {
  const registry = registryWithDsh();
  const config = defaultMediaConfig();
  // 预算走向量里的合法下界：单条 64KB、1 万像素，才能用小样本触发
  config.defaults.budget = { maxItems: 5, maxBytes: 65536, maxPixels: 10000 };
  const plan = mediaInjectionPolicy({
    chatKind: 'direct',
    directed: true,
    refs: [
      { kind: 'image', ref: {}, bytes: 40000 },
      { kind: 'image', ref: {}, bytes: 40000 },
      { kind: 'image', ref: {}, width: 200, height: 200 },
    ],
    config,
    capability: capabilityOf(registry, 'dsh'),
  });
  assert.deepEqual(plan.inline.map((item) => item.index), [1]);
  assert.deepEqual(plan.dropped.map((item) => item.reason), ['bytes', 'pixels']);
});

test('占位文案带模态与原因', () => {
  assert.equal(renderMediaFailure({ index: 2, kind: 'image' }, '取 image 失败：403'), '[图片 2：取 image 失败：403]');
  assert.match(renderMediaFailure({ index: 1, kind: 'sticker' }, ''), /^\[表情 1：取数失败\]$/);
});

test('转写与本地路径：有组件就排进 transforms / paths，没组件才提示', () => {
  const registry = registryWithDsh();
  registry.registerTransformer({ id: 'whisper', kinds: ['audio'], strategy: 'transcribe', available: () => true, run: async () => ({ text: '好的' }) });
  const config = defaultMediaConfig();
  const capability = capabilityOf(registry, 'dsh');
  // 配置里指定 transcribe：进 transforms，交给组件干活
  config.kinds.audio = { strategy: 'transcribe' };
  const plan = mediaInjectionPolicy({ chatKind: 'direct', directed: true, refs: [{ kind: 'audio', ref: { url: 'https://public.invalid/a.amr' } }], config, capability });
  assert.deepEqual(plan.transforms, [{ index: 1, kind: 'audio', ref: { kind: 'audio', ref: { url: 'https://public.invalid/a.amr' } }, strategy: 'transcribe' }]);
  assert.equal(plan.inline.length, 0);

  // auto 在没有 renderer 时会挑第一个能改写的策略，而不是直接给提示
  config.kinds.audio = { strategy: 'auto' };
  const auto = mediaInjectionPolicy({ chatKind: 'direct', directed: true, refs: [{ kind: 'audio', ref: {} }], config, capability });
  assert.equal(auto.transforms[0].strategy, 'transcribe');

  // address 策略：不进 inline、也不给 hint，单独一组由投递侧解析成实际地址
  config.kinds.file = { strategy: 'address' };
  const withAddress = mediaInjectionPolicy({ chatKind: 'direct', directed: true, refs: [{ kind: 'file', ref: { path: '/tmp/a.txt' } }], config, capability });
  assert.deepEqual(withAddress.addresses, [{ index: 1, kind: 'file', ref: { kind: 'file', ref: { path: '/tmp/a.txt' } } }]);
  assert.equal(renderMediaAddress(withAddress.addresses[0], { type: 'local', path: '/tmp/a.txt' }), '[文件 1：本地路径 /tmp/a.txt]');
  assert.equal(renderMediaAddress({ index: 2, kind: 'image' }, { type: 'none', reason: '链接已过期' }), '[图片 2：链接已过期]');
  assert.equal(renderMediaText({ index: 1, kind: 'audio' }, '好的'), '[语音 1：好的]');
});
