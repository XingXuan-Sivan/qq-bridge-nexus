# 工作区模型 —— 一套与平台无关的工作区体系

> 状态：✅ 已实现（W1、W3、W4；W2 的工作区能力位随 W1 落地，W5 收口）。
> 实施规格 / 任务清单 / 偏差记录：`docs/_internal/WORKSPACE_SPEC.md`、`WORKSPACE_TASKS.md`、`WORKSPACE_DEVIATIONS.md`。
> 取代 `PERMISSION_BOUNDARY.md` §5 的三个方向（P/A/B）——那些方向都以「一会话一目录」为前提，已按本文件整体推翻。
> 本文同时收口「权限不得叠层」的改动：群聊降档删除、受保护路径收缩到三个凭据文件。

---

## 1. 为什么要重做

### 1.1 三条报错背后的同一个根

2026-11-22 的三条实测报错（证据见 `PERMISSION_BOUNDARY.md` §1）分别来自三个不同的机制，但都落在「工作区」这一个概念上：

| 报错 | 直接原因 |
| --- | --- |
| `the user rejected tool "pwsh"` | 旧闸门（进程内旧模块）在完全访问下仍 `ask`，而该条目 `approval: never`，执行体在派发审批前直接 `rejected` |
| `路径「…\state\agents\…」属于桥接/DSH 的凭据或管理状态` | 会话默认工作目录 `state/agents`、`state/chat-workspace` 整段落在受保护前缀 `<repo>/state` 里 |
| `工具「pwsh」需要本地执行能力，群聊会话只允许…` | 闸门按「工作目录里有 `.qq-bridge-chat-workspace` 标记」判定群聊，再整体降档 |

第三条尤其是设计问题：**同一权限等级下，私聊能写、群聊不能写**。

### 1.2 现有实现（待删除）

- `src/bridge.js:1766-1772` `sessionWorkspaceDir(key)`：群聊 → `state/chat-workspace`（写 `.qq-bridge-chat-workspace` 标记），私聊 → `cfg.sessionCwd` 或 `state/agents`。
- `src/bridge.js:12715-12723`：`agentPort.createWorkspace({ path: dir })` 建 DSH 项目，`ensureSession({ workspaceId })` 把会话挂进去；标题分别是「QQ 群聊」与 `cfg.workspaceTitle`。
- `config.json`：`sessionCwd`（默认空）、`workspaceTitle`。
- 会话档案：`chatWorkspace`（`src/session/directory.mjs:129`）、`binding.workspaceId`（`:155`）。
- 守卫与闸门：`artifacts/dsh/qq-agent-presets/qq-tool-restrict.mjs`、`qq-approval-gate.mjs` 都读 `isChatWorkspace(root)`；`protected-paths.mjs` 把整个 `<repo>/state` 列为不可触碰。

### 1.3 用户定下的三条硬要求

1. **工作区**要统一、跨平台、不绑定 DSH、可演进：不能默认系统只有 QQ 一个平台，要考虑新平台、QQ 新增会话分类、插件自建工作区（如黑话学习）。
2. **权限**不得在权限体系之外再叠一层：群聊与私聊同一条判定、同一个等级；私聊能做的群聊必须能做。
3. 未发布 ⇒ 迁移一次完成，不留兼容层，不写事后迁移脚本；改完旧口径即非法。

---

## 2. 调研

### 2.1 AstrBot 4.29.1（本地源码 `C:\Users\starl\Desktop\1_Tool\AstrBot\AstrBot`）

**它把「工作区」做成一级模型，且区分三种类型**（`astrbot/core/workspace.py:11-19`）：

```python
WORKSPACE_TYPE_SESSION = "session"   # 每个会话一个目录
WORKSPACE_TYPE_PROJECT = "project"   # ChatUI 项目共享目录
WORKSPACE_TYPE_CUSTOM  = "custom"    # 用户指定绝对/相对路径
```

