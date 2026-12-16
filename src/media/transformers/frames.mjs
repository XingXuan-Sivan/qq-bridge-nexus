import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const commandOptions = { windowsHide: true, timeout: 20000, maxBuffer: 512 * 1024 };
const inputFlags = ['-v', 'error', '-protocol_whitelist', 'file,pipe', '-format_whitelist', 'mov,matroska,webm,avi,mpeg,mpegts,flv,asf,ogg,h264,hevc'];
const clamp = (n, min, max, fallback) => Math.max(min, Math.min(max, Math.round(Number(n) || fallback)));

async function detect(file) {
  await execute(file, ['-version'], { ...commandOptions, timeout: 3000 });
  return true;
}

export function framesTransformer({ ffmpegPath = () => '', exec = execute, detect: check = detect } = {}) {
  const bin = () => String(ffmpegPath() ?? '').trim() || process.env.FFMPEG_PATH || 'ffmpeg';
  const probe = () => path.join(path.dirname(bin()), 'ffprobe' + path.extname(bin()));
  return {
    id: 'ffmpeg', kinds: ['video'], strategy: 'extract', produces: 'image', fileInput: true,
    async available() {
      try {
        return (await Promise.all([check(bin()), check(probe())])).every(Boolean);
      } catch {
        return false;
      }
    },
    async run({ materialized, config = {}, signal, transcribe } = {}) {
      if (!materialized?.bytes?.length && !materialized?.path) return { error: '没有取到视频' };
      const count = clamp(config.count, 1, 12, 6);
      const width = clamp(config.width, 480, 2560, 1280);
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nexus-frames-'));
      const options = { ...commandOptions, signal };
      try {
        const source = materialized.path ?? path.join(dir, 'source');
        if (!materialized.path) await fs.writeFile(source, materialized.bytes, { signal });
        const { stdout } = await exec(probe(), [...inputFlags, '-show_entries', 'format=duration:stream=codec_type,codec_name,duration,width,height', '-of', 'json', source], options);
        const info = JSON.parse(stdout);
        const video = info.streams?.find(s => s.codec_type === 'video');
        if (!video) return { error: '原件没有视频轨道' };
        const seconds = Number(video.duration) || Number(info.format?.duration);
        const single = config.atMs != null;
        const start = (config.atMs ?? config.startMs ?? 0) / 1000;
        const end = single ? null : config.endMs != null ? config.endMs / 1000 : seconds;
        if (!Number.isFinite(start) || start < 0 || (seconds > 0 && start >= seconds) ||
            (!single && (end <= start || (seconds > 0 && end > seconds + 0.001)))) {
          return { error: '时间范围超出视频长度' };
        }
        const take = single ? 1 : count;
        const step = end > start ? (end - start) / take : 2;
        const seek = start > 0 ? ['-ss', String(start)] : [];
        const range = end > start ? ['-t', String(end - start)] : [];
        const scale = 'scale=' + width + ':' + width + ':force_original_aspect_ratio=decrease';
        const filter = single ? scale : 'fps=1/' + Math.max(0.001, step).toFixed(6) + ':round=up,' + scale;
        const result = { images: [], text: '', warnings: [] };
        if (!single && !(end > start)) result.warnings.push('时长未知，按两秒间隔采样');
        try {
          await exec(bin(), [...inputFlags, '-nostdin', ...seek, '-i', source, ...range, '-map', '0:v:0', '-frames:v', String(take),
            '-vf', filter, '-q:v', '3', path.join(dir, 'frame-%02d.jpg')], options);
          for (const name of (await fs.readdir(dir)).filter(n => /^frame-\d+\.jpg$/.test(n)).sort()) {
            result.images.push({ name, bytes: await fs.readFile(path.join(dir, name)), mime: 'image/jpeg',
              atMs: single ? config.atMs : Math.round((start + step * (result.images.length + 0.5)) * 1000) });
          }
        } catch {
          result.warnings.push('抽帧失败');
        }
        signal?.throwIfAborted();
        if (!single && info.streams.some(s => s.codec_type === 'subtitle')) {
          try {
            const { stdout } = await exec(bin(), [...inputFlags, '-nostdin', ...seek, '-i', source,
              ...range, '-map', '0:s:0', '-f', 'srt', 'pipe:1'], options);
            if (stdout.trim()) result.text = '字幕（起点 ' + start + ' 秒）\n' + stdout.trim().slice(0, 10000);
          } catch {
            result.warnings.push('字幕未能提取');
          }
        }
        if (!single && transcribe && info.streams.some(s => s.codec_type === 'audio')) {
          try {
            const wav = path.join(dir, 'speech.wav');
            await exec(bin(), [...inputFlags, '-nostdin', ...seek, '-i', source, '-map', '0:a:0', '-t', String(end > start ? Math.min(300, end - start) : 300), '-ac', '1', '-ar', '16000', wav], options);
            const speech = await transcribe({ mime: 'audio/wav', bytes: await fs.readFile(wav) });
            result.text += (result.text ? '\n' : '') + '音轨（起点 ' + start + ' 秒）\n' + speech;
            if (end - start > 300) result.warnings.push('仅转写所选范围的前五分钟');
          } catch {
            result.warnings.push('音轨转写失败');
          }
        }
        signal?.throwIfAborted();
        return result.images.length || result.text ? result : { error: '抽帧失败，无可用内容' };
      } catch {
        signal?.throwIfAborted();
        return { error: '探测或抽帧失败，请检查视频格式与 FFmpeg 工具' };
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  };
}
