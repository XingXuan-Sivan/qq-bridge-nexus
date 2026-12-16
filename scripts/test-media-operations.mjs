import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { deriveMedia } from '../src/media/derive.mjs';
import { createMediaRegistry } from '../src/media/registry.mjs';
import { createArtifactStore, ensureMediaRoots } from '../src/media/artifact.mjs';
import { executeMedia, outputResource, outputSegment } from '../src/media/operations.mjs';
import { migrateMedia } from '../src/media/migrate.mjs';
import { libraryEntries, libraryResource, createAudioQuota } from '../src/media/audio.mjs';
import { normalizeMediaConfig } from '../src/media/config.mjs';
import { createHostApi } from '../src/plugins/host-api.mjs';

test('媒体注册需要权限，插件卸载撤销覆盖并中止在途调用', async () => {
  const pending = [];
  const options = { id: 'sample', stateDir: '.', deps: { registerMedia: (type, definition) => pending.push({ type, definition }) } };
  assert.equal(createHostApi({ ...options, permissions: [] }).media, undefined);
  const { media } = createHostApi({ ...options, permissions: ['media:provide'] });
  const registry = createMediaRegistry({ transformers: [{ id: 'native', strategy: 'extract', kinds: ['video'], run() {} }] });
  media.transformer({ id: 'cover', priority: 2, strategy: 'extract', kinds: ['video'],
    run: ({ signal }) => new Promise(resolve => signal.addEventListener('abort', resolve)) });
  const dispose = registry.install('sample', pending);
  const processor = registry.transformerFor('video', 'extract');
  assert.equal(processor.id, 'sample.cover');
  const result = processor.run({});
  dispose();
  await assert.rejects(result, { name: 'AbortError' });
  assert.equal(registry.transformerFor('video', 'extract').id, 'native');
});

test('生成需授权，资源只能由原会话显式发送', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-output-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  await ensureMediaRoots(dir);
  const store = createArtifactStore({ dir });
  const registry = createMediaRegistry();
  registry.install('sample', [{ type: 'generator', definition: { id: 'tts', kinds: ['audio'],
    run: ({ text }) => ({ kind: 'audio', name: 'a.wav', mime: 'audio/wav', bytes: Buffer.from(text) }) } }]);
  const deps = { key: 'test:room:x', store, registry, config: normalizeMediaConfig({}), authorize() {} };
  deps.find = id => outputResource(id, deps);
  const request = { op: 'generate', generator: 'sample.tts', text: '晚安' };
  await assert.rejects(executeMedia(request, deps), /未授权/);
  deps.config.generators.push('sample.tts');
  const { id } = await executeMedia(request, deps);
  assert.equal(await outputResource(id, { ...deps, key: 'test:room:y' }), null);
  assert.equal((await executeMedia({ op: 'inspect', id }, deps)).name, 'a.wav');
  const segment = await outputSegment({ id, as: 'voice' }, deps);
  assert.equal(segment.type, 'voice');
  assert.equal(segment.data.file, 'base64://' + Buffer.from('晚安').toString('base64'));
  await assert.rejects(outputSegment({ id, as: 'image' }, deps), /不匹配/);
});

test('素材目录只读接入，迁移不会放开绝对路径，额度失败回滚', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-audio-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = { socialV2: { voice: { enabled: false, dir, allowAbsolutePath: true, maxPerMinute: 1 } } };
  assert.equal(migrateMedia(file), true);
  assert.equal(migrateMedia(file), false);
  assert.equal(file.media.audio.dir, dir);
  assert.equal(file.media.audio.allowAbsolutePath, undefined);
  fs.writeFileSync(path.join(dir, 'a.mp3'), '123');
  const [entry] = libraryEntries('one', dir);
  assert.equal(await libraryResource('two', entry.id, dir, 100), null);
  assert.equal((await libraryResource('one', entry.id, dir, 100)).payload.toString(), '123');
  const quota = createAudioQuota();
  await assert.rejects(quota('one', file.media.audio, async () => { throw new Error('失败'); }));
  await quota('one', file.media.audio, async () => true);
  await assert.rejects(quota('one', file.media.audio, async () => true), /频繁/);
});

test('增强处理器只调用一次下游，指定实现时不进入未选链路', async () => {
  let calls = 0;
  const registry = createMediaRegistry({ transformers: [
    { id: 'plain', kinds: ['file'], strategy: 'textify', run: () => ({ text: String(++calls) }) },
  ] });
  registry.install('note', [{ type: 'transformer', definition: {
    id: 'extra', kinds: ['file'], strategy: 'textify', priority: 2,
    async run({ next }) { return { text: (await next()).text + (await next()).text }; },
  } }]);
  const run = preferred => deriveMedia({ id: 'item', meta: { kind: 'file' } }, { strategy: 'textify', registry, preferred });
  assert.equal((await run([])).text, '11');
  assert.equal((await run(['plain'])).text, '2');
});

test('首次按 ID 转发图片类附件会等待异步取件组件，无需启动无关处理器', async () => {
  const registry = createMediaRegistry();
  let probes = 0;
  registry.registerResolver({ id: 'album', kinds: ['sticker'], available: async () => true,
    resolve: () => ({ bytes: Buffer.from('47494638396101000100800000000000ffffff21f90401000000002c00000000010001000002024401003b', 'hex'), mime: 'image/gif' }) });
  registry.registerTransformer({ id: 'unused', kinds: ['sticker'], strategy: 'textify', available: () => { probes++; return true; }, run() {} });
  const segment = await outputSegment({ as: 'image', id: 'test' }, {
    registry, config: normalizeMediaConfig({}), find: async () => ({ kind: 'sticker', ref: { file: 'album-item.gif' } }),
  });
  assert.equal(segment.type, 'image');
  assert.match(segment.data.file, /^base64:\/\/R0lG/);
  assert.equal(probes, 0);
});

test('迁移媒体参数只执行一次，保留插件已有设置及停用选择', () => {
  const config = { volume: 60 };
  const file = { plugins: { plugins: { 'media-av': { enabled: false, config } } },
    media: { audio: { defaultVolume: 1.5 }, kinds: { video: { transformers: ['other.x', 'ffmpeg'] } },
      derive: { frames: { count: 8, width: 1024 }, ffmpegPath: '/bin/ffmpeg' } } };
  assert.equal(migrateMedia(file), true);
  assert.equal(migrateMedia(file), false);
  assert.equal(file.plugins.plugins['media-av'].enabled, false);
  assert.deepEqual(config, { volume: 60, frameCount: 8, frameWidth: 1024, toolPath: '/bin/ffmpeg' });
  assert.deepEqual(file.media.kinds.video.transformers, ['other.x', 'media-av.frames']);
  assert.ok(!('derive' in file.media) && !('defaultVolume' in file.media.audio));
});