- 会话工作区：`data/workspaces/<归一化 umo>`（`default_workspace_root`，`:65-76`）；归一化规则是把 `platform:type:id` 里非 `[A-Za-z0-9._-]` 的字符整体替换成 `_`（`:22-32`）。**它确实是一会话一目录**——因为它没有「项目侧边栏」这种按目录聚合的宿主界面。
- 项目工作区：`data/workspaces/project_<id>`（`:79-91`），多个会话共享。
- 自定义工作区：相对路径必须落在 workspaces 下，绝对路径放行（`:94-118`）；API key 项目额外限制必须在 workspaces 内（`:159-164`）。
- 目录分工（`astrbot/core/utils/astrbot_path.py`）：`data/workspaces`（工作区根）、`data/plugin_data`（**插件数据独立**）、`data/temp`、`<系统临时目录>/.astrbot`。
- 工具侧不硬编码边界，而是把工作区根当参数传下去：`fs.py:85-104` 的 `_read_allowed_roots(umo, current_workspace_root)`、`workspace_root_for_context(context)`（`astrbot/core/tools/computer_tools/util.py`，按 UMO 查项目记录解析出根，异常时回落默认根）。
- 读写允许根不同：读 = 技能 + 插件技能 + 工作区 + 系统临时；写 = 工作区 + 临时（`fs.py:139-176`）。
- 路径校验集中在一处：`local_file_security.py:12-41` `open_file_in_allowed_roots()`——绝对路径、必须在允许根内、拒绝 `..`、拒绝符号链接/硬链接别名。
- 权限档位 `filesystem_scope: none / workspace / host` 只决定「用哪套允许根」，不另建体系。

**可借鉴**：工作区是一等对象、三种来源（会话/项目/自定义）、允许根由工作区派生、插件数据独立成区。
**不该照搬**：一会话一目录（我们没有 AstrBot 那种宿主界面约束，反被 DSH 的项目列表惩罚）。

### 2.2 DSH 0.2.2-rc.2（`@deepseek-ai/dsh-workspace/README.zh.md`）

硬约束两条：

1. **每个规范路径一条记录**（`fs.realpath` 是唯一性规范，`:93`）：一个目录 = 一个项目。
2. **会话加入它运行目录所在的项目**，且「新会话必须记录可解析为项目目录的工作目录」（`:73`）；归属是**创建时写入的记账**，不是读时按前缀推导（`:94`）。

能力面（`WorkspaceRegistry`）：`create(path, title?)`（目录已注册则原样返回，标题默认取路径最后一段）、`rename`、排序、`hideSession`／`restoreSession`、`archiveSession`（先问 `workspace/session-activity`，非空则以 `WorkspaceActiveSessionError` 拒绝）、`remove`（**不删目录、不删会话**，会话回落 Ungrouped）。对模型完全不可见、零 token。

⇒ **物理 cwd 的数量必须等于「工作区的数量」，而工作区数量必须由设计决定，不能由会话数量决定。** 这正是用户说的「大量独立工作区」问题的根源。

### 2.3 社区

- **Claude Code**：工作区 = 启动目录（一个目录一个项目）；额外目录用 `permissions.additionalDirectories`；秘密用**短 deny 清单**（与权限模式正交，Read/Edit/Bash 共用）。
- **OpenHands**：会话运行在容器里，`workspace_mount_path` 把宿主目录挂进沙箱；越界访问靠容器边界而不是枚举禁止路径。
- **LangBot / Koishi**：没有「项目」概念，插件各自持有数据目录（Koishi `data/<plugin>`）；会话级文件共享靠用户自己的工作目录，框架不管。

**三条共识**：边界用「允许根」表达；秘密用「短清单」表达；绝不把「应用自己的状态目录」当边界。

---

## 3. 核心模型

### 3.1 概念

```
Workspace（工作区）
  id     稳定标识（配置内唯一，出现在会话档案与界面里）
  title  显示名
  kind   shared | project | custom
  root   绝对路径（创建时 realpath 一次，之后只认它）
```

