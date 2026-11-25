// 投递阶梯：direct → transcribe → extract → path → hint，逐档验证选路与回落原因。
import assert from 'node:assert/strict';
import test from 'node:test';

import { createMediaRegistry } from '../src/media/registry.mjs';
import { capabilityOf, chooseStrategy, mediaInjectionPolicy, withoutModality } from '../src/media/policy.mjs';
import { defaultMediaConfig } from '../src/media/config.mjs';

function baseRegistry({ rendererKinds = [], rendererModalities = undefined, transformers = [] } = {}) {
  const registry = createMediaRegistry();
  if (rendererKinds.length) {
    registry.registerRenderer({
      agent: 'dsh',
      kinds: rendererKinds,
      modalities: rendererModalities,
      render: () => ({ type: 'image' }),
    });
  }
  for (const transformer of transformers) registry.registerTransformer(transformer);
  return registry;
}

function planFor({ registry, refs, kinds = {}, directed = true, config = defaultMediaConfig() }) {
  Object.assign(config.kinds, kinds);
  return mediaInjectionPolicy({
    chatKind: 'direct',
    directed,
    refs,
    config,
    capability: capabilityOf(registry, 'dsh'),
  });
}

test('第 1 档 direct：执行体声明该模态才直投', () => {
  const registry = baseRegistry({ rendererKinds: ['image', 'sticker', 'face'] });
  const plan = planFor({ registry, refs: [{ kind: 'image', ref: { file: 'a.png' } }] });
  assert.equal(plan.inline.length, 1);
  assert.equal(plan.hints.length, 0);
});

test('第 2 档 transcribe：没有 renderer 时语音转成文字', () => {
  const registry = baseRegistry({
    transformers: [{ id: 'local', kinds: ['audio'], strategy: 'transcribe', produces: 'text', run: () => ({ text: 'hi' }) }],
  });
  const plan = planFor({ registry, refs: [{ kind: 'audio', ref: { file: 'a.silk' } }], kinds: { audio: { strategy: 'transcribe' } } });
  assert.equal(plan.transforms.length, 1);
  assert.equal(plan.transforms[0].strategy, 'transcribe');
});

test('第 3 档 extract：视频抽帧，自动档跳过不可用的直投', () => {
  const registry = baseRegistry({
    transformers: [{ id: 'frames', kinds: ['video'], strategy: 'extract', produces: 'image', run: () => ({ images: [] }) }],
  });
  const plan = planFor({ registry, refs: [{ kind: 'video', ref: { file: 'a.mp4' } }] });
  assert.equal(plan.transforms.length, 1);
  assert.equal(plan.transforms[0].strategy, 'extract');
});

test('第 4 档 address：默认机制，先告诉模型东西在哪', () => {
  const registry = baseRegistry();
  const withPath = planFor({ registry, refs: [{ kind: 'file', ref: { file: 'C:/tmp/a.zip' } }] });
  assert.equal(withPath.addresses.length, 1);
  assert.equal(withPath.addresses[0].ref.ref.file, 'C:/tmp/a.zip');

  // 只有远端链接也算地址：给的是链接与失效时间，取不取由模型决定。
  const urlOnly = planFor({ registry, refs: [{ kind: 'file', ref: { url: 'https://example.com/a.zip' } }] });
  assert.equal(urlOnly.addresses.length, 1);
  assert.equal(urlOnly.hints.length, 0);
});

test('群聊未点名：不直投也不取数，但仍给地址', () => {
  const registry = baseRegistry({ rendererKinds: ['image'] });
  const plan = mediaInjectionPolicy({
    chatKind: 'group',
    directed: false,
    refs: [{ kind: 'image', ref: { file: 'a.png' } }],
    config: defaultMediaConfig(),
    capability: capabilityOf(registry, 'dsh'),
  });
  assert.equal(plan.inline.length, 0);
  assert.equal(plan.transforms.length, 0);
  assert.equal(plan.addresses.length, 1);
  assert.equal(plan.addresses[0].note, 'group');
});

test('配置点名了不可用的处理器：说清原因，不悄悄换别的档', () => {
  const registry = baseRegistry();
  const plan = planFor({
    registry,
    refs: [{ kind: 'audio', ref: { file: 'a.silk' } }],
    kinds: { audio: { strategy: 'transcribe' } },
  });
  assert.equal(plan.transforms.length, 0);
  assert.equal(plan.hints[0].reason, 'unavailable');
});

test('chooseStrategy：auto 沿阶梯取第一档，点名的档不可用时往下一档找', () => {
  assert.deepEqual(chooseStrategy('auto', ['extract', 'address', 'hint']), { strategy: 'extract', fellBack: false });
  assert.deepEqual(chooseStrategy('transcribe', ['address', 'hint']), { strategy: 'address', fellBack: true });
  assert.deepEqual(chooseStrategy('hint', ['address', 'hint']), { strategy: 'hint', fellBack: false });
});

test('learned 不收图：只摘掉 image 直投，地址与提示仍在', () => {
  const registry = baseRegistry({ rendererKinds: ['image', 'sticker', 'face'] });
  const base = capabilityOf(registry, 'dsh');
  assert.ok(base.modalities.has('image'));

  const restricted = withoutModality(base, 'image', (kind) => registry.modalityOf(kind));
  assert.equal(restricted.strategies.get('image').includes('direct'), false);
  assert.deepEqual([...restricted.modalities], []);
  assert.equal(restricted.strategies.get('image').includes('address'), true);
});
