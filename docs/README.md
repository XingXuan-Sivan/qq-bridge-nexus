# 文档索引（docs/README.md）

本文是 `docs/` 的**唯一索引**。新增、改名、归档文档时同步改这里；索引里不出现的文档视为未登记。

- 根目录只留 `README.md` / `README.en.md` / `RULES.md` 与发布类 `CHANGELOG.md` / `NOTICE.md`。
- `docs/_internal/` 是本地开发台账、计划、阶段报告与提示词快照，**被 `.gitignore` 排除，不随仓库发布**。
- `docs/archive/` 是历史设计稿，只用于追溯「当时为什么这么想」，**不要照着做**。

---

## 一、现行文档

### 配置与模型

| 文档 | 内容 | 状态 |
| --- | --- | --- |
| [PLATFORM_UNIFICATION.md](PLATFORM_UNIFICATION.md) | **平台统一与 Agent 通用化（总纲）**：统一平台注册表、`AgentPort` 窄契约 + DSH/ACP 双实现、用户侧入站、界面 IA 重构（平台配置页 + 运行方案页）、配置 v2 / v3、C0–C8 批次与验收；§9.5 记 C9「控制台文案与人格生效口径」 | ✅ C0–C8 已完成，C9 补充与 C6.5 ACP 接线均已收口；动平台/Agent/平台页之前先读这份 |
| [EXECUTION_BODY_GENERALIZATION.md](EXECUTION_BODY_GENERALIZATION.md) | **Agent 平台通用化与运行方案重构**：Agent 平台切换（`platforms.active.agent`，单活动 + 多实例）、四轴方案模型（应用方式 / 工具面 / 权限权威 / 行为）、能力档 `runtime` 段、直通模式的提示注入与权限权威、界面改造清单、P0–P6 批次；接 PLATFORM_UNIFICATION 的 C6.5 | ✅ P0 已落地（连接层下沉 / 三处归一 / ACP 事件流出口与 TCK / 概览指标卡按位置命名）、P1 已落地（Agent 侧插件化）、P2 已落地（Agent 平台配置写口 / 探活 / 默认 Agent 平台）、P3 已落地（多入站实例 / 条目开关 / 用户侧配置写口与默认实例）、P4 已落地（能力档 `runtime` 段 / 方案去 `platform` / 方言上移 / `direct` 能力档）、P5 已落地（直通运行期三通道注入 / 权限读写与漂移 / 会话详情块与全局 Agent 平台卡）、P6 已落地（PROFILES_MODEL / SESSION_SUBSYSTEM / CONSOLE 三份文档同步，`PLATFORM_UNIFICATION` 的 C6.5 核销，清掉「方案带 `tools`」的残留分支）；动方案 / 权限档 / Agent 平台之前先读 |
| [CAPABILITY_CONTRACT.md](CAPABILITY_CONTRACT.md) | **平台能力契约（最后一公里）**：用户侧补通知类统一事件、动作词表（`actions.mjs`）、工具面 37 → 8 收敛；Agent 侧把能力档拆成「意图 / 渲染」（`render.yml` + 效果词表 + 删 `AGENT_MODULES`）；控制台三段式平台详情、结论式能力清单、能力档编辑器（效果表 + 只读工具面 + 扩展授权）；顺带修会话详情（§8.1）、价目表 state 化（§8.2）、模型目录降级（§8.3）；S0–S9 批次、两条新门禁与验收指标 | ✅ 已全部落地（2026-11-17）：门禁两条断言 / 通知事件中立化 / 动作词表与适配器动作面 / 入站正文切读统一事件 / 工具面 37 → 8 / 能力档意图化 + `render.yml` 渲染层 + ACP 第二消费者，产物正文与基线逐字节一致 / 控制台导航与平台详情三段 / 会话详情六卡 / 价目表 state 化 / 模型目录降级；`test:audit` 132/132、`test-console-ui` 56/56、`verify:repo` 105 通过；台账见 `_internal/CAPABILITY_CONTRACT_LEDGER.md`；动入站正文 / 工具面 / 能力档结构前先读 |
| [PROFILES_MODEL.md](PROFILES_MODEL.md) | **配置模型**：四轴（应用方式 / 工具面 / 权限权威 / 行为）+ 存储分层（用户侧平台 → 行为档案 / Agent 平台 → 能力档 / 会话档案 → 权限级别）+ 两层默认解析链（会话 → 用户平台条目 / 能力档 → 内置）；`profiles/` 目录与 schema、已删除的旧结构、代码接口与自检 | ✅ 现行权威（改配置存储前先读） |
| [AGENT_PLATFORM_EVOLUTION.md](AGENT_PLATFORM_EVOLUTION.md) | **Agent 平台适配层**：P0 目录迁移 / P1 build-install 分离 / P3 平台话术渲染的现状与不变式；P2 中立 Agent IR 的规划、触发条件与反模式 | ✅ P0/P1/P3 已落地；P2（意图 / 渲染分离）已于 2026-11-17 落地：能力档 `effects` + `profiles/agent-platforms/<id>/render.yml` + `adapters/render.mjs`，产物逐字节不变（见 §3.5「落地形态」） |
| [PLATFORM_DECOUPLING.md](PLATFORM_DECOUPLING.md) | **两侧解耦规格**：地址模型（`platform[@account]:type:id`、多平台并存防串号）、`UserPlatform` / `AgentPlatform` 运行期契约、中立消息段与降级规则、`interface-platform` 合并取舍、插件接管连接的安全边界、B0–B8 迁移批次与验收 | ✅ B0–B8 已落地；B8 之后的缺口由 PLATFORM_UNIFICATION 接管 |
| [INJECTION_PROFILE_CONFIG.md](INJECTION_PROFILE_CONFIG.md) | **注入块模型**：块定义（id / owner / slot / timing / profiles / maxChars / settings）、三条渲染路径与各自的上限、内置块清单、注入块页的卡片与列 | ✅ §2 按实现维护；其余为设计期记录（§3–§5 已由 PROFILES_MODEL 取代，运行档案页已退役）；投递与体量口径见 PROMPT_BUDGET |
| [PROMPT_BUDGET.md](PROMPT_BUDGET.md) | **提示词注入分层**：每轮唤醒的固定成本体检（平台话术 6,370 + 行为提示词 3,371 字符每轮全量）、复用既有 `createBlockTracker` 把二者注册为 `platform`/`behavior` 资产（`sessionId` + 指纹 + 30 唤醒/12h）、按通道决定 `full`/`ref`/`omit`、`prompt.md` 三层分段与 `admin（op=get_prompt）` 分段取用、分块上限、总量告警阈值、`state/prompt-budget.jsonl` 与验收指标；P0–P4 批次 | ✅ 0.3.1 已全部落地（台账接管两个资产 / 三层分段 + `section` 取用 / 体量台账 + 控制台可见性）；动手改规则注入前先读 |
| [HTTP_BOUNDARY.md](HTTP_BOUNDARY.md) | **HTTP 边界**：静态资源穿越守卫、未启用=404、先鉴权后存在性、CSP 与安全响应头、刷新/深链恢复、插件 UI 沙箱 | ✅ 改路由/静态资源前必读 |
| [FOLDER_MAP.md](FOLDER_MAP.md) | 目录地图：每个顶层目录的作用、`scripts/` 命名约定、疑似过期的一次性脚本清单 | ✅ 现状描述 |

