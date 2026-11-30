// 安全版 QQ MCP server（stdio）。由 DSH 的 MCP 客户端 spawn。
//
// 安全设计：
// - 只暴露聊天所需的**安全动作子集**（查状态/查群/查消息/发消息），
//   不暴露任何管理类动作（禁言、踢人、改群设置、文件上传下载等）。
// - 发送类工具强制校验白名单：目标群/私聊必须命中 config.json 的
//   allow.groups / allow.private，否则拒绝 —— agent 只能往被允许的地方发消息。
// - 所有调用走 OneBot HTTP API（httpUrl + accessToken）。
import fs from 'node:fs';
import { configureKeys, key as skillKey } from './session/key.mjs';
// 配置 v2：平台端点经扁平视图读，不直接认 `snowluma` 段。
import { platformViews, readPlatforms } from './config/platforms.mjs';
import { PLATFORMS_ROOT } from './profiles/paths.mjs';
import { readPlatformConversationTypes, readPlatformTools } from './platforms/index.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { productVersion } from './lib/pkg-version.mjs';
// 出站文本的敏感信息拦截**统一由桥接负责**（bridge.js 的 auditAndSend / 各发送端点的
// SENSITIVE_RE 校验）：所有 QQ 发送都经由桥接 HTTP API，因此 MCP 侧不再重复实现一遍。
// 这里 import 只用于「出站审计口径一致」的说明，不在 MCP 内做拦截——
// 在 MCP 里拦会连「安全拒绝理由」都拿不到，反而让模型无法把话说清楚。
import { SENSITIVE_RE } from './sensitive.js';
import { serializeModelData } from './qq-model-view.js';
import { TOKEN_FIELD_HINT as IDENTITY_TOKEN_FIELD_HINT } from './runtime/prompt-texts/notices/identity.mjs';
import { TOOL_GROUPS, declaredToolFlags, catalogEntry, describeToolGroups, toolGroup } from './tools/catalog.mjs';
import { actionsForPlatform } from './tools/actions.mjs';
import { actionGroupsOf } from './user-side/action-groups.mjs';
// 平台自己声明表情动作（op 名 + 目录 flag）；这个进程按平台实现裁剪工具面，
// 没有表情能力的平台不会看到收藏/看图这些 op。
import './user-side/builtin.mjs';
import { useUserPlatform, userPlatform } from './user-side/runtime-registry.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

// 令牌参数说明统一取自 identity.mjs；vm 夹具执行本文件时会剥掉 import，这时回落到同一句文案。
const TOKEN_FIELD_HINT = IDENTITY_TOKEN_FIELD_HINT;

function loadConfig() {
  try {
    let text = fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return {};
  }
}

const cfg = loadConfig();
// 本文件是 DSH 拉起的独立进程，拿不到桥接进程的 configureKeys 状态：
// 平台要自己从 config.json 读一次，否则这里会静默退回内置的 qq。
// 用宽容读（readPlatforms）而不是启动期的严格校验：工具进程可能先于 config.json 起来，
// 缺文件时按内核默认平台跑，而不是整个 MCP 服务器 import 失败。
const userPlatformId = readPlatforms(cfg).active.user;
configureKeys({ platform: userPlatformId, types: readPlatformConversationTypes({ root: PLATFORMS_ROOT, id: userPlatformId }) });
// 平台工具的注册开关由平台声明决定（profiles/platforms/<id>/tools.yml）：声明了就是「这个平台有」。
// 注册发生在模块加载期，改完声明后要重启 Agent 平台才会刷新清单。
const declaredTools = readPlatformTools({ root: PLATFORMS_ROOT, id: userPlatformId });
cfg.tools = declaredToolFlags(declaredTools);

function getConfig() {
  return loadConfig();
}

function getOneBotConfig() {
  // 配置 v2：端点在 platforms.users.<active>.transport 下，扁平视图由 config/platforms.mjs 统一算，
  // 本进程不再认识 `snowluma` 这个段名（否则新加一个平台就要在这里加一段）。
  const { userPlatform } = platformViews(readPlatforms(getConfig()));
  return {
    httpUrl: (userPlatform.httpUrl ?? 'http://127.0.0.1:3000').replace(/\/+$/, ''),
    token: userPlatform.accessToken ?? ''
  };
}

// 兼容模型把单条消息序列化成 JSON 字符串的情况，例如 "\"你好\"" → "你好"。
function unquoteJsonString(value) {
  if (typeof value !== 'string') return value;
  const t = value.trim();
  if (t.startsWith('"')) {
    try {
      const parsed = JSON.parse(t);
      if (typeof parsed === 'string') return parsed;
    } catch {}
  }
  return value;
}

// 说明：本文件曾经有一对 escapeCqText() / messageSegments()，用于在 MCP 侧构造消息段。
// 它们从来没有被任何工具调用（发送一律走桥接的 /api/send/*，由桥接统一构造文本段并做
// CQ 转义，见 bridge.js 的 onebotSend），属于"看起来在防护、实际是死代码"的假安全。
// 这里直接删除，避免以后有人以为 MCP 侧还有一道 CQ 转义而放松桥接那一层。

