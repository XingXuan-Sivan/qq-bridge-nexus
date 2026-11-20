// QQ 桥接的审批闸门。
//
// 为什么需要（对照 DSH 0.2.x 安装包核实）：DSH 的审批只在工具**请求越过当前沙箱**时才触发；
// 沙箱本身是 workspace-write 时，工作区内的命令直接执行；沙箱是 danger-full-access 时
// **没有可越过的边界**，也就永远不会弹审批 —— 「完全访问 + ask」在宿主侧实际等于完全访问。
// 所以桥接用 `tools/pre-execute` 瀑布（PreToolDecision 支持 `{ kind: 'ask' }`）自己要求审批：
// 返回 ask 后，DSH 走它自己的审批通道（approval/request 事件）→ 桥接转发到 owner 的 QQ →
// 「通过 #n」才执行一次。
//
// 策略由该会话当前生效的沙箱模式派生（`sandboxPolicy.resolve({ session }).mode`），
// 不再由预设配置写死：
//   · read-only：守卫已拒绝一切改本地状态的工具，闸门不再请求审批；
//   · workspace-write：只读工具与 QQ MCP 放行，写工作目录内放行，其余（含未知工具）要审批；
//   · danger-full-access：除只读工具外**全部**要审批，包括 write / edit / 命令。
// 群聊会话（工作目录带标记文件）一律拒绝需要本地执行能力的工具，这是守卫之外的回归网。
// 派生 agent / 工作流 / 插件管理 / 自我调度类工具直接拒绝：宿主把子代理的审批策略固定为
// never，一旦放行就绕过了本闸门。
import path from 'node:path'
import { existsSync } from 'node:fs'
import { protectedFileReason } from './protected-paths.mjs'

export const name = 'qq-approval-gate'
export const inject = ['tools', 'sandboxPolicy']

export const READ_TOOLS = Object.freeze([
  'read', 'read_image', 'glob', 'grep',
  'todo_write', 'ask_user_question', 'compress', 'job_list', 'job_output',
])
const FILE_TOOLS = new Set(['read', 'read_image', 'glob', 'grep', 'write', 'edit', 'str_replace_editor'])
const SAFE_PREFIXES = ['mcp__snowluma__', 'mcp__snowluma-host__', 'mcp__web-search-safe__', 'mcp__bridge-ext__']
export const DENY_TOOLS = Object.freeze([
  'subagent', 'subagent_fork', 'subagent_codex', 'subagent_claude_code', 'list_subagent_models',
  'send_message', 'interrupt_agent', 'list_agents', 'spawn_teammate', 'wait_agent',
  'team_task_create', 'team_task_get', 'team_task_list', 'team_task_update',
  'workflow', 'ralph', 'plugin_manager', 'plugin_market', 'load_workspace_dependencies',
  'schedule_create', 'schedule_update', 'schedule_delete', 'schedule_list',
  'cordis_inspect_list', 'cordis_inspect_query', 'read_mcp_resource', 'list_mcp_resources', 'list_mcp_resource_templates',
])
const WORKSPACE_ALLOWED_MUTATIONS = new Set(['write', 'edit', 'str_replace_editor'])
const CHAT_WORKSPACE_MARKER = '.qq-bridge-chat-workspace'

/** 沙箱模式 → 闸门策略。 */
export function policyOf(mode) {
  if (mode === 'danger-full-access') return 'full'
  if (mode === 'workspace-write') return 'workspace'
  return 'none'
}

function summarize(exec) {
  const a = exec?.arguments ?? exec?.input
  let s = ''
  try { s = typeof a === 'string' ? a : JSON.stringify(a) } catch {}
  return s.length > 160 ? `${s.slice(0, 160)}…` : s
}

/**
 * 纯函数决策（便于离线测试）：返回 'allow' | 'ask' | { deny: string }。
 * @param {{name?:string, arguments?:unknown, input?:unknown}} exec
 * @param {'none'|'workspace'|'full'} policy
 * @param {{chat?: boolean}} [options]
 */
export function decide(exec, policy, options = {}) {
  const tool = exec?.name
  if (typeof tool !== 'string' || !tool) return { deny: '工具名无效，已拒绝' }
  if (DENY_TOOLS.includes(tool)) {
    return { deny: `工具「${tool}」会派生 agent / 编排工作流 / 改插件或调度，QQ 会话不允许使用` }
  }
  if (FILE_TOOLS.has(tool)) {
    const reason = protectedFileReason(exec)
    if (reason) return { deny: reason }
  }
  if (READ_TOOLS.includes(tool)) return 'allow'
  if (SAFE_PREFIXES.some((p) => tool.startsWith(p))) return 'allow'
  if (options.chat === true) {
    return { deny: `工具「${tool}」需要本地执行能力，群聊会话只允许 QQ 平台工具与只读检索` }
  }
  if (policy === 'none') return { deny: `当前权限是「只读」，工具「${tool}」不会被放行` }
  if (policy === 'workspace' && WORKSPACE_ALLOWED_MUTATIONS.has(tool)) return 'allow'
  return 'ask'
}

const POLICY_LABELS = Object.freeze({ none: '只读', workspace: '工作区读写', full: '完全访问' })

function readScope(ctx, exec) {
  const agent = exec?.agent
  if (agent === undefined) return null
  try {
    const policy = ctx.sandboxPolicy.resolve({ session: agent.session })
    const mode = typeof policy?.mode === 'string' ? policy.mode : 'read-only'
    const root = typeof policy?.workspaceRoot === 'string' ? policy.workspaceRoot : ''
    const chat = root !== '' && existsSync(path.join(root, CHAT_WORKSPACE_MARKER))
    return { mode, chat }
  } catch {
    return { mode: 'read-only', chat: false }
  }
}

export function apply(ctx) {
  ctx.on('tools/pre-execute', async (exec, next) => {
    const upstream = await next()
    // 上游已经拒绝/取消/要求审批：不放宽，原样返回。
    if (!upstream || upstream.kind !== 'allow') return upstream
    const scope = readScope(ctx, exec)
    if (scope === null) return upstream
    const policy = policyOf(scope.mode)
    const decision = decide(exec, policy, { chat: scope.chat })
    if (decision === 'allow') return upstream
    if (decision === 'ask') {
      const label = POLICY_LABELS[policy]
      return {
        kind: 'ask',
        reason: `qq-bridge 审批闸门（${label}）：工具 ${exec.name} ${summarize(exec)}`,
        displayReason: {
          en: `qq-bridge gate (${policy}): ${exec.name}`,
          zh: `qq-bridge 审批（${label}）：${exec.name}`,
        },
      }
    }
    return { kind: 'deny', reason: decision.deny }
  })
}
