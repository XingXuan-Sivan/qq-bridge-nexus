# 仓库目录地图（FOLDER_MAP）

> 一句话说明每个顶层目录干什么、`scripts/` 里的命名约定是什么、哪些脚本像是过期的一次性产物。
> 本文**只描述现状**，不构成改动指令。文档索引见 [README.md](README.md)。
>
> 最后核对：2026-11-24（单预设与权限条目 / 配置三条轴与存储分层 / 平台解耦 B0–B8 / **平台统一 C1–C8** / **执行体通用化 P0–P6** / **控制台 IA 重构 B1–B4、配置 v3** / **预设单源化**（`render.yml` → `bridge.patch.yml`） / **消息链路 B0–B6**（`scheduling/` `inbox/` `turn/` `outbox/` `observability/`））。新增目录/脚本时请顺手补一行。

---

## 一、顶层布局

```
qq-bridge-nexus/             ← 仓库根 = 项目根（QQ ↔ DSH 桥接）
├── start.bat / restart.bat / control-center*.{bat,vbs,command}
├── package.json / config.example.json / plugins.example.json
├── README.md / RULES.md / CHANGELOG.md / NOTICE.md / LICENSE
└── <下列目录>
```

> 「发语音」独立工具 `voice-tool/` 与本仓库**平级**、不属于本仓库，发布后 clone 不会带上它（见第五节）。

仓库内部：