- **shared**：桥接托管的工作区，根固定为 `<repo>/workspaces/<id>`，用户不填路径。
- **project**：用户指定的已有目录（仓库、文档目录…），桥接不创建也不管理内容，只把它登记为工作区。
- **custom**：用户指定的绝对路径，语义同 project，但允许指向任意位置（AstrBot 的 `custom` 对位）。

`kind` 只影响「路径从哪来、由谁负责创建」，不影响权限判定——判定只看工作区根与权限等级。

### 3.2 绑定：会话 → 工作区

- 会话档案记 `workspace: { id }`（**替代** `chatWorkspace` 与 `binding.workspaceId` 两个字段）。
- 默认绑定：`state/workspaces.json` 的 `default`（缺省为内置的 `main`）。
- 显式绑定：控制台工作区页可为单个会话改绑（`PATCH /api/sessions/:key/profile` 的 `workspace` 字段）。
- 解析顺序：会话档案 → 平台默认（`platforms.users.<p>.workspaceId`，可选）→ `workspaces.default`。
- 找不到工作区（被删）⇒ 回落默认并标「已改名/已删除」，与会话档案里权限条目的回落口径一致。

### 3.3 唯一的默认划分：不按群聊/私聊分

工作区与「会话形态」无关：私聊、群聊、将来的讨论组/频道，默认都落在同一个工作区。理由：

- 权限等级已经表达能力差异；再用会话形态派生第二条判定，就是用户明确禁止的「叠层」。
- 会话形态是**用户平台的事实**，不该泄漏进工作区解析（`src/session/key.mjs` 的 `shape` 只用于准入与出站判定）。

**允许的例外**：管理员显式把某个会话绑到别的工作区（这是配置，不是隐式规则）。

### 3.4 目录布局（跨平台、可演进）

工作区根固定在项目根的 `<repo>/workspaces`（**不做配置项**——想用别处就登记一个 `project`/`custom` 工作区），运行时数据仍留在 `<repo>/state`：

```
<repo>/workspaces/
  main/                       # shared 工作区（默认绑定），由桥接创建
  slang/                      # 另一个 shared 工作区（示例：黑话学习）
<repo>/state/
  plugin-data/<pluginId>/     # 插件数据（模型不可见）
  media/                      # 媒体工件库（inbound/ derived/ tmp/，内容寻址）
  tmp/                        # 会话临时目录（等价 AstrBot 的 data/temp）
<system temp>/.qq-bridge/     # 系统临时目录（等价 AstrBot system_tmp）
```

关键点：

- **工作区目录与运行时数据分开**：`workspaces/` 是模型看的、可以随便写；`state/` 是桥接自己的账本与缓存，不进工作区。
- **id 决定目录名，不决定层数**：新增一个工作区 = 新增一个目录，不改层级结构。
- **不从会话 key 派生目录**：会话数量与工作区数量彻底解耦。
- **平台无关**：路径里不出现平台名，也不出现 `private`/`group`。
- 工作区目录名用 `[a-z0-9-]` 白名单（配置校验时拒绝其它字符，避免跨平台文件名问题）。
- `shared` 工作区的目录由桥接创建；`project`/`custom` 必须已存在（与 DSH `create(path)` 的校验一致），否则拒绝保存。
- `<repo>/workspaces/` 进 `.gitignore`（工作区内容不随仓库走）。

### 3.5 与 Agent 平台的映射（核心 → 适配层）

核心只产出 `workspace`（id + 绝对 root），由 Agent 平台适配层落到它自己的概念：

| Agent 平台 | 映射 |
| --- | --- |
| DSH | `workspace.create({ path: root })`（幂等）→ 若 `created` 则 `rename(title)`；`ensureSession({ workspaceId })` 把会话挂进去 |
| ACP | 无工作区概念：把 root 当 `cwd` 传（`acp/port.mjs:338-341` 现在忽略 `workspaceId`，改为直接接受 `cwd`） |
| 未来的平台 | 只实现「把 root 变成它的工作单元」这一件事 |

