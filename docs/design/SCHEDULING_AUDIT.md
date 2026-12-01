# 调度系统评估：nexus 与 v2 的机制对比，以及「机制 / 策略」分离的简化方案

> 审计对象：`rework/message-link@3b3e558` 的调度链路（入站 → 唤醒 → 回合 → 投递）。
> 日期：2026-11-26。本文只做评估与设计，**不含代码改动**；实施批次见 §9。
> 配套文档：`MESSAGE_LINK_SPEC.md`（协议）、`MESSAGE_PACING.md`（节拍判据）、`PRESENCE_SPEC.md`（P0/P1 已实现项）、`SCHEDULING_SPEC.md`（内核规格）、`PRESENCE_V2_LIKE.md`（两档预设方案稿）。

## 0. 结论摘要

1. **问题不是「参数没调好」，是「策略写进了代码」。** 现在有四处代码级策略：`heat.effectivePolicy()` 在 policy 之上二次改参数、`bucketTierOf()` 单独定义哪些 clock 扣桶、`WAKE_PRIORITY` 表决定谁压谁、`notePendingAmbientV2()` 在预算打空时改写唤醒时机。这些都属于「平台偏好」，不应该编译进机制。
2. **同一批目标的实现路径密度过高。** v2 用「1 个可配置对象（wakeConfig）+ 1 个阻塞动作（wait）+ 1 个合批窗口（batchWindowMs）」表达了长在场、观察期、节拍、预算；nexus 用了 **74 个参数 / 5 只定时器 / 5 个待决槽 / 4 层判据** 表达同一批目标。
3. **「没人叫我但该看一眼」有四个实现**：`backlog`（积压计数）、`idle`（冷场）、`silenceEnded`（静默结束）、`piggyback`（预算回填）。它们互相不知道对方存在，只能靠 `isConversationBusyV2` 与 `pendingWakeTimer` 兜底，结果是「唤醒节拍不可预测」。
4. **配置面分裂成两套**：`behavior.*`（49 项，有 `FIELD_TYPES` 校验 + 控制台表单）与 `socialV2.wake.*`（17 项调度参数，**无校验、无表单、拼错静默回落默认**）。用户能在界面上调的，恰好不是决定群聊手感的那批。
5. **简化后应是 8 个机制 + 2 档预设**：触发、合批、预算、在场、观察、引导、投递、收尾。`social-v1` / `social-v2` 只是这 8 个机制的参数组合，不需要代码分支。配置面从 74 项收敛到 41 项（见 SPEC §5；含 B2b 并入的触发面与睡眠租约）。

## 1. 评估口径

「过度设计」在本项目里指以下五种情况之一：

| 代号 | 判据 | 典型症状 |
| --- | --- | --- |
| D1 | 同一意图有多条实现路径 | backlog / idle / silenceEnded / piggyback 都在做「该看一眼了」 |
| D2 | 参数只在一种模式下有意义 | `adaptiveDebounce=false` 只在对照测试里用；`heat.*` 只在热群有意义 |
| D3 | 机制不可观测 | 预算打空后 `piggyback` 只有一条 log，没有 event |
| D4 | 配置面与生效值不一致 | `socialV2.wake.ambientRefillMs` 改了不生效/拼错不报错 |
| D5 | 策略硬编码 | `effectivePolicy()` 里 hot 档把 ambient quiet 改成 2000ms |

反向判据（避免过度简化）：**能否关掉？关掉后行为是否仍可解释？能否用已有机制表达？有没有对应观测事件？** 四问有一项答不上来，就不该保留。

## 2. 现状全景：一次唤醒的完整路径

```text
入站消息
  ├─ classifyDirect()            命中 private/at/quote/keyword → 标 item.direct（admission.mjs:55）
  ├─ noteBacklogArrivalV2()      计数 +1，达 wakeAfter 且安静够久 → reason=backlog（bridge.js:13571）
  └─ scheduleWakeV2(reason) ─────┐
                                 ▼
        dispatcher.decide()   paused → silenced → busy → deferred → 合批窗口 → wake
        （src/scheduling/dispatcher.mjs:24）
                                 │  windowOf() → batchDelayMs()（quiet 距最后一条 / maxWait 距批首）
                                 ▼
        sendWakePromptV2()    手动静默 → 定时静默 → busy 暂存 → 预算 → deliver
        （bridge.js:16035）             ↑ notePendingAmbientV2 → 5~600s 后 piggyback
                                 ▼
        turn.open()  同一会话只允许一回合；replied / silent / deferred（src/turn/index.mjs:19）
                                 ▼
        模型回合（tool loop）   TURN_INACTIVITY 45s / TURN_TOOL_INACTIVITY 120s / TURN_MAX 300s
                                 ▼
        turn_finish → scheduleFollowupV2()（autoFollowupMs，默认 30s，×1.5/×1.3 修正）
                                 ▼
        outbox.say()  会话链 + 平台链；失败经 onFailure 回灌 notice
```

