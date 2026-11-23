/**
 * 视频抽帧：用本机的 ffmpeg 把一段视频均匀采成几张图。
 *
 * 定位是「可选依赖 + 缺失降级」：没装 ffmpeg 就不注册可用性，投递层会退到「给出工件
 * id 与元数据」；装了但抽帧失败也只回原因，不抛异常。
 *
 * `exec`/`detect` 可以注入，测试用假实现验证时序与落盘，不依赖真实 ffmpeg。
 */

import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const FRAME_TIMEOUT_MS = 20_000;
const DETECT_TIMEOUT_MS = 3_000;
const EXT_BY_MIME = { 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov' };

function clamp(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

async function defaultExec(file, args, options) {
  await execFileAsync(file, args, options);
}

async function defaultDetect(file) {
  await execFileAsync(file, ['-version'], { timeout: DETECT_TIMEOUT_MS, windowsHide: true });
  return true;
}

/**
 * @param {object} [options]
 * @param {() => string} [options.ffmpegPath] 每次调用都读配置；空串表示去 PATH 找
 * @param {(file: string, args: string[], options: object) => Promise<void>} [options.exec]
 * @param {(file: string) => Promise<boolean>} [options.detect]
 */
export function framesTransformer({ ffmpegPath = () => '', exec = defaultExec, detect = defaultDetect } = {}) {
  const bin = () => String(ffmpegPath() ?? '').trim() || 'ffmpeg';
  let detected = null;

  return {
    id: 'ffmpeg',
    kinds: ['video'],
    strategy: 'extract',
    produces: 'image',
    async available() {
      const configured = String(ffmpegPath() ?? '').trim();
      if (configured) return true;
      if (detected !== null) return detected;
      try {
        detected = await detect(bin());
      } catch {
        detected = false;
      }
      return detected;
    },
    async run({ artifact, materialized, config = {}, store } = {}) {
      if (!materialized?.bytes?.length) return { error: materialized?.reason || '没有取到视频字节' };
      if (!store) return { error: '没有可用的工件存储' };

      const count = clamp(config.count, 1, 12, 6);
      const width = clamp(config.width, 480, 2560, 1280);
      const mime = String(materialized.mime || artifact?.meta?.mime || 'video/mp4');
      const ext = EXT_BY_MIME[mime] ?? 'mp4';
      const source = store.tmpPath(`frame-src-${artifact?.id ?? 'x'}.${ext}`);
      const durationMs = Number(artifact?.meta?.durationMs ?? 0);

      const times = durationMs >= 1000
        ? Array.from({ length: count }, (_, index) => ((index + 0.5) * durationMs) / 1000 / count)
        : [0];
      const cleanup = [source];
      try {
        await fsp.writeFile(source, materialized.bytes);
        const images = [];
        for (let index = 0; index < times.length; index += 1) {
          const output = store.tmpPath(`frame-${artifact?.id ?? 'x'}-${index + 1}.jpg`);
          cleanup.push(output);
          try {
            await exec(bin(), [
              '-y',
              '-ss', times[index].toFixed(3),
              '-i', source,
              '-frames:v', '1',
              '-vf', `scale=${width}:-1`,
              '-q:v', '3',
              output,
            ], { timeout: FRAME_TIMEOUT_MS, windowsHide: true });
            images.push({ name: `frame-${String(index + 1).padStart(2, '0')}.jpg`, bytes: await fsp.readFile(output), mime: 'image/jpeg' });
          } catch (error) {
            // 单帧失败不影响其余帧；一帧都抽不出来时由调用方看是否为空。
            if (images.length === 0 && index === times.length - 1) {
              return { error: `抽帧失败：${error?.message ?? error}` };
            }
          }
        }
        if (images.length === 0) return { error: '抽帧没有产出任何图片' };
        return { images };
      } finally {
        for (const target of cleanup) await fsp.rm(target, { force: true }).catch(() => {});
      }
    },
  };
}
