# 人物库从核心剥离：方案与分阶段计划

> 状态：方案（待拍板），2026-12-09。本文只做盘点与设计，不改核心代码。
> 具体接口、包清单、命令/工具/路由、页面结构、删除清单与验收见 [`PEOPLE_PLUGIN_SPEC.md`](PEOPLE_PLUGIN_SPEC.md)。
> 前置：`admin` 块的审批预览上限已迁到 `approvals.previewMaxChars`（提交 `7036d96`），与本文的剥离方案无关。

## 1. 结论

**该剥，而且必须整块剥。**

`/whois` 只是露在表面的一条命令。它背后的 `src/social/people.js` 以 QQ 号为唯一主键，人物库的会话作用域是 `group:<群号> / private:<QQ号>`，成员事件、提示词、AI 工具、控制台 API、跨会话 presence、进群/退群唤醒全部依赖这份数据。只删 `/whois`，等于把平台假设留在核心的更深处。

**推荐目标**：做一个独立的、只对 QQ 生效的内置插件 `people`，由它拥有：

- 人物库数据与状态文件；
- 人物提示词节点；
- `/whois`、`/person`、`/people`、`/note`、`/share`、`/review` 命令；
- `get_member` 工具组；
- 人物管理 HTTP/控制台路由；
- 进群/退群/名片变更的观察与对账。

**核心保留**：平台中立的事件分发、成员名录读取、唤醒请求受理。核心不再知道 QQ 号、人物库、`/whois`。

**这不是纯搬家**。当前插件宿主缺三个能力（§5），必须先补，否则插件拿不到成员事件和名录，也无法决定进群是否唤醒。本文建议先补宿主接口，再迁插件，最后删核心。

## 2. 为什么不能只删 `/whois`

### 2.1 命令只是入口

`src/commands/admin.mjs` 里的人物命令是：

| 命令 | 权限 | 依赖 |
| --- | --- | --- |
| `/whois <QQ>` | admin | `whoisText` → `people.getPerson` |
| `/people [关键词]` | admin | `people.listPeople` |
| `/review` | admin | `people.data.legacyReview` / 共享申请 |
| `/person name/level/prefer/alias/forget` | admin/owner | `people.updatePerson/deletePerson` |
| `/note add/del` | admin/owner | `people.addNote/deleteNote` |
| `/share approve/reject` | owner | `people.reviewNote` |

这些命令都直接把参数当 QQ 号解析（`QQ_RE = /^\d{1,12}$/`），帮助文案也写「某个 QQ」。

### 2.2 数据模型是 QQ 身份

`src/social/people.js`（650 行）的核心约束写在文件头：

- 身份主键是「平台上的稳定用户 id（QQ 号）」；
- 昵称/群名片只做附带字段，绝不参与身份合并；
- 作用域是 `<类型>:<id>`，实际使用 `group:<群号>` / `private:<QQ号>`；
- 导出 `normalizeQQ`，`people` 对象的 key 就是 QQ 号；
- `normalizeConversationId` 用纯数字正则；
- `migrateV1ToV2` 迁移旧人物结构。

因此即使删掉命令，人物库、提示词和工具仍然把 QQ 身份带进核心。

### 2.3 还有六条链路

| 链路 | 位置 | 说明 |
| --- | --- | --- |
| 提示词 | `src/bridge.js` 的 `core-people` 节点 / `peopleText` | 每轮按在场人物注入 `<people>` |
| 消息观察 | `src/bridge.js` 消息入口 `ext.observeMessage` | 记录发言、名片、认识程度 |
| 成员事件 | `src/bridge.js` `handleMemberNotice` → `processMemberEvent` | 入群/退群/改名，决定是否唤醒 |
| 成员对账 | `src/bridge.js` `reconcileConversationMembers` | 连接后拉 `member.list`，补断线期间漏掉的成员变化 |
| AI 工具 | `src/actions/groups/get_member.mjs` | `get_active_members` / `get_person` / `note_person` |
| 控制台/HTTP | `/api/people`、`/api/socialV2/person`、`/api/socialV2/person-note`、`/api/socialV2/cross-group` 的 presence | 供工具和外部页面使用 |

