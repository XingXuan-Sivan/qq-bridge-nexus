// 媒体工件的 MCP stdio server（由 DSH 的 MCP 客户端 spawn）。
//
// 三个只碰工件的工具：
//   media_inspect —— 看一个工件的元数据（类型、字节、来源、派生件）
//   media_read    —— 读回字节（文本直接给字，图片给 base64）
//   media_save    —— 把工件写进指定会话工作区的 outbox/
//
// 发媒体不走这里：一律用 say 的 media 参数（句柄先回、上传在后台）。
//
// 授权与落盘都在 bridge：本进程只转发请求，不读 state/media，也不自己拼路径。
// 控制台令牌由本进程自己从 config.json / state/console-token 读取，模型不接触凭据；
// 需要定位会话的操作用 conversation 参数（会话 key），与 inbox_snapshot 返回的 key 同名。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { productVersion } from './lib/pkg-version.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function loadConfig() {
  try {
    let text = fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return {};
  }
}

function bridgeBase() {
  const port = Number(loadConfig().consolePort) || 3111;
  return `http://127.0.0.1:${port}`;
}

/**
 * 控制台令牌：由本进程自己从 config.json / state/console-token 读取，模型不接触任何凭据。
 * 每次请求都重读，避免用户改了令牌后仍用启动时缓存的旧值。取值优先级与桥接的校验口径一致：
 * config.json 的 consoleToken（16~128 位、只允许 [A-Za-z0-9_-]），否则 state/console-token。
 */
function readConsoleToken() {
  try {
    const configured = String(loadConfig().consoleToken ?? '').trim();
    if (/^[A-Za-z0-9_-]{16,128}$/.test(configured)) return configured;
  } catch {}
  try {
    return fs.readFileSync(path.join(ROOT, 'state', 'console-token'), 'utf8').trim();
  } catch {
    return '';
  }
}

async function call(method, route, payload) {
  const token = readConsoleToken();
  if (!token) throw new Error('桥接控制台令牌不可用：检查 config.json 的 consoleToken 或 state/console-token');
  const res = await fetch(`${bridgeBase()}${route}`, {
    method,
    headers: {
      'content-type': 'application/json',
      'x-console-token': token,
    },
    body: method === 'GET' ? undefined : JSON.stringify(payload ?? {}),
    // 不设全局超时：媒体上传已经后台化，这里只剩快速查询；固定 30s 只会把慢盘误判成失败。
  });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = { ok: false, error: text.slice(0, 500) }; }
  if (!res.ok || body?.ok === false) {
    const error = new Error(body?.error ?? `媒体请求失败（HTTP ${res.status}）`);
    error.code = body?.code;
    throw error;
  }
  return body;
}

function textResult(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

const server = new McpServer({ name: 'bridge-media', version: productVersion() });

server.tool(
  'media_inspect',
  '查看一份媒体的元数据：类型、mime、字节数、来源消息、已有派生件。传工件 id 或提示里给出的本地路径之一。',
  {
    id: z.string().optional().describe('工件 id（m_ 开头，来自提示里的工件标记）'),
    path: z.string().optional().describe('提示里给出的本地路径（绝对路径，须在工件库/平台目录/会话工作区内）'),
    conversation: z.string().optional().describe('会话 key；按路径查工作区内的文件时传，用于确定工作区根'),
  },
  async ({ id, path: filePath, conversation }) => {
    if (!id && !filePath) throw new Error('需要 id 或 path');
    const query = new URLSearchParams();
    if (id) query.set('id', id);
    if (filePath) query.set('path', filePath);
    if (conversation) query.set('conversation', conversation);
    return textResult(await call('GET', `/api/media/info?${query.toString()}`));
  }
);

server.tool(
  'media_read',
  '读回媒体的字节：文本类给 text，图片/音视频给 base64。传工件 id 或本地路径之一；可以用 name 指定派生件（如 transcript.txt、frame-01.jpg）。',
  {
    id: z.string().optional().describe('工件 id'),
    path: z.string().optional().describe('本地路径（绝对路径，须在允许范围内）'),
    name: z.string().optional().describe('派生件文件名；省略时读原始工件'),
    conversation: z.string().optional().describe('会话 key；按路径读工作区内的文件时传'),
  },
  async ({ id, path: filePath, name, conversation }) => {
    if (!id && !filePath) throw new Error('需要 id 或 path');
    const query = new URLSearchParams();
    if (id) query.set('id', id);
    if (filePath) query.set('path', filePath);
    if (name) query.set('name', name);
    if (conversation) query.set('conversation', conversation);
    return textResult(await call('GET', `/api/media/read?${query.toString()}`));
  }
);

server.tool(
  'media_save',
  '把一个工件保存到指定会话工作区的 outbox/ 目录，返回可在外发时引用的路径。',
  {
    id: z.string().describe('工件 id'),
    name: z.string().optional().describe('保存成什么文件名；省略时沿用工件原名'),
    conversation: z.string().describe('会话 key，形如 qq:group:123456；与唤醒提示里的会话 key 一致'),
  },
  async ({ id, name, conversation }) => textResult(await call('POST', '/api/media/save', { id, name, conversation }))
);

await server.connect(new StdioServerTransport());
