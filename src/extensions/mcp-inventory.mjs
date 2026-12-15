// MCP 清单（扩展平台 P1）：不再手写工具名，直接按 DSH 的用法启动 server、
// 走完 initialize → tools/list 后关闭。结果缓存，刷新按钮可强制重扫。
//
// 约束：
// - 只允许清单里的仓库内置 server，路径固定在 ROOT 下，不接收外部路径；
// - 单个 server 连不上/超时只影响自己，返回 error 状态，不拖垮整页；
// - stdio 子进程用当前 node 启动，env 只继承当前进程；
// - 关闭 client 有超时兜底，避免异常 server 把控制台请求挂住。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function activeUserPlatformId() {
  const file = path.join(ROOT, 'config.json');
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return String(raw?.platforms?.active?.user ?? '').trim();
  } catch {
    return '';
  }
}

/**
 * 桥接仓库自带的 stdio MCP server：一个是核心，一个是当前用户平台。
 * 工具清单不写在这里——由 tools/list 实测，写死就等于又一份会漂移的清单。
 */
export function builtinMcpServers() {
  const platformId = activeUserPlatformId();
  return [
    {
      id: 'bridge',
      name: 'bridge',
      file: 'src/mcp/bridge.mjs',
      note: '核心工具：只读联网、媒体工件、扩展 Hub；与平台无关',
    },
    {
      id: 'platform',
      name: platformId,
      file: 'src/mcp/platform.mjs',
      note: `${platformId || '当前平台'} 的动作工具：一个动作组一个工具`,
    },
  ].filter((server) => server.name);
}

function timeout(promise, ms, label) {
  let timer = null;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 超时（${ms}ms）`)), ms);
  });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

/**
 * @param {object} opts
 * @param {string} opts.root 仓库根目录
 * @param {Array<object>} [opts.servers] 只允许这些 server（测试可注入假清单）
 * @param {number} [opts.ttlMs] 缓存时长，默认 5 分钟
 * @param {number} [opts.timeoutMs] 单次连接/列工具超时，默认 15s
 * @param {() => number} [opts.now]
 * @param {object} [opts.log]
 * @param {(server: object) => Promise<object>} [opts.readServer] 测试注入；默认真实 stdio
 */
export function createMcpInventory({
  root,
  servers = builtinMcpServers(),
  ttlMs = 5 * 60_000,
  timeoutMs = 15_000,
  now = Date.now,
  log = () => {},
  readServer = null,
} = {}) {
  if (!root) throw new Error('createMcpInventory 需要 root');
  const list = servers.map((server) => ({ ...server }));
  let cache = null; // { at, servers }
  let inflight = null;

  async function readViaStdio(server) {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(root, server.file)],
      cwd: root,
      env: process.env,
    });
    const client = new Client({ name: 'qq-bridge-extension-catalog', version: '0.2.0' });
    try {
      await timeout(client.connect(transport), timeoutMs, `${server.name} initialize`);
      const result = await timeout(client.listTools(), timeoutMs, `${server.name} tools/list`);
      const tools = (result?.tools ?? []).map((tool) => ({
        name: String(tool?.name ?? ''),
        description: String(tool?.description ?? ''),
      })).filter((tool) => tool.name);
      return { ...server, status: 'online', toolCount: tools.length, tools };
    } catch (error) {
      const message = String(error?.message ?? error);
      log(`[extensions] ${server.name} tools/list 失败：${message}`);
      return { ...server, status: 'error', toolCount: 0, tools: [], error: message };
    } finally {
      try { await timeout(client.close(), 3_000, `${server.name} close`); } catch {}
    }
  }

  const read = readServer ?? readViaStdio;

  async function scan() {
    const results = await Promise.all(list.map(async (server) => {
      try {
        const row = await read(server);
        return {
          ...server,
          ...row,
          toolCount: Number(row?.toolCount) || 0,
          tools: Array.isArray(row?.tools) ? row.tools : [],
          status: row?.status === 'error' ? 'error' : 'online',
        };
      } catch (error) {
        const message = String(error?.message ?? error);
        log(`[extensions] ${server.name} 读取异常：${message}`);
        return { ...server, status: 'error', toolCount: 0, tools: [], error: message };
      }
    }));
    return results;
  }

  async function snapshot({ refresh = false, preview = false } = {}) {
    if (!refresh && !inflight && cache && now() - cache.at < ttlMs) return cache;
    // 首屏不等待 stdio 启动。后续普通请求与并发刷新共用一次扫描。
    if (preview && !refresh) {
      const servers = cache?.servers ?? list.map(server => ({ ...server, status: 'loading' }));
      return { pending: true, at: cache?.at ?? null, servers };
    }
    if (inflight) return inflight;
    inflight = scan()
      .then((rows) => {
        cache = { at: now(), servers: rows };
        return cache;
      })
      .finally(() => { inflight = null; });
    return inflight;
  }

  return { snapshot, invalidate: () => { cache = null; } };
}
