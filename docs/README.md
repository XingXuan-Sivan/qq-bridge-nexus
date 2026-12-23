# 文档索引

这份文件由 `scripts/gen-docs-index.mjs` 生成，内容来自各篇文档的标题与首段，请改文档本身而不是改这里。
新增一篇文档后跑一次 `npm run docs:index`；`npm run docs:index:check` 在提交前确认索引没有过期。

## 目录约定

| 目录 | 放什么 |
| --- | --- |
| `docs/spec/` | 现行契约：系统现在是这样工作的。改代码前先看这里，代码与它不一致时以它为准再改代码。 |
| `docs/guides/` | 操作指南：怎么装、怎么配、怎么部署、怎么加一个平台。 |
| `docs/release/` | 版本说明：每个已发布版本改了什么、怎么升级。 |
| `docs/design/` | 过程稿：设计、规格、基线、任务清单与复核记录。解释「为什么变成现在这样」，不描述当下的契约。 |
| `docs/archive/` | 已废弃：被新文档取代的旧稿，只作历史参照。 |
| `docs/_internal/` | 仅在本地存在的工作笔记（已被 gitignore），不参与索引。 |

## spec/

### 动作

| 文档 | 说明 | 更新 |
| --- | --- | --- |
| [动作模型：一处声明，三个投影](<spec/ACTION_MODEL.md>) | 1. 核心不出现任何平台名、平台专属词。 | 2026-12-16 |

### 平台

| 文档 | 说明 | 更新 |
| --- | --- | --- |
| [Agent 平台适配层](<spec/PLATFORM_AGENT_EVOLUTION.md>) | P2「中立 Agent IR」—— 已移交，不再单独实施（见下方“P2 已移交”）。 | 2026-12-02 |
| [用户侧 / Agent 侧平台解耦规格](<spec/PLATFORM_DECOUPLING.md>) | 1. 用户侧支持多平台同时在线。 | 2026-12-16 |
| [平台详情页：调度机制与行为表现](<spec/PLATFORM_PAGES.md>) | 本文给两页的完整配置项清单，逐项标注归属（通用 / 能力门控 / 平台），并说明每项归到哪一页、为什么。 | 2026-12-16 |

### 会话

| 文档 | 说明 | 更新 |
| --- | --- | --- |
| [唤醒、会话发言与投递回执](<spec/SESSION_ADMISSION.md>) | 桥接分别决定何时唤醒、谁能向哪个会话发送、平台接收了哪些步骤。 | 2026-12-22 |
| [会话子系统](<spec/SESSION_SUBSYSTEM.md>) | 目标：把原先散在 state/sessions.json、state/current-role.json、state/initial-prompts.jso… | 2026-12-22 |

### 在场

| 文档 | 说明 | 更新 |
| --- | --- | --- |
| [在场连续性](<spec/PRESENCE_CONTINUITY.md>) | — | 2026-12-19 |
| [在场与语感：参与感、拟人感的设计](<spec/PRESENCE_MODEL.md>) | 问题：同一条消息进来，为什么 social-v2 像「群友」、AstrBot 像「应答机」、现在的链路像「偶尔冒一句的人机」？ | 2026-12-16 |
| [在场模型 · 实现规格](<spec/PRESENCE_SPEC.md>) | 约束（用户明示）：不留技术债与兼容层、旧方案同批删除、注释不写历史、核心保持平台中立、文档与代码同批更新。 | 2026-12-17 |
| [在场窗口与增量读取](<spec/PRESENCE_WINDOW_SPEC.md>) | 角色可以声明想等谁、关注哪条回复以及愿意等多久，随后继续执行任务或结束当前回合。 | 2026-12-17 |

### 消息

| 文档 | 说明 | 更新 |
| --- | --- | --- |
| [消息链路重构 Spec](<spec/MESSAGE_LINK.md>) | 三份文档分工：MESSAGE_LINK_REWORK.md 讲为什么改（取证、缺陷、架构、验收口径）；MESSAGE_LINK_PROMPT_DIFF.md… | 2026-12-22 |
| [消息调度](<spec/MESSAGE_PACING.md>) | — | 2026-12-23 |
| [消息可见性：图片、卡片与合并转发](<spec/MESSAGE_VISIBILITY.md>) | 本文保留消息段、卡片与转发的设计依据。 | 2026-12-16 |

