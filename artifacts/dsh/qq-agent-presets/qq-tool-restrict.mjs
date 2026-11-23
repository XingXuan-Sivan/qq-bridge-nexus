// QQ 桥接的工具面守卫。
//
// 本文件是 qq-agent-presets bundle 里的唯一权威实现，由 render.yml 的 qq-tool-restrict 行引用。
// 引用必须写成「包名/子路径」：preset 子行的 name 按声明它的 loader 上下文（profile 目录）解析，
// './x.mjs' 会落到 profile 根目录（不存在）。该包以 link: 依赖注册在 profile package.json。
//
// 守卫只负责两件**桥接专属**的事，文件能不能写、命令能不能跑、要不要审批归执行体的沙箱：
//  1) 注册期 `tools.restrict` 把「任何权限都不该有」的工具从 schema 里摘掉；
//  2) 执行期 `tools.guard` 兜住两件事——被摘掉的工具仍被调用、文件工具去碰凭据与管理状态。
// 只有 guard 不够：工具名仍会出现在模型看到的 schema 里，既诱使模型去调它，也不满足
// 登记期就不暴露这些工具的约定。
//
// 会话形态（群聊 / 私聊）不参与判定：同一条权限条目给出的沙箱与审批对两种会话完全相同。
//
// 名单维护：按能力分组（TOOL_GROUPS）后全部派生，不要手抄。
//     npm run scan:tool-names           # 双向求差：假名 + 未覆盖的危险名
//     npm run scan:tool-names -- --json # 机器可读，供基线文件生成
//
// 真假判定口径（别用「当前有没有注册」来判断）：
//   · 真实存在 = 工具包里能找到注册代码。被 composition 配置关掉不影响判定——例如
//     apply_patch 在 applyPatch:false 时不出现，但配置一打开它必须已经被挡住。
//   · 假名 = 源码里根本没有。留在名单里只会换来一条被 catch 吞掉的 restrict，边界静默少一层。

import { protectedFileReason } from './protected-paths.mjs'

export const name = 'qq-tool-restrict'

export const inject = ['tools']

/**
 * 危险工具按**能力**分组。
 *
 * 分组不是为了好看：恒拒名单与受保护文件判定都从这些组**派生**，
 * 而不是各自再抄一份数组。手抄多份名单时，组里加一个名字要改三处，漏一处就漂移。
 *
 * 每条注明来源包（DSH 0.2.2-rc.2 实测）。
 */
export const TOOL_GROUPS = Object.freeze({
  /** 本机 shell：直接执行命令。 */
  shell: Object.freeze(['pwsh', 'bash']),

  /** 本机文件读写与检索：能读凭据、能改工作区。 */
  filesystem: Object.freeze([
    'read', 'read_image', 'write', 'edit', 'str_replace_editor',
    'glob', 'grep',
    'apply_patch',       // 全局层 applyPatch:false 时本机不注册，但仍是真名字
    'working_directory', // 设置后续文件操作的作用域目录
    'create_worktree',   // 在工作区外新建 git worktree
  ]),

  /** 终端会话：能向用户终端发命令、读用户终端输出。 */
  terminal: Object.freeze([
    'terminal_open', 'terminal_list', 'terminal_read',
    'terminal_send', 'terminal_signal', 'terminal_close',
    'user_terminal_list', 'user_terminal_read',
  ]),

  /** 派生 agent 与团队编排：都能间接拿到 shell，也都能绕过本守卫的作用域。 */
  agents: Object.freeze([
    'subagent', 'subagent_fork', 'list_subagent_models',
    'send_message', 'interrupt_agent', 'list_agents', 'wait_agent',
    'team_task_create', 'team_task_get', 'team_task_list', 'team_task_update',
  ]),

  /** 宿主运行期自省与编排：能读宿主内部状态、跑长任务、注册 skill。 */
  introspection: Object.freeze([
    'cordis_inspect_list', 'cordis_inspect_query',
    'job_list', 'job_output', 'job_kill',
    'skill', 'present', 'workflow', 'ralph',
    'get_goal', 'create_goal', 'update_goal',
    'load_workspace_dependencies',
  ]),

  /** MCP 资源读取：`server` 参数可指向**任意**已配置的 MCP server（挂了 filesystem 就等于开洞）。 */
  mcpResources: Object.freeze([
    'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource',
  ]),

  /** 插件装载权 = 任意代码执行（内部会 spawn pnpm 改写 profile）。 */
  plugins: Object.freeze(['plugin_manager', 'plugin_market']),

  /** 无人值守的自我调度：QQ 会话不该拥有「过一会儿自己再跑一次」的能力。 */
  schedule: Object.freeze([
    'schedule_create', 'schedule_list', 'schedule_edit', 'schedule_view',
  ]),

  /** 跨会话数据面：能检索/读取**其它会话**的事件与轨迹（群友会话不该看到）。 */
  sessionQuery: Object.freeze([
    'session_search', 'session_trace',
    'session_event_read', 'session_event_search', 'session_event_trace',
  ]),

  /** 文档转换：起本地进程做转换/重算/渲染。 */
  office: Object.freeze(['office_convert', 'office_recalculate', 'office_render']),
})

/** 全部危险工具（去重、冻结）。 */
export const LOCAL_EXECUTION_TOOLS = Object.freeze([
  ...new Set(Object.values(TOOL_GROUPS).flat()),
])

/**
 * 运行时注入器的工具（dsh-super-injector 等）。
 *
 * 与上面不同：它们**不在工具包里**，注入时注册、卸载时消失，静态对账永远看不到。
 * 因此 restrict 端只能「尽力而为」——名字不存在时 `tools.restrict` 抛错，被收集器记进
 * skipped 日志（这是预期噪音，不是故障）；真正的边界是执行期对 `dev_` 前缀一律拒绝。
 */
