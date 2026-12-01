# 消息链路重构：任务清单与偏差记录

> 配套：[MESSAGE_LINK_REWORK.md](./MESSAGE_LINK_REWORK.md)（设计 v0.3）、[MESSAGE_LINK_PROMPT_DIFF.md](./MESSAGE_LINK_PROMPT_DIFF.md)（提示词逐条对照）、[MESSAGE_LINK_SPEC.md](../spec/MESSAGE_LINK.md)（实现基线）。
> 本文只管两件事：**这一批做什么、什么算做完**；**实施时偏离了 spec 的每一处，都要先登记再合并**。

## 0. 使用规则

1. **一次只开一批**（除标注 ∥ 的并行项）。上一批的「退出门槛」没过，不开下一批。
2. **顺序即依赖**：批次号连续的依赖是设计好的，不要跳批。
3. **退出门槛必须跑命令**：写「已验证」不算，贴命令与输出摘要。
4. **偏差先登记后合并**：ID 形如 `DEV-B3-02`；`P0` 影响不变量、`P1` 影响指标、`P2` 仅实现细节。未登记的偏差在 review 时按缺陷处理。
5. 每批收尾补一行「批次小结」：日期、实际改的文件、门槛结果、遗留偏差 ID。

## 1. 批次总览

| 批次 | 主题 | 规模 | 依赖 | 退出门槛（摘要） |
|---|---|---|---|---|
| **B0** | 观测与台账（不改行为） | 小 | — | 四类台账新字段落盘；线上行为零变化 |
| **B1** | Inbox 内核（影子双写） | 中 | B0 | 影子期新旧两路「该不该唤醒」一致率 ≥ 99.5%，且旧路仍是唯一执行者 |
| **B2** | Dispatcher 切换 | 大 | B1 | 新 Dispatcher 接管唤醒；延迟 p90 达标；`overflow` 计数为 0 |
| **B3** | Turn 契约与删除等待 | 大 | B2 | `wait_for_messages` 调用 0；纯聊天回合 step p50 ≤ 2；终态缺失率 < 0.5% |
| **B4** | 工具面三件套 + 提示词模板化 | 大 | B3 | 模型侧只剩 5 个组；模板无 `op=`；prompt ≤ 4k 字符 |
| **B5** | 平台侧重划（改名 / lexicon / 三闸） | 中 | B4 | 平台侧 9775 → ≈3200；三道闸全绿；旧名 grep 为 0 |
| **B6** | Outbox 分链与媒介后台化 | 中 | B2 | 单会话慢发送不影响其它会话；媒体发送回合墙钟 < 5s |
| **B7** | 收尾：迁移、删除、文档、回放 | 小 | B3–B6 | 旧符号 grep 为 0；迁移脚本幂等；全量回放三项硬指标达标 |

## 2. 分批任务

### B0 · 观测与台账（不改行为）

**目标**：先能看见，再动手。本批只加字段与文件，不加任何分支。

- [x] 基线：`scripts/measure-message-link.mjs` + `docs/design/MESSAGE_LINK_BASELINE.md`（7 天窗口，改动前的数已固定）。
- [x] `state/turn-log.jsonl`：每次投递写一行 `{turnId,key,sessionId,reason,tier,startedAt,endedAt,terminal,via,steps,toolCalls,promptChars}`；`via: turn/end|lease|superseded`，`terminal: completed|failed|aborted|timeout|unknown`（显式终态与 `silent/deferred` 要到 B3 才有，见 DEV-001）。模块 `src/observability/turn-log.mjs`，测试 `scripts/test-turn-log.mjs`。
- [x] `scheduling.jsonl` 的 `deliver` 行补 `queuedBecause: busy|ambient-budget|null`、`queueMs`、`batchSize`（未排队时 `null/null/1`）。
- [x] `prompt-budget.jsonl` 改为按块记账：`{at,key,reason,sessionId,total,blocks:[{id,owner,slot,status,mode,chars}]}`，**旧字段同批删除**：读口（`/api/prompt-blocks` 的 `stats.budget` 与 `lastWake`）、控制台注入块页、`test-prompt-budget`、`test-prompt-blocks`、`measure-message-link` 全部一改到底。
- [x] `token-usage.jsonl` 的 `turn` 行补 `turnId`（与 `turn-log` 对齐；幂等键 `sessionId|turn|step|retry` 不变）。
- [x] 采样脚本 `scripts/stat-turnlog.mjs`：输出 via/终态分布、步数与工具次数的分位、时长分布、按原因分组（供 §11 验收复用）。

**交付物**：上述字段 + 一个统计脚本。**不改**任何唤醒/发送路径。
**退出**：连续 24h 有数据；`npm run verify:repo` 107 项通过；抽样对比改动前后 wake 次数与人读感无差异。

### B1 · Inbox 内核（影子双写）

**目标**：事件有独立真源，但**还没有人用它做决定**。

- [x] 新增 `src/inbox/index.mjs`（接口见 SPEC §4.1）：`append/listSince/digest/cursor/advanceTo/stats`；同步实现（见 DEV-004）。
- [x] 落盘 `state/inbox/<key>/events-<日期>.jsonl`（append-only、单日写满顺延 `-1/-2`、超 2000 条或 1 MiB 把最老的一天折成 `digests.jsonl` 里的一条 `kind:'digest'`）。
- [x] 入站路径**双写**：`appendSocialV2Message` 与 `appendSocialV2Poke` 在未读缓冲落库之后追加一条 Inbox 事件（沿用同一条 `seq`，重复追加直接丢弃）；写失败只记日志，不影响收消息。覆盖范围见 DEV-005。
- [x] 对账脚本 `scripts/inbox-parity.mjs`：逐会话比对「缓冲里的 seq 是否都在事件流里 / 末 seq 是否一致 / 正文前 20 字是否相符」，digest 覆盖的老消息不算漏写；有差异退出码 1。
- [ ] 平台适配层需要新增的唯一判定：`directed`（@ / 回复 bot / 私聊 / 点名）——只在本层算，核心不认平台编码。
- [x] 单元测试 `scripts/test-inbox.mjs`（7/7）：seq 单调与跨会话隔离、脏事件丢弃、`listSince` 钳位与 limit、游标不回退、折叠成 digest、按字节切文件、半行跳过、重启不回退。