| 目录 | 作用 | 能不能删/动 |
| --- | --- | --- |
| `src/` | **桥接内核**：主程序、DSH 客户端、MCP server、黑话/表情/语音共享库，以及 `session/` `scheduling/` `inbox/` `turn/` `outbox/` `observability/` `runtime/` `config/` `platforms/` 等按职责拆出的模块（C2b 删掉 `runtime/adapters.mjs` 后，`runtime/` 只剩平台话术渲染 `prompt-compose.mjs`） | 不能动。`bridge.js` 是主程序（约 1.8 万行，仍待拆分）；`voice-core.js` 与 `snowluma-conn.js` 是**独立工具也在用的单一实现**（后者被仓库外 `voice-tool/` 按固定路径引用，**不得移动或改名**）。**目录里只应有 `.js` / `.mjs`**（新拆出的模块用 `.mjs`，老文件仍是 `.js`）：曾经的 `bridge.js.bak-*` 会污染全局搜索并看起来像 module，2026-09-20 已移出（见下） |
| `src/mcp/` | **两个 MCP server**：`bridge.mjs`——核心 server，server 名 `bridge`，工具 `web_search` / `web_fetch` / `media_inspect` / `media_read` / `media_save` / `ext_list` / `ext_describe` / `ext_call`；`platform.mjs`——平台 server，server 名 = 平台 id（如 `qq`），7 个核心动作组（`inbox_snapshot` / `say` / `turn_finish` / `get_member` / `memory` / `slang` / `admin`）+ 平台动作组（`poke` / `sticker`）+ 只读 `status` | 工具与分组来自 `src/actions/`，这里只做 MCP 包装；改完跑 `npm run test:mcp-servers`（两个 server 的 stdio 往返） |
| `src/platforms/` `src/config/` | **平台统一 C1/C2 新增**：`platforms/registry.mjs`——两侧平台的唯一注册表快照（用户侧 + Agent 侧同源，连同 `diagnostics`：有没有配置目录 / 有没有实现 / 能不能收 / 哪里不一致），`GET /api/platforms/registry` 只经它；`platforms/activate.mjs`——`platforms.active.*` 真的生效（按注册表切当前平台）；`platforms/adapter-registry.mjs`——插件**声明面**注册通道（`vars` / `configSchema` 从平台目录取，内核没有内置清单）；`config/platforms.mjs`——配置 v4（`transport` / `options` 分段、条目级 `enabled` / `transport` / `options`，没有任何默认行为字段、`configVersion` 只作写盘戳，读侧只校验形状不迁移） | 新增/切换平台不改这里：注册表读 `profiles/`，平台自己声明。改这里跑 `test-platform-registry` / `test-platform-config` / `test-platform-activate` / `test-platform-adapter-registry`；`verify:repo` 钉「全仓不得有第二份平台清单」 |
| `src/agent-side/` | **0.2.0 新增（平台解耦 B4 / B5）**：`runtime-registry.mjs`——Agent 平台注册表（中立、零平台名、同步、未注册即抛错）；`builtin.mjs`——**唯一**允许写具体平台目录的装配点（把 `profiles/agent-platforms/<id>/adapters/runtime.mjs` 的声明面与 `src/agent-side/adapters/<id>/` 的协议面拼成 `protocol` 再注册）；`port.mjs`——**C5 新增**：`AgentPort` 契约（中立动词 + 能力位闸门，未声明的调用抛 `capability_unsupported` 而不是 TypeError）与归一事件 kind 表；`agent-client.mjs`——**中立门面**，`bridge.js` / `self-test.js` / `launcher` 只从这里取 `AgentApiClient` / `createAgentPort` / `discoverLaunchToken` / `resolveAgentHome` / `resolveAgentBaseUrl` / `createAgentHealth`；`adapters/dsh/`——DSH 的 RPC 客户端、地址发现（`endpoint.mjs`）、探活（`health.mjs`）、**C5 新增** `AgentPort` 实现（`port.mjs`，唯一允许出现 `session/*` 等平台方法名的位置）；`adapters/acp/`——**C6 新增**的第二实现：`client.mjs`（stdio + NDJSON + JSON-RPC 双向分发）、`events.mjs`（归一事件映射）、`port.mjs`（`AgentPort` 实现）；`metadata.mjs`——控制台「Agent 平台」元数据（`agentPlatformMetadata`，走注册表而不经门面，平台未装载协议时也能列出清单与空态） | 新增 Agent 平台时只加 `src/agent-side/adapters/<id>/` 一行 import 到 `builtin.mjs`；内核不得直连 `adapters/`（`test-platform-adapters` 钉），也不得绕过 port 直接调平台 RPC（`bridge.js` / `self-test.js` 的 55 处调用面已全走 `AgentPort`，只剩端点切换 `api.setBaseUrl` 与事件流订阅 `api.events.*`，两条都由 `verify:repo` 钉），地址发现在**测试夹具**里必须离线桩掉（真实现会扫本机进程） |
| `src/user-side/` | **0.2.0 新增（平台解耦 B5 / B6）**：`runtime-registry.mjs`——**内置**用户平台注册表（与 Agent 侧同构：中立、同步、未注册即抛错）；`builtin.mjs`——唯一装配点（现只有 `adapters/qq`）；`user-platform.mjs`——中立门面（`buildSendCall` / `sendAction` / `previewSegments` / `describeBackend` / `readBackendInfo` / `supportsUserCapability` / `userPlatformLimits` / `transportRegistry` / `configureUserPlatformInbound` / `startUserPlatformInbound`，全转发函数以便运行期切平台）；`segments.mjs`——11 种中立消息段与 `degradeSegments`（能力降级唯一实现）；`outbound.mjs`——`sendAction`（先降级再选实现）；`transport.mjs`——**插件**平台注册表（带 owner、可批量注销、内置 id 冲突拒绝）；`event.mjs`——`validateUnifiedEvent`（补全 `platform`/`account`，防插件伪造）；`inbound.mjs`——`createInboundPipeline`（**收消息唯一入口**：`raw → 校验 → 准入 → 会话映射 → 唤醒`，四步顺序写死、永不抛错）与 `INBOUND_DROP`；`metadata.mjs`——控制台元数据的唯一拼装处（`userPlatformMetadata` / `userPlatformDescriptor` / `resolveSendTarget`，`/api/platforms/registry` 与 `/api/send/*` 都只经它，页面不再写死平台名）；`prompt.mjs`——平台提示词的读写与渲染；`sticker.mjs`——表情库的**中立门面**（`loadStickerStore` / `buildStickerContext` / `resolveStickerIntent` / `applyStickerNote` / `collectPolicyOf` / `describeLimits` 等全部转发给当前用户平台的 `sticker` 实现，缺实现直接抛错）；`adapters/qq/`——OneBot 动作名与参数构造（`onebot.mjs`）、入站订阅与报文翻译（`inbound.mjs`，平台 `connect()` 的来源）、报文映射（`segments.mjs`）、HTTP 发送与 426 提示（`transport.mjs`）、后端称呼（`qq-backend-label.js`，文件名与导出名是 0.1.x 公开契约，不得改名）、表情库（`sticker/library.mjs` 库与选图、`sticker/describe.mjs` 一键补说明、`sticker/index.mjs` 汇总）；`adapters/qq/sticker-collect.js`——收藏的 NapCat 细节（临时文件回退、按 md5 回查、写备注） | 新增用户平台（微信 / B 站等）时加 `src/user-side/adapters/<id>/` + `builtin.mjs` 一行；`bridge.js` 只经门面（`verify:repo` 与 `test-platform-adapters` 双向钉）；段类型/降级表只能改 `segments.mjs`，改后跑 `test-unified-segments` 与 `test-transport-plugin` |
| `src/actions/` | **动作模型**：`registry.mjs` 是声明表（`defineGroup` / `registerGroup` / `groupsOf` / `resolve` / `snapshot` / `reactionsOf`，7 个核心组 + 平台组），`groups/*.mjs` 放各组声明，`project.mjs` 是三个投影（`toolSpecs` 出 MCP 工具、`promptProjection` 出提示词注入、`consoleProjection` 出控制台快照），`execute.mjs` 是执行入口（`runDeclaredAction`）；原语词表在 `src/user-side/primitives.mjs`，平台侧的声明在 `src/user-side/adapters/<id>/primitives.mjs` 与 `actions.mjs` | 新增动作 = 在 `groups/` 加声明并在 `registry.mjs` 登记；改完跑 `scripts/test-actions-registry.mjs` 与 `scripts/test-primitives.mjs` |
| `src/social/` `src/admin/` `src/lib/` `src/bridge-extensions.js` | **v0.3.0 新增**：人物库与成员事件、owner 管理通道（`admins.mjs` 名单与能力位、`owner-commands.js` 命令解析、`approvals.js` 审批队列、`audit-log.js` 哈希链审计）、版本化 JSON 存储；`bridge.js` 只接线。**0.2.0 起容器词统一叫「会话」**：`conversation-events.js`（成员事件）/ `cross-conversation.js`（受控跨会话查询）/ `conversation-rules.js`（会话长期规则）/ `conversation-config.js`（`continuity.conversations` 与旧键 `groups` 的**唯一**双读处）；`people.json` 升到 v2（加载 v1 自动换键 + `pre-migrate-v1` 备份）。改名的只有容器词；OneBot 字段、`qq:group:` 文法、关系状态 `member\|left`、`notes[].scope` 的 `group:<id>` 一律不变（边界表见 `PLATFORM_DECOUPLING.md` §6.2） | 新功能的业务规则都在这里，配套离线测试 `scripts/test-continuity.mjs` / `test-admins.mjs` / `test-integration-v030.mjs` / `test-conversation-rules.mjs`（原 `test-group-rules.mjs`）；改 `people.json` 结构必须同时升 `version` 并写迁移函数，否则 `test-continuity` 的 v1→v2 回归会红 |
| `src/session/` | **P7 第三步 + 会话子系统**。`reset.mjs`——`/reset` 的完整清理序列（删挂账 → 清 30 项内存态 → 落盘 → 停 DSH → 归档 → 回执）；`access.mjs`——两态全局准入（每轴 `{mode,entries}`，白名单/黑名单唯一真相）；`directory.mjs`——会话档案目录；`store.mjs`——旧 `sessions.json` 的读写与「读失败/损坏后绝不回写」不变量（现在只用于迁移读取）；`ref.mjs`——会话引用（`{instance, sessionId}`）的形状归一，读磁盘的容错版（缺失返回 null，不抛）；`registry.mjs`——会话映射与策略指纹的唯一入口（`bindSession` 两格一起写、`unbind` 两格一起删、`isCurrent` 三条件；落盘即 `agentRef`，读侧 `get/ids/entries/raw` 仍产出裸 id，归属用 `ref/instanceOf`，老数据的空 `instance` 由 `normalizeAll()` 认领）；`policy.mjs`——策略指纹怎么拼（引擎与 preset，模型可选）+「当前会话」三条件判定；`bridge.js` 只留薄包装 | 四者都是「纯函数 + 注入依赖」，不读全局；新增按会话记账的缓存必须同步登记进 `reset.mjs` 的 deps，否则 `scripts/test-session-reset.mjs` 会红；准入规则改这里后跑 `scripts/test-session-access.mjs`；持久化语义改这里后跑 `scripts/test-session-store.mjs`；映射/指纹规则改这里后跑 `scripts/test-session-registry.mjs` 与 `scripts/test-session-policy.mjs`；**`state.sessions` 的直接读写只允许出现在这一层**，且 `sessions.get()` 返回的是裸 id（由 `verify:repo` 钉住） |
| `src/inbox/` | **消息链路 B4：入站事件流**。`index.mjs` 按会话落 `state/inbox/<platform>/<type>/<id>/events-YYYY-MM-DD.jsonl`：追加（显式 `seq` 防重放）、按天与按量轮转、超限把最老日文件折叠成 `digest`、`cursor.json` 双游标（`deliveredSeq` / `readThroughSeq`）、`listSince` / `advanceTo`；`inbox_snapshot` 的读口。影子双写期间 `st.unread` 仍是「回不回」的真相 | 改结构跑 `scripts/test-inbox.mjs` / `test-inbox-snapshot.mjs`；对账用 `node scripts/inbox-parity.mjs`；三档上限 `INBOX_MAX_EVENTS` / `INBOX_MAX_BYTES` / `INBOX_DAY_BYTES` 别绕过 |
| `src/turn/` | **消息链路 B3：回合契约**。`index.mjs` 管一轮的打开 / 触碰 / 收尾：收敛只靠 `turn_finish` 显式表态、`turn/end` 事件、或总时长上限（`TURN_MAX_MS`）；`deferred` 定时器与 `DEFERRED_MAX_MS`；回合台账在 `src/observability/turn-log.mjs` | 改契约跑 `scripts/test-turn-contract.mjs`；终端只管表态，发射许可仍由 `sendAllowed` 判 |
| `src/outbox/` | **消息链路 B6：出站分链**。`index.mjs` 两层链（每会话逻辑链 + 每平台物理闸 `PLATFORM_SEND_GAP_MS`）、内容驱动分条与拆句自动合并（`planOutboundMessages`）、媒体句柄化、失败回灌 `kind:'notice'`；`state/split-merges.jsonl` 记合并、`state/outbox-failures.jsonl` 记失败 | 改分条/合并跑 `scripts/test-outbox.mjs` / `test-outbox-say.mjs`；入口参数是调度段的 `delivery.*`，合批开关是 `trigger.events.backlog` |
| `src/scheduling/` | **消息链路 B1/B2：调度内核**。`dispatcher.mjs`——纯函数 `planDispatch`（暂停 → 静默 → 忙 → 未到期 deferred → 合批窗口 → 唤醒）；`policy.mjs`——`resolveSchedulingPolicy` / `tierOf` / `batchLimits`；`batching.mjs`——`batchDelayMs` / `tighterTier`；`pacing.mjs`——双桶令牌；`cursor.mjs`——未读三态 | 参数只在这里解析，别在 `bridge.js` 另写一份；语义见 `MESSAGE_PACING.md`；改完跑 `scripts/test-scheduling.mjs` / `test-dispatcher.mjs` |
| `src/observability/` | **消息链路 B5：回合台账**。`turn-log.mjs` 写 `state/turn-log.jsonl`（8 MB 轮转、超时行按 `timeout` 收尾）、`turn-archive.mjs` 写 `state/turn-archive.jsonl`（一回合一行，只记指标、不记正文）；`scheduling.jsonl` / `prompt-budget.jsonl` / `token-usage.jsonl` 仍由各自模块写 | 读口是 `scripts/stat-turnlog.mjs`；改行结构要同步它 |
| `src/runtime/prompt-texts/` | **消息链路 B6：提示词模板**。`turn.md` / `actions.md` / `outbox.md` / `continuity.md`（段内增量）+ `registry.mjs`（`{{act.*}}` / `{{tool.*}}` / `{{cap.*}}` 变量，未登记或未提供即抛错；`<!-- if:x -->` 条件段不可嵌套） | 启动时只读一次，改模板要重启；配套 `scripts/test-core-prompt-blocks.mjs` 与 `scripts/check-prompt-texts.mjs` |
| `src/upstream/` | **P7 第四步：上游适配**。`snowluma-health.mjs`——SnowLuma 接收链路健康度：区分「自报 good=false（[Hook] 收不到 QQ 数据）」与「长时间没有事件包（OneBot 服务/进程卡住）」两个故障面，边沿触发告警，`get_status` 兜底轮询；`dsh-probe.mjs`——DSH 探活 + 自动识别地址的节流重试（`dsh.baseUrl` 留空时 DSH 换随机端口要能重识别，但不能每 5 秒扫一次端口）；`snowluma-conn-update.mjs`——连接参数自愈的决策表（HTTP/WS 两个 token 各修哪个、发现到的端点该不该跟随、`followDiscoveredEndpoint=false` 时绝不写回 URL）；`bridge.js` 只喂事件、应用结果与写盘 | `scripts/test-upstream-snowluma-health.mjs`（10 条）、`test-upstream-dsh-probe.mjs`（8 条）、`test-upstream-conn-update.mjs`（8 条）；改健康判定同时要跑 `test-snowluma-upstream-health`（它在模块与 bridge 两侧断言「good 只能来自 get_status/心跳」） |
| `src/dsh-model.js` `src/quote-forward.js` `src/mode-handover.js` `src/scheduler/` `src/silence-schedule.js` `src/role-refresh.js` `src/web-image.js` `src/agent-token-guard.js` `src/prompt-blocks.js` `src/auto-compact.js` `src/default-roles.js` `src/backfill.js` `src/role-per-key.js` | **v1.0.2～v1.1.0 新增的独立模块**：控制台选模型、引用合并转发、切换不失忆（休眠与交接）、定时任务（time / schedule / engine / commands / notes）、定时静默、人格切换后重新读卡、管理员私聊搜图发图、令牌抄错恢复、不常变的大块只在变化时注入、长会话自动压缩、恢复默认人格、断线期间错过的消息补收、按会话设置人格卡；`bridge.js` 只接线 | 各配一个离线测试：`test-dsh-model` / `test-quote-forward` / `test-mode-handover` / `test-scheduler` / `test-silence-schedule` / `test-role-refresh` / `test-web-image` / `test-agent-token-guard` / `test-prompt-blocks` / `test-auto-compact` / `test-default-roles` / `test-backfill` / `test-role-per-key`，都在 `test:audit` 里 |
| `src/launcher/` `public/control-center/` `control-center.bat` `control-center-hidden.vbs` | **v0.4.0 控制中心**：托管桥接与 SnowLuma 子进程的本地网页（见 guides/CONTROL_CENTER.md） | 配套测试 `scripts/test-control-center.mjs` |
| `src/plugins/` | **v1.2.0 插件内核**：清单校验（`manifest.mjs`）、配置（`config.mjs`）、审计轮转（`audit.mjs`）、人格 provider 注册表（`persona.mjs`）、按权限收口的 host-api（`host-api.mjs`）与加载/分发（`kernel.mjs`）；`bridge.js` 只接三处钩子与两处人格注入点 | 设计见 `PLUGIN_KERNEL.md`；改这里必须跑 `scripts/test-plugin-kernel.mjs` |
| `src/skills/` | **技能清单（路线图 §9.2）**：`index.mjs` 只读扫描技能根目录（`SKILL.md` 前 600 字，认 `name` / `description`），产出「可用技能」注入块 `core-skills`——标题 1 行 + 最多 `skills.maxEntries` 行 + 溢出提示 1 行，全文由 AI 需要时自己读；同名技能按根顺序去重；扫描结果缓存 60s。`/api/extensions` 的技能列表与提示词注入同源 | `scripts/test-skills-index.mjs`（解析/去重/行数/字数预算/缓存）；改行数或预算后跑 `scripts/test-core-prompt-blocks.mjs` 的 `core-skills` 用例 |
| `src/extensions/` | **扩展平台后端（P1/P2）**：`catalog.mjs` 汇总内置/外部条目，`mcp-inventory.mjs` 真实 `tools/list`，`mcp-store.mjs`/`secrets.mjs` 外部 MCP 配置与秘密，`mcp-runtime.mjs` 连接/超时/日志，`hub.mjs` 汇总与调用（扩展授权看全局 `enabled`/`active`，没有档级过滤），`hub-token.mjs` 本机 Hub 凭据；对 DSH 暴露的 MCP server 在 `src/mcp/bridge.mjs`（`ext_list` / `ext_describe` / `ext_call` 三个工具） | 改目录/API 后跑 `test-extension-*` 与 `test-console-static/UI`；Hub 三工具只做外部 MCP + 技能 |
| `extensions/` | **数据型扩展目录**：外部 MCP 配置在 `extensions/mcp/<id>/server.json`；后续技能/市场源也落这里；秘密值不写这里，只存 `secret:<name>` 引用 | 用户配置，别手删；增删改走控制台，写入原子化、保留 createdAt |
| `src/persona-resolve.mjs` | **v1.2.0 人格三层解析**：会话覆盖（`current-role.json` 的 `byKey`）→ 外部 provider（soulkit）→ 全局本地卡；`off` 硬覆盖 provider，缺卡告警后继续往下 | 设计见 `PERSONA_PROVIDER.md`；配套 `scripts/test-persona-resolve.mjs` |
| `interface-platform/`（独立子程序：自己的 `package.json`、测试和 `state/`） | **接口平台**（M1）：统一接入实例/账号/事件/发送，QQ 经 SnowLuma / NapCat 连接器；OneBot v11 兼容入口供桥接过渡使用。本仓库只经 HTTP 接口与它通信（见它的 README.md、docs/CONTRACT.md、docs/MILESTONES.md） | 自带测试 `interface-platform/test/`；`scripts/test-platform.mjs` 一并跑（缺失即失败）；它的 `state/`（令牌、实例配置）不入库 |
| `scripts/` | 调试 / 测试 / 一次性运维脚本（见第二节命名约定） | 测试脚本不能删；`cleanup-*` / `fix-*` / `patch-*` / `diag-*` 多为历史遗留 |
| `profiles/` | **配置（三条轴取值与存储分层）的唯一存储**（2026-11-12 起；0.4.2 起只剩三个目录）：`platforms/<id>/`（`platform.yml` 声明 `conversationTypes` / `behavior` 段 / `prompt` 指针 / `actions` 段，另有 `mechanics.md`、`style.md`）、`agent-platforms/<id>/`（Agent 平台 + 工具目录 + 单份 `render.yml` + `adapters/`）、`schemas/`（`platform` / `agent-platform` / `behavior` 三份 JSON Schema）。模型见 `PROFILES_MODEL.md` §一 / §二 | 用户数据；改完跑 `npm run verify:artifacts` 与 `npm run scan:tool-names`（`scripts/check-profiles.mjs` 仍按已删的 `src/behaviors/` 校验，属代码侧待补项）；`<id>.yml` 与 `.defaults/<id>.yml` 成对就是内置（可重置、只能克隆）；旧目录 `config/behaviors`、`config/platform`、`dsh/agent-presets`、`dsh-bundles`、**`agent-platforms/dsh/agents/`**、以及 `behavior-engines/`、`behavior-types/`、`behaviors/` 不得再出现 |
| `profiles/agent-platforms/<id>/adapters/` | **P1：每个 Agent 平台的构建/安装适配器**。`build.mjs` 导出 `agentPlatform` + `planArtifacts({repoRoot})`（纯函数，返回 `{files:[{path,content}]}`）；`install.mjs` 导出 `agentPlatform` + `install(ctx)`（失败抛错，不 process.exit）；`runtime.mjs` 是声明面 + `AgentPort` 装配（能力位在这里声明）；`render.mjs` 是**渲染层**（`renderPresetRows` / `renderPresetMeta`：读该平台的 `render.yml`，把行表编译成插件行，构建与运行期共用）。现有两份：`dsh/` 是 `build` + `render` + `install` + `runtime`，`acp/`（C6）只有 `runtime.mjs`（协议面在 `src/agent-side/adapters/acp/`，没有产物要渲染） | 新增 Agent 平台 = 加一个目录 + 至少 `runtime.mjs`；要产物再加 `build` / `install`。改契约要同步 `scripts/agent-platform-adapters.mjs` 的校验与 `test-artifact-pipeline` |
| `artifacts/dsh/` | **DSH 的产物目录**（目录名 = agent 平台 id）：`qq-agent-presets`（`presets/*.patch.yml` 由 build 适配器**生成**，另带手写的 `qq-tool-restrict.mjs` 唯一权威实现 + `qq-approval-gate.mjs` + `protected-paths.mjs`）。preset 的权威源是 `profiles/agent-platforms/dsh/render.yml` 的行模板（单份 `bridge` 预设），`profiles/agent-platforms/dsh/adapters/build.mjs` 把行表编译成 `presets/bridge.patch.yml`（意图与渲染分开写，产物只是编译结果） | 生成的 patch 不要手改（`npm run verify:artifacts` 会红）；手写守卫可以直接改；改了要重装/重启 DSH |
| `plugins/` | 桥接运行时插件目录：每个插件一个子目录（`plugin.json` + 入口），内核在 `src/plugins/`；示例 `plugins/soulkit-persona`（人格 provider，默认加载、soulkit 不在线时回落 `roles/*.md`）。本机启停与参数在根目录 `plugins.json`（不入库，模板 `plugins.example.json`） | 内核设计见 `PLUGIN_KERNEL.md`；配套测试 `scripts/test-plugin-kernel.mjs`、`scripts/test-soulkit-persona.mjs` |
| `public/` | 浏览器静态资源：`console/`（桥接自带控制台）下分 `index.html`（骨架）、`css/`（设计令牌 `tokens.css` + 全局层 `base.css`/`layout.css`/`grid.css` + 工具类 `utilities.css`）、`components/<name>/`（组件与它的 `<name>.css` 同住）、`pages/<id>/`（页面自包含目录：`page.html` 片段 + `page.css` 私有样式 + `page.js` 页面模块，`init()` 由路由器调用）、`js/`（公用模块：`app.js` 装配 + `api/ui/router/timezone` + `registry.js` 平台注册表查询与中文标签表）、`img/favicon.svg`；另有 `control-center/`（v0.4.0 控制中心：`index.html` + `app.css` + `app.js`，见 `guides/CONTROL_CENTER.md`） | 页面/样式/逻辑分文件维护，静态资源由 `src/http/static.mjs` 统一守卫；新增或搬迁页面要同步 `scripts/console-source.mjs` 与 `scripts/test-console-static.mjs`；页面里不要再写内联 `style`，需要新的宽度/间距就加到 `utilities.css` |
| `roles/` | 人格卡（`小鲸鱼.md` / `傲娇助手.md` / `README.md`）：控制台「人格与角色」页可编辑，保存即生效（二代仿真里是下一次唤醒或选「立即」时生效） | 用户内容，别乱动 |
| `assets/` | 仓库用图片等资源（`deepseek娘.png`；`project-intro.mp4` 已改为 Release 附件、不入库）；`assets/default-roles/` 是默认人格的原版副本，控制台「恢复默认人格」从这里取 | 别加体积大的二进制；改了 `roles/` 下的默认人格要同步改 `assets/default-roles/` 里的同名文件 |
| `audio/` | **语音库**（用户的真实音频）。桥接的 AI 语音工具只能发这里的文件；独立 `voice-tool` 默认也指向这里 | **用户文件，绝不删除/移动** |
| `state/` | **运行时数据**（会话映射、模式、角色、黑话库、日志、锁、令牌）；消息链路的台账也在这里：`state/inbox/`（事件流）、`state/turn-log.jsonl`（回合）、`state/split-merges.jsonl`（分条合并）、`state/outbox-failures.jsonl`（出站失败）、`state/scheduling.jsonl`（唤醒/投递）、`state/prompt-budget.jsonl`（按块记账）、`state/turn-archive.jsonl`（回合行为指标）。`.gitignore` 排除；扩展平台的运行态在 `state/extensions/`（hub-token、secrets、logs） | **用户数据，绝不删除/移动** |
| `docs/` | 全部文档，按用途分子目录（见第三节） | 见第三节 |
| `node_modules/` `.npm-cache/` | 依赖与 npm 缓存 | 忽略 |
| `config.json` | 运行配置（真实配置**不入库**）；模板是 `config.example.json` | 值属于用户，别改 |