这一条链上有 **6 个可以独立否决投递的判据**（paused / silenced / busy / deferred / 预算 / 合批窗口），还有 **2 个会改写时机的副作用**（piggyback、followup 修正系数）。没有一处能回答「这个会话现在到底在干什么」。

## 3. 概念清点

### 3.1 时间参数：25 个

| 层 | 参数 | 默认 | 暴露方式 |
| --- | --- | --- | --- |
| 合批 | `directQuietMs` / `directMaxWaitMs` | 1200 / 3000 | 仅 config.json（无校验） |
| 合批 | `ambientQuietMs` / `ambientMaxWaitMs` | 4000 / 8000 | 同上 |
| 合批 | `adaptiveDebounce` | true | 无（测试开关） |
| 预算 | `directBudgetCapacity` / `directRefillMs` | 3 / 20000 | 同上 |
| 预算 | `ambientBudgetCapacity` / `ambientRefillMs` | 6 / 300000 | 同上 |
| 积压 | `backlogWakeAfter` / `backlogQuietMs` | 3 / 60000 | 同上 |
| 热度 | `heat.windowMs` / `hotMessages` / `maxWakesPerHour` | 180000 / 5 / 4·8·12 | 同上 |
| 热度 | `heat.ambientCapacity` / `injectAmbient` | 3 / true | 同上 |
| 观察 | `autoFollowupMs` | 30000 | 同上（`socialV2.autoFollowupMs`） |
| 在场 | `presenceWindowMs{min,max}` | 0–0 | platform.yml（有校验） |
| 试探 | `probeAfterMs` | 360000 | platform.yml |
| 冷场 | `idleAfterMs` / `idleEveryMs` | 0 / 0–0 | platform.yml |
| 冷却 | `suppress.cooldownMs` | 0 | platform.yml |
| 延迟 | `pacing.replyDelayMs` | 1200–3000 | platform.yml |
| 延后 | `deferred.minQuietMs` / `maxQuietMs` | 60000 / 600000 | platform.yml |
| 回合 | `TURN_INACTIVITY_MS` / `TURN_TOOL_INACTIVITY_MS` / `TURN_MAX_MS` / `DEFERRED_MAX_MS` | 45s / 120s / 300s / 600s | 代码常量 |
| 回合 | `TURN_BUSY_LEASE_MS` | 15min | 代码常量（bridge.js:3736） |
| 许可 | `GRANT_TTL_MS` / `BASIS_TTL_MS` / `MAX_TURN_MS` / `GRANT_QUIET_MS` | 20min / 30min / 30min / 5s | 代码常量（admission.mjs:19-25） |
| 注入 | `MID_TURN_INJECT_GAP_MS` / `MID_TURN_MAX_LINES` | 3000 / 5 | 代码常量（bridge.js:16395） |
| 重试 | piggyback 延迟 | 5~600s | 代码内 clamp |

**问题**：用户想调「多久算安静」必须同时理解 `ambientQuietMs`、`backlogQuietMs`、`deferred.minQuietMs`、`suppress.cooldownMs` 四个词。

### 3.2 状态槽：5 只定时器 + 5 个待决结构

| 结构 | 位置 | 语义 |
| --- | --- | --- |
| `st.pendingWakeTimer` | bridge.js:16552 | 合批窗口计时 |
| `st.sleepTimer` | bridge.js:16694 | 潜水到点 |
| `st.followupTimer` | bridge.js:16225 | 发言后回看 |
| `st.backlogTimer` | bridge.js:13590 | 积压补看 |
| `st.ambientRetryTimer` | bridge.js:13535 | 预算回填搭车 |
| `pendingWakeKeys` | 内存 Set | 已排未投 |
| `st.pendingWakeReasons` | 会话状态 | busy 时暂存的唤醒理由 |
| `st.pendingWakeBatch` | 会话状态 | 合批窗口内的批上下文 |
| `st.pendingAmbient` | 会话状态 | 预算打空的待办 |
| `pendingWakeLease` | bridge.js:3935 | 投递租约（防回合丢失） |

**问题**：这些槽没有任何一个被统一裁决。`clearPendingBatchV2()` 只清理其中两个；`scheduleFollowupV2()` 用「三个 timer 都不在」做守卫；`sendWakePromptV2()` 又要清 sleepTimer 又要 cancelFollowup。加一个新机制就要检查全部五处。

### 3.3 分类：reason → tier → bucket 三层

