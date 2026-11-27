# SCHEDULING_TASKS — 分批实施计划与偏差记录

> 配套：[SCHEDULING_SPEC.md](SCHEDULING_SPEC.md)（机制与契约）。本文件只管「什么时候做什么、做完怎么算完成、偏离了怎么记」。
> 原则：**批次粗、验收硬、偏差留痕**。一个批次 = 一次可独立发布、可独立回滚的改动；批次内允许有多条子任务，但不再拆成「一个函数一批」。

## 0. 执行规则

1. **一次只开一个批次**。上一批的退出条件未全部满足，不开始下一批。
2. **每批开始时**：在 §3 偏差记录里补一行「批次启动」，写日期、目标、预期影响面。
3. **每批结束时**：跑完 §2 该批验收命令，把实际输出贴进偏差记录对应行；指标不达标不关闭批次，只能记偏差并降级或延期。
4. **偏离目标**（行为/手感/成本与 SPEC 不一致）→ 必须记 D1 并等用户确认；**实现手段不同但语义一致** → 记 D2，自行决定；**文档滞后** → 记 D3，批次内补齐。
5. 任何批次中途发现「SPEC 写错了」，先改 SPEC 再改代码，并在偏差记录里双向引用。

## 1. 批次总览

| 批次 | 名称 | 依赖 | 交付 | 预估 |
| --- | --- | --- | --- | --- |
| B1 | 配置面统一 + 两档预设 | 无 | 46 项 schema、preset 解析（social-v1/social-v2）、旧键同批删除、严格校验、`/api/scheduling/state` | 3–4 天 |
| B2 | 会话调度状态机 | B1 | `src/scheduling/engine.mjs` + 单定时器 + 回放工具（对照历史台账） | 5–7 天 |
| B3 | 在场与观察 | B2 | `observing`/`held`、注入式观察、`presence.jsonl` | 4–5 天 |
| B4 | 引导（steer）与忙时让路 | B2 | `steer.mjs`、busy 判定收紧、`steer` 台账 | 3–4 天 |
| B5 | 投递简化 | B1 | `delivery.gapMs`、引用开关、半句合并默认关 | 2–3 天 |
| B6 | 平台能力契约 | B1,B5 | `capabilities` 降级、最小平台 smoke | 3–4 天 |
| C | 迁移兼容层清理 | 无 | 删 `platforms.mjs` 旧形状解码、命令表 `migrated` 双路径、`legacyAccess`、旧准入迁移 | 1–2 天 |

**QQ 默认值切换**在 B3 完成后做一次（`preset: social-v2` 上线），B4 完成后补一次（steer 引导生效）。其余批次不改默认手感。

---

## 2. 批次详情

### B1 配置面统一 + 两档预设

**目标**：让「调参」这件事变得可预期——写错了会报错，切换档位能立刻看到生效值。

**范围**
- 新增 `src/scheduling/config.mjs`：46 项 schema、两档 preset 表（`social-v1` / `social-v2`）、resolve 顺序（内核 → preset → 平台 → 会话）。
- 改 `src/session/behavior.mjs`：`socialV2.wake.*` 并入同一 schema；`FIELD_TYPES`/`FIELD_LABELS` 同步；未知键报错（已是此行为，扩展到 wake 段）。
- 改 `profiles/platforms/qq/platform.yml`：加 `scheduling.preset: social-v2` 与 §5.1 的覆盖块。
- 新增 `/api/scheduling/state`（只读）。
- 旧键处置：按 SPEC §5.4 的表在同一个提交里改完代码、平台档案、控制台表单与文档（该表在 B1 关闭时删除）；不写迁移脚本、不留只读别名、代码与测试不保留旧键名。`src/config/platforms.mjs` 里读旧方案层（`runtime.defaultPlan` / `platforms.users.<id>.defaultPlan` / `snowluma.*` / `dsh.*` / `platform.*` 旧形状）的分支同批删除，遇到旧形状报错。

**进度（2026-11-26）**
- [x] `src/scheduling/config.mjs`：46 项 schema、两档预设、严格校验（未知键报错 + 最近邻）、越界 clamp 记 `problems`。
- [x] `src/platforms/index.mjs` `readPlatformScheduling()`：R1 派生（`tools.yml` 有 `risk: send` → social-v2，否则 social-v1）、按「目录+平台」缓存、解析失败沿用上一份有效值。
- [x] `src/scheduling/policy.mjs` 只做翻译与分类；`bridge.js` 的 `schedulingPolicyV2()` 改为按平台读，`autoFollowupMs` 配置项删除（改成 `FOLLOWUP_AFTER_SPEAK_MS` 常量）。
- [x] `profiles/platforms/qq/platform.yml` 加 `scheduling.preset: social-v2`。
- [x] 三个受影响的测试改到新 schema；新增 `scripts/test-scheduling-config.mjs`（16 项）。
- [x] 行为段 `send.*` / `suppress.*` 并入 `scheduling.*`（`delivery.*` / `pacing.cooldownMs` / `pacing.skipProbability` / `spin.*`），行为段只剩语感五项。
- [ ] 行为段 `wake.*` 并入 `scheduling.*`（留给 B2，与 wakeConfig 睡眠租约同批改，避免 `setWakeConfig` 半残）。
- [x] `/api/scheduling/state`（平台级：`preset` / 当前配置 / `problems` / 生效参数；会话级状态随 B2 的状态机一起加）。
- [x] `src/config/platforms.mjs` 的旧形状解码分支删除（改由只校验形状的 `resolveConfig(raw)`）。

**退出条件**
- [ ] 未配置任何 `scheduling.*` 的平台启动后，`/api/scheduling/state` 返回的 `preset` 符合 SPEC §6.1（无 `send` 能力 → `social-v1`，有 → `social-v2`）与完整生效值。
- [ ] 未知键（如 `scheduling.batch.quiteMs`）在启动与控制台保存时都报错；错误信息由 schema 生成（列出同段允许的键），不硬编码、也不认识任何旧键名。
- [ ] 两档 preset 切换后，生效值差异与 SPEC §5.2 表逐项一致（快照测试）；`social-v1` 的 `delivery.mode=forward`、`presence.observeMs=0`、`trigger.mode=everyMessage` 三项单独断言。
- [ ] 现有 `scripts/test-behavior.mjs`、`test-turn-contract.mjs` 全绿。