---

## 二、`scripts/` 命名约定

脚本共 237 个跟踪文件（231 个 `.mjs` + 5 个 JSON 基线 + 1 个 HTML 夹具，另有 `fixtures/` 目录）。按前缀区分用途：

| 前缀 / 形态 | 含义 | 归宿 |
| --- | --- | --- |
| `test-*.mjs` | **自动化测试**。其中被 `scripts/test-audit.mjs` 列进 `tests[]` 的那些会跑在 `npm run test:audit` 里（离线、不发真 QQ 消息、不用生产凭据） | 保留，改动需同步 test-audit 清单 |
| `test-dsh-*.mjs` | **需要活的 DSH**（不在 `test:audit` 里）：`test-dsh-auth.mjs`（鉴权链路）、`test-dsh-inbox-projection.mjs`（会话队列投影解析，离线）、`test-dsh-session-retire.mjs`（退役会话的端到端回归）、`test-dsh-v2-wait.mjs`（preset 工具面） | 保留（改 DSH 契约时必须跑） |
| `test-audit-*.mjs` | test-audit 的子模块（`test-audit-bridge` / `-protocol` / `-security` / `-setup` 及其 `-helpers`/`-guards`），被上一个直接运行 | 保留 |
| `test-console-ui.mjs` + `console-ui-*.json` / `console-ui-fixture.mjs` / `fixtures/` | 控制台**离线浏览器回归**与基线（`npm run test:console-ui` / `npm run preview:console`），说明见 [guides/CONSOLE-UI-TESTING.md](guides/CONSOLE-UI-TESTING.md) | 保留（基线只在后端契约真变时才重录） |
| `send-*.mjs` | 面向 SnowLuma/QQ 的**真发送**小工具（`send-voice.mjs` 走桥接；`send-test-group.mjs` 发测试群） | 保留，但注意会真的发消息 |
| `setup-*.mjs` | **安装/初始化**：`setup-dsh.mjs` 现在是**兼容薄壳**，转发到 `scripts/install-agent-platform.mjs dsh`（幂等） | 保留（旧文档/快捷方式仍在用） |
| `build-artifacts.mjs` + `install-agent-platform.mjs` + `agent-platform-adapters.mjs` | **产物链路调度层**（P1）：`agent-platform-adapters.mjs` 负责发现/校验 `profiles/agent-platforms/<id>/adapters/*.mjs`；`build-artifacts.mjs` 跑 `planArtifacts()` 并写盘（`--check` 只比对）；`install-agent-platform.mjs` **先 build 再 install**。三者**刻意不 import `src/`**（只依赖 Node 内置模块），离线夹具只需拷 `scripts/` 子集 + `profiles/` 整棵 | 保留；配套 `npm run build:artifacts` / `verify:artifacts` / `test:artifact-pipeline` |
| `build-agent-preset-patches.mjs` | **兼容薄壳**：re-export 旧 API（`buildPatches` / `patchFileFor` / `renderPatch`…），实现委托给 DSH build 适配器 | 保留（不改行为）；新代码直接用 `npm run build:artifacts` |
| `verify-*.mjs` | **一致性校验**，按判据性质分三层：`verify-adaptation.mjs`（`--layer repo` / `deploy` / `live`，`npm run verify:repo` / `verify:deploy` / `verify:live`，升级验收跑 `verify:adaptation` = all）、`verify-persona-config.mjs`（人格配置；拿不到 DSH 模块时降级为结构断言并打印原因） | 保留 |
| `stat-turnlog.mjs` / `measure-message-link.mjs` / `inbox-parity.mjs` | **消息链路运维读数**：`stat-turnlog.mjs` 读回合台账出分位；`measure-message-link.mjs` 汇总唤醒 / 投递 / 台账基线（产出 `state/message-link-baseline.json`）；`inbox-parity.mjs` 对账 `st.unread` 与事件流，有差异退出码 1 | 保留；口径见 `MESSAGE_PACING.md` §10 |
| `probe-*.mjs` | **探针**：用来问 DSH/SnowLuma「实际支持什么」（RPC 形状、工具清单、事件流、工作区、模型、协议帧）。鉴权统一走 `probe-auth.mjs` | 保留，按需重跑 |
| `probe-020-protocol.mjs` | 0.2.0 版探针：采样 `session/control` baseline、`session/projections`、`session/follow`、`$events`、`session/cancel` 的**原始帧结构** | 保留（`npm run probe:protocol`） |
| `scan-dsh-tool-names.mjs` + `dsh-tool-names.mjs` | **工具名对账**：从已安装的 DSH 包里抽真实工具名，与 QQ 守卫的 restrict 名单双向求差（防拼错假名静默失效 / 防新版本新增能力漏隐藏）。抽取实现只有 `dsh-tool-names.mjs` 一份，`test-preset-local-tools.mjs` 与 `scan-dsh-tool-names.mjs` 共用 | 保留（每次升级 DSH 后跑一次） |
| `dsh-package-source.mjs` | **宿主包访问的唯一入口**：目录后端 / `app.asar` 后端 / `DSH_TOOL_PACKAGES` 显式覆盖，对外只暴露 `listPackages` / `listFiles` / `readFile`。0.2.2 起 `@deepseek-ai/*` 内联进 `app.asar`，没有这层抽象，扫描与人格校验都会随宿主升级而断 | 保留 |
| `dsh-baseline.mjs` + `dsh-baseline.json` | **适配基线闸门**：把「验证过的宿主版本 ↔ 工具集」固化成可机械比对的资产。同一宿主版本下工具集漂移即红；宿主换版本时打印增删差异并提示复核（`npm run baseline:check` / `baseline:update`） | 保留（升级 DSH 后先 check 再 update） |
| `clean-selftest-tmp.mjs` | **测试卫生**：从源码里抽取 `os.tmpdir()` 前缀，清掉历次测试留在系统临时目录的夹具（`npm run clean:selftest`，加 `--dry-run` 只报告） | 保留 |
| `probe-snowluma-heartbeat.mjs` | 只读探针：连 SnowLuma 的 OneBot WS，等一个 `meta_event/heartbeat`，打印载荷里的 `status.online` / **`status.good`**。桥接的上游健康主信号就是这个字段——它存不存在、拼写对不对只能拿**真实运行时**验证（SDK 不校验 data 载荷，取错字段不会报错）。不发消息、不建会话 | 保留（`npm run probe:heartbeat`） |
| `voice-tool-locator.mjs` | 「发语音」独立工具（在仓库上一级 `../voice-tool/`）的位置解析 + 「它不在本仓库」时的统一跳过口径；支持 `QQ_BRIDGE_VOICE_TOOL_DIR` 覆盖 | 保留（被 6 个测试引用） |
| `audit-bridge-harness.mjs` | 虚拟网关 + 沙箱化的桥接行为审计脚手架（被 `test-audit-bridge.mjs` 使用） | 保留 |
| `harden-state-acl.mjs` | 收紧 `state/` 目录权限（Windows 上 `mode 0o600` 是空操作，必须动 ACL）。直接试 → 失败提权重试 → 仍失败则打印可复制命令；**任何路径都以 0 退出，绝不阻断启动**。被 `start.bat` 调用 | 保留（`start.bat` 依赖） |
| `diagnose-acl.mjs` | 只读盘点：列出仓库里所有被**切断 ACL 继承**的路径，分「有意收紧（`state/`、`config.json`）」与「非预期收紧」两类，并对后者打印恢复继承的命令。背景见 [guides/SECURITY_BASELINE.md](guides/SECURITY_BASELINE.md) §2.6：DSH 沙箱的写权限只靠继承下发能力 SID，切断继承 ⇒ 沙箱里写不进去。**必须在无沙箱终端跑**（沙箱禁止以管道 stdio 拉起 icacls） | 保留（`npm run diagnose:acl`） |
| `dsh-modules.mjs` | **兼容门面**：只 re-export `dsh-package-source.mjs` 的能力，给旧脚本过渡用；新代码直接 import `dsh-package-source.mjs` | 保留（不再扩展） |
| `check-onebot-status.mjs` | 手工排查：查 OneBot 连通性 | 保留（运维常用） |
| `patch-*.mjs` | **补丁**（含 `postinstall` 的 `patch-snowluma-sdk.mjs`：修 `@snowluma/sdk` 的 ESM 打包 bug） | `patch-snowluma-sdk.mjs` **必须保留**（postinstall 依赖）；其余见第四节 |
| `cleanup-*.mjs` | **清理一次性残留**（probe 会话/工作区、测试会话） | 见第四节 |
| `fix-*.mjs` | **一次性修复**（针对某次运行产生的脏数据） | 见第四节 |
| `diag-*.mjs` | **诊断**（如归档并清理日志） | 见第四节 |
| `debug-*.mjs` | **调试**（如白名单逻辑对照） | 见第四节 |
| `CONSOLE-UI-TESTING.md` | 已移到 [guides/CONSOLE-UI-TESTING.md](guides/CONSOLE-UI-TESTING.md) | — |

