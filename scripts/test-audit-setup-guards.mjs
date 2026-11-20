// Execute both real preset plugins against a captured tools service, without DSH/QQ.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let failures = 0;
// 守卫的权威实现只有一份（artifacts/dsh/qq-agent-presets/qq-tool-restrict.mjs，由 render.yml 的 guard 行引用）。
const guardPath = path.join(root, 'artifacts/dsh/qq-agent-presets/qq-tool-restrict.mjs');
// 守卫按「沙箱模式 + 工作区」判定：群聊会话跑在带标记文件的临时工作目录里，
// 权限条目由执行体解释，守卫只读 sandboxPolicy.resolve() 的结果。
const CHAT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-chat-ws-'));
fs.writeFileSync(path.join(CHAT_ROOT, '.qq-bridge-chat-workspace'), '', 'utf8');

const guardMod = await import(pathToFileURL(guardPath).href);
assert.equal(typeof guardMod.apply, 'function');
assert.deepEqual(guardMod.inject, ['tools', 'sandboxPolicy'], '守卫声明自己要用工具面与沙箱策略');

function guardOf(policy) {
  let guard;
  const restricted = [];
  guardMod.apply({
    tools: {
      restrict: ({ deny }) => restricted.push(...deny),
      guard: (callback) => { guard = callback; },
    },
    sandboxPolicy: { resolve: () => policy },
  });
  // 执行期守卫拿到的 exec 一定带 session（agent.session 是沙箱策略的入参）。
  return { restricted, call: (name, args = {}) => guard({ name, arguments: args, agent: { session: { id: 's1' } } }) };
}

// ① 读不到沙箱策略 = 不知道该不该放行：只有无害模型侧工具放行，其余一律拒（fail-closed）。
{
  let guard;
  const restricted = [];
  guardMod.apply({ tools: {
    restrict: ({ deny }) => restricted.push(...deny),
    guard: (callback) => { guard = callback; },
  } });
  assert.equal(typeof guard, 'function');
  assert.ok(restricted.includes('dev_install_package'), 'restrict 里要屏蔽宿主注入器族');
  for (const name of ['ask_user_question', 'todo_write']) {
    assert.equal(guard({ name }), undefined, `无策略时仍放行 ${name}`);
  }
  for (const name of ['mcp__snowluma__qq_send_message', 'read', 'bash', '', null]) {
    assert.equal(typeof guard({ name }), 'string', `无策略时必须拒绝 ${String(name)}`);
  }
  console.log('guard: no sandbox policy -> fail-closed except harmless model tools');
}

// ② 群聊工作目录 + workspace-write：QQ 平台工具与只读检索放行，本地执行面拒绝。
{
  const { call } = guardOf({ mode: 'workspace-write', workspaceRoot: CHAT_ROOT });
  for (const name of ['ask_user_question', 'todo_write', 'read', 'glob', 'grep',
    'mcp__snowluma__qq_send_message', 'mcp__snowluma-host__snowluma_status', 'mcp__web-search-safe__web_fetch']) {
    assert.equal(call(name), undefined, `群聊会话应放行 ${name}`);
  }
  for (const name of ['bash', 'pwsh', 'write', 'edit', 'create_worktree', 'dev_future_tool']) {
    assert.equal(typeof call(name), 'string', `群聊会话必须拒绝 ${name}`);
  }
  // 群聊会话的路径不得越出临时工作目录。
  const outside = path.join(root, 'config.json');
  assert.equal(typeof call('read', { file_path: outside }), 'string', '群聊会话不得读工作目录外的文件');
  console.log('guard: chat workspace allows QQ MCP + read-only tools, denies local execution');
}

// ③ 私聊会话按执行体权限条目：read-only 拒绝写盘，danger-full-access 才放行 shell。
{
  const readOnly = guardOf({ mode: 'read-only', workspaceRoot: path.join(root, 'state') });
  assert.equal(typeof readOnly.call('write'), 'string', 'read-only 必须拒绝写盘');
  assert.equal(readOnly.call('read', { file_path: path.join(root, 'package.json') }), undefined, 'read-only 允许读文件');

  const full = guardOf({ mode: 'danger-full-access', workspaceRoot: path.join(root, 'state') });
  assert.equal(full.call('bash'), undefined, 'danger-full-access 放行 shell');
  assert.equal(full.call('create_worktree'), undefined, 'danger-full-access 放行完整工具面');
  console.log('guard: session permission entries drive local execution');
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
