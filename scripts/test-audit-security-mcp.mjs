// 安全审计：两个 MCP server（bridge / platform）的「来源」与「行为」。
//
// 重构后工具面只剩一份来源（src/actions/registry.mjs），旧的 5 个 server 与工具目录表
// 一起删除，所以审计对象收缩为两个入口：
//   · 文本断言查「没有第二条安全通道」——抓取必须走 safe-fetch、两处都不许起子进程、
//     平台工具只能来自动作声明；
//   · 子进程 stdio 探测查真实工具面与真实拒绝行为（不再用 vm 假 transport 模拟）。
// 工具名集合与 scripts/test-mcp-servers-stdio.mjs 是同一份契约：那边管「能不能起来」，
// 这里管「起来之后会不会越界」，两份清单不许各自漂移。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import groups from '../src/actions/groups/index.mjs';
import { groupsOf, resolve } from '../src/actions/registry.mjs';
import { readPlatformActions } from '../src/platforms/index.mjs';
import { PLATFORMS_ROOT } from '../src/profiles/paths.mjs';
// 平台动作组（拍一拍、表情包…）由适配器在注册表里登记；能力位覆盖检查必须把它们算进去。
import '../src/user-side/adapters/qq/actions.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const ACTIVE_PLATFORM = (() => {
  try {
    return JSON.parse(read('config.json').replace(/^\uFEFF/, '')).platforms.active.user;
  } catch {
    return 'qq';
  }
})();

// 插件市场那一对受 plugins.market.tools 控制：关掉就不出现在工具面，期望集合按 config 收窄。
const MARKET_TOOLS = (() => {
  try {
    const tools = JSON.parse(read('config.json').replace(/^\uFEFF/, '')).plugins?.market?.tools ?? {};
    return { plugin_market: tools.search !== false, plugin_install: tools.install === true };
  } catch {
    return { plugin_market: true, plugin_install: false };
  }
})();

// bridge：与平台无关的通用工具。平台 server：核心 7 组 + 平台动作组 + 只读探活 status
// （拍一拍/表情包是平台动作组，平台 server 起来时先装用户平台侧注册表再读动作表）。
const BRIDGE_TOOLS = [
  'ext_call', 'ext_describe', 'ext_list', 'media_inspect',
  'media_read', 'media_save', 'plugin_install', 'plugin_market',
  'web_fetch', 'web_search',
];
const PLATFORM_TOOLS = ['status', ...groupsOf('qq').map((group) => group.key)].sort();

/** 以 stdio 拉起 server，完成握手后交还 client；结束时必定关掉子进程。 */
async function withServer(script, run) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(ROOT, script)],
    cwd: ROOT,
    stderr: 'pipe',
  });
  const client = new Client({ name: 'security-audit-probe', version: '0.0.0' });
  await client.connect(transport);
  try {
    await run(client);
  } finally {
    try { await client.close(); } catch {}
  }
}

/** 从 stdio 冒烟脚本里取出它钉住的工具名单，用来防「两份清单各自漂移」。 */
function toolsPinnedBy(scriptRel, constName) {
  const source = read(scriptRel).replace(/\r\n/g, '\n');
  const block = source.match(new RegExp(`const ${constName} = \\[([\\s\\S]*?)\\];`));
  assert.ok(block, `${scriptRel} 里找不到 ${constName}：契约清单被改名了`);
  return [...block[1].matchAll(/'([a-z_]+)'/g)].map((match) => match[1]).sort();
}