- `reason` 实际出现过 13 种（`turn-log.jsonl`：backlog 173、poke 52、replyCheck 19、question 4、bootstrap 6、private 155、probability 30、atMention 160、keyword:ai 6、followup 139、resume 8、nameMention 3、quote 2）。
- `tier` 只有 2 种（direct / ambient），映射表在 `policy.mjs:17-30`。
- `bucketTier` 又有 3 种语义：direct 扣 direct 桶、`CLOCK_SPEAK_REASONS`（followup/idle/silenceEnded/probe）扣 ambient 桶、其余 clock（timeout/resume/scheduled/admin/bootstrap/roleRefresh）**不扣桶**。

**问题**：一个「定时唤醒该不该消耗配额」的问题，答案分散在 `policy.mjs` 的 reason 表和 `heat.mjs` 的 `CLOCK_SPEAK_REASONS` 两处。`replyCheck`、`probability`、`poke` 已经不在任何一张表里，属于历史遗留（v2 语义残留），现在按 `tierOf` 的兜底落 ambient。

## 4. 与 v2 的机制对照

| 维度 | v2（social-v2） | nexus（现状） |
| --- | --- | --- |
| 触发 | `wakeConfig.triggers` 布尔组 + probability，模型自己 `qq_set_wake_config` 排下一次 | 行为层 13 个布尔/概率 + dispatcher 统一调度，模型无排期权 |
| 节拍 | `sleepMinMs/sleepMaxMs` 给范围，随机取值；`maxWakePerMinute/Hour` | 预算桶（capacity/refillMs）× heat 三档 |
| 合批 | `batchWindowMs`（默认 8000，模型可改） | direct/ambient 两套 quiet/maxWait，共 5 个参数 |
| 在场 | `qq_wait_for_messages(timeoutMs=300000)` 在回合内阻塞等待 | `presenceWindowMs` 窗口 + `deferred` 重开回合 |
| 观察（发完回看） | `replyCheck` 唤醒 + 强制 `preSleepWait` 5min | `autoFollowupMs` 30s 后重开一整个回合 |
| 收尾 | `qq_set_wake_config` / `qq_mark_read` | `turn_finish(replied/silent/deferred)`，**无等待动作** |
| 投递 | `qq_send_message/qq_reply` 直发，分条由模型给 | outbox 会话链 + 平台链 + 自动分条 + 半句合并 + 引用开关 + 表情 |
| 配置面 | 1 个对象（~12 字段）+ 3 个工具参数 | behavior 49 项 + socialV2.wake 17 项 + 8 个代码常量 |
| 阻塞风险 | 高（工具调用被 wait 占住，实测 7 天 37.6h 在等） | 低（回合几秒结束），代价是参与感弱、回合数 4 倍 |

**结论**：v2 的「长在场」是**模型在回合内持续等待**，nexus 的「长在场」是**调度器把唤醒拆成离散事件**。两者都能表达「在场感」，但 nexus 目前把「怎么在场」的策略分散在 4 层代码里，导致既不可配置也不可预测。

## 5. 逐项判定

图例：**保留**=真机制；**合并**=与别的机制重复，收敛为一个；**下沉**=从机制层降到预设参数；**删除**=无独立价值。