**退出**：影子期 ≥ 24h，`inbox-parity` 一致率 ≥ 99.5%（差异逐条解释并登记）。

### B2 · Dispatcher 切换

**目标**：唤醒由 Dispatcher 统一决定；`overflow` 不再丢唤醒。

- [x] 新增 `src/scheduling/dispatcher.mjs`：`planDispatch()` 纯函数（输入会话快照 + 策略 + 批次，输出 `{action, tier, dueAt, reason, batch, queuedBecause, waitMs}`）+ `windowOf()`（唯一一份窗口算法，直接复用 `batchDelayMs`）。
- [x] 影子模式跑通了再切：`state/dispatcher-shadow.jsonl` 记「线上决定 / 内核计划 / 一致与否」；修掉两个把同一决定算成分歧的判据 bug（线上「等 1.2s 再叫」被记成 wake、比较时没把线上那侧完整传进去）；用 `/api/socialV2/dispatch-probe` 造 64 条合成样本，**64/64 一致**（direct 16/16、ambient 48/48）后切流量。
- [x] 切流量：`scheduleWakeV2` 的「何时叫」改为只问 `planDispatch`，旧的 `batchLimits + batchDelayMs` 内联算式、`noteDispatchShadow`/`comparePlan`/探测路由/两个影子脚本**同批删除**（不留开关、不留第二份窗口算法）。
- [x] 两级合批窗：`quiet` 与 `maxWait` 各自计时 —— `quietMs` 从批内最后一条入站算起（追加重置），`maxWaitMs` 从批首算起（绝对上限），谁先到听谁的；参数从 `policy.batching[tier].{quietMs,maxWaitMs}` 取（配置键 `directQuietMs` / `ambientQuietMs`），`adaptiveDebounce:false` 仍等价于等满上限。
- [x] 超容量改 digest 唤醒：挤出缓冲的那段不再只有「N 条没看到」——`overflowDigestV2()` 从事件流里取开头一行折成摘要塞进快照（预算先扣正文，摘要最多 800 字），并把「事件流里还剩几条、其余已无留底」如实写进快照；`pendingWakePlanV2` 的 `overflowed` 分支改为按摘要补一次唤醒（`action:'digest'`），不再默默跳过。
- [x] 快照分级：`buildWakeSnapshotV2(key, { tier })` 按档位给详略 —— `direct`（私聊 / @ / 引用 / 指名 / 托付）给全文，其余环境唤醒 `brief`：每条只留前 60 字 + 一行提示「本轮是环境唤醒，要全文用 `inbox_snapshot(since=…)` 读」；`wakeSnapshotBlock` 对 `brief` 快照显式标注，不去猜模型能不能看懂。
- [x] 唤醒原因语义化：新增 `semanticWakeReason(reason)`（`src/scheduling/policy.mjs`），提示词只写 `direct|followup|resume|ambient` 四种；平台与调度内部原因名只进台账。`probe` 不在其中——真正的主动试探在 `src/session/pace.mjs` 的 `probeAfterMs → silenceEnded`，走时钟档。
- [x] 19 条「延后 / 暂存 / 丢弃」分支收敛为两态：**排队**（进 `pendingWakeReasons` 有界队列，回合结束重放，台账写 `kind:'queue'` + `because:'busy'`）与**丢弃**（`noteWakeDropped(key, because)` 一律写 `kind:'drop'`，`because` 取 `disabled|paused|silenced|backfill-too-old|inbound:<INBOUND_DROP>`）。入站阶段的重复 / 空正文 / 未准入 / 映射失败统一由 `createInboundPipeline` 的 `onDrop` 一处记账，不再各写各的日志。
- [x] `followup` 语义到位：唤醒原因、函数名（`scheduleFollowupV2`/`cancelFollowupV2`）、状态字段（`followupTimer`）、配置键（`socialV2.autoFollowupMs`）全部改名，`reasonOf` 里那条恒等映射删掉；定时器与参数来源仍是 `pacing`。
- [x] 更新 `test-scheduling.mjs` / `test-silence-schedule.mjs` / `test-session-proactive.mjs` 里依赖 `pendingWakeBatch`、`pendingWakeReasons` 的断言（harness 现在也注入 `planDispatch`）。
- [x] 拆掉旧的唤醒决策分支（旧合批算式），**不保留开关**。
- [x] 测试 `test-dispatcher.mjs`（决策表逐条 7/7）+ `test-session-lifecycle.mjs` 9/9、`test-silence-schedule` 4/4、`test-scheduler` 7/7。

**退出**：延迟 direct p90 ≤ 5s / ambient p90 ≤ 60s；`overflow` 24h 计数 0；wake 次数不高于 B1 基线。

### B3 · Turn 契约与删除等待

**目标**：回合内不存在「挂着等消息」。这是用户第一诉求的正面解决。