约束（写进适配层契约，测试断言）：

- 同一工作区在一次进程生命周期内只 `create` 一次（缓存 `id → workspaceId`），避免每建会话一次往返。
- 会话的 cwd 必须等于工作区 root（DSH 的归属记账要求「可解析为项目目录的工作目录」）。
- 不同工作区 → 不同的 DSH 项目记录：**这是期望行为**（一个真实项目一个条目），不是问题。

### 3.6 插件工作区

插件（`src/plugins/*`）需要落盘数据时用 `ctx.workspace.register({ id, kind: 'shared' | 'plugin' })`：

- `plugin` 类目落在 `<repo>/state/plugin-data/<pluginId>/`，**不登记为 Agent 工作区**，模型不可见（黑话学习的词库属此类）。
- 若插件确实需要让模型读写的目录（例如「学习笔记」），登记 `shared` 工作区并显式要求某个会话绑定它——这是配置动作，不是自动暴露。
- 插件卸载不删数据（与 DSH「移除项目不删目录」同一原则）。

---

## 4. 权限：删掉叠层

### 4.1 判定表（唯一一张）

权限条目 → 执行体（沙箱模式 + 审批策略）→ 工具可执行性。桥接**不再按会话形态二次判定**。

| 条目 | 沙箱 | 审批 | 群聊/私聊差异 |
| --- | --- | --- | --- |
| `read-only` | read-only | ask | 无 |
| `workspace-write` | workspace-write | ask | 无 |
| `danger-full-access` | danger-full-access | never | 无 |
| `full-ask`（部署侧） | danger-full-access | ask | 无 |

表中四条是**本部署当前**的目录内容，不是核心常量：核心不认识任何条目名，一律以执行体 `permissionPresets.catalog()` 为准（见 §4.4）。

### 4.2 删除项

1. `qq-approval-gate.mjs`：删 `isChatWorkspace` 分支与「群聊除只读外一律拒」，删 `plan.chat`；`readPlan()` 只读 `permissionPresets.current(session)`。
2. `qq-tool-restrict.mjs`：删 `chat` 相关分支与 `CHAT_WORKSPACE_MARKER`；守卫只剩两件事——恒拒工具清单（与权限无关）、受保护凭据文件（与权限无关）。
3. `protected-paths.mjs`：`PROTECTED_PATHS` 收缩为三个文件 `<repo>/config.json`、`<dshHome>/.credentials.yaml`、`<dshHome>/guard`；删掉整目录 `<repo>/state`（这正是当前「工作区读写时读不了自己文件」的根因）。
4. `sessionWorkspaceDir()`、`chatWorkspaceDir()`、`CHAT_WORKSPACE_MARKER`、`isChatWorkspace()`、会话档案 `chatWorkspace` 字段、`config.sessionCwd`：全部删除。
5. `docs/PRESET_PERMISSION_MODEL.md`、`RULES.md`、`EXTENSION_PLATFORM.md`、`SESSION_SUBSYSTEM.md` 里「群聊降档」「群聊空目录」「标记文件」口径同步删除。

### 4.3 保留项

- 单一询问者规则（有沙箱边界时执行体问，`danger-full-access` + `ask` 时闸门代问）。
- `approval: never` 时不发起审批（沙箱即边界）。
- 群聊里的 QQ 平台工具（`mcp__snowluma__*`）不受影响——它们在恒拒清单之外，与权限无关。

### 4.4 条目名一律来自执行体目录（不留硬编码）

权限条目是**执行体的事**，桥接既不自建等级表，也不假设存在某个名字。当前代码违反这一点的三处，实施时一并改掉：

