// #4 媒体工件：内容寻址、幂等写入、引用复用、派生件、过期清理、体积预算。
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createArtifactStore, ensureMediaRoots } from '../src/media/artifact.mjs';

const DAY = 86_400_000;

async function tempDir() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'nexus-media-artifact-'));
  await ensureMediaRoots(dir);
  return dir;
}

function clock(start = 1_700_000_000_000) {
  const state = { now: start };
  return { now: () => state.now, advance: (ms) => { state.now += ms; } };
}

function originOf(conversation = 'qq:private:1') {
  return { platform: 'qq', account: '', conversation, messageId: '' };
}

test('写入按内容寻址，同一份字节幂等，元数据带 kind 与来源', async () => {
  const dir = await tempDir();
  const store = createArtifactStore({ dir });
  const bytes = Buffer.from('png-bytes');
  const first = await store.put({ kind: 'image', mime: 'image/png', bytes, name: 'a.png', origin: originOf() });
  assert.match(first.id, /^m_[0-9a-f]{16}$/);
  assert.equal(first.meta.kind, 'image');
  assert.equal(first.meta.bytes, bytes.length);
  assert.equal(first.meta.origin.conversation, 'qq:private:1');

  const other = await store.put({ kind: 'image', mime: 'image/png', bytes, origin: { conversation: 'other' } });
  assert.notEqual(other.id, first.id);
  const again = await store.put({ kind: 'image', mime: 'image/png', bytes, origin: originOf() });
  assert.equal(again.id, first.id, '同一份字节必须复用同一个工件');

  const hit = await store.get(first.id);
  assert.equal(hit.bytes.toString(), 'png-bytes');
  assert.equal(hit.meta.mime, 'image/png');
  await fsp.rm(dir, { recursive: true, force: true });
});

test('按 kind 过滤、按时间倒序列出，不同 kind 分开统计', async () => {
  const dir = await tempDir();
  const time = clock();
  const store = createArtifactStore({ dir, now: time.now });
  const image = await store.put({ kind: 'image', mime: 'image/png', bytes: Buffer.from('i') });
  time.advance(10);
  const video = await store.put({ kind: 'video', mime: 'video/mp4', bytes: Buffer.from('vv') });

  assert.equal((await store.list()).length, 2);
  assert.equal((await store.list())[0].id, video.id, '最近写入的排在最前');
  assert.equal((await store.list({ kind: 'image' })).length, 1);

  const stats = await store.stats();
  assert.equal(stats.count, 2);
  assert.equal(stats.bytes, 3);
  assert.deepEqual(stats.byKind.image, { count: 1, bytes: 1 });
  assert.deepEqual(stats.byKind.video, { count: 1, bytes: 2 });
  assert.equal((await store.get(image.id)).meta.kind, 'image');
  await fsp.rm(dir, { recursive: true, force: true });
});

test('字节被外部删掉时当作未命中并清理元数据', async () => {
  const dir = await tempDir();
  const store = createArtifactStore({ dir });
  const saved = await store.put({ kind: 'image', mime: 'image/png', bytes: Buffer.from('x') });
  await fsp.rm(saved.path);
  assert.equal(await store.get(saved.id), null);
  assert.equal((await store.stats()).count, 0, '坏条目的元数据必须被清掉');
  await fsp.rm(dir, { recursive: true, force: true });
});

test('超过保留天数的清理、未过期保留，且不误伤派生件', async () => {
  const dir = await tempDir();
  const time = clock();
  const store = createArtifactStore({ dir, now: time.now });
  const old = await store.put({ kind: 'image', mime: 'image/png', bytes: Buffer.from('old') });
  await store.putDerived(old.id, { name: 'frame-01.jpg', bytes: Buffer.from('frame'), mime: 'image/jpeg' });
  time.advance(2 * DAY);
  const fresh = await store.put({ kind: 'image', mime: 'image/png', bytes: Buffer.from('fresh') });

  assert.equal((await store.sweep({ days: 1 })).removed, 1);
  assert.equal(await store.get(old.id), null);
  assert.ok(await store.get(fresh.id));
  assert.equal(await exists(path.join(dir, 'derived', old.id)), false, '工件没了，派生件一起删');

  time.advance(2 * DAY);
  assert.equal((await store.sweep({ days: 3 })).removed, 0, '未超过窗口的条目不能被清');
  await fsp.rm(dir, { recursive: true, force: true });
});