另外 `statusText()` 里还有一行「人物库：N 人 / N 条记忆」；`cross-conversation.js` 的 `queryPresence` 也直接读 `people.getPerson`。

### 2.4 控制台没有人物页

控制台目前没有人物管理页；`/whois` 也没有控制台入口，只能在私聊里发命令，或从 `/help` 看到。你「界面上没见过」是事实，不是遗漏。这反而说明它是个隐藏的核心面：没有页面、没有导航、没有平台边界。

## 3. 现状盘点

### 3.1 模块与体量

| 文件 | 行数 | 与人物库的关系 |
| --- | ---: | --- |
| `src/social/people.js` | 650 | 人物库本体：观察、对账、记忆、删除、统计 |
| `src/social/memory-policy.js` | 156 | 人物视图与 `<people>` 渲染（`buildPersonView` / `renderPeopleBlock`） |
| `src/social/conversation-events.js` | 99 | 成员事件归一化，导入 `people.js` 的 QQ 正则 |
| `src/social/conversation-config.js` | 60 | `continuity.*` 的会话级配置读取 |
| `src/commands/admin.mjs` | 204 | 人物命令 + 非人物命令（status/approvals/audit/panic/say） |
| `src/bridge-extensions.js` | 460+ | 门面：人物库实例、`peopleBlockFor`、`whoisText`、`reviewText`、`statusText` |
| `src/actions/groups/get_member.mjs` | 110 | 人物工具组，调用核心 HTTP |

### 3.2 数据流

```
平台入站
  ├─ 消息 ──► bridge 消息入口 ──► ext.observeMessage ──► people.observeMessage
  ├─ 成员通知 ──► handleMemberNotice ──► processMemberEvent ──► people.observeJoin/Leave/Card
  └─ 连接 ──► reconcileConversationMembers ──► people.reconcileConversation

唤醒前
  └─ peopleBlockFor(key, presentIds) ──► renderPeopleBlock ──► <people>

AI 工具
  └─ get_member（3 个 op） ──► /api/socialV2/person、/person-note、/active-members

管理
  ├─ /whois /person /people /note /share /review ──► people.*
  └─ statusText / reviewText ──► people.stats/data
```

### 3.3 配置面

`cfg.continuity` 目前是核心配置（`src/bridge.js:1581` 起），字段包括：

```text
enabled, sharePolicy,
injectPeople, injectMaxPeople, injectMaxChars,
reconcileOnConnect,
joinEvents.wake / wakeOn,
leaveEvents.wake,
conversations.<id>.recordable（旧键 groups 兼容）
```

这些字段全部是人物库语义，剥离时应整体成为插件配置；核心不再解析 `continuity`。

### 3.4 状态文件

`state/social/people.json`，结构大致：

```text
{ version, people: { [qq]: Person }, conversations, legacyReview, ... }
Person: qq, nickname, preferredName, acquaintance, conversations, notes, aliases, preferences, private, ...
```

这是 QQ 主键的数据，不能留在核心状态目录；迁移后应位于插件自己的 `state/plugins/<id>/` 下。

### 3.5 没有人物页，但 API 已经公开

`/api/people` 支持列表/更新/删除/加备注/审核；`/api/socialV2/person` 与 `person-note` 供 AI 工具使用；`/api/socialV2/cross-group` 的 presence 也走人物库。这些端点当前是核心路由（`src/bridge.js`），剥离后应由插件路由提供，或随插件一起删除。

## 4. 设计约束

