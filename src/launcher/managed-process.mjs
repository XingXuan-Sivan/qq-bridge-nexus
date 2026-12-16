import { collectProcess } from '../observability/log-channel.mjs';
import { spawn, execFile } from 'node:child_process';
import path from 'node:path';

/** Windows 上按进程树强制结束（cmd.exe → node.exe 两层，只杀外层会留下孤儿进程）。 */
export function killTree(pid) {
  return new Promise((resolve) => {
    if (!pid) return resolve(false);
    if (process.platform === 'win32') {
      const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
      execFile(taskkill, ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, (err) => resolve(!err));
    } else {
      try { process.kill(-pid, 'SIGTERM'); } catch { try { process.kill(pid, 'SIGTERM'); } catch {} }
      resolve(true);
    }
  });
}

/**
 * @param {object} o
 * @param {string} o.name           'bridge' | 'snowluma'
 * @param {() => {command:string,args:string[],cwd:string,env?:object}|{error:string}} o.resolveLaunch  每次启动时重新计算（路径可能变）
 * @param {object} o.store  日志分区
 * @param {Function} o.lifecycle  托管动作
 * @param {(exit:{code:number|null,signal:string|null})=>boolean} [o.shouldRestart]  返回 true 才自动重启
 * @param {() => Promise<boolean>} [o.gracefulStop]  优雅停止（返回 true 表示已请求退出）
 * @param {number} [o.requestedRestartCode] 显式重启的退出码，不计入异常重试
 * @param {() => number} [o.now]
 */
export function createManagedProcess({ name, resolveLaunch, store, lifecycle = () => {}, bridgeChannel = false, shouldRestart = () => false, requestedRestartCode, gracefulStop = null, now = Date.now }) {
  let child = null;
  let recording;
  const source = name === 'bridge' ? 'nexus' : name;
  let startedAt = 0;
  let lastExit = null; // { code, signal, at }
  let restarts = 0;
  let stopping = false;
  let autoRestart = true;
  let restartTimer = null;
  function note(text) {
    lifecycle(text, { serviceId:source, runId:recording?.run.state.runId });
  }

  function start() {
    if (child) return { ok: false, error: `${name} 已在运行（PID ${child.pid}）` };
    const launch = resolveLaunch();
    if (launch?.error) { note(`无法启动：${launch.error}`); return { ok: false, error: launch.error }; }
    stopping = false;
    let proc;
    try {
      proc = spawn(launch.command, launch.args, {
        cwd: launch.cwd,
        env: { ...process.env, ...(launch.env ?? {}) },
        stdio: bridgeChannel ? ['ignore','pipe','pipe','ipc'] : ['ignore','pipe','pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      });
    } catch (error) {
      note(`启动失败：${error?.message ?? error}`);
      return { ok: false, error: String(error?.message ?? error) };
    }
    child = proc;
    startedAt = now();
    recording = collectProcess(proc,store,source,{bridge:bridgeChannel});
    note(`已启动（PID ${proc.pid}）`);
    proc.on('error', (error) => note(`进程错误：${error?.message ?? error}`));
    proc.on('close', async (code, signal) => {
      await recording.closed;
      child = null;
      lastExit = { code, signal, at: now() };
      note(`已退出（退出码 ${code ?? '无'}${signal ? `，信号 ${signal}` : ''}）`);
      if (!stopping && Number.isInteger(requestedRestartCode) && code === requestedRestartCode) {
        note('收到重启请求，正在重新启动');
        start();
      } else if (!stopping && autoRestart && shouldRestart({ code, signal })) {
        restarts += 1;
        const delay = Math.min(60_000, 5_000 * Math.min(6, restarts));
        note(`${Math.round(delay / 1000)} 秒后自动重启（第 ${restarts} 次）`);
        restartTimer = setTimeout(() => { restartTimer = null; start(); }, delay);
        restartTimer.unref?.();
      }
    });
    return { ok: true, pid: proc.pid };
  }

  async function stop({ timeoutMs = 8000 } = {}) {
    if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
    if (!child) return { ok: true, already: true };
    stopping = true;
    const proc = child;
    const exited = recording.closed.then(() => true);
    if (gracefulStop) {
      note('请求优雅退出…');
      let asked = false;
      try { asked = await gracefulStop(); } catch {}
      if (asked) {
        const done = await Promise.race([exited, new Promise((r) => setTimeout(() => r(false), timeoutMs))]);
        if (done) return { ok: true, graceful: true };
        note('优雅退出超时，改为强制结束');
      }
    }
    if (proc.exitCode === null && proc.signalCode === null && !await killTree(proc.pid)) {
      note('无法终止进程树，尝试停止直接托管的进程');
      proc.kill();
    }
    const done = await Promise.race([exited, new Promise((r) => setTimeout(() => r(false), 5000))]);
    return { ok: done, graceful: false };
  }

  function snapshot() {
    return {
      name,
      running: !!child,
      pid: child?.pid ?? null,
      startedAt: child ? startedAt : null,
      uptimeMs: child ? now() - startedAt : 0,
      lastExit,
      restarts,
      autoRestart,
      restartPending: !!restartTimer,
    };
  }

  return {
    start,
    stop,
    note,
    snapshot,
    setAutoRestart(v) { autoRestart = !!v; if (!v && restartTimer) { clearTimeout(restartTimer); restartTimer = null; } },
    resetRestarts() { restarts = 0; },
    get running() { return !!child; },
  };
}