### 会话与记忆

| 文档 | 内容 | 状态 |
| --- | --- | --- |
| [SESSION_SUBSYSTEM.md](SESSION_SUBSYSTEM.md) | **会话子系统**：`state/sessions/` 档案目录、准入、能力档与行为档案（`capability` / `behavior`）、人格、提示词、唤醒、模型、Agent 平台与权限（对端档位只读 + 后台钉回）；被动/主动每轴一条全局名单；DSH 自愈/对账/命名 | ✅ 现行 |
| [MESSAGE_PACING.md](MESSAGE_PACING.md) | **消息调度（合批 / 预算 / 档位 / 收尾）**：L0 平台 / L1 调度内核 / L2 行为档案三层归属、两档分级与双桶预算、动态合批硬上限、游标 `explicitAck` 三态收尾与溢出交代、堆积触达、参数唯一真源与 N0–N5 批次；改唤醒节奏或收尾判据前先读这份 | 🧪 0.2.1 已落地 N0–N5（含 N4b 入站在途对齐） |
| [MEMORY_SUBSYSTEM.md](MEMORY_SUBSYSTEM.md) | **记忆子系统**：采集、写入、召回与注入的边界，与 soulkit 的联动 | ✅ 现行 |

### 控制台

| 文档 | 内容 | 状态 |
| --- | --- | --- |
| [CONSOLE.md](CONSOLE.md) | **控制台单一入口**：零构建结构、目录六条规则、设计令牌与栅格、组件 API（card / collapse / tag / alert / message / message-box / tile / table / search-box）、必须不变的契约、门禁、长页重排实测、Agent 平台 / 能力档 / 权限的界面口径 | ✅ 现行（改 `public/console/` 前先读） |
| [CONSOLE_FORMS.md](CONSOLE_FORMS.md) | **表单系统规格**：16 个控件工厂、`createForm()` 内核（类型化取值、校验、条件显示、脏值守卫）、字段注解、两步迁移法 | ✅ 规格已定 |
| [CONSOLE_FORM_LESSONS.md](CONSOLE_FORM_LESSONS.md) | 表单迁移踩坑与检查清单 | ✅ 迁页面前先读 |
| [CONSOLE_IA_REWORK.md](CONSOLE_IA_REWORK.md) | **控制台 IA 重构与平台配置归一**：既有结构/风格基线（§2）、组件增量（tile 图标、split-view 宽度变量与工具栏槽、页面子路由）、平台页与插件页的两级 IA、平台自描述 `modelCatalog`、B1–B4 批次与验收（§5 的「默认运行方案三级链」已随运行方案层退役） | ✅ B1–B4 已落地 |

