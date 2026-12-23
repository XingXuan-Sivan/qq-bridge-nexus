import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readBounded } from './resources.mjs';

export const audioDefaults = {
  enabled: false, dir: 'audio', maxBytes: 20971520, maxSeconds: 300,
  maxPerMinute: 2, maxPerHour: 10,
};

export const AUDIO_EXTS = [
  '.mp3', '.wav', '.ogg', '.oga', '.opus', '.m4a', '.aac', '.flac',
  '.amr', '.silk', '.slk', '.wma', '.spx'
];

export function isAudioFile(file) {
  return AUDIO_EXTS.includes(path.extname(String(file)).toLowerCase());
}

export function listAudioFiles(dir, { maxDepth = 4 } = {}) {
  const out = [];
  const walk = (cur, depth) => {
    if (depth > maxDepth) return;
    let entries = [];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const full = path.join(cur, e.name);
      if (e.isDirectory()) walk(full, depth + 1);
      else if (e.isFile() && isAudioFile(e.name)) out.push(full);
    }
  };
  walk(path.resolve(dir), 0);
  return out.sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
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

export async function audioBytes(bytes, name, config, registry) {
  const { maxBytes, maxSeconds } = config.audio;
  const result = await registry.processBytes('audio.prepare', { kind: 'audio', bytes, name, maxSeconds },
    { maxBytes, timeoutMs: config.source.timeoutMs });
  if (!(result.duration > 0 && result.duration <= maxSeconds)) throw new Error('无法确认音频时长或时长超限');
  return result.bytes;
}