- [x] 新增 `src/turn/index.mjs`：`open/touch/finish/settleByEvent/settle/sweep`；显式收尾 → `turn/end` → 45s 无工具活动 / 300s 总上限三级收敛。定时器由调用方注入，模块不碰全局时钟。
- [x] `deferred` 内核计时：`until:"quiet:300s"`（`parseUntil` 只认 `quiet:`/`after:` 加时长，超 10 分钟钳断）、`onEvent: any|directed`；到点按 `resume` 唤醒；被点名/@/引用时作废定时器。新增唤醒原因 `resume`（`WAKE_PRIORITY.resume = 35`）。
- [x] 删除 `POST /api/socialV2/wait`（180 行整段）、`activeWaits` 租约与 429 分支、`ACTIVE_WAIT_LEASE_MS`。
- [x] 删除 `preSleepWait*` 状态（默认值/解析/导出/清零共 35 行）、`preSleepWaitBlockedV2` 硬闸（mark-read 与 wake-config 两处 400）、`EXPLICIT_END_RE` 与 `hasExplicitEndV2`、`preSleepText` 生成、`replyText` 与 `core-reply-rhythm`/`core-pre-sleep` 两个块、`replyTimingV2`/`suggestQuietMsV2`。
- [x] 删除模型入口：`read_messages` 组里的 `wait_for_messages`、`conversation_state` 的 `mark_read`/`set_wake_config`；新增顶层动作 `turn_finish` → `POST /api/turn/finish`（无回合 409）。工具目录 37 → 35 项。
- [x] 迁移：`session-runtime.json` 的 `preSleepWait*` 字段停止读写（默认值、解析、导出、各处清零全部删除；旧行残留字段读入后被忽略，B7 统一清盘）。
- [x] 测试 `test-turn-contract.mjs`（9 例）与既有套件：`test-audit` 149/149、`verify:repo` 107/107；`test-reply-wait`/`test-dsh-v2-wait` 删除；`test-token-economy` 29/29、`test-qq-model-view` 8/8、`test-audit-security-mcp` 8/8。

**退出**：工具台账里 `wait_for_messages` 调用 0；回合墙钟 p50 ≤ 25s；`terminal` 缺失率 < 0.5%；无「会话繁忙」排队超过 2 次/天。

### B4a · 工具面三件套（已完成）

**目标**：模型侧只剩 `inbox_snapshot` / `say` / `turn_finish` 三个新入口 + 既有能力组。

- [x] `src/tools/actions.mjs` 引入 `ACTIONS` 注册表：`{key, aliases, group, op, params, summary, requires, returns, maxBlockMs, ops}`；`requires` 消费平台 `tools.yml` 的 23 个 flag，不新造能力位。
- [x] 新增三个组：`inbox_snapshot({since?,limit?})`、`say({messages[],replyTo?,mention?,media?,reactions?})`、`turn_finish({terminal,readThroughSeq,until?,onEvent?})`；旧组 `read_messages` / `send` / `conversation_state` 与 15 个 MCP op 一并删除（无别名桥）。
- [x] 新 HTTP 端点：`/api/inbox/snapshot`、`/api/outbox/say`（先回句柄、后台串行投递、失败进 `state/outbox-failures.jsonl`）、`/api/turn/finish`；旧的 `/api/socialV2/{send-burst,send-message,turn-finish}` 同批删除。
- [x] 宿主工具名改为 `qq_snapshot` / `qq_send` / `qq_finish`；flag 35 → 23。

**退出结果（2026-11-24）**：模型可见工具组 8 组；`test-audit` 151/151、`verify:repo` 107/107。

### B4b · 提示词模板化（已完成）

- [x] `src/runtime/prompt-texts/{turn,actions,outbox}.md` + `registry.mjs`（`KNOWN_VARIABLES` 9 个、`<!-- if:var -->` 条件段、缺变量与嵌套条件段直接抛；文件缺失进 `missing` 不崩，桥接要能带着坏模板启动）。
- [x] 动作清单由注册表生成（`actionsForPlatform({flags})`，按平台能力位裁剪），删掉 `wakeTaskTextFor` 的 12 分支话术与 `TURN_FINISH_HINT`，改为「原因数据（`reason/batch/directed`）+ 中性模板」；带点名的事实用独立一行，不写话术。
- [x] 提示词块表重构：新增 `core-turn`(action/90) / `core-actions`(action/95) / `core-outbox`(behavior/150)，删除 `core-wake-task` / `core-action` / `core-reminder`；提醒档案改为 `core-safety+core-role+core-identity+core-token+core-turn`。
- [x] 新增 `scripts/check-prompt-texts.mjs`（9 组断言，进 `test-audit`）；重采 `scripts/fixtures/wake-prompt-golden.json`；按新块表更新 `test-scheduling` / `test-audit-regressions` / `test-v2-initial-prompt` / `test-role-refresh` / `console-ui-fixture`。
- [x] 顺手清掉两处同类硬编码：后台控制端提醒、溢出调度说明（都改用变量）。
- [x] 删除 `joinWakeInstruction` 及其再导出（B4b 之后没有调用方，留着就是新旧并存）；〔跨会话〕纪律已由在场人物小节承担。

**实测（2026-11-24）**：私聊 atMention 唤醒 `chars=9272`（B4b 前 10099，另含 B3 删掉的两块）；新三块 `core-turn 227` / `core-actions 212` / `core-outbox 170`；reminder 档案 835 字（旧 `core-reminder` 277 字已消失）。

**退出**：模型可见工具组为 8 组（`inbox_snapshot` / `say` / `turn_finish` / `get_member` / `act` / `memory` / `slang` / `admin`），旧 `send` / `read_messages` / `conversation_state` 组消失；`grep -r "op=" src/runtime/prompt-texts` 为 0；稳态 prompt ≤ 4k；action 清单渲染无 `undefined`。

### B5 · 平台侧重划（改名 / lexicon / 三闸）

**目标**：核心不再说平台的话，平台不再教怎么用工具。

- [ ] `prompt.md` → `mechanics.md`（只剩 `resident` + `ondemand`，`boot` 段整段删除）；`prompt.default.md` 同步。
- [ ] `behavior.md` → `style.md`（删【等、回与沉睡前观察】整段）；`behavior.default.md` 同步。
- [ ] 新增 `lexicon.yml`（`endPhrases` 等），接上原本由 `EXPLICIT_END_RE` 承担的「结束语」判定。
- [ ] `platform.yml`：`prompt: {active: mechanics.md, default: mechanics.default.md}`、`behavior.prompt: style.md`、`behavior.deferred: {enabled, minQuietMs, maxQuietMs}`；删 `behavior.wait`。
- [ ] 代码侧改文件名常量：`src/user-side/prompt.mjs`、`src/platforms/index.mjs`（`promptFileOf` 默认值）、`src/runtime/prompt-compose.mjs`、控制台两个页面与 6 个脚本（清单见 SPEC 附录 B）。
- [ ] 三道闸进 `verify:repo`：归属 lint、空平台测试 `scripts/test-neutral-platform.mjs`、出厂副本一致性。
- [ ] 控制台「行为与提示词」页：字段组由 `wait` 改 `deferred`，文案去掉「三层 / boot」，复用现有表单与卡片组件，不新增样式。
- [ ] 重烤基准夹具 `scripts/fixtures/wake-prompt-golden.json`（块 id 与段名都变），并让 `test-prompt-golden.mjs` 覆盖全部 reason 分支。