---

## 三、`docs/` 结构

```
docs/
├── README.md              # 文档索引（每篇一句话 + 现行/过时）  ← 先看这个
├── FOLDER_MAP.md          # 本文件
├── PROFILES_MODEL.md      # 配置模型：三条轴 + 存储分层 + 出厂副本与三道闸（现行权威）
├── ADMISSION_MODEL.md     # 准入：范围 / 许可 / 拒绝码
├── MESSAGE_PACING.md      # 调度内核：唤醒时机 / 合批 / 双桶预算 / 回合收尾（唯一真源）
├── SESSION_UNIFICATION.md # 会话模型：身份 / 行为 / 节奏 / 回合契约
├── PROMPT_BUDGET.md       # 提示词注入：按块记账 / 投递强度 / 可观测
├── MESSAGE_LINK_REWORK.md # 消息链路重构：总方案与批次 B0–B7
├── MESSAGE_LINK_SPEC.md   # 消息链路：规格（字段 / 端点 / 参数）
├── MESSAGE_LINK_TASKS.md  # 消息链路：执行台账
├── MESSAGE_LINK_BASELINE.md    # 消息链路：重构前基线
├── MESSAGE_LINK_PROMPT_DIFF.md # 消息链路：提示词差异对照
├── PLATFORM_UNIFICATION.md # 平台统一：统一注册表 / AgentPort / ACP / 控制台 IA / 配置 v2（唯一现行方案）
├── PLATFORM_DECOUPLING.md # 平台解耦（边界表）
├── EXECUTION_BODY_GENERALIZATION.md  # 执行体通用化
├── AGENT_PLATFORM_EVOLUTION.md  # Agent 平台适配层：P1/P3 现状 + P2 中立 IR 规划
├── SESSION_SUBSYSTEM.md   # 会话子系统
├── MEMORY_SUBSYSTEM.md    # 记忆子系统
├── MEDIA_IO_MODEL.md      # 媒体收发
├── INJECTION_PROFILE_CONFIG.md  # 注入块与提示词拼接
├── EXTENSION_PLATFORM.md  # 扩展平台方案
├── PLUGIN_KERNEL.md       # 插件内核
├── PERSONA_PROVIDER.md    # 人格三层解析
├── COMMAND_REGISTRY.md    # 命令注册表
├── HTTP_BOUNDARY.md       # HTTP 边界约定
├── CONSOLE.md             # 控制台结构、组件与门禁
├── CONSOLE_FORMS.md       # 表单系统规格
├── CONSOLE_FORM_LESSONS.md# 表单迁移踩坑
├── CONSOLE_IA_REWORK.md   # 控制台 IA 重构
├── OPS_SPEC.md            # 日志、读口与运维动作
├── OPS_TASKS.md           # 调试与运维改造任务清单
├── IDENTITY_PERMISSION_APPROVAL.md  # 身份 / 权限 / 审批
├── PERMISSION_BOUNDARY.md # 权限边界
├── PRESET_PERMISSION_MODEL.md  # 预设与权限模型
├── WORKSPACE_MODEL.md     # 工作区模型
├── DSH_DEPLOYMENT.md      # 从零部署
├── guides/                # 面向使用者/运维（见 README 索引）
├── release/               # PUBLISHING.md + 各版本 RELEASE_NOTES
│   └── legacy/            # 上游时期的发布说明（v0.3.0–v1.1.2，只作存档）
└── archive/               # 历史设计稿：models/ console/ capability/
```