| # | 机制 | 位置 | 意图 | 判定 | 理由 / 替代 |
| --- | --- | --- | --- | --- | --- |
| 1 | 入站事件流 + 游标 | `inbox/index.mjs`、`scheduling/cursor.mjs` | 不丢消息、可对账 | **保留** | 唯一真源，溢出/回执/补发都依赖它 |
| 2 | 合批窗口（quiet + maxWait） | `scheduling/batching.mjs` | 别一条一叫 | **保留** | 两计时器是必要复杂度，v2 只有一个 `batchWindowMs` |
| 3 | 令牌桶预算 | `policy.mjs` + `sendWakePromptV2` | 限唤醒频率 | **保留**，但**合并** direct/ambient 为一套「按触发类型取容量」 | 现在两套桶 + heat 三档 = 6 个数控制同一件事 |
| 4 | heat 三档 + `effectivePolicy()` | `scheduling/heat.mjs` | 热群多看两眼 | **下沉**为「预算按活跃度缩放」 | 它在 policy 之上二次改 quiet/maxWait/capacity，属于 D5；活跃度只该影响「配额」，不该改「节拍」 |
| 5 | `bucketTierOf()` 的 clock 白名单 | `heat.mjs:CLOCK_SPEAK_REASONS` | 哪些定时唤醒扣配额 | **合并**进 reason 表的一个字段 `countsAgainstBudget` | 同一问题两处答案 |
| 6 | admission 许可 + 4 个 TTL | `session/admission.mjs` | 谁能在这个会话说话 | **保留判定**，**删除 TTL**（交给回合生命周期） | 两套生命周期（20min/30min/30min vs 45s/120s/300s）互相覆盖 |
| 7 | `TURN_BUSY_LEASE_MS` 15min | `bridge.js:3736` | 防回合丢失导致永久忙 | **保留**，但并入回合状态机（`BUSY` 的兜底超时） | 现在是独立常量 + 独立集合 `turnLeaseNoted` |
| 8 | 5 只定时器 + 5 个待决槽 | `bridge.js` | 各种「稍后再看」 | **合并**为 1 个显式状态机（见 §6） | 加机制要改五处，是过度设计的核心 |
| 9 | backlog / idle / silenceEnded / piggyback | `bridge.js:13571` / `:16322` / policy / `:13531` | 「没人叫我但该看一眼」 | **合并**为 1 个「静默自检」机制 | 四个入口一个意图；实测 piggyback 77 次/30h、backlog 1776 次、overflow 2035 次，互相抢占 |
| 10 | `probeAfterMs` 冷场试探 | `pace.mjs` | 主动冒泡 | **下沉**为静默自检的一个触发条件 | 与 idle 重复 |
| 11 | `presenceWindowMs` 只在 backlog 生效 | `pace.mjs:36` | 在场窗口 | **改造**为通用「在场保持」（任何非 direct 触发都延长 hold） | 现在写死只对 backlog 生效 |
| 12 | `autoFollowupMs` + ×1.5/×1.3 修正 | `bridge.js:16211` | 发言后回看 | **下沉**为「观察期」参数，去掉启发式系数 | 系数是策略，且不可观测 |
| 13 | outbox 半句合并 `looksLikeSplitHalf` | `outbox/index.mjs:49` | 修复模型拆句 | **下沉**为可选（默认关） | 三条启发式 + 8 个常量，属于「替模型改写文案」 |
| 14 | outbox 会话链 + 平台链 | `outbox/index.mjs:193` | 顺序与限速 | **保留** | 分层正确，别动 |
| 15 | inbox 影子双写 + 未读缓冲 | `bridge.js` | 迁移期对账 | **删除旧路**（迁移已完成） | 两套 seq 是长期隐患 |
| 16 | `SNAPSHOT_BRIEF_CHARS=60` 硬编码 | `bridge.js:15602` | 快照详略 | **改为配置** | 直接决定模型看到多少上下文，是策略 |
| 17 | `WAKE_PRIORITY` 表 | `bridge.js:16287` | 多原因竞争时谁赢 | **下沉**为 reason 表字段 `priority` | 表本身合理，位置不对（散在 bridge） |
| 18 | `socialV2.wake.*` 与 `behavior.*` 两套配置 | 两处 | 配置 | **合并**为一套带校验的 schema | D4：现在 17 项无校验 |

## 6. 目标结构：8 个机制 + 1 个状态机

### 6.1 机制契约（平台中立）

| 机制 | 输入 | 输出 | 可关闭 | 观测事件 |
| --- | --- | --- | --- | --- |
| **M1 触发** trigger | 入站事件、行为开关、概率 | `{shouldWake, reason, direct}` | 每个触发源一个布尔 | `wake.trigger` |
| **M2 合批** batch | 批内首/末时刻、quiet、maxWait | `dueAt` | `batch.enabled=false` | `wake.batch` |
| **M3 预算** budget | tier、capacity、refill | `{allow, retryAt}` | `budget.enabled=false` | `wake.budget` |
| **M4 在场** presence | 最近发言时刻、hold 时长 | `{holdUntil}` | `presence.mode=off` | `wake.hold` |
| **M5 观察** observe | 上次发言、observeMs | `nextCheckAt` | `observe.enabled=false` | `wake.observe` |
| **M6 引导** steer | 当前在途回合、direct 到达时刻、已引导次数 | `{steer, reason}` | `interrupt.mode: off` | `wake.steer` |
| **M7 投递** deliver | 文本/媒体/引用/@、节奏参数 | 句柄 + 失败回灌 | 分条/引用各自开关 | `deliver.sent` / `deliver.failed` |
| **M8 收尾** finish | 模型的 terminal | 状态迁移 | 不可关（契约） | `turn.end` |

机制层只回答「现在能不能叫、什么时候叫、叫了以后怎么发」，**不出现**群聊/私聊差别、不出现概率型偏好、不出现「热群多叫」。

### 6.2 会话调度状态机（替代 5 只定时器）

