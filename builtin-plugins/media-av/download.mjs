import { open } from 'node:fs/promises';
import { addAbortSignal } from 'node:stream';

const blockSize = 2 * 1024 * 1024;
const parallel = 6;

function reason(error) {
  const code = error.cause?.code || error.code;
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return '域名解析失败';
  if (code === 'ECONNRESET' || code === 'UND_ERR_SOCKET') return '连接中断';
  if (code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'ETIMEDOUT') return '连接超时';
  if (error.message === 'fetch failed' || error.message === 'terminated') return '连接失败';
  return error.message;
}

// 同一安装任务内按区间续传。只在全部分段写完并通过整包校验后解包。
export async function download(file, spec, parent, {
  request = fetch, progress, report, idleMs = 30000, mirror = false,
} = {}) {
  const api = 'https://api.github.com/repos/FFmpeg-Builds/FFmpeg-Builds/releases/assets/' + spec.assetId;
  const sources = mirror ? ['https://gh-proxy.com/' + spec.url, 'https://ghfast.top/' + spec.url] : [api, spec.url];
  const stop = new AbortController();
  const signal = AbortSignal.any([parent, stop.signal]);
  const out = await open(file, 'wx');
  let direct, received = 0, next = 0, retries = 0;
  const workers = [];

  async function part(start, end, first) {
    let offset = start, failures = 0;
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      const before = offset;
      const url = direct || sources[attempt % sources.length];
      const host = new URL(url).hostname;
      const idle = new AbortController();
      const current = AbortSignal.any([signal, idle.signal]);
      let timer, writing = false, connected = false;
      const arm = ms => {
        clearTimeout(timer);
        timer = setTimeout(() => idle.abort(), ms);
      };
      try {
        if (first && !received) report?.('正在连接 ' + host, retries);
        arm(Math.min(idleMs, 12000));
        const headers = { Range: 'bytes=' + offset + '-' + end, Accept: 'application/octet-stream' };
        const res = await request(url, { signal: current, headers });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        if (res.status === 206) {
          const range = res.headers.get('content-range');
          if (range !== 'bytes ' + offset + '-' + end + '/' + spec.size) throw new Error('下载范围不匹配');
          // 只在本次任务内复用 GitHub 临时下载地址，避免每段都请求 API。
          if (!mirror && res.url && new URL(res.url).origin === 'https://release-assets.githubusercontent.com') direct = res.url;
          if (first && !workers.length) {
            for (let i = 1; i < parallel && next < spec.size; i++) workers.push(worker());
          }
        } else if (first && !received && !workers.length) {
          end = spec.size - 1;
          next = spec.size;
        } else throw new Error('下载源不支持续传');
        connected = true;
        arm(idleMs);
        const stream = addAbortSignal(current, res.body);
        for await (const chunk of stream) {
          current.throwIfAborted();
          if (offset + chunk.length > end + 1) throw new Error('下载内容超出分段范围');
          writing = true;
          let pos = 0;
          while (pos < chunk.length) {
            const { bytesWritten } = await out.write(chunk, pos, chunk.length - pos, offset + pos);
            if (!bytesWritten) throw new Error('无法写入工具包');
            pos += bytesWritten;
          }
          writing = false;
          offset += chunk.length;
          received += chunk.length;
          progress?.(received, spec.size);
          arm(idleMs);
        }
        if (offset !== end + 1) throw new Error('连接提前结束');
        return;
      } catch (e) {
        signal.throwIfAborted();
        if (writing) throw e;
        if (offset === end + 1) return;
        const message = idle.signal.aborted ? (connected ? '长时间没有进展' : '连接超时') : reason(e);
        failures = offset > before ? 0 : failures + 1;
        if (failures >= (received ? 5 : 3) || attempt >= 12) throw new Error(host + ' ' + message + '，重试后仍未完成下载。');
        if (direct === url && (failures >= 2 || e.message === 'HTTP 403')) direct = null;
        report?.(received ? '正在续传' : '正在重试', ++retries, host + ' ' + message);
      } finally {
        clearTimeout(timer);
        idle.abort();
      }
    }
  }

  async function worker() {
    try {
      while (next < spec.size) {
        const start = next;
        next = Math.min(start + blockSize, spec.size);
        await part(start, next - 1, start === 0);
      }
    } catch (e) { stop.abort(e); }
  }

  try {
    await worker();
    await Promise.all(workers);
    signal.throwIfAborted();
    if (received !== spec.size) throw new Error('下载大小不匹配');
  } finally {
    await out.close();
  }
}
