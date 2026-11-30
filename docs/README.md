# 文档索引（docs/README.md）

本文是 `docs/` 的**唯一索引**。新增、改名、归档文档时同步改这里；索引里不出现的文档视为未登记。

- 根目录只留 `README.md` / `README.en.md` / `RULES.md` 与发布类 `CHANGELOG.md` / `NOTICE.md`。
- `docs/_internal/` 是本地开发台账、计划、阶段报告与提示词快照，**被 `.gitignore` 排除，不随仓库发布**。
- `docs/archive/` 是历史设计稿，只用于追溯「当时为什么这么想」，**不要照着做**。

> **开发规范（预发布期，先读）**：[DEVELOPMENT_RULES.md](DEVELOPMENT_RULES.md)——不留技术债、新旧不并存、改即替换、改完旧口径即非法（不写迁移脚本、不做旧键兼容层，回退只靠 `git revert`）。任何批次开工前按那份文档的门禁自检。

---

## 一、现行文档

### 配置与模型

| 文档 | 内容 | 状态 |
| --- | --- | --- |
| [PLATFORM_UNIFICATION.md](PLATFORM_UNIFICATION.md) | **平台统一与 Agent 通用化（总纲）**：统一平台注册表、`AgentPort` 窄契约 + DSH/ACP 双实现、用户侧入站、界面 IA 重构（平台配置页 + 运行方案页）、配置 v2 / v3、C0–C8 批次与验收；§9.5 记 C9「控制台文案与人格生效口径」 | ✅ C0–C8 已完成，C9 补充与 C6.5 ACP 接线均已收口；动平台/Agent/平台页之前先读这份 |
| [EXECUTION_BODY_GENERALIZATION.md](EXECUTION_BODY_GENERALIZATION.md) | **Agent 平台通用化**：Agent 平台切换（`platforms.active.agent`，单活动 + 多实例）、三条会话轴（行为 / 注入预设 / 权限条目标）、直通模式的提示注入与权限权威、界面改造清单；接 PLATFORM_UNIFICATION 的 C6.5 | ✅ P0–P6 已落地：连接层下沉与三处归一、Agent 侧插件化、平台配置写口与探活、多入站实例、预设与权限条目下沉到执行体、直通运行期注入与权限漂移回钉、三份文档同步；动预设 / 权限 / Agent 平台之前先读 |
| [PRESET_PERMISSION_MODEL.md](PRESET_PERMISSION_MODEL.md) | **预设与权限模型**：只注入一份 `bridge` 预设（固定 10 条行）、权限条目由执行体提供并透传、直通改为「使用 Agent 默认预设」开关、MCP / 技能改为全局工具面；行为覆盖 / 注入预设 / 权限三条会话轴、守卫与闸门的判定表、会话档案 v4、控制台与接口口径 | ✅ 已按 0.4.2 重写；动预设、权限、MCP/技能授权之前先读这份 |
| [IDENTITY_PERMISSION_APPROVAL.md](IDENTITY_PERMISSION_APPROVAL.md) | **身份、权限与审批模型**：`who` 单判据身份投影、能力边界归属（执行体裁决 + 桥接只做工具面裁剪与凭据保护）、审批总线的状态机与多应答者语义；四条问题的根因证据与改动清单、旧口径作废表、决策点 D1–D6 与验收 | ✅ 已实现（A1–A4）；动身份字段、守卫/闸门、审批链路之前先读 |
| [APPROVALS.md](APPROVALS.md) | **审批与平台请求（统一链路）**：条目类型（`agent-operation` / `system-request` / `question` / 扩展）、`canDecide` 唯一判据、通知对象与超时配置（`config.approvals`）、终态记录 `state/admin/requests.jsonl`、QQ 回复语法（`通过 #1，#3` / `通过 all` / `答 #N`）、控制台请求记录 / 应答者 / 设置、QQ 好友与入群请求接入；§11 落地顺序与 §12 风险 | ✅ 已按 §11 全量落地（接口为 `/api/requests*`）；动审批判定、通知文案、平台请求之前先读 |
| [QUESTIONS.md](QUESTIONS.md) | **提问（并入请求总线）**：`question` 类型与按类型分叉的 `canDecide`（只认提问所在会话，owner 在 QQ 侧不作例外；控制台可代答）、通知只投提问所在会话（末尾一句提示给出完整语法、不标「回复格式：」）、超时 `expire` 且回 `answers: []`、序号由选项位置自动生成（多问时数字/字母逐问轮换、只认展示的符号）、回答一律 `答 #N <答案>`（裸序号/裸文字不算回答）、答案不脱敏直存 `state/admin/requests.jsonl`（旧文件一次性迁移）、控制台作答弹窗与「请求设置」；§11 落地顺序 | ✅ 已按 §11 落地（2026-11-29）；动提问之前先读 |
| [PROFILES_MODEL.md](PROFILES_MODEL.md) | **配置模型**：三条轴（行为覆盖 / 注入预设 / 权限条目标）+ 存储分层（平台 `platform.yml`、`mechanics.md`、`style.md`、Agent 平台声明、会话档案、范围名单、运行态）+ 默认解析链；`profiles/` 目录与 schema、出厂副本与三道闸、代码接口与自检 | ✅ 已按 B0–B6 更新（改配置存储前先读） |
| [AGENT_PLATFORM_EVOLUTION.md](AGENT_PLATFORM_EVOLUTION.md) | **Agent 平台适配层**：P0 目录迁移 / P1 build-install 分离 / P3 平台话术渲染的现状与不变式；P2 中立 Agent IR 与单预设渲染（`render.yml` + `adapters/render.mjs`）的落地形态与反模式 | ✅ P0/P1/P3 已落地；P2 已落地：单预设 `render.yml` + `adapters/render.mjs`，产物与基线逐字节一致（见 §3.5「落地形态」） |
| [PLATFORM_DECOUPLING.md](PLATFORM_DECOUPLING.md) | **两侧解耦规格**：地址模型（`platform[@account]:type:id`、多平台并存防串号）、`UserPlatform` / `AgentPlatform` 运行期契约、中立消息段与降级规则、`interface-platform` 合并取舍、插件接管连接的安全边界、B0–B8 迁移批次与验收 | ✅ B0–B8 已落地；B8 之后的缺口由 PLATFORM_UNIFICATION 接管 |
| [MESSAGE_VISIBILITY.md](MESSAGE_VISIBILITY.md) | **消息可见性（方案）**：中立段的开放词表与原样透传、媒体直投策略与按需取图的接线、卡片解析三层缺口、合并转发的递归预算与 `node`/`mface` 识别；四条问题的证据与改动清单、旧口径作废表、决策点 V1–V4 与验收 | ✅ 已实现（M0–M5）；动段解析、媒体注入、转发取数之前先读 |
| [MEDIA_IO_MODEL.md](MEDIA_IO_MODEL.md) | **媒体出入（方案）**：常见模态（图片/表情/视频/语音）的默认投递阶梯 direct → transcribe/extract → path → hint，不常见类型只给路径与元数据；`MediaArtifact` 工件与 `state/media/{inbound,derived,tmp}` 目录；`media_inspect/read/save/send` 工具面；出站统一 `sendSegments()` 与工作区根取件约束；视频全盘扫描事件复盘、AstrBot 对照、M6–M10 批次与决策记录 | ✅ 已实现（M6–M10、M11-1/M11-3）；`media_*` 工具由安装器注册 `mcp-media`，重启 DSH 后生效；动 `src/media/`、出站发送与模型工具面之前先读 |
| [STICKER_BEHAVIOR.md](STICKER_BEHAVIOR.md) | **表情行为（QQ 平台）**：表情归 QQ 平台行为（`adapters/qq/sticker/behavior.mjs`），核心只留行为注册表、`act` 外壳、出站队列与 `sticker` 段；**发送是显式动作**——模型调 `act(op=send_sticker)`，当场拿到「已发送」或「没匹配到 + 候选」，正文里不再有标记；不保证「先文字后表情」，允许连发；收藏一次写清 `remark`/`note`/`tags`，备注 10 字清洗、平台拒收回执带原因、改备注写后回读；契约（6 动词 + 声明）、发送与收藏链路、提示词四个位置、数据文件与入口；旧标记通道与 8 条旧路由已不存在 | ✅ 已实现（2026-11-29） |
| [PERMISSION_BOUNDARY.md](PERMISSION_BOUNDARY.md) | **权限边界（方案）**：三条真实报错的根因（旧闸门 + `approval: never` 秒拒、`state/` 前缀与默认工作区自相矛盾、群聊额外降档）、AstrBot 与社区的「允许根 + 凭据短清单」参考、A/P/B 三个方向与实施批次、旧口径作废表 | ✅ 已实施（W1–W3）；现口径见 `WORKSPACE_MODEL.md` §4 |
| [WORKSPACE_MODEL.md](WORKSPACE_MODEL.md) | **工作区模型（方案）**：统一、跨平台、不绑定 DSH 的工作区体系——shared/project/custom 三类、目录布局、与 DSH/ACP 的映射、插件工作区；权限去叠层（条目为唯一权限来源）、凭据清单收缩到三个文件、配置与一次性迁移、控制台工作区页、W1–W5 批次与验收 | ✅ 已实现（W1/W3/W4，W5 收口）；§9.1 有实施对照；动工作区、守卫/闸门、会话档案之前先读 |
| [INJECTION_PROFILE_CONFIG.md](INJECTION_PROFILE_CONFIG.md) | **注入块模型**：块定义（id / owner / slot / timing / profiles / maxChars / settings）、三条渲染路径与各自的上限、内置块清单、注入块页的卡片与列 | ✅ §2 按实现维护；其余为设计期记录（§3–§5 已由 PROFILES_MODEL 取代，运行档案页已退役）；投递与体量口径见 PROMPT_BUDGET |
| [PROMPT_BUDGET.md](PROMPT_BUDGET.md) | **提示词注入分层**：平台机制说明（`mechanics.md` resident 层）与语感提示词（`style.md`）的投递强度（`full`/`ref`/`omit`）、会话内复用判据（`sessionId` + 指纹 + 30 唤醒/12h）、`prompt-budget.jsonl` 按块记账（`blocks[]` 与 `total`）、块级上限与总量告警、控制台读口、验收口径 | ✅ 现行（B0–B6 口径；动手改规则注入前先读） |
| [PROMPT_STRUCTURE.md](PROMPT_STRUCTURE.md) | **提示词结构与渲染**：模型看到的全景（桥接运行期 / 构建期预设 `persona.header` / 平台自身 / 压缩裁剪四层来源）与现状实证（五类载体、`deliverPromptNow()` 的七处拼接、三套互不知情的投递策略，均带行号）；**折叠机制**（资产折叠 `full/ref/omit` 与消息折叠两处，折叠决策在块渲染之前、预览强制 full 两个后果）；**12 个声明维度的遵循性审计**与 **30 项技术债清算清单**（各带位置与归属批次）；超文本标签分块体系（投递层 `<resident>`/`<ondemand>` + 装配层 13 类（12 个部件 + 外层 `<bridge-context>`）+ 语义层）与分类矩阵；单一装配器与新块顺序；折叠态用 `collapsed="1"` 表达、取回路径统一归 `<actions>`；归属判定从「按目录」改为「按标签」；平台提示词的必填标签契约（`platform.yml` 的 `prompt.format` / `prompt.contract`）与四个校验面；插件提示词标准（新增 / 修饰 / 覆盖三个动作 + manifest 互验、`maxChars` 必填、取消 `onPromptBuild`）；B0–B8 批次与门禁（B2b 顺序重排单列，便于归因与回退）；token 与测试代价实测（4727 字基准）；**§9.5 行为审计的数据前提**（实测哪些指标可算、哪些因输出正文未留存而不可算）；D1–D16 决策记录 | 📝 设计稿（2026-11-30 修订四）；B0–B8 已按此实施 |
| [PROMPT_STRUCTURE_SPEC.md](PROMPT_STRUCTURE_SPEC.md) | **提示词重构实施规格**：三个口径（DESIGN 讲为什么、SPEC 讲怎么做、不留兼容层）+ 消亡符号表；模块地图与依赖方向；`prompt-vocab` / `prompt-markup` / `prompt-assembly` / `prompt-contract` / `prompt-fold` 五个新模块的完整签名、数据结构、12 个解析错误码与文案；`assembleParts` 九步算法与段落边界截断；平台写口（语法错 400 / 缺 required 200）；插件 manifest 六条校验、三个注册动作、五步流水线、裁剪与生命周期；`bridge.js` 七处拼接收成一处的目标代码；控制台 API 与五处页面改动（含样式纪律）；六个新脚本与验收命令；交付判据 | 📐 实施规格（2026-11-30）；B0–B8 已按此实施 |
| [PROMPT_STRUCTURE_PLAN.md](PROMPT_STRUCTURE_PLAN.md) | **提示词重构执行计划**：T01–T40 任务清单（批次 / 依赖 / 涉及文件 / 完成判据 / 状态）；三刀切分的执行轮次；**偏差记录表**（设计期 DEV-001…DEV-025 已登记，实现期从 DEV-026 续）；每轮三条 `grep` 客观判据（`slot:` / `section: ` / `onPromptBuild` 必须零命中） | ✅ 已完成（2026-11-30）；T01–T43 已完成 |
| [HTTP_BOUNDARY.md](HTTP_BOUNDARY.md) | **HTTP 边界**：静态资源穿越守卫、未启用=404、先鉴权后存在性、CSP 与安全响应头、刷新/深链恢复、插件 UI 沙箱 | ✅ 改路由/静态资源前必读 |
| [FOLDER_MAP.md](FOLDER_MAP.md) | 目录地图：每个顶层目录的作用、`scripts/` 命名约定、疑似过期的一次性脚本清单 | ✅ 现状描述 |