**退出**：平台侧总字符 ≈3200（±10%）；三闸绿；`grep -r "prompt\.md\|behavior\.md" src public scripts profiles` 为 0（文档与 CHANGELOG 除外）。

### B6 · Outbox 分链与媒介后台化

**目标**：一条慢发送不再拖住所有人。

- [x] `src/outbox/index.mjs`：**每会话逻辑链**（`sessions: Map<key, promise>`，打字与分条延迟在这层等）+ **每平台物理链**（`platforms: Map<platform, promise>` + `nextSendAt`，只保证「本次开始 ≥ 上次开始 + `PLATFORM_SEND_GAP_MS=50`」）；全局 `sendChain` 及其 12 处挂载点、2 处 `sleep()` 插入点已删。
- [x] `say({media})` 立即返回 `handle`（实测 4ms），后台上传/发送；失败经 `noteOutboxFailure` 写 `state/outbox-failures.jsonl` **并**向入站流追加 `kind:'notice'`，下一回合 `inbox_snapshot` 可见（DEV-011 闭环）。
- [x] 内容驱动分条：换行=一条 → 超长按句末标点切（`splitLongText`）→ 条间 `gapBaseMs + 字数×gapPerCharMs + jitter`（QQ 30ms/字）夹在 `burstIntervalMs.min` 与 `maxGapMs` 之间；`typing` 分支接线但 QQ 适配器无该能力位（DEV-019）。
- [x] 拆句检测升级为自动合并：`planOutboundMessages` 三条可解释规则（前条以非终止标点结尾 / 后条以句末标点开头 / 前条停在连接词且后条短句收尾），`COMPLETE_SHORT` 白名单不合并；合并写 `state/split-merges.jsonl`，旧的两个软告警函数（`findSplitBoundaryWarning`/`findCjkSpaceWarning`）已删除。
- [x] `/api/media/send` 改 404，`src/mcp-media.js` 的 `media_send` 与 `AbortSignal.timeout(30000)` 删除；媒体一律经 `say({media})` 的句柄 + 后台链。

**退出**：媒体发送回合墙钟 < 5s；单会话慢发送对他会话延迟影响 < 200ms；出站失败率不升。

**实测**（harness 真路径，A 会话发 5MB 图）：`say→handle` 4ms；另一会话纯文本端到端 58ms → 93ms（增量 **35ms**）；`say→turn_finish` 返回 12ms、全部排空 176ms；事件循环最大卡顿 18ms。平台间隔从 300ms 改 50ms 前同测量增量是 552ms —— 所以 `sendDelayMs`（打字节奏）绝不能兼作平台限速。

### B7 · 收尾：迁移、删除、文档、回放

- [x] 迁移脚本 `scripts/migrate-message-link.mjs`（`--dry-run`/`--root`）：按 `loadSocialV2State()` 实际读取的白名单键删多余字段（本机实跑改动 0 个键）、删 `wakeConfig.triggers`、顶层只留 `paused`/`conversations`；改动前写 `<file>.bak-<ts>`，幂等（4 用例覆盖）。
- [x] 删除清单收尾（SPEC §9 全表逐条勾）：旧符号、旧路由、旧工具、旧文件名、旧测试断言。非豁免 grep 归零；保留项有据 —— `pendingWakeKeys`（唤醒租约）、`busyReasonV2`（诊断）、`markTurnOpen`（准入层 API，`src/session/admission.mjs:186`）、`replyText`（`src/bridge.js:1957-1972` 局部变量）。
- [x] 文档同步：`MESSAGE_PACING.md`（整篇重写为参数手册）、`PROFILES_MODEL.md`（文件名与 `deferred`）、`PROMPT_BUDGET.md`（按块记账）、`SESSION_UNIFICATION.md`、`FOLDER_MAP.md`、`docs/README.md` 索引、本三件套。剩余 10 份文档的旧文件名散点见 §4 跟踪项。
- [x] 全量回放：`scripts/measure-message-link.mjs --since 2026-11-23T12:00:00Z` 与 `scripts/stat-turnlog.mjs` 已跑（结果入 §4 进度行）；三项硬指标里「未展示消息」尚未达标（当日 overflow 936），由 B2 剩余项（digest 唤醒）承接。

**退出**：`npm run verify:repo` 全绿；旧符号 grep 0；回放三项硬指标达标；README 索引已收录本文与 SPEC。

### B8 · 回合内注入（B2 之后追加）

- [x] `injectMidTurnV2(key, reason, st)`：回合在跑且是「有人直接找它」（`DIRECT_WAKE_REASONS` 或 `keyword:`）时，把新消息合成一段 `midTurnInjection` 直接注进当前回合（`agentPort.prompt` 的 queue 模式由 DSH 拼进本回合），**不新开回合、不改回合台账**；成功时 `turns.touch` + 台账 `kind:'inject'`。
- [x] 排队原因照旧保留：注入是尽力而为，模型没接住时回合结束后的三态判定（`explicitAck` / `unreadStill` / `overflowed`）再兜一次，不丢消息。
- [x] 频次与体量：`MID_TURN_INJECT_GAP_MS = 3000`（连珠炮不刷屏）、`MID_TURN_MAX_LINES = 5`（再多让模型自己看快照）。
- [x] 文案住在 `src/runtime/prompt-texts/notices/core.mjs` 的 `midTurnInjection`：先说「不用重新开始」，再说「要不要回由你判断」，最后给消息。
- [x] 接线断言：`scripts/test-scheduling.mjs`「回合在跑时有人找它，消息直接注进这一轮」——注入一次、内容带上那条消息、`inject` 台账行 + 原有 `queue` 行都在。

