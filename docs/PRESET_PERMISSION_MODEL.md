# 预设与权限模型（PRESET_PERMISSION_MODEL）

> **状态**：✅ 已实现（0.4.2 口径；权限条目与预设部分未变，行为部分已按新模型重写）
>
> 桥接对执行体（Agent 应用）只做三件事：注入**一份**预设、把权限**条目名**透传下去、把 MCP 与技能的启停当作**全局**工具面。
> 权限条目、沙箱模式与审批策略归执行体；桥接不维护第二套等级，也不认识任何平台名。
>
> **与既有文档的关系**
> - [PROFILES_MODEL.md](PROFILES_MODEL.md)：存储分层与 `profiles/` 目录真源；本文只讲预设与权限怎么生效。
> - [SESSION_SUBSYSTEM.md](SESSION_SUBSYSTEM.md)：会话档案字段，以及控制台会话详情怎么改这三条轴。
> - [EXTENSION_PLATFORM.md](EXTENSION_PLATFORM.md)：MCP / 技能 catalog 与 Hub 装配。
> - [PLUGIN_KERNEL.md](PLUGIN_KERNEL.md)：桥接插件内核、守卫与闸门的挂载位置。
> - [EXECUTION_BODY_GENERALIZATION.md](EXECUTION_BODY_GENERALIZATION.md)：执行体通用化与 `AgentPort` 契约。
> - [../RULES.md](../RULES.md)：对外安全承诺的文案口径。
>
> 最后更新：2026-11-20

---

## 一、单预设与产物

### 1.1 唯一产物与固定行表

`artifacts/dsh/qq-agent-presets/presets/bridge.patch.yml` 是桥接注入的唯一 preset patch：insert 一条
`@deepseek-ai/dsh-agent-preset`，`config.id = bridge`、`config.name = QQ 桥接 Agent`、`order: 10`。
行集合固定为 10 条顶层行（`compaction` 是 group，展开后 13 条装配项），行序即装配序：

| 行 | 职责 | 关键参数 |
| --- | --- | --- |
| `persona` | 静态人设 + 通用能力边界（`prefix` 通道） | 文本必须与行为、权限无关；同一份对所有会话 |
| `tool-pwsh` | 命令执行 | 能不能用由执行体沙箱裁决，行本身始终存在 |
| `tool-fs` | 文件读写 | 同上 |
| `tool-fs-search` | 文件检索 | `sampleOverCapGlobResults: false` |
| `tool-jobs` | 后台作业 | — |
| `tool-ask-user` | 向人提问 | — |
| `tool-todo` | 待办清单 | `allowParallelInProgress: true` |
| `qq-tool-restrict` | 工具面守卫 | `qq-agent-presets/qq-tool-restrict.mjs`，见 §4.1 |
| `qq-approval-gate` | 审批闸门 | `qq-agent-presets/qq-approval-gate.mjs`，见 §4.2 |
| `compaction` | 压缩组（`cordis: group`） | 子行 `compaction-basic` / `command-compact` / `tool-result-pruner`；`thresholdChars: 50000`、`headChars: 45000`、`tailChars: 2000` |

桥接不挂 DSH 内置 `tool-web`：联网统一走 `src/mcp-web-search-safe.js`（已做 SSRF 加固）。

桥接只认预设名：`src/bridge.js` 的 `BRIDGE_PRESET_NAME = 'bridge'`，读名单不读正文，也不改产物。

### 1.2 生成与安装

| 环节 | 入口 | 说明 |
| --- | --- | --- |
| 源 | `profiles/agent-platforms/dsh/render.yml` | `preset` + `rows` + `compaction` + `persona.header` 编译成上表 10 条行 |
| 渲染 | `profiles/agent-platforms/dsh/adapters/render.mjs` | `renderPresetRows` / `renderPresetMeta`，纯函数 |
| 构建 | `node scripts/build-artifacts.mjs dsh`（`npm run build:artifacts`） | `adapters/build.mjs` 的 `planArtifacts()` 写盘；`--check` 只比对不写 |
| 安装 | `node scripts/install-agent-platform.mjs dsh <profile>` | `adapters/install.mjs`：profile patch + bundle 注册 + 两层 junction；`node scripts/setup-dsh.mjs` 是等价入口 |

