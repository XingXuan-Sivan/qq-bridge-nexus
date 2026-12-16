import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { listAudioFiles, inspectAudio, processAudioVolume } from './audio-processing.mjs';
import { readBounded } from './resources.mjs';

export const audioDefaults = {
  enabled: false, dir: 'audio', maxBytes: 20971520, maxSeconds: 300,
  maxPerMinute: 2, maxPerHour: 10, defaultVolume: 1,
};

export function migrateAudio(file) {
  if (!file?.voice && !file?.socialV2?.voice) return false;
  const settings = { ...file.socialV2?.voice, ...file.voice };
  file.media ??= {};
  const audio = {};
  for (const key of Object.keys(audioDefaults)) if (settings[key] !== undefined) audio[key] = settings[key];
  file.media.audio = { ...audio, ...file.media.audio };
  if (settings.ffmpegPath) {
    file.media.derive ??= {};
    file.media.derive.ffmpegPath ||= settings.ffmpegPath;
  }
  delete file.voice;
  if (file.socialV2) delete file.socialV2.voice;
  return true;
}

export function libraryEntries(key, dir) {
  return listAudioFiles(dir).map(file => {
    const name = path.relative(dir, file).split(path.sep).join('/');
    const stat = fs.statSync(file);
    const hash = createHash('sha256').update(JSON.stringify([key, name, stat.size, stat.mtimeMs])).digest('hex');
    return { id: 'a_' + hash.slice(0, 32), name, bytes: stat.size, kind: 'audio' };
  });
}

export async function libraryResource(key, id, dir, limit) {
  const meta = libraryEntries(key, dir).find(item => item.id === id);
  if (!meta) return null;
  const file = fs.realpathSync(path.join(dir, meta.name));
  if (!file.startsWith(fs.realpathSync(dir) + path.sep)) return null;
  return { ...meta, mediaId: id, scope: { conversation: key }, payload: await readBounded(file, limit) };
}

export function createAudioQuota() {
  const times = new Map();
  return async function reserve(key, limits, send) {
    const now = Date.now();
    const events = (times.get(key) ?? []).filter(e => now - e.at < 3600000);
    if (events.length >= limits.maxPerHour || events.filter(e => now - e.at < 60000).length >= limits.maxPerMinute) {
      throw new Error('语音发送过于频繁');
    }
    const entry = { at: now };
    events.push(entry);
    times.set(key, events);
    try { return await send(); }
    catch (error) {
      times.set(key, times.get(key).filter(e => e !== entry));
      throw error;
    }
  };
}

export async function audioBytes(bytes, name, config) {
  if (!bytes.length || bytes.length > config.audio.maxBytes) throw new Error('音频大小超出限制');
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'nexus-audio-'));
  try {
    const ext = path.extname(name ?? '').match(/^\.[a-z0-9]{1,8}$/i)?.[0] ?? '.bin';
    const source = path.join(dir, 'audio' + ext);
    await fs.promises.writeFile(source, bytes);
    const ffmpegPath = config.derive.ffmpegPath;
    const ffprobePath = ffmpegPath ? path.join(path.dirname(ffmpegPath), 'ffprobe' + path.extname(ffmpegPath)) : undefined;
    const info = await inspectAudio(source, { ...config.audio, ffprobePath });
    if (!info.ok || !info.codec) throw new Error('音频校验失败，请检查音频格式、时长和 FFprobe');
    const result = await processAudioVolume(source, {
      volume: config.audio.defaultVolume, tmpDir: dir, ffmpegPath, timeoutMs: config.source.timeoutMs,
    });
    return result.converted ? await readBounded(result.path, config.audio.maxBytes) : bytes;
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}