### 会话与记忆

| 文档 | 内容 | 状态 |
| --- | --- | --- |
| [SESSION_UNIFICATION.md](SESSION_UNIFICATION.md) | **会话统一模型**：唯一会话标识文法（`<平台>[@<账号>]:<类型>:<id>`，`parseKey()` 唯一入口）、九步入站管道、行为解析链（三组表达字段；触发面与节拍在 `scheduling` 段）、`paceVerdict()` 五条判定、许可生命周期 L1–L7；§13 回合契约（三级收敛、`POST /api/turn/finish`、`turn-log.jsonl`、三游标、`deferred`） | ✅ 已实现 |
| [SESSION_SUBSYSTEM.md](SESSION_SUBSYSTEM.md) | **会话子系统**：`state/sessions/` 档案目录、准入（范围 / 许可 / 节奏）、行为覆盖（`behavior`）与注入预设开关（`agentPreset`）、权限条目标（`permission`）、人格、提示词、唤醒、模型、Agent 平台绑定（权限现值只读回读 + 漂移重钉）；被动/主动每轴一条全局名单；DSH 自愈/对账/命名 | ✅ 现行（准入口径以 [ADMISSION_MODEL.md](ADMISSION_MODEL.md) 为准） |
| [ADMISSION_MODEL.md](ADMISSION_MODEL.md) | **发言许可模型**：范围（被动/主动两份名单）→ 许可（`openTurn()` 回合前签发 + `checkSend()` 出站校验）→ 节奏（`paceVerdict()` 只降不升）；九个拒绝码、直接依据四类、owner 私聊范围层豁免；来历与实施记录 | ✅ 已实现 |
| [MESSAGE_PACING.md](MESSAGE_PACING.md) | **消息调度（唤醒时机 / 合批 / 双桶预算 / 收尾）**：四层归属（平台 / 调度内核 / 行为 / 会话状态）、一次唤醒的完整链路与接线入参、`planDispatch` 六步决策、两档合批窗口公式、`direct`/`ambient` 双桶令牌与打空处置、`deferred`/`resume`/`followup`/`probe` 语义、回合收尾契约、12 项参数、三条运维命令与正反向指标；**调度内核的唯一真源**，改唤醒节奏或收尾判据前先读 | ✅ 现行（B0–B6 口径） |
| [PRESENCE_MODEL.md](PRESENCE_MODEL.md) | **在场与语感（参与感、拟人感）v4**：social-v2 / AstrBot / 现链路的三种在场模型对比、现状四条硬约束、核心「热度」原语与平台映射表、五个改动（快照全文 / 热度节拍 / 热会话注入 / 表情意图点单 / 引用开关+节奏说明）、**配置修改前后对照总表 + 提示词分层去重表**、成本估算、防 V2 复发清单、P0–P2 批次 | 📝 设计稿 v4（2026-11-25 复核通过），未动代码 |
| [PRESENCE_SPEC.md](PRESENCE_SPEC.md) | **在场模型实现规格**：热度函数签名与三档覆盖表、`effectivePolicy` 覆盖规则、快照窗口/全文算法、注入条件、表情意图解析四级打分与软权重、引用闸门与 `state/outbound.jsonl`、平台档案与提示词逐段改法、配置默认值、观测口径、测试清单、回滚与决策 D1–D7 | 📝 实施基线（写代码前先读） |
| [PRESENCE_BASELINE.md](PRESENCE_BASELINE.md) | **在场模型改造前基线**：24 小时实测（回合 508 / 发言回合 63.2% / 每次发言 p50 1 条 / 溢出 826）、与 social-v2 的对照表、P0 的目标值与验收口径 | 📊 2026-11-25 实测，改造前的最后一天 |
| [PRESENCE_TASKS.md](PRESENCE_TASKS.md) | **在场模型分批任务**：P0-1..P0-5 / P1-1..P1-4 的交付物、退出门槛与验收命令、偏差记录表与分级、进度表、跨批风险与预案 | 📝 执行台账（每批收尾更新） |
| [PRESENCE_V2_LIKE.md](PRESENCE_V2_LIKE.md) | **回到 v2 的手感**：两代调度逐项对照（回合长度 / 谁排下一次醒来 / 在场表达 / 观察期 / 冷场 / 忙时行为）、token 为什么涨与 v2 侧数据缺口、`social-v2` 的八条可验收特征、四个中立机制（在场等待 / 忙时让位 / 发言后观察窗 / 在场窗口抬档）、**配置项逐项对照表（`social-v1` / `social-v2` 两档）+ 提示词逐条对照清单与文案草案**、实施顺序与反向指标 | 📝 方案稿（2026-11-26）；机制与配置已并入 [SCHEDULING_SPEC.md](SCHEDULING_SPEC.md)，本文保留调研数据与论证 |
| [PRESENCE_CONTINUITY.md](PRESENCE_CONTINUITY.md) | **在场连续性**：以 social-v2 的「触发 / 保持 / 观察 / 结束」四段时序为基准，用「一段回合 + 增量提示词」实现同样的观感（不阻塞）；同一套调度靠配置分别复刻 social-v2 与 social-v1，含两档参数对照表与延迟硬约束 | 📝 设计稿（2026-11-26），待评审 |
| [PLATFORM_PAGES_SPEC.md](PLATFORM_PAGES_SPEC.md) | **平台详情页与两页配置清单**：标签页改为「概览（含能力）/ 平台配置 / 调度机制 / 行为表现」；调度页由核心 schema 自动生成并带 `social-v2`/`social-v1`/`自定义` 预设下拉；行为页按**平台契约**（提示词两份、接入五项）与**能力门控**（@/引用/拍一拍/表情包/媒体/语音）渲染；**两页逐项清单、每项标注契约/能力门控/平台定义、归属判定规则、这次要补回/迁回的 11 项** | 📐 规格（2026-11-26），待实现 |
| [PRESENCE_PAGES_REVIEW.md](PRESENCE_PAGES_REVIEW.md) | **两份设计稿的复核与实施方案**：12 条问题（字段语义重叠、与现有代码冲突、成本模型算错）、收敛后的字段契约、P0–P5 实施顺序与验收、3 项待定 | 🔍 复核（2026-11-26） |
| [SCHEDULING_SPEC.md](SCHEDULING_SPEC.md) | **调度内核规格**：平台中立机制契约——会话状态机（idle/delaying/opening/busy/observing/held/suspended）、八个机制（触发/合批/预算/在场/观察/引导/投递/收尾）、41 项配置与 `social-v1`/`social-v2` 两档预设、默认档位的推导规则、平台能力降级表、提示词四变量、台账与验收判据 | 📐 规格（2026-11-26；B1/B2 已实施，配置面与状态机接线完成） |
| [SCHEDULING_TASKS.md](SCHEDULING_TASKS.md) | **分批实施计划与偏差记录**：B1 配置+预设 / B2 状态机 / B3 在场+观察 / B4 引导（steer）+ 忙时让路 / B5 投递简化 / B6 平台能力契约；每批含退出条件、验收命令与回退方式（`git revert`）；D1–D4 偏差分级与记录表 | 🚧 分批执行中，一次只开一批 |
| [SCHEDULING_AUDIT.md](SCHEDULING_AUDIT.md) | **调度系统评估（过度设计清理）**：现状全景与六道独立否决判据、25 个时间参数 / 5 只定时器 / 5 个待决槽 / 三层分类的清点、与 v2「1 个 wakeConfig + 1 个 wait + 1 个窗口」的机制对照、18 项机制逐条判定（保留 / 合并 / 下沉 / 删除）、**8 个中立机制 + 1 个会话调度状态机**、配置面 74→22 的分层与命名、`social-v1`/`social-v2` 两档预设参数表、S0–S7 实施批次与风险 | 📝 评估稿（2026-11-26），不含代码改动 |
| [SCHEDULING_CONFIG_AUDIT.md](SCHEDULING_CONFIG_AUDIT.md) | **配置面复核（触发器去哪了）**：41 项调度配置与两档预设的现值表、旧键 → 新位置的三类对照（搬走 / 换形态 / 真删）、控制台为什么只剩「节奏和表情包」、行为面板的自动生成机制、潜水/活跃的语义收缩、C1–C6 整改清单与待决策点 | 📝 复核稿（2026-11-26），不含代码 |
| [MESSAGE_LINK_REWORK.md](MESSAGE_LINK_REWORK.md) | **消息链路重构（设计 v0.3）**：取证与六缺陷、五层架构（Inbox / Dispatcher / Turn / Outbox / Context）、核心与模型边界、约束归属、提示词变量化、核心中性（文本五层归属 + 平台侧 `mechanics.md` / `style.md` 重组）、与 AstrBot 对照、17 条删除清单、指标与批次 | 📝 设计基线；B0–B6 已落地，B7 收尾中 |
| [MESSAGE_LINK_PROMPT_DIFF.md](MESSAGE_LINK_PROMPT_DIFF.md) | **提示词变更对照**：现状 25 块 10099 字符的来源与字符量、逐块「删 / 改 / 加 / 留」清单、删除项合计约 5307 字符、改写与新增文本全文、变量化表、预算算术、验证方法 | 📝 对照表，随 SPEC 同步 |
| [MESSAGE_LINK_SPEC.md](MESSAGE_LINK_SPEC.md) | **重构实现基线**：硬约束 C1–C6、10 条不变量、Inbox / Dispatcher / Turn / Outbox 数据形状与接口、时序与收敛规则、提示词块表、平台侧规格、迁移、符号级删除清单、测试与验收口径、现状坐标附录 | 📝 实施基线（写代码前先读） |
| [MESSAGE_LINK_TASKS.md](MESSAGE_LINK_TASKS.md) | **分批任务与偏差记录**：B0–B7 批次的交付物、退出门槛与验收命令、偏差记录规则与表格、进度表、跨批次风险跟踪 | 📝 执行台账（每批收尾更新） |
| [MESSAGE_LINK_BASELINE.md](MESSAGE_LINK_BASELINE.md) | **改造前基线**：7 天窗口的回合数、step/回合、缓存命中率、投递延迟分位、溢出条数、等待时长、提示词字符量，附测量脚本与口径限制；每个批次完成后按同一脚本复测对比 | ✅ 基线已固定（2026-11-24） |
| [MEMORY_SUBSYSTEM.md](MEMORY_SUBSYSTEM.md) | **记忆子系统**：采集、写入、召回与注入的边界，与 soulkit 的联动 | ✅ 现行 |

