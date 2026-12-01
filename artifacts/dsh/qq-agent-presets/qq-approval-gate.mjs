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
//   · 条目声明的 approval 是 never，或沙箱还有边界：放行，交给执行体；
//   · 参数里带 sandbox_permissions（升权重试）：放行，升权本身由执行体走审批；
//   · 其余：本闸门发起审批。
//
// 会话形态（群聊 / 私聊）不参与判定：同一条权限条目给出的沙箱与审批对两种会话完全相同。
// 条目从 `permissionPresets.current(session)` 取，`custom` 或取不到会话时 fail-closed（拒绝）。
import { protectedFileReason } from './protected-paths.mjs'

export const name = 'qq-approval-gate'
export const inject = ['tools', 'sessions', 'permissionPresets']

export const READ_TOOLS = Object.freeze([
  'read', 'read_image', 'glob', 'grep',
  'todo_write', 'ask_user_question', 'compress', 'job_list', 'job_output',
])
const READ_SET = new Set(READ_TOOLS)
const FILE_TOOLS = new Set(['read', 'read_image', 'glob', 'grep', 'write', 'edit', 'str_replace_editor'])
// 只读调用直接放行：不改变状态、也没有外部副作用。写动作仍走审批。
// 核心 server 的只读工具；平台 server 按「工具 + op」逐个放行——同一个工具里的
// 不同 op 风险不同，按 server 前缀放行等于把写动作也放进来。
const SAFE_TOOLS = new Set([
  'mcp__bridge__web_search',
  'mcp__bridge__web_fetch',
  'mcp__bridge__media_inspect',
  'mcp__bridge__media_read',
  'mcp__bridge__ext_list',
  'mcp__bridge__ext_describe',
])
const SAFE_OPS = new Map([
  ['mcp__qq__status', null],
  ['mcp__qq__inbox_snapshot', new Set(['snapshot', 'wait'])],
  ['mcp__qq__get_member', new Set(['get_active_members', 'get_person'])],
  ['mcp__qq__memory', new Set(['memory_recall', 'memory_query'])],
  ['mcp__qq__slang', new Set(['slang_query'])],
  ['mcp__qq__say', new Set(['list_voices'])],
  ['mcp__qq__admin', new Set(['get_prompt'])],
])

/** @returns {boolean} 这次调用是否属于「只读、可以不经审批」。 */
function safeMcpCall(tool, args) {
  if (SAFE_TOOLS.has(tool)) return true
  if (!SAFE_OPS.has(tool)) return false
  const ops = SAFE_OPS.get(tool)
  return ops === null || ops.has(String(args?.op ?? ''))
}
export const DENY_TOOLS = Object.freeze([
  'subagent', 'subagent_fork', 'subagent_codex', 'subagent_claude_code', 'list_subagent_models',
  'send_message', 'interrupt_agent', 'list_agents', 'spawn_teammate', 'wait_agent',
  'team_task_create', 'team_task_get', 'team_task_list', 'team_task_update',
  'workflow', 'ralph', 'plugin_manager', 'plugin_market', 'load_workspace_dependencies',
  'schedule_create', 'schedule_update', 'schedule_delete', 'schedule_list',
  'cordis_inspect_list', 'cordis_inspect_query', 'read_mcp_resource', 'list_mcp_resources', 'list_mcp_resource_templates',
])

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
 * @param {{ preset: string, sandbox: string, approval: string } | null} plan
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
  if (safeMcpCall(tool, exec?.arguments ?? exec?.input)) return 'allow'
  if (plan === null) return { deny: `无法确定该会话的权限条目，已拒绝工具「${tool}」` }
  if (plan.approval !== 'ask') return 'allow'
  if (plan.sandbox !== 'danger-full-access') return 'allow'
  if (hasSandboxOverride(exec)) return 'allow'
  return 'ask'
}

/**
 * 解析这次调用所属会话的权限条目。
 *
 * @returns {{ preset: string, sandbox: string, approval: string } | null}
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
  return { preset, sandbox: spec.sandbox, approval: spec.approval }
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