### 调度

| 文档 | 说明 | 更新 |
| --- | --- | --- |
| [会话调度内核规格](<spec/SCHEDULING_SPEC.md>) | 平台提供规范化信号，核心用一份策略和一个会话状态机决定何时开回合、何时追加、何时退场。 | 2026-12-23 |

### 提示词

| 文档 | 说明 | 更新 |
| --- | --- | --- |
| [提示词投递与体量](<spec/PROMPT_BUDGET.md>) | 提示词结构页回答三个问题。 | 2026-12-22 |
| [提示词结构契约](<spec/PROMPT_STRUCTURE.md>) | 投递设计与隔离验证 · 体量与回执 · 人格来源 | 2026-12-23 |

### 权限

| 文档 | 说明 | 更新 |
| --- | --- | --- |
| [审批与请求：统一链路设计](<spec/PERMISSION_APPROVALS.md>) | 本文是「审批 / 请求」子系统的权威设计文档。 | 2026-12-09 |
| [权限边界方案](<spec/PERMISSION_BOUNDARY.md>) | §5 的三个方向（P/A/B）已被 WORKSPACE_MODEL.md 整体取代——它们都以「一会话一目录」为前提，而该前提被否决。 | 2026-12-01 |
| [身份、权限与审批模型](<spec/PERMISSION_IDENTITY_APPROVAL.md>) | 本文定义「谁在说话」「他能让执行体做什么」「越界时谁批准」三条链路的目标形态、现状缺陷与改动清单。 | 2026-12-16 |
| [预设与权限模型](<spec/PERMISSION_PRESET_MODEL.md>) | — | 2026-12-22 |

### 控制台

| 文档 | 说明 | 更新 |
| --- | --- | --- |
| [控制台表单系统规格](<spec/CONSOLE_FORMS.md>) | — | 2026-12-16 |

### 媒体

| 文档 | 说明 | 更新 |
| --- | --- | --- |
| [媒体收发与原件引用](<spec/MEDIA_IO_MODEL.md>) | 每个进入会话的附件都分配一个 mediaId。 | 2026-12-16 |

### 表情

| 文档 | 说明 | 更新 |
| --- | --- | --- |
| [表情包：归属、契约与 QQ 收藏/发送](<spec/STICKER_BEHAVIOR.md>) | 本文是表情包的行为规格：表情是平台的玩法，核心只提供「平台可以贡献一套行为」的接口。 | 2026-12-07 |

### 记忆

| 文档 | 说明 | 更新 |
| --- | --- | --- |
| [记忆](<spec/MEMORY_SUBSYSTEM.md>) | 历史文档　以下内容仅记录退役前的行为。 | 2026-12-15 |

### 工作区

| 文档 | 说明 | 更新 |
| --- | --- | --- |
| [工作区模型 —— 一套与平台无关的工作区体系](<spec/WORKSPACE_MODEL.md>) | 实施规格 / 任务清单 / 偏差记录：docs/_internal/WORKSPACE_SPEC.md、WORKSPACE_TASKS.md、WORKSPA… | 2026-12-01 |

### 运维

| 文档 | 说明 | 更新 |
| --- | --- | --- |
| [日志与运维](<spec/OPS_SPEC.md>) | 「日志与运维」按顺序提供「日志」「对话」「运维操作」。 | 2026-12-22 |

### 扩展

| 文档 | 说明 | 更新 |
| --- | --- | --- |
| [桥接扩展平台（MCP / 技能 / 插件 / 预设）设计方案](<spec/EXTENSION_PLATFORM.md>) | 桥接要做的不是「给三个只读页补几个按钮」，而是把 MCP、技能、插件、DSH 预设收敛成一套可发现、可启停、可按预设授权的扩展平台。 | 2026-12-17 |

### 命令

| 文档 | 说明 | 更新 |
| --- | --- | --- |
| [命令系统](<spec/COMMAND_REGISTRY.md>) | 桥接侧每条命令只在一处声明：注册即可列出、可判定权限、可启用停用。 | 2026-12-22 |

### 接口

| 文档 | 说明 | 更新 |
| --- | --- | --- |
| [HTTP 边界约定](<spec/HTTP_BOUNDARY.md>) | 适用对象：所有改 src/bridge-runtime.js 请求处理、加静态资源、加插件 UI、动 CSP 的改动。 | 2026-12-17 |

