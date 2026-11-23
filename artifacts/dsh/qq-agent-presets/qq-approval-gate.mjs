// QQ 桥接的审批闸门。
//
// 执行体的审批只在工具**请求越过当前沙箱**时才触发：沙箱是 workspace-write 时，工作区外的
// 写操作会走它自己的审批通道；沙箱是 danger-full-access 时没有可越过的边界，也就永远不会
// 弹审批。于是同一个「请人批准」的需求被拆成两半：边界内的越界由执行体问，完全没有边界时
// 由本闸门代问——**同一次调用只问一次**（单一询问者）。
//
// 判定顺序（先拒后问）：
//   · 桥接恒拒项：派生 agent / 编排 / 插件 / 调度 / 跨会话读取 / 受保护文件；
//   · 只读检索与 QQ MCP：放行；
//   · 群聊会话（工作目录带标记文件）：一律拒绝需要本地执行能力的工具；
//   · 条目声明的 approval 是 never，或沙箱还有边界：放行，交给执行体；
//   · 参数里带 sandbox_permissions（升权重试）：放行，升权本身由执行体走审批；
//   · 其余：本闸门发起审批。
//
// 条目从 `permissionPresets.current(session)` 取，`custom` 或取不到会话时 fail-closed（拒绝）。
import path from 'node:path'
import { existsSync } from 'node:fs'
import { protectedFileReason } from './protected-paths.mjs'

export const name = 'qq-approval-gate'
export const inject = ['tools', 'sessions', 'permissionPresets', 'sandboxPolicy']

export const READ_TOOLS = Object.freeze([
  'read', 'read_image', 'glob', 'grep',
  'todo_write', 'ask_user_question', 'compress', 'job_list', 'job_output',
])
const READ_SET = new Set(READ_TOOLS)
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
export const CHAT_WORKSPACE_MARKER = '.qq-bridge-chat-workspace'

function summarize(exec) {
  const a = exec?.arguments ?? exec?.input
  let s = ''
  try { s = typeof a === 'string' ? a : JSON.stringify(a) } catch {}
  return s.length > 160 ? `${s.slice(0, 160)}…` : s
}

/** 参数里是否带显式沙箱模式（升权重试），这类调用归执行体的审批通道处理。 */
function hasSandboxOverride(exec) {
  const a = exec?.arguments ?? exec?.input
  return a !== null && typeof a === 'object' && Object.hasOwn(a, 'sandbox_permissions')
}

/**
 * 纯函数决策（便于离线测试）：返回 'allow' | 'ask' | { deny: string }。
 *
 * @param {{name?:string, arguments?:unknown, input?:unknown}} exec
 * @param {{ preset: string, sandbox: string, approval: string, chat: boolean } | null} plan
 *        null 表示无法确定该会话的权限条目 → fail-closed
 */
export function decide(exec, plan) {
  const tool = exec?.name
  if (typeof tool !== 'string' || !tool) return { deny: '工具名无效，已拒绝' }
  if (DENY_TOOLS.includes(tool)) {
    return { deny: `工具「${tool}」会派生 agent / 编排工作流 / 改插件或调度，QQ 会话不允许使用` }
  }
  if (FILE_TOOLS.has(tool)) {
    const reason = protectedFileReason(exec)
    if (reason) return { deny: reason }
  }
  if (READ_SET.has(tool)) return 'allow'
  if (SAFE_PREFIXES.some((p) => tool.startsWith(p))) return 'allow'
  if (plan === null) return { deny: `无法确定该会话的权限条目，已拒绝工具「${tool}」` }
  if (plan.chat === true) {
    return { deny: `工具「${tool}」需要本地执行能力，群聊会话只允许 QQ 平台工具与只读检索` }
  }
  if (plan.approval !== 'ask') return 'allow'
  if (plan.sandbox !== 'danger-full-access') return 'allow'
  if (hasSandboxOverride(exec)) return 'allow'
  return 'ask'
}

/**
 * 解析这次调用所属会话的权限条目。
 *
 * @returns {{ preset: string, sandbox: string, approval: string, chat: boolean } | null}
 */
function readPlan(ctx, exec) {
  const id = exec?.agent?.id
  if (id === undefined) return null
  const session = ctx.sessions.get(id)
  if (session === undefined) return null
  const preset = ctx.permissionPresets.current(session)
  if (typeof preset !== 'string' || preset === '' || preset === 'custom') return null
  let spec
  try {
    spec = ctx.permissionPresets.resolve(preset)
  } catch {
    return null
  }
  if (typeof spec?.sandbox !== 'string' || typeof spec?.approval !== 'string') return null
  let chat = false
  try {
    const root = ctx.sandboxPolicy.resolve({ session }).workspaceRoot
    chat = typeof root === 'string' && root !== '' && existsSync(path.join(root, CHAT_WORKSPACE_MARKER))
  } catch {
    return null
  }
  return { preset, sandbox: spec.sandbox, approval: spec.approval, chat }
}

export function apply(ctx) {
  ctx.on('tools/pre-execute', async (exec, next) => {
    const upstream = await next()
    // 上游已经拒绝/取消/要求审批：不放宽，原样返回。
    if (!upstream || upstream.kind !== 'allow') return upstream
    const plan = readPlan(ctx, exec)
    const decision = decide(exec, plan)
    if (decision === 'allow') return upstream
    if (decision === 'ask') {
      return {
        kind: 'ask',
        reason: `qq-bridge 审批（条目 ${plan.preset}）：工具 ${exec.name} ${summarize(exec)}`,
        displayReason: {
          en: `qq-bridge approval (preset ${plan.preset}): ${exec.name}`,
          zh: `qq-bridge 审批（条目 ${plan.preset}）：${exec.name}`,
        },
      }
    }
    return { kind: 'deny', reason: decision.deny }
  })
}
