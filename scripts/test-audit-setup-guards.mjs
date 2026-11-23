// Execute both real preset plugins against a captured tools service, without DSH/QQ.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let failures = 0;
const BUNDLE = path.join(root, 'artifacts/dsh/qq-agent-presets');
// 守卫与闸门的权威实现各只有一份（artifacts/dsh/qq-agent-presets/，由 render.yml 的对应行引用）。
const guardMod = await import(pathToFileURL(path.join(BUNDLE, 'qq-tool-restrict.mjs')).href);
const gateMod = await import(pathToFileURL(path.join(BUNDLE, 'qq-approval-gate.mjs')).href);
assert.equal(typeof guardMod.apply, 'function');
assert.equal(typeof gateMod.apply, 'function');
assert.deepEqual(guardMod.inject, ['tools', 'sessions', 'sandboxPolicy'], '守卫要会话与沙箱策略，不要 agent.session');
assert.deepEqual(gateMod.inject, ['tools', 'sessions', 'permissionPresets', 'sandboxPolicy']);

const CHAT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-chat-ws-'));
fs.writeFileSync(path.join(CHAT_ROOT, '.qq-bridge-chat-workspace'), '', 'utf8');
const PRIVATE_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-private-ws-'));

/**
 * 假 ctx：`Agent` 只有 `id`，`Session` 按 SessionHeader 形状（cwd 可缺省）。
 * 执行体的 `sandboxPolicy.resolve({ session })` 用会话 cwd 作为 workspace-write 边界。
 */
function fakeCtx({
  workspaceRoot = PRIVATE_ROOT,
  cwd = workspaceRoot,
  preset = 'workspace-write',
  spec = { sandbox: 'workspace-write', approval: 'ask' },
  knownSession = true,
} = {}) {
  const header = { version: 1, id: 'sid-1', createdAt: 0, isSeeded: false };
  if (cwd !== null) header.cwd = cwd;
  const session = { header, id: 'sid-1' };
  return {
    sessions: { get: (id) => (knownSession && id === 'sid-1' ? session : undefined) },
    sandboxPolicy: {
      resolve: (request) => ({
        mode: spec.sandbox,
        workspaceRoot: request?.session?.header?.cwd ?? workspaceRoot,
      }),
    },
    permissionPresets: {
      current: () => preset,
      resolve: (name) => {
        if (name === 'custom') throw new Error(`permission: unknown preset "${name}"`);
        return spec;
      },
    },
  };
}

function guardOf(ctx) {
  let guard;
  const restricted = [];
  guardMod.apply({
    ...ctx,
    tools: {
      restrict: ({ deny }) => restricted.push(...deny),
      guard: (callback) => { guard = callback; },
    },
  });
  return {
    restricted,
    call: (name, args = {}) => guard({ name, arguments: args, agent: { id: 'sid-1' } }),
    callAgentless: (name, args = {}) => guard({ name, arguments: args }),
  };
}

// ① 拿不到会话 = 不知道该放行什么：只有无害模型侧工具放行，其余一律拒（fail-closed）。
{
  const { restricted, call, callAgentless } = guardOf(fakeCtx({ knownSession: false }));
  assert.ok(restricted.includes('dev_install_package'), 'restrict 里要屏蔽宿主注入器族');
  for (const name of ['ask_user_question', 'todo_write']) {
    assert.equal(call(name), undefined, `无会话时仍放行 ${name}`);
    assert.equal(callAgentless(name), undefined, `无 agent 字段时仍放行 ${name}`);
  }
  for (const name of ['mcp__snowluma__qq_send_message', 'read', 'bash', '', null, 'dev_future_tool']) {
    assert.equal(typeof call(name), 'string', `无会话时必须拒绝 ${String(name)}`);
    assert.equal(typeof callAgentless(name), 'string', `无 agent 字段时必须拒绝 ${String(name)}`);
  }
  console.log('guard: no session -> fail-closed except harmless model tools');
}

