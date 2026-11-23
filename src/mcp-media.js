// 媒体工件的 MCP stdio server（由 DSH 的 MCP 客户端 spawn）。
//
// 四个只碰工件的工具：
//   media_inspect —— 看一个工件的元数据（类型、字节、来源、派生件）
//   media_read    —— 读回字节（文本直接给字，图片给 base64）
//   media_save    —— 把工件写进当前会话工作区的 outbox/
//   media_send    —— 用中立段把工作区里的文件发出去（与文本走同一条出站出口）
//
// 授权与落盘都在 bridge：本进程只转发请求，不读 state/media，也不自己拼路径。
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

async function call(token, method, route, payload) {
  if (!token) throw new Error('缺少会话令牌：请把唤醒提示里的【会话令牌】作为 token 参数传入');
  const res = await fetch(`${bridgeBase()}${route}`, {
    method,
    headers: {
      'content-type': 'application/json',
      'x-agent-token': token,
      'x-agent-call': '1',
    },
    body: method === 'GET' ? undefined : JSON.stringify(payload ?? {}),
    signal: AbortSignal.timeout(30000),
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
  '查看一个媒体工件的元数据：类型、mime、字节数、来源消息、已有派生件。需要会话令牌。',
  {
    token: z.string().describe('当前会话令牌（唤醒提示中的【会话令牌】）'),
    id: z.string().describe('工件 id（m_ 开头，来自提示里的工件标记）'),
  },
  async ({ token, id }) => textResult(await call(token, 'GET', `/api/media/info?id=${encodeURIComponent(id)}`))
);

server.tool(
  'media_read',
  '读回媒体工件的字节：文本类给 text，图片/音视频给 base64。可以用 name 指定派生件（如 transcript.txt、frame-01.jpg）。需要会话令牌。',
  {
    token: z.string().describe('当前会话令牌'),
    id: z.string().describe('工件 id'),
    name: z.string().optional().describe('派生件文件名；省略时读原始工件'),
  },
  async ({ token, id, name }) => {
    const query = new URLSearchParams({ id });
    if (name) query.set('name', name);
    return textResult(await call(token, 'GET', `/api/media/read?${query.toString()}`));
  }
);

server.tool(
  'media_save',
  '把一个工件保存到当前会话工作区的 outbox/ 目录，返回可在外发时引用的路径。需要会话令牌。',
  {
    token: z.string().describe('当前会话令牌'),
    id: z.string().describe('工件 id'),
    name: z.string().optional().describe('保存成什么文件名；省略时沿用工件原名'),
  },
  async ({ token, id, name }) => textResult(await call(token, 'POST', '/api/media/save', { id, name }))
);

server.tool(
  'media_send',
  '用中立段发消息：text / image / voice / video / file / sticker。'
    + '本地路径可以是绝对路径，也可以是相对当前会话工作区根的路径（如 outbox/图.png）；'
    + '图片与贴纸会自动内联，不依赖网关能否读本机文件；file / video 建议带 name。'
    + '需要会话令牌。',
  {
    token: z.string().describe('当前会话令牌'),
    segments: z.array(z.record(z.string(), z.unknown())).describe('消息段数组，例如 [{type:"image",data:{file:"outbox/图.png"}}] 或 [{type:"file",data:{file:"D:\\\\tmp\\\\报告.pdf",name:"报告.pdf"}}]'),
    replyToMessageId: z.union([z.string(), z.number()]).optional().describe('要引用的消息 id'),
    atUserId: z.string().optional().describe('要 @ 的群成员 QQ 号（仅群聊）'),
  },
  async ({ token, segments, replyToMessageId, atUserId }) => textResult(await call(token, 'POST', '/api/media/send', { segments, replyToMessageId, atUserId }))
);

await server.connect(new StdioServerTransport());