### 控制台

| 文档 | 内容 | 状态 |
| --- | --- | --- |
| [CONSOLE.md](CONSOLE.md) | **控制台单一入口**：零构建结构、目录六条规则、设计令牌与栅格、组件 API（card / collapse / tag / alert / message / message-box / tile / table / search-box）、必须不变的契约、门禁、长页重排实测、Agent 平台 / 注入预设 / 权限的界面口径 | ✅ 现行（改 `public/console/` 前先读） |
| [CONSOLE_FORMS.md](CONSOLE_FORMS.md) | **表单系统规格**：16 个控件工厂、`createForm()` 内核（类型化取值、校验、条件显示、脏值守卫）、字段注解、两步迁移法 | ✅ 规格已定 |
| [CONSOLE_FORM_LESSONS.md](CONSOLE_FORM_LESSONS.md) | 表单迁移踩坑与检查清单 | ✅ 迁页面前先读 |
| [CONSOLE_IA_REWORK.md](CONSOLE_IA_REWORK.md) | **控制台 IA 重构与平台配置归一**：既有结构/风格基线（§2）、组件增量（tile 图标、split-view 宽度变量与工具栏槽、页面子路由）、平台页与插件页的两级 IA、平台自描述 `modelCatalog`、B1–B4 批次与验收（§5 的默认运行方案三级链） | ✅ B1–B4 已落地 |
| [OPS_SPEC.md](OPS_SPEC.md) | **调试与运维：日志、读口与运维动作**：现状（三类日志载体、`activity` 字符串、`state/` 根堆放场）与从问题倒推的四类读口、六张卡、`/api/ops/` 契约、一行日志的形状与轮转/脱敏、代价与验收口径 | 📝 设计稿（2026-11-30），未动代码 |
| [OPS_TASKS.md](OPS_TASKS.md) | **调试与运维改造任务清单**：T01–T18（批次 A 读口 / B 写口 / C 诊断与动作 / D 收口）、执行轮次、每轮门禁命令、偏差记录表 | 📝 待办，未开工 |
| [ACTION_MODEL.md](ACTION_MODEL.md) | **动作模型**：为什么「可用动作」有三个作者、重复计费与兜底组造成的语义错位；一份声明 + 工具/提示词/控制台三个视图；能力位声明即事实；三档粒度改前改后对比；`poke` / `sticker` 平台组声明；删除清单与 T01–T12 任务；§12 实施记录（组声明与工具面已落地，三档粒度尚未做） | 🚧 部分实施（2026-11-30）：平台动作组、MCP 分组工具、提示词动作清单已改；三档粒度待做 |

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
| [DSH_DEPLOYMENT.md](DSH_DEPLOYMENT.md) | **从零部署（Windows / macOS / Linux）**：版本要求、QQ 后端准备、配置字段、setup-dsh、控制中心、状态检查、真实 QQ 验证、更新/备份/回滚、常见错误 | ✅ 部署首选 |