**验收**
```bash
node scripts/test-scheduling-config.mjs
node scripts/test-behavior.mjs
```

**回滚**：`git revert` 整批（B1 不改运行时行为，revert 后手感与今天一致）。

---

### B2 会话调度状态机

**目标**：把 5 只定时器 + 5 个待决槽换成一个显式状态机，且**行为等价**（不是「差不多」）。

**范围**
- 新增 `src/scheduling/scheduler.mjs`：状态定义、迁移表（SPEC §2.2）、单定时器、`inbound()/retry()/spoke()/finished()/forget()/suspend()/stateOf()`。
- 改 `src/bridge.js` 的 `scheduleWakeV2` → `scheduler.inbound()/retry()`；删除 `pendingWakeTimer`/`backlogTimer`/`ambientRetryTimer`/`followupTimer` 与 `deferredWakeTimer`（`sleepTimer` 是「模型主动睡」，等 `wakeConfig` 一起删）。
- 合并 `notePendingAmbientV2` / `noteBacklogArrivalV2` / `scheduleFollowupV2` 为一个入口：`scheduler.inbound(ambient)` 与 `scheduler.spoke()`（说完话进入 observing）。
- 新增 `scripts/replay-scheduling.mjs`：读 `state/scheduling.jsonl`，按会话重放时间线，核对「计划唤醒 → 开回合/被拒」闭合与延迟分布。
- 删除旧定时器路径，**不保留** `scheduling.engine` 开关，也不做「异常自动回旧路径」。

**进度（2026-11-26）**
- [x] `src/scheduling/scheduler.mjs`（七态 + 单定时器 + 状态轨迹）与 `scripts/test-scheduling-engine.mjs`（46 例）落地。
- [x] bridge 接线与旧定时器删除：`deliverWakeV2` 吃调度器预扣预算，五个外部入口收口到 `scheduleWakeV2`，`settleTurnV2` 走 `finished()`，沉默/定时/角色刷新三条直通语义写进 SPEC §9.6。
- [x] `scripts/replay-scheduling.mjs`（台账闭合核对，`--strict` 供 CI）。
- [x] 删除 `pendingWakeReasons` 暂存队列与 `replayPendingWakeReasonsV2`：忙时只由调度器决定排队/引导，投递侧只剩按会话的串行队列（`deliverPrompt`）。
- [x] **B2b 触发面与睡眠租约并入调度**（`behavior.wake.*` 13 键 + `wakeConfig` 触发器）。已完成 2026-11-26：
  1. `src/scheduling/config.mjs` 增 `trigger.events.{private,atMention,quote,nameMention,question,keyword,poke,anyMessage,backlog,silenceEnded,idle,probability,speakerIds,keywords}` 与 `wake.{infinite,sleepMs,noActionLimit}`；`checkValue` 补 `boolean / stringArray / idArray`；两档预设写真实值（v1：`anyMessage` + 0.1 概率；v2：mention 类全开、`anyMessage` 关）。
  2. `src/bridge.js` 的触发读取（`behaviorOf(key).wake.*`，约 10 处：`:4106`、`:5055` 的 `silenceEnded`，`:9485-9495` 的 `hasWake`，`:8277`/`:9110`/`:9186`/`:9194`/`:9332` 的状态回执）改读 `schedulingPolicyV2().trigger.events`。
  3. 删除 `behavior.wake` 组（`DEFAULT_BEHAVIOR`、`FIELD_TYPES`、`FIELD_LABELS`、`BEHAVIOR_GROUPS`）与 `platform.yml` 的 `behavior.wake`，`behavior.mjs` 从 5 组降到 4 组。
  4. `qq_set_wake_config` 降级为「睡眠租约」：只收 `sleepMinMs/sleepMaxMs/infinite`，不再改写触发器；`/api/socialV2/wake-config` 同步；`wakeOverrideFromTriggersV2` 删除；`wakeSafetyFor` 改判 `trigger.events` 是否至少有一项可触发。
  5. `wakeLine()` 的「当前唤醒条件」块改读 `trigger.events` + `wakeConfig.sleepUntil`；提示词不再暴露触发器可调。
  6. `sleepTimer` 交给 `wakeScheduler.sleep(key, { untilAt })`：睡眠成为状态机里的一枪（`suspended` + `sleepUntil`，分片复查），`setupSleepTimerV2` 只负责读 `wakeConfig.sleepUntil` 并转交，`sleepTimer` 字段删除。
  7. 退出条件：`rg 'behavior\.wake|wakeOverrideFromTriggers|sleepTimer|pendingWake'` 在 `src profiles scripts` 里为 0（测试构造的历史 state 除外）；`test-audit` 全绿；`test-scheduling-config` 覆盖 `trigger.events.*` 与 `wake.*` 的严格校验。
- [x] `behavior.wake.*` 并入 `scheduling.trigger.events`、`wakeConfig` 收缩为睡眠租约、`sleepTimer` 交给调度器（2026-11-26 完成，见第 6 条）。

**退出条件**
- [ ] `replay-scheduling --strict` 在 24h 真实台账上零未闭合。
- [ ] 同一会话任意时刻只有一个 timer（断言：`engine.timerCount() <= 1`）。
- [ ] 全部状态迁移都写 `statePath`，`turn_end` 台账可读出完整路径。
- [ ] 24h 观测 `scheduling.jsonl` 无 `error` / `timer_orphan` 行。

**验收**
```bash
node scripts/replay-scheduling.mjs --strict
node scripts/watch-message-link.mjs --json --hours 24
```

**回滚**：`git revert` 整批。

---

### B3 在场与观察（v2 手感）

**目标**：让「说完别走」成立。这是 QQ 观感与 v2 对齐的关键批次。

