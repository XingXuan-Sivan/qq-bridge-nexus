import { executeMedia, outputResource } from '../src/media/operations.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { converters } from '../builtin-plugins/media-av/convert.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createMediaRegistry } from '../src/media/registry.mjs';
import { framesTransformer } from '../builtin-plugins/media-av/frames.mjs';
import { capabilityOf } from '../src/media/policy.mjs';
import { imageRenderer } from '../src/media/renderers/native.mjs';
import { deliverMedia } from '../src/media/deliver.mjs';
import { normalizeMediaConfig } from '../src/media/config.mjs';

test('不可执行的抽帧程序不会被当成已就绪', async () => {
  const registry = createMediaRegistry({ transformers: [framesTransformer({ tools: () => null })] });
  await registry.probe();
  assert.ok(!registry.strategiesFor('video').includes('extract'));
});

test('带音轨视频在缺少时长元数据时仍能投递画面和转写', async t => {
  const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
  const tools = () => ({ ffmpeg, ffprobe: process.env.FFPROBE_PATH || 'ffprobe' });
  try { for (const f of Object.values(tools())) execFileSync(f, ['-version'], { windowsHide: true }); }
  catch { return t.skip('需要可执行的 FFmpeg 和 FFprobe'); }
  const settings = {};
  const frames = framesTransformer({ tools, settings });
  const bytes = execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=10',
    '-f', 'lavfi', '-i', 'sine=frequency=500', '-t', '3', '-c:v', 'mpeg4', '-c:a', 'aac',
    '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1'], { windowsHide: true });
  const processors = createMediaRegistry();
  for (const c of converters()) processors.registerProcessor({ ...c, run: input => c.run(input, tools()) });
  const convert = operation => processors.processBytes(operation, { kind: 'video', bytes });
  const speech = await convert('audio.wav');
  assert.equal(speech.bytes.toString('ascii', 0, 4), 'RIFF');
  const cover = await convert('image.thumbnail');
  assert.equal(cover.bytes.readUInt16BE(0), 0xffd8);
  const clip = await convert('video.preview');
  assert.equal(clip.bytes.toString('ascii', 4, 8), 'ftyp');
  let reads = 0;
  const registry = createMediaRegistry({
    resolvers: [{ id: 'sample', kinds: ['video'], resolve: () => { reads++; return { bytes, mime: 'video/mp4' }; } }],
    transformers: [frames, { id: 'local', kinds: ['audio'], strategy: 'transcribe', run: ({ materialized }) => {
      assert.equal(materialized.bytes.toString('ascii', 0, 4), 'RIFF');
      return { text: '测试音轨' };
    } }],
    renderers: [imageRenderer('test')],
  });
  await registry.probe();
  const deps = { refs: [{ kind: 'video', ref: { file: 'v.mp4' }, bytes: 16000000 }],
    registry, capability: capabilityOf(registry, 'test'), agent: 'test' };
  const only = await deliverMedia({ ...deps, config: normalizeMediaConfig({ defaults: { strategy: 'address' } }) });
  assert.equal(reads, 0);
  assert.match(only.lines[0], /m_[a-f0-9]{32}/);
  const result = await deliverMedia({ ...deps, config: normalizeMediaConfig({}) });
  assert.equal(reads, 1);
  assert.ok(result.parts.some(part => part.text?.includes('测试音轨')), JSON.stringify(result.lines));
  const images = result.parts.filter(p => p.type === 'image');
  assert.equal(images.length, 6);
  assert.ok(new Set(images.map(p => p.data)).size >= 4);
  settings.frameCount = 2;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'video-agent-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'movie.mp4'), bytes);
  let hit;
  const agent = { key: 'test:room:1', registry, config: normalizeMediaConfig({}), imageInput: true,
    workspace: () => root, authorize() {}, store: {
      put: ({ bytes, ...meta }) => { hit = { meta, bytes }; return { id: 'm_0123456789abcdef' }; },
      get: () => hit,
    } };
  agent.find = id => outputResource(id, agent);
  const invoke = (op, params) => executeMedia({ op, path: 'movie.mp4', ...params }, agent);
  const metadata = await invoke('inspect');
  assert.equal(metadata.width, 320);
  assert.equal(metadata.height, 240);
  assert.ok(metadata.durationMs >= 2900 && metadata.hasAudio);
  const sample = await invoke('process', { atMs: 1000 });
  assert.equal(sample.images[0].atMs, 1000);
  const frame = await executeMedia({ op: 'open', id: sample.images[0].id }, agent);
  assert.equal(frame.encoding, 'image');
  assert.match((await invoke('process', { atMs: 12000 })).error, /时间范围/);
  const run = selection => frames.run({ materialized: { bytes }, selection });
  const at = await run({ atMs: 1500 });
  assert.deepEqual(at.images?.map(frame => frame.atMs), [1500]);
  const range = await run({ startMs: 500, endMs: 2000 });
  assert.deepEqual(range.images?.map(frame => frame.atMs), [875, 1625]);
  assert.match((await run({ atMs: 12000 })).error, /时间范围/);
});