---

## 二、指南（`guides/`）

| 文档 | 内容 |
| --- | --- |
| [guides/DSH_SETUP.md](guides/DSH_SETUP.md) | 把 preset 与 MCP server 挂到目标设备的 DSH |
| [guides/DSH_020_ADAPTATION.md](guides/DSH_020_ADAPTATION.md) | DSH 0.2.0 适配改动逐条记录（升级 DSH 前先读操作清单） |
| [guides/CONFIGURATION.md](guides/CONFIGURATION.md) | 配置字段与状态文件 |
| [guides/ADMIN_CHANNEL.md](guides/ADMIN_CHANNEL.md) | owner 管理通道：命令表、审批回复、管理员名单与能力位、`/perm` 权限条目下发、`/panic`、审计哈希链（改权限代码前必读） |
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
| [release/RELEASE_NOTES_v0.4.0.md](release/RELEASE_NOTES_v0.4.0.md) | 0.4.0：单预设与权限条目（只注入 `bridge` / 权限归执行体目录 / 能力档整层删除 / 会话档案 v4） |
| [release/RELEASE_NOTES_v0.3.1.md](release/RELEASE_NOTES_v0.3.1.md) | 0.3.1：提示词按需复用（平台话术与行为约束只发一次全文 / 分段取用 / 体量台账与告警阈值） |
| [release/RELEASE_NOTES_v0.3.0.md](release/RELEASE_NOTES_v0.3.0.md) | 0.3.0：平台分离与控制台重排（统一事件 / 工具面收敛 / 意图化产物 / 价目表 state 化） |
| [release/RELEASE_NOTES_v0.2.1.md](release/RELEASE_NOTES_v0.2.1.md) | 0.2.1：消息调度内核 + 配置资源统一（行为引擎、出厂副本、全量快照） |
| [release/RELEASE_NOTES_v0.2.0.md](release/RELEASE_NOTES_v0.2.0.md) | 0.2.0：平台解耦 / 平台统一 / 执行体通用化 |
| [release/RELEASE_NOTES_v0.1.0.md](release/RELEASE_NOTES_v0.1.0.md) | 本仓库首个发布基线的说明 |