```text
IDLE ──触发──▶ BATCHING ──合批到点──▶ QUEUED ──预算允许──▶ DELIVERING ──▶ BUSY(回合)
  ▲                │                      │ 预算拒绝              │
  │                └──被打断/静默──┐      └──回填窗口到期──▶ QUEUED │
  │                               ▼                              ▼
  └──────────── HOLD(在场保持) ◀── 回合结束 ◀── 观察期到点 ◀── ENDED
```

- 单一字段 `st.sched = {phase, since, dueAt, reason, holdUntil, attempt}`。
- 所有定时器由状态机内部创建/销毁（一个 `setTimeout` 句柄），不再散落五个字段。
- 迁移在 `transition(next, why)` 里集中写台账，任何非法迁移直接报错而不是静默兜底。

### 6.3 两档预设（策略层，不进代码分支）

| 旋钮 | `social-v1`（活跃期 + 文本直发） | `social-v2`（稀疏唤醒 + 工具发言，默认） |
| --- | --- | --- |
| `trigger.mode` | `everyMessage` | `mention+batch` |
| `trigger.ambientProbability` | 0.1 | 1 |
| `batch.quietMs / maxWaitMs` | 0 / 15000 | 4000 / 8000 |
| `presence.holdMs` | 0（不保持） | 0（静默保持期默认关） |
| `observe` | 关 | `waitMs` 45s + `observeMs` 300s |
| `budget.wakesPerHour` | 0（不限） | `{idle:4,warm:8,hot:12}` |
| `spin` | 6min 冷场 / 25% / 退场 15–30min | 30min 静默 / 20% / 45–90min |
| `pacing.skipProbability` | 0.15 | 0 |
| `steer.gapMs` / `interrupt.mode` | — / off | 800 / steer |
| `delivery.mode` | `forward`（文本即消息） | `tool`（必须调发送工具） |
| `quote.probability` | 0 | 0.15 |
| 预期回合/h | 随消息密度（每条评估） | 4–6 |

真值以 [SCHEDULING_SPEC.md](../spec/SCHEDULING_SPEC.md) §5.2 为准；本节只用于说明「两档之间只差几条主线」。

**关键**：两档之间只差这张表，任何一档都不需要新代码路径。用户改一个 `preset:` 就能切换；类 AstrBot 的「每条消息开回合」与 nexus 现状（攒批、不在场）也都能用覆盖项表达，只是不再单列成档。

### 6.4 投递机制细评（M7 展开）

投递是「机制 + 大量策略」混得最厉害的一层，`send.*` 有 11 个参数，`outbox/index.mjs` 有 8 个文案启发式常量。

| 能力 | 现状 | 判定 | 说明 |
| --- | --- | --- | --- |
| 按换行分条 | `planOutboundMessages()` 按 `\n` 切 | **机制** | 保留；这是模型唯一能表达「分几条」的信号 |
| 超长按句读切 | `splitLongText()`，`maxMessageChars` 默认 500 | **机制** | 保留；平台单条上限的必然要求 |
| 半句合并 | `looksLikeSplitHalf()` 三条启发式 + `COMPLETE_SHORT` 白名单 | **策略** | 默认关；它在替模型改写文案，出问题很难解释 |
| 条间节奏 | `gapBaseMs` + `gapPerCharMs` + `gapJitterMs` + `burstIntervalMs.min` + `maxGapMs` | **策略** | 5 个参数压成 2 个：`send.gapMs{min,max}`（按字数线性映射） |
| 打字提示 | `typingOf(platform)` 能力位 + `sendTyping` | **机制** | 保留；平台能力位是正确抽象 |
| 引用 | `send.allowQuote` 单开关 | **策略** | 实测 30h 引用率 **1.0（19/19）**，说明开关被当成默认开；应改为 `quote.probability` 或默认关 |
| @ 提及 | `atUserId` 只挂第一条 | **机制** | 保留 |
| 转发（`forwardFinal`） | 合并转发长文 | **策略** | 保留开关，默认关 |
| 长间隔（`longGapProbability` / `longGapMs`） | 拟人化停顿 | **策略** | 与条间节奏重复，合并进 `send.gapMs` |
| 失败回灌 | `onFailure` → notice 写入 inbox | **机制** | 保留；这是「发失败模型必须知道」的唯一通道 |
| 会话链顺序 | 每 key 一条 promise 链 | **机制** | 保留 |
| 平台链限速 | `minGapMsOf(platform)` + `limits.send` | **机制** | 保留；限速属于平台资源不属于会话 |

**投递层结论**：机制只有 5 个（分条、切分、能力位、失败回灌、双链），其余 6 项全是策略。现状把策略和机制放在同一个对象里，导致「引用 100%」这种细节没有任何地方可以察觉——它只体现为 `outbound.jsonl` 里的一个字段。

## 7. 配置面重构：74 → 20