| 位置 | 现状 | 改为 |
| --- | --- | --- |
| `src/session/permission.mjs` | `export const DEFAULT_PERMISSION = 'workspace-write'`；`normalizePermissionConfig()` 用它兜底，`pickPermission()` 回落顺序是「要的名字 → `workspace-write` → 目录第一项」 | 删掉常量。未配置时取目录的 `defaultPreset`；目录没给就用目录第一项；目录为空则不设默认（会话保持 `inherit`，控制台提示「执行体没提供条目」） |
| `src/session/permission.mjs` | `pickPermission()` 把 `workspace-write` 当隐式优先项 | 回落顺序改为「要的名字 → `defaultPreset` → 目录第一项」，与目录声明顺序一致 |
| `src/runtime/safety-prompt.mjs` | `PERMISSION_HINTS` 写死 `read-only` / `workspace-write` / `danger-full-access` / `auto` / `custom` 五条文案 | 改为「条目 `name` + `description`（来自 catalog）优先」，只有 catalog 没给描述时才用通用句（现有 `UNKNOWN_PERMISSION_HINT`）；不再按名字判断能力 |

配套要求：

- `config.json` 的 `permission.default` 保存时校验「必须在当前目录里」，越界直接 400，不留死配置。
- 校验测试：把 `permissionPresets.catalog()` 换成只含 `custom-a` / `custom-b` 的假执行体，桥接全流程（建会话、`/perm`、控制台、提示词）仍能工作——这是「没有硬编码」的可执行证据。
- `full-ask` → `full-ask` 的改名同步落在：部署侧 `~/.dsh/profiles/desktop/cordis.patch.yml`、`scripts/test-agent-port.mjs`、`scripts/test-audit-setup-guards.mjs`、`scripts/verify-adaptation.mjs`、`scripts/test-platform-registry.mjs`、以及活文档（`docs/archive/**`、`docs/release/legacy/**` 是历史记录，不改）。

### 4.5 `/perm` 的信息展示

现状 `可选：read-only=read-only / workspace-write=workspace-write / …` 属于「值=值」的机械拼接，改为按条目自身的名字展示：

- `value` 与 `name` 相同（执行体没另给显示名）⇒ 只显示一次：`read-only`。
- 不同 ⇒ `value（name）`：`full-ask（QQ 桥接 L3（完全访问 + 每次审批））`。
- `本会话权限` 行同样按这条规则渲染，不再依赖 `labels` 硬映射。
- 「跟随全局 / 单独设置」与用法行保持不变。

---

## 5. 配置与状态

### 5.1 工作区清单（`state/workspaces.json`）

```jsonc
// state/workspaces.json（0600，不进仓库；与 state/scheduler.json 同一套写法：原子写、启动加载、控制台改）
{
  "version": 1,
  "default": "main",
  "items": [
    { "id": "main", "title": "桥接工作区", "kind": "shared" },
    { "id": "repo", "title": "qq-bridge-nexus", "kind": "project", "root": "C:\\Users\\starl\\Desktop\\1_Tool\\AstrBot\\qq-bridge-nexus" }
  ]
}
```

工作区列表是**用户数据**，不进 `config.json`；初始内容预置 `main`（shared）与一条本仓库的 `repo`（project，不自动绑定）。工作区根不是配置项（固定 `<repo>/workspaces`），`shared` 的 `root` 由 `id` 派生，不落盘。

校验（保存时拒绝，不留死配置）：`id` 唯一且匹配 `[a-z0-9-]{1,32}`；`default` 必须指向存在的 `id`；`project`/`custom` 的 `root` 必须存在且是目录；`shared` 不允许填 `root`；`id` 被会话绑定时不允许删除（或删除时把绑定迁回默认并记审计）。

### 5.2 会话档案

```jsonc
{ "workspace": { "id": "main" }, "permission": "workspace-write", ... }
```

删除 `chatWorkspace`；`binding.workspaceId` 改为适配层缓存（`workspace.id → 平台侧 id`），不再进档案。

### 5.3 清理（一次性，不做脚本）