### 人格

| 文档 | 说明 | 更新 |
| --- | --- | --- |
| [普通人格卡与插件接口](<spec/PERSONA_PROVIDER.md>) | 插件 API v4。 | 2026-12-22 |

### 仓库

| 文档 | 说明 | 更新 |
| --- | --- | --- |
| [仓库目录地图](<spec/FOLDER_MAP.md>) | 一句话说明每个顶层目录干什么、scripts/ 里的命名约定是什么、哪些脚本像是过期的一次性产物。 | 2026-12-17 |

### 开发

| 文档 | 说明 | 更新 |
| --- | --- | --- |
| [开发规范](<spec/DEVELOPMENT_RULES.md>) | 本规范统一约束代码、界面、配置迁移、日志和行为验收。 | 2026-12-22 |

### 其它

| 文档 | 说明 | 更新 |
| --- | --- | --- |
| [控制台：结构、组件与门禁](<spec/CONSOLE.md>) | 改 public/console/ 前先读本文。 | 2026-12-22 |
| [桥接插件内核](<spec/PLUGIN_KERNEL.md>) | 插件是跑在桥接进程里的 .mjs 模块，只能通过 ctx 触碰桥接，不能访问 MCP、DSH 或 src/ 里的内部对象。 | 2026-12-23 |
| [插件市场契约](<spec/PLUGIN_MARKET.md>) | 插件市场是「索引 + 安装」两件事：索引是一份静态 JSON，任何第三方都能自己生成、自己托管；控制台只负责把某个源的索引读出来给人看，并把选中的条目装成本… | 2026-12-15 |
| [配置模型：三条轴与存储分层](<spec/PROFILES_MODEL.md>) | 文中的字段名与文件路径都可在仓库里核对，语义争议以代码为准。 | 2026-12-22 |
| [提问：并入请求总线](<spec/QUESTIONS.md>) | 本文是「提问」子系统的规格，已按 §11 落地（2026-11-29）。 | 2026-12-01 |

## guides/

| 文档 | 说明 | 更新 |
| --- | --- | --- |
| [新增用户平台](<guides/ADD_USER_PLATFORM.md>) | 对称于 Agent 侧（profiles/agent-platforms/<id>/ + src/agent-side/）。 | 2026-12-01 |
| [管理命令与审批通道](<guides/ADMIN_CHANNEL.md>) | 代码：src/commands/admin.mjs（管理命令声明）· src/commands/{registry,gate,help}.mjs（注册表、闸… | 2026-12-17 |
| [配置说明](<guides/CONFIGURATION.md>) | 0.4.2 口径：行为预设层已整层删除（档案列表、克隆、usedBy、备份目录、条目级 defaultBehavior 都不存在了）。 | 2026-12-23 |
| [控制台离线预览与回归测试](<guides/CONSOLE-UI-TESTING.md>) | 这些脚本只读取控制台 HTML，使用内存中的演示数据模拟 API。 | 2026-12-07 |
| [人际连续性：跨群认人、人物记忆、入群感知、跨群协作](<guides/CONTINUITY.md>) | 历史文档　以下内容仅记录退役前的行为。 | 2026-12-15 |
| [控制中心](<guides/CONTROL_CENTER.md>) | 顶部「日志」提供桥接控制、日志和命令输入。 | 2026-12-19 |
| [DSH 0.2.0 适配改动记录](<guides/DSH_020_ADAPTATION.md>) | 现象 / 为什么必须改 / 证据 / 怎么验证。 | 2026-12-16 |
| [DSH_DEPLOYMENT.md —— 给部署 agent 的完整部署说明](<guides/DSH_DEPLOYMENT.md>) | 约定：每一步都写明「在哪个目录执行 / 前置条件 / 预期结果」。 | 2026-12-17 |
| [DSH 端安装说明](<guides/DSH_SETUP.md>) | Nexus 仓库本身包含桥接、控制台和插件，但 DSH 端的一份 agent preset（bridge）以及 MCP 挂载 不在仓库根目录，需要通过本说明… | 2026-12-15 |
| [插件开发指南](<guides/PLUGIN_AUTHORING.md>) | 本文面向插件作者：从一个空目录写出能装、能跑、能发布的插件，并说明每条规则卡在哪。 | 2026-12-21 |
| [发布前隐私检查](<guides/PRIVACY.md>) | 这个项目在一台真实机器上运行过，工作树里天然散落着真实 QQ 号、群号、本机绝对路径、 | 2026-11-13 |
| [注入块规范](<guides/PROMPT_BLOCKS.md>) | 已归档（2026-12-08）：注入块与标签已合并为「提示词结构」。 | 2026-12-08 |
| [定时任务](<guides/SCHEDULER.md>) | 按时区和规则到点发消息，或者到点叫 AI 来说。 | 2026-12-22 |
| [一套调度器里的两种对话节奏](<guides/SCHEDULING_CONVERSATION.md>) | 整体调度流程图展示两代预设如何处理连续来信、等待补充和长任务。 | 2026-12-23 |
| [安全基线与威胁模型](<guides/SECURITY_BASELINE.md>) | 本文把项目里已经实现的安全边界、已知的残余风险、以及每次发布必须回归的 | 2026-12-14 |
| [定时静默](<guides/SILENCE.md>) | 运行总览 →「静默开关」卡片里的「定时静默」：按时间段自动让 AI 停下来，用来避开高峰价、省 token。 | 2026-12-01 |
| [测试说明](<guides/TESTING.md>) | 通过的只回一行 ok <脚本> (<ms>)，失败才整段回放并汇总到最后一行的「失败：…」。 | 2026-12-17 |
| [控制台「令牌与花费」看板](<guides/TOKEN_USAGE_CONSOLE.md>) | 运行总览里的 花费与调用 一组卡片（原「令牌与花费」页已并入总览），实时显示 AI 的 token 消耗与折算金额，可下钻到 每个群 / 每个好友 / 每一… | 2026-11-21 |
| [语音与音频](<guides/VOICE.md>) | 在「全局配置 → 媒体处理」中可以分别设置听语音、转写、音频素材和发送权限。 | 2026-12-16 |