1. **核心零 QQ 语法**：核心代码/配置/文档中不得出现 `QQ_RE`、`normalizeQQ`、`people` 数据、`/whois`、`get_member` 的 QQ 语义。
2. **数据单一所有者**：迁移后只有插件写人物库；核心不再保留 `people` 实例或 `continuity` 配置。
3. **插件平台声明**：插件清单 `platforms: ["qq"]`；在非 QQ 平台不激活（或激活后 `ctx.userPlatforms` 守卫）。
4. **硬切，不做双写**：项目未发布，允许一次性迁移；禁止核心与插件同时维护人物库。
5. **命令/工具名字不变**：`/whois`、`get_member` 对用户保持原名，只是注册者从 core 变为 plugin。
6. **提示词位次必须显式决定**：`people` 目前是核心保留锚点（`PROMPT_STRUCTURE_NODES.md` 的 11 个顶层位次之一），插件不能占用保留名。剥离会改变提示词顺序，见 §6.4。
7. **不把 `/say` 混进来**：`/say <群号>` 也是 QQ 语义，但它不属于人物库；单独决策。

## 5. 宿主能力缺口（关键）

插件现在有 `ctx.prompt / commands / actions / console.route / state`，这些够承载人物库的读写与展示；**不够承载“观察”和“唤醒”**。

| 缺口 | 现状 | 为什么挡路 | 建议补法 |
| --- | --- | --- | --- |
| 消息观察 | `onInbound` 只给 `key/text/userId/at/backfill` | 没有 `card/nickname/displayName`，人物库记不了名片与昵称 | 给 `onInbound` 载荷补 `displayName`、`card`、`nickname`；保持字段可选 |
| 成员事件 | 只有消息钩子；`handleMemberNotice` 在核心内部 | 插件看不到入群/退群/改名，无法维护成员关系 | 新增 `onPlatformEvent` 钩子，事件类型 `member.join` / `member.leave` / `member.card`，载荷带会话、用户、显示名、时间 |
| 成员名录 | 核心直接 `callPrimitive('member.list')` | 插件无法做首次对账/补漏 | 新增 `member:read` 权限 + `ctx.members.list(key)`，返回 `[{id,name,card}]` |
| 唤醒决策 | `processMemberEvent` 返回 `wake/wakeReason`，核心直接 `scheduleWakeV2` | 插件知道“陌生人/回流”，核心不知道 | 钩子允许返回 `{ wake: { reason, text } }`，核心只负责执行；或提供 `ctx.wake.request` |
| 提示词位次 | `people` 是核心保留锚点 | 插件不能用保留名，且插件区在 `snapshot` 后 | 见 §6.4，需要单独拍板 |

**结论**：先补这四件事，再谈插件；否则插件只能做一只“只读人物卡”，消息观察和进群唤醒仍然留在核心，等于没剥干净。

## 6. 目标架构

### 6.1 插件边界

建议内置插件目录：

```text
builtin-plugins/people/
├─ plugin.json          # id: people, platforms: ["qq"], apiVersion 3
├─ index.mjs            # 人物库 + hooks + prompt + commands + actions + routes
├─ people.js            # 从 src/social/people.js 迁入（保留数据/规则，去掉核心依赖）
├─ memory-policy.js     # 人物视图/渲染
├─ conversation-events.js
└─ console/             # 可选：人物管理页
```

权限：

```json
["state:store", "prompt:provide", "command:register", "action:register", "console:page"]
```

钩子：

```json
["onInbound", "onPlatformEvent"]
```

（`onPlatformEvent` 是本文建议新增的宿主钩子，当前不存在。）

### 6.2 插件负责

- `state/plugins/people/people.json` 的加载/保存/备份；
- `observeMessage`、`observeJoin/Leave/Card`、`reconcileConversation`；
- 提示词节点 `people`（见 6.4 的位次决策）；
- 命令注册：`whois`、`people`、`review`、`person *`、`note *`、`share *`；
- 工具组 `get_member`（3 个 op），`run` 直接调用插件内人物库，不再绕核心 HTTP；
- 插件路由：`/plugin-api/people/*`（人物列表/详情/备注/审核/对账），替代核心 `/api/people` 等；
- `statusText` 里的人物库行、`whoisText` / `reviewText` 文案；
- 成员事件的对账与唤醒意图。