`release/legacy/` 是上游 fork 时期的发布说明（v0.3.0 – v1.1.2），**只作存档**，版本号与本仓库无关。

---

## 四、归档（`archive/`）

| 位置 | 内容 |
| --- | --- |
| [archive/models/](archive/models/) | 早期配置与资源模型：`GLOBAL_CONFIG.md`（三层配置）、`RESOURCE_MODEL.md`（资源与权限）、`RUNTIME_PROFILE_MODEL.md`（运行方案 v3）——均以 PROFILES_MODEL 为准 |
| [archive/console/](archive/console/) | 控制台历史稿：`CONSOLE_UI.md`、`CONSOLE_COMPONENTS.md`、`CONSOLE_UI_REWORK.md`（已合并进 CONSOLE.md） |
| [archive/PROMPT_MIGRATION.md](archive/PROMPT_MIGRATION.md) | 2026-11-11 提示词逐段迁移记录 |

归档里早期能力归一与产物链的草案只作追溯，不再单列。

---

## 五、本地内部文档（`docs/_internal/`，不入库）

开发台账与阶段材料，保留在本机供追溯，不随仓库发布：

- 未完项与偏差台账：`STATUS.md`、`PARITY.md`、`PLAN_DEVIATIONS.md`、`EXTENSION_PLATFORM_DEVIATIONS.md`、`migration-report.md`
- 执行计划：`UNIFY_PLAN.md`、`PLUGIN_ROADMAP.md`
- 身份/权限/审批改造：`IDENTITY_APPROVAL_SPEC.md`（规格）、`IDENTITY_APPROVAL_TASKS.md`（A0–A4 任务清单）、`IDENTITY_APPROVAL_DEVIATIONS.md`（偏差记录）
- 消息可见性改造：`MEDIA_PIPELINE_SPEC.md`、`MEDIA_PIPELINE_TASKS.md`（M0–M5）、`MEDIA_PIPELINE_DEVIATIONS.md`
- 工作区与权限改造：`WORKSPACE_SPEC.md`、`WORKSPACE_TASKS.md`（W1–W5）、`WORKSPACE_DEVIATIONS.md`
- 解耦现状清单：`DECOUPLING_AUDIT.md`（逐条耦合点、位置、难度，是 PLATFORM_DECOUPLING.md 的输入）
- 人格与提示词快照：`prompts/2026-11-11/`