**退出**：`test-scheduling` 全绿、`test-audit` 全绿；线上 `direct` 排队时长明显下降（观察 24 小时）。

## 3. 偏差记录

**格式**：一行一条，`ID | 批次 | 设计条款 | 计划做法 | 实际做法 | 原因 | 影响 | 处理 | 状态`。

| ID | 批次 | 设计条款 | 计划做法 | 实际做法 | 原因 | 影响 | 处理 | 状态 |
|---|---|---|---|---|---|---|---|---|
| DEV-001 | B0 | SPEC §3 Turn 行 | `{…,snapshotChars,outboxMs}`，`via: explicit\|turn/end\|timeout` | `{…,promptChars}`，`via: turn/end\|lease\|superseded`，`terminal: completed\|failed\|aborted\|timeout\|unknown` | B0 只有 DSH `turn/end` 一种终态信号；快照字符已含在 `promptChars` 里，`outboxMs` 要等 Outbox 存在 | 验收项「出站耗时」顺延到 B6；`terminal=unknown` 率从 B3 起才有解释力 | 字段在 B3 随显式终态补齐，B6 加 `outboxMs`；`stat-turnlog.mjs` 已按可扩展列输出 | 已处理 |
| DEV-002 | B0 | SPEC §3 唤醒行 | `blocks:[{id,status,chars}]` | `blocks:[{id,owner,slot,status,mode,chars}]` + 合成块 `core-snapshot` | 控制台要按 owner/slot 分组显示；`mode` 让「引用率」可观测；快照不是注册块但确实花钱 | 验收项「引用率」提前到 B0 可用；行体积增大（每行约 +200 字节） | 无需回调设计，SPEC §3 已同步 | 已处理 |
| DEV-003 | B0 | 任务清单 B0 条目 | `queuedBecause: busy\|budget\|batch\|none` | `queuedBecause: busy\|ambient-budget\|null`（另有 `batchSize` 单独记条数） | 「batch」不是排队原因而是结果；预算拒绝只有 ambient 桶会走到这条路径 | 归因口径比原计划少一档，`batchSize>1` 承担「合批」的观测 | 若 B2 出现新的排队点，再补枚举值并同步 `stat-turnlog` | 已处理 |
| DEV-004 | B1 | SPEC §4.1 | 六个接口都返回 `Promise` | 同步返回（`append` → seq / `listSince` → 对象） | 底下是本地 append-only 文件，异步只是把错误推后；影子双写跑在热路径上，同步写更容易保证「先落库再决定」 | 接口签名与 spec 不同；B2 若真要并发读，再包一层 async 即可，调用方不变 | SPEC §4.1 已加注「同步实现」 | 已处理 |
| DEV-005 | B1 | SPEC §3.1 | `kind` 覆盖 `message/edit/recall/reaction/presence/member/digest` | 影子期只写 `message` 与 `reaction`（拍一拍） | 撤回/编辑/入群这类事件现在根本没进未读缓冲，双写点没有对应物；它们要在 B3 从平台适配层直接进事件流 | 对账只覆盖消息类；`recall` 的语义（改写既有事件、不唤醒）仍待 B3 落地 | B3 开工前先补一条 DEV 说明「recall 需要事件流支持改写」 | 跟踪中 |
| DEV-006 | B2 | SPEC §4.2 | 预算判定在 Dispatcher 内（`queuedBecause:'budget'`） | 预算仍在投递口（`sendWakePromptV2`）扣，Dispatcher 只决定「现在叫还是等」 | token 只有真要开口时才知道该花哪个桶；两处都判会互相打架（调度放行、投递又拒），且「预算打空降级搭车」本来就要在投递失败时回填 | 调度内核里没有 budget 分支（也不会出现该排队原因） | 若 B6 把预算前移到调度，要同步删投递口的扣减与 `directOverflow` 记账 | 已处理 |
| DEV-007 | B2 | SPEC §4.2 两级窗口 | 两级合批窗（quiet 自适应 + 追加重置） | 窗口算法保持 `batchDelayMs` 现状（自适应 gap + maxWait 上限） | 换窗口公式会同时改变全部会话的手感，必须和「切流量」分开评估；本批先把决策权收拢，参数留给下一批单独验证 | 合批行为与切换前一致，便于用基线对比延迟/唤醒次数 | 下一批改 `policy.quietAdaptive` 时补跑基线对比 | 跟踪中 |
| DEV-008 | B3 | SPEC §5.3 三级收敛 | 回合结账时一并撤掉出站许可 | 只有显式收尾与 `turn/end` 撤许可；`inactivity`/`deadline` 超时只结算台账，不撤许可 | 台账超时说明「没动静」，不等于平台那一轮已经结束；此时撤许可会让模型下一次发言被拒（`发送已取消：本轮许可已失效`） | 超时后出站许可可能残留，直到平台 `turn-end` 或准入 TTL 到期 | 若出现「回合已收敛但会话仍显示占线」，先把 `releaseTurn` 前移到超时分支再评估误杀 | 已处理 |
| DEV-009 | B3 | SPEC §4.7 约束归属 | 收尾语义只在模型工具面暴露，HTTP 端点随之下线 | 保留 `POST /api/socialV2/mark-read` 与 `/api/socialV2/wake-config` 供控制台使用，模型已无法调用 | 控制台会话详情与 `test-token-economy`/`test-audit-regressions` 仍依赖这两个端点；它们已不是模型入口，不构成新旧并存 | 控制台接口面比模型面多两次调用 | 控制台「标记已读」改走 `turn-finish` 时一并删除 | 已处理 |
| DEV-010 | B3 | SPEC §4.8 提示词变量化 | 提示词模板不写死工具名与参数 | `TURN_FINISH_HINT` 与 `wakeTaskTextFor` 的 `idle` 分支仍直接写 `conversation_state（op=turn_finish）`、`mcp__web-search-safe__web_search` | 本批只做机制下线，模板系统（`src/runtime/prompt-texts/` + 注册表变量）在 B4 落地；此处先保证行为可用 | 换工具名要同时改这两处字符串 | B4 统一换 `{{act.*}}`/`{{tool.*}}`，并加 lint 断言 | 跟踪中 |
| DEV-011 | B4a | SPEC §5.4 出站结果事件 | `say` 的后台投递失败立刻作为事件回到入站流 | B4a 只写 `state/outbox-failures.jsonl`；回合在工具成功时就记 `replied`，失败不回灌，模型下一回合看不见 | 后台投递与回合结账解耦（回合不该等上传），但「说出去的话没发成」必须让模型知道；回灌要等 B6 的 outbox 结果事件通道 | 不影响 B4a 验收；B6 必须落地回灌，否则失败静默 | B6 落地前不得宣称「出站闭环」 | 已闭环（B6） |
| DEV-012 | B4a | §0 门槛必须跑命令 | `test-audit` 一次全绿 | 4 并发时 `test-audit-regressions`（及 `test-outbox-say` 的 `waitFor`）偶发超时，单独跑必过；已在基线 d6fd97a 的 worktree 复现同样抖动 | 两个套件都用真实定时器等上限，并发下 CPU 争抢会踩线 | 并发跑门槛存在假失败，不能拿它当「回归」判据 | 门槛一律 `AUDIT_JOBS=1` 串行跑；抖动本身留 B7 收尾前定位；另外同时跑两个 `test-audit` 会抢控制中心 3099 端口（实测 `test-control-center` 因此假失败，单独跑 23/23 通过） | 跟踪中 |
| DEV-013 | B4b | SPEC §6 提示词块表 | 入群唤醒保留行为口径 | `joinWakeInstruction` 与其再导出删除；`memberJoin:*` 唤醒只带事件事实与动作清单 | 12 分支话术下线后它没有调用方；〔跨会话〕纪律由在场人物小节承担，「不必每次欢迎」由「被叫醒不等于必须说话」覆盖 | 入群问候的具体口径暂时没有文字承载 | B5 由平台 `style.md` 承接「新面孔怎么开口」，核心不再现写 | 跟踪中 |
| DEV-014 | B5 | §7 三道闸「核心侧 `【` 为 0」 | 零基线硬门槛 | 核心侧中文 `【` 改用**冻结基线棘轮**：文件→块数写进 `scripts/check-text-ownership.mjs`，新文件或块数上涨即红，清掉后必须下调基线；平台侧与 `src/runtime/prompt-texts/**` 两组仍是零基线硬失败 | 核心侧 91 处属 REWORK §12.7 的 P2，不在 B5（P1）范围；若本批强行清零，风险与工作量远超平台侧重划 | 验收项「核心侧 `【` 为 0」改为「核心侧不新增，剩余数每次门禁可见」 | 已清零：81 处全部搬进 `src/runtime/prompt-texts/notices/{core,identity,social}.mjs`，基线表删除、改回零基线硬门槛 | 已闭环 |
| DEV-015 | B5 | REWORK §12 L2「结束语进 `lexicon.yml`」 | 建 `lexicon.yml` 存 `endPhrases` | 本次不建 `lexicon.yml`（`endPhrases` 唯一消费方 `hasExplicitEndV2` 已随 pre-sleep 在 B3 删除）；等第一个真实消费方出现再建 | 「结束语」概念已随回合契约消失：收尾由 `turn_finish` 表态，不需要正则猜语言 | 平台目录仍只有 `platform.yml` + 两份提示词 | 第一个需要词表的平台能力落地时建文件并补 lint | 已决定 |
| DEV-016 | B5 | §7 空平台测试「不含平台词」 | 整篇提示词都不出现群/私聊/QQ/戳/表情包 | 分两层：平台投递段必须为空且零平台词（硬失败）；整篇只硬禁 QQ/戳/表情包/工具名与参数语法/超长，核心侧残留的「群/私聊」用计数基线棘轮钉住、新增即红 | 核心 `safety-prompt.mjs`、`bridge.js` 的积极性提示、工具 schema 里的平台语义属 P2 债；工具清单由注册表生成，「群聊」这类词改不掉 | 验收项「不含平台词」改为「平台段零平台词 + 核心侧平台词不新增」 | 已清零：核心文案改为「会话里的人 / 会话来 / 不同会话类型」，测试改成零基线（只查 `群聊|群里|群友|群名片|私聊`，字面的「意群」不算平台词） | 已闭环 |