- 旧 `sessionCwd` / `workspaceTitle`：从配置默认值与读取代码里删除，不读旧键。
- 旧目录 `<repo>/state/agents`、`<repo>/state/chat-workspace`：实施时**直接删除**（实测基本是空的），不做搬迁、不做启动提示、不写迁移代码。
- 旧会话档案里的 `chatWorkspace` 字段：`directory.mjs` 不再声明，归一化时自然丢弃；会话按新规则重算工作区。

> 这不是兼容层：代码里没有任何分支为旧值服务，写入侧只写新形状，旧目录与旧键在同一批改动里消失。

---

## 6. 控制台

「会话与审批」页的第三个标签页「工作区」，与会话映射、审批提问同页切换（`public/console/pages/sessions/`，标签条、面板与表格都走既有组件；增删改即时生效，表格自带按钮，不进页面底部统一保存）：

- 列表：id、标题、类型、根路径、被多少会话绑定；`shared` 显示「由桥接创建」，`project`/`custom` 显示路径是否存在。
- 操作：新建（选类型）、改名、设为默认、删除（只删登记，不删目录；有会话显式绑定时拒绝并列出会话）。
- 会话详情页：工作区下拉（列出所有未隐藏工作区 + 「跟随默认」）；改绑后旧执行体会话退役，下一条消息在新目录重建。
- 启动对账顺带修目录漂移：在线会话的 `cwd` 与当前工作区不一致时按「退役 → 重建」处理，避免执行体继续跑在已删除的旧目录里（见 `SESSION_SUBSYSTEM.md` §7.3）。
- 接口：`GET /api/workspaces`、`POST /api/workspaces`、`PATCH /api/workspaces/:id`、`DELETE /api/workspaces/:id`；会话改绑走既有 `PATCH /api/sessions/:key/profile`。

---

## 7. 分批次（实施顺序）

| 批次 | 内容 | 判据 |
| --- | --- | --- |
| W1 | 核心：`src/workspace/model.mjs`（`resolveWorkspace`、`validateWorkspaces`、`sharedRootOf`）、配置块、删除 `sessionCwd`/`chatWorkspace` | 单测覆盖解析顺序、校验拒绝、回落；`grep -r "sessionCwd\|chatWorkspace\|CHAT_WORKSPACE_MARKER" src` 零命中 |
| W2 | DSH 适配：`createWorkspace` 缓存与标题、cwd == root 断言、ACP 传 `cwd` | 会话创建只建一次项目；两个会话同工作区 → 同一个 `workspaceId` |
| W3 | 权限去叠层：守卫/闸门删 `chat`、`protected-paths` 收缩、文档同步 | `test-audit-setup-guards` 重写；三档权限 × 私聊/群聊 全组合行为一致 |
| W4 | 控制台工作区页 + 会话改绑 | 接口与页面；Playwright 缺失则记 Blocked |
| W5 | 门禁与文档：全量测试、`docs/` 口径、`RULES.md` | `test:audit` 仅剩 SnowLuma 两条 |

实施状态：W1 ✅、W3 ✅、W4 ✅；W2 的「工作区能力位 + 适配层 `ensureWorkspace`」在 W1 一并落地（ACP 不声明该能力，只传 `cwd`），不再单列；W5 在本次收口完成。

---

## 8. 验收

1. 私聊与群聊在同一权限条目下，同一工具的通过/拒绝结果完全一致（测试矩阵）。
2. `workspace-write` 下能给会话自己的工作区写文件、读文件；不再出现「属于凭据或管理状态」的误判。
3. `danger-full-access` 下可写工作区之外的路径；`read-only` 下一律不能写。
4. DSH 项目列表里只有一个桥接工作区（默认绑定），除非用户显式登记了 `project`/`custom`。
5. 新建第二个 `shared` 工作区并把某会话绑过去后，DSH 侧出现且仅出现一个新的项目条目。
6. 群聊会话不再因为形态被降档：`/perm` 切到 `workspace-write` 后群里能写自己的工作区。
7. 全仓 `grep` 旧口径零命中：`sessionCwd`、`chatWorkspace`、`CHAT_WORKSPACE_MARKER`、`isChatWorkspace`、`state/agents`、`state/chat-workspace`、`full-ask`、`DEFAULT_PERMISSION`。
8. 把执行体目录换成一个只有 `custom-a` / `custom-b` 的假实现，建会话、`/perm`、控制台、提示词全流程仍可用（证明没有硬编码条目名）。
9. `/perm` 不再出现 `x=x` 形式的重复：同名只显示一次，异名显示 `value（name）`。

