import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const commandOptions = { windowsHide: true, timeout: 20000, maxBuffer: 512 * 1024 };
export const inputFlags = ['-v', 'error', '-protocol_whitelist', 'file,pipe', '-format_whitelist', 'mov,matroska,webm,avi,mpeg,mpegts,flv,asf,ogg,h264,hevc'];
const clamp = (n, min, max, fallback) => Math.max(min, Math.min(max, Math.round(Number(n) || fallback)));

// FFmpeg 的 mjpeg 输出连续写入独立的 JPEG。只接收本进程编码的完整画面。
function splitFrames(data, limit) {
  const frames = [];
  const end = Buffer.from([0xff, 0xd9]);
  for (let offset = 0; offset < data.length;) {
    const at = data.indexOf(end, offset + 2);
    if (at < 0 || data.readUInt16BE(offset) !== 0xffd8 || frames.length >= limit) {
      throw new Error('无效的抽帧结果');
    }
    frames.push(data.subarray(offset, at + 2));
    offset = at + 2;
  }
  return frames;
}

function failure(error, step) {
  if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return step + '结果过大，请缩小范围或降低分辨率';
  if (error.killed) return step + '超时，请缩小处理范围';
  if (error.code === 'EACCES' || /permission denied/i.test(String(error.stderr))) return step + '失败，文件或程序权限不足';
  if (error.code === 'ENOENT') return step + '失败，请检查原件及音视频工具路径';
  return step + '失败，请检查媒体格式与解码支持';
}

export function framesTransformer({ tools, settings = {}, exec = execute }) {
  async function withVideo({ materialized, signal }, consume) {
    if (!materialized?.bytes?.length && !materialized?.path) return { error: '没有取到视频' };
    const { ffmpeg, ffprobe } = tools();
    const options = { ...commandOptions, signal };
    let dir;
    try {
      let source = materialized.path;
      if (!source) {
        dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nexus-frames-'));
        source = path.join(dir, 'source');
        await fs.writeFile(source, materialized.bytes, { signal });
      }
      const { stdout } = await exec(ffprobe, [...inputFlags, '-show_entries',
        'format=duration:stream=codec_type,codec_name,duration,width,height', '-of', 'json', source], options);
      const info = JSON.parse(stdout);
      const video = info.streams?.find(s => s.codec_type === 'video');
      if (!video) return { error: '原件没有视频轨道' };
      const seconds = Number(video.duration) || Number(info.format?.duration);
      return await consume({ ffmpeg, source, options, info, video, seconds });
    } catch (error) {
      signal?.throwIfAborted();
      return { error: failure(error, '视频探测') };
    } finally {
      if (dir) await fs.rm(dir, { recursive: true, force: true });
    }
  }

  return {
    id: 'frames', kinds: ['video'], strategy: 'extract', produces: 'image', fileInput: true,
    available: () => !!tools(),
    inspect(input) {
      return withVideo(input, ({ info, video, seconds }) => ({
        width: video.width, height: video.height, codec: video.codec_name,
        durationMs: seconds > 0 ? Math.round(seconds * 1000) : undefined,
        hasAudio: info.streams.some(s => s.codec_type === 'audio'),
        hasSubtitles: info.streams.some(s => s.codec_type === 'subtitle'),
      }));
    },
    run({ materialized, selection = {}, signal, transcribe } = {}) {
      const count = clamp(settings.frameCount, 1, 12, 6);
      const width = clamp(settings.frameWidth, 480, 2560, 1280);
      return withVideo({ materialized, signal }, async ({ ffmpeg, source, options, info, seconds }) => {
        const single = selection.atMs != null;
        const start = (selection.atMs ?? selection.startMs ?? 0) / 1000;
        const end = single ? null : selection.endMs != null ? selection.endMs / 1000 : seconds;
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
          const { stdout } = await exec(ffmpeg, [...inputFlags, '-nostdin', ...seek, '-i', source, ...range,
            '-map', '0:v:0', '-frames:v', String(take), '-vf', filter, '-q:v', '3', '-f', 'mjpeg', 'pipe:1'],
          { ...options, encoding: 'buffer', maxBuffer: 32 * 1024 * 1024 });
          result.images = splitFrames(stdout, take).map((bytes, index) => ({
            name: 'frame-' + String(index + 1).padStart(2, '0') + '.jpg', bytes, mime: 'image/jpeg',
            atMs: single ? selection.atMs : Math.round((start + step * (index + 0.5)) * 1000),
          }));
          if (!result.images.length) result.warnings.push('指定时间范围内没有可解码的画面');
        } catch (error) {
          result.warnings.push(failure(error, '抽帧'));
        }
        signal?.throwIfAborted();
        if (!single && info.streams.some(s => s.codec_type === 'subtitle')) {
          try {
            const { stdout } = await exec(ffmpeg, [...inputFlags, '-nostdin', ...seek, '-i', source,
              ...range, '-map', '0:s:0', '-f', 'srt', 'pipe:1'], options);
            if (stdout.trim()) result.text = '字幕（起点 ' + start + ' 秒）\n' + stdout.trim().slice(0, 10000);
          } catch {
            result.warnings.push('字幕未能提取');
          }
        }
        if (!single && transcribe && info.streams.some(s => s.codec_type === 'audio')) {
          try {
            const { stdout: audio } = await exec(ffmpeg, [...inputFlags, '-nostdin', ...seek, '-i', source,
              '-map', '0:a:0', '-t', String(end > start ? Math.min(300, end - start) : 300),
              '-ac', '1', '-ar', '16000', '-f', 'wav', 'pipe:1'],
            { ...options, encoding: 'buffer', maxBuffer: 10 * 1024 * 1024 });
            const speech = await transcribe({ mime: 'audio/wav', bytes: audio });
            result.text += (result.text ? '\n' : '') + '音轨（起点 ' + start + ' 秒）\n' + speech;
            if (end - start > 300) result.warnings.push('仅转写所选范围的前五分钟');
          } catch {
            result.warnings.push('音轨转写失败');
          }
        }
        signal?.throwIfAborted();
        return result.images.length || result.text ? result : { error: result.warnings.join('，') || '抽帧未得到画面' };
      });
    },
  };
}