| DEV-017 | B5 | §7 平台参数参与行为 | `behavior.deferred` 改了立刻影响延迟上限 | 本批只做到「存 + 读 + 控制台可改」；`turn` 侧仍是全局 `DEFERRED_MAX_MS = 600_000`，`minQuietMs`/`maxQuietMs` 尚未按会话钳制 `turn_finish` 的 `until` | 钳制属于回合内核接线，B5 范围是平台侧重划，越界改会让批次的验证面混在一起 | 平台 yml 里改这两个数字暂时不生效，容易误以为生效 | B6 接线时把 `behaviorOf(key).deferred` 接到 `until` 钳制上，并补一条断言「改 yml 立即生效」 | 已闭环（B6） |
| DEV-018 | B5 | §7 唤醒总量 ≤ 4000 字 | 平台侧压完即达标 | 实测 5203 字：平台侧 2756（mechanics 715 + style 2041），剩余 2447 全是核心块（表情包 800、安全 374、动作 212、回合 227 等） | §7 的 4000 是总量目标，本批只负责平台侧；继续压核心属于 P2/P3（例如把表情包资源块移出 wake 预算） | 总量目标未达成，缺口 1203 字 | P3 收尾前决定是压核心块还是把 4000 改成「平台侧 ≤ 2800 + 核心按块管」 | 跟踪中 |
| DEV-019 | B6 | §4.4 分条「字数×速率 + 打字状态」 | `typing` 能力位生效 | `typing` 分支已接线（`typingOf`/`sendTyping`），但 QQ 适配器没有该能力位（`src/user-side/adapters/qq/index.mjs:53-56` 只声明 message 收发），所以 QQ 上永不走 typing，只有 `gapBaseMs + 字数×gapPerCharMs` 的节奏 | 平台能力位该由平台声明，核心不能假设某个 IM 有「正在输入」；QQ 私有协议里也没有可靠的 typing 通道 | 观感上少了一层「先敲字再发」的拟真 | 已闭环：钩子本身有 `test-outbox` 断言守着（声明 typing 时每条文本发之前先发一次、未声明时一次都不调）；QQ 不声明是平台事实，不欠代码 | 已闭环 |
| DEV-020 | B6 | §4.4 媒体发送不占回合 | 上传/读取全异步 | `normalizeOutboundSegments` 在 prepare 阶段 `readFileSync` 同步读整文件（5MB 卡顿 18–33ms，25MB 上限时百毫秒级）；base64 编码也在同一处同步完成 | 异步化要改 prepare 契约（segments → 先占位再填充），波及 `sendSegments`/`say` 的返回语义；本批只保证「不挡别人」 | 单次大媒体仍会让事件循环卡一下，但不再阻塞同平台其它会话（实测增量 35ms） | 已闭环：`normalizeOutboundSegments`/`prepareOutboundSegments` 改 async，读盘走 `fs/promises`（stat + readFile），多段并发读；`outbox` 的 `step.prepare` 本来就 await。base64 编码仍是同步 CPU（大媒体最后一段会卡几毫秒），没有再拆 | 已闭环 |
| DEV-021 | B6 | §4.4 每平台物理链 | 同平台串行 | 平台链只保证「开始时刻间隔 ≥ `PLATFORM_SEND_GAP_MS`」，**不等上一次调用返回**；因此同平台跨会话可能同时有两个真实调用在飞 | 串行「等返回」会让 5MB 上传把同平台所有会话一起堵住，等于把全局单链缩成平台单链；跨会话本来没有顺序承诺 | 若某平台 API 本身不支持并发，会出现限频/串号风险 | 平台声明「不支持并发发送」时该平台链改为等返回；当前没有平台这样声明 | 已决定 |
| DEV-022 | B3→B7 | §5.3 回合终态 | `turn/end` 即为合法结账，不应再追问 | 发现收尾提醒无限循环：`pumpMux` 在结账**前**捕获 `unsettledTurn`，`settleTurnV2` 结账时又清 `wakeConfigMissCount`，于是每轮都判「没交代去向」→ 投不带 wakeReason 的提醒 → 新回合 → 回到 `turn/end`。18:13–18:20 共 **440 个空回合**、300 个模型 step（占当日 21.6%）、cacheMiss 692,628 | 两个各自合理的设计叠在一起：提醒分支用结账前的快照判断，而结账函数顺手重置了提醒计数 | 空转烧 token，且每次都是完整模型调用 | B7 整体删除提醒机制（`buildWakeReminderPromptV2`、分支、`unsettledTurn`、`wakeConfigMissCount`、`maxWakeConfigReminders`、`reminder` profile 与金标变体），新增 `scripts/test-deleted-symbols.mjs` 守门 | 已闭环 |
| DEV-023 | B2 | §4.2 合批窗口 | 窗口参数来自 `resolveSchedulingPolicy()` | `windowOf` 读的是扁平 `policy.directBaseMs`，而真实返回是 `policy.batching.direct.{baseMs,maxWaitMs}` ⇒ 配置里改窗口**恒不生效**（永远 1200/3000），`test-dispatcher` 用扁平夹具测不出 | 策略对象在 B2 从扁平改成嵌套时漏改了消费方，夹具跟着写错形状，测试与实现一起错 | 平台调窗口的参数形同虚设，且没有任何观测能发现 | B7 修 `windowOf` 读 `policy.batching[tier]`；导出 `DEFAULT_POLICY` 供测试断言「未配置档位走默认」；`test-dispatcher` 夹具改嵌套形状 + 新增「配置 5000 → 窗口 5000」接线断言 | 已闭环 |
| DEV-024 | B2 | §4.2 决策输入 | Dispatcher 拿真实运行态 | 调用处写死 `state:{busy:false,silenced:false,deferred:null}` ⇒ busy 与 deferred 两个分支在生产路径是死代码；`queuedBecause:'batch'` 也从未落账（只有 `busy`/`ambient-budget` 两处埋点） | 先上影子再切流量时按最小改动接线，真实状态取值留在「下一步」却没人补 | 调度内核看起来接管了，实际只有「先别叫」两支在工作；排队归因缺一整类 | B7 改为现取 `isConversationBusyV2` / `socialV2.paused` / `theManualSilence()` / `st.deferredWake` / `st.lastIncomingAt`，并在 `plan.queuedBecause === 'batch'` 时补 `noteWakeQueued(key,'batch')` | 已闭环 |
| DEV-025 | B2→B7 | §4.2 判忙口径 | 「会话在跑」才判忙 | `isConversationBusyV2` 把「已排了合批定时器」也算忙；DEV-023 修好窗口后，第二条唤醒看到定时器就判忙 ⇒ 计划成 `defer/busy/waitMs:0` ⇒ 立刻兑现，合批形同不存在（`test-role-refresh` ⑤ 的「同一待发唤醒不排第二个」也因此变成「排了又立刻发」） | 判忙函数历史上有「定时器」这一项，早先窗口恒为 0，两者从未同时出现 | 合批在真实流量下失效，只是没人观测到（`queuedBecause` 也没埋点） | `isConversationBusyV2(key, st, { ignoreBatch })`：调度路径传 `ignoreBatch:true`；删掉函数内的提前判忙返回，改为 `planDispatch` 唯一决策，`queuedBecause==='busy'` 时才写暂存队列并返回；`test-scheduling` 新增接线断言「已有合批定时器时再来一条仍然要等窗口」 | 已闭环 |
| DEV-026 | B7 | §4.5 上下文/行为装载 | 行为装载完再挂冷场计时 | 冷场计时的挂载定时器写在 `main()` 开头，`socialV2` 还没初始化；中途的 `await` 让定时器先跑起来（`Cannot access 'socialV2' before initialization`），每次重启都少挂一轮冷场计时，只在日志留一行告警 | 挂载点是历史上「启动即挂」的写法，那时 state 初始化得更早 | 冷场主动开口（`wake.idle`）重启后不生效，直到行为变更触发 `rescheduleIdleTimers()` | 挂载挪到 `loadSocialV2State()` 之后（注释说明为什么不能放开头） | 已闭环 |

