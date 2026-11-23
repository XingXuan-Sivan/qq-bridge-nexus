// #3 媒体物化：probe → cache → resolve → normalize → encode，每步失败都要有原因。
import assert from 'node:assert/strict';
import test from 'node:test';
import { cacheKeyOf, materialize } from '../src/media/materialize.mjs';
import { makeMediaRef } from '../src/media/types.mjs';
import { createMediaRegistry } from '../src/media/registry.mjs';

// 1x1 PNG（真实字节，够过魔数校验）。
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function registryWith(resolve, { id = 'fake', kinds = ['image'] } = {}) {
  const registry = createMediaRegistry();
  registry.registerResolver({ id, kinds, resolve });
  return registry;
}

function memoryCache() {
  const store = new Map();
  return {
    store,
    async get(key) { return store.get(key) ?? null; },
    async set(key, value) { store.set(key, value); },
  };
}

test('物化：没有引用、没有解析器、解析器抛错，都给出可读原因', async () => {
  const bare = await materialize(makeMediaRef({ kind: 'image' }), { registry: createMediaRegistry() });
  assert.equal(bare.bytes, null);
  assert.match(bare.reason, /没有留下任何可取数的引用/);

  const ref = makeMediaRef({ kind: 'image', ref: { url: 'https://x/a.png' } });
  const noResolver = await materialize(ref, { registry: createMediaRegistry() });
  assert.match(noResolver.reason, /没有能取「image」的解析器/);

  const throws = await materialize(ref, { registry: registryWith(() => { throw new Error('连接被重置'); }) });
  assert.match(throws.reason, /取 image 失败：连接被重置/);

  const empty = await materialize(ref, { registry: registryWith(async () => ({ reason: '网关 404' })) });
  assert.match(empty.reason, /网关 404/);
});

test('物化：成功时给出 bytes/mime/base64，并回填尺寸与缓存', async () => {
  const ref = makeMediaRef({ kind: 'image', ref: { url: 'https://x/a.png' } });
  const cache = memoryCache();
  const out = await materialize(ref, {
    registry: registryWith(async () => ({ bytes: PNG, mime: '' })),
    cache,
    config: { maxBytes: 1024 * 1024, maxPixels: 100 },
  });
  assert.equal(out.reason, '');
  assert.equal(out.mime, 'image/png');
  assert.equal(out.base64, PNG.toString('base64'));
  assert.equal(out.meta.bytes, PNG.length);
  assert.equal(out.meta.cached, undefined);
  assert.equal(ref.width, 1);
  assert.equal(ref.height, 1);
  assert.equal(cache.store.size, 1);

  // 第二次走缓存：解析器不该再被调用。
  let calls = 0;
  const again = await materialize(ref, {
    registry: registryWith(async () => { calls += 1; return { bytes: PNG }; }),
    cache,
  });
  assert.equal(calls, 0);
  assert.equal(again.meta.cached, true);
  assert.equal(again.base64, PNG.toString('base64'));
});

test('物化：大小、像素、非图片三类拒绝都带原因，且不写坏缓存', async () => {
  const cache = memoryCache();
  const ref = makeMediaRef({ kind: 'image', ref: { url: 'https://x/a.png' } });

  const tooBig = await materialize(ref, {
    registry: registryWith(async () => ({ bytes: PNG })),
    cache,
    config: { maxBytes: 8 },
  });
  assert.match(tooBig.reason, /体积超限/);

  const notImage = await materialize(ref, {
    registry: registryWith(async () => ({ bytes: Buffer.from('not an image at all') })),
    cache,
  });
  assert.match(notImage.reason, /不是可识别的图片格式/);

  // PNG 头里的尺寸是 1x1，maxPixels=0 表示不限；这里用一个伪造的「宽高很大」的 PNG 头验证上限。
  const fake = Buffer.from(PNG);
  fake.writeUInt32BE(4000, 16);
  fake.writeUInt32BE(4000, 20);
  const tooMany = await materialize(ref, {
    registry: registryWith(async () => ({ bytes: fake })),
    config: { maxPixels: 1000 },
  });
  assert.match(tooMany.reason, /像素超限（4000x4000）/);
  assert.equal(cache.store.size, 0);
});

test('物化：缓存读/写失败不影响本次投递', async () => {
  const ref = makeMediaRef({ kind: 'image', ref: { url: 'https://x/a.png' } });
  const brokenCache = {
    async get() { throw new Error('磁盘只读'); },
    async set() { throw new Error('磁盘只读'); },
  };
  const out = await materialize(ref, { registry: registryWith(async () => ({ bytes: PNG })), cache: brokenCache });
  assert.equal(out.reason, '');
  assert.equal(out.mime, 'image/png');
});

test('物化：非图片 kind 不做图片校验', async () => {
  const ref = makeMediaRef({ kind: 'file', ref: { fileId: 'f1' } });
  const out = await materialize(ref, {
    registry: registryWith(async () => ({ bytes: Buffer.from('hello') }), { kinds: ['file'] }),
  });
  assert.equal(out.reason, '');
  assert.equal(out.mime, '');
  assert.equal(out.bytes.toString(), 'hello');
});

test('缓存键：优先用更稳的定位字段，同一条媒体稳定', () => {
  const a = makeMediaRef({ kind: 'image', ref: { id: 'm1', url: 'https://x/a.png' } });
  const b = makeMediaRef({ kind: 'image', ref: { id: 'm1', url: 'https://y/b.png' } });
  assert.equal(cacheKeyOf(a), 'kind:image:id:m1');
  assert.equal(cacheKeyOf(a), cacheKeyOf(b));
  assert.notEqual(cacheKeyOf(a), cacheKeyOf(makeMediaRef({ kind: 'image', ref: { url: 'https://x/a.png' } })));
});