**什么会进公开仓库**：`docs/` 下除 `docs/_internal/` 外全部入库。`docs/_internal/` 是开发台账、阶段计划、
实施报告与人格/提示词快照，被 `.gitignore` 整体排除，只在本机可见。

**文档规则**：根目录只留 `README.md` / `README.en.md` / `RULES.md` 与发布类 `CHANGELOG.md` / `NOTICE.md`；
其余进 `docs/` 并在 README 索引登记一行。新写的对外文档放 `docs/` 根或 `docs/guides/`；
要留在本地的台账放 `docs/_internal/`。

---

## 四、本地一次性脚本（入库状态已核实）

> 下面这批脚本被 `.gitignore` 归在「Local one-off dev/debug/patch scripts（machine-specific paths/IDs,
> or bound to artifacts of a single probe run under `state/`）」下，**从未入库**，仓库里也不存在同名文件；
> 本节只用于解释旧文档/旧提交里的引用。2026-11-14（C4 收尾）另外删掉了两个**曾入库**的一次性脚本：
> `scripts/probe-015.mjs`（见下）与 `scripts/migrate-prompt-layers.mjs`（输入目录 `dsh/agent-presets/` 已删除）。

| 脚本 | 像是过期的理由 |
| --- | --- |
| `scripts/cleanup-probe-sessions.mjs` | 清理某次 probe 在 DSH 里建的会话；probe 产物已不在（`state/` 下 `self-test*` 目录仍有余留），脚本本身是一次性的 |
| `scripts/cleanup-probe-workspaces.mjs` | 同上，清理 probe 建的工作区 |
| `scripts/cleanup-test-sessions.mjs` | 同上，清理自测会话 |
| `scripts/fix-probe-workspace-title.mjs` | 修某次 probe 工作区标题的脏数据；一次性 |
| `scripts/diag-archive.mjs` | 诊断 + 归档日志；日志归档已手动完成，属一次性运维 |
| `scripts/debug-whitelist.mjs` | 白名单逻辑对照调试；与 `test-audit-*` 的白名单用例重复 |
| `scripts/patch-qq-chat-v2-presleep.mjs` | 给 `qq-chat-v2` preset **打一次补丁**；目标内容现已驻在 `agent-platforms/dsh/render.yml` 的行模板里，旧目录 `dsh/agent-presets/` 已删除 —— 本地还留着也不要再跑 |
| `scripts/patch-qq-chat-v2-stickers.mjs` | 同上（表情包小节） |
| `scripts/patch-qq-chat-v2-collect-memory.mjs` | 同上（收藏 + 记忆小节） |
| `scripts/patch-web-mcp-timeout.mjs` | 给 DSH 的 web MCP 配置打超时补丁；属对**外部 DSH 安装**的一次性改动，重启/升级 DSH 后语义就变了 |
| `scripts/probe-015.mjs` | **v0.2.0 已删除**：针对 DSH **0.1.5** 的探针，结论早已被 verifier 取代，且它走的是 0.1.5 的点号协议路径。同一用途改由 `scripts/probe-020-protocol.mjs`（`npm run probe:protocol`）承担 | 已删除 |
| `scripts/probe-rpc-compat.mjs` / `probe-models.mjs` / `probe-workspace.mjs` / `probe-events.mjs` / `probe-tools.mjs` | 协议/能力探针：问完「DSH 现在长什么样」用处就小了。**v0.2.0 已修好**：它们的鉴权过去各自复制「从 guard 日志抓 launch token」，那条路在 DSH 0.1.7 起就死了（一律 401），现统一走 `probe-auth.mjs` 的离线铸造 Cookie；工作区也改到系统临时目录（`state/` 的 ACL 被收紧，沙箱里写不进去）。挂在 `npm run probe:*` 上，按需重跑 | 保留 |
| `scripts/test-onebot-connection.mjs` / `scripts/test-mcp-exec.mjs` / `scripts/test-mcp-servers-stdio.mjs` | **不在** `test-audit.mjs` 的离线清单里：前两个属手工排查脚本，第三个要起两个 server 走 stdio 往返（挂在 `npm run test:mcp-servers` 上）；功能上被 `check-onebot-status.mjs` / `test-audit-security-mcp.mjs` 覆盖 |