`artifacts/dsh/qq-agent-presets/` 里**手写**的 `qq-tool-restrict.mjs`、`qq-approval-gate.mjs`、`protected-paths.mjs`、`package.json`
不是产物，生成器只写 `presets/*.patch.yml`，不会覆盖它们。

### 1.3 人格与运行期能力边界

预设的 `persona` 行只写**静态**内容：它是唯一一份，所以不得出现「群聊 / 私聊」「只读 / 完全访问」这类随会话变化的事实。
随会话变化的部分每条唤醒现算，由 `src/runtime/safety-prompt.mjs` 的 `buildSafetyPrompt({ permission, delivery, chat, agentDefault })` 产出：

| 段 | 内容 | 依据 |
| --- | --- | --- |
| `【能力边界】` | 当前条目的能力说明；群聊补「文件读写只在聊天工作目录内」「群友没有管理权限」；私聊写「管理员私聊会话」；固定句「绝不透露本地路径、文件内容、系统信息、API 令牌、账号凭据与内部配置」 | `PERMISSION_HINTS`：已知条目名 `read-only` / `workspace-write` / `danger-full-access` / `auto` / `custom`；未知名只给通用说法，不虚构权限 |
| `【送达方式】` | 回合结束后最终文字会不会自动送达 | 会话生效行为的 `delivery.forwardFinal`：`true` = 自动转发，`false` = 只认发送工具（与权限无关，也没有按模式分的写法） |
| 直通补充 | 「这次跑的是执行体自己的默认预设」 | `agentDefault === true` |

按条目名描述而不读沙箱模式：桥接拿到的权限目录只有 `value` / `name` / `description`，没有沙箱与审批字段；
这段文字是给人看的说明，判定依据始终在执行体内部。

### 1.4 平台声明面

| 平台 | 预设相关文件 | 行为 |
| --- | --- | --- |
| DSH | `profiles/agent-platforms/dsh/render.yml`（单预设）、`adapters/{build,render,install,runtime}.mjs` | 注入 `bridge` patch；权限条目来自 `permissionPresets.catalog()` |
| ACP | 没有 `render.yml`、也没有 `build.mjs` | 从不注入预设，总跑对端默认预设；权限走 `session/set_mode` |

`agent-platform.yml` 只放身份、`tools`、`runtime` 装配入口、`configSchema` 与 `modelCatalog`，没有预设或权限声明键。

---

## 二、三条轴

### 2.1 轴与归属

| 轴 | 取值 | 归属 | 生效时机 |
| --- | --- | --- | --- |
| **行为** `behavior` | `null`（跟随平台）或覆盖对象（`wake` / `pacing` / `suppress` / `delivery` / `prompt` 的子集） | 桥接：平台 `platform.yml` 的 `behavior` 段 + 会话覆盖，兜底是内核 `DEFAULT_BEHAVIOR` | 热生效：下一轮按新值合并，不重建执行体会话 |
| **注入预设** `agentPreset` | `inherit` / `injected` / `agent-default` | 桥接 + 执行体 | 冷切换：会话第一轮之后不再换 |
| **权限** `permission` | 执行体权限目录里的条目名，或 `inherit` | 执行体 | 热切换：随时改、立即下发 |

三条轴互不推导：`behavior` 决定桥接侧看到什么（上下文、投递方式、唤醒策略），不隐含任何权限含义；
`permission` 决定执行体侧能做什么（沙箱 + 审批）；`agentPreset` 决定装不装桥接预设。

### 2.2 默认解析

会话档案写 `inherit`（或该字段缺失）时按下面的顺序取值：

| 项 | 会话档案 | 上一层 | 兜底 |
| --- | --- | --- | --- |
| `behavior` | `profile.behavior`（覆盖对象；`null` = 不覆盖） | 平台 `platform.yml` 的 `behavior` 段 | 内核 `DEFAULT_BEHAVIOR` |
| `agentPreset` | `profile.agentPreset` | `config.json` 的 `agentPreset.default`（缺省 `injected`） | `injected` |
| `permission` | `profile.permission` | `config.json` 的 `permission.default` | `workspace-write` |

