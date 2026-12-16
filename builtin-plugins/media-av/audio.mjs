import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { execFile, spawn } from 'node:child_process';

export const audioFlags = ['-protocol_whitelist', 'file,pipe', '-format_whitelist', 'mp3,wav,ogg,mov,aac,flac,amr,asf,matroska,webm,opus'];
const SILK_EXTS = new Set(['.silk', '.slk']);

export const DEFAULT_MAX_BYTES = 20 * 1024 * 1024;
export const DEFAULT_MAX_SECONDS = 300;

export function formatBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${(v / 1024 / 1024).toFixed(2)} MB`;
}

export function formatDuration(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return m > 0 ? `${m}分${String(r).padStart(2, '0')}秒` : `${r}秒`;
}

export async function probeAudio(file, { ffprobePath = process.env.FFPROBE_PATH || 'ffprobe', timeoutMs = 10000, signal } = {}) {
  try {
    const { stdout: raw } = await promisify(execFile)(ffprobePath, [
      '-v', 'error', ...audioFlags,
      '-show_entries', 'format=duration,format_name:stream=codec_name,codec_type,sample_rate,channels',
      '-of', 'json', file,
    ], { timeout: timeoutMs, windowsHide: true, signal });
    const j = JSON.parse(raw);
    const streams = Array.isArray(j.streams) ? j.streams : [];
    const audio = streams.find((s) => s.codec_type === 'audio');
    return {
      ok: true,
      duration: Number(j.format?.duration) || 0,
      formatName: j.format?.format_name ?? '',
      codec: audio?.codec_name ?? '',
      sampleRate: Number(audio?.sample_rate) || 0,
      channels: Number(audio?.channels) || 0
    };
  } catch (error) {
    return { ok: false, reason: `ffprobe 输出解析失败：${error?.message ?? error}` };
  }
}

export async function inspectAudio(file, {
  maxBytes = DEFAULT_MAX_BYTES,
  maxSeconds = DEFAULT_MAX_SECONDS,
  signal,
  ffprobePath = process.env.FFPROBE_PATH || 'ffprobe'
} = {}) {
  const warnings = [];
  let st;
  try { st = fs.statSync(file); } catch (error) { return { ok: false, error: `文件不存在或不可读：${error?.message ?? error}` }; }
  if (!st.isFile()) return { ok: false, error: '不是文件（目录？）' };
  if (st.size === 0) return { ok: false, error: '文件为空' };
  if (st.size > maxBytes) return { ok: false, size: st.size, error: `文件过大（${formatBytes(st.size)} > 上限 ${formatBytes(maxBytes)}）` };

  if (SILK_EXTS.has(path.extname(file).toLowerCase())) return { ok: false, error: '无法核验 SILK 时长，请转换为 WAV' };
  const p = await probeAudio(file, { ffprobePath, signal });
  if (!p.ok || !p.codec || !(p.duration > 0)) return { ok: false, error: '音频格式或时长无法确认' };
  if (p.duration > maxSeconds) {
    return { ok: false, size: st.size, duration: p.duration, codec: p.codec, error: `时长 ${formatDuration(p.duration)} 超过上限 ${formatDuration(maxSeconds)}` };
  }
  if (p.duration > 60) warnings.push(`时长 ${formatDuration(p.duration)} 较长`);
  return {
    ok: true, size: st.size, duration: p.duration, codec: p.codec,
    formatName: p.formatName, sampleRate: p.sampleRate, channels: p.channels, warnings
  };
}

export const VOLUME_MIN = 0.1;
export const VOLUME_MAX = 4;
export const LOUDNESS_TARGETS = { quiet: -20, normal: -16, loud: -13 };

export function resolveAudioProcessing({ volume = 1, normalize = false, loudness = 'normal' } = {}) {
  if (normalize === true) {
    if (typeof loudness === 'number') {
      if (!Number.isFinite(loudness) || loudness < -40 || loudness > -5) {
        throw new Error(`目标响度需在 -40 ~ -5 LUFS 之间，收到 ${loudness}`);
      }
      return { volume: 1, loudness, loudnessKey: String(loudness) };
    }
    const key = String(loudness ?? 'normal');
    if (!Object.hasOwn(LOUDNESS_TARGETS, key)) {
      throw new Error(`未知的响度档位「${key}」（可选：${Object.keys(LOUDNESS_TARGETS).join(' / ')}，或直接给 -40~-5 的 LUFS 数字）`);
    }
    return { volume: 1, loudness: LOUDNESS_TARGETS[key], loudnessKey: key };
  }
  const v = Number(volume);
  if (!Number.isFinite(v)) throw new Error(`音量必须是数字，收到「${volume}」`);
  if (v < VOLUME_MIN || v > VOLUME_MAX) {
    throw new Error(`音量倍数需在 ${VOLUME_MIN}~${VOLUME_MAX} 之间（1.0 = 原样），收到 ${v}`);
  }
  return { volume: v, loudness: null, loudnessKey: null };
}

export async function processAudioVolume(file, {
  volume = 1,
  normalize = false,
  loudness = 'normal',
  tmpDir = null,
  ffmpegPath = process.env.FFMPEG_PATH || 'ffmpeg',
  signal,
  maxBytes = DEFAULT_MAX_BYTES,
  timeoutMs = 120000
} = {}) {

  const plan = resolveAudioProcessing({ volume, normalize, loudness });

  if (!plan.loudness && Math.abs(plan.volume - 1) < 1e-9) {
    return { path: file, converted: false, applied: false, volume: 1, loudness: null, mode: 'original', detail: '原始音量' };
  }

  const ffmpeg = ffmpegPath;
  const dir = tmpDir
    ? path.resolve(tmpDir)
    : path.join(os.tmpdir(), 'voice-processed');
  fs.mkdirSync(dir, { recursive: true });

  const ext = path.extname(file);

  let outPath = path.join(dir, `vol-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}${ext || '.wav'}`);

  const filters = plan.loudness !== null
    ? [`loudnorm=I=${plan.loudness}:TP=-1.5:LRA=11`]
    : [`volume=${plan.volume}`];
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...audioFlags, '-i', file, '-fs', String(maxBytes), '-af', filters.join(','), '-ac', '1'];

  const run = target => new Promise((resolve) => {
    let child;
    try {
      child = spawn(ffmpeg, [...args, target], { windowsHide: true, stdio: 'ignore', signal });
    } catch (error) {
      resolve({ code: -1, error: `ffmpeg 启动失败：${error?.message ?? error}` });
      return;
    }
    const timer = setTimeout(() => { try { child.kill(); } catch {} resolve({ code: -2, error: 'ffmpeg 超时' }); }, timeoutMs);
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: -1, error: e.code === 'ENOENT' ? '找不到 ffmpeg，请重新检测音视频工具' : `ffmpeg 不可用：${e.message}` });
    });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code }); });
  });

  let res = await run(outPath);
  if (!res.error && (res.code !== 0 || !fs.existsSync(outPath)) && ext && ext.toLowerCase() !== '.wav') {
    outPath = outPath.replace(/\.[^.]+$/, '.wav');
    res = await run(outPath);
  }
  if (res.error) throw new Error(res.error);
  if (res.code !== 0 || !fs.existsSync(outPath)) {
    throw new Error(`ffmpeg 音量处理失败（退出码 ${res.code}）`);
  }
  const st = fs.statSync(outPath);
  if (st.size === 0) {
    try { fs.unlinkSync(outPath); } catch {}
    throw new Error('ffmpeg 输出为空文件（源音频可能损坏）');
  }

  const detail = plan.loudness !== null
    ? `智能音量（响度归一 ${plan.loudness} LUFS）`
    : (plan.volume > 1
      ? `音量提升至 ${Math.round(plan.volume * 100)}%`
      : `音量压低至 ${Math.round(plan.volume * 100)}%`);
  return {
    path: outPath,
    converted: true,
    applied: true,
    volume: plan.volume,
    loudness: plan.loudness,
    mode: plan.loudness !== null ? 'loudnorm' : 'volume',
    detail,
    bytes: st.size
  };
}

export function cleanupTemp(file, isTemp) {
  if (!isTemp) return;
  try { fs.unlinkSync(file); } catch {}
}

export async function prepareAudio({ bytes, name, maxBytes, maxSeconds, signal }, tools, config) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'nexus-audio-'));
  try {
    const ext = path.extname(name ?? '').match(/^\.[a-z0-9]{1,8}$/i)?.[0] ?? '.bin';
    const source = path.join(dir, 'audio' + ext);
    await fs.promises.writeFile(source, bytes, { signal });
    const limits = { maxBytes, maxSeconds, ffprobePath: tools.ffprobe, signal };
    const info = await inspectAudio(source, limits);
    if (!info.ok) throw new Error(info.error);
    const result = await processAudioVolume(source, {
      volume: (config.volume ?? 100) / 100, normalize: config.normalize, loudness: config.loudness,
      tmpDir: dir, ffmpegPath: tools.ffmpeg, maxBytes, signal, timeoutMs: 30000,
    });
    if (!result.converted) return { bytes, duration: info.duration };
    const output = await inspectAudio(result.path, limits);
    if (!output.ok || output.size >= maxBytes || output.duration + 0.1 < info.duration) throw new Error('处理后音频超出限制或不完整');
    return { bytes: await fs.promises.readFile(result.path, { signal }), duration: output.duration };
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}