test('bridge 的网页抓取只有 safe-fetch 一条通道，内网/本机在解析期就被拒', async () => {
  const bridge = read('src/mcp/bridge.mjs');
  assert.match(bridge, /import \{ safeFetch \} from '\.\.\/safe-fetch\.js';/,
    'web_fetch 必须走仓库自己的 safe-fetch');
  assert.match(bridge, /const result = await safeFetch\(url\);/, 'web_fetch 的回调里必须真的调 safeFetch(url)');
  // 只允许调本机桥接 API（bridgeBase()）：模型给的 URL 不得直接交给 fetch。
  const modelUrls = [...bridge.matchAll(/safeFetch\(/g)].length;
  assert.equal(modelUrls, 1, `safeFetch 只有 web_fetch 一处入口，实际 ${modelUrls} 处`);
  assert.doesNotMatch(bridge, /from 'node:https?'/, '不得自己发 HTTP：抓取加固全在 safe-fetch.js');
  assert.doesNotMatch(bridge, /\bexec(Sync|File)?\s*\(|\bspawn(Sync)?\s*\(/, '不得执行本机命令');

  // 加固的下限：协议白名单、URL 凭据、本机名、私网 IP、解析后再校验。
  const safe = read('src/safe-fetch.js');
  assert.match(safe, /if \(!\[\s*'http:',\s*'https:'\s*\]\.includes\(url\.protocol\)\)/, '只允许 http/https');
  assert.match(safe, /if \(url\.username \|\| url\.password\) throw new Error\('URL 不能包含凭据'\)/);
  assert.match(safe, /h === 'localhost' \|\| h\.endsWith\('\.localhost'\) \|\| h\.endsWith\('\.local'\)/, '本机/局域网名要拒');
  assert.match(safe, /if \(isPrivateIp\(h\)\) throw new Error\('禁止访问内网\/本机地址'\)/, 'IPv4/IPv6 字面量要拒');
  assert.match(safe, /throw new Error\('域名解析到内网\/本机地址，已阻止'\)/, 'DNS 结果必须逐个校验（防 DNS rebinding）');
  assert.match(safe, /export function isPrivateIp\(ip\)/, '私网判定要可被单测/复用');
  assert.match(safe, /if \(isPrivateIp\(address\)\)/, '要校验的是解析出的**地址**，不只是字面量');

  // 真实调用：这些 URL 一个都不该发出去，必须是工具错误。
  await withServer('src/mcp/bridge.mjs', async (client) => {
    assert.equal(client.getServerVersion()?.name, 'bridge');
    for (const url of [
      'http://127.0.0.1:1/',
      'http://localhost:1/',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]:1/',
      'http://10.0.0.1/',
      'file:///etc/passwd',
    ]) {
      const result = await client.callTool({ name: 'web_fetch', arguments: { url } });
      assert.equal(result.isError, true, `${url} 必须被拒（拿到结果就等于穿透了内网）`);
      assert.match(result.content[0].text, /内网|本机|http\/https/,
        `${url} 的拒绝理由要可读：${result.content[0].text}`);
    }
    // 空查询不进搜索通道。
    const empty = await client.callTool({ name: 'web_search', arguments: { query: '[CQ:at,qq=1]\n ' } });
    assert.equal(empty.isError, true, '清洗后为空的查询必须直接拒，不调搜索模块');
  });
});

test('两个 server 都不 import 子进程/命令执行能力', () => {
  for (const rel of ['src/mcp/bridge.mjs', 'src/mcp/platform.mjs']) {
    const source = read(rel);
    assert.doesNotMatch(source, /child_process/, `${rel} 不得引用 child_process`);
    assert.doesNotMatch(source, /\bexec(Sync|File)?\s*\(|\bspawn(Sync)?\s*\(|execFileSync\s*\(/,
      `${rel} 不得直接执行命令`);
    assert.doesNotMatch(source, /from 'node:vm'/, `${rel} 不得在进程内 eval/开 VM 跑外部代码`);
  }
});

test('platform server 的工具只来自 src/actions，没有任何数据库/shell 能力', () => {
  const platform = read('src/mcp/platform.mjs');
  // 自己只注册一个只读探活工具；其余全部由动作声明投影出来。
  const ownTools = [...platform.matchAll(/server\.tool\(\s*'([a-z_]+)'/g)].map((match) => match[1]);
  assert.deepEqual(ownTools, ['status'], `platform.mjs 只允许自己注册 status，实际 ${ownTools.join(', ')}`);
  assert.match(platform, /return withPresencePolicy\(declared, readPlatformScheduling\(/,
    '工具进程与桥接应共用同一个在场能力投影');
  assert.match(platform, /const declared = declaredWithPreset\(platformId\);/,
    '能力声明必须先按平台预设派生');
  assert.match(platform, /reportDeclaredIssues\(\{ platform: platformId, cfg, declared \}\)/,
    '启动自检必须使用派生后的声明');
  assert.match(platform, /registerTools\(server, toolSpecs\(resolve\(\{ platform: platformId, cfg, declared \}\)\)\)/,
    '工具面必须来自注册表投影');
  assert.match(platform, /import \{ reportDeclaredIssues, resolve, withPresencePolicy \} from '\.\.\/actions\/registry\.mjs';/);
  assert.match(platform, /import \{ registerTools, toolSpecs \} from '\.\.\/actions\/project\.mjs';/);
  assert.doesNotMatch(platform, /sqlite|better-sqlite|node:sqlite/i, '平台 server 不得直连数据库');
  assert.doesNotMatch(platform, /shell|powershell|bash -c/i, '平台 server 不得有 shell 能力');
});

test('platform.yml 的能力位与动作声明互相覆盖（没有永远 unsupported 的 op）', () => {
  const declared = readPlatformActions({ root: PLATFORMS_ROOT, id: ACTIVE_PLATFORM });
  const required = new Set();
  // 核心组 + 该平台注册的动作组：两边都从声明里写 requires。
  for (const group of groupsOf(ACTIVE_PLATFORM)) {
    for (const op of group.ops) for (const flag of op.requires) required.add(flag);
  }
  // 内置插件声明的动作同样消费能力位（插件在运行时才注册，这里读清单静态补齐）。
  const builtinDir = path.join(ROOT, 'builtin-plugins');
  for (const id of fs.readdirSync(builtinDir)) {
    const manifestPath = path.join(builtinDir, id, 'plugin.json');
    if (!fs.existsSync(manifestPath)) continue;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    for (const op of manifest.actions?.ops ?? []) for (const flag of op.requires ?? []) required.add(flag);
  }
  assert.ok(required.size >= 20, `动作声明至少用掉 20 个能力位，实际 ${required.size}`);

  // 正向：声明用到的能力位，平台必须先声明 —— 否则该 op 永远 unsupported。
  // `presence` 由预设派生（`presence.requestMs > 0` 时由 actionResolved 合成），不是 platform.yml 声明的。
  const derived = new Set(['presence']);
  for (const flag of required) {
    if (derived.has(flag)) continue;
    assert.ok(declared.flags.has(flag),
      `动作声明用到能力位 ${flag}，但 platform.yml 的 actions.supports 没声明它（该 op 会永远 unsupported）`);
  }
  // 反向：平台声明的能力位必须有动作消费 —— 否则是死声明，会误导控制台。
  for (const id of declared.flags) {
    assert.ok(required.has(id), `platform.yml 声明了 ${id}，但没有任何动作 require 它（死声明）`);
  }
  // defaultOff 只能是已声明能力位的子集。
  for (const id of declared.defaultOff) {
    assert.ok(declared.flags.has(id), `defaultOff 里的 ${id} 不在 supports 里`);
  }
  assert.ok(declared.reactions.length > 0, '平台要声明自己的反应种类（say 的 reactions 参数靠它）');

  // 结论落到行为上：当前平台没有任何一个 op 落在 unsupported。
  // `presence` 组由预设派生，静态 `resolve()` 看不到派生位，这里跳过。
  const resolved = resolve({ platform: ACTIVE_PLATFORM });
  for (const group of resolved.groups) {
    if (group.key === 'presence') continue;
    for (const op of group.ops) {
      assert.notEqual(op.state, 'unsupported', `${group.key}.${op.op} 在 ${ACTIVE_PLATFORM} 上 unsupported：${op.why}`);
    }
  }
});

test('bridge 工具面：10 个通用工具（插件安装那一对要会话令牌），与 stdio 冒烟脚本同一份清单', async () => {
  await withServer('src/mcp/bridge.mjs', async (client) => {
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name).sort();
    const enabled = BRIDGE_TOOLS.filter((name) => MARKET_TOOLS[name] ?? true);
    assert.deepEqual(names, enabled, 'bridge 工具面变了：先改这里，再确认 DSH 的 .mcp.json 与提示词');
    assert.deepEqual(toolsPinnedBy('scripts/test-mcp-servers-stdio.mjs', 'BRIDGE_TOOLS'), BRIDGE_TOOLS,
      '两份工具清单漂移了：test-mcp-servers-stdio.mjs 与这里必须一致');
    // 只读：没有任何写文件/发送/执行类工具混进来。
    for (const name of names) {
      assert.doesNotMatch(name, /send|write|delete|exec|shell|upload/, `${name} 不该出现在只读 server 里`);
    }
  });
});

test('平台工具面：只来自动作声明，且旧的免令牌读工具不再注册', async () => {
  await withServer('src/mcp/platform.mjs', async (client) => {
    assert.equal(client.getServerVersion()?.name, ACTIVE_PLATFORM, 'server 名必须是当前平台 id');
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name).sort();
    assert.deepEqual(names, PLATFORM_TOOLS,
      '平台工具面必须等于核心动作组 + status（组内动作走 op，不各自成一个工具）');
    assert.deepEqual(toolsPinnedBy('scripts/test-mcp-servers-stdio.mjs', 'PLATFORM_TOOLS'), PLATFORM_TOOLS,
      '两份工具清单漂移了：test-mcp-servers-stdio.mjs 与这里必须一致');
    // 回归：旧的无令牌只读工具会把白名单群名与群成员名单直接注入模型上下文。
    for (const legacy of [
      'qq_list_groups', 'qq_get_group_members', 'qq_get_group_history',
      'read_messages', 'conversation_state', 'qq_send_message', 'qq_status',
    ]) {
      assert.equal(names.includes(legacy), false, `${legacy} 不得再注册（读群只走带会话令牌的 inbox_snapshot）`);
    }
  });
});

// 会话令牌只有一条传递路径：桥接只从 x-agent-token 头读。请求体里的 token 不再参与认证，
// 唯一允许保留的 body.token 是 rotate-token 的「新令牌」输入（它不是凭据，是要写入的值）。
test('bridge reads the agent token only from x-agent-token', () => {
  const source = read('src/bridge.js');
  assert.match(source, /const agentTokenOf = \(req\) => String\(req\.headers\?\.\['x-agent-token'\] \?\? ''\)\.trim\(\)/);
  const bodyReads = source.match(/body\.token\b/g) ?? [];
  assert.equal(bodyReads.length, 1, `body.token 只剩 rotate 新令牌那一处，实际 ${bodyReads.length} 处`);
});
