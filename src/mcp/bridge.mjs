// 核心 MCP server（stdio）。由 DSH 的 MCP 客户端 spawn。
//
// 这里只放**与具体聊天平台无关**的通用工具：联网（web_search / web_fetch）、媒体工件
// （media_inspect / media_read / media_save）、扩展 Hub（ext_list / ext_describe / ext_call）、
// 插件市场（plugin_market 只读浏览 / plugin_install 装与卸）。
// 平台相关的工具在 `src/mcp/platform.mjs`：server 按「一条生命周期 + 一份凭据」切，
// 不按功能分类——凭据能用在哪、进程活多久，才是一个 server 的边界。
//
// 本进程只做转发与只读校验：授权、连接、落盘都在 bridge，这里不读 state/media，也不自己拼路径。
// 插件市场是唯一有写动作的一组，且只用会话令牌发起：能装不能装由那次会话的权限与审批决定，
// 插件系统不另立一套权限。
// 凭据不经过模型：控制台令牌与 Hub 令牌由本进程自己从 config.json / state/ 读取；
// 模型只持有唤醒提示里给出的会话令牌，扩展调用也只用它。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { productVersion } from '../lib/pkg-version.mjs';
import { safeFetch } from '../safe-fetch.js';
import { webSearch } from '../web-search.js';
import { missingTokenError } from '../runtime/prompt-texts/notices/social.mjs';
import { TOKEN_FIELD_HINT } from '../runtime/prompt-texts/notices/identity.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// 仓库根：config.json / state/ 都在那一层。按模块自身位置算，不读 cwd，也不读 argv。
const ROOT = path.resolve(__dirname, '..', '..');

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