### 7.1 分层

| 层 | 项数 | 内容 | 谁能改 |
| --- | --- | --- | --- |
| 日常 | 8 | `trigger.mode`、`presence.mode`、`observe.ms`、`pace.wakesPerHour`、`pace.minGapMs`、`delivery.split`、`delivery.quote`、`preset` | 控制台表单 |
| 进阶 | 12 | 触发布尔组（6）、`batch.*`（2）、`budget.*`（2）、`deferred.*`（2） | 控制台「高级」折叠 |
| 内部 | 6 | 回合超时 4 个、租约、注入间隔 | 代码常量（事故排查用） |

### 7.2 命名

现在的 `directQuietMs / ambientQuietMs / backlogQuietMs / deferred.minQuietMs` 统一成：

- `batch.quietMs`（等安静）、`batch.maxWaitMs`（最多等）
- `presence.holdMs`（在场保持）、`observe.ms`（发言后回看）
- `budget.perHour`（每小时最多叫几次）、`budget.burst`（短时连叫几次）

用户只需要理解「等多久」「多久叫一次」「在场多久」三件事，而不是 25 个时间参数。

### 7.3 校验

`socialV2.wake.*` 的 17 项现在无校验（`resolveSchedulingPolicy` 的 `toInt` 静默回落）。重构后所有调度键进 `FIELD_TYPES` 等价表：未知键报错、越界 clamp 并 warn、台账记 `config.warn`。**这条是 D4 的根治**。

## 8. 可观测性（每个机制一条）

| 机制 | 事件 | 字段 |
| --- | --- | --- |
| 触发 | `wake.trigger` | `reason, direct, source` |
| 合批 | `wake.batch` | `count, quietLeftMs, maxWaitLeftMs` |
| 预算 | `wake.budget` | `tier, allow, retryAt` |
| 在场 | `wake.hold` | `holdUntil, why` |
| 观察 | `wake.observe` | `sinceMsgAt, ms` |
| 引导 | `wake.steer` | `gapLeftMs, turnWallMs, injected` |
| 投递 | `deliver.sent` / `deliver.failed` | `handle, segments, ms` |
| 收尾 | `turn.end` | `terminal, wallMs, steps` |
| 状态机 | `sched.transition` | `from, to, why` |

现状缺口：piggyback 只有 log（D3）、heat 档位只在 deliver 事件里出现、预算拒绝没有单独事件。

## 9. 实施批次（以 TASKS 为准）

批次计划只保留一份：[SCHEDULING_TASKS.md](./SCHEDULING_TASKS.md) 的 B1–B6。本文件早先列的 S0–S7 已并入，对应关系：

| 原批次 | 并入 |
| --- | --- |
| S0 只写 schema、S7 预设落地 | B1 配置面统一 + 两档预设 |
| S1 状态机替换定时器、S2 静默自检合并 | B2 状态机 |
| S3 heat 降级 | B2（heat 只留预算作用） |
| S4 在场保持 + 观察期 | B3 在场与观察 |
| S5 引导 | B4 引导与忙时让路 |
| S6 投递简化 | B5 投递简化 |
| — | B6 平台能力契约（新增） |

~~先做 S0+S7 就能让用户立刻体验 social-v2，不必等状态机重构。~~ **此句已在 §12 复核中推翻**：纯配置只能把节拍调近，无法复刻「说完不走、边听边回」；social-v2 手感必须等在场保持（M4）与观察窗（M5）落地，见 [SCHEDULING_SPEC.md](../spec/SCHEDULING_SPEC.md) §2–§3。

## 10. 不做的事

- 不把「在场」做成回合内阻塞（v2 的教训：7 天 37.6h 卡在 wait）。
- 不引入话题/情感判断（平台中立）。
- 不做通用 cron 表达式（预设够用）。
- 不为省 token 牺牲「可解释」：每减少一次唤醒，必须在台账里能看到是被哪个机制拦下的。
- 不在这一轮改 `turn` 契约（replied/silent/deferred 是稳定边界）。

## 11. 风险

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| 状态机重构改变时序 | 群聊手感回退 | 回放 `scheduling.jsonl` 30 天数据比对 wake 时刻分布 |
| 合并四个「补看」机制 | 沉默会话变多 | 先只保留 backlog 一个入口，观察 48h overflow 指标 |
| 预算缩放替代 heat | 热群响应变慢 | 缩放系数上限 3×，且可关 |
| 配置键改名 | 老配置失效 | 同批删除旧键 + `rg` 门禁 + 启动时用真实 `platform.yml` 跑一遍校验（[DEVELOPMENT_RULES.md](../spec/DEVELOPMENT_RULES.md)） |
| 删 inbox 旧路 | 影子对账能力消失 | 先跑 `scripts/inbox-parity.mjs` 一周 0 差异再删 |