处理建议（**没有执行**，等确认）：确认无用后整批移到一个不影响 `npm run test:audit` 的位置
（例如 `scripts/legacy/`），或直接删除——它们都不在 `package.json` 脚本里，也没有被 `test-audit.mjs` 引用，
移动不会影响任何自动化回归。反过来，**下面这些千万别当"过期脚本"清掉**：

- `scripts/patch-snowluma-sdk.mjs`（`postinstall` 依赖，删了 `npm install` 就坏）
- `scripts/test-audit.mjs` 清单里的每一个（完整清单见该文件 `tests[]` 数组）
- `scripts/console-ui-*.json` / `console-ui-fixture.mjs` / `fixtures/`（控制台回归基线）
- `scripts/audit-bridge-harness.mjs`、`scripts/dsh-modules.mjs`（被测试/工具引用）

---

## 五、独立工具 `voice-tool/`（与本仓库平级，不随仓库发布）

| 路径 | 作用 |
| --- | --- |
| `voice-tool/voice-cli.mjs` | 命令行：交互菜单 / `send` / `list` / `check` / `remove` / `status` |
| `voice-tool/voice-gui.mjs` | 图形界面：只监听 127.0.0.1 的本地小服务 + 一次性令牌 + 浏览器 UI |
| `voice-tool/public/voice.html` | 图形界面前端（拖拽上传、试听、音量、发送、历史） |
| `voice-tool/发语音.cmd` | 命令行启动器（纯 ASCII，双击即用） |
| `voice-tool/config.json` | 工具自己的配置（**可选**）。本机显式把 `voice.voiceDir` 指向 `../qq-bridge/audio`，让已有音频继续可见 |
| `voice-tool/config.example.json` | 配置模板 |
| `voice-tool/state/` | 运行时：`voice-gui-url.txt`（当前界面地址 + 一次性令牌） |

共享内核**不复制**：工具经 `../qq-bridge/src/voice-core.js` 与 `../qq-bridge/src/snowluma-conn.js`
引同一份实现（qq-bridge 里的 `src/send-voice-lib.js` 也是转发这同一份）。
