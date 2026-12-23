// A single child per plugin data directory. No daemon, global Python install or fixed port.
import { spawn, execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';

const run = promisify(execFile);
const archive = fileURLToPath(new URL('./soulkit.pyz', import.meta.url));
const children = new Map();
const digest = value => createHash('sha256').update(value).digest('hex');
const win = process.platform === 'win32';

async function interpreter(root, signal) {
  const options = { cwd:root, windowsHide:true, signal, timeout:5000 };
  const marker = path.join(root, 'python-path');
  const choices = win ? ['python', 'python3'] : ['python3', 'python'];
  if (fs.existsSync(marker)) {
    const saved = fs.readFileSync(marker, 'utf8').trim();
    if (saved.startsWith(path.join(root, 'python') + path.sep) && fs.existsSync(saved)) choices.unshift(saved);
  }
  for (const command of choices) {
    try {
      const probe = await run(command, ['-I','-S','-X','utf8','-c',
        'import sys, zlib, ssl; assert sys.version_info >= (3,11); print(sys.executable)'], options);
      if (probe.stdout.trim()) return probe.stdout.trim();
    } catch { signal.throwIfAborted(); }
  }
  // Only on hosts without Python. The pinned wheel contains uv, which verifies its
  // managed Python distribution. Neither the installer nor Python changes PATH.
  const locks = JSON.parse(fs.readFileSync(new URL('./runtime-lock.json', import.meta.url), 'utf8'));
  const spec = locks[process.platform + '-' + process.arch];
  if (!spec) throw Error('当前系统需要 Python 3.11 或更高版本');
  const { extractZip } = await import('../../src/plugins/zip.mjs');
  const installer = path.join(root, 'installer-' + spec.sha256.slice(0, 12));
  const exe = path.join(installer, 'uv-0.10.12.data', 'scripts', win ? 'uv.exe' : 'uv');
  const response = await fetch(spec.url, { redirect:'error', signal:AbortSignal.any([signal,AbortSignal.timeout(90000)]) });
  if (!response.ok) throw Error('无法下载运行环境');
  const bytes = Buffer.from(await response.arrayBuffer());
  if (digest(bytes) !== spec.sha256) throw Error('运行环境校验失败');
  extractZip(bytes, installer, { maxBytes:128*1024*1024 });
  fs.chmodSync(exe, 0o700);
  const env = { ...process.env, UV_PYTHON_INSTALL_DIR:path.join(root,'python'), UV_CACHE_DIR:path.join(root,'cache'),
    UV_PYTHON_BIN_DIR:path.join(root,'bin') };
  const uv = args => run(exe, ['--no-config', 'python', ...args], { ...options, env, timeout:180000 });
  await uv(['install','3.12','--no-bin']);
  const { stdout } = await uv(['find','--managed-python','3.12']);
  const python = stdout.trim();
  if (!python.startsWith(env.UV_PYTHON_INSTALL_DIR + path.sep)) throw Error('运行环境路径无效');
  fs.writeFileSync(marker, python);
  return python;
}

function launch(root, grants, log, previous) {
  const control = new AbortController();
  let child, stopped = false, retry, failures = 0;
  const status = { message: '正在准备内置 Soulkit…', url: null };
  const start = async () => {
    try {
      await previous;
      if (stopped) return;
      const python = await interpreter(root, control.signal);
      if (stopped) return;
      const proc = child = spawn(python, ['-I','-S','-X','utf8','-u',archive],
        { cwd:root, windowsHide:true, stdio:['pipe','pipe','ignore'] });
      proc.stdin.on('error', () => {});
      const lines = createInterface({input:proc.stdout});
      const deadline = setTimeout(() => { if (!status.url) proc.kill(); }, 90000);
      deadline.unref();
      lines.once('line', line => {
        if (stopped || child !== proc) return;
        let info;
        try { info = JSON.parse(line); } catch { /* unexpected startup */ }
        if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(info?.url)) return proc.kill();
        clearTimeout(deadline);
        failures = 0;
        status.url = info.url;
        status.message = '';
      });
      proc.once('error', () => {});
      proc.once('close', () => {
        clearTimeout(deadline);
        lines.close();
        child = null;
        status.url = null;
        if (!stopped) schedule();
      });
    } catch {
      if (!stopped) schedule();
    }
  };
  function schedule() {
    failures++;
    status.message = '内置 Soulkit 启动失败，正在重试。请检查可用空间、网络或 Python 3.11+ 环境。';
    if (failures === 1) log(status.message);
    retry = setTimeout(start, Math.min(60000, 500 * 2 ** Math.min(failures,7)));
    retry.unref();
  }
  fs.mkdirSync(root, {recursive:true, mode:0o700});
  const temp = path.join(root, 'grants.tmp');
  fs.writeFileSync(temp, grants, {mode:0o600});
  fs.renameSync(temp, path.join(root, 'grants.json'));
  void start();
  let closed;
  return { status, grants, refs:0, stop() {
    if (stopped) return closed;
    stopped = true;
    status.url = null;
    control.abort();
    clearTimeout(retry);
    closed = child ? new Promise(resolve => child.once('close', resolve)) : previous;
    child?.stdin.end();
    return closed;
  } };
}

export function localService(ctx, enabled, frequency, conversation = false) {
  const saved = ctx.state.read('local-service');
  const secret = () => randomBytes(32).toString('hex');
  const keys = saved ? { ...saved } : { creator:secret(), token:secret() };
  keys.executor ??= secret();
  const credentials = [keys.token, keys.creator, keys.executor];
  if (!credentials.every(x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x))
      || new Set(credentials).size !== 3) throw Error('本地服务凭据不完整');
  if (!enabled) delete keys.generation;
  else if (!/^[a-f0-9]{32}$/.test(keys.generation)) keys.generation = randomBytes(16).toString('hex');
  if (!saved || saved.executor !== keys.executor || saved.generation !== keys.generation) {
    ctx.state.write('local-service',keys);
  }
  const [quiet_seconds,max_seconds,messages] = frequency === '及时' ? [30,120,8]
    : frequency === '节省' ? [60,300,12] : [45,180,8];
  const grants = {
    library_creators:[{token_sha256:digest(keys.creator), client_sha256:digest(keys.token), instance:'nexus-local'}],
    task_hosts:enabled ? [{token_sha256:digest(keys.executor), creator_sha256:digest(keys.creator),
      instance:'nexus-local', tasks:['extract','reflect','narrate','consolidate'], persona:true,
      generation:keys.generation, ...(conversation ? {protocol:'completion.v1'} : {})}] : [],
    batching:{quiet_seconds,max_seconds,messages,characters:3500},
  };
  return {keys,grants};
}

export function embedded(ctx, enabled, frequency, conversation = false) {
  const root = path.resolve(ctx.state.directory, 'service');
  const { keys, grants } = localService(ctx,enabled,frequency,conversation);
  const serialized = JSON.stringify(grants);
  let worker = children.get(root);
  // Nexus activates a replacement before disposing the previous generation.
  // Never hand out the old URL after the grants or batching policy change.
  if (worker?.grants !== serialized) {
    worker = launch(root, serialized, ctx.log, worker?.stop());
    children.set(root, worker);
  }
  worker.refs++;
  let closed = false;
  return { ...keys, status:worker.status, release() {
    if (closed) return;
    closed = true;
    if (--worker.refs === 0) {
      if (children.get(root) === worker) children.delete(root);
      worker.stop();
    }
  } };
}