// ② 群聊工作目录：QQ 平台工具与只读检索放行，本地执行面拒绝，路径不得越界。
{
  const { call } = guardOf(fakeCtx({ workspaceRoot: CHAT_ROOT }));
  for (const name of ['ask_user_question', 'todo_write', 'read', 'glob', 'grep',
    'mcp__snowluma__qq_send_message', 'mcp__snowluma-host__snowluma_status', 'mcp__web-search-safe__web_fetch']) {
    assert.equal(call(name), undefined, `群聊会话应放行 ${name}`);
  }
  for (const name of ['bash', 'pwsh', 'write', 'edit', 'create_worktree', 'dev_future_tool']) {
    assert.equal(typeof call(name), 'string', `群聊会话必须拒绝 ${name}`);
  }
  const outside = path.join(root, 'config.json');
  assert.equal(typeof call('read', { file_path: outside }), 'string', '群聊会话不得读工作目录外的文件');
  assert.equal(call('read', { file_path: path.join(CHAT_ROOT, 'inside.txt') }), undefined,
    '群聊会话可读本会话目录内的文件');
  console.log('guard: chat workspace allows QQ MCP + read-only tools, denies local execution');
}

// ③ 私聊会话：能力边界归执行体，守卫不再按沙箱模式反推工具表。
{
  const { call } = guardOf(fakeCtx({ workspaceRoot: PRIVATE_ROOT, spec: { sandbox: 'read-only', approval: 'ask' } }));
  assert.equal(call('bash'), undefined, '沙箱边界由执行体管，守卫不按模式拒绝 shell');
  assert.match(String(call('write', { file_path: path.join(root, 'config.json') })), /属于桥接\/DSH 的凭据或管理状态/,
    '受保护文件与权限无关，永远拒绝');
  assert.equal(typeof call('dev_inject_plugin'), 'string', '注入器族永远拒绝');
  assert.equal(typeof call('subagent'), 'string', '桥接恒拒项与权限无关');
  console.log('guard: capability boundary belongs to the executor, bridge keeps only its own rules');
}

// ④ 会话 cwd 缺省时，根目录回落到部署根——群聊判据不会误命中。
{
  const { call } = guardOf(fakeCtx({ workspaceRoot: PRIVATE_ROOT, cwd: null }));
  assert.equal(call('bash'), undefined, 'cwd 缺省不影响私聊放行判定');
  assert.equal(typeof call('read', { file_path: path.join(root, 'config.json') }), 'string',
    '部署根下没有群聊标记文件，仍按私聊口径（受保护文件另判）');
  console.log('guard: missing session cwd falls back to the deployment root');
}

// ⑤ 会话 cwd 与部署根不同时必须用会话 cwd——这正是权限条目切了却不生效的根因。
{
  const { call } = guardOf(fakeCtx({ workspaceRoot: PRIVATE_ROOT, cwd: CHAT_ROOT }));
  assert.equal(typeof call('bash'), 'string', '群聊判据来自会话 cwd，不是部署根');
  const gate = gateOf(fakeCtx({ workspaceRoot: PRIVATE_ROOT, cwd: CHAT_ROOT }));
  assert.equal((await gate.decide('bash')).kind, 'deny', '闸门同样按会话 cwd 判群聊');
  console.log('guard/gate: session cwd wins over the deployment root');
}

// ⑥ 闸门：单一询问者。只有「条目声明 ask + 无沙箱边界」才由桥接发起审批。
function gateOf(ctx) {
  let handler;
  gateMod.apply({
    ...ctx,
    on: (name, fn) => { assert.equal(name, 'tools/pre-execute'); handler = fn; },
  });
  return {
    decide: (name, args = {}, upstream = { kind: 'allow' }) =>
      handler({ name, arguments: args, agent: { id: 'sid-1' } }, async () => upstream),
  };
}