### 扩展与插件

| 文档 | 内容 | 状态 |
| --- | --- | --- |
| [EXTENSION_PLATFORM.md](EXTENSION_PLATFORM.md) | **扩展平台方案**：MCP / 技能 / 插件 / 预设统一 catalog、桥接 Hub、外部 MCP 生命周期、GitHub 扫描式市场与分期 | ✅ 方案（P0–P3 已实现，P4/P5 未动） |
| [PLUGIN_KERNEL.md](PLUGIN_KERNEL.md) | 桥接插件内核：四个钩子、manifest、`plugins.json`、host-api 权限、人格 provider 契约、审计、控制台接口 | ✅ 与实现同步 |
| [PERSONA_PROVIDER.md](PERSONA_PROVIDER.md) | 人格三层解析（会话覆盖 → 外部 provider → 全局本地卡）、`persona-provider/1` 契约、缓存与降级 | ✅ 与实现同步 |
| [COMMAND_REGISTRY.md](COMMAND_REGISTRY.md) | 命令注册表：三个执行来源的能力边界、entry 形状、匹配/权限规则、`GET /api/commands` | ✅ 与实现同步 |

### 运维与部署

| 文档 | 内容 | 状态 |
| --- | --- | --- |
| [DSH_DEPLOYMENT.md](DSH_DEPLOYMENT.md) | **从零部署（Windows / macOS / Linux）**：版本要求、QQ 后端准备、配置字段、setup-dsh、TOTP、控制中心、状态检查、真实 QQ 验证、更新/备份/回滚、常见错误 | ✅ 部署首选 |

---

## 二、指南（`guides/`）

| 文档 | 内容 |
| --- | --- |
| [guides/DSH_SETUP.md](guides/DSH_SETUP.md) | 把 preset 与 MCP server 挂到目标设备的 DSH |
| [guides/DSH_020_ADAPTATION.md](guides/DSH_020_ADAPTATION.md) | DSH 0.2.0 适配改动逐条记录（升级 DSH 前先读操作清单） |
| [guides/CONFIGURATION.md](guides/CONFIGURATION.md) | 配置字段与状态文件 |
| [guides/ADMIN_CHANNEL.md](guides/ADMIN_CHANNEL.md) | owner 管理通道：权限分级、命令、确认流程、TOTP 边界、审批与审计（改权限代码前必读） |
| [guides/SECURITY_BASELINE.md](guides/SECURITY_BASELINE.md) | 安全基线与威胁模型、发布前回归清单（改安全相关代码前必读） |
| [guides/CONTINUITY.md](guides/CONTINUITY.md) | 人际连续性：QQ 号认人、人物库、共享策略、入群事件、跨群协作 |
| [guides/CONTROL_CENTER.md](guides/CONTROL_CENTER.md) | 控制中心：托管桥接与 QQ 后端子进程的本地网页 |
| [guides/SCHEDULER.md](guides/SCHEDULER.md) | 定时任务：控制台页面、`/remind`、AI 登记、重复方式、时区与安全限制 |
| [guides/SILENCE.md](guides/SILENCE.md) | 定时静默：按时间段停掉 AI 省 token，与手动静默的区别 |
| [guides/TESTING.md](guides/TESTING.md) | 离线回归清单与需要部署后验证的事项 |
| [guides/CONSOLE-UI-TESTING.md](guides/CONSOLE-UI-TESTING.md) | 控制台离线预览与离线浏览器回归怎么用 |
| [guides/TOKEN_USAGE_CONSOLE.md](guides/TOKEN_USAGE_CONSOLE.md) | 「令牌与花费」看板：数据来源、计价口径、API、配置 |
| [guides/PRIVACY.md](guides/PRIVACY.md) | 隐私边界：哪些数据留在本机、哪些会出站 |
| [guides/VOICE.md](guides/VOICE.md) | 语音发送全解：独立工具、桥接 CLI、AI 工具、控制台面板与配置解析顺序 |
| [guides/ADD_USER_PLATFORM.md](guides/ADD_USER_PLATFORM.md) | 新增用户平台（微信 / B 站等）：声明面、装配点、不变式与自检（接第二个平台前必读） |