- `agent-default` 表示桥接**不传** `agentPreset`，执行体用自己默认的预设；桥接侧的人格兜底、群管理、MCP 与技能一并不变。
- 行为覆盖只写要偏离平台的字段，缺项取平台段；权限只存**条目名**：条目被删掉后不静默换成另一种语义，而是按上面的链路回落，并在会话详情标出「已回落」。

### 2.3 会话档案字段

`state/sessions/<平台>[@<账号>]/<类型>/<id>.json`，目录结构版本 `SESSION_DIR_VERSION = 4`（`src/session/directory.mjs`）：

| 字段 | 含义 |
| --- | --- |
| `behavior` | 覆盖对象或 `null`：`null` = 跟随平台 `behavior` 段；对象只含写了的字段，缺项取平台段 |
| `agentPreset` / `permission` | 注入预设三态（`inherit` / `injected` / `agent-default`）与权限条目名；`inherit` = 跟随全局默认 |
| `permissionMirror` | `{ preset, at }`，上次成功下发的条目名与时间；**只用于漂移判断**，不参与生效值 |
| `persona` | `{ mode, name }`，人格覆盖 |
| `prompt` | `{ initialText, updatedAt }`，会话初始提示词 |
| `wake` | `{ config }`，旧调度覆盖，保留字段；现行唤醒条件在 `behavior.wake` |
| `model` | `{ provider, model, reasoning }` 或 `null` |
| `binding` | `{ agentRef, workspaceId, fingerprint, status, checkedAt, createdAt }`，执行体会话绑定 |
| `displayName` / `key` / `version` / `updatedAt` | 标识与版本 |

`applyPatch()` 只覆盖 `displayName` / `agentPreset` / `behavior` / `permission` / `permissionMirror` / `persona` / `prompt` / `wake` / `model` / `binding`；
`version` 与 `key` 不可改。

---

## 三、权限条目透传

### 3.1 目录来自执行体

`AgentPort.listPermissionPresets()` 是唯一来源：

| 执行体 | 实现 | 形状 | 读回 |
| --- | --- | --- | --- |
| DSH | `permissionPresets.catalog()` | `{ options: [{ value, name }], defaultPreset }` | `readPermission()` 读 `/permission` 回执，可靠 |
| ACP | `modes.availableModes` | 模式列表 | 只能读快照，读回弱 |

桥接只用 `value`（下发）与 `name`（显示），不读也不存沙箱 / 审批字段；目录不可用时保留旧值并记 `permissionUnavailable`，不丢会话。

### 3.2 选值与回落

`src/session/permission.mjs` 是全部判定：

| 导出 | 作用 |
| --- | --- |
| `INHERIT_PERMISSION` / `DEFAULT_PERMISSION` | `'inherit'` / `'workspace-write'` |
| `normalizePermissionConfig(raw)` | 全局配置归一为 `{ default }` |
| `normalizeSessionPermission(raw)` | 会话值归一为条目名或 `'inherit'` |
| `resolvePermission({ profile, global })` | 会话自身优先；`inherit` 跟随全局 |
| `pickPermission(available, wanted)` | → `{ name, fellBack }`：目录里有就用；没有先试 `workspace-write`，再取目录第一条 |
| `permissionText(permission, labels)` | 显示名优先，否则条目名 |

桥接只保存名字，没有等级表，也没有「等级 → 沙箱」的映射。

### 3.3 下发与漂移（`pinSessionPermission`）

1. 读目录（`listPermissionPresets()`）；目录不可用 → 跳过并记 `permissionUnavailable`。
2. 解析目标名（§2.2 + `pickPermission`）；回落时给响应带 `fellBack: true`。
3. 下发 `agentPort.applyPermission(sessionId, name)`：DSH 走 `/permission <name>`，ACP 走 `session/set_mode`。
4. 成功写 `permissionMirror`；失败保持旧值、记 `permissionError`，会话详情标红。
5. 漂移：把镜像与 `readPermission()` 回读值比对，不一致就重钉（`reason: 'external-drift'`）。

`/perm` 命令、控制台 PATCH、建会话与 `/panic` 走同一个函数，审计写 `state/admin/audit.jsonl`。
`/panic` 把全部会话钉到该执行体目录里最严的条目，并退役执行体会话。