**范围**
- `engine` 增加 `observing` / `held` 状态；`presence.runMs/checkMs/maxExchanges/observeMs/waitMs` 接入（SPEC §3 M4/M5）。
- `inbox_snapshot` 增加 `op="wait"`：回合内等待新消息，有新事件立刻返回、到点返回空；等待期间每 15s `turns.touch`，不把回合判死。
- 删除 `scheduleFollowupV2`（「说完 30s 后新开回合回看」），改由模型 `wait` 或调度器 `held` 到期 `resume`。
- 改 `src/session/pace.mjs`：在场判定对所有非时钟 reason 生效（不再只 `backlog`）；`noteSpoken` 只要配置了窗口就记在场。
- 新增 `presence.jsonl`（每分钟每会话一行，`createCappedLogger`）。
- 改 `turn.md` 提示词：说明说完可以 `wait`；收尾仍是三选。变量见 SPEC §7。

**进度（2026-11-26）**
- [x] `wait` 动作：`inbox_snapshot(op="wait")`，入站事件落盘即叫醒、到点返回空、每 15s `turns.touch`。
- [x] `presence.jsonl` 每分钟每会话一行（`createCappedLogger`，状态/原因/到期时刻）。
- [x] `pace.mjs`：在场判定对所有非时钟 reason 生效；`noteSpoken` 有窗口就记在场。
- [x] `turn.md` 与 registry 加 `act.wait` / `presence.observeMs`，golden 重录。
- [x] watcher 读出覆盖率（`watch-message-link.mjs` 解析 `presence.jsonl`，输出 `presence.coverage` / `presence.continuousRatio`）。
- [ ] 真实群 24h 数据。

**P3 段式在场（2026-11-27）**
- [x] `scheduler` 段字段（`runId/runStartAt/runCapAt/runExchanges/runCheckAt/runCheckMs/runPending/runEndReason/lastLine`）+ `run_start`/`run_end` 台账事件。
- [x] 段内新消息立即投递：能注入就注入，注入不进去立刻开 `continuity` 回合（不吃合批、不扣唤醒预算）。
- [x] `checkMs` 静默回看：只有 `runPending > 0` 才开增量回合；没有就只记 `run_check{open:false}`。
- [x] `runMs` 硬顶与 `maxExchanges` 到点结账；`observeMs` 到点结账 `silent`；`finished()` 在段内直接续段。
- [x] 增量提示词 `src/runtime/prompt-texts/continuity.md`（上一句 + 这段时间的新消息 + 第几次交接），`registry.mjs` 登记 19 个变量。
- [x] `presence.jsonl` 与 `turn-log.jsonl` 记段字段；`replay-scheduling.mjs --runs` 统计段分布。
- [x] 单测：`test-scheduling-engine.mjs` 21 条（含 7 条段用例）、`test-turn-log.mjs` 5 条、提示词自检 `check-prompt-texts.mjs`。
- [ ] 真实群 24h 数据（与上面同一项）。

**P4 两页落地（2026-11-27）**
- [x] 触发面（`trigger.*`）与 `delivery.allowQuote` / `noQuoteInPrivate` 渲染到「行为表现」页第一张卡，存储仍在 `scheduling` 段（`pageOf(path)` 决定归属）。
- [x] 能力/事件门控：`atMention`→`at`、`quote` + 两个引用开关→`quote`、`poke`→平台 `events` 声明；能力空清单放行，事件无兜底。
- [x] 一次保存两包：`PUT /api/platforms/:id/behavior` 接受 `{values, scheduling}`，先整体校验再分别写盘，坏包整单拒绝、文件不动。
- [x] 平台自定义字段：`platform.yml` 的 `behaviorFields:` 声明 + `behavior.platform.<name>` 存储 + 扁平名 `platform.<name>` + 按声明里的 `group` 落进对应卡；声明坏只记问题。
- [x] 字段级门控 `FIELD_REQUIRES`：`sticker.*` 需 `sticker` 能力，渲染与保存读同一张表。
- [x] 单测：`test-platform-pages.mjs` 4 条、`test-behavior.mjs` 7 条、`test-scheduling-config.mjs` 九组与门控例。
- [ ] 真实平台接入一个新平台、声明一个自定义字段走通（留待 P5 一起看）。

**P5 v1 校准（2026-11-27）**
- [x] `social-v1` 预设逐键对照契约表：`trigger.mode everyMessage` / `batch {0,15000}` / `presence {runMs {900000,1800000}, checkMs {10000,30000}, maxExchanges 12, observeMs 0}` / `pacing {0.15, 0, {2000,8000}}` / `budget {0,0,0, 8, 60}` / `spin {360000,0.25,1800000}` / `delivery {forward, 0, {1000,3000}, 500, false, 8, 0.1}` / `turn {60000, deferred {true,60000,600000}}` / `steer.maxPerTurn 0` / `interrupt off`。
- [x] 段语义对齐 v1：`presence.observeMs = 0` 表示「段内不按静默结账」，段的寿命只由 `runMs`（15–30 分钟）与 `maxExchanges` 决定；`checkMs` 到点先看 `runPending`，没人就只记 `run_check{open:false}`。
- [x] `delivery.mode: forward` 链路核对：送达文案（`deliveryNotice('forward')` 说「直接转发、不要汇报」）与回合结束的自动转发分支（非 forward 只记内部输出）。
- [x] 校准观测口径：`replay-scheduling.mjs --calibration`（唤醒密度/h、段内回看次数与间隔、跳过率与拦截原因），节奏台账新增 `pace` 行（`action`/`code`/`reason`）才跳得出来。
- [x] 单测：`test-v1-calibration.mjs` 5 条（数值契约、段不按静默结账、回看不到人不开口、15% 跳过、forward 文案与分支）。
- [ ] 真实群跑一个 v1 窗口（建议 2–4 小时），用 `--calibration` 核对「段长 15–30 分钟、回看 10–30 秒、跳过约 15%」。

