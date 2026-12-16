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
  await exec(tools.ffmpeg, ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=size=32x32',
    '-frames:v', '1', '-vf', 'scale=16:16', '-f', 'mjpeg', 'pipe:1'], { ...options, signal, encoding: 'buffer' });
  await exec(tools.ffmpeg, ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=0.1',
    '-af', 'volume=0.5', '-f', 'wav', 'pipe:1'], { ...options, signal, encoding: 'buffer' });
  return [...new Set(versions)].join(' / ');
}

async function digest(file, signal) {
  if (!(await fs.lstat(file)).isFile()) throw new Error('工具文件无效');
  const hash = createHash('sha256');
  for await (const part of createReadStream(file, { signal })) hash.update(part);
  return hash.digest('hex');
}

export async function verifyArchive(stream, file, spec, signal, progress) {
  const hash = createHash('sha256');
  let size = 0;
  await pipeline(stream, async function* (chunks) {
    for await (const part of chunks) {
      size += part.length;
      if (size > spec.size) throw new Error('安装包超过预期大小');
      progress?.(Math.floor(size * 100 / spec.size));
      hash.update(part);
      yield part;
    }
  }, createWriteStream(file, { flags: 'wx' }), { signal });
  if (size !== spec.size || hash.digest('hex') !== spec.sha256) throw new Error('安装包校验失败，请重新准备');
}

async function readActive(root, signal) {
  const { id, hashes, release } = JSON.parse(await fs.readFile(path.join(root, 'active.json'), 'utf8'));
  if (!/^[a-f0-9-]{36}$/.test(id) || release !== build?.sha256) throw new Error('工具版本不匹配');
  const tools = pair(path.join(root, id));
  for (const name of names) {
    if (await digest(tools[name], signal) !== hashes[name]) throw new Error('工具校验失败，请修复');
  }
  return tools;
}

export async function install(root, parent, { archive, request = fetch, progress } = {}) {
  if (!build) throw new Error('当前系统请使用本机工具');
  const signal = AbortSignal.any([parent, AbortSignal.timeout(15 * 60_000)]);
  await fs.mkdir(root, { recursive: true });
  root = path.resolve(root);
  const tmp = await fs.mkdtemp(path.join(root, '.install-'));
  const id = randomUUID();
  const dest = path.join(root, id);
  let committed = false;
  try {
    const file = path.join(tmp, 'package');
    let stream;
    if (archive) stream = createReadStream(archive);
    else {
      const response = await request(build.url, { signal });
      if (!response.ok) throw new Error('下载失败 HTTP ' + response.status);
      stream = response.body;
    }
    await verifyArchive(stream, file, build, signal, progress);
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
    const version = await checkPair(tools, signal);
    const pointer = path.join(root, 'active.json');
    const old = await fs.readFile(pointer, 'utf8').then(JSON.parse).catch(() => null);
    const next = path.join(tmp, 'active.json');
    await fs.writeFile(next, JSON.stringify({ id, hashes, release: build.sha256 }));
    signal.throwIfAborted();
    await fs.rename(next, pointer);
    committed = true;
    if (old?.id !== id && /^[a-f0-9-]{36}$/.test(old?.id)) {
      for (const name of Object.values(pair(path.join(root, old.id)))) await fs.unlink(name).catch(() => {});
      await fs.rmdir(path.join(root, old.id)).catch(() => {});
    }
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
    if (!tools[name]) throw new Error('未找到 ' + name);
  }
  return tools;
}

export function createRuntime(directory, config, { check = checkPair, prepare = install, system = systemPair } = {}) {
  const root = path.join(directory, 'runtime');
  const controller = new AbortController();
  const { signal } = controller;
  const mode = ({ '自动选择': 'auto', '插件托管': 'managed', '系统环境': 'system', '指定路径': 'custom' })[config.mode] ?? config.mode ?? 'auto';
  let active, pending, phase = '待检测', error = '';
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
    if (reason?.code === 'ENOENT') throw new Error('未找到工具，请检查所选目录或准备托管工具');
    throw reason ?? new Error('没有可用的工具');
  }
  const canInstall = !!build && ['managed', 'auto'].includes(mode);
  function start(action = 'detect') {
    if (pending) return pending;
    signal.throwIfAborted();
    phase = '检测中';
    error = '';
    pending = (async () => {
      if (action !== 'install') {
        try { active = await detect(); return; }
        catch (e) {
          active = null;
          if (action !== 'startup' || !canInstall || config.autoDownload === false) throw e;
        }
      }
      signal.throwIfAborted();
      if (!canInstall) throw new Error('当前模式或系统不支持托管安装');
      phase = '准备中';
      active = await prepare(root, signal, {
        progress: percent => { phase = percent < 100 ? '下载中 ' + percent + '%' : '校验与自检中'; },
      });
    })().catch(e => {
      error = e.message === 'fetch failed' || e.message === 'terminated'
        ? '工具包下载中断，请检查网络后重试，也可使用本机工具。' : String(e.message).slice(0, 280);
    }).finally(() => {
      pending = null;
      phase = active ? '可用' : '不可用';
    });
    return pending;
  }
  return {
    start,
    tools: () => active?.tools,
    status: () => ({ platform, mode, phase, busy: !!pending, error, canInstall, size: build?.size,
      source: active?.source, version: active?.version, ready: !!active }),
    async dispose() { controller.abort(); await pending; active = null; },
  };
}
