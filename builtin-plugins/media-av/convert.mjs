import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { audioFlags } from './audio.mjs';
import { inputFlags } from './frames.mjs';

const exec = promisify(execFile);
const presets = [
  ['speech', 'audio.wav', ['audio', 'video'], 'audio/wav', 'speech.wav',
    ['-map', '0:a:0', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le']],
  ['subtitles', 'video.subtitles', ['video'], 'text/plain', 'subtitles.srt',
    ['-map', '0:s:0', '-f', 'srt']],
  ['preview', 'video.preview', ['video'], 'video/mp4', 'preview.mp4',
    ['-map', '0:v:0', '-map', '0:a:0?', '-vf', 'scale=640:640:force_original_aspect_ratio=decrease:force_divisible_by=2',
      '-c:v', 'mpeg4', '-q:v', '6', '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart']],
  ['thumbnail', 'image.thumbnail', ['image', 'video'], 'image/jpeg', 'thumbnail.jpg',
    ['-map', '0:v:0', '-frames:v', '1', '-vf', 'scale=640:640:force_original_aspect_ratio=decrease', '-q:v', '3']],
];

export function converters() {
  return presets.map(([id, operation, kinds, mime, name, args]) => ({
    id, operation, kinds,
    async run({ kind, bytes, signal, maxBytes }, tools) {
      const dir = await mkdtemp(path.join(os.tmpdir(), 'nexus-av-'));
      try {
        const source = path.join(dir, 'source');
        const target = path.join(dir, name);
        await writeFile(source, bytes, { signal });
        const flags = kind === 'video' ? inputFlags : kind === 'audio' ? ['-v', 'error', ...audioFlags]
          : ['-v', 'error', '-protocol_whitelist', 'file,pipe', '-format_whitelist', 'jpeg_pipe,png_pipe,webp_pipe,gif'];
        await exec(tools.ffmpeg, [...flags, '-nostdin', '-i', source, '-t', id === 'preview' ? '30' : '300',
          '-map_metadata', '-1', ...args, '-fs', String(maxBytes), target],
        { windowsHide: true, timeout: 30000, signal, maxBuffer: 128 * 1024 });
        if ((await stat(target)).size >= maxBytes) throw new Error('处理结果达到大小上限');
        return { bytes: await readFile(target, { signal }), name, mime, kind: mime.split('/')[0] };
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  }));
}
