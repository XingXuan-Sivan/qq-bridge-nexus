import { prepareAudio } from '../builtin-plugins/media-av/audio.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { bridgeHarness } from './audit-bridge-harness.mjs';

test('只读音频素材通过控制台试听，返回真实格式和处理后的音量', async t => {
  const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
  const ffprobe = process.env.FFPROBE_PATH || 'ffprobe';
  const run = (file, args) => spawnSync(file, args, { windowsHide: true, timeout: 10000 });
  if ([ffmpeg, ffprobe].some(file => run(file, ['-version']).status !== 0)) return t.skip('需要 FFmpeg 和 FFprobe');
  const h = await bridgeHarness();
  const dir = path.join(h.temp, 'audio');
  const source = path.join(dir, 'tone.wav');
  try {
    fs.mkdirSync(dir, { recursive: true });
    const result = run(ffmpeg, ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.5', '-f', 'wav', 'pipe:1']);
    assert.equal(result.status, 0, result.stderr?.toString());
    const bytes = result.stdout;
    fs.writeFileSync(source, bytes);
    h.cfg.media.audio.dir = dir;
    const settings = {};
    h.mediaRuntime().registry.registerProcessor({ id: 'fixture', operation: 'audio.prepare', kinds: ['audio'],
      run: input => prepareAudio(input, { ffmpeg, ffprobe }, settings) });
    h.setMode('reserved2');
    const server = h.startConsoleServer();
    if (!server.listening) await new Promise(resolve => server.once('listening', resolve));
    try {
      const url = 'http://127.0.0.1:' + server.address().port + '/api/config/media/library';
      const get = id => fetch(url + (id ? '?id=' + encodeURIComponent(id) : ''), {
        headers: { 'x-console-token': 'fixture-console-token' },
      }).then(res => res.json());
      const { items } = await get();
      assert.equal(items.length, 1);
      assert.equal(items[0].name, 'tone.wav');
      assert.equal((await get('../tone.wav')).ok, false);
      const preview = await get(items[0].id);
      assert.equal(preview.mime, 'audio/wav');
      assert.deepEqual(Buffer.from(preview.data, 'base64'), bytes);
      settings.volume = 50;
      const quieter = Buffer.from((await get(items[0].id)).data, 'base64');
      const peak = buf => {
        let maximum = 0;
        for (let i = buf.indexOf('data') + 8; i + 1 < buf.length; i += 2) {
          maximum = Math.max(maximum, Math.abs(buf.readInt16LE(i)));
        }
        return maximum;
      };
      assert.ok(Math.abs(peak(quieter) / peak(bytes) - 0.5) < 0.01);
      assert.deepEqual(fs.readFileSync(source), bytes);
    } finally { await new Promise(resolve => server.close(resolve)); }
  } finally { await h.close(); }
});