**v1 校准窗口怎么做（2026-11-27 记，待白天活跃时段执行）**
1. 记下切换时刻（ISO，含时区），例如 `$since = (Get-Date).ToString('o')`。
2. 控制台「平台详情 › 调度机制 › 预设」选 `social-v1` → 保存（等价于 `PUT /api/platforms/qq/scheduling`，body `{"preset":"social-v1"}`）。写的是 `platform.yml`，读侧按文件戳失效缓存，**切换即时生效、不用重启桥接**。
3. 跑 2–4 小时，挑群里有人说话的时段；期间不要手改别的调度键，否则「自定义」会把预设判定打掉。
4. 收窗：`node scripts/replay-scheduling.mjs --calibration --since <切换时刻>`（可加 `--until`）。看三行——`段：` 的时长 p50、`校准：` 的段内回看次数/间隔与跳过率、以及唤醒密度。
5. 判据：段长 p50 落在 15–30 分钟、回看间隔 p50 在 10–30 秒、跳过率接近 15%（样本 < 20 条时只作参考）；`endReason` 应以 `silent` 与 `runMs` 为主，`manual` 不该出现。
6. 切回 `social-v2` 再跑一次第 4 步确认回到新形态，然后把这组数写进本节。


**退出条件**
- [ ] 真实群 24h：在场覆盖率 ≥60%、连续参与率 ≥35%、每次发言条数 p50 ≥2、唤醒 4–6/h、引用 ≤40%。
- [ ] 回合 wall time p50 上升但 `turn.maxMs` 未触顶（<240s）。
- [ ] 每回合新输入 token ≤ 现状 110%（A4）。
- [x] `presence.jsonl` 能被 watcher 读出覆盖率（2026-11-26 冒烟：`--json --hours 6` 返回 `presence.samples` / `sessions` / `coverage` / `continuousRatio`）。

**验收**
```bash
node scripts/watch-message-link.mjs --json --hours 24
node scripts/replay-scheduling.mjs --runs
node scripts/test-scheduling-engine.mjs
node scripts/test-inbox-wait.mjs
```

**回滚**：`presence.runMs: [0,0]` + `presence.observeMs: 0`（回到「发言即收尾、不在场」的现状手感）。

---

### B4 引导与忙时让路（steer）

**目标**：修掉「agent 干活时群聊被卡住」——v2 的唯一硬伤。手段是**引导**（往在途回合插消息），不是强行 cancel。

**范围**
- `src/scheduling/steer.mjs`：插话决策（`maxPerTurn` / `gapMs` / `graceMs`），状态机只调用它。
- 复用现有通道：`agentPort.prompt(sessionId,{content})`（默认 `mode:'queue'` → DSH `next-step` 边界），direct 必走 steer + 台账 `kind='steer'`。
- 忙的判定改用「实际在途回合」：`turns.get(key)`，其余只用 90s 短租约兜幽灵回合（不再用 15min）。
- 回合结束时若还有没接住的消息：跳过合批窗口，立即开下一轮（`carried` → opening）。
- 提示词变量 `wake.steered`（有新消息在等）；`interrupt.mode: preempt` 为可选升级，默认关。

**进度（2026-11-26）**
- [x] `steer.mjs` + 状态机接线（`steerDecision`），引擎 11 条、`test-steer.mjs` 7 条通过。
- [x] 忙判定改 `turns.get(key)` + 90s 幽灵租约。
- [x] 收尾带 `carried` 立即开下一轮。
- [x] `wake.steered` 提示词变量（插过话时告诉模型「有人在等」，条数取自 `stateOf(key).steered`）。
- [ ] 实验钉住「60s 工具执行中 steer 送达」（用真实 DSH 会话跑一次，看下一个 step 是否引用该消息）。

**退出条件**
- [ ] 长任务（>60s）中 @ 机器人：≤5s 内 steer 送达；模型在下一个 step 能看到（**用实验钉住**：60s 工具中 steer，检查后续 `tool-call`/文本是否引用该消息）。
- [ ] `queueMs` p90 ≤5s（现状 345s）；`scheduling.jsonl kind='steer'` 有记录。
- [ ] 无 `cancel` 调用（`interrupt.mode=steer` 下）；不新增 turn terminal。
- [ ] steer 后无重复发送（`outbox` 幂等校验通过）。

**验收**
```bash
node scripts/test-steer.mjs
node scripts/watch-message-link.mjs --json --hours 24   # 看 steer 计数 / queueMs
```

**回滚**：`interrupt.mode: off`（回到「只排队 + 注入」）。

---

### B5 投递简化

**目标**：投递层从 11 个参数收到 5 个，且「引用 100%」这类问题不再可能悄悄发生。

**范围**
- 改 `src/outbox/index.mjs`：`gapBaseMs/gapPerCharMs/gapJitterMs/burstIntervalMs/longGap*/maxGapMs` → `gapMs{min,max}`；`allowQuote` → `delivery.allowQuote`（另加「私聊不引用」）；半句合并默认关（保留开关）。
- `platform.yml`：键名合并归 B1（`send.*` → `delivery.*`），本批只调 `delivery.gapMs` 与引用开关的默认值，不再改键名。
- 新增 golden 测试：同一段长文在不同 `maxMessageChars` 下切分不丢字、顺序不变。

**进度（2026-11-26）**
- [x] `gapMs{min,max}` / burst 上限删除（B1/B2 同批完成，本批复核未回潮）。
- [x] 半句合并默认关：新增 `delivery.mergeHalves`（默认 false），只有显式打开才走启发式合并。
- [x] 切分 golden：`test-outbox.mjs` 覆盖 12/30/80/500 四种上限，拼回原文、单条不超限。

**退出条件**
- [ ] 引用率落到 ≤40%（24h 观测）。
- [ ] 投递层参数 ≤5 个；`rg "send\.(gap|allowQuote|longGap)"` 为 0（B1 已并键，B5 复核不要回潮）。
- [ ] 长文切分 golden 通过；单条不超 `maxMessageChars`。
- [ ] 平台限速（`budget.sendPerMinute/sendPerHour`，P2 已从 `limits.send` 迁入调度段）行为不变。

**验收**
```bash
node scripts/test-outbound-quote.mjs
node scripts/test-outbound-split.mjs
```