## release/

| 文档 | 说明 | 更新 |
| --- | --- | --- |
| [如何发布到你自己的 GitHub 仓库与 Release](<release/PUBLISHING.md>) | 本仓库不会自动推送到任何地方。 | 2026-12-15 |
| [qq-bridge-nexus v0.1.0](<release/RELEASE_NOTES_v0.1.0.md>) | 本文记录 v0.1.0 时期的模型；现行模型见 PRESET_PERMISSION_MODEL.md。 | 2026-12-01 |
| [qq-bridge-nexus v0.2.0](<release/RELEASE_NOTES_v0.2.0.md>) | 本文记录 v0.2.0 时期的模型；现行模型见 PRESET_PERMISSION_MODEL.md。 | 2026-12-01 |
| [qq-bridge-nexus v0.2.1](<release/RELEASE_NOTES_v0.2.1.md>) | 本文记录 v0.2.1 时期的模型；现行模型见 PRESET_PERMISSION_MODEL.md。 | 2026-12-01 |
| [qq-bridge-nexus v0.3.0](<release/RELEASE_NOTES_v0.3.0.md>) | 本文记录 v0.3.0 时期的模型；现行模型见 PRESET_PERMISSION_MODEL.md。 | 2026-12-01 |
| [qq-bridge-nexus v0.3.1](<release/RELEASE_NOTES_v0.3.1.md>) | 本文记录 v0.3.1 时期的模型；现行模型见 PRESET_PERMISSION_MODEL.md。 | 2026-12-01 |
| [qq-bridge-nexus v0.4.0](<release/RELEASE_NOTES_v0.4.0.md>) | 「项目预设 + 权限档」收成三件事：桥接只向执行体注入一份预设、权限条目名原样透传给执行体、 | 2026-12-01 |
| [qq-bridge-nexus v0.4.3](<release/RELEASE_NOTES_v0.4.3.md>) | 这一版把两条链路收成了单一来源：会话有唯一标识、一条管道、发言要许可；动作只有一份声明，工具、 | 2026-12-01 |
| [QQ Bridge Nexus 0.5.0 · 插件、角色记忆与群聊节奏](<release/RELEASE_NOTES_v0.5.0.md>) | 从 0.4.3 升级后，你可以直接在控制台为角色建一座记忆库，让它跟进正在聊的话题，也能查清一次回复究竟带上了哪些信息。 | 2026-12-16 |