---

## 六、想找什么 → 去哪看

| 我想…… | 看这个 |
| --- | --- |
| 这一批改动要不要留兼容层 / 旧键怎么处理 / 要不要写迁移脚本 | [DEVELOPMENT_RULES.md](DEVELOPMENT_RULES.md) |
| 统一平台定义 / Agent 协议化 / 平台页重构（总纲） | [PLATFORM_UNIFICATION.md](PLATFORM_UNIFICATION.md) |
| 搞清楚「配置存在哪、三条轴各管什么」 | [PROFILES_MODEL.md](PROFILES_MODEL.md) |
| 加一个 Agent 平台 / 改产物链路 | [AGENT_PLATFORM_EVOLUTION.md](AGENT_PLATFORM_EVOLUTION.md) |
| 加上一个用户侧平台（微信、B 站…）/ 多平台并存 / 让插件接管连接 | [PLATFORM_DECOUPLING.md](PLATFORM_DECOUPLING.md)、[PLATFORM_UNIFICATION.md](PLATFORM_UNIFICATION.md) §六 |
| 决定「平台页 / 行为档案 / 会话详情」三类界面资产各去哪 | [PLATFORM_UNIFICATION.md](PLATFORM_UNIFICATION.md) §7.3 |
| 换 Agent 平台、配权限条目、开直通预设 | [EXECUTION_BODY_GENERALIZATION.md](EXECUTION_BODY_GENERALIZATION.md)、[PRESET_PERMISSION_MODEL.md](PRESET_PERMISSION_MODEL.md) §三 |
| 权限条目怎么定、直通开关是什么、为什么只注入一个预设 | [PRESET_PERMISSION_MODEL.md](PRESET_PERMISSION_MODEL.md) |
| 每轮唤醒的提示词太长 / token 花得冤 / 规则能不能只发一次 | [PROMPT_BUDGET.md](PROMPT_BUDGET.md) |
| 提示词怎么分块、怎么分类 / 哪里读哪个标签 / 插件的提示词怎么声明 | [PROMPT_STRUCTURE.md](PROMPT_STRUCTURE.md) |
| 提示词结构改造具体怎么写 / 按什么顺序做 / 做到哪一步了 | [PROMPT_STRUCTURE_SPEC.md](PROMPT_STRUCTURE_SPEC.md)、[PROMPT_STRUCTURE_PLAN.md](PROMPT_STRUCTURE_PLAN.md) |
| 入站正文怎么写、消息外的动作用什么词 | [PLATFORM_UNIFICATION.md](PLATFORM_UNIFICATION.md)、[PLATFORM_DECOUPLING.md](PLATFORM_DECOUPLING.md) |
| 模型能做什么 / 加一个动作 / 提示词里的动作清单为什么这么长 | [ACTION_MODEL.md](ACTION_MODEL.md) |
| 会话管理弹窗该怎么重排 / 价目表能不能自定义 / 模型与思考强度下拉为什么是灰的 | [CONSOLE.md](CONSOLE.md)、[CONSOLE_IA_REWORK.md](CONSOLE_IA_REWORK.md) |
| 在新设备上把桥接接进 DSH | [DSH_DEPLOYMENT.md](DSH_DEPLOYMENT.md)、[guides/DSH_SETUP.md](guides/DSH_SETUP.md) |
| 改控制台界面 / 加组件 / 跑 UI 回归 | [CONSOLE.md](CONSOLE.md)、[CONSOLE_FORMS.md](CONSOLE_FORMS.md)、[guides/CONSOLE-UI-TESTING.md](guides/CONSOLE-UI-TESTING.md) |
| 日志怎么看 / 为什么这条消息没回 / 加一个运维动作 | [OPS_SPEC.md](OPS_SPEC.md)、[OPS_TASKS.md](OPS_TASKS.md) |
| 把卡片页改成二级详情页 / 加页面子路由 / 左栏宽度 | [CONSOLE_IA_REWORK.md](CONSOLE_IA_REWORK.md) §3 |
| 让核心与全局配置不再认识具体 Agent 平台 | [CONSOLE_IA_REWORK.md](CONSOLE_IA_REWORK.md) §4 |
| 默认行为（平台 `platform.yml` 的 `behavior` 段 / 会话覆盖）现在从哪来 | [PROFILES_MODEL.md](PROFILES_MODEL.md) §3.2、[SESSION_UNIFICATION.md](SESSION_UNIFICATION.md) §5 |
| 改会话准入、注入预设开关、行为覆盖、人格 | [SESSION_SUBSYSTEM.md](SESSION_SUBSYSTEM.md)、[PERSONA_PROVIDER.md](PERSONA_PROVIDER.md) |
| 消息回得慢 / 被略过 / 调合批与唤醒预算 | [MESSAGE_PACING.md](MESSAGE_PACING.md)（准入部分见 [ADMISSION_MODEL.md](ADMISSION_MODEL.md)） |
| 群里像群友而不是客服 / 参与感、拟人感 / 出场形态太单一 | [PRESENCE_MODEL.md](PRESENCE_MODEL.md) |
| 想让 QQ 默认回到 social-v2 的手感（长在场 / 发言后观察 / 忙时让位） | [PRESENCE_V2_LIKE.md](PRESENCE_V2_LIKE.md) |
| 觉得在场感不如 v2 / 回合太碎 / 上下文重复注入 | [PRESENCE_CONTINUITY.md](PRESENCE_CONTINUITY.md) |
| 平台详情页该怎么分页 / 调度配置表单从哪来 / 某项配置该放哪页 | [PLATFORM_PAGES_SPEC.md](PLATFORM_PAGES_SPEC.md) |
| 觉得调度太绕 / 想减少机制与配置项 / 要让平台中立只提供机制 | [SCHEDULING_AUDIT.md](SCHEDULING_AUDIT.md) |
| 「触发器/关键词/引用开关去哪配了」/ 控制台为什么没有调度表单 | [SCHEDULING_CONFIG_AUDIT.md](SCHEDULING_CONFIG_AUDIT.md) |
| 要动手改调度 / 想知道每批做什么、怎么验收、偏离了怎么记 | [SCHEDULING_SPEC.md](SCHEDULING_SPEC.md) → [SCHEDULING_TASKS.md](SCHEDULING_TASKS.md) |
| 要动手改在场模型（热度、快照全文、引用开关、表情点单） | [PRESENCE_SPEC.md](PRESENCE_SPEC.md) → [PRESENCE_TASKS.md](PRESENCE_TASKS.md) |
| 回合什么时候算结束 / 模型怎么表态收尾 / `deferred` 怎么排下一次 | [SESSION_UNIFICATION.md](SESSION_UNIFICATION.md) §13、[MESSAGE_PACING.md](MESSAGE_PACING.md) §8 |
| 看唤醒 / 投递 / 回合的台账，或对账入站事件流 | [MESSAGE_PACING.md](MESSAGE_PACING.md) §10、`scripts/stat-turnlog.mjs`、`scripts/measure-message-link.mjs`、`scripts/inbox-parity.mjs` |
| 写 / 改插件 | [PLUGIN_KERNEL.md](PLUGIN_KERNEL.md) |
| 接 MCP、技能、外部扩展 | [EXTENSION_PLATFORM.md](EXTENSION_PLATFORM.md) |
| 动权限、鉴权、发布前安全检查 | [guides/ADMIN_CHANNEL.md](guides/ADMIN_CHANNEL.md)、[guides/SECURITY_BASELINE.md](guides/SECURITY_BASELINE.md) |
| 知道某个目录/脚本是干什么的 | [FOLDER_MAP.md](FOLDER_MAP.md) |
| 权限边界与安全承诺（对外） | [../RULES.md](../RULES.md) |
| 发版、打 tag、写 Release Notes | [release/PUBLISHING.md](release/PUBLISHING.md) |
