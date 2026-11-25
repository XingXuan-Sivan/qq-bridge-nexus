// 地址解析：先找已经存下的工件，再问平台要本地路径，最后才认远端链接。
//
// 顺序本身就是「不重复下载」的保证：同一张图第二次进上下文时不该再联网。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { resolveAddress } from '../src/media/address.mjs';
import { createArtifactStore } from '../src/media/artifact.mjs';
import { createMediaRegistry } from '../src/media/registry.mjs';
import { refKeyOf } from '../src/media/materialize.mjs';

function tempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-address-'));
  return { dir, store: createArtifactStore({ dir, maxBytes: 4 * 1024 * 1024 }) };
}

test('① 工件优先：同一引用第二次进来不再联网', async () => {
  const { dir, store } = tempStore();
  const saved = await store.put({ kind: 'image', mime: 'image/png', bytes: Buffer.from('png'), name: '' });
  const ref = { kind: 'image', ref: { url: 'https://public.invalid/a.png' } };
  await store.refSet(refKeyOf(ref), saved.id);

  let locatorCalls = 0;
  const registry = createMediaRegistry();
  registry.registerLocator({ id: 'x', kinds: ['image'], locate: () => { locatorCalls += 1; return { path: 'C:/nope.png' }; } });

  const address = await resolveAddress(ref, { registry, store, exists: () => true });
  assert.equal(address.type, 'artifact');
  assert.equal(address.id, saved.id);
  assert.equal(address.path, saved.path);
  assert.equal(locatorCalls, 0, '有工件就不该再问平台');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('② 没有工件时问平台要本地路径，路径不存在则跳过', async () => {
  const { dir, store } = tempStore();
  const registry = createMediaRegistry();
  registry.registerLocator({
    id: 'qq',
    kinds: ['file'],
    locate: (mediaRef) => (mediaRef.ref?.file ? { path: mediaRef.ref.file } : null),
  });

  const ok = await resolveAddress({ kind: 'file', ref: { file: 'C:/tmp/a.zip' } }, { registry, store, exists: (file) => file === 'C:/tmp/a.zip' });
  assert.equal(ok.type, 'local');
  assert.equal(ok.path, path.resolve('C:/tmp/a.zip'));

  const gone = await resolveAddress({ kind: 'file', ref: { file: 'C:/tmp/b.zip' } }, { registry, store, exists: () => false });
  assert.equal(gone.type, 'none');
  assert.match(gone.reason, /不可用|不存在/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('③ 只有远端链接：没过期给链接，过期了说清楚', async () => {
  const { dir, store } = tempStore();
  const registry = createMediaRegistry();
  const live = await resolveAddress(
    { kind: 'image', ref: { url: 'https://public.invalid/a.png' } },
    { registry, store, exists: () => false, now: 1_000_000 },
  );
  assert.equal(live.type, 'remote');
  assert.equal(live.url, 'https://public.invalid/a.png');

  const expired = await resolveAddress(
    { kind: 'image', ref: { url: 'https://public.invalid/a.png' }, expiresAt: 900_000 },
    { registry, store, exists: () => false, now: 1_000_000 },
  );
  assert.equal(expired.type, 'none');
  assert.match(expired.reason, /过期/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('④ 什么都没有：给原因，不给空地址', async () => {
  const { dir, store } = tempStore();
  const registry = createMediaRegistry();
  const address = await resolveAddress({ kind: 'image', ref: {} }, { registry, store, exists: () => false });
  assert.equal(address.type, 'none');
  assert.ok(address.reason.length > 0);
  fs.rmSync(dir, { recursive: true, force: true });
});