**回滚**：`git revert` 整批。

---

### B6 平台能力契约

**目标**：新增平台只写 4 行 yml 就能跑，且不会因为缺能力而报错。

**范围**
- 平台档案 schema 增加 `capabilities: []`（可选）。
- 内核按 SPEC §6 表降级：无 `quote` 不引用、无 `sticker` 不发表情、无 `typing` 不打字、无 `forward` 走切分。
- 新增 `scripts/test-platform-minimal.mjs`：注册一个 mock 平台（只有 segments + conversationTypes），跑一遍 inbound → wake → 发言 → 投递 smoke。
- 校验：平台档案出现调度语义键（`scheduling.*` 之外）时启动报错。

**进度（2026-11-26）**
- [x] `platform.yml` 支持可选 `capabilities:`；`readPlatformScheduling()` 解析并随结果返回，`send` 也可由 `tools.yml` 的 `risk: send` 推出。
- [x] `scripts/test-platform-minimal.mjs`（7 条）：最小档案 → `social-v1` + `forward`；声明 send 工具/能力 → `social-v2` + `tool`；只有读工具不误判；显式 preset 优先；写错调度键不崩、带 `problems`。
- [x] QQ 档案声明 `[quote, sticker, at, forward, send]`。
- [x] 「缺 quote 时不带引用」「缺 sticker 时不请求表情」：`capabilityAllows()` 三态断言 + 档案声明回归（`test-platform-minimal.mjs` 第 8 条）。


**退出条件**
- [ ] mock 平台零调度配置跑通 smoke；默认 preset 符合 SPEC §6.1（R1 下 mock 无 `send` 工具 → `social-v1`，且 `delivery.mode` 为 `forward`，文本能真的发出去）。
- [ ] 补一个「声明了 `send` 工具」的 mock 变体，默认落到 `social-v2`。
- [x] 缺 `quote` 时引用开关被忽略且不报错；缺 `sticker` 时不请求表情。
- [ ] 平台档案写 `scheduling.trigger.mode` 之外的调度键被拒。
- [ ] QQ 平台加 `capabilities: [quote, sticker, typing, at, forward]` 后行为不变（回归）。

**验收**
```bash
node scripts/test-platform-minimal.mjs
node scripts/test-deleted-symbols.mjs
```

**回滚**：能力表为空 = 全部降级，不影响 QQ（QQ 显式声明）。

---

### C 批 迁移兼容层清理（已完成源码侧，2026-11-26）

> 用户已定范围：三处一起清。与 B1 不冲突，但**不要和 B1 同批**，以免一次提交同时改配置语义与兼容层。

**目标**：删掉三个子系统里「迁移早已跑完、只剩兼容层」的代码（[DEVELOPMENT_RULES.md](DEVELOPMENT_RULES.md) §1）。

**范围**
- `src/config/platforms.mjs`：**已完成（2026-11-26）**——`migrateConfigObject()`、`migrated` 标志、`runtime.defaultPlan` / `platforms.users.<id>.defaultPlan` 解码与 `notes` 全部删除，换成只校验形状的 `resolveConfig(raw)`；`loadConfig` 遇到旧形状直接报错。
- `src/commands/registry.mjs`：**已完成（2026-11-26）**——`migrated` 字段与 `migrated:false` 分支删除；`register()` 缺 handler 直接抛错，`dispatch()` 不再为「元数据条目」留回退。
- `src/session/access-migrate.mjs`、`src/session/directory.mjs`、`src/session/migrate.mjs`：**已完成（2026-11-26）**——`access-migrate.mjs` 删除（`summarizeAccessConfig` 移入 `access.mjs`）；`directory.mjs` 不再读写 `legacyAccess`，`normalizeDefaults()` 只认名单形状（旧三态字符串直接报错）；`migrate.mjs` 不再产出 `defaults` / `legacy` 报告，新档案一律落 `createAccessConfig('deny')`。
- `src/social/cross-conversation.js`：**已完成（2026-11-26）**——跨会话查询的两端判定从 `cfg.allow.groups` 改为 `resolveAccess('passive', key, state)`，与准入名单同一事实来源；调用处传 `{ state, platform }`。`config.json` 里已没有 `allow`，这条路径原先会永远 403。
- 文档：`docs/COMMAND_REGISTRY.md:39`、`docs/AGENT_PLATFORM_EVOLUTION.md:210` 的「迁移期保留旧链 / 先双读再删」改为一次性替换。

**前置校验（不满足就不动）**
- [x] `state/sessions/*.json` 与 `state/sessions/defaults.json` 里没有 `legacyAccess`（本机 `state/` 已核对）。
- [x] 命令表里没有 `migrated:false` 的条目（字段本身已删除）。
- [x] `config.json` 与 `profiles/**/*.yml` 里没有 `defaultPlan`、`snowluma.*`、`dsh.*`、`platform.*` 旧形状（配置侧已于 2026-11-26 改为只校验形状）。

**退出条件**
- [x] `rg "migrateConfigObject|legacyAccess|migrated: false|defaultPlan"` 在 `src/`、`profiles/`、`scripts/` 均为 0（2026-11-26 核对；`docs/` 仅历史记录保留字样）。
- [ ] 冷启动日志不出现「已退役 / 已迁移 / 自动回退 / legacy」（待真机重启时看一次日志）。
- [x] 全量 audit 通过（2026-11-26，`node --test scripts\test-audit.mjs` exit 0）；真机重启待做。

**验收**
```bash
node scripts/audit.mjs
node scripts/test-session-access.mjs
node scripts/test-session-directory.mjs
node scripts/test-commands.mjs
```

**回滚**：`git revert` 整批。

---

## 3. 偏差记录

### 3.1 规则

