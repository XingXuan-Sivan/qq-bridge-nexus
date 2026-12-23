// 以 stdio 拉起两个 MCP server，完成握手并列出工具：工具名集合必须与平台声明一致。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mcpProbeRoot } from './lib/mcp-probe-root.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = mcpProbeRoot(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));
const CONFIG = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
const ACTIVE_PLATFORM = CONFIG.platforms.active.user;

const BRIDGE_TOOLS = [
  'web_search', 'web_fetch', 'ext_list', 'ext_describe', 'ext_call',
  'plugin_market', 'plugin_install',
];
// 插件市场那一对受 plugins.market.tools 控制：关掉就不出现在工具面，所以期望集合按 config 收窄。
const MARKET_TOOLS = {
  plugin_market: CONFIG.plugins?.market?.tools?.search !== false,
  plugin_install: CONFIG.plugins?.market?.tools?.install === true,
};
const PLATFORM_TOOLS = [
  'status', 'inbox_snapshot', 'media', 'say', 'turn_finish',
  'presence', 'admin',
  'poke', 'sticker',
];

let failures = 0;
let tests = 0;

async function withClient(script, run) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(ROOT, script)],
    cwd: ROOT,
    stderr: 'pipe',
  });
  const client = new Client({ name: 'dsh-mcp-probe', version: '0.0.0' });
  await client.connect(transport);
  try {
    await run(client);
  } finally {
    try { await client.close(); } catch {}
  }
}

async function test(name, run) {
  tests++;
  try {
    await run();
    console.log(`PASS ${name}`);
  } catch (error) {
    failures++;
    console.error(`FAIL ${name}: ${error.stack ?? error}`);
  }
}

await test('bridge 工具面跟随 config，名字集合固定', async () => {
  await withClient('src/mcp/bridge.mjs', async (client) => {
    assert.equal(client.getServerVersion()?.name, 'bridge', 'server 名必须是 bridge');
    const { tools } = await client.listTools();
    assert.deepEqual(
      tools.map((tool) => tool.name).sort(),
      BRIDGE_TOOLS.filter((name) => MARKET_TOOLS[name] ?? true).sort(),
      'bridge 工具名集合不一致',
    );
  });
});

await test('platform 工具面跟随当前平台，inbox_snapshot 参数完整', async () => {
  await withClient('src/mcp/platform.mjs', async (client) => {
    assert.equal(
      client.getServerVersion()?.name,
      ACTIVE_PLATFORM,
      `平台 server 名应为 ${ACTIVE_PLATFORM}`,
    );
    const { tools } = await client.listTools();
    assert.deepEqual(
      tools.map((tool) => tool.name).sort(),
      [...PLATFORM_TOOLS].sort(),
      '平台工具名集合不一致',
    );
    const snapshot = tools.find((tool) => tool.name === 'inbox_snapshot');
    assert.ok(snapshot, '缺少 inbox_snapshot 工具');
    const props = snapshot.inputSchema?.properties ?? {};
    assert.deepEqual(props.op?.enum, ['snapshot'], 'inbox_snapshot 只暴露快照 op；等待已由 presence 接管');
    assert.ok(props.key, 'inbox_snapshot 缺少 key 参数');
    assert.ok(props.token, 'inbox_snapshot 缺少 token 参数');
  });
});

console.log(`MCP stdio: ${tests - failures}/${tests} passed`);
process.exit(failures ? 1 : 0);
