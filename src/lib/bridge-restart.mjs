import { fork } from 'node:child_process';

// 明确的重启请求与异常退出分开，避免消耗守护器的崩溃重试次数。
export const RESTART_EXIT = 75;

export function restartMode({ parent, lock, settings, supervisor }) {
  if (supervisor === 'control' || supervisor === 'batch') return 'managed';
  if (parent && lock?.pid === parent) return settings && settings.autoRestartBridge !== false ? 'managed' : null;
  return 'standalone';
}

// 独立进程先装载新入口。它在接管单实例锁之前必须等旧进程完成收尾。
// 不传递用户请求中的路径、命令行或环境变量。
export function prepareSuccessor(entry, cwd, args = []) {
  return new Promise((resolve, reject) => {
    const child = fork(entry, args, {
      cwd, detached: true, windowsHide: true, stdio: 'ignore', execArgv: [],
      env: { ...process.env, NEXUS_HANDOVER: '1' },
    });
    const timeout = setTimeout(() => {
      child.kill();
      fail(new Error('新桥接启动超时'));
    }, 15000);
    function fail(error) {
      clearTimeout(timeout);
      reject(error);
    }
    child.once('error', fail);
    child.once('exit', () => fail(new Error('新桥接未能启动')));
    child.once('message', message => {
      if (message !== 'bridge-ready') return;
      clearTimeout(timeout);
      resolve(child);
    });
  });
}

export async function waitForPredecessor() {
  if (process.env.NEXUS_HANDOVER !== '1' || !process.send) return;
  delete process.env.NEXUS_HANDOVER;
  await new Promise((resolve, reject) => {
    const resume = message => {
      if (message !== 'bridge-resume') return;
      process.off('message',resume);
      process.off('disconnect',resolve);
      resolve();
    };
    process.on('message',resume);
    process.once('disconnect', resolve);
    process.send('bridge-ready', error => { if (error) reject(error); });
  });
  // Windows 的 IPC 关闭和端口释放之间可能有短暂间隔。
  await new Promise(resolve => setTimeout(resolve, 300));
}
