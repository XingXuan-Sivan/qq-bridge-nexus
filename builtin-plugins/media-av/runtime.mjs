import { framesTransformer } from './frames.mjs';
import { download } from './download.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const platform = process.platform + '-' + process.arch;
const suffix = process.platform === 'win32' ? '.exe' : '';
const names = ['ffmpeg', 'ffprobe'];
export const build = JSON.parse(readFileSync(new URL('./builds.json', import.meta.url)))[platform];
const pair = dir => Object.fromEntries(names.map(name => [name, path.join(dir, name + suffix)]));
const options = { windowsHide: true, timeout: 8000, maxBuffer: 128 * 1024 };

export async function checkPair(tools, signal) {
  const versions = await Promise.all(names.map(async name => {
    const { stdout } = await exec(tools[name], ['-version'], { ...options, signal });
    const v = stdout.match(new RegExp('^' + name + ' version (\\S+)'))?.[1];
    if (!v) throw new Error('无法识别 ' + name);
    return v;
  }));
  const { stdout: bytes } = await exec(tools.ffmpeg, ['-nostdin', '-v', 'error',
    '-f', 'lavfi', '-i', 'color=size=64x64:rate=10', '-f', 'lavfi', '-i', 'sine=duration=1',
    '-t', '1', '-c:v', 'mpeg4', '-c:a', 'aac', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1'],
  { ...options, signal, encoding: 'buffer' });
  const frames = framesTransformer({ tools: () => tools, settings: { frameCount: 2, frameWidth: 480 } });
  let audioOk = false;
  const result = await frames.run({ materialized: { bytes }, signal, transcribe: ({ bytes }) => {
    audioOk = bytes.length > 44 && bytes.toString('ascii', 0, 4) === 'RIFF';
    return '';
  } });
  if (result.images?.length !== 2 || !audioOk) {
    throw new Error('音视频自检未通过，' + (result.error || result.warnings?.join('，') || '未能抽取画面和音轨'));
  }
  return [...new Set(versions)].join(' / ');
}

async function digest(file, signal) {
  if (!(await fs.lstat(file)).isFile()) throw new Error('工具文件无效');
  const hash = createHash('sha256');
  for await (const part of createReadStream(file, { signal })) hash.update(part);
  return hash.digest('hex');
}

async function copyArchive(stream, file, spec, signal, progress) {
  let size = 0;
  await pipeline(stream, async function* (chunks) {
    for await (const part of chunks) {
      size += part.length;
      if (size > spec.size) throw new Error('安装包超过预期大小');
      progress?.(size, spec.size);
      yield part;
    }
  }, createWriteStream(file, { flags: 'wx' }), { signal });
}

export async function verifyArchive(file, spec, signal) {
  const { size } = await fs.stat(file);
  if (size !== spec.size || await digest(file, signal) !== spec.sha256) {
    throw new Error('安装包校验失败，请重新下载安装包。');
  }
}

const isReleaseId = id => typeof id === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id);