| 级别 | 含义 | 处置 | 谁批 |
| --- | --- | --- | --- |
| **D1** | 目标偏离：手感/成本/行为与 SPEC 或用户要求不一致 | 停，写清期望 vs 实际，给两个选项 | 用户 |
| **D2** | 实现差异：语义一致但手段不同（如换了数据结构） | 记录即可，批次内说明 | 自行 |
| **D3** | 文档滞后：代码已改、文档未跟 | 批次关闭前必须补齐 | 自行 |
| **D4** | 环境/数据缺口：缺数据、缺归档、缺权限导致无法验收 | 记录 + 降级验收口径 | 用户（若影响目标） |

### 3.2 记录表

| 编号 | 批次 | 日期 | 级别 | 期望 | 实际 | 原因 | 处置 | 状态 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| D-001 | 复核 | 2026-11-26 | D1 | 「S0+S7 纯配置即可 social-v2」 | 纯配置只能调节拍，无法复刻在场/观察 | 回合契约没有「留在场」概念 | 改为 B3 必须做在场+观察，social-v2 默认值在 B3 后上线 | 已修（AUDIT §9 已改口径） |
| D-002 | 复核 | 2026-11-26 | D4 | 用 v2 生产期 token 台账做成本基线 | 本机无 v2 台账/归档 | v2 从未落 `state/token-usage.jsonl`，会话未归档 | 成本口径改为「nexus 自身前后对比 + 结构推算」，文档标注 absent | 待用户确认 |
| D-003 | 复核 | 2026-11-26 | D2 | 打断用「cancel + 重开」 | 改为 steer：往在途回合插消息（`next-step`），不 cancel | 用户裁决：用 agent 的引导机制，副作用最小 | SPEC M6 改为 steer；preempt 降级为 `interrupt.mode` 可选 | 已定（用户裁决） |
| D-005 | 复核 | 2026-11-26 | D2 | `turn.maxMs` 300s | 改为 600s | 用户要求「参考 v2」：v2 单次 wait 300s、最多两次 | SPEC §5.2 social-v2 取 600000 | 已定 |
| D-006 | 复核 | 2026-11-26 | D4 | steer 在工具调用中途是否真能送达 | **未实测**；依据是 DSH inbox 的 `next-step` 投影 + 现有 inject 23 次成功 | 无 DSH 内部文档可查 | B4 第一条退出条件就是实验钉住，未通过则退化为「回合结束立即重开」 | 待验证 |
| D-004 | 复核 | 2026-11-26 | D1 | 唤醒次数 ≤12/h 即接近 v2 | 实测 9.47/h 仍显冷淡 | 观感取决于在场时长而非次数 | 新增「在场覆盖率」「连续参与率」两个验收指标 | 已修（SPEC §0.3） |
| D-007 | 复核 | 2026-11-26 | D2 | 配置面 20 项 | 增至 24 项（B2b 后 41 项，含 B5 的 mergeHalves）：`trigger.ambientProbability`、`pacing.skipProbability`、`pacing.cooldownMs`、`spin.{afterMs,probability,cooldownMs}` | 一代的「选择性沉默 0.15」与「冷场试探 6min/25%」在 20 项里无处表达，照抄会失真 | SPEC §5 与 §5.2 同步；B1 schema 按 24 项做 | 已定 |
| D-008 | 实施 | 2026-11-26 | D1 | B1 只换配置面 | 三项立即生效（`trigger.*`/`batch.*`/`budget.wakesPerHour`），其余只进 schema；`batching.direct` 固定 0/0；heat 的窗口与阈值变常量 | 直接套 SPEC §5.2 目标值会在没有 hold/observe 时改变群聊节拍；`direct` 攒批只会让「在吗」变「人呢」 | SPEC §5.5 写清边界；`heat.*` 三键从 schema 移除，只留 `budget.wakesPerHour` | 已定（B1 落地） |
| D-009 | 实施 | 2026-11-26 | D2 | `behavior.pacing.*` 四项迁入 `scheduling.*` | B1 不迁，仍由 `src/session/pace.mjs` 读行为段 | 在场窗口要被 B3 的 observing 取代，提前搬会变成同一概念两处生效 | B3 一次性迁移，迁完删除行为段四键 | 已定（延后到 B3） |
| D-010 | 实施 | 2026-11-26 | D2 | 行为段 `send.*` / `suppress.*` 原样搬运 | 两处语义收紧：引用拆成 `delivery.allowQuote`（能否带）与 `delivery.noQuoteInPrivate`（私聊带不带，默认不带）；`burstMaxMessages`「一次最多 8 条」硬上限取消 | 30 小时 19 条发言引用 19 次（ratio 1.0），其中私聊 97/149——一对一不缺「在回哪句」；条数上限应由账号级 `budget.send*` 兜底，平台不重复设限 | SPEC §5.4/§5.5 记录；回归断言在 `test-outbox-say.mjs`（`allowQuote: false` → 不带引用且回 `disabled`）与 `test-outbox.mjs`（gapMs 区间） | 已定（B1b 落地） |
| D-011 | 实施 | 2026-11-26 | D2 | P1c 按 SPEC §5.2 把行为段旧键一次删净，行为保持不变 | 四处映射落地：`pacing.replyDelayMs` → 调度段同名键；`pacing.presenceWindowMs` 直接删（qq 出厂 `{0,0}`，在场改由 P3 段式 `presence.*` 表达）；`idleAfterMs/idleEveryMs` → `spin.afterMs/spin.cooldownMs`（`trigger.events.idle` 仍 false）；`delivery.merge` → `trigger.events.backlog`。**一处行为差**：冷场试探去重窗口 360000 → `spin.cooldownMs` 5400000 | spec 已定「probeAfterMs 合并进 spin.cooldownMs」，两个键在说同一件事；qq 原值 6 分钟、v2 预设 90 分钟，按预设走 | 记入 P5 校准清单（v1/v2 实跑时观察冷场试探是否过稀，必要时调 `spin.cooldownMs`）；`rg 'presenceWindowMs\|probeAfterMs\|idleAfterMs\|idleEveryMs\|forwardFinal' src profiles` = 0 | 已定 |
| D-012 | 实施 | 2026-11-26 | D2 | `budget.sendPerMinute/sendPerHour`（原 `limits.send`）随 P1 一起迁进调度段 | 推迟到 P2：账号级限速仍读 `config.limits.send`（`config.json` 10/140），控制台 `POST /api/config/send-limit` 也仍写它 | 现在切会让配置页的「发言上限」变成摆设（调度页 P2 才建，届时才有地方改新键）；SPEC 的 P1 退出判据也不含这两项 | P2 建调度页时一并切换并保留 send-limit 兼容或改指向 | 已闭环（P2，见 D-014） |
| D-013 | 实施 | 2026-11-27 | D2 | P2 按 SPEC §1 把平台详情页拆成四页，能力页并入概览 | 能力页**暂时仍单独一页**（`TABS_COMMON` 保留 `capabilities`），用户平台加「调度机制」「行为表现」两页 | 能力清单目前由注册表下发、结构独立；并进概览要先重排概览的诊断卡，和「先让配置面可用」不是一件事 | 记入待办（概览重排时再并）；`scripts/test-console-static.mjs` 与 `test-console-ui.mjs` 按五页断言 | 已定（能力页留待后续） |
| D-014 | 实施 | 2026-11-27 | D2 | `budget.send*` 与 `turn.deferred.*` 随 P2 迁进调度段，并删掉 `POST /api/config/send-limit` | 账号级上限改由平台调度 `budget` 读（`sendLimitV2()`），配置页那对输入框删掉、只留最近 24 小时拦截计数；延后回话改由 `turnDeferredV2()` 读，行为段 `deferred` 整组删掉 | 同一组值只能有一处能改；`config.json` 里留 `limits.send` 会让「设置项写了没人读」，两个写口也会互相覆盖 | `config.json` 删 `limits.send`；`profiles/platforms/qq/platform.yml` 的 `behavior.deferred` 改写成 `scheduling.turn.deferred`；`test-config-unify.mjs` / `test-send-limit-console.mjs` 改写；`rg 'send-limit\|limits\.send' src public scripts` = 0（历史文档除外） | 已定（P2 落地） |
| D-015 | 实施 | 2026-11-27 | D2 | P3 按 `docs/PRESENCE_CONTINUITY.md` 落段式在场 | 四处按设计稿收紧：`checkMs` 是**静默回看**（`runPending>0` 才开回合）；段内续段不吃合批窗口、不扣唤醒预算；增量提示词只带「上一句 + 新消息 + 第几次交接」（`continuity.md`）；`finished()` 在段内直接续段而不是先退场 | 设计稿只说"到点回看"，不静默就会为了看一眼花一次唤醒；段内续段再领预算是把一次发言算两次；完整快照重发会把同一笔 token 花两遍 | 观测：`replay-scheduling.mjs --runs`、`presence.jsonl` 段字段；单测见 `test-scheduling-engine.mjs` 段用例 | 已定（P3 落地） |
| D-016 | 实施 | 2026-11-27 | D2 | P4 把触发面（`trigger.*`）与引用开关挂到「行为表现」页 | 页面归属改了、**存储没动**：仍是 `platform.yml` 的 `scheduling.trigger` 与 `scheduling.delivery.allowQuote`；调度页的字段清单按 `pageOf(path)` 过滤掉这一组 | §3.2 说「听什么」归行为页，§2 的十组里本来就没有 trigger；把「设置项属于哪一页」和「值存在哪个段」解耦，才不用为了搬家改存储 | 验收：`schedulingFieldSpecs()` 九组、无 `trigger.*`；`behaviorSchedulingSpecs()` 按 `capabilities`/`events` 收放四个门控项；`test-platform-pages.mjs` 三例（读、两包一起写、坏包整体拒绝） | 已定（P4 落地） |
| D-017 | 实施 | 2026-11-27 | D2 | P4b 加平台自定义行为字段（C-03）与字段级门控（C-04） | `platform.yml` 新增 `behaviorFields:` 声明（name/label/type/values/default/hint/requires），值存 `behavior.platform.<name>`；内置字段的门控写成 `FIELD_REQUIRES`（`sticker.*` 需 `sticker` 能力），渲染与保存读同一张表 | 平台语法不能只靠改内核：QQ 有、别的平台没有的表达要能就地声明，内核只做类型与表单，语义归平台自己；渲染与保存共用门控才不会「看不到却存得进去」 | 声明坏只记问题并按无自定义字段继续跑（不清空整段语感配置）；`behaviorFieldSpecs()` 按 `group` 把自定义字段并进所属卡（不另开分类）；扁平名统一 `platform.<name>`；验收：`test-behavior.mjs` 自定义字段一例 + `test-platform-pages.mjs` 沙盒平台一例（读/写/坏名/坏值） | 已定（P4b 落地） |
| D-018 | 实施 | 2026-11-27 | D2 | P5 v1 校准：`social-v1` 到底是「另一套形态」而不是「v2 调小」 | `presence.observeMs = 0` 按「段内不按静默结账」解释（段只由 `runMs`/`maxExchanges` 收尾）；`checkMs` 是纯回看，没人不开口；跳过率 15% 是 `pacing.skipProbability`，直接对话档不吃；送达 `forward` 由回合结束分支直发，模型不调发送工具 | v1 的观感来自「一段 15–30 分钟在群里泡着、每 10–30 秒瞄一眼、约 15% 的话故意不接」，参数只是它的投影；把 observeMs=0 读成「立即结账」会让段秒结束，整段形态就没了 | 观测口径：`replay-scheduling --calibration`（唤醒密度、回看次数与间隔、跳过率）；单测 `test-v1-calibration.mjs`；真群窗口另记 | 已定（P5 代码侧）；真群窗口待跑 |
| D-019 | 修复 | 2026-11-27 | D2 | 唤醒被提前放弃时，调度器必须收口（否则会话永远卡在 busy） | `wakeScheduler.abort(key,{reason,retryAt})`：在段内 → `runPending += 1`、`runCheckAt` 顺延（封顶 `runCapAt`）、回 `observing`，等回看自己续段；不在段内 → 有 `retryAt` 走 `delaying`，否则退回 `idle`。`deliverPromptNow` 的每条提前返回（`wake_blocked`、准入拒绝、节奏拦截、会话重置、投递中途放弃）与 `deliverWakeV2` 的 catch 都调它，替代裸 `skipWake()` | 现场：私聊 `02:26:23` continuity 唤醒被 `pace_cooldown` 拦下，调度器已记 `turn_start` 并进 `busy`，之后再无 `turn_end`，`presence.jsonl` 里 busy 挂了 31 分钟——所有入站都只能 `defer because=busy`，只有 @/引用能靠 steer 插话。根因是 `openTurnForWakeV2` 对 `deliverWakeV2` 是 fire-and-forget，且投递内部放弃路径对调度器完全静默（`skipWake()` 只清 pending key 与租约） | 另一处同源偏差一并修：`createTurns` 从未接 `turn.maxMs`，回合硬顶恒为 `src/turn/index.mjs` 的 300 秒，调度页配 600 秒也不生效；现在传 `maxMs: () => schedulingPolicyV2().turn.maxMs`，`turn.open()` 支持函数参数、每次开账现取 | 已定（代码 1370efe 之后的本批）；单测 `test-scheduling-engine.mjs` 3 条 abort 用例 + `test-turn-contract.mjs` 的函数化 maxMs 用例 |
| D-020 | 修复 | 2026-11-27 | D2 | 段内（发言之后那一段）收到的普通群消息要直接进调度器，不再攒到 `backlog.wakeAfter` | 入站分流新增一支：`wakeOf` 不命中时先看 `inSegmentV2(key)`（`runId > 0` 且 `state` 是 `observing`/`busy`），在段内就把消息交给 `wakeScheduler.inbound(key,{tier:'ambient',reason:'ambient',...})`——段内注入成功就立刻带给模型，注入失败就记 `runPending` 等下一拍回看开增量回合；不在段内才走 `noteBacklogArrivalV2` 攒批 | 原 bridge 的「续期还能看到普通消息」靠回合内 `qq_wait_for_messages` 长轮询（阻塞式，本方案刻意不复刻）；nexus 的等价物是段内增量投递，但 1–2 条普通消息在 `noteBacklogArrivalV2` 里就被吞掉，段内语义根本没机会生效，表现为「必须 @ 或引用」 | 台账新增 `ambient{key,runId,state}` 便于回放核对；`steer` 的 direct-only 约束不变（在途回合的 ambient 插话仍走段内增量，不改回合内 steer） | 已定（本批）；回归 `test-segment-inbound.mjs` 2 条 |
| D-021 | 修复 | 2026-11-27 | D2 | 「群聊聊着聊着彻底不回复」：收尾时带 pending 的重开被自己判忙，调度器停在既没回合、也没定时器的 `busy` | `settleTurnV2` 先清 `pendingWakeKeys`/租约标记再通知调度器收尾；调度器 `opened.busy` 且没塞进回合时不再进 `busy`，改落 `delaying` 退避重试（1s 起、翻倍、30s 封顶）；`busy` 加 20 秒租约，到点用 `alive()` 探针确认回合还在，不在就按 `stale_busy` 收回 | 现场：`qq:group:903621673` 09:01:15Z `run_end(turn:silent)` 之后 `plan{carry:1}`→`queue{busy}`→`piggyback`，随后 11 分钟 `state=busy runId=0`、`dueAt=0`，每条入站只记 `defer because=busy`，bridge.log 无任何异常——不是投递失败，是「等一个不会来的 finished」。根因是 `isConversationBusyV2` 把这一枪自己的收尾标记当成「外面还忙」，而 `busy` 没有任何定时器能把它捞回来 | 不变式 I7；单测 `test-scheduling-engine.mjs` 新增两条（退避重试、stale_busy 自检）+ 既有 piggyback 用例改写；`busy` 的探针接线在 `src/bridge.js` 的 `createWakeScheduler({ alive: (key) => Boolean(turns.get(key)) })` | 已定（本批） |
| D-022 | 实施 | 2026-11-27 | D2 | 长任务的两个抓手：`turn.toolSilenceMs` 可配 + 提示词补「隔一阵说一句进展」 | 调度段回合组新增 `turn.toolSilenceMs`（ms 30000–1800000，v1/v2 都 120000），`createTurns` 以函数形式每次重排现取；`core.proactivity` 末尾加一句「要办一会的长任务，隔一阵说一句进展，别一声不吭。」 | 「有工具在跑」和「模型在等」本来就该用不同窗口，后者还取决于任务本身；写死 120 秒在慢环境下会把还在干活的回合判死。提示词那条针对的是「过程里人不见了」，不是「开头/结尾各报一次」 | 默认值与原行为一致；改设置下一次重排生效；提示词模板重启后生效；测试见 `test-turn-contract.mjs` 的 toolInactivityMs 用例与 golden 重生成 | 已定 |


