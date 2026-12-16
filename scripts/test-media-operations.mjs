import { safeFetchBytes } from '../src/safe-fetch.js';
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

function mediaDeps(overrides = {}) {
  return { key: 'demo:room:1', registry: createMediaRegistry(), config: normalizeMediaConfig({}),
    authorize() {}, find: async () => null, ...overrides };
}

test('主动处理只接收一个明确目标，消息定位仍限定当前会话', async () => {
  const ref = { kind: 'file', mediaId: 'ok', scope: { conversation: 'demo:room:1', message: '7', index: 1 } };
  const deps = mediaDeps({ resolveMessage: () => ref.mediaId, find: async () => ref });
  for (const request of [{}, { id: 'ok', path: 'f' }, { path: 'f', url: 'https://example.org' },
    { id: 'ok', messageId: '7', index: 1 }, { messageId: '7' }, { id: 'ok', kind: 'video' }]) {
    assert.equal((await executeMedia({ op: 'inspect', ...request }, deps)).stage, 'input');
  }
  const item = await executeMedia({ op: 'inspect', messageId: '7', index: 1 }, deps);
  assert.equal(item.mediaId, 'ok');
  assert.equal((await executeMedia({ op: 'process', id: 'ok' }, { ...deps, key: 'other' })).stage, 'lookup');
  for (const op of ['open', 'read', 'save']) {
    assert.equal((await executeMedia({ op, path: 'f' }, deps)).stage, 'input');
  }
});

test('工作区内原处取件，按配置选择处理器，越界和超限在执行前拒绝', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-media-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'work');
  fs.mkdirSync(root);
  const file = path.join(root, 'sample');
  fs.writeFileSync(file, '0000ftypmp42');
  fs.writeFileSync(path.join(dir, 'outside'), 'private');
  fs.symlinkSync(dir, path.join(root, 'other'), 'junction');
  const deps = mediaDeps({ workspace: () => root });
  deps.registry.registerTransformer({ id: 'skip', strategy: 'extract', kinds: ['video'], run: () => assert.fail() });
  deps.registry.registerTransformer({ id: 'custom', strategy: 'demo.notes', kinds: ['video'], fileInput: true,
    inspect: () => ({ durationMs: 2000, secret: 'hidden' }),
    run: ({ materialized, selection }) => {
      assert.equal(materialized.path, fs.realpathSync(file));
      assert.equal(materialized.bytes, undefined);
      return { text: '画面 ' + selection.atMs };
    } });
  deps.config.kinds.video = { transformers: ['custom', 'skip'] };
  const catalog = await executeMedia({ op: 'catalog' }, deps);
  assert.equal(catalog.processing.find(x => x.kind === 'video').strategy, 'demo.notes');
  const item = await executeMedia({ op: 'inspect', path: 'sample' }, deps);
  assert.equal(item.durationMs, 2000);
  assert.equal(item.secret, undefined);
  assert.equal(item.mediaId, undefined);
  const processFile = args => executeMedia({ op: 'process', path: file, ...args }, deps);
  assert.equal((await processFile({ atMs: 0 })).text, '画面 0');
  assert.equal((await processFile({ atMs: 0, endMs: 5 })).stage, 'input');
  for (const path of ['../outside', 'other/outside', '.']) {
    assert.equal((await processFile({ path })).stage, 'source');
  }
  deps.config.source.maxBytes = 5;
  assert.match((await processFile({})).error, /上限/);
});

test('文件直链使用受限取件，网页、私网和敏感查询参数不进入插件或返回值', async () => {
  const url = 'https://example.org/shared?token=secret';
  const deps = mediaDeps({ signal: AbortSignal.timeout(5000), fetchBuffer: safeFetchBytes });
  assert.equal((await executeMedia({ op: 'inspect', url: 'http://127.0.0.1/x' }, deps)).stage, 'source');
  let reads = 0;
  let body = '<!doctype html><html>secret';
  deps.fetchBuffer = async (raw, limit, signal) => {
    assert.equal(raw, url);
    assert.equal(limit, deps.config.source.maxBytes);
    assert.equal(signal, deps.signal);
    reads++;
    return { buffer: Buffer.from(body), mime: 'application/octet-stream', url: raw };
  };
  const processLink = () => executeMedia({ op: 'process', url }, deps);
  assert.match((await processLink()).error, /网页/);
  body = '0000ftypmp42';
  deps.registry.registerTransformer({ id: 'sample', strategy: 'extract', kinds: ['video'],
    run: ({ artifact, materialized }) => ({ text: JSON.stringify(artifact) + materialized.bytes.toString() }) });
  const result = await processLink();
  assert.ok(result.ok);
  assert.match(result.text, /ftyp/);
  assert.doesNotMatch(result.text, /secret|example.org/);
  assert.equal(reads, 2);
  deps.fetchBuffer = async () => { throw new Error('HTTP 403 ' + url); };
  const error = (await processLink()).error;
  assert.match(error, /403/);
  assert.doesNotMatch(error, /secret/);
});

test('处理工作区以外来源的图片也遵守收图能力和像素预算', async () => {
  const buffer = Buffer.from('47494638396101000100800000000000ffffff21f90401000000002c00000000010001000002024401003b', 'hex');
  const deps = mediaDeps({ fetchBuffer: async () => ({ buffer }), imageInput: true });
  const request = { op: 'process', url: 'https://example.org/image' };
  assert.equal((await executeMedia(request, deps)).encoding, 'image');
  assert.equal((await executeMedia(request, { ...deps, imageInput: false })).stage, 'strategy');
  deps.config.defaults.budget.maxPixels = 0;
  assert.equal((await executeMedia(request, deps)).stage, 'process');
});

test('插件注册的类型可按需处理，权限失效、中止和组件异常都不会泄露原件', async () => {
  const request = { op: 'process', url: 'https://example.org/doc', kind: 'demo.note' };
  const deps = mediaDeps({ fetchBuffer: async () => ({ buffer: Buffer.from('private') }) });
  const dispose = deps.registry.install('demo', [
    { type: 'kind', definition: { id: 'note' } },
    { type: 'transformer', definition: { id: 'summary', kinds: ['demo.note'], strategy: 'demo.summary',
      run: () => { throw new Error('private'); } } },
  ]);
  assert.equal((await executeMedia(request, deps)).stage, 'process');
  assert.doesNotMatch(JSON.stringify(await executeMedia(request, deps)), /private/);
  let valid = true;
  await assert.rejects(executeMedia(request, { ...deps, authorize() { if (!valid) throw new Error('expired'); },
    fetchBuffer: async () => { valid = false; return { buffer: Buffer.from('private') }; } }), /expired/);
  assert.equal((await executeMedia(request, { ...deps, signal: AbortSignal.abort() })).stage, 'timeout');
  dispose();
  assert.equal((await executeMedia(request, deps)).stage, 'input');
});