### 6.3 核心负责（剥离后）

- 平台中立事件总线：消息、成员事件、连接事件；
- `ctx.members.list(key)` 的适配器实现（`member.list` 原语）；
- 唤醒调度（接收插件的 wake 意图，不判断“陌生人/回流”）；
- 通用命令/动作/插件宿主；
- 审计、审批、会话、提示词骨架 —— 与人物无关的部分保持不动。

核心不再 import `src/social/people.js`，不再持有 `ext.people`，不再解析 `continuity`。

### 6.4 提示词位次：必须单独拍板

当前模型（`docs/design/PROMPT_STRUCTURE_NODES.md`）把 `people` 定为**核心保留锚点**，位次 8，顺序：

```text
situation → people → snapshot → 插件区 → resources → actions
```

插件不能占用核心保留名，且插件顶层默认落在「插件区」（`snapshot` 之后）。两条路：

**A. 删除核心 `people` 锚点，插件以顶层 `people` 进插件区。**
- 顺序变成 `situation → snapshot → people → resources`；
- 优点：核心彻底无人物语义；
- 代价：提示词段落顺序变化，需要新 fixture 与验收口径；`people` 从长期材料位挪到快照之后，语义上稍弱。

**B. 核心保留一个无内容的 `people` 占位锚点，只给插件挂载。**
- 顺序不变，但核心仍保留人物语义槽位，且要开放 `people` 的 attach 规则；
- 与「核心不绑定人物」有张力；本质是“结构性占位”，不是数据。

**推荐 A**：核心不保留任何人物语义；顺序变化用新 fixture 固定。若你更在意提示词顺序，再选 B，但要接受核心仍有一个 `people` 锚点。

## 7. 分阶段迁移

### P0：冻结与契约（1 个提交）

- 新增回归：核心不得出现 `QQ_RE` / `normalizeQQ` / `people` 数据（grep 测试）；
- 固定当前人物相关行为：`onInbound` 字段、成员事件、`get_member` 三个 op、`/whois` 输出；
- 补宿主契约测试（见 P1 的接口）。

**退出标准**：现有测试全绿；新增失败用例能稳定复现“核心仍依赖 people”。

### P1：补宿主能力，插件骨架（1–2 个提交）

- 实现 `onPlatformEvent`、`ctx.members.list`、wake 意图回传；
- 建 `builtin-plugins/people` 骨架，注册空 prompt/命令/动作/路由，默认不启用；
- 数据仍由核心写，插件只读影子（可选）；不切流量。

**退出标准**：插件能收到一条消息与一条成员事件，能列出成员；核心行为不变。

### P2：切数据与表面（1 个大提交）

- 一次性迁移 `state/social/people.json` → `state/plugins/people/people.json`（备份 + 校验计数）；
- 插件注册 prompt/命令/动作/路由；
- 核心删除 `core-people`、`ext.people`、人物命令、`get_member`、人物 HTTP 路由、`continuity` 解析；
- 保留旧 `/api/people` 一个版本作为 410/重定向？未发布，直接删。

**退出标准**：
- `/whois`、`/person`、`/note`、`/share`、`get_member` 行为与迁移前一致；
- 唤醒/对账/名片变更一致；
- 核心 grep 零命中。

### P3：清尾（1 个提交）

- 删除 `src/social/people.js`、`memory-policy.js` 中人物部分、`conversation-events.js`、`conversation-config.js`；
- 删除 `continuity` 配置、文档、示例、控制台旧 API；
- 提示词设计文档更新 `people` 位次；
- 新增「核心无 QQ」回归测试；
- 迁移文档与回滚说明。