{
  const fullAsk = gateOf(fakeCtx({ spec: { sandbox: 'danger-full-access', approval: 'ask' }, preset: 'qq-full-ask' }));
  assert.equal((await fullAsk.decide('bash')).kind, 'ask', '完全访问 + ask：闸门代问');
  assert.match((await fullAsk.decide('bash')).reason, /条目 qq-full-ask/, '审批理由带条目名');
  assert.equal((await fullAsk.decide('bash', { sandbox_permissions: 'danger-full-access' })).kind, 'allow',
    '升权重试归执行体的审批通道');
  assert.equal((await fullAsk.decide('read', { file_path: path.join(PRIVATE_ROOT, 'a.txt') })).kind, 'allow',
    '只读检索不问');
  assert.equal((await fullAsk.decide('mcp__snowluma__qq_send_message')).kind, 'allow', 'QQ MCP 不问');
  assert.equal((await fullAsk.decide('subagent')).kind, 'deny', '桥接恒拒项仍然拒绝');

  const fullNever = gateOf(fakeCtx({ spec: { sandbox: 'danger-full-access', approval: 'never' }, preset: 'danger-full-access' }));
  assert.equal((await fullNever.decide('bash')).kind, 'allow', 'never：无人问，沙箱即边界');

  const bounded = gateOf(fakeCtx({ spec: { sandbox: 'workspace-write', approval: 'ask' } }));
  assert.equal((await bounded.decide('bash')).kind, 'allow', '执行体有边界：越界由它问');

  const readonly = gateOf(fakeCtx({ spec: { sandbox: 'read-only', approval: 'ask' } }));
  assert.equal((await readonly.decide('write')).kind, 'allow', '只读沙箱同样由执行体兜住');

  const chat = gateOf(fakeCtx({ workspaceRoot: CHAT_ROOT }));
  assert.equal((await chat.decide('bash')).kind, 'deny', '群聊会话一律拒需要本地执行能力的工具');
  assert.equal((await chat.decide('read', { file_path: path.join(CHAT_ROOT, 'a.txt') })).kind, 'allow', '群聊只读检索放行');

  const unknown = gateOf(fakeCtx({ knownSession: false }));
  assert.equal((await unknown.decide('bash')).kind, 'deny', '取不到会话 fail-closed');
  const custom = gateOf(fakeCtx({ preset: 'custom' }));
  assert.equal((await custom.decide('bash')).kind, 'deny', 'custom 条目 fail-closed');

  const upstreamDeny = await fullAsk.decide('bash', {}, { kind: 'deny', reason: 'upstream' });
  assert.equal(upstreamDeny.kind, 'deny', '上游已拒绝时不得放宽');
  console.log('gate: single asker — bridge asks only when the entry has ask and no sandbox boundary');
}