## 12. 复核结论（2026-11-26，含自我修正）

复核对象：本文件 §0–§11 + [PRESENCE_V2_LIKE.md](./PRESENCE_V2_LIKE.md) 的方案骨架。复核方法：逐条回到代码核对（`scheduleWakeV2` 全文、`platform.yml` 实际字段、`registry.mjs` 的 capability 校验、`pace.mjs:94` 的在场闸门），并对每个结论问「如果反过来做会不会更好」。

### 12.1 成立的七条

| # | 结论 | 复核证据 |
| --- | --- | --- |
| 1 | 策略编进了机制（heat 改写窗口、`bucketTierOf` 双表、`WAKE_PRIORITY` 硬表、`notePendingAmbientV2` 改时机） | 四处都在执行路径上，配置无法覆盖 |
| 2 | 一个意图四条路（backlog/idle/silenceEnded/piggyback） | 30h 台账：1776 / 少量 / 少量 / 77，互相不知道对方存在 |
| 3 | 5 只定时器 + 5 个待决槽 = 隐式状态机 | `pendingWakeTimer`(16552)、`sleepTimer`(16694)、`followupTimer`(16225)、`backlogTimer`(13590)、`ambientRetryTimer`(13535)，靠「都不在」做守卫 |
| 4 | 配置面分裂（behavior 49 项有校验 / socialV2.wake 17 项无校验） | `FIELD_TYPES` 49 键 vs `resolveSchedulingPolicy` 的静默 `toInt` |
| 5 | 投递层策略冒充机制（引用 100%、半句合并替模型改写） | 30h `quote 19/19 = 1.0`；`looksLikeSplitHalf` 三条启发式 |
| 6 | token 涨的根因是回合数 × 每步重读上下文，不是单价 | 11-24 618.4M token / 3322 steps，avgInPerStep 186k；回合数 3–5 倍于 v2 |
| 7 | 引导已有现成原语，缺的是触发策略与限流 | `agentPort.prompt`（`port.mjs:200`，`mode:queue`）→ DSH `next-step`（`client.mjs:212-238`）；`injectMidTurnV2`（`bridge.js:16418`）已在用 |

### 12.2 必须修正的三条

**修正一（方向性）：「纯配置即可 social-v2」不成立。** v2 的手感由三件事共同构成：①回合内阻塞等待（`preSleepWaitMs` 5 分钟）②模型自己排下一次醒来（`qq_set_wake_config`）③不发言也留在场。nexus 的回合契约是「结束即挂起」，三件事一件都不具备；配置只能调合批与预算，调不出「在场」。→ social-v2 默认值必须等 B3（在场 + 观察）落地，B1 的 preset 只能保证「节拍接近」。

**修正二：验收指标选错了主变量。** 原方案把「唤醒 ≤12/h」当主指标，但实测 9.47/h 仍显冷淡——因为 v2 与 nexus 的差别是**在场覆盖率**，不是次数。→ 新增「在场覆盖率 ≥60%」「连续参与率 ≥35%」两个指标，把「次数」降为约束而非目标。

**修正三：`heat` 的角色要降级，不是保留三档热度。**（此处的「三档」指 heat 档位，与预设无关。）实测 30h 里 heat `none` 占 367/405（90%），说明它依赖的 180s unread 窗口在多数回合不可用；三档又各自改写窗口与容量，形成第二套策略层。→ heat 只保留「每小时预算倍率 + 是否注入 ambient」两个作用，退出合批窗口计算（SPEC M3）。

### 12.3 复核新增的两个结论

- **打断不能只有「抢占」一种（用户裁决后已改为 steer）**：直接 cancel 长任务会让工具副作用重复（写文件、发消息）。DSH 的 inbox 有 `next-turn` / `next-step` 两个边界（`client.mjs:212-238`），运行中 `session/prompt` 会落到 `next-step`，模型在下一个 step 就能读到——所以默认「引导」、不 cancel；`interrupt.mode: preempt` 只作可选升级（SPEC M6）。
- **`observing` 会拉长回合、可能反升 token**：v2 的 wait 之所以贵（7 天 37.6h）就是回合被占死。→ 观察窗内只注入增量、不重发快照，`turn.maxMs` 硬顶，A4 守住「每回合新输入 ≤ 现状 110%」。

### 12.4 偏差登记