## 8. 数据迁移

1. 启动时检测 `state/social/people.json` 存在且插件 state 不存在；
2. 读入、校验 `version`，`migrateV1ToV2` 已在旧代码里做过；
3. 写入 `state/plugins/people/people.json`，保留 `state/social/people.json.bak-<时间>`；
4. 记录 `people` 数量、会话数、notes 数，迁移后比对；
5. 失败：不删除旧文件，插件不启用，核心不接管（因为已删）——所以迁移必须在 P2 切换前完成并校验。

**回滚**：P2 之前保留旧文件；P2 之后回滚需要恢复核心代码与旧 state，作为一次发布回滚，不做运行时双写。

## 9. 测试与验收

### 9.1 插件单测

- 观察：消息/入群/退群/改名，名片历史、认识程度、去重指纹；
- 记忆：添加/编辑/删除/共享审核/可见性（`memory-policy`）；
- 对账：首次全量 listed、增量补入/退、断线重连；
- 命令/工具：`/whois`、`/person`、`/note`、`/share`、`get_member` 三 op；
- 路由：列表/详情/更新/删除。

### 9.2 核心中立测试

```text
grep -R "QQ_RE\|normalizeQQ\|social/people\|core-people\|get_member" src
```

零命中（测试/文档除外）；`config.example.json` 无 `continuity`。

### 9.3 提示词

- 新 fixture：有在场人物 + 三个插件，逐段核对；
- `people` 位次按 §6.4 的选择固定；
- 无人物时不得出现空 `<people>`。

### 9.4 唤醒/对账

- 陌生人入群、回流、已知他群、退群、改名五类事件；
- `joinEvents.wakeOn` 与 `leaveEvents.wake` 与迁移前一致；
- 首次连接对账不误唤醒。

## 10. 风险与未决

| 风险 | 说明 | 处理 |
| --- | --- | --- |
| 提示词位次变化 | 插件区在 snapshot 后，people 从 8 位移到 snapshot 后 | §6.4 拍板；新 fixture |
| 唤醒链路 | 插件返回 wake 意图，核心调度；时延/失败要可观测 | 契约测试 + 失败不唤醒 |
| 成员事件字段 | 当前 `onInbound` 无名片；事件归一化在核心 | P1 补载荷，旧插件字段可选 |
| 插件 API 版本 | 新增 hook/permission 是否升 4 | 建议加法兼容，保持 3；若升 4 需三插件同批 |
| 数据迁移 | 人物库是运行中数据，切错会丢 | 先备份、后切换；P2 前完成校验 |
| 控制台 | 现在没有人物页 | 插件可暂不提供页面；API 先满足工具 |
| `/say` 等 | 仍是 QQ 语义 | 另立清单，不混入本次 |

**需要你拍板的两件事**：

1. 提示词用 A（删 `people` 锚点，插件区）还是 B（保留占位锚点）？我推荐 A。
2. 插件叫 `people` 还是 `people-qq`？我推荐 `people`，清单 `platforms:["qq"]` 标明范围。

## 11. 文件索引

- 人物库：`src/social/people.js`
- 人物渲染：`src/social/memory-policy.js`
- 成员事件：`src/social/conversation-events.js`
- 会话配置：`src/social/conversation-config.js`
- 人物门面：`src/bridge-extensions.js`（`createPeopleRegistry`、`peopleBlockFor`、`personViewFor`、`whoisText`、`reviewText`、`statusText`）
- 核心接线：`src/bridge.js`（`core-people`、`observeMessage`、`handleMemberNotice`、`reconcileConversationMembers`、`/api/people`、`/api/socialV2/person`）
- 命令：`src/commands/admin.mjs`
- 工具：`src/actions/groups/get_member.mjs`
- 提示词模型：`docs/design/PROMPT_STRUCTURE_NODES.md`
- 插件规范：`docs/design/PLUGIN_SYSTEM_SPEC.md`