## design/

### 平台

| 文档 | 说明 | 更新 |
| --- | --- | --- |
| [Agent 平台通用化与运行方案重构](<design/PLATFORM_EXECUTION_BODY.md>) | 本文是 PLATFORM_UNIFICATION.md C6.5 缺口的落地设计， | 2026-12-01 |
| [平台统一与 Agent 通用化](<design/PLATFORM_UNIFICATION.md>) | PLATFORM_DECOUPLING.md 的 B0–B8 已完成（本方案不推翻，只补齐 B8 之后的缺口）； | 2026-12-01 |

### 会话

| 文档 | 说明 | 更新 |
| --- | --- | --- |
| [连发三句，AI 什么时候看到？换了角色，哪一轮生效？](<design/SESSION_DELIVERY_EXAMPLES.md>) | 用一次约电影的群聊，看看谁说了什么、AI 何时收到、DSH 里会多出哪些提示，以及哪些操作会多用一轮模型。 | 2026-12-23 |
| [会话提示词如何投递与确认](<design/SESSION_PROMPT_DELIVERY.md>) | 用同一份计划处理系统提示词和对话投递，分别核验请求受理、模型实际输入与平台回执。 | 2026-12-23 |
| [会话模型统一：身份 · 准入 · 节奏](<design/SESSION_UNIFICATION.md>) | 一个会话只有三件东西：一个身份（qq:group:456）、一份行为配置（声明式字段）、两个判定（openTurn() 决定能不能说话，paceVerdic… | 2026-12-22 |

### 在场

| 文档 | 说明 | 更新 |
| --- | --- | --- |
| [在场模型改造：基线](<design/PRESENCE_BASELINE.md>) | 这份文件固定的是动手前的实测数字。 | 2026-12-01 |
| [复核：在场连续性与平台两页](<design/PRESENCE_PAGES_REVIEW.md>) | 复核对象：PRESENCE_CONTINUITY.md（下称 C）与 PLATFORM_PAGES_SPEC.md（下称 P）。 | 2026-12-06 |
| [在场模型 · 任务清单与偏差记录](<design/PRESENCE_TASKS.md>) | 用法：一次只做一批，做完就把状态改成 已验；任何偏离规格的改动都先登记到 §3 再合并。 | 2026-12-01 |
| [回到 v2 的手感：调度对照、social-v2 默认值与机制补充](<design/PRESENCE_V2_LIKE.md>) | 1. social-v2 和现在的 nexus 在「什么时候开口」上到底差在哪，为什么 nexus 的群聊表现更差、token 反而更高。 | 2026-12-10 |
| [在场窗口 · 实施前基线](<design/PRESENCE_WINDOW_BASELINE.md>) | 记录开始实施时的仓库状态与观测数据。 | 2026-12-10 |
| [在场窗口 · 任务清单与偏差记录](<design/PRESENCE_WINDOW_TASKS.md>) | 规格 docs/spec/PRESENCE_WINDOW_SPEC.md；方案 docs/_internal/PRESENCE_PLAN.md；实施前基线 … | 2026-12-06 |

### 消息

| 文档 | 说明 | 更新 |
| --- | --- | --- |
| [消息链路基线](<design/MESSAGE_LINK_BASELINE.md>) | 改造前把要对比的数固定下来。 | 2026-12-01 |
| [提示词变更对照清单](<design/MESSAGE_LINK_PROMPT_DIFF.md>) | 所有「现状」数据来自真实渲染（POST /api/prompt-preview，qq:private:1000000002 / wake / bootstr… | 2026-12-01 |
| [消息链路重构设计](<design/MESSAGE_LINK_REWORK.md>) | v0.1 → v0.2 的变化：新增 §4.6 核心/模型边界、§4.7 约束归属、§4.8 提示词变量化、§9 需求闭环矩阵、§11 复核结论；修正 v0… | 2026-12-01 |
| [消息链路重构：任务清单与偏差记录](<design/MESSAGE_LINK_TASKS.md>) | 本文只管两件事：这一批做什么、什么算做完；实施时偏离了 spec 的每一处，都要先登记再合并。 | 2026-12-22 |

