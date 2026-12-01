// DSH 运行期适配器的静态部分：能力声明 + 注入的 preset 名。
//
// 这里只放「平台差异」——会话权限轴、审批闸门语义都在 src/ 里，不在这里。
// 新增一个 Agent 平台时照本文件实现一份，并在 src/agent-side/builtin.mjs 注册。
//
// DSH 0.2.2-rc.2 的事实（已对照安装包源码核实）：
//   · 权限预设 = 沙箱模式（read-only / workspace-write / danger-full-access）+ 审批策略（ask / never）。
//     dsh-base 默认表：workspace-write(ask)、danger-full-access(never)。
//   · 预设表只能通过 profile 的 cordis.patch.yml 覆盖 `id: permission` 行的 config 来扩展；
//     桥接**不写**这张表，用户目录里有什么就用什么（见 docs/spec/PERMISSION_PRESET_MODEL.md）。
//   · 单个会话的权限只能通过 `commands/execute(sessionId, "/permission <名字>")` 设置
//     （与 DSH 官方 Web UI 的做法相同）；session.create 没有权限参数。
//   · `sessions.prompt` 不解析斜杠命令：用户发来的 "/permission ..." 文字只会作为普通文本进模型。
//   · Windows 上 read-only 沙箱只限制写、且是 partial（硬链接/NUL 等缝隙），读不受限。
//     因此工具面的边界由 qq-tool-restrict + qq-approval-gate 按沙箱模式与工作区路径执行。

export const agentPlatform = 'dsh';
export const id = 'dsh';
export const label = 'DeepSeek Harness';

/**
 * 桥接注入的 preset id（`artifacts/dsh/qq-agent-presets/presets/bridge.patch.yml`）。
 *
 * 「使用 Agent 默认预设」的会话不传这个 id，直接跑 DSH 自己的默认预设。
 */
export const AGENT_PRESET_ID = 'bridge';

/**
 * 实现的能力面（声明顺序即控制台展示顺序）。
 *
 * 前七项与 `AgentPort` 的能力位**同名**（`src/agent-side/port.mjs`）；
 * 多出来的 `events` 不是调用面（会话事件流走客户端的 `events.follow`），但控制台要展示；
 * 少的 `maintenance` 是 DSH 实现不了的自愈动作（0.2.2 的 API 里没有对应 RPC）。
 */
export const capabilities = Object.freeze([
  'session', 'rename', 'permission', 'models', 'settings', 'workspace', 'events', 'compact',
]);

/** 从 `/permission` 命令结果文本判断是否生效（rc.2 成功时返回 "preset <name>"）。 */
export function permissionCommandSucceeded(result, wanted) {
  const r = result?.result ?? result;
  if (!r || r.kind !== 'success') return false;
  const text = String(r.text ?? '');
  return text.includes(wanted);
}