export const RUNTIME_INJECTOR_TOOLS = Object.freeze([
  'dev_build_plugin', 'dev_clear_routes', 'dev_fix_patch', 'dev_heal_links',
  'dev_inject_plugin', 'dev_injected_list', 'dev_install_package', 'dev_plugin_status',
  'dev_release_plugin', 'dev_reload_package', 'dev_scaffold_plugin', 'dev_self_test',
  'dev_stage_add', 'dev_stage_call', 'dev_stage_demote', 'dev_stage_list',
  'dev_stage_promote', 'dev_uninject_plugin',
])

/** 执行期一律拒绝的前缀（注入器族）。 */
const DENIED_PREFIXES = Object.freeze(['dev_'])

/**
 * 任何权限下都不提供的工具：派生 / 编排 / 插件 / 调度 / 跨会话读取 / 宿主自省。
 *
 * 它们要么等价于「换一条链路执行」，要么能读到别的会话，与「QQ 会话只代表当前这个人」
 * 的前提冲突。从分组派生，不手抄。
 */
export const INTEGRATION_TOOLS = Object.freeze([
  ...TOOL_GROUPS.agents,
  ...TOOL_GROUPS.plugins,
  ...TOOL_GROUPS.schedule,
  ...TOOL_GROUPS.sessionQuery,
  ...TOOL_GROUPS.mcpResources,
  // introspection 组里只拒「编排 / 宿主自省」，job / goal 仍按权限放行。
  'workflow', 'ralph',
  'cordis_inspect_list', 'cordis_inspect_query',
  'load_workspace_dependencies',
])

/** 注册期下发的完整 restrict 名单（测试从这里取，保证两边不可能漂移）。 */
export const RESTRICTED_TOOL_NAMES = Object.freeze([
  ...INTEGRATION_TOOLS,
  ...RUNTIME_INJECTOR_TOOLS,
])

/** 只读类文件工具：同样要先过受保护名单。 */
export const READ_FILE_TOOLS = Object.freeze(['read', 'read_image', 'glob', 'grep'])

/** 带文件路径参数的工具：都要先过受保护名单。 */
export const FILE_TOOLS = Object.freeze([
  ...READ_FILE_TOOLS,
  'write', 'edit', 'str_replace_editor', 'apply_patch',
])

const INTEGRATION_SET = new Set(INTEGRATION_TOOLS)
const FILE_SET = new Set(FILE_TOOLS)

/**
 * 纯函数判定（便于离线测试）：返回拒绝理由或 undefined。
 *
 * 判定与权限条目、会话形态都无关：能写到哪里、命令能不能跑、要不要审批由执行体的沙箱
 * 与审批策略按条目决定；这里只拦「任何条目下都不该出现」的调用。
 *
 * @param {{ name?: string, args?: unknown }} call
 */
export function toolReason(call) {
  const tool = call?.name
  if (typeof tool !== 'string' || tool.length === 0) return '工具名无效，已拒绝'

  if (DENIED_PREFIXES.some((prefix) => tool.startsWith(prefix))) {
    return `工具「${tool}」属于宿主注入器族，不允许在 QQ 会话中使用`
  }
  if (INTEGRATION_SET.has(tool)) {
    return `工具「${tool}」会派生 agent / 编排工作流 / 改插件或调度 / 跨会话读取，QQ 会话不允许使用`
  }
  if (FILE_SET.has(tool)) {
    const protectedReason = protectedFileReason({ arguments: call?.args })
    if (protectedReason) return protectedReason
  }
  return undefined
}

/**
 * 最近一次 `apply()` 的下发结果。
 *
 * 为什么留这个出口：`tools.restrict` 对未知名字抛错，逐个 catch ⇒ **坏名单是静默的**。
 * 把 skipped 记下来，至少：启动时打一条汇总日志；测试可断言「假名数量为 0」；
 * 桥接的 conversation_state（op=status）可以读出来给 owner 看。
 */
let lastReport = null

export function restrictReport() {
  return lastReport
}

/** 逐个下发 restrict 并收集失败项（restrict 的未知校验是整批原子性的，必须逐条）。 */
function restrictEach(ctx, names) {
  const applied = []
  const skipped = []
  for (const tool of names) {
    try {
      ctx.tools.restrict({ deny: [tool] })
      applied.push(tool)
    } catch (error) {
      skipped.push({ tool, error: String(error?.message ?? error) })
    }
  }
  return { applied, skipped }
}

function reportSkipped(skipped) {
  if (skipped.length === 0) return
  // 一条汇总而不是 N 行：单个名字消失是版本演进的常态，N 行会训练人忽略日志。
  console.error(
    `[qq-tool-restrict] ${skipped.length} 个名字在本机 DSH 上不存在，已跳过 restrict（执行期仍然拒绝它们）：`
    + skipped.map((s) => s.tool).join(', ')
  )
}

export function apply(ctx) {
  // 1) 隐藏「任何权限都不该有」的工具（restrict 只影响继承的全局层，不会误删 preset 自注册的工具）。
  const { applied, skipped } = restrictEach(ctx, RESTRICTED_TOOL_NAMES)
  lastReport = { applied: applied.length, skipped }
  reportSkipped(skipped)

  // 2) 执行期兜住桥接专属的两件事：被摘掉的工具仍被调用、文件工具碰凭据。
  ctx.tools.guard((exec) => toolReason({ name: exec?.name, args: exec?.arguments }))
}