### 调度

| 文档 | 说明 | 更新 |
| --- | --- | --- |
| [调度系统评估：nexus 与 v2 的机制对比，以及「机制 / 策略」分离的简化方案](<design/SCHEDULING_AUDIT.md>) | 审计对象：rework/message-link@3b3e558 的调度链路（入站 → 唤醒 → 回合 → 投递）。 | 2026-12-06 |
| [调度配置面复核：触发器去了哪、还差什么、从哪改](<design/SCHEDULING_CONFIG_AUDIT.md>) | 目标态与机制契约以 SCHEDULING_SPEC.md 为准；分批实施与偏差记录在 SCHEDULING_TASKS.md。 | 2026-12-10 |
| [SCHEDULING_TASKS — 分批实施计划与偏差记录](<design/SCHEDULING_TASKS.md>) | 原则：批次粗、验收硬、偏差留痕。 | 2026-12-06 |

### 提示词

| 文档 | 说明 | 更新 |
| --- | --- | --- |
| [注入块布局设计：标签即目录](<design/PROMPT_BLOCK_LAYOUT.md>) | 已归档（2026-12-08）：本文的「标签即目录」方案已被 PROMPT_STRUCTURE_NODES.md 与 docs/spec/PROMPT_ST… | 2026-12-08 |
| [提示词结构改造：改动前基线](<design/PROMPT_STRUCTURE_BASELINE.md>) | config.json 含运行配置，备份只留在本机忽略目录，不提交、不外发。 | 2026-12-15 |
| [提示词结构偏差记录](<design/PROMPT_STRUCTURE_DEVIATIONS.md>) | 用途：只记录实现与 PROMPT_STRUCTURE_IMPLEMENTATION_SPEC.md 不一致的地方；设计口径的选择（例如取消 <memory>… | 2026-12-10 |
| [提示词结构实施规范](<design/PROMPT_STRUCTURE_IMPLEMENTATION_SPEC.md>) | 2026-12-08 修订：人格注入上限改为全局配置 prompt.personaInjectChars（默认 8000，1000–20000），不再是内部… | 2026-12-23 |
| [提示词结构：统一节点模型](<design/PROMPT_STRUCTURE_NODES.md>) | 把注入块与提示词标签合并成同一套「提示词结构」：一个节点类型、一棵树、一次装配；核心、平台、插件、人格只是同一模型的不同来源。 | 2026-12-23 |
| [提示词体系重构 · 执行计划](<design/PROMPT_STRUCTURE_PLAN.md>) | 设计：PROMPT_STRUCTURE.md　规格：PROMPT_STRUCTURE_SPEC.md | 2026-12-08 |
| [提示词体系 · 实施规格](<design/PROMPT_STRUCTURE_SPEC.md>) | 上游：PROMPT_STRUCTURE.md（设计与理由）。 | 2026-12-08 |
| [提示词结构任务清单](<design/PROMPT_STRUCTURE_TASKS.md>) | 依据：PROMPT_STRUCTURE_NODES.md（设计定稿）与 PROMPT_STRUCTURE_IMPLEMENTATION_SPEC.md（实施… | 2026-12-23 |

### 控制台

| 文档 | 说明 | 更新 |
| --- | --- | --- |
| [控制台表单迁移踩坑与检查清单](<design/CONSOLE_FORM_LESSONS.md>) | 来源：social-v2 从手写表单迁到「字段规格 + renderFields」的整个过程（2026-11-06，返工 4 次、回退 1 次），以及随后「… | 2026-12-01 |
| [控制台 IA 重构与平台配置归一](<design/CONSOLE_IA_REWORK.md>) | 批次记录：本文记的是控制台 IA 重构各批次的落地过程；其中「运行方案层」等运行选项随后被三条轴（behavior / agentPreset / perm… | 2026-12-01 |

### 媒体

| 文档 | 说明 | 更新 |
| --- | --- | --- |
| [媒体系统重构提案](<design/MEDIA_SYSTEM_REWORK.md>) | 让每个附件都有可按需取回的原件引用，让模型直投、自动处理和插件生成的媒体共用一套收发机制。 | 2026-12-22 |

### 记忆