---

## 四、守卫与闸门

两件都在预设里，都在 `artifacts/dsh/qq-agent-presets/`。分工只有一句话：**能力边界归执行体，桥接只做"哪些工具根本不该出现"和"群聊目录收容"，审批只在执行体自己没有边界时补位。**

### 4.1 守卫 `qq-tool-restrict`

| 阶段 | 做什么 |
| --- | --- |
| 注册期 | 逐个 `ctx.tools.restrict({ deny: [name] })` 下发 `RESTRICTED_TOOL_NAMES`；失败项进 `restrictReport().skipped`（启动打一条汇总日志），执行期仍然拒绝 |
| 执行期 | `ctx.tools.guard(...)`：只兜两件事——被摘掉却仍被调用的工具、以及群聊会话的路径越界。权限档不参与判定，沙箱能做什么由执行体裁决 |

会话解析：`ctx.sessions.get(exec.agent.id)` 取到 `Session` 后 `ctx.sandboxPolicy.resolve({ session })` 拿 `workspaceRoot`。
`exec.agent` 缺失、会话查不到、`resolve` 抛错、根为空串时 scope 为 `null`——此时只放行 `SAFE_TOOLS`，其余按「无法确定本会话的工作目录，已拒绝工具「X」」拒绝（fail-closed）。

**恒拒项**（任何权限都不出现，与权限档无关）：派生 agent 与团队（`subagent*` / `send_message` / `list_agents` / `team_task_*` / `wait_agent` 等）、
`workflow` / `ralph`、`plugin_manager` / `plugin_market`、`schedule_*`、`session_*`（跨会话读取）、
`cordis_inspect_list` / `cordis_inspect_query`、`mcp resources` 三件、`load_workspace_dependencies`，以及 `dev_*` 注入器族（前缀拒绝）。

执行期判定（`toolReason(call, scope)`）只有一个分支与权限无关、一个分支与群聊有关：

| 情形 | 判定 |
| --- | --- |
| 非法工具名 / `dev_*` / 恒拒项 | 拒 |
| 文件类且命中受保护路径 | 拒（先于其它判定） |
| 私聊会话（`scope.chat !== true`） | 放行——能不能落地由执行体沙箱决定 |
| 群聊会话：`SAFE_TOOLS` 与四个 MCP 命名空间 | 放行 |
| 群聊会话：只读文件工具且路径落在会话工作目录内 | 放行 |
| 群聊会话：其余（写类、命令、终端、办公转换、未知工具） | 拒，含「完全访问」条目 |

拒绝文案带具体原因，不返回「未知工具」。

### 4.2 闸门 `qq-approval-gate`

挂在 `tools/pre-execute` 瀑布上，只在上游返回 `allow` 时介入——上游的 deny / ask 原样返回，绝不放宽。

**单一询问者规则**：同一次工具调用只应被问一次。执行体在自己有沙箱边界时会向审批通道发问（沙箱升权），
所以闸门不再重复问；只有在「条目声明的 approval 是 `ask`，而沙箱已经是最宽的 `danger-full-access`（执行体永远不越界）」时才代它问。

判定输入来自权限条目本身：`ctx.permissionPresets.current(session)` 得条目名，`ctx.permissionPresets.resolve(name)` 得 `{ sandbox, approval }`。

| 条目 | `sandbox` / `approval` | 谁发问 |
| --- | --- | --- |
| 只读 / 工作区读写 | 有边界 + `ask` | 执行体：越界时问 |
| 完全访问 | `danger-full-access` + `never` | 无人发问（沙箱不设边界，条目也声明不问） |
| 完全访问 + 每次审批（`qq-full-ask`） | `danger-full-access` + `ask` | 闸门：每次都问 |
| `custom`、查不到会话、`resolve` 抛错 | —— | 闸门直接拒（fail-closed，不猜） |

固定拒绝：`DENY_TOOLS`（派生 agent / 团队 / 工作流 / 插件市场 / 调度 / `cordis_inspect_*` / `mcp resources` 三件 / `load_workspace_dependencies`）；
文件类先过 `protectedFileReason`；群聊会话除只读工具与 MCP 命名空间外一律拒；工具参数带 `sandbox_permissions` 时归执行体处理。