规则：

- 开工前发现 spec 本身不可实现 → 先记 `DEV-xx` 并停下讨论，**不要**边改边写。
- 只影响实现细节（命名、文件切分）且不改变不变量与指标 → `P2`，可自行决定，事后补记。
- 触及不变量（SPEC §2）或 §11 指标 → `P0/P1`，必须停下，等确认后再继续。
- 每条偏差都要写「影响」：不写「无」，写「验收项 X 改为 Y」或「指标 Z 预计下降 N%」。

## 4. 进度表

| 批次 | 状态 | 开始 | 完成 | 门槛结果 | 遗留偏差 |
|---|---|---|---|---|---|
| B0 | 字段已全部落盘，等 24h 观测窗口 | 2026-11-24 | | `verify:repo` 107/107；`test-turn-log` 5/5、`test-prompt-budget` 5/5、`test-prompt-blocks` 5/5、`test-session-lifecycle` 9/9、`test-token-usage` 全绿 | DEV-001/002/003 |
| B1 | 影子双写已上线，等 24h 对账窗口 | 2026-11-24 | | `test-inbox` 7/7；`test-session-lifecycle` 9/9；`test-unified-inbound` 17/17；入站相关套件全绿 | DEV-004/005 |
| B2 | 六项全部落地（digest 唤醒 / 快照分级 / 两级窗口 / 语义原因 / 排队与丢弃两态 / followup 改名） | 2026-11-25 | | `test-audit` 157/157、`verify:repo` 113/113；`test-scheduling` 全绿、`test-dispatcher` 8/8 | DEV-006/007 |
| B3 | 回合契约上线，等待面已删除 | 2026-11-24 | | `test-audit` 149/149、`verify:repo` 107/107；`wait_for_messages`/`preSleep`/`activeWaits`/`mark_read`/`set_wake_config` 在 `src/` 命中 0 | DEV-008/009/010 |
| B4a | 工具面已收敛为三件套 | 2026-11-24 | 2026-11-24 | `test-audit` 151/151、`verify:repo` 107/107、`node --check` 通过 | DEV-011/012 |
| B4b | 提示词模板化完成 | 2026-11-24 | 2026-11-24 | `test-audit` 152/152（串行）、`verify:repo` 107/107、`check-prompt-texts` 通过；实测 wake `chars=9272` | DEV-013 |
| B5 | 平台侧已重划：`mechanics.md` 715 字 / `style.md` 2041 字，平台侧 9775 → 2756 | 2026-11-24 | 2026-11-24 | `test-audit` 153/153、`verify:repo` 113/113、`check-text-ownership` 与 `test-neutral-platform` 通过；旧文件名与旧块 id 在 `src/**`、`public/console/**` 归零 | DEV-014/015/016/017/018 |
| B6 | 出站已分链：全局单链删除，媒体走句柄 + 后台链，失败回灌可见 | 2026-11-24 | 2026-11-24 | `test-audit` 157/157（B7 复跑）、`verify:repo` 113/11313；退出判据：媒体回合 176ms、跨会话增量 35ms | DEV-011/017 闭环；新增 DEV-019/020/021 |
| B7 | 收尾完成：迁移脚本幂等、旧符号清零、五份文档重写、回放已跑 | 2026-11-24 | 2026-11-24 | `test-audit` 157/157、`verify:repo` 113/113；非豁免 grep 0；回放：wait 0 次（改造前 7 天 1557 次）、step/turn p50 1 / p90 7（改造前 p50 5 / p90 15）、墙钟 p50 3.9s / p90 15.4s；未展示消息 936 未达标 → 转 B2 剩余项 | DEV-022/023/024 |
| P2 | 核心侧文案清零：81 处 `【` 与 6 处平台词全部搬进 `src/runtime/prompt-texts/notices/{core,identity,social}.mjs`，两道闸门改零基线 | 2026-11-25 | 2026-11-25 | `check-text-ownership` 核心 `【` 0；`test-neutral-platform` 核心平台词 0；`test-audit` 157/157、`verify:repo` 113/113 | DEV-014/016 闭环 |
| B8 | 回合内注入上线：有人直接找它时，消息注进正在跑的回合 | 2026-11-25 | 2026-11-25 | `test-scheduling` 全绿（新增注入断言）、`test-audit` 157/157、`verify:repo` 113/113 | 观察 `inject` 台账行与 `direct` 排队时长 |

## 5. 风险跟踪（跨批次）

| 风险 | 影响批次 | 观测手段 | 预案 |
|---|---|---|---|
| `turn/end` 事件丢失 | B3 | `turn-log` 的 `via=timeout` 占比 | > 5% 时把无活动超时从 45s 降到 25s，并查 DSH 事件流 |
| 模型不调 `turn_finish` | B3/B4 | `terminal=unknown` 率 | > 2% 时在快照动作清单里把 `turn_finish` 提到首行 |
| 平台侧压到 3200 后行为退化 | B5 | 平均回复字数、主动开话题率、分条数 | 回落 > 15% 时从 `style.md` 恢复具体段落，而不是加回机制说明 |
| 影子期与线上不一致 | B1/B2 | `inbox-parity` 差异清单 | 差异按「平台判定 / 合批时机 / 游标」三类归因，不放过任一未解释项 |
| 控制台改名漏改 | B5 | 页面 e2e 快照 + grep | 用 `test-console-static` 断言页面不出现旧文件名 |
