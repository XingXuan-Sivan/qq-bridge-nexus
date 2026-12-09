// 平台动作 MCP server（stdio）：把当前用户平台的动作投影成工具，交给执行体。
//
// 这里不写任何平台细节：平台 id 从配置读，动作从声明表读，能力位从 platform.yml 读。
// 工具面只有一份来源（src/actions/registry.mjs），本文件只负责把它挂到 MCP 上，
// 外加一个平台自带的只读探活工具（status）。
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { activeUserPlatformId, configViews } from '../config/platforms.mjs';
import { PLATFORMS_ROOT } from '../profiles/paths.mjs';
import { readPlatformActions, readPlatformScheduling } from '../platforms/index.mjs';
import { productVersion } from '../lib/pkg-version.mjs';
import { getConfig } from '../actions/execute.mjs';
import { reportDeclaredIssues, resolve } from '../actions/registry.mjs';
import { registerTools, toolSpecs } from '../actions/project.mjs';

// 用户在平台适配器里声明的动作组随适配器一起注册：这里是独立进程，
// 不经过桥接的装配点，所以先把用户平台侧注册表装起来，再读动作表。
await import('../user-side/builtin.mjs');

const cfg = getConfig();
const platformId = activeUserPlatformId(cfg);

/**
 * 平台网关的只读探活：能连上、账号是谁。
 *
 * 只探测、不部署：本程序永不安装、复制、打包或自动启动平台组件，也不代用户启停进程。
 * 连不上时给一句能照着做的提示，而不是替用户去启动它。
 */
async function status() {
  const { userPlatform } = configViews(cfg);
  const httpUrl = String(userPlatform.httpUrl ?? '').replace(/\/+$/, '');
  if (!httpUrl) return { reachable: false, hint: '当前平台没有配置 HTTP 端点：先在控制台的平台配置里填好地址。' };
  const token = userPlatform.accessToken ?? '';
  try {
    const res = await fetch(`${httpUrl}/get_login_info`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(5000)
    });
    if (!res.ok) {
      const hint = res.status === 426 ? '（HTTP 426：地址可能指向了 WebSocket 端口，请改成 HTTP API 地址）' : '';
      return { reachable: false, httpStatus: res.status, ...(hint ? { hint } : {}) };
    }
    const body = await res.json();
    if (body?.status === 'ok' && body?.retcode === 0) {
      return { reachable: true, online: true, userId: body.data?.user_id, nickname: body.data?.nickname };
    }
    return { reachable: true, online: false, retcode: body?.retcode, wording: body?.wording };
  } catch (error) {
    return {
      reachable: false,
      error: String(error?.message ?? error),
      hint: '平台网关不可达：请自行启动平台组件（本程序不代装、不代启），并检查控制台里当前平台的地址与端口。'
    };
  }
}

const server = new McpServer({ name: platformId || 'platform', version: productVersion() });

server.tool(
  'status',
  '检查当前平台的网关是否在线（只读探活）。返回可达性、账号信息；不可达时给出可操作的提示。',
  {},
  async () => ({ content: [{ type: 'text', text: JSON.stringify(await status(), null, 2) }] })
);

// `presence` 由预设派生（`presence.requestMs > 0` 时补一个能力位），平台档案不声明它。
function declaredWithPreset(platform) {
  const declared = readPlatformActions({ root: PLATFORMS_ROOT, id: platform });
  const requestMs = Number(readPlatformScheduling({ root: PLATFORMS_ROOT, id: platform })?.config?.presence?.requestMs) || 0;
  if (requestMs <= 0) return declared;
  return {
    ...declared,
    supports: [...declared.supports, { id: 'presence', label: '在场' }],
    flags: new Set([...declared.flags, 'presence']),
  };
}

const declared = declaredWithPreset(platformId);
reportDeclaredIssues({ platform: platformId, cfg, declared });

registerTools(server, toolSpecs(resolve({ platform: platformId, cfg, declared })));

await server.connect(new StdioServerTransport());