async function managedDirectory(dir) {
  const stat = await fs.lstat(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('托管目录无效，已停止操作');
}

async function readPointer(root) {
  await managedDirectory(root);
  const file = path.join(root, 'active.json');
  if (!(await fs.lstat(file)).isFile()) throw new Error('工具清单无效');
  const pointer = JSON.parse(await fs.readFile(file, 'utf8'));
  if (!isReleaseId(pointer?.id)) throw new Error('工具清单无效');
  return pointer;
}

async function removeRelease(root, id) {
  if (!isReleaseId(id)) throw new Error('无法识别托管版本');
  const dir = path.join(root, id);
  try { await managedDirectory(dir); }
  catch (e) { if (e.code === 'ENOENT') return; throw e; }
  const files = Object.values(pair(dir));
  const entries = await fs.readdir(dir, { withFileTypes: true });
  if (entries.some(item => !item.isFile() || !files.includes(path.join(dir, item.name)))) {
    throw new Error('托管目录包含其他文件，已停止清理');
  }
  for (const file of files) await fs.rm(file, { force: true });
  await fs.rmdir(dir);
}

async function uninstall(root) {
  const { id } = await readPointer(root);
  await removeRelease(root, id);
  await fs.writeFile(path.join(root, 'manual-only'), '', { flag: 'wx' }).catch(e => {
    if (e.code !== 'EEXIST') throw e;
  });
  await fs.unlink(path.join(root, 'active.json'));
}

async function readActive(root, signal) {
  const { id, hashes, release } = await readPointer(root);
  if (release !== build?.sha256) throw new Error('工具版本不匹配，请重装');
  await managedDirectory(path.join(root, id));
  const tools = pair(path.join(root, id));
  for (const name of names) {
    if (await digest(tools[name], signal) !== hashes[name]) throw new Error('工具校验失败，请重装');
  }
  return tools;
}

export async function install(root, parent, { archive, progress, report, request, idleMs, mirror } = {}) {
  if (!build) throw new Error('当前系统请使用本机工具');
  const signal = AbortSignal.any([parent, AbortSignal.timeout(2 * 60 * 60_000)]);
  await fs.mkdir(root, { recursive: true });
  root = path.resolve(root);
  await managedDirectory(root);
  const tmp = await fs.mkdtemp(path.join(root, '.install-'));
  const id = randomUUID();
  const dest = path.join(root, id);
  let committed = false;
  try {
    const file = path.join(tmp, 'package');
    if (archive) await copyArchive(createReadStream(archive), file, build, signal, progress);
    else await download(file, build, signal, { request, idleMs, mirror, progress, report });
    report?.('校验安装包');
    await verifyArchive(file, build, signal);
    report?.('解压工具');
    const prefix = path.basename(build.url).replace(/\.(zip|tar\.xz)$/, '') + '/bin/';
    const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar';
    await exec(tar, ['-xf', file, ...names.map(name => prefix + name + suffix)],
      { ...options, cwd: tmp, timeout: 120000, signal });
    await fs.rename(path.join(tmp, prefix), dest);
    const tools = pair(dest);
    const hashes = {};
    for (const name of names) {
      hashes[name] = await digest(tools[name], signal);
      await fs.chmod(tools[name], 0o755);
    }
    report?.('验证音视频功能');
    const version = await checkPair(tools, signal);
    const pointer = path.join(root, 'active.json');
    const old = await fs.readFile(pointer, 'utf8').then(JSON.parse).catch(() => null);
    const next = path.join(tmp, 'active.json');
    await fs.writeFile(next, JSON.stringify({ id, hashes, release: build.sha256 }));
    signal.throwIfAborted();
    await fs.rename(next, pointer);
    committed = true;
    await fs.unlink(path.join(root, 'manual-only')).catch(() => {});
    if (old?.id !== id && isReleaseId(old?.id)) await removeRelease(root, old.id).catch(() => {});
    return { tools, version, source: '插件托管' };
  } finally {
    if (!committed) await fs.rm(dest, { recursive: true, force: true });
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

async function systemPair() {
  const tools = {};
  for (const name of names) {
    const env = process.env[name.toUpperCase() + '_PATH'];
    if (env && path.isAbsolute(env)) { tools[name] = env; continue; }
    for (const dir of (process.env.PATH || '').split(path.delimiter).filter(d => path.isAbsolute(d))) {
      const file = pair(dir)[name];
      if (await fs.stat(file).then(s => s.isFile(), () => false)) { tools[name] = file; break; }
    }
    if (!tools[name]) throw Object.assign(new Error('未找到 ' + name), { code: 'ENOENT' });
  }
  return tools;
}

export function createRuntime(directory, config, { check = checkPair, prepare = install, system = systemPair } = {}) {
  const root = path.join(directory, 'runtime');
  const controller = new AbortController();
  const { signal } = controller;
  const mode = ({ '自动选择': 'auto', '插件托管': 'managed', '系统环境': 'system', '指定路径': 'custom' })[config.mode] ?? config.mode ?? 'auto';
  let active, pending, phase = '待检测', error = '', action = '', transfer;
  let installed = false, received = 0;
  async function refreshInstalled() {
    installed = await readPointer(root).then(() => true, () => false);
  }
  async function detect() {
    const custom = config.toolPath?.trim();
    const candidates = [];
    if (mode === 'custom' || (mode === 'auto' && custom)) {
      candidates.push(['指定路径', async () => {
        if (!custom || !path.isAbsolute(custom)) throw new Error('请填写本机工具目录的绝对路径');
        if ((await fs.stat(custom)).isDirectory()) return pair(custom);
        if (path.basename(custom).toLowerCase() !== 'ffmpeg' + suffix) throw new Error('请指定 FFmpeg 工具目录');
        return pair(path.dirname(custom));
      }]);
    }
    if (mode === 'auto' || mode === 'managed') candidates.push(['插件托管', () => readActive(root, signal)]);
    if (mode === 'auto' || mode === 'system') candidates.push(['系统环境', system]);
    let reason;
    for (const [source, load] of candidates) {
      signal.throwIfAborted();
      try {
        const tools = await load();
        return { source, tools, version: await check(tools, signal) };
      } catch (e) { if (!reason || reason.code === 'ENOENT') reason = e; }
    }
    if (reason?.code === 'ENOENT') {
      if (!installed && !custom && canInstall) return null;
      throw new Error(installed && mode === 'managed' ? '托管工具缺失，请重装。' : '未找到工具，请检查所选目录或系统环境。');
    }
    throw reason ?? new Error('没有可用的工具');
  }
  const canInstall = !!build && ['managed', 'auto'].includes(mode);
  let startedAt, retries, lastIssue, mirror, result;
  async function run(requested) {
    await refreshInstalled();
    if (requested === 'uninstall') {
      phase = '卸载中';
      await uninstall(root);
      installed = false;
      active = null;
      result = '卸载成功';
      active = await detect();
      return;
    }
    if (requested !== 'install') {
      try { active = await detect(); }
      catch (e) { active = null; throw e; }
      if (active || requested !== 'startup' || !canInstall || config.autoDownload !== true) return;
      if (await fs.stat(path.join(root, 'manual-only')).then(() => true, () => false)) return;
    }
    signal.throwIfAborted();
    if (!canInstall) throw new Error('当前模式或系统不支持托管安装');
    transfer ??= new AbortController();
    action = 'install';
    phase = '连接下载源';
    active = await prepare(root, AbortSignal.any([signal, transfer.signal]), {
      mirror,
      report: (stage, count, issue) => {
        phase = stage;
        if (count != null) retries = count;
        if (issue) lastIssue = issue;
      },
      progress: size => {
        received = size;
        phase = '下载中';
      },
    });
    installed = true;
    result = '安装成功';
  }
  function start(requested = 'detect', useMirror = false) {
    if (pending) return pending;
    signal.throwIfAborted();
    action = requested;
    if (action === 'install') transfer = new AbortController();
    startedAt = Date.now();
    retries = 0;
    mirror = action === 'install' && useMirror === true;
    result = lastIssue = '';
    phase = action === 'install' ? '准备安装' : '检测中';
    error = '';
    received = 0;
    pending = run(requested).catch(async e => {
      if (requested === 'uninstall') {
        await refreshInstalled();
        active = await detect().catch(() => null);
      }
      result = action === 'install' ? '安装失败' : action === 'uninstall' ? '卸载失败' : '检测失败';
      if (transfer?.signal.aborted) result = error = '已取消安装';
      else if (e.code === 'ENOSPC') error = '磁盘空间不足，请释放空间后重试。';
      else if (e.name === 'AbortError' || e.name === 'TimeoutError') error = '安装超时，请重试或离线安装。';
      else error = String(e.message).slice(0, 280);
    }).finally(() => {
      pending = null;
      transfer = null;
      action = '';
      phase = active ? '可用' : installed || !canInstall ? '不可用' : '未安装';
    });
    return pending;
  }
  return {
    start,
    cancel() { transfer?.abort(); },
    tools: () => action === 'uninstall' ? null : active?.tools,
    status: () => ({ platform, mode, phase, action, received, installed,
      startedAt, elapsedMs: pending ? Date.now() - startedAt : 0, retries, lastIssue, mirror, result, busy: !!pending, error, canInstall, size: build?.size,
      source: active?.source, version: active?.version, ready: !!active && action !== 'uninstall' }),
    async dispose() { controller.abort(); await pending; active = null; },
  };
}