test('超过体积预算时按最久未写入的淘汰', async () => {
  const dir = await tempDir();
  const time = clock();
  const store = createArtifactStore({ dir, maxBytes: 10, now: time.now });
  await store.put({ kind: 'image', mime: 'image/png', bytes: Buffer.from('aaaa') });
  time.advance(10);
  await store.put({ kind: 'image', mime: 'image/png', bytes: Buffer.from('bbbb') });
  time.advance(10);
  await store.put({ kind: 'image', mime: 'image/png', bytes: Buffer.from('cccc') });

  const result = await store.sweep({ days: 30 });
  assert.equal(result.removed, 1, '超出 10 字节必须淘汰一条');
  const left = await store.list();
  assert.deepEqual(left.map((item) => item.bytes), [4, 4]);
  await fsp.rm(dir, { recursive: true, force: true });
});

test('引用键复用同一个工件，删除时同步清掉引用', async () => {
  const dir = await tempDir();
  const store = createArtifactStore({ dir });
  const saved = await store.put({ kind: 'image', mime: 'image/png', bytes: Buffer.from('y') });
  await store.refSet('kind:image:url:https://example.com/a.png', saved.id);
  assert.equal(await store.refGet('kind:image:url:https://example.com/a.png'), saved.id);

  assert.equal(await store.remove(saved.id), true);
  assert.equal(await store.refGet('kind:image:url:https://example.com/a.png'), '');
  await fsp.rm(dir, { recursive: true, force: true });
});

test('派生件写在工件自己的目录里，按名字覆盖而不是堆叠', async () => {
  const dir = await tempDir();
  const store = createArtifactStore({ dir });
  const saved = await store.put({ kind: 'video', mime: 'video/mp4', bytes: Buffer.from('video') });
  await store.putDerived(saved.id, { name: 'frame-01.jpg', bytes: Buffer.from('a'), mime: 'image/jpeg' });
  await store.putDerived(saved.id, { name: 'frame-01.jpg', bytes: Buffer.from('bb'), mime: 'image/jpeg' });
  await store.putDerived(saved.id, { name: 'transcript.txt', bytes: Buffer.from('t'), mime: 'text/plain' });

  const items = await store.listDerived(saved.id);
  assert.equal(items.length, 2, '同名派生件只保留一条');
  const frame = items.find((item) => item.name === 'frame-01.jpg');
  assert.equal(frame.bytes, 2);
  assert.equal((await store.get(saved.id)).meta.derived.length, 2);
  await fsp.rm(dir, { recursive: true, force: true });
});

test('非法 id 与越界文件名被拒绝，不会写到目录外', async () => {
  const dir = await tempDir();
  const store = createArtifactStore({ dir });
  const saved = await store.put({ kind: 'image', mime: 'image/png', bytes: Buffer.from('z') });

  assert.equal(await store.get('../etc/passwd'), null);
  assert.equal(await store.has('m_deadbeefdeadbeef'), false);
  const saved2 = await store.putDerived(saved.id, { name: '../escape.bin', bytes: Buffer.from('x') });
  assert.equal(saved2.name, 'escape.bin', '目录部分被剥掉，只留下文件名');
  assert.equal(path.dirname(saved2.path), store.derivedDir(saved.id), '派生件必须落在工件自己的目录里');
  assert.equal(await exists(path.join(dir, 'escape.bin')), false);
  await fsp.rm(dir, { recursive: true, force: true });
});

test('tmp 目录在 ensureMediaRoots 时清空，坏元数据在扫描时被清掉', async () => {
  const dir = await tempDir();
  await fsp.writeFile(path.join(dir, 'tmp', 'leftover.bin'), 'x');
  await ensureMediaRoots(dir);
  assert.equal(await exists(path.join(dir, 'tmp', 'leftover.bin')), false);

  const store = createArtifactStore({ dir });
  const saved = await store.put({ kind: 'image', mime: 'image/png', bytes: Buffer.from('ok') });
  const shard = path.join(dir, 'inbound', saved.id.slice(2, 4));
  await fsp.writeFile(path.join(shard, 'm_deadbeefdeadbeef.json'), '{not json', 'utf8');

  const result = await store.sweep({ days: 30 });
  assert.equal(result.removed, 1);
  assert.equal((await store.stats()).count, 1);
  await fsp.rm(dir, { recursive: true, force: true });
});

async function exists(target) {
  try {
    await fsp.access(target);
    return true;
  } catch {
    return false;
  }
}