// ── state/ 权限收紧（Windows 上 mode 0o600 是空操作，必须动 ACL）的离线守卫 ──────────
// 这里只做"结构 + 编码"级断言：真正的 icacls/UAC 行为在这个环境里跑不了（沙箱禁止改 ACL），
// 而**假装测过**比不测更危险，所以明确只钉住下面这些不会骗人的事实。
{
  const helperPath = path.join(root, 'scripts/harden-state-acl.mjs');
  assert.ok(fs.existsSync(helperPath), 'ACL 收紧助手必须存在（start.bat 依赖它）');
  const helper = fs.readFileSync(helperPath, 'utf8');
  for (const needle of ['icacls', '/inheritance:r', '--elevated', 'isHardened', 'process.exit(0)']) {
    assert.ok(helper.includes(needle), `ACL 助手应包含 ${needle}`);
  }
  // 失败必须降级为非阻断：任何一条 sayAlways/console.log 之后都不得以非 0 退出。
  assert.ok(!/process\.exit\([1-9]/.test(helper), 'ACL 助手不得以非 0 退出码结束（否则会阻断启动）');
  // 提权递归防护：被自己拉起的那一次必须跳过提权重试。
  assert.ok(/!isElevatedRun/.test(helper), '提权重试必须被 --elevated 标记短路，防止递归');

  const bat = fs.readFileSync(path.join(root, 'start.bat'));
  const batText = bat.toString('latin1');
  const nonAscii = [...bat].filter((b) => b > 127).length;
  assert.equal(nonAscii, 0, 'start.bat 必须保持纯 ASCII（否则非 UTF-8 控制台会乱码）');
  assert.equal(batText.match(/(?<!\r)\n/g)?.length ?? 0, 0, 'start.bat 必须使用 CRLF');
  assert.ok(batText.includes('harden-state-acl.mjs'), 'start.bat 必须在启动桥接前调用 ACL 助手');
  // 助手必须排在 node src/bridge.js 之前，否则"启动时收紧"就不成立
  assert.ok(batText.indexOf('harden-state-acl.mjs') < batText.indexOf('node src/bridge.js'), 'ACL 助手必须先于桥接启动');
  console.log('state ACL hardening: helper is non-blocking, recursion-guarded, and wired into start.bat');
}

// ── 合规不变量 L6：AI 可达的代码**只探测、不部署、不启停** SnowLuma ──────────────────────
// v0.4.0：人亲手点击的本机控制中心可以按原样启动/停止用户自己的 SnowLuma（见 LICENSE 第三方说明与
// scripts/test-control-center.mjs 的 L6 断言）；本条仍然钉住「MCP 工具（AI 可达）不得有进程启停」。
// 依据：SnowLuma EULA §5.4（中文为准）
//   「除事先取得著作权人的书面授权外……不得复制、修改、单独再分发或再许可该组件。
//     将其并入第三方安装包或 Docker 镜像、**通过自动化脚本部署**，或者将其用于任何商业用途，
//     均须事先取得书面授权。」
// 2026-09-20：`start_snowluma` / `stop_snowluma` 与 `snowluma.allowProcessControl` 已整体移除。
// 这条测试**防止它们（或同类能力）被无意加回来**——本项目唯一一条"删掉的功能不许复活"的约束。
{
  const host = fs.readFileSync(path.join(root, 'src/mcp-host-server.js'), 'utf8');
  // ① 代码里不得再出现进程启停原语（注释中为记录原因可以提，故先剔掉纯注释行）
  const code = host.split('\n')
    .filter((l) => !l.trim().startsWith('//') && !l.trim().startsWith('*'))
    .join('\n');
  for (const bad of ['spawn(', 'taskkill', 'execFileSync', 'child_process']) {
    assert.ok(!code.includes(bad), `mcp-host-server.js 不得再出现「${bad}」（违反 EULA §5.4 的 L6 不变量）`);
  }
  // ② 不得再注册这两个工具
  for (const tool of ['start_snowluma', 'stop_snowluma']) {
    assert.ok(!host.includes(`'${tool}'`), `不得再注册 ${tool}（EULA §5.4）`);
  }
  // ③ 配置项不得复活（代码与模板两侧都查）
  assert.ok(!code.includes('allowProcessControl'), 'mcp-host-server.js 不得再读取 allowProcessControl');
  const example = fs.readFileSync(path.join(root, 'config.example.json'), 'utf8');
  assert.ok(!example.includes('allowProcessControl'), 'config.example.json 不得再提供 allowProcessControl');
  // ④ 只读工具必须还在（别把整个 server 删空）
  assert.ok(host.includes("'snowluma_status'"), 'snowluma_status（只读探活）必须保留');
  // ⑤ 包元数据必须声明许可证（独立复核发现此前缺失）
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.license, 'MIT', 'package.json 必须声明 license 字段');
  console.log('L6 compliance: no SnowLuma process control, no allowProcessControl, license declared');
}

process.exitCode = failures ? 1 : 0;