async function call(method, route, payload, agentToken = '') {
  // 带会话令牌就按「智能体调用」发：控制台的集中关卡据此把请求绑定到那个会话，再由端点
  // 自己的规则判定 —— 插件系统不另设权限层。不带令牌才是管理端全权。
  const headers = { 'content-type': 'application/json' };
  if (agentToken) {
    headers['x-agent-token'] = agentToken;
    headers['x-agent-call'] = '1';
  } else {
    const token = readConsoleToken();
    if (!token) throw new Error('桥接控制台令牌不可用：检查 config.json 的 consoleToken 或 state/console-token');
    headers['x-console-token'] = token;
  }
  const res = await fetch(`${bridgeBase()}${route}`, {
    method,
    headers,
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

function hubToken() {
  try {
    return fs.readFileSync(path.join(ROOT, 'state', 'extensions', 'hub-token'), 'utf8').trim();
  } catch {
    return '';
  }
}

async function hubRequest(action, token, payload) {
  if (!token) throw new Error(missingTokenError());
  const headers = {
    'content-type': 'application/json',
    'x-hub-token': hubToken(),
    'x-agent-token': token,
    'x-agent-call': '1',
  };
  const res = await fetch(`${bridgeBase()}/api/extensions/hub/${action}`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ token, ...payload }),
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = { ok: false, error: text.slice(0, 500) }; }
  if (!res.ok || body?.ok === false) {
    const error = new Error(body?.error ?? `Hub 请求失败（HTTP ${res.status}）`);
    error.code = body?.code;
    throw error;
  }
  return body;
}

function textResult(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

// 会话令牌字段只有这一处：说明文案来自 identity.mjs，工具 schema 不再各写一句。
const TOKEN_FIELD = z.string().describe(TOKEN_FIELD_HINT);

function sanitizeQuery(query) {
  return String(query ?? '')
    // 去掉 CQ 码（[CQ:xxx]）
    .replace(/\[CQ:[^\]]*\]/gi, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

const server = new McpServer({ name: 'bridge', version: productVersion() });

// ── 联网：只读，不暴露本地文件、命令执行、写操作 ──────────────────────────
// 搜索优先走 DSH 同一路 DeepSeek 联网搜索（同一端点/模型/服务端 web_search 工具，
// 凭据取 config/env/DSH 的 .credentials.yaml），不可用时回退 Bing（RSS 优先）：
// 搜索词不再一股脑发给搜索引擎的广告网络。
server.tool(
  'web_search',
  '只读联网搜索：优先使用与 DSH 相同的 DeepSeek 联网搜索（结果更准、不把群里的词发给搜索引擎广告网络），不可用时自动回退 Bing。返回标题/URL/摘要，不执行任何本地操作。适合查网络用语、梗、事实性问题和热点。',
  { query: z.string().describe('要搜索确认的网络用语/黑话/梗/事实性问题') },
  async ({ query }) => {
    const clean = sanitizeQuery(query);
    if (!clean) {
      return { content: [{ type: 'text', text: '查询词为空，已拒绝。' }], isError: true };
    }
    try {
      const result = await webSearch(clean, { root: ROOT });
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    } catch (error) {
      return {
        content: [{ type: 'text', text: `搜索失败：${error?.message ?? error}` }],
        isError: true,
      };
    }
  }
);

// 抓取的加固全在 safe-fetch.js：仅 http/https、禁止 URL 内嵌凭据、禁 localhost/.local/
// 私有 IP/环回/链路本地/CGNAT，域名先解析并校验全部结果，重定向逐跳复检，响应体按字节限量。
server.tool(
  'web_fetch',
  '只读抓取 HTTP(S) 网页正文，返回纯文本/HTML 前 50000 字符。禁止访问内网/本机地址，不执行任何本地操作。',
  { url: z.string().describe('要抓取的 http(s) URL') },
  async ({ url }) => {
    try {
      const result = await safeFetch(url);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    } catch (error) {
      return {
        content: [{ type: 'text', text: `抓取失败：${error?.message ?? error}` }],
        isError: true,
      };
    }
  }
);

// ── 媒体工件：只碰工件，发媒体不走这里 ────────────────────────────────────
// 发媒体一律用 say 的 media 参数（句柄先回、上传在后台），所以这里没有「发送」工具。
// 定位会话的操作用 conversation 参数（会话 key），与唤醒提示里的会话 key 同名。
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
    conversation: z.string().describe('会话 key，形如 <平台>:<类型>:<id>；与唤醒提示里的会话 key 一致'),
  },
  async ({ id, name, conversation }) => textResult(await call('POST', '/api/media/save', { id, name, conversation }))
);

// ── 扩展 Hub：只持 Hub 凭据，不拿控制台全权 ──────────────────────────────
// 真正的授权、连接和调用都在 bridge（读会话令牌 → 预设策略 → runtime）；
// 本进程不直接读 extensions/ 或 secrets。
server.tool(
  'ext_list',
  '列出当前会话可见的扩展（外部 MCP server 与技能）。需要把唤醒提示中的会话令牌作为 token 传入。',
  {
    token: TOKEN_FIELD,
    kind: z.enum(['all', 'mcp', 'skills']).optional().describe('只看某一类；默认全部'),
    query: z.string().optional().describe('按 id/名称/说明过滤'),
  },
  async ({ token, kind, query }) => textResult(await hubRequest('list', token, { kind, query }))
);

server.tool(
  'ext_describe',
  '查看一个外部 MCP server 的工具与参数 schema，或读取一个技能的正文。需要会话令牌。',
  {
    token: TOKEN_FIELD,
    server: z.string().optional().describe('外部 MCP server id'),
    tool: z.string().optional().describe('只看该 server 下的某个工具'),
    skill: z.string().optional().describe('技能 id；传了就返回 SKILL.md 正文'),
  },
  async ({ token, server: serverId, tool, skill }) => textResult(await hubRequest('describe', token, { server: serverId, tool, skill }))
);

server.tool(
  'ext_call',
  '调用一个已授权的外部 MCP 工具。参数必须符合 ext_describe 返回的 schema；需要会话令牌。',
  {
    token: TOKEN_FIELD,
    server: z.string().describe('外部 MCP server id'),
    tool: z.string().describe('工具名'),
    args: z.record(z.string(), z.unknown()).optional().describe('工具参数对象'),
  },
  async ({ token, server: serverId, tool, args }) => textResult(await hubRequest('call', token, { server: serverId, tool, args }))
);

// ── 插件市场：查询只读，安装与卸载要会话令牌 ─────────────────────────────
// `plugins.market.tools` 只决定「给不给这个工具」，不表示装得了或装不了：能装不能装由发起它的会话决定。
// 开关在模块加载时读一次：MCP server 由宿主按会话拉起，改完配置新会话即生效。
// 两个工具都走控制台已有的 HTTP 路由，鉴权、缓存、落盘与审计复用同一套实现。
const marketTools = (() => {
  const tools = loadConfig()?.plugins?.market?.tools ?? {};
  return { search: tools.search !== false, install: tools.install === true };
})();

const MARKET_BRIEF_FIELDS = ['name', 'title', 'description', 'author', 'version', 'category', 'tags', 'downloads', 'publishedAt'];
const MARKET_BRIEF_LIMIT = 20;

function marketBrief(entry) {
  const brief = {};
  for (const key of MARKET_BRIEF_FIELDS) {
    const value = entry?.[key];
    if (value !== undefined && value !== null) brief[key] = value;
  }
  return brief;
}

function marketQueryRoute(source) {
  return source ? `/api/plugins/market?${new URLSearchParams({ source }).toString()}` : '/api/plugins/market';
}

function marketHit(entry, keyword) {
  const tags = Array.isArray(entry?.tags) ? entry.tags.join(' ') : '';
  return `${entry?.name ?? ''} ${entry?.title ?? ''} ${entry?.description ?? ''} ${tags}`.toLowerCase().includes(keyword);
}

if (marketTools.search) {
  server.tool(
    'plugin_market',
    '查看插件市场：按关键词找插件、看一条插件的完整信息、或列出已配置的索引源。只读，不改动本地插件。',
    {
      action: z.enum(['search', 'detail', 'indexes']).describe('search 按关键词找插件；detail 看一条插件的完整信息；indexes 列出已配置的索引源并标出生效的那条'),
      query: z.string().optional().describe('search 的关键词，匹配插件名、标题、描述与标签'),
      source: z.string().optional().describe('索引源地址；省略时用配置里的默认源'),
      name: z.string().optional().describe('detail 要查看的插件名'),
    },
    async ({ action, query, source, name }) => {
      try {
        if (action === 'indexes') {
          const body = await call('GET', '/api/plugins');
          return textResult({ ok: true, indexes: body?.market?.indexes ?? [] });
        }
        if (action === 'detail') {
          if (!name) return { content: [{ type: 'text', text: '缺少 name：detail 需要插件名。' }], isError: true };
          const params = new URLSearchParams({ name });
          if (source) params.set('source', source);
          return textResult(await call('GET', `/api/plugins/market/detail?${params.toString()}`));
        }
        const body = await call('GET', marketQueryRoute(source));
        const entries = Array.isArray(body?.entries) ? body.entries : [];
        const keyword = String(query ?? '').trim().toLowerCase();
        const matched = keyword ? entries.filter((entry) => marketHit(entry, keyword)) : entries;
        const entries20 = matched.slice(0, MARKET_BRIEF_LIMIT).map(marketBrief);
        return textResult({
          ok: true,
          source: body?.source ?? '',
          total: matched.length,
          entries: entries20,
          truncated: matched.length > entries20.length,
        });
      } catch (error) {
        return { content: [{ type: 'text', text: `市场查询失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (marketTools.install) {
  server.tool(
    'plugin_install',
    '从插件市场安装插件或卸载已安装的插件（需要会话令牌：能否真的装由这次会话的权限决定）。安装完成后插件仍需启用才会生效。',
    {
      token: TOKEN_FIELD,
      action: z.enum(['install', 'uninstall']).describe('install 装一个插件；uninstall 卸掉一个已安装插件'),
      url: z.string().optional().describe('install 的地址：zip 直链、owner/repo，或 GitHub 目录链接'),
      name: z.string().optional().describe('uninstall 的插件名'),
    },
    async ({ token, action, url, name }) => {
      try {
        if (!token) return { content: [{ type: 'text', text: '缺少 token：安装与卸载要用会话令牌发起。' }], isError: true };
        if (action === 'uninstall') {
          if (!name) return { content: [{ type: 'text', text: '缺少 name：uninstall 需要插件名。' }], isError: true };
          return textResult(await call('DELETE', `/api/plugins/${encodeURIComponent(name)}`, undefined, token));
        }
        if (!url) return { content: [{ type: 'text', text: '缺少 url：install 需要插件地址。' }], isError: true };
        return textResult(await call('POST', '/api/plugins/market/install', { url }, token));
      } catch (error) {
        return { content: [{ type: 'text', text: `插件操作失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

await server.connect(new StdioServerTransport());