| 编号 | 级别 | 内容 | 处置 |
| --- | --- | --- | --- |
| D-001 | D1 | 「S0+S7 即可 social-v2」过度乐观 | 已改口径（§9 划线），social-v2 上线点移到 B3 后 |
| D-002 | D4 | v2 生产期 token 基线缺失 | 成本口径改为「nexus 自身前后对比 + 结构推算」，文档标 absent |
| D-003 | D2 | 引导采用 steer（插消息）而非 cancel 抢占 | 已定（用户裁决） |
| D-004 | D1 | 主验收指标从「唤醒次数」改为「在场覆盖率 + 连续参与率」 | 已写入 SPEC §0.3 |

完整任务与偏差表见 [SCHEDULING_TASKS.md](./SCHEDULING_TASKS.md) §3。

## 13. 第二次复核：与开发规范对齐（2026-11-26）

新增约束（用户 2026-11-26）：预发布期**不留技术债**——旧口径改完即非法，迁移与修改在同一批完成，不写事后迁移脚本、不写兼容层、不做双写。完整规则见 [DEVELOPMENT_RULES.md](../spec/DEVELOPMENT_RULES.md)。

复核发现与处置：

| # | 违规位置 | 原文 | 处置 |
| --- | --- | --- | --- |
| 1 | 本文件 §11 风险表 | 「配置键改名 → 保留别名读取一个版本」 | 改为同批删除 + `rg` 门禁 + 真实 `platform.yml` 启动校验 |
| 2 | [SCHEDULING_SPEC.md](../spec/SCHEDULING_SPEC.md) §9 | 「双写期 / `scheduling.engine: legacy\|next` / 自动回 legacy / 灰度」 | 整节重写为「同批替换与回退」：不做双写、不留 engine 开关、回退只 `git revert` |
| 3 | [SCHEDULING_TASKS.md](./SCHEDULING_TASKS.md) B1/B2/B5 | 「旧键迁移 `state/scheduling-migrated.json`」「legacy 双路径」「旧键仍可用但告警」「`delivery.legacy: true`」 | B1 改「同批删除」、B2 删开关与 `fallback`、B5 改为 grep 门禁；回滚统一 `git revert` |
| 4 | [SCHEDULING_SPEC.md](../spec/SCHEDULING_SPEC.md) §10 A1 | 「与 legacy 对比，一致率 ≥95%」 | 改为「决策可回放：每个 wake 与历史台账逐条可归因」 |
| 5 | [PRESENCE_V2_LIKE.md](./PRESENCE_V2_LIKE.md) 全文 | 与 SPEC 两套口径并存 | 头部加「机制与配置已被 SPEC 取代，保留数据与论证」横幅；README 状态列同步 |

另外一处**代码侧**的旧口径遗留，必须在 B1 同批删除（已写入 TASKS B1）：

- `src/config/platforms.mjs:195-212` 仍读旧方案层 `runtime.defaultPlan` 与 `platforms.users.<id>.defaultPlan`（`/^social-v[12]$/`，`:205`），并在 notes 里写「已退役」；`config.json` 早已是新形状，这段是死代码。
- `src/config/platforms.mjs:171-186` 仍读 `snowluma.*` / `dsh.*` / `platform.*` 旧配置形状，同样应改为「遇到旧形状直接报错」。

结论：文档侧已与规范一致；代码侧的兼容分支留到 B1 与配置面改造一起删，不单独开一批。

**顺带发现的其它子系统旧口径残留**（不属于调度，但同样违反「改完即非法」，建议单开一批清理）：

| 位置 | 残留 |
| --- | --- |
| `src/config/platforms.mjs` | **已处理（2026-11-26）**：`migrateConfigObject()` 与 `migrated` 标志、`runtime.defaultPlan` / `platforms.users.<id>.defaultPlan` 解码、`notes` 全部删除，改由只校验形状的 `resolveConfig(raw)` 统一入口 |
| `src/commands/registry.mjs:112` | `entry.handler` 缺失时返回 `{ handled:false, migrated:false }`，调用方继续走旧 if 链（双路径） |
| `src/session/access-migrate.mjs`、`src/session/directory.mjs:85-117/187-198`、`src/session/migrate.mjs:121` | 访问模型三态 → 两态迁移留下的 `legacyAccess` 暂存字段仍在读写 |
| `docs/spec/COMMAND_REGISTRY.md:39`、`docs/spec/PLATFORM_AGENT_EVOLUTION.md:210` | 文档仍在描述「迁移期保留旧链 / 先双读再删」的做法 |
| `docs/spec/MEMORY_SUBSYSTEM.md:150` | 风险对策仍写「兼容读 + 首次保存写新结构 + 保留旧键只读」，与新规范直接冲突 |

这些位置的状态：迁移逻辑都已经跑完，留下的是兼容层本身。清理前要先确认 `state/sessions/*.json` 里已无 `legacyAccess`、命令表已全部有 handler，否则删除会丢数据。
