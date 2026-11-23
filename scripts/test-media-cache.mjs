// #4 媒体缓存：落盘、命中、过期清理、LRU 淘汰、按模态清除。
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createMediaCache } from '../src/media/cache.mjs';

const DAY = 86_400_000;

async function tempDir() {
  return await fsp.mkdtemp(path.join(os.tmpdir(), 'nexus-media-cache-'));
}

function clock(start = 1_700_000_000_000) {
  const state = { now: start };
  return { now: () => state.now, advance: (ms) => { state.now += ms; } };
}

test('存入后能命中，元数据与字节都在，命中会刷新访问时间', async () => {
  const dir = await tempDir();
  const time = clock();
  const cache = createMediaCache({ dir, now: time.now });
  const bytes = Buffer.from('png-bytes');

  assert.equal(await cache.set('kind:image:a', { bytes, mime: 'image/png', meta: { kind: 'image' } }), true);
  time.advance(1000);
  const hit = await cache.get('kind:image:a');
  assert.equal(hit.bytes.toString(), 'png-bytes');
  assert.equal(hit.mime, 'image/png');
  assert.equal(hit.meta.bytes, bytes.length);

  const stats = await cache.stats();
  assert.equal(stats.entries, 1);
  assert.equal(stats.bytes, bytes.length);
  await fsp.rm(dir, { recursive: true, force: true });
});

test('没有的键返回 null；字节被外部删掉时当作未命中并清理元数据', async () => {
  const dir = await tempDir();
  const cache = createMediaCache({ dir });
  assert.equal(await cache.get('missing'), null);

  await cache.set('kind:image:b', { bytes: Buffer.from('x'), mime: 'image/png' });
  const hash = (await fsp.readdir(dir))[0];
  const shard = path.join(dir, hash);
  const bin = (await fsp.readdir(shard)).find((f) => f.endsWith('.bin'));
  await fsp.rm(path.join(shard, bin));
  assert.equal(await cache.get('kind:image:b'), null);
  assert.equal((await cache.stats()).entries, 0, '坏条目的元数据必须被清掉');
  await fsp.rm(dir, { recursive: true, force: true });
});

test('超过保留天数的条目被清理，未过期的保留', async () => {
  const dir = await tempDir();
  const time = clock();
  const cache = createMediaCache({ dir, now: time.now });
  await cache.set('old', { bytes: Buffer.from('old'), mime: 'image/png' });
  time.advance(2 * DAY);
  await cache.set('fresh', { bytes: Buffer.from('fresh'), mime: 'image/png' });

  const first = await cache.sweep({ days: 1 });
  assert.equal(first.removed, 1);
  assert.equal(await cache.get('old'), null);
  assert.ok(await cache.get('fresh'));

  // 天数越大越宽松：3 天窗口里 fresh 也不过期。
  time.advance(2 * DAY);
  const second = await cache.sweep({ days: 3 });
  assert.equal(second.removed, 0, '未超过窗口的条目不能被清');
  await fsp.rm(dir, { recursive: true, force: true });
});

test('超过体积预算时按最近最少使用淘汰', async () => {
  const dir = await tempDir();
  const time = clock();
  const cache = createMediaCache({ dir, maxBytes: 10, now: time.now });
  await cache.set('a', { bytes: Buffer.from('aaaa'), mime: 'image/png' });
  time.advance(10);
  await cache.set('b', { bytes: Buffer.from('bbbb'), mime: 'image/png' });
  time.advance(10);
  await cache.set('c', { bytes: Buffer.from('cccc'), mime: 'image/png' });
  // 访问 a，让它变成「最近用过」。
  time.advance(10);
  await cache.get('a');

  const result = await cache.sweep({ days: 30 });
  assert.equal(result.removed, 1, '超出 10 字节必须淘汰掉一条');
  assert.ok(await cache.get('a'), '刚访问过的不能被先淘汰');
  assert.equal(await cache.get('b'), null, '最久未使用的先淘汰');
  await fsp.rm(dir, { recursive: true, force: true });
});

test('可以按 kind 只清一类，也可以整体清空', async () => {
  const dir = await tempDir();
  const cache = createMediaCache({ dir });
  await cache.set('i1', { bytes: Buffer.from('1'), mime: 'image/png', meta: { kind: 'image' } });
  await cache.set('i2', { bytes: Buffer.from('2'), mime: 'image/png', meta: { kind: 'image' } });
  await cache.set('v1', { bytes: Buffer.from('3'), mime: 'video/mp4', meta: { kind: 'video' } });

  const cleared = await cache.clear({ kind: 'image' });
  assert.equal(cleared.removed, 2);
  assert.equal(await cache.get('i1'), null);
  assert.ok(await cache.get('v1'), '别的模态不受影响');

  const all = await cache.clear();
  assert.equal(all.removed, 1);
  assert.equal((await cache.stats()).entries, 0);
  await fsp.rm(dir, { recursive: true, force: true });
});

test('坏掉的元数据在扫描时被清掉，不会让整次清理失败', async () => {
  const dir = await tempDir();
  const cache = createMediaCache({ dir });
  await cache.set('good', { bytes: Buffer.from('ok'), mime: 'image/png' });
  const shard = path.join(dir, (await fsp.readdir(dir))[0]);
  await fsp.writeFile(path.join(shard, 'deadbeef.json'), '{not json', 'utf8');

  const result = await cache.sweep({ days: 30 });
  assert.equal(result.removed, 1);
  assert.equal((await cache.stats()).entries, 1);
  await fsp.rm(dir, { recursive: true, force: true });
});