| 文档 | 说明 | 更新 |
| --- | --- | --- |
| [Soulkit 记忆整理接入平台 Agent](<design/MEMORY_AGENT_PROCESSING.md>) | 让记忆插件通过核心的 Agent 契约在当前应用里建立可见工作区和整理对话，继承生效的 Agent 与模型，按任务计量，保持聊天与记忆整理相互隔离。 | 2026-12-23 |
| [Soulkit 记忆整理费用回放与验收预算](<design/MEMORY_COST_REPLAY.md>) | 按四天的接收时间重放，3,381 条可比记录形成 803 批，在继承平台 Flash 模型的中档假设下，记忆增量约 3.06 元/天，连同桥接约 6.81 … | 2026-12-21 |

### 运维

| 文档 | 说明 | 更新 |
| --- | --- | --- |
| [日志与运维验收清单](<design/OPS_TASKS.md>) | 在隔离目录验证日志采集、查询、保留与会话错误提示。 | 2026-12-19 |

### 档案

| 文档 | 说明 | 更新 |
| --- | --- | --- |
| [注入块、运行档案与配置归一](<design/PROFILE_INJECTION_CONFIG.md>) | 已被取代的部分：§3（运行相关对象）、§4（保存栏）、§5.2（迁移表）已由配置模型的存储分层取代（见 PROFILES_MODEL.md §一），当前模型… | 2026-12-01 |

### 其它

| 文档 | 说明 | 更新 |
| --- | --- | --- |
| [日志与对话记录设计](<design/LOGS_AND_CONVERSATIONS.md>) | 桥接和控制中心共用运行日志读写契约。 | 2026-12-23 |
| [人物库插件化：改动前基线](<design/PEOPLE_PLUGIN_BASELINE.md>) | 命令：npm run test:audit（jobs=4，175 个脚本） | 2026-12-15 |
| [人物库从核心剥离：方案](<design/PEOPLE_PLUGIN_PLAN.md>) | 决议：提示词 A 方案（删核心 people 锚点，插件落插件区）；插件 id people；人物页 P3；配置项全部走插件 configSchema 自动… | 2026-12-10 |
| [人物库插件化：接口与实施规格](<design/PEOPLE_PLUGIN_SPEC.md>) | 总方案见 PEOPLE_PLUGIN_PLAN.md；本文是当时的编码契约。 | 2026-12-12 |
| [插件对外契约统一方案](<design/PLUGIN_CONTRACT_REFACTOR.md>) | 核对基准：dev @ ac0333d（工作区干净）。 | 2026-12-19 |
| [插件详情页：概览与「仓库」属性](<design/PLUGIN_DETAIL_PAGE.md>) | 插件详情页是给用户看的：这个人装了什么、能做什么、值不值得留。 | 2026-12-08 |
| [阶段②：把记忆与黑话从内核剥离为插件](<design/PLUGIN_EXTRACTION.md>) | 0.5.0 路线第二段。 | 2026-12-05 |
| [阶段② 实施规格：记忆与黑话插件化](<design/PLUGIN_EXTRACTION_SPEC.md>) | 本规格是实施时的唯一判据：实现与本文不一致时，先改文档再改码。 | 2026-12-05 |
| [阶段② 任务清单与偏差记录](<design/PLUGIN_EXTRACTION_TASKS.md>) | 每批独立提交，改完一批再开下一批；每批的「验收」全部通过才算完成。 | 2026-12-04 |
| [插件市场](<design/PLUGIN_MARKET.md>) | 设计过程稿：解释 spec/PLUGIN_MARKET.md 那份契约为什么这么定。 | 2026-12-06 |
| [插件市场：任务清单](<design/PLUGIN_MARKET_TASKS.md>) | 排期与验收口径。 | 2026-12-05 |
| [插件系统重构](<design/PLUGIN_SYSTEM_REFACTOR.md>) | 把插件包定死成一份 v2 契约——清单四个包内文件指针、一张权限表、一条目录标准、一份数据落点——让 0.5.0 的后续两步只写插件、只加数据，不再回头改内… | 2026-12-05 |
| [插件系统 v2 实施规格](<design/PLUGIN_SYSTEM_SPEC.md>) | 定位：把 PLUGIN_SYSTEM_REFACTOR.md 的决策翻译成可以直接照着写代码的契约。 | 2026-12-15 |
| [插件系统 v2 执行清单与偏差记录](<design/PLUGIN_SYSTEM_TASKS.md>) | 执行规则：一批做完、验收通过、跑完门禁，再开下一批；批内可以连续改，跨批不并行。 | 2026-12-02 |
| [主动唤醒、人格与平台规则的会话级投递](<design/WAKE_PROMPT_AND_RULE_REFRESH.md>) | 后续改动以会话提示词如何投递与确认为提案。 | 2026-12-23 |