---

## 三、发布（`release/`）

| 文档 | 内容 |
| --- | --- |
| [release/PUBLISHING.md](release/PUBLISHING.md) | 发布流程：发布前检查、推送与打标签、生成 Release ZIP、创建 GitHub Release |
| [release/RELEASE_NOTES_v0.3.1.md](release/RELEASE_NOTES_v0.3.1.md) | 0.3.1：提示词按需复用（平台话术与行为约束只发一次全文 / 分段取用 / 体量台账与告警阈值） |
| [release/RELEASE_NOTES_v0.3.0.md](release/RELEASE_NOTES_v0.3.0.md) | 0.3.0：平台分离与控制台重排（统一事件 / 工具面 37 → 8 / 能力档意图化 / 价目表 state 化） |
| [release/RELEASE_NOTES_v0.2.1.md](release/RELEASE_NOTES_v0.2.1.md) | 0.2.1：消息调度内核 + 配置资源统一（行为引擎、出厂副本、全量快照） |
| [release/RELEASE_NOTES_v0.2.0.md](release/RELEASE_NOTES_v0.2.0.md) | 0.2.0：平台解耦 / 平台统一 / 执行体通用化 |
| [release/RELEASE_NOTES_v0.1.0.md](release/RELEASE_NOTES_v0.1.0.md) | 本仓库首个发布基线的说明 |

`release/legacy/` 是上游 fork 时期的发布说明（v0.3.0 – v1.1.2），**只作存档**，版本号与本仓库无关。

---

## 四、归档（`archive/`）

| 位置 | 内容 |
| --- | --- |
| [archive/models/](archive/models/) | 早期配置与资源模型：`GLOBAL_CONFIG.md`（三层配置）、`RESOURCE_MODEL.md`（资源与权限）、`RUNTIME_PROFILE_MODEL.md`（运行方案 v3）——均以 PROFILES_MODEL 为准 |
| [archive/capability/](archive/capability/) | `CAPABILITY_UNIFY_SPEC.md`：能力/行为/工具归一 SPEC（产物链已废弃） |
| [archive/console/](archive/console/) | 控制台历史稿：`CONSOLE_UI.md`、`CONSOLE_COMPONENTS.md`、`CONSOLE_UI_REWORK.md`（已合并进 CONSOLE.md） |
| [archive/PROMPT_MIGRATION.md](archive/PROMPT_MIGRATION.md) | 2026-11-11 提示词逐段迁移记录 |

---

## 五、本地内部文档（`docs/_internal/`，不入库）

开发台账与阶段材料，保留在本机供追溯，不随仓库发布：

- 未完项与偏差台账：`STATUS.md`、`PARITY.md`、`PLAN_DEVIATIONS.md`、`EXTENSION_PLATFORM_DEVIATIONS.md`、`migration-report.md`
- 能力契约实施台账：`_internal/CAPABILITY_CONTRACT_LEDGER.md`（任务清单 T-001…T-114 / 偏差记录 / 踩坑记录 / 收口清单，配套 `CAPABILITY_CONTRACT.md` 执行）
- 执行计划：`UNIFY_PLAN.md`、`PLUGIN_ROADMAP.md`
- 解耦现状清单：`DECOUPLING_AUDIT.md`（逐条耦合点、位置、难度，是 PLATFORM_DECOUPLING.md 的输入）
- 人格与提示词快照：`prompts/2026-11-11/`

