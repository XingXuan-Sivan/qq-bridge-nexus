// M8 派生：抽帧与转写落到 derived/<id>/，失败只回原因。
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { ensureMediaRoots, createArtifactStore } from '../src/media/artifact.mjs';
import { framesTransformer } from '../builtin-plugins/media-av/frames.mjs';
import { deriveMedia } from '../src/media/derive.mjs';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);

async function tempStore(options = {}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'nexus-media-derive-'));
  await ensureMediaRoots(dir);
  return createArtifactStore({ dir, ...options });
}

async function seedVideo(store, durationMs = 10_000) {
  return store.put({
    kind: 'video',
    mime: 'video/mp4',
    bytes: Buffer.from('fake-video-bytes'),
    origin: { platform: 'qq', conversation: 'qq:private:1' },
    durationMs,
  });
}

async function exists(target) {
  try {
    await fsp.access(target);
    return true;
  } catch {
    return false;
  }
}

/** 假 ffmpeg：从标准输出返回连续的 JPEG。 */
function fakeExec() {
  const calls = [];
  const exec = async (file, args) => {
    calls.push({ file, args });
    const target = args[args.length - 1];
    if (file.includes('ffprobe')) return { stdout: JSON.stringify({ streams: [{ codec_type: 'video', duration: 24 }] }) };
    assert.equal(target, 'pipe:1');
    return { stdout: Buffer.concat(Array(6).fill(JPEG)) };
  };
  return { exec, calls };
}

test('抽帧：一次探测和一次解码产出 6 张，临时文件随处理结束清除', async () => {
  const store = await tempStore();
  const saved = await seedVideo(store);
  const { exec, calls } = fakeExec();
  const frames = framesTransformer({ tools: () => ({ ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' }), exec });

  const result = await frames.run({
    artifact: saved,
    materialized: { bytes: Buffer.from('fake-video-bytes'), mime: 'video/mp4' },
    config: { count: 6, width: 1280 },
    store,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.images.length, 6);
  assert.deepEqual(result.images.map((item) => item.name), [
    'frame-01.jpg', 'frame-02.jpg', 'frame-03.jpg', 'frame-04.jpg', 'frame-05.jpg', 'frame-06.jpg',
  ]);
  assert.equal(calls.length, 2);
  assert.ok(calls[1].args.includes('-vf'));
  assert.ok(calls[1].args.some((arg) => String(arg).includes('scale=1280:')));
  // transformer 只回字节，落盘由 deriveMedia 负责：这里不该有派生目录。
  assert.equal(await exists(store.derivedDir(saved.id)), false);
});

test('抽帧：探测失败返回原因', async () => {
  const store = await tempStore();
  const saved = await seedVideo(store, 0);
  let attempts = 0;
  const frames = framesTransformer({
    tools: () => ({ ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' }),
    exec: async () => { attempts += 1; throw new Error('boom'); },
  });
  const result = await frames.run({
    artifact: saved,
    materialized: { bytes: Buffer.from('x'), mime: 'video/mp4' },
    config: { count: 6 },
    store,
  });
  assert.equal(attempts, 1, '探测失败无需开始解码');
  assert.match(result.error, /视频探测失败/);
});

test('工具尚未就绪时不参与抽帧', () => {
  assert.equal(framesTransformer({ tools: () => null }).available(), false);
});

test('deriveMedia：图片派生写进 derived，并回可投递的路径与字节', async () => {
  const store = await tempStore();
  const saved = await seedVideo(store);
  const registry = {
    transformerFor: () => ({
      id: 'ffmpeg',
      run: async () => ({ images: [{ name: 'frame-01.jpg', bytes: JPEG, mime: 'image/jpeg' }] }),
    }),
  };
  const derived = await deriveMedia(
    { id: saved.id, meta: saved.meta },
    { strategy: 'extract', registry, store, materialized: { bytes: Buffer.from('x') } },
  );
  assert.equal(derived.images.length, 1);
  assert.equal(derived.images[0].name, 'frame-01.jpg');
  assert.equal((await store.listDerived(saved.id)).length, 1);
  assert.deepEqual(await fsp.readFile(derived.images[0].path), JPEG);
});

test('deriveMedia：文本派生落 transcript.txt，返回文字', async () => {
  const store = await tempStore();
  const saved = await store.put({ kind: 'audio', mime: 'audio/silk', bytes: Buffer.from('voice') });
  const registry = {
    transformerFor: () => ({ id: 'whisper', run: async () => ({ text: ' 你好 ' }) }),
  };
  const derived = await deriveMedia(
    { id: saved.id, meta: saved.meta },
    { strategy: 'transcribe', registry, store, materialized: { bytes: Buffer.from('voice') } },
  );
  assert.equal(derived.text, '你好');
  const files = await store.listDerived(saved.id);
  assert.deepEqual(files.map((item) => item.name), ['transcript.txt']);
});

test('deriveMedia：没有处理器、处理器报错、没有产出都回原因', async () => {
  const store = await tempStore();
  const saved = await seedVideo(store);
  const none = await deriveMedia({ id: saved.id, meta: saved.meta }, { strategy: 'extract', registry: { transformerFor: () => null }, store });
  assert.match(none.reason, /没有可用的/);

  const broken = await deriveMedia({ id: saved.id, meta: saved.meta }, {
    strategy: 'extract',
    registry: { transformerFor: () => ({ id: 'ffmpeg', run: async () => { throw new Error('ffmpeg 崩了'); } }) },
    store,
  });
  assert.match(broken.reason, /ffmpeg 崩了/);

  const nothing = await deriveMedia({ id: saved.id, meta: saved.meta }, {
    strategy: 'extract',
    registry: { transformerFor: () => ({ id: 'ffmpeg', run: async () => ({ images: [] }) }) },
    store,
  });
  assert.match(nothing.reason, /没有产出/);
});

test('抽帧管道拒绝残缺画面，权限错误不泄露临时路径', async () => {
  const probe = JSON.stringify({ streams: [{ codec_type: 'video', duration: 10 }] });
  const run = output => framesTransformer({
    tools: () => ({ ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' }),
    exec: async file => file === 'ffprobe' ? { stdout: probe } : output(),
  }).run({ materialized: { path: '/unused.mp4' }, selection: { atMs: 3000 } });
  assert.match((await run(() => ({ stdout: JPEG.subarray(0, -1) }))).error, /抽帧失败/);
  const denied = await run(() => { throw Object.assign(new Error('private'), { stderr: 'private: Permission denied' }); });
  assert.match(denied.error, /权限/);
  assert.doesNotMatch(denied.error, /private/);
});