> 每批启动时追加一行「B{n} 启动」，结束时补「B{n} 收尾：验收命令 + 结果摘要 + 遗留偏差编号」。

## 4. 已确认决策（原未决问题）
1. **引导策略**：采用 steer——在任务执行途中插入消息作为引导（`next-step`），不强行 cancel；`interrupt.mode: preempt` 仅作可选升级。
2. **social-v2 在场时长**：用 `presence.runMs`（30 分钟硬顶）+ `observeMs`（段内静默 300s）表达。v2 的循环是「发言 → 回合内等 → 潜水带触发条件」，没有「静默保持 2–5 分钟」这一段，所以 `holdMs` 删除。
3. **回合上限**：`turn.maxMs` = 600s（对齐 v2：单次 wait 300s、最多两次）。steer 之后的「有无被接住」用 `steer.graceMs` 判断，不额外占回合时间。
4. **预设只留两档**：`social-v1` / `social-v2`（默认 `social-v2`），对应 bridge 两代；不再保留 nexus-like / astrbot-like 命名。
5. **默认档位规则（已确认 §6.1 的 R1）**：无 `send` 能力 → `social-v1`（`delivery.mode: forward`）；有 `send` 能力 → `social-v2`（`delivery.mode: tool`）。平台档案显式写 `preset` 时以显式值为准。
