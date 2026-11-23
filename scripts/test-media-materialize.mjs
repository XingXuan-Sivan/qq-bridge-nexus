// #3 媒体物化：probe → refs → resolve → normalize → store → encode，每步失败都要有原因。
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { refKeyOf, materialize } from '../src/media/materialize.mjs';
import { makeMediaRef } from '../src/media/types.mjs';
import { createMediaRegistry } from '../src/media/registry.mjs';
import { createArtifactStore, ensureMediaRoots } from '../src/media/artifact.mjs';

// 1x1 PNG（真实字节，够过魔数校验）。
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

async function tempStore() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'nexus-media-materialize-'));
  await ensureMediaRoots(dir);
  return { dir, store: createArtifactStore({ dir }) };
}

function registryWith(resolve, { id = 'fake', kinds = ['image'] } = {}) {
  const registry = createMediaRegistry();
  registry.registerResolver({ id, kinds, resolve });
  return registry;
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

test('物化：成功时落成工件，回填尺寸与来源；同一引用不再重复取数', async () => {
  const { dir, store } = await tempStore();
  const ref = makeMediaRef({ kind: 'image', ref: { url: 'https://x/a.png' } });
  const origin = { platform: 'qq', account: '', conversation: 'qq:private:1', messageId: '9' };
  const out = await materialize(ref, {
    registry: registryWith(async () => ({ bytes: PNG, mime: '' })),
    store,
    origin,
    config: { maxBytes: 1024 * 1024, maxPixels: 100 },
  });
  assert.equal(out.reason, '');
  assert.equal(out.mime, 'image/png');
  assert.equal(out.base64, PNG.toString('base64'));
  assert.match(out.artifact.id, /^m_[0-9a-f]{16}$/);
  assert.equal(out.artifact.meta.kind, 'image');
  assert.equal(out.artifact.meta.width, 1);
  assert.equal(out.artifact.meta.height, 1);
  assert.equal(out.artifact.meta.origin.conversation, 'qq:private:1');
  assert.equal((await store.stats()).count, 1);
  assert.equal(await store.refGet(refKeyOf(ref)), out.artifact.id);

  let calls = 0;
  const again = await materialize(ref, {
    registry: registryWith(async () => { calls += 1; return { bytes: PNG }; }),
    store,
    origin,
  });
  assert.equal(calls, 0, '同一个引用不该再下载一次');
  assert.equal(again.artifact.id, out.artifact.id);
  assert.equal(again.base64, PNG.toString('base64'));
  await fsp.rm(dir, { recursive: true, force: true });
});

test('物化：大小、像素、非图片三类拒绝都带原因，且不落工件', async () => {
  const { dir, store } = await tempStore();
  const ref = makeMediaRef({ kind: 'image', ref: { url: 'https://x/a.png' } });

  const tooBig = await materialize(ref, {
    registry: registryWith(async () => ({ bytes: PNG })),
    store,
    config: { maxBytes: 8 },
  });
  assert.match(tooBig.reason, /体积超限/);

  const notImage = await materialize(ref, {
    registry: registryWith(async () => ({ bytes: Buffer.from('not an image at all') })),
    store,
  });
  assert.match(notImage.reason, /不是可识别的图片格式/);

  const fake = Buffer.from(PNG);
  fake.writeUInt32BE(4000, 16);
  fake.writeUInt32BE(4000, 20);
  const tooMany = await materialize(ref, {
    registry: registryWith(async () => ({ bytes: fake })),
    store,
    config: { maxPixels: 1000 },
  });
  assert.match(tooMany.reason, /像素超限（4000x4000）/);
  assert.equal((await store.stats()).count, 0);
  await fsp.rm(dir, { recursive: true, force: true });
});

test('物化：存储读/写失败不影响本次投递', async () => {
  const ref = makeMediaRef({ kind: 'image', ref: { url: 'https://x/a.png' } });
  const brokenStore = {
    async refGet() { throw new Error('磁盘只读'); },
    async put() { throw new Error('磁盘只读'); },
    async refSet() { throw new Error('磁盘只读'); },
  };
  const out = await materialize(ref, { registry: registryWith(async () => ({ bytes: PNG })), store: brokenStore });
  assert.equal(out.reason, '');
  assert.equal(out.mime, 'image/png');
  assert.equal(out.artifact, null, '存不下来也要能把字节交给投递层');
});

test('物化：非图片 kind 不做图片校验', async () => {
  const { dir, store } = await tempStore();
  const ref = makeMediaRef({ kind: 'file', ref: { fileId: 'f1' } });
  const out = await materialize(ref, {
    registry: registryWith(async () => ({ bytes: Buffer.from('hello') }), { kinds: ['file'] }),
    store,
  });
  assert.equal(out.reason, '');
  assert.equal(out.mime, '');
  assert.equal(out.bytes.toString(), 'hello');
  assert.equal(out.artifact.meta.kind, 'file');
  await fsp.rm(dir, { recursive: true, force: true });
});

test('引用键：优先用更稳的定位字段，同一条媒体稳定', () => {
  const a = makeMediaRef({ kind: 'image', ref: { id: 'm1', url: 'https://x/a.png' } });
  const b = makeMediaRef({ kind: 'image', ref: { id: 'm1', url: 'https://y/b.png' } });
  assert.equal(refKeyOf(a), 'kind:image:id:m1');
  assert.equal(refKeyOf(a), refKeyOf(b));
  assert.notEqual(refKeyOf(a), refKeyOf(makeMediaRef({ kind: 'image', ref: { url: 'https://x/a.png' } })));
});