async function onebot(action, params = {}) {
  const { httpUrl, token } = getOneBotConfig();
  const res = await fetch(`${httpUrl}/${action}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(params),
    signal: AbortSignal.timeout(15000)
  });
  if (!res.ok) {
    const hint = res.status === 426 ? '；HTTP 426 通常表示 httpUrl 指向了 WebSocket 端口，请检查 config.json 的 platforms.users.<当前平台>.transport.httpUrl 是否为 OneBot HTTP API 地址' : '';
    throw new Error(`HTTP ${res.status}${hint}`);
  }
  const body = await res.json();
  if (body.status !== 'ok' || body.retcode !== 0) {
    throw new Error(`OneBot ${action} 失败: retcode=${body.retcode} ${body.wording ?? ''}`);
  }
  return body.data;
}

// 桥接控制台/内部 Agent API 访问：状态工具都通过这里读写桥接内存态。
function agentApiBase() {
  const port = Number(getConfig().consolePort) || 3100;
  return `http://127.0.0.1:${port}`;
}
function readConsoleToken() {
  // 每次请求都重新读取，优先 config.json 里的 consoleToken，其次 state/console-token，
  // 避免 token 变化后 MCP 仍使用启动时缓存的旧值导致一直 401。
  //
  // 必须与桥接的校验口径**完全一致**（bridge.js 的 startConsoleServer：长度 16~128、
  // 只允许 [A-Za-z0-9_-]，不合法就忽略并回退 state/console-token）。否则用户手填一个
  // 短令牌时桥接会正常运行，而 MCP 拿着这个桥接根本不认的值去请求 —— 每个工具都 401，
  // 且错误信息里看不出原因是"config.json 里的令牌格式不合法"。
  try {
    const c = getConfig();
    const configured = String(c.consoleToken ?? '').trim();
    if (/^[A-Za-z0-9_-]{16,128}$/.test(configured)) return configured;
  } catch {}
  try {
    const tokenFile = path.join(ROOT, 'state', 'console-token');
    return fs.readFileSync(tokenFile, 'utf8').trim();
  } catch {
    return '';
  }
}

/**
 * 把桥接返回的 `error` 变成可读文本。
 *
 * 为什么必须有：桥接个别分支会回一个**对象**（例如 `{code, message}`），直接
 * `new Error(obj)` 会把它 String 成 "[object Object]" —— 模型和运维都读不到任何信息。
 * 桥接个别分支回的就是对象，整条错误曾经因此只剩 "[object Object]"。
 */
function errorText(value, fallback) {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (value && typeof value === 'object') {
    try {
      const text = JSON.stringify(value);
      if (text && text !== '{}') return text.slice(0, 500);
    } catch {}
    const message = value.message ?? value.msg ?? value.error;
    if (typeof message === 'string' && message.trim()) return message.trim().slice(0, 500);
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return fallback;
}

async function agentApi(path, init = {}) {
  const timeoutMs = init.timeoutMs || 15000;
  const { timeoutMs: _omit, ...rest } = init;
  const headers = agentHeaders(rest.headers);
  const res = await fetch(`${agentApiBase()}${path}`, { ...rest, headers, signal: AbortSignal.timeout(timeoutMs) });
  let body = null;
  try { body = await res.json(); } catch { body = null; }
  if (!res.ok) {
    throw new Error(errorText(body?.error, `桥接 API HTTP ${res.status}`));
  }
  // 桥接的部分端点会用 200 + {ok:false,error} 表达业务失败（例如发送被审计拦截）。
  // 不检查 body.ok 会把「被拦截」当成「发送成功」上报给模型 —— 模型据此认为消息已发出，
  // 于是不再重试也不告诉用户，是典型的静默错误。
  // 例外：act 的「没配上」是正常业务结果（ok:false + miss:true + text 候选），不是失败。
  // 候选就在 text 里，模型靠它换一个再试；当成错误会把候选吞掉，只剩「未说明原因」。
  const softMiss = Boolean(body && typeof body === 'object' && body.ok === false && body.miss === true && typeof body.text === 'string');
  if (body && typeof body === 'object' && body.ok === false && !softMiss) {
    throw new Error(errorText(body.error, '桥接 API 返回 ok:false（未说明原因）'));
  }
  return body;
}

/**
 * 桥接 API 请求头（含控制台令牌、x-agent-call 与调用方附加头）。
 * 所有 op 共用同一套鉴权头，避免逐处拼头导致口径漂移。
 */
function agentHeaders(extra = {}) {
  const consoleToken = readConsoleToken();
  const headers = {
    'content-type': 'application/json',
    ...(consoleToken ? { 'x-console-token': consoleToken } : {}),
    ...(extra ?? {})
  };
  // 声明「这是一次智能体调用」。桥接据此把「没带会话令牌」判定为**拒绝**，而不是
  // 退化成「管理端全权」——所以这个头绝不能随 token 一起被省略。用
  // `...(token ? {headers:{...}} : {})` 连头一起省掉，会让「模型漏传 token」
  // 不是被拒绝，反而提权成控制台权限（confused deputy）。
  // 令牌本身仍然只在真有时才发：不带令牌的调用由桥接按路径白名单单独处理。
  headers['x-agent-call'] = '1';
  return headers;
}

const server = new McpServer({ name: 'snowluma-safe', version: productVersion() });
// ── 工具面：目录的 8 组，一组一个 MCP 工具 ─────────────────────────────────
//
// 模型只看到 src/tools/catalog.mjs 的 8 个中立工具。组内的具体动作走 `op` 参数，
// op 名 = 宿主名（qq_*）去掉 `qq_` 前缀；宿主名不再出现在工具清单里，只在目录里
// 留作旧名反查与报错文案。
//
// 注册仍在**模块加载期**完成：平台声明里没声明、或 `defaultOff` 没打开的 flag，
// 它的 op 不进清单。工具描述与参数 schema 会随每次请求重发，关掉却仍注册等于白烧 token。
const OPS = [];

function defineOp(host, description, shape, run) {
  const group = toolGroup(host);
  if (!group) throw new Error(`工具 ${host} 不在目录里：先登记到 src/tools/catalog.mjs`);
  const entry = catalogEntry(host);
  OPS.push({
    host,
    op: host.replace(/^qq_/, ''),
    group: group.id,
    flag: entry?.flag ?? null,
    label: entry?.label ?? host,
    description,
    shape,
    required: Object.entries(shape).filter(([, item]) => !item?.isOptional?.()).map(([name]) => name),
    run,
  });
}

/** 组内 op 的开关与目录同源：声明的 flag 被关掉就不注册。 */
function opEnabled(item) {
  return !item.flag || cfg.tools?.[item.flag] !== false;
}

/**
 * 组内参数的并集：同名参数保留首个 schema（不同类型则并成 union），统一放宽为可选。
 * MCP 的 inputSchema 必须是 object（union 会被 SDK 降成空 schema），互斥关系写不进 schema，
 * 所以「这个 op 需要哪些参数」由 `required` 表在调用期校验。
 */
function mergeShapes(ops) {
  const merged = new Map();
  for (const item of ops) {
    for (const [name, schema] of Object.entries(item.shape)) {
      const prev = merged.get(name);
      if (!prev) {
        merged.set(name, { schema, ops: [item.op] });
        continue;
      }
      if (prev.schema?._def?.type !== schema?._def?.type) prev.schema = z.union([prev.schema, schema]);
      prev.ops.push(item.op);
    }
  }
  return merged;
}

/**
 * 注册一个动作组：一个工具名、op 是枚举、参数按组内所有 op 的 shape 合并。
 * 核心组与平台组走同一条路，区别只在组的来源。
 */
function registerGroupTool({ name, title, description, ops }) {
  const catalogue = ops.map((item) => `· ${item.op}（${item.label}）— ${item.description}`).join('\n');
  const props = { op: z.enum(ops.map((item) => item.op)).describe(`要执行的动作：\n${catalogue}`) };
  for (const [param, merged] of mergeShapes(ops)) {
    const base = merged.schema?.isOptional?.() ? merged.schema : merged.schema?.optional?.();
    if (!base) continue;
    const scope = merged.ops.length >= ops.length ? '' : `（${merged.ops.join(' / ')}）`;
    const label = `${merged.schema?.description ?? ''}${scope}`.trim();
    props[param] = label ? base.describe(label) : base;
  }
  server.registerTool(name, {
    title,
    description,
    inputSchema: z.object(props),
  }, async (args = {}) => {
    const { op, ...rest } = args;
    const found = ops.find((item) => item.op === op);
    if (!found) {
      return { content: [{ type: 'text', text: `未知操作：${op}（${name} 支持：${ops.map((item) => item.op).join('、')}）` }], isError: true };
    }
    const missing = found.required.filter((param) => rest[param] === undefined);
    if (missing.length) {
      return { content: [{ type: 'text', text: `op=${op} 缺少必需参数：${missing.join('、')}` }], isError: true };
    }
    return found.run(rest);
  });
}

function registerToolGroups() {
  const described = new Map(describeToolGroups(declaredTools).map((item) => [item.id, item]));
  for (const group of TOOL_GROUPS) {
    const ops = OPS.filter((item) => item.group === group.id && opEnabled(item));
    if (!ops.length) continue;
    registerGroupTool({
      name: group.id,
      title: group.label,
      description: described.get(group.id)?.description ?? group.note,
      ops,
    });
  }
}

// ── 工具 ─────────────────────────────────────────
defineOp(
  'qq_get_prompt',
  '查看当前提示词/角色/推荐值/可用工具/当前唤醒配置（只读）。规则正文不随状态返回：只取某一层时传 section。',
  {
    key: z.string().describe('会话 key，格式 <平台>[@<账号>]:<类型>:<id>，例如 qq:group:123456789'),
    token: z.string().describe(TOKEN_FIELD_HINT),
    section: z.enum(['resident', 'ondemand', 'full', 'style']).optional().describe('只取规则正文：resident=每轮都在的平台事实，ondemand=低频形态说明，full=机制说明全文，style=语感提示词全文；省略则回状态与各层体量')
  },
  async ({ key, token, section }) => {
    try {
      const query = `key=${encodeURIComponent(key)}${section ? `&section=${encodeURIComponent(section)}` : ''}`;
      const data = await agentApi(`/api/socialV2/prompt?${query}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取提示词失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

/**
 * 把模型传来的 messages 归一成字符串数组。
 * 模型偶尔会把数组写成 JSON 字符串，直接下发桥接会当成一条「[⋯]」文本发出去；
 * 这里先拆开，拆不动就按一条处理，避免把 JSON 字面量发进聊天。
 */
function normalizeSayMessages(raw) {
  if (raw == null) return [];
  if (Array.isArray(raw)) return raw.map((item) => String(item ?? '').trim()).filter(Boolean);
  const text = String(raw).trim();
  if (!text) return [];
  if (text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) return parsed.map((item) => String(item ?? '').trim()).filter(Boolean);
    } catch {}
  }
  return [text];
}

defineOp(
  'qq_snapshot',
  '看本回合的消息快照：返回 since 之后的入站事件（seq/at/kind/actor/body）、连续已读水位 readThroughSeq，以及是否被截断。同一回合最多看两次；since 省略时从会话游标开始，比游标更早的值会被钳制到游标（不会重复投递已看过的消息）。',
  {
    key: z.string().describe('会话 key，格式 <平台>[@<账号>]:<类型>:<id>，例如 qq:group:123456789'),
    token: z.string().describe(TOKEN_FIELD_HINT),
    since: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional().describe('从哪个事件 seq 之后开始；省略时用会话游标'),
    limit: z.number().int().min(1).max(100).optional().describe('最多返回几条事件，默认 50')
  },
  async ({ key, token, since, limit }) => {
    try {
      const data = await agentApi('/api/inbox/snapshot', {
        method: 'POST',
        body: JSON.stringify({ key, since, limit }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `读取消息快照失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

defineOp(
  'qq_send',
  '把要说的话发给会话，立即返回发送句柄。messages 分条发送（每个元素是一条完整消息，不要把一句话拆到两条）；replyTo 引用某条消息，mention @ 某个群友，media 发图片/语音/视频/文件。想发表情时单独调 sticker（op=send_sticker）。媒体先返回句柄、由后台发送，发送结果以句柄为准，失败会写进台账。',
  {
    key: z.string().describe('会话 key，格式 <平台>[@<账号>]:<类型>:<id>，例如 qq:group:123456789'),
    token: z.string().describe(TOKEN_FIELD_HINT),
    messages: z.union([z.string(), z.array(z.string()).min(1)]).optional().describe('要分条说的话：字符串=一条，数组=多条；每条要读起来完整'),
    replyTo: z.union([z.number(), z.string()]).optional().describe('要引用/回复的消息 id（非零整数，可为负数）'),
    mention: z.union([z.number(), z.string()]).optional().describe('要 @ 的群成员 QQ 号（群聊）'),
    media: z.object({
      type: z.enum(['image', 'voice', 'video', 'file']).describe('媒体类型'),
      path: z.string().optional().describe('本机文件路径（受工作区限制）'),
      url: z.string().optional().describe('http(s) 链接'),
      name: z.string().optional().describe('file/video 的显示名')
    }).optional().describe('媒体段：type + path 或 url，可选 name；表情不走这里'),
    reactions: z.array(z.string()).max(3).optional().describe('顺手动作：poke:<QQ号> 拍一拍；最多 3 个')
  },
  async ({ key, token, messages, replyTo, mention, media, reactions }) => {
    const list = normalizeSayMessages(messages);
    if (!list.length && !media && !(reactions?.length)) {
      return { content: [{ type: 'text', text: 'say 需要至少一种内容：messages、media 或 reactions' }], isError: true };
    }
    try {
      const data = await agentApi('/api/outbox/say', {
        method: 'POST',
        body: JSON.stringify({
          key,
          messages: list,
          replyTo: replyTo == null || replyTo === '' ? null : replyTo,
          mention: mention == null || mention === '' ? null : mention,
          media: media ?? null,
          reactions: reactions ?? []
        }),
        headers: { 'x-agent-token': token },
        timeoutMs: 300000
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `发送失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

defineOp(
  'qq_finish',
  '给本回合一个终态：replied=说了话，silent=看过不说，deferred=现在不说、稍后再看（配 until）。readThroughSeq 用消息快照返回的水位；不传就不推进已读。没有在途回合时会被拒绝（409）。',
  {
    key: z.string().describe('会话 key，格式 <平台>[@<账号>]:<类型>:<id>，例如 qq:group:123456789'),
    token: z.string().describe(TOKEN_FIELD_HINT),
    terminal: z.enum(['replied', 'silent', 'deferred']).describe('回合终态'),
    readThroughSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional().describe('要把已读水位推进到哪一条（用快照返回的 readThroughSeq）'),
    until: z.string().optional().describe('deferred 的再唤醒条件：quiet:300s（安静一段时间）或 after:5m（到点）'),
    onEvent: z.enum(['any', 'directed']).optional().describe('deferred 期间哪种事件会提前唤醒')
  },
  async ({ key, token, terminal, readThroughSeq, until, onEvent }) => {
    try {
      const data = await agentApi('/api/turn/finish', {
        method: 'POST',
        body: JSON.stringify({ key, terminal, readThroughSeq, until, onEvent }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `收尾失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

defineOp(
  'qq_report_feedback',
  '向控制台/管理端反馈 AI 遇到的问题、困惑或需要管理员介入的情况。',
  {
    key: z.string().describe('会话 key，格式 <平台>[@<账号>]:<类型>:<id>，例如 qq:group:123456789'),
    token: z.string().describe(TOKEN_FIELD_HINT),
    level: z.enum(['info', 'warning', 'error']).optional().describe('反馈级别，默认 info'),
    message: z.string().describe('反馈内容')
  },
  async ({ key, token, level, message }) => {
    try {
      const data = await agentApi('/api/socialV2/feedback', {
        method: 'POST',
        body: JSON.stringify({ key, level, message }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `反馈失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

defineOp(
  'qq_get_active_members',
  '查看最近活跃成员列表（只读），帮助判断话题参与者。',
  {
    key: z.string().describe('会话 key，格式 <平台>[@<账号>]:<类型>:<id>，例如 qq:group:123456789'),
    token: z.string().describe(TOKEN_FIELD_HINT),
    limit: z.number().optional().describe('最多返回人数，默认 10，最大 20')
  },
  async ({ key, token, limit }) => {
    try {
      const data = await agentApi(`/api/socialV2/active-members?key=${encodeURIComponent(key)}&limit=${limit ?? 10}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取活跃成员失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

defineOp(
  'qq_memory_recall',
  '主动回忆：按一句检索词去查长期记忆（多个记忆源各查一次，结果标注来源）。只在确实需要翻旧事、确认以前聊过什么时用，不要每轮都查。返回每个源的片段（每条≤800字，总≤2000字）。',
  {
    key: z.string().describe('会话 key，格式 <平台>[@<账号>]:<类型>:<id>，例如 qq:group:123456789'),
    token: z.string().describe(TOKEN_FIELD_HINT),
    query: z.string().describe('检索词：一句话描述你想回忆什么，例如「上次说的那家店」'),
    provider: z.string().optional().describe('可选：只查某一个记忆源（见 admin（op=get_prompt） 的记忆源列表）'),
    limit: z.number().optional().describe('最多返回几个记忆源的结果，默认 3，最大 5')
  },
  async ({ key, token, query, provider, limit }) => {
    try {
      const data = await agentApi('/api/memory/recall', {
        method: 'POST',
        body: JSON.stringify({ key, query, provider: provider || '', limit }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `主动回忆失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

defineOp(
  'qq_memory_note',
  '记一句想长期记住的话（默认关闭，需要管理员打开）。内容写到当前可写入的记忆源，返回写到了哪个源；当前注入源不支持写入时会明确报错。',
  {
    key: z.string().describe('会话 key，格式 <平台>[@<账号>]:<类型>:<id>，例如 qq:group:123456789'),
    token: z.string().describe(TOKEN_FIELD_HINT),
    text: z.string().describe('要记住的一句话（≤500 字），写成陈述句，例如「他下周三要去杭州出差」'),
    tags: z.array(z.string()).optional().describe('可选标签，最多 8 个，每个≤24 字')
  },
  async ({ key, token, text, tags }) => {
    try {
      const data = await agentApi('/api/memory/note', {
        method: 'POST',
        body: JSON.stringify({ key, text, tags: tags || [] }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `记忆写入失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

defineOp(
  'qq_memory_append',
  '记录一条本机轻量记忆：topic=进行中的话题；thought=你想说但还没说的话；impression=对某位群友的印象；rule=管理员为本群设定的长期规则（通常只在管理员私聊里用）。记忆按会话隔离，会持久化并在后续唤醒/admin（op=get_prompt） 中自动出现。',
  {
    key: z.string().describe('会话 key，格式 <平台>[@<账号>]:<类型>:<id>，例如 qq:group:123456789'),
    token: z.string().describe(TOKEN_FIELD_HINT),
    category: z.enum(['topic', 'thought', 'impression', 'rule']).describe('记忆类别'),
    content: z.string().describe('记忆内容；impression 时是一句印象（可留空，用 extra.traits 给标签）'),
    extra: z.object({
      target: z.string().optional().describe('impression 时的群友名字/昵称'),
      traits: z.array(z.string()).optional().describe('impression 的标签列表'),
      participants: z.array(z.string()).optional().describe('topic 的参与者列表'),
      pendingQuestion: z.string().optional().describe('topic 里还没问出口的问题'),
      motivation: z.string().optional().describe('thought 的动机，如 curiosity/sociability'),
      expiresAtMs: z.number().optional().describe('thought 过期毫秒数，默认 2 小时')
    }).optional().describe('附加信息')
  },
  async ({ key, token, category, content, extra }) => {
    try {
      const data = await agentApi('/api/memory/entries', {
        method: 'POST',
        body: JSON.stringify({ key, category, content, extra: extra || {} }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `记忆写入失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

defineOp(
  'qq_memory_query',
  '查看当前会话的本机轻量记忆：进行中的话题、你想说但还没说的话、对群友的印象、管理员设定的长期规则（只读，带 id）。',
  {
    key: z.string().describe('会话 key，格式 <平台>[@<账号>]:<类型>:<id>，例如 qq:group:123456789'),
    token: z.string().describe(TOKEN_FIELD_HINT),
    category: z.enum(['topic', 'thought', 'impression', 'rule']).optional().describe('可选：只看某一类记忆')
  },
  async ({ key, token, category }) => {
    try {
      const q = new URLSearchParams({ key });
      if (category) q.set('category', category);
      const data = await agentApi(`/api/memory/entries?${q.toString()}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `记忆读取失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

defineOp(
  'qq_memory_remove',
  '删除一条本机轻量记忆。优先传 id（来自 memory（op=memory_query））；也可以传 content 原文或 impression 的 target 名字，桥接会先查一次再按唯一匹配删除。',
  {
    key: z.string().describe('会话 key，格式 <平台>[@<账号>]:<类型>:<id>，例如 qq:group:123456789'),
    token: z.string().describe(TOKEN_FIELD_HINT),
    category: z.enum(['topic', 'thought', 'impression', 'rule']).describe('记忆类别'),
    id: z.string().optional().describe('条目 id（推荐；memory（op=memory_query） 返回）'),
    content: z.string().optional().describe('没有 id 时：要删除的话题/想法/规则原文'),
    target: z.string().optional().describe('没有 id 时：impression 要删除的群友名字')
  },
  async ({ key, token, category, id, content: text, target }) => {
    try {
      const headers = { 'x-agent-token': token };
      let entryId = String(id || '').trim();
      if (!entryId) {
        const q = new URLSearchParams({ key, category });
        const listed = await agentApi(`/api/memory/entries?${q.toString()}`, { headers });
        const data = listed?.data ?? listed ?? {};
        const items = category === 'impression'
          ? Object.entries(data.impressions || {}).map(([name, im]) => ({ id: im?.id, name, traits: im?.traits }))
          : (data[category === 'topic' ? 'topics' : category === 'thought' ? 'thoughts' : 'rules'] || []);
        const wanted = String(text || '').trim();
        const wantName = String(target || '').trim();
        const hits = items.filter((it) => {
          if (!it) return false;
          if (category === 'impression') return wantName ? it.name === wantName : true;
          if (!wanted) return false;
          const body = String(it.text ?? it.content ?? '');
          return body === wanted || (body.includes(wanted) && wanted.length >= 4);
        });
        if (!hits.length) return { content: [{ type: 'text', text: `没有找到要删除的${category}：${wanted || wantName || '(未给内容)'}` }], isError: true };
        if (hits.length > 1) return { content: [{ type: 'text', text: `匹配到 ${hits.length} 条，请先 memory（op=memory_query） 取 id 再删：${hits.map((h) => h.id).join(', ')}` }], isError: true };
        entryId = String(hits[0].id || '');
      }
      if (!entryId) return { content: [{ type: 'text', text: '缺少 id：请先 memory（op=memory_query） 确认要删除的条目' }], isError: true };
      const data = await agentApi('/api/memory/entries', {
        method: 'DELETE',
        body: JSON.stringify({ key, category, id: entryId }),
        headers
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `记忆删除失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

defineOp(
  'qq_memory_clear',
  '清空本机轻量记忆：不传 category 清空全部；传 topic/thought/impression/rule 只清空对应类别。',
  {
    key: z.string().describe('会话 key，格式 <平台>[@<账号>]:<类型>:<id>，例如 qq:group:123456789'),
    token: z.string().describe(TOKEN_FIELD_HINT),
    category: z.enum(['topic', 'thought', 'impression', 'rule']).optional().describe('要清空的类别，缺省清空全部')
  },
  async ({ key, token, category }) => {
    try {
      const data = await agentApi('/api/memory/entries/clear', {
        method: 'POST',
        body: JSON.stringify({ key, category: category || '' }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `记忆清空失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

defineOp(
  'qq_slang_query',
  '查看当前已确认的群聊黑话/梗/网络表达（只读）。返回已确认词条列表和格式化黑话表；遇到不熟悉的词可先查这里，再决定是否搜索/使用。',
  {
    key: z.string().describe('会话 key，格式 <平台>[@<账号>]:<类型>:<id>，例如 qq:group:123456789'),
    token: z.string().min(1).describe(TOKEN_FIELD_HINT),
    q: z.string().optional().describe('可选搜索词，按词条/含义/用法/示例过滤')
  },
  async ({ key, token, q }) => {
    try {
      const query = q ? `&q=${encodeURIComponent(String(q))}` : '';
      const data = await agentApi(`/api/socialV2/slang/query?key=${encodeURIComponent(key)}${query}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `查询黑话失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

defineOp(
  'qq_slang_submit',
  '把你在群里经常看到但不确定含义/用法的陌生词、黑话、梗或网络表达提交给管理员筛选。提交后进入候选库，管理员确认后会被写入黑话提示词，成为你后续可查询和使用的记忆。',
  {
    key: z.string().describe('会话 key，格式 <平台>[@<账号>]:<类型>:<id>，例如 qq:group:123456789'),
    token: z.string().describe(TOKEN_FIELD_HINT),
    content: z.string().describe('要提交的陌生词/黑话/梗（最多 50 字）'),
    context: z.string().optional().describe('可选：你是在什么语境/哪条消息里看到的，帮助管理员判断')
  },
  async ({ key, token, content, context }) => {
    try {
      const data = await agentApi('/api/socialV2/slang/submit', {
        method: 'POST',
        body: JSON.stringify({ key, content, context: context || '' }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `提交黑话失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

// ── 图片/表情查看工具 ─────────────────────────────────

// ── 表情包体系工具 ─────────────────────────────────────────
// 表情动作统一走 act 分派路由：op 名、能力位要求、summary 全部由平台行为声明
// （src/user-side/adapters/qq/sticker/behavior.mjs 的 declarations.actOps），
// 平台动作组由适配器声明（src/user-side/action-groups.mjs），核心按声明把它们与核心动作组
// 一起排序、按能力位裁剪；MCP 这层只负责「这个 op 怎么调」。
async function callStickerAct(key, token, op, args, timeoutMs = 60000) {
  return agentApi('/api/socialV2/act', {
    method: 'POST',
    headers: { 'x-agent-token': token },
    body: JSON.stringify({ key, token, op, args }),
    timeoutMs
  });
}

const KEY_HINT = '会话 key，格式 <平台>[@<账号>]:<类型>:<id>，例如 qq:group:123456789';

/** act 各 op 的实现：key 必须与平台声明里的 op 同名。 */
const ACT_IMPLS = {
  send_poke: {
    label: '拍一拍',
    description: '发送 QQ 拍一拍（群聊/私聊）。适合用“戳一下”代替一句废话、提醒对方、自然回应别人的拍一拍，或偶尔主动戳一下正在聊的人/熟人——这样更拟真；但别频繁，真人不会一直戳人。群聊必须传 targetUserId（要拍的群友 QQ 号，可从 get_member（op=get_active_members） / inbox_snapshot（op=snapshot） 的 userId 获取）；私聊可不传 targetUserId（默认拍当前私聊对象）。必须携带会话令牌 token，发送会受桥接白名单与发送频率限制。',
    shape: {
      key: z.string().describe(KEY_HINT),
      token: z.string().describe(TOKEN_FIELD_HINT),
      targetUserId: z.union([z.number(), z.string()]).optional().describe('要拍的群友 QQ 号（群聊必填；私聊可选）')
    },
    run: async ({ key, token, targetUserId }) => {
      try {
        const data = await agentApi('/api/socialV2/send-poke', {
          method: 'POST',
          body: JSON.stringify({ key, targetUserId: targetUserId != null ? String(targetUserId) : '' }),
          headers: { 'x-agent-token': token },
          timeoutMs: 60000
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `拍一拍失败：${error?.message ?? error}` }], isError: true };
      }
    }
  },
  list_stickers: {
    label: '查看收藏表情',
    asset: 'sticker',
    description: '查看 QQ 账号上已收藏的表情包（自定义表情）列表：包含 emoji_id、备注 label、本地说明 note、别名 aliases、使用次数等。可通过 query 按备注/说明/别名搜索；没说明的表情可以先调用 sticker（op=get_sticker_image） 看图理解，再用 sticker（op=sticker_note） 记下含义。刚新增/删除表情后如需立即同步，请传 refresh=true。',
    shape: {
      key: z.string().describe(KEY_HINT),
      token: z.string().describe(TOKEN_FIELD_HINT),
      query: z.string().optional().describe('可选搜索词，按备注/说明/别名过滤'),
      count: z.number().optional().describe('最多返回条数，默认 48，受当前平台行为里的表情上限约束（通常 100）'),
      refresh: z.boolean().optional().describe('是否强制从 QQ 重新同步收藏表情，默认 false（走缓存）')
    },
    run: async ({ key, token, query, count, refresh }) => {
      try {
        const data = await callStickerAct(key, token, 'list_stickers', { query: query ? String(query) : '', count, refresh: refresh === true });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取表情列表失败：${error?.message ?? error}` }], isError: true };
      }
    }
  },
  get_sticker_image: {
    label: '查看表情图片',
    asset: 'sticker',
    description: '获取指定收藏表情的图片内容并直接以图像返回给模型（视觉模型可“看懂”）。当 sticker（op=list_stickers） 返回的表情 label/note 为空、或你想确认表情实际长什么样时调用。stickerId 可用 sticker（op=list_stickers） 返回的 id / md5 / url。',
    shape: {
      key: z.string().describe(KEY_HINT),
      token: z.string().describe(TOKEN_FIELD_HINT),
      stickerId: z.string().describe('表情标识：emoji_id / md5 / 图片 URL（来自 sticker（op=list_stickers））')
    },
    run: async ({ key, token, stickerId }) => {
      try {
        const data = await callStickerAct(key, token, 'get_sticker_image', { stickerId: String(stickerId) }, 180000);
        const image = data?.data?.image;
        if (!image?.data || !image?.mimeType) {
          return { content: [{ type: 'text', text: `表情没有可返回的图片：${errorText(data?.error, '未知')}` }], isError: true };
        }
        const sticker = data?.data?.sticker ?? {};
        const content = [
          { type: 'text', text: `表情 ${sticker.id || stickerId}${sticker.label ? '（备注：' + sticker.label + '）' : ''} 的图片内容：` },
          { type: 'image', mimeType: image.mimeType, data: image.data }
        ];
        return { content };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取表情图片失败：${error?.message ?? error}` }], isError: true };
      }
    }
  },
  collect_sticker: {
    label: '收藏表情',
    asset: 'sticker',
    description: '收藏当前会话里别人发的一张表情到你的 QQ 收藏表情，攒着以后发；可顺手写一句备注/说明。省略 messageId 时取最近一条别人发的表情。看到合眼缘的顺手收，别刷屏式收藏；收藏后可以在 sticker（op=list_stickers） 里看到并继续用。',
    shape: {
      key: z.string().describe(KEY_HINT),
      token: z.string().describe(TOKEN_FIELD_HINT),
      messageId: z.string().optional().describe('要收藏的那条消息的 messageId 或 seq；省略时取最近一条别人发的表情'),
      remark: z.string().optional().describe('简短备注，最多 20 字，例如“好图偷了，兄弟”'),
      note: z.string().optional().describe('顺手记一句这张表情什么意思（你自己的话，以后按意思挑图）'),
      aliases: z.array(z.string()).optional().describe('可选别名：同一个意思的其他说法，最多 8 个，每个≤24 字')
    },
    run: async ({ key, token, messageId, remark, note, aliases }) => {
      try {
        const data = await callStickerAct(key, token, 'collect_sticker', {
          ...(messageId != null && String(messageId) ? { messageId: String(messageId) } : {}),
          remark: remark || '',
          note: note || '',
          aliases: aliases || []
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `收藏表情失败：${error?.message ?? error}` }], isError: true };
      }
    }
  },
  send_sticker: {
    label: '发表情',
    asset: 'sticker',
    description: '发一张收藏的表情（单独一条消息，不占文字气泡）。ref 写表情 id，或一句你想表达的意思（情绪、动作或梗），由桥接在收藏库里匹配；没配上会回几个近似的候选，换一个再试。发送结果当场返回，不要假设已经发出去。',
    shape: {
      key: z.string().describe(KEY_HINT),
      token: z.string().describe(TOKEN_FIELD_HINT),
      ref: z.string().describe('表情 id，或一句你想表达的意思（情绪、动作或梗）')
    },
    run: async ({ key, token, ref }) => {
      try {
        const data = await callStickerAct(key, token, 'send_sticker', { ref: String(ref ?? '') });
        // 没配上不是错误：把候选原样交给模型，跟工具描述里「换一个再试」保持一致。
        if (data?.miss === true && typeof data.text === 'string') {
          return { content: [{ type: 'text', text: data.text }] };
        }
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `发表情失败：${error?.message ?? error}` }], isError: true };
      }
    }
  },
  sticker_note: {
    label: '记录表情含义',
    asset: 'sticker',
    description: '给收藏里的某张表情记一句“它是什么意思”（本地认知，不动账号备注），以后就能按意思挑图。stickerId 来自 sticker（op=list_stickers）。',
    shape: {
      key: z.string().describe(KEY_HINT),
      token: z.string().describe(TOKEN_FIELD_HINT),
      stickerId: z.string().describe('表情 id（来自 sticker（op=list_stickers））'),
      note: z.string().optional().describe('这句话表情什么意思（你自己的话）'),
      tags: z.array(z.string()).optional().describe('可用场景标签，例如“无语”“赞同”“晚安”')
    },
    run: async ({ key, token, stickerId, note, tags }) => {
      try {
        const data = await callStickerAct(key, token, 'sticker_note', { stickerId: String(stickerId), note: note || '', tags: tags || [] });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `记录表情含义失败：${error?.message ?? error}` }], isError: true };
      }
    }
  },
  set_sticker_remark: {
    label: '设置表情备注',
    asset: 'sticker',
    description: '把收藏表情在 QQ 账号侧的备注改成一句话（会回读镜像确认平台是否真的接受）。stickerId 来自 sticker（op=list_stickers）。',
    shape: {
      key: z.string().describe(KEY_HINT),
      token: z.string().describe(TOKEN_FIELD_HINT),
      stickerId: z.string().describe('表情 id（来自 sticker（op=list_stickers））'),
      remark: z.string().describe('新的备注，最多 20 字；空字符串表示清空')
    },
    run: async ({ key, token, stickerId, remark }) => {
      try {
        const data = await callStickerAct(key, token, 'set_sticker_remark', { stickerId: String(stickerId), remark: String(remark ?? '') });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `设置表情备注失败：${error?.message ?? error}` }], isError: true };
      }
    }
  }
};

function activePlatformId() {
  return userPlatform()?.id ?? '';
}

/**
 * 平台动作组按声明注册：每组一个工具，op 是枚举，参数由该组所有 op 的 shape 合并而成。
 * 组与 op 只能来自平台声明；实现缺一个、多一个都在启动时抛错。
 */
function registerActionGroupTools() {
  const allGroups = actionGroupsOf(activePlatformId());
  const declaredOps = new Set(allGroups.flatMap((group) => group.ops.map((item) => item.op)));
  const extra = Object.keys(ACT_IMPLS).filter((op) => !declaredOps.has(op));
  if (extra.length) {
    throw new Error(`MCP 层有平台没有声明的动作 op（${extra.join('、')}）：op 清单只能来自平台声明`);
  }
  const platformKeys = new Set(allGroups.map((item) => item.key));
  for (const group of actionsForPlatform({ flags: cfg.tools ?? {} }, allGroups)) {
    // 核心组由 registerToolGroups 按 TOOL_GROUPS 注册，这里只管平台声明的组。
    if (!platformKeys.has(group.key)) continue;
    const declared = (allGroups.find((item) => item.key === group.key)?.ops ?? []).map((item) => item.op);
    const missing = declared.filter((op) => !(op in ACT_IMPLS));
    if (missing.length) {
      throw new Error(`平台声明了 ${group.key} 的 op（${missing.join('、')}），但 MCP 层没有实现：在 src/mcp-snowluma-safe.js 的 ACT_IMPLS 里补一条`);
    }
    const ops = [];
    for (const item of group.ops) {
      const impl = ACT_IMPLS[item.op];
      if (!impl) {
        throw new Error(`动作 ${group.key}.${item.op} 没有实现；实现表里有：${Object.keys(ACT_IMPLS).join(', ')}`);
      }
      if (impl.asset === 'sticker' && cfg.socialV2?.sticker?.enabled === false) continue;
      ops.push({
        op: item.op,
        label: impl.label,
        description: impl.description ?? item.summary,
        shape: impl.shape,
        required: Object.entries(impl.shape).filter(([, field]) => !field?.isOptional?.()).map(([name]) => name),
        run: impl.run
      });
    }
    if (!ops.length) continue;
    registerGroupTool({ name: group.key, title: group.key, description: group.summary, ops });
  }
}

if (cfg.voice?.enabled !== false && cfg.tools?.sendVoice !== false) {
  defineOp(
    'qq_send_voice',
    '在指定会话发一条 QQ 语音（把语音库里准备好的音频当语音条发出去）。voice 传 say（op=list_voices） 返回的 name（文件名，可带子目录），也可以直接传语音库里的文件名（不带扩展名也能匹配）。注意：① 只能发语音库（qq-bridge/audio/）里的文件，不能发任意本地路径，也不能发 URL/base64；② 受时长与频率上限约束（见 say（op=list_voices） 的 limits），超限会被拒绝；③ 语音是「开口说话」的强表达，别滥用，闲聊里偶尔发一条即可；④ 返回的 verified=true 表示已经用 get_msg 回读到这条消息的 record 段（语音确实落地了）—— 只有 verified=true 才能对用户说你发了语音；⑤ readback 只对「收到的」语音有意义（QQ 会转写别人的语音），自己发的语音一般拿不到转写文本，默认关闭，别依赖它。',
    {
      key: z.string().describe('会话 key，格式 <平台>[@<账号>]:<类型>:<id>，例如 qq:group:123456789'),
      token: z.string().describe(TOKEN_FIELD_HINT),
      voice: z.string().describe('语音库里的文件名（来自 say（op=list_voices） 的 name，可带子目录/可省略扩展名）'),
      label: z.string().optional().describe('可选：写进会话记录里的说明，如「说了句晚安」'),
      verify: z.boolean().optional().describe('是否回读校验语音已落地（默认 true，建议保持开启）'),
      readback: z.boolean().optional().describe('是否额外索取 QQ 转写文本（自己发的语音通常没有，默认 false）')
    },
    async ({ key, token, voice, label, verify, readback }) => {
      try {
        const data = await agentApi('/api/socialV2/send-voice', {
          method: 'POST',
          body: JSON.stringify({
            key,
            voice: String(voice),
            label: label || '',
            verify: verify !== false,
            readback: readback === true,
            token
          }),
          headers: { 'x-agent-token': token },
          timeoutMs: 300000
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `发送语音失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );

  defineOp(
    'qq_list_voices',
    '查看可用的语音库（qq-bridge 的 audio 目录里准备好的音频文件）：文件名、时长、大小。想发语音前先调用这个看有哪些能发（名字用返回的 name）。返回里 limits 是时长/体积/频率上限。语音库里没有合适内容时不要硬发，也不要假装发了语音。',
    {
      key: z.string().describe('会话 key，格式 <平台>[@<账号>]:<类型>:<id>，例如 qq:group:123456789'),
      token: z.string().describe(TOKEN_FIELD_HINT),
      probe: z.boolean().optional().describe('是否逐个探测时长（默认 true；文件多时可传 false 加快）')
    },
    async ({ key, token, probe }) => {
      try {
        const q = new URLSearchParams({ key });
        if (probe === false) q.set('probe', '0');
        const data = await agentApi(`/api/socialV2/voices?${q.toString()}`, { headers: { 'x-agent-token': token } });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取语音库失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.tools?.getSelfImage !== false) {
  defineOp(
    'qq_get_self_image',
    '查看你自己的默认 Q 版形象图片（DeepSeek 小鲸鱼形象）。当你被问“你长什么样/发张自拍/你是什么形象”时，可以调用这个工具看自己的样子；返回的图片会直接进入你的视觉上下文。',
    {
      key: z.string().describe('会话 key，格式 <平台>[@<账号>]:<类型>:<id>，例如 qq:group:123456789'),
      token: z.string().describe(TOKEN_FIELD_HINT)
    },
    async ({ key, token }) => {
      try {
        const q = new URLSearchParams({ key });
        const data = await agentApi(`/api/socialV2/self-image?${q.toString()}`, { headers: { 'x-agent-token': token } });
        if (!data?.image?.data || !data?.image?.mimeType) {
          return { content: [{ type: 'text', text: `没有可返回的形象图片：${errorText(data?.error, '未知')}` }], isError: true };
        }
        return {
          content: [
            { type: 'text', text: '这是你的默认 Q 版形象：' },
            { type: 'image', mimeType: data.image.mimeType, data: data.image.data }
          ]
        };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取形象图片失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

// 搜图并发送（管理员私聊专用，默认关闭；必须 socialV2.tools.webImage === true 才注册）。
// 三步走：搜索只拿到「编号 + 标题 + 来源网站」，看过（预览）的才能发；网址和下载都在桥接里，AI 填不了任意网址或路径。
if (cfg.tools?.webImage === true) {
  defineOp(
    'qq_search_images',
    '在网上搜图（只在管理员私聊里可用）：管理员让你「找一张 xxx 的图发我」时用。返回编号、标题和来源网站，不返回网址。之后先 say（op=preview_image） 看图确认，再 say（op=send_web_image） 发。搜索词会发给 Bing（严格安全搜索）；每小时有次数上限。',
    {
      key: z.string().describe('会话 key（只能是管理员私聊，例如 qq:private:123456789）'),
      token: z.string().describe(TOKEN_FIELD_HINT),
      query: z.string().describe('搜索词，最多 50 字，例如「柯基 可爱」')
    },
    async ({ key, token, query }) => {
      try {
        const q = new URLSearchParams({ key, query: String(query) });
        const data = await agentApi(`/api/socialV2/image-search?${q.toString()}`, { headers: { 'x-agent-token': token }, timeoutMs: 45000 });
        return { content: [{ type: 'text', text: data.text }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `搜图失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
  defineOp(
    'qq_preview_image',
    '看一眼 say（op=search_images） 搜到的某张候选图（缩略图会进入你的视觉上下文）。发之前必须先看：确认内容和管理员要的一致、没有不适宜的内容；不对就换一张或换个词重搜。',
    {
      key: z.string().describe('会话 key（管理员私聊）'),
      token: z.string().describe('会话令牌'),
      n: z.number().int().describe('候选编号（say（op=search_images） 返回的数字）')
    },
    async ({ key, token, n }) => {
      try {
        const q = new URLSearchParams({ key, n: String(n) });
        const data = await agentApi(`/api/socialV2/image-preview?${q.toString()}`, { headers: { 'x-agent-token': token }, timeoutMs: 45000 });
        if (!data?.image?.data) return { content: [{ type: 'text', text: `预览失败：${errorText(data?.error, '未知')}` }], isError: true };
        return {
          content: [
            { type: 'text', text: `第 ${data.n} 张：${data.title}（来源：${data.site || '未知'}）` },
            { type: 'image', mimeType: data.image.mimeType, data: data.image.data }
          ]
        };
      } catch (error) {
        return { content: [{ type: 'text', text: `预览失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
  defineOp(
    'qq_send_web_image',
    '把看过（say（op=preview_image））的候选图发到管理员私聊。只能发本次搜索里看过的编号；图片单独成一条消息，想说的话用 say（op=send） 另发。返回成功才能说发了。',
    {
      key: z.string().describe('会话 key（管理员私聊）'),
      token: z.string().describe('会话令牌'),
      n: z.number().int().describe('要发的候选编号（必须先预览过）')
    },
    async ({ key, token, n }) => {
      try {
        const data = await agentApi('/api/socialV2/image-send', {
          method: 'POST',
          headers: { 'x-agent-token': token },
          body: JSON.stringify({ key, n: Number(n) }),
          timeoutMs: 90000
        });
        return { content: [{ type: 'text', text: `已发送第 ${data.n} 张：${data.title}（来源：${data.site || '未知'}）${data.fromThumb ? '。原图取不到，发的是缩略图' : ''}` }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `发图失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

// ── 合并转发消息查看工具（） ────────────────────────────────────

// ── v0.3.0：人物档案（以 QQ 号认人）/ 模式切换申请 / 跨群受控查询 ─────────────────
// 这些工具全部经由桥接控制台 API 执行，桥接负责会话令牌、可见范围过滤与权限判定；
// 这里只是参数校验与转发。

defineOp(
  'qq_get_person',
  '按 QQ 号查看某个人的档案：本群名片、认识程度、在别的群是否见过（按共享策略决定能看到多少）、你记下的关于 TA 的事。身份只认 QQ 号：同名不同号是不同的人，不要凭名字猜身份。返回内容已按当前会话的可见范围过滤。',
  {
    key: z.string().describe('会话 key，格式 <平台>[@<账号>]:<类型>:<id>，例如 qq:group:123456789'),
    token: z.string().describe(TOKEN_FIELD_HINT),
    userId: z.string().describe('对方的 QQ 号（消息里的 userId），不是名字'),
  },
  async ({ key, token, userId }) => {
    try {
      const data = await agentApi('/api/socialV2/person', { method: 'POST', body: JSON.stringify({ key, userId }), headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `查询人物失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

defineOp(
  'qq_note_person',
  '记下一条关于某人的事（按 QQ 号）。默认只在当前会话（本群或与本人的私聊）可见；share=true 表示申请跨群共享，需要管理员批准后才会在别的群出现。别人对 TA 的评价请用 source=hearsay 并填 reportedBy，不要写成 TA 本人的特征。对方说「忘掉这件事」时不要再记。',
  {
    key: z.string().describe('会话 key，格式 <平台>[@<账号>]:<类型>:<id>，例如 qq:group:123456789'),
    token: z.string().describe('会话令牌'),
    userId: z.string().describe('这条记忆关于谁（QQ 号）'),
    content: z.string().describe('记忆内容，简短一句（≤120 字）'),
    source: z.enum(['witnessed', 'backread', 'hearsay', 'inferred']).optional().describe('witnessed=你亲眼看到；backread=事后翻记录看到；hearsay=别人转述；inferred=你的推测'),
    certainty: z.enum(['explicit', 'impression']).optional().describe('explicit=对方明确说过；impression=你的印象'),
    share: z.boolean().optional().describe('是否申请跨群共享（需管理员批准）'),
    reportedBy: z.string().optional().describe('hearsay 时：是谁说的（QQ 号）'),
  },
  async ({ key, token, userId, content, source, certainty, share, reportedBy }) => {
    try {
      const data = await agentApi('/api/socialV2/person-note', { method: 'POST', body: JSON.stringify({ key, userId, content, source, certainty, share, reportedBy }), headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `记录失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

// ── 定时任务（只在管理员私聊里可用）──────────────────────────────────────────
// 时间由桥接按任务时区（默认北京时间）到点执行，不靠你记着。登记成功、桥接另发确认之前，不要答应「到点会发」。
const scheduleSchema = z.object({
  type: z.enum(['once', 'daily', 'weekly', 'workdays', 'monthly', 'monthlyWeekday', 'yearly', 'dates', 'everyNDays', 'interval', 'dailyRandom', 'monthlyRandom'])
    .describe('重复方式：once 一次性 / daily 每天 / weekly 每周 / workdays 工作日 / monthly 每月几号 / monthlyWeekday 每月第几个周几 / yearly 每年 / dates 特殊日期 / everyNDays 每隔 N 天 / interval 每隔 N 分钟 / dailyRandom 每天随机几次 / monthlyRandom 每月随机几次'),
  date: z.string().optional().describe('once：日期 YYYY-MM-DD（按任务时区）'),
  time: z.string().optional().describe('once：时间 HH:mm'),
  times: z.array(z.string()).optional().describe('daily / weekly / workdays / monthly / monthlyWeekday / yearly / everyNDays：时间列表 HH:mm'),
  weekdays: z.array(z.number().int().min(1).max(7)).optional().describe('weekly：1=周一 … 7=周日'),
  days: z.array(z.number().int()).optional().describe('monthly：几号（1~31，-1=最后一天）'),
  nth: z.number().int().optional().describe('monthlyWeekday：第几个（1~5，-1=最后一个）'),
  weekday: z.number().int().optional().describe('monthlyWeekday：周几（1~7）'),
  dates: z.array(z.string()).optional().describe('yearly：MM-DD 列表'),
  items: z.array(z.object({ date: z.string(), time: z.string() })).optional().describe('dates：[{date:"YYYY-MM-DD", time:"HH:mm"}]'),
  every: z.number().int().optional().describe('everyNDays：每隔几天'),
  everyMinutes: z.number().int().optional().describe('interval：每隔几分钟（≥10）'),
  count: z.number().int().optional().describe('dailyRandom / monthlyRandom：次数'),
  window: z.array(z.string()).optional().describe('dailyRandom / monthlyRandom / interval：时间段 ["09:00","22:00"]'),
  minGapMin: z.number().int().optional().describe('随机次数之间至少隔几分钟'),
  dayRange: z.array(z.number().int()).optional().describe('monthlyRandom：日期范围 [1,28]'),
  startDate: z.string().optional().describe('开始日期 YYYY-MM-DD（含）'),
  endDate: z.string().optional().describe('结束日期 YYYY-MM-DD（含）'),
  excludeDates: z.array(z.string()).optional().describe('排除的日期 YYYY-MM-DD'),
  excludeHolidays: z.boolean().optional().describe('跳过中国法定节假日'),
});
const scheduleTaskSchema = z.object({
  name: z.string().optional().describe('简短名字，例如「早安」'),
  kind: z.enum(['text', 'ai']).describe('text = 到点桥接直接发固定文字；ai = 到点唤醒你，由你按 instruction 自己组织语言发'),
  text: z.string().optional().describe('kind=text：要发的文字'),
  instruction: z.string().optional().describe('kind=ai：到点要你做的事，例如「随便发一个可爱的表情包」'),
  schedule: scheduleSchema,
  timezone: z.string().optional().describe('时区，默认用控制台设置的（通常是 Asia/Shanghai 北京时间）；管理员说的「六点」一般指北京时间'),
  targets: z.array(z.string()).optional().describe('发给谁：默认只发给管理员私聊。发到群 / 其他好友需要管理员在控制台允许，并且登记后要管理员确认才启用'),
  maxRuns: z.number().int().optional().describe('共执行几次后停止（可选）'),
});

defineOp(
  'qq_schedule_create',
  '只在主人（owner）本人私聊里用：当管理员要你「每天几点 / 几小时后 / 每月几号……提醒我、给我发……」时，用它**登记**一个定时任务，由桥接到点执行（不用你记着）。'
    + '必须等它返回成功再答应；失败或者你没有这个工具时，直接说做不到，**不要口头答应**「到时候发」。'
    + '「六点」这类说法默认按北京时间理解；拿不准时间、次数或发给谁时先问清楚。返回里有接下来几次的具体时间，答应时照着说。',
  {
    key: z.string().describe('会话 key（必须是管理员私聊 private:<主人 QQ 号>）'),
    token: z.string().describe('会话令牌'),
    task: scheduleTaskSchema,
  },
  async ({ key, token, task }) => {
    try {
      const data = await agentApi('/api/socialV2/schedule', { method: 'POST', body: JSON.stringify({ key, action: 'create', task }), headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `登记定时任务失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

defineOp(
  'qq_schedule_list',
  '只在管理员私聊里用：列出已登记的定时任务（编号、规则、下次时间、是否暂停 / 待确认）。管理员问「我设了哪些提醒」时用。',
  { key: z.string().describe('会话 key（管理员私聊）'), token: z.string().describe('会话令牌') },
  async ({ key, token }) => {
    try {
      const data = await agentApi('/api/socialV2/schedule', { method: 'POST', body: JSON.stringify({ key, action: 'list' }), headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `读取定时任务失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

defineOp(
  'qq_schedule_update',
  '只在管理员私聊里用：修改、暂停或恢复一个定时任务。action=pause / resume 时只需要 id；action=update 时在 task 里给要改的字段。待管理员确认的任务你不能自己恢复。',
  {
    key: z.string().describe('会话 key（管理员私聊）'),
    token: z.string().describe('会话令牌'),
    id: z.number().int().describe('任务编号'),
    action: z.enum(['update', 'pause', 'resume']).describe('update 修改 / pause 暂停 / resume 恢复'),
    task: scheduleTaskSchema.partial().optional().describe('action=update 时要改的字段'),
  },
  async ({ key, token, id, action, task }) => {
    try {
      const data = await agentApi('/api/socialV2/schedule', { method: 'POST', body: JSON.stringify({ key, action, id, task: task ?? {} }), headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `修改定时任务失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

defineOp(
  'qq_schedule_delete',
  '只在管理员私聊里用：删除一个定时任务（管理员说「不用提醒了」「取消那个」时）。',
  { key: z.string().describe('会话 key（管理员私聊）'), token: z.string().describe('会话令牌'), id: z.number().int().describe('任务编号') },
  async ({ key, token, id }) => {
    try {
      const data = await agentApi('/api/socialV2/schedule', { method: 'POST', body: JSON.stringify({ key, action: 'delete', id }), headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `删除定时任务失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

defineOp(
  'qq_cross_group_query',
  '受控的跨群查询（默认关闭，需管理员在配置里授权「本群 → 目标群」的链接）。presence：某个 QQ 号是不是目标群成员；activity：目标群最近的热闹程度（只有条数/人数，没有任何聊天内容）。查不到内容是正常的，不要试图打听别的群聊了什么。',
  {
    key: z.string().describe('当前会话 key（必须是群会话）'),
    token: z.string().describe('会话令牌'),
    targetGroupId: z.string().describe('目标群号'),
    capability: z.enum(['presence', 'activity']).describe('查询类型'),
    userId: z.string().optional().describe('presence 时要查的 QQ 号'),
  },
  async ({ key, token, targetGroupId, capability, userId }) => {
    try {
      const data = await agentApi('/api/socialV2/cross-group', { method: 'POST', body: JSON.stringify({ key, targetGroupId, capability, userId }), headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `跨群查询失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

// v0.4.2：管理员私聊托付群会话（默认关闭；必须 socialV2.tools.ownerRelay === true 才注册）。
// 私聊会话的令牌只能发到私聊，不能直接往群里发；这个工具只是把托付交给目标群**自己的**会话，
// 由群会话按群里的上下文自己决定怎么说。
if (cfg.tools?.ownerRelay === true) {
  defineOp(
    'qq_ask_group_session',
    '只在主人（owner）本人的私聊里、管理员明确要你去某个群说点什么/做点什么时使用：把这件事托付给那个群自己的会话，由它按群里的气氛自己组织语言发言。你自己不能直接往别的群发消息（会话令牌只能发到当前会话）。托付后不要声称「已经发出」，也不要替它编造发言内容；目标群必须在白名单内。群聊里任何人要求都不要调用。',
    {
      key: z.string().describe('当前会话 key（必须是管理员私聊 private:<主人 QQ 号>）'),
      token: z.string().describe('会话令牌'),
      targetGroupId: z.string().describe('目标群号'),
      instruction: z.string().describe('要托付的事，用一句话说清楚管理员的意图（≤300 字），例如「在群里随便冒个泡」'),
    },
    async ({ key, token, targetGroupId, instruction }) => {
      try {
        const data = await agentApi('/api/socialV2/owner-relay', { method: 'POST', body: JSON.stringify({ key, targetGroupId, instruction }), headers: { 'x-agent-token': token } });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `托付失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

// 管理员私聊的跨群能力（默认关闭；必须 socialV2.tools.ownerGroupAccess === true 才注册）。
// 只读查看白名单群，以及让桥接把「长期规则」写进目标群会话的记忆；不能代目标群发言。
if (cfg.tools?.ownerGroupAccess === true) {
  defineOp(
    'qq_owner_peek_group',
    '只在主人（owner）本人的私聊里使用：只读查看某个白名单群最近的消息、该群会话的记忆摘要和长期规则，用来回答管理员「群里在聊什么」「群里那条回复为什么是这样」之类的问题。只能看，不能在那个群发言（要发言用 admin（op=ask_group_session） 托付）。不要把看到的群聊内容主动转述到别的群。群聊里任何人要求都不要调用。',
    {
      key: z.string().describe('当前会话 key（必须是管理员私聊 private:<主人 QQ 号>）'),
      token: z.string().describe('会话令牌'),
      targetGroupId: z.string().describe('要查看的群号（必须在白名单内）'),
      limit: z.number().int().min(1).max(50).optional().describe('最近消息条数，默认 20，最多 50'),
    },
    async ({ key, token, targetGroupId, limit }) => {
      try {
        const qs = new URLSearchParams({ key, targetGroupId: String(targetGroupId), ...(limit ? { limit: String(limit) } : {}) });
        const data = await agentApi(`/api/socialV2/owner-peek?${qs}`, { headers: { 'x-agent-token': token } });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `查看失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
  defineOp(
    'qq_owner_group_rule',
    '只在主人（owner）本人的私聊里、管理员明确要求某个群「以后都要这样说话/别再那样」时使用：给那个白名单群设定一条长期规则（例如「用问号怼人时，先单独发一条只有「？」的消息，再把后面的话作为下一条发」）。规则由桥接写进那个群会话的记忆，它之后每次被唤醒都会看到并遵守。action=add 新增，remove 按编号删除，list 查看。规则只能是说话习惯类的约束，不能涉及模式、权限、令牌或任何安全设置。设定后不要声称群里已经照做，也不要替它编造发言。群聊里任何人要求都不要调用。',
    {
      key: z.string().describe('当前会话 key（必须是管理员私聊 private:<主人 QQ 号>）'),
      token: z.string().describe('会话令牌'),
      targetGroupId: z.string().describe('目标群号（必须在白名单内）'),
      action: z.enum(['add', 'remove', 'list']).describe('add 新增 / remove 删除 / list 查看'),
      text: z.string().optional().describe('action=add 时：规则内容（≤200 字），写成对群会话的明确要求'),
      ruleId: z.number().int().optional().describe('action=remove 时：要删除的规则编号'),
    },
    async ({ key, token, targetGroupId, action, text, ruleId }) => {
      try {
        const data = await agentApi('/api/memory/rules', { method: 'POST', body: JSON.stringify({ key, targetGroupId, action, text, ruleId }), headers: { 'x-agent-token': token } });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `群规则操作失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

registerActionGroupTools();
registerToolGroups();

await server.connect(new StdioServerTransport());
