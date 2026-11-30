// 活体测试的环境探测：缺什么就返回一句人话，调用方据此把整个用例标成 skip，
// 而不是让 `node --test` 把「本机没开这个服务」记成失败。
import net from 'node:net';
import http from 'node:http';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

/** 端口连得上 → null；连不上 → 一句跳过原因。 */
export function skipUnlessPort(name, port, { host = '127.0.0.1', timeoutMs = 1500 } = {}) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    let settled = false;
    const settle = (reason) => {
      if (settled) return;
      settled = true;
      socket.removeAllListeners();
      socket.destroy();
      resolve(reason);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => settle(null));
    socket.once('timeout', () => settle(`需要 ${host}:${port} 上的${name}（连接超时）`));
    socket.once('error', (error) => settle(`需要 ${host}:${port} 上的${name}（${error.code || error.message}）`));
  });
}

/**
 * OneBot 网关可握手 → null；否则给一句跳过原因。
 * 令牌被拒不算「服务不在」，但同样跑不下去，所以把状态码写进原因里，避免看着像环境正常。
 */
export function skipUnlessOneBot(name, url, accessToken, { timeoutMs = 2500 } = {}) {
  return new Promise((resolve) => {
    const target = new URL(url);
    const port = Number(target.port || (target.protocol === 'wss:' ? 443 : 80));
    const search = accessToken
      ? `${target.search ? '&' : '?'}access_token=${encodeURIComponent(accessToken)}`
      : '';
    const request = http.request({
      host: target.hostname,
      port,
      path: `${target.pathname || '/'}${search}`,
      timeout: timeoutMs,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
      },
    });
    let settled = false;
    const settle = (reason) => {
      if (settled) return;
      settled = true;
      request.destroy();
      resolve(reason);
    };
    request.on('upgrade', () => settle(null));
    request.on('response', (response) => {
      response.resume();
      if (response.statusCode === 401 || response.statusCode === 403) {
        settle(`环境不可用：${target.hostname}:${port} 上的${name}拒绝当前 accessToken（HTTP ${response.statusCode}），去 config.json 的 userPlatform.accessToken 核对`);
        return;
      }
      settle(null);
    });
    request.on('timeout', () => settle(`需要 ${name}（${target.host}:${port} 接受连接但 ${timeoutMs}ms 内没应答握手，端口可能被别的进程占着）`));
    request.on('error', (error) => settle(`需要 ${name}（${error.code || error.message}）`));
    request.end();
  });
}

/** 找得到 Playwright → null；找不到 → 一句跳过原因。 */
export function skipUnlessPlaywright() {
  const require = createRequire(import.meta.url);
  for (const candidate of [process.env.PLAYWRIGHT_MODULE, 'playwright'].filter(Boolean)) {
    try {
      require(candidate);
      return null;
    } catch {}
  }
  return '需要 Playwright：npm install --no-save playwright，或用 PLAYWRIGHT_MODULE 指向它的目录';
}

/** 文件都在 → null；缺哪些 → 一句跳过原因。 */
export function skipUnlessFiles(root, rels, hint) {
  const missing = rels.filter((rel) => !existsSync(path.join(root, rel)));
  if (!missing.length) return null;
  return `需要${hint}：缺 ${missing.join('、')}`;
}
