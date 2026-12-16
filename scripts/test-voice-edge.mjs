import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { listAudioFiles } from '../src/media/audio.mjs';
import { formatDuration, formatBytes, inspectAudio } from '../builtin-plugins/media-av/audio.mjs';

test('音频库缺失和异常时长有明确结果', async () => {
  const absent = fileURLToPath(new URL('./absent-directory/missing.mp3', import.meta.url));
  assert.deepEqual(listAudioFiles(absent), []);
  assert.equal((await inspectAudio(absent)).ok, false);
  assert.equal(formatDuration(0), '0秒');
  assert.equal(formatDuration(-5), '0秒');
  assert.equal(formatBytes(0), '0 B');
});