## archive/

| 文档 | 说明 | 更新 |
| --- | --- | --- |
| [提示词迁移：原始备份、逐段对照与合并清单](<archive/PROMPT_MIGRATION.md>) | 时间：2026-11-11。 | 2026-11-15 |
| [能力预设 · 行为档案 · 工具目录 归一 SPEC](<archive/capability/CAPABILITY_UNIFY_SPEC.md>) | ️ 历史 SPEC（部分已被取代）：2026-11-12 的四层重构删除了能力产物链与 order/risk/prompt.base/safety 字段， | 2026-12-01 |
| [控制台通用组件](<archive/console/CONSOLE_COMPONENTS.md>) | 控制台是零构建的 ESM 前端：每个组件一个目录 public/console/components/<name>/{<name>.js,<name>.cs… | 2026-11-13 |
| [控制台前端：结构与组件约定](<archive/console/CONSOLE_UI.md>) | 面向改 public/console/ 的人。 | 2026-12-01 |
| [控制台基础层与组件层改造](<archive/console/CONSOLE_UI_REWORK.md>) | — | 2026-12-01 |
| [全局配置：三层模型与配置归一化方案](<archive/models/GLOBAL_CONFIG.md>) | G1 文档 f75949e、G2 行为档案 4ace129、G3 全局配置页 aa2176a、G4 动态 picker / CM6 / 统一 yaml 16… | 2026-12-01 |
| [资源模型：两端适配、能力、行为与权限](<archive/models/RESOURCE_MODEL.md>) | 上游：docs/UNIFY_PLAN.md（三线归一执行契约）、docs/RUNTIME_PROFILE_MODEL.md（运行方案）。 | 2026-11-13 |
| [运行方案模型](<archive/models/RUNTIME_PROFILE_MODEL.md>) | ️ 历史设计稿（已实施，部分章节过时）：2026-11-12 起方案、行为档案、能力预设统一落在 profiles/， | 2026-12-01 |

## 想找什么

| 想做的事 | 看哪篇 |
| --- | --- |
| 把桥接跑到能收发消息 | [`guides/DSH_SETUP.md`](<guides/DSH_SETUP.md>) |
| 部署到自己的机器 / 升级到新版本 | [`guides/DSH_DEPLOYMENT.md`](<guides/DSH_DEPLOYMENT.md>) |
| 加一个新的聊天平台 | [`guides/ADD_USER_PLATFORM.md`](<guides/ADD_USER_PLATFORM.md>) |
| 写第一个插件 / 给插件加能力 | [`guides/PLUGIN_AUTHORING.md`](<guides/PLUGIN_AUTHORING.md>) |
| 理解动作、工具与提示词的关系 | [`spec/ACTION_MODEL.md`](<spec/ACTION_MODEL.md>) |
| 改会话标识、发言准入或投递回执 | [`spec/SESSION_ADMISSION.md`](<spec/SESSION_ADMISSION.md>) |
| 调度、唤醒、节奏 | [`spec/SCHEDULING_SPEC.md`](<spec/SCHEDULING_SPEC.md>) |
| 阅读整体调度流程图与两代体验对照 | [`guides/SCHEDULING_CONVERSATION.md`](<guides/SCHEDULING_CONVERSATION.md>) |
| 改提示词的分层与投递 | [`spec/PROMPT_BUDGET.md`](<spec/PROMPT_BUDGET.md>) |
| 改控制台的页面或表单 | [`spec/CONSOLE.md`](<spec/CONSOLE.md>) |
| 加 MCP server、技能或插件 | [`spec/EXTENSION_PLATFORM.md`](<spec/EXTENSION_PLATFORM.md>) |
| 看某个版本改了什么 | [`release/`](<release/>) |
| 看某次改造当初为什么这么设计 | [`design/`](<design/>) |