要审批时返回 `{ kind: 'ask', reason, displayReason: { en, zh } }`，交给执行体的审批通道（DSH 的 `approval/request`），
桥接转发到 owner 的 QQ，审批编号在任何绑定通道（QQ 私聊 / 群聊 / 控制台）决定一次即生效。理由前缀是 `qq-bridge 审批（条目 <名字>）：工具 …`。

### 4.3 群聊口径

群聊判定不看会话档案，只看会话工作目录里有没有标记文件 `.qq-bridge-chat-workspace`（`isChatWorkspace(root)`）。
群聊会话拿到的是专用聊天工作区（约定 `<state>/chat-workspace`），因此只读权限也读不到宿主机资料：

- 可用：无害工具、四个 MCP 命名空间、只读文件工具（路径必须落在工作目录内）。
- 一律拒绝：写类、命令、终端、办公转换、`create_worktree`、未知工具——即使该会话的权限条目是「完全访问」。
- 越界读取的文案是「路径 X 不在本会话的工作目录内，群聊会话只能访问自己的临时目录」。

---

## 五、MCP 与技能：全局工具面

| 项 | 现状 |
| --- | --- |
| Hub 装配 | `createExtensionHub({ catalog, runtime, readSkill })`：没有 `policyFor`，没有 `preset`，不按预设名读策略文件 |
| MCP | MCP 页每台外部 server 一行常驻开关（`PATCH /api/extensions/mcp/:id { enabled }`），状态落 `state/extensions/mcp.json`，停用后 hub 拒绝调用；内置 server 由安装期写进执行体配置，页面上标注不可停用；没有再按会话 / 预设勾选的工具授权 |
| 技能：来源 | 只有内部与外部两类。内部＝`extensions/skills/<id>/SKILL.md`（桥接唯一管理的目录）；外部＝`DSH_HOME/skills` 与配置 `skills.dirs` 里的额外目录，桥接不改这些文件 |
| 技能：全局注入开关 | 技能页表格工具栏的「注入外部技能」（`GET/POST /api/config/skills` 的 `injectExternal`）：关掉后桥接根本不读外部目录，唤醒提示与技能清单里都不出现外部来源的技能，来源筛选也随之隐藏 |
| 技能：单条启停 | 每个技能（含外部来源）都能启停（`PATCH /api/extensions/skills/:id { active }`），状态记在 `state/extensions/skills-state.json` 的 `active` 表；内容一律只读（页面没有编辑入口，`PATCH` 带 `content` 只对内部技能生效），删除只允许内部技能，提示词块只列启用中的技能 |
| 技能：从仓库安装 | 技能页「从仓库安装」：`POST /api/extensions/skills/discover` 列出仓库里的技能，`POST /…/install` 拉选中的几个。地址支持 `owner/repo`、GitHub/Gitee 仓库地址与 `…/tree/<ref>/<子目录>`；来源与 sha 记在 `state/extensions/skill-sources.json`，`POST /…/check-updates` 与 `POST /…/:id/update` 负责检查与覆盖安装 |
| 会话详情工具卡 | 只读展示：平台声明 + 当前权限条目说明；不按会话过滤，也没有「本会话工具白名单」 |

工具面收敛只发生在两处：执行体给的权限目录（§三），以及 §4 的守卫与闸门。桥接内核不再计算「平台声明 ∩ 权限级别」。

---

## 六、控制台与接口

### 6.1 界面口径

| 位置 | 现状 |
| --- | --- |
| 全局配置 → 权限默认 | 下拉选项来自执行体目录，显示 `name ?? value`；没有内置等级枚举 |
| 会话详情 → 权限 | 同一份目录 + 执行体现值（`readPermission` 回读）+ 「已回落」标记 |
| 会话详情 → 「使用 Agent 默认预设」 | 一个开关，切 `agentPreset` 的 `injected` / `agent-default`；改动要进 `detailDirty`（`setSwitch` 不派发事件，需在回调里 `markDirty()`） |
| 会话详情 → 行为 | 只读展示生效行为（「跟随平台」或「本会话有覆盖」+ 生效值概要）；编辑入口只在平台详情「行为与提示词」 |
| Agent 平台详情 | 连接配置 + `modelCatalog`；没有能力编辑区、没有工具表 |
| MCP 页 / 技能页 | 各自一张列表 + 启停，即全局默认（§五） |