---

## 六、想找什么 → 去哪看

| 我想…… | 看这个 |
| --- | --- |
| 统一平台定义 / Agent 协议化 / 平台页重构（总纲） | [PLATFORM_UNIFICATION.md](PLATFORM_UNIFICATION.md) |
| 搞清楚「配置存在哪、四个轴各管什么」 | [PROFILES_MODEL.md](PROFILES_MODEL.md) |
| 加一个 Agent 平台 / 改产物链路 | [AGENT_PLATFORM_EVOLUTION.md](AGENT_PLATFORM_EVOLUTION.md) |
| 加上一个用户侧平台（微信、B 站…）/ 多平台并存 / 让插件接管连接 | [PLATFORM_DECOUPLING.md](PLATFORM_DECOUPLING.md)、[PLATFORM_UNIFICATION.md](PLATFORM_UNIFICATION.md) §六 |
| 决定「平台页 / 行为档案 / 能力档」三类界面资产各去哪 | [PLATFORM_UNIFICATION.md](PLATFORM_UNIFICATION.md) §7.3 |
| 换 Agent 平台、加直通能力档、对端权限档怎么钉 | [EXECUTION_BODY_GENERALIZATION.md](EXECUTION_BODY_GENERALIZATION.md)、[CAPABILITY_CONTRACT.md](CAPABILITY_CONTRACT.md) §3.4 |
| 每轮唤醒的提示词太长 / token 花得冤 / 规则能不能只发一次 | [PROMPT_BUDGET.md](PROMPT_BUDGET.md) |
| 入站正文怎么写、消息外的动作用什么词、工具面还该不该按平台命名 | [CAPABILITY_CONTRACT.md](CAPABILITY_CONTRACT.md) |
| 会话管理弹窗该怎么重排 / 价目表能不能自定义 / 模型与思考强度下拉为什么是灰的 | [CAPABILITY_CONTRACT.md](CAPABILITY_CONTRACT.md) §八 |
| 在新设备上把桥接接进 DSH | [DSH_DEPLOYMENT.md](DSH_DEPLOYMENT.md)、[guides/DSH_SETUP.md](guides/DSH_SETUP.md) |
| 改控制台界面 / 加组件 / 跑 UI 回归 | [CONSOLE.md](CONSOLE.md)、[CONSOLE_FORMS.md](CONSOLE_FORMS.md)、[guides/CONSOLE-UI-TESTING.md](guides/CONSOLE-UI-TESTING.md) |
| 把卡片页改成二级详情页 / 加页面子路由 / 左栏宽度 | [CONSOLE_IA_REWORK.md](CONSOLE_IA_REWORK.md) §3 |
| 让核心与全局配置不再认识具体 Agent 平台 | [CONSOLE_IA_REWORK.md](CONSOLE_IA_REWORK.md) §4 |
| 默认行为（平台条目 / 会话行为档案）现在从哪来 | [CONSOLE_IA_REWORK.md](CONSOLE_IA_REWORK.md) §5、[PROFILES_MODEL.md](PROFILES_MODEL.md) §1.3 |
| 改会话准入、能力档、行为档案、人格 | [SESSION_SUBSYSTEM.md](SESSION_SUBSYSTEM.md)、[PERSONA_PROVIDER.md](PERSONA_PROVIDER.md) |
| 消息回得慢 / 被略过 / 调合批与唤醒预算 | [MESSAGE_PACING.md](MESSAGE_PACING.md)（准入部分见 SESSION_SUBSYSTEM.md §4） |
| 写 / 改插件 | [PLUGIN_KERNEL.md](PLUGIN_KERNEL.md) |
| 接 MCP、技能、外部扩展 | [EXTENSION_PLATFORM.md](EXTENSION_PLATFORM.md) |
| 动权限、鉴权、发布前安全检查 | [guides/ADMIN_CHANNEL.md](guides/ADMIN_CHANNEL.md)、[guides/SECURITY_BASELINE.md](guides/SECURITY_BASELINE.md) |
| 知道某个目录/脚本是干什么的 | [FOLDER_MAP.md](FOLDER_MAP.md) |
| 权限边界与安全承诺（对外） | [../RULES.md](../RULES.md) |
| 发版、打 tag、写 Release Notes | [release/PUBLISHING.md](release/PUBLISHING.md) |