---

## 9. 已定决策

| 编号 | 问题 | 决定 |
| --- | --- | --- |
| W-a | 默认工作区放哪 | 项目根新增 `workspaces/` 目录作为工作区根；默认工作区 = `workspaces/main`，`shared` 工作区都落在这里 |
| W-b | 群聊工作区 | 全部群与私聊共用一个默认工作区（不按群分目录，DSH 项目数不随群数增长） |
| W-c | 插件数据可见性 | 插件数据永远模型不可见，放 `state/plugin-data/<pluginId>/`，不登记为工作区 |
| W-d | 旧工作目录 | 直接删除 `state/agents`、`state/chat-workspace`，不提示、不搬迁、不写迁移代码 |
| W-e | 工作区列表放哪 | 不进 `config.json`；单独放 `state/workspaces.json`（0600、原子写），与 `state/scheduler.json` 同一套写法 |
| W-f | 初始内容 | 预置 `main`（shared）与一条指向本仓库的 `repo`（project，不自动绑定） |
| W-g | 权限条目名 | 一律来自执行体 `catalog()`：删 `DEFAULT_PERMISSION`、`pickPermission` 不再优先 `workspace-write`、`PERMISSION_HINTS` 改为目录描述优先（§4.4） |
| W-h | 权限条目名不带平台前缀 | 完全访问的默认条目统一叫 `full-ask`；代码、测试、部署配置与活文档一次改完，旧前缀不再被接受 |

### 9.1 实施对照（W5 核对）

| 决策 | 代码证据 |
| --- | --- |
| W-a | `src/workspace/model.mjs` 的 `sharedRootOf()` / `defaultWorkspaces()`；`src/bridge.js` 启动时给每个 `shared` 建根 |
| W-b | `src/bridge.js` 的 `workspaceFor(key)`：显式绑定 → 默认 → 首项，群聊与私聊同一条路径 |
| W-c | 插件数据仍留在 `state/plugin-data/`，不登记为工作区（本轮未改动该目录） |
| W-d | `grep -r "state/agents\|state/chat-workspace"` 在 `src/`、`artifacts/` 零命中；两个旧目录已删除（DW-08） |
| W-e | `src/workspace/store.mjs` 的 `createWorkspaceStore({ file: state/workspaces.json })`，原子写复用 `src/lib/json-store.js` |
| W-f | `defaultWorkspaces(repoRoot)` 返回 `main` + `repo`；测试 `test-workspace-model.mjs` |
| W-g | `src/session/permission.mjs` 已无 `DEFAULT_PERMISSION`；`test-permission.mjs` 七例覆盖回落与空目录 |
| W-h | `grep -r "qq-full-ask"` 只剩 `docs/archive/**` 与 `docs/release/legacy/**`（历史存档） |

---

## 10. 实施边界（写清楚以免跑偏）

- 只动工作区、权限判定、受保护路径、控制台工作区页与相关文档；不碰媒体管线、身份投影、审批总线的既有语义（那三套已在 A1–A4 / M0–M5 收口）。
- 不新增权限等级、不新增会话形态特判；`workspaces` 是唯一新增的配置块。
- 所有旧键在同批改动里删除；`grep` 判据见 §8 第 7 条。
- 每批结束跑 `node scripts/test-audit.mjs`、`npm run verify:adaptation`、`npm run test:issues`、`npm run test:regressions`。