### 6.2 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/presets` | 执行体上报的预设清单（`listPresets()`），用于展示与校验 |
| `GET` | `/api/runtime/tool-catalog` | 只读工具目录：模型可见的工具组与分组说明，随执行体平台给出 |
| `GET` | `/api/config/permission` | 全局权限默认 + 目录选项 |
| `POST` | `/api/config/permission` | 写 `permission.default`（必须是目录里的条目名） |
| `PATCH` | `/api/sessions/:key/profile` | body 支持 `agentPreset`（三态）与 `permission`（条目名） |
| `GET` | `/api/sessions/:key/profile` | 回传 `agentPreset{ mode, value, catalogDefault }` 与权限回读值 |

### 6.3 文案口径

- 权限是「执行体的沙箱与审批」，不是「桥接的等级」。
- 直通 = 不注入桥接预设，其余一切照常（人格兜底、提示词、群管理、MCP 与技能全部保留）。
- 高危权限只提示风险，不阻止选择。

---

## 七、迁移与不变量

### 7.1 档案归一（加载时幂等）

- 目录结构版本 `SESSION_DIR_VERSION = 4`；带旧版本号的档案在加载时归一到当前形状，不改写用户手写的取值。
- 缺 `agentPreset` 时：`raw.capability === 'direct'` → `agent-default`，否则 `injected`（`injected` 是缺省）。
- 旧 `planId` / `mode` 不再读取：行为只认覆盖对象，旧字符串取值（`social-v1` / `social-v2` / `none` / `chat`）
  在 `normalizeBehaviorOverride` 里按「不是对象」处理成 `null`，即跟随平台；不会报错，也不会猜成某一组字段。
  准入名单的旧形状由 `src/session/migrate.mjs` 单独迁一次（§7.1 首条），与行为无关。
- `permission` 认不出的名字（含已不存在的等级名）归一为 `inherit`，不猜新名字。
- `permissionMirror` 只参与漂移判断，不参与生效值。

### 7.2 不变量

1. **单一预设**：任何进程内只有一份桥接 preset patch（`bridge`），行集合固定。
2. **零自维护等级**：桥接没有等级表，`permission` 只存执行体目录里的条目名。
3. **能力边界归执行体**：守卫不看权限档，只摘桥接专属工具、只做群聊目录收容；能不能写盘、能不能起命令由沙箱裁决。
4. **拿不到会话就只放 SAFE 集**：守卫解析不到 `Session` 时不做「假装只读」的降档。
5. **单一询问者**：同一次调用只由一方发问——执行体有边界时归执行体，只有条目声明 `ask` 且沙箱无边界时闸门代问。
6. **闸门不放宽**：只在上游 `allow` 时介入，deny / ask 原样返回；条目不认识（`custom`）就拒。
7. **恒拒项与权限无关**：派生、编排、插件、调度、跨会话读取在任何权限下都不出现。
8. **目录跟执行体走**：换执行体不改桥接的权限数据，只换 `listPermissionPresets()` / `applyPermission()` 的实现。
9. **群聊只看标记文件**：`.qq-bridge-chat-workspace` 是唯一判据，不读档案、不读行为引擎。

### 7.3 自检

| 命令 | 钉住什么 |
| --- | --- |
| `npm run scan:tool-names` | 守卫的恒拒 / 放行名单与执行体实际工具名双向求差 |
| `npm run verify:artifacts` | 产物与源未漂移 |
| `npm run test:artifact-pipeline` | 适配器发现 / 校验 / 幂等 / 平台隔离 |

> `scripts/check-profiles.mjs` 的断言清单仍是「行为引擎 / 行为类型 / 行为档案」三件套，0.4.2 删掉 `src/behaviors/`
> 后该脚本无法运行（`ERR_MODULE_NOT_FOUND`），属代码侧待补项；预设与权限的契约以本文 §1 / §三 为准。
