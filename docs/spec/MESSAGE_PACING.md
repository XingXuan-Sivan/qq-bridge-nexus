# 消息调度（唤醒 / 合批 / 预算 / 回合收尾）

> 状态：✅ 现行（B0–B6 已落地）。参数解析在 `src/scheduling/policy.mjs`，决策在 `src/scheduling/dispatcher.mjs`，接线在 `src/bridge.js` 的 `scheduleWakeV2` / `deliverPrompt`，回合在 `src/turn/index.mjs`。
>
> 本文是调度内核的**唯一真源**。窗口公式、预算规则、收敛判据只在这里写一遍，其它文档只引用。

## 1 范围

| 覆盖 | 不覆盖（各自去哪看） |
| --- | --- |
| 什么时候叫醒（合批窗口、延后回话、搭车补发） | 回不回：`wake` 组开关与许可（`docs/spec/SESSION_ADMISSION.md`） |
| 一次唤醒算不算额度（两档 tier、双桶预算） | 怎么说话、说什么：`style.md`、`src/runtime/prompt-texts/` |
| 一次唤醒怎么收尾（`turn_finish`、三级收敛） | 出站分条、发送间隔：`src/outbox/index.mjs`（`docs/spec/MEDIA_IO_MODEL.md`） |
| 台账与三条运维命令 | 入站事件流与影子双写：`src/inbox/index.mjs`（`docs/design/SESSION_UNIFICATION.md`） |

术语：

| 词 | 含义 |
| --- | --- |
| 入站 | 一条到达的事件进入会话缓冲（`state/inbox/**` 与 `session-runtime.unread` 各一份） |
| 投递 | 真正组装提示词并交给模型的一次动作；队列里排着的不算 |
| 档位 tier | `direct` / `clock` / `ambient`，决定用哪个预算桶、按哪个窗口合批 |
| 合批窗口 | 从首条入站起算，等这么久把期间到达的消息合并成一次投递 |
| 显式回执 | 模型主动调用 `turn_finish` 表态；唯一能让回合立刻结束的强信号 |
| 搭车 | ambient 预算打空后不丢弃，等有额度时带着原由重新排队 |
| 延后回话 | `turn_finish(terminal=deferred, until=…)`，到点由定时器以 `resume` 唤醒 |
| 收敛 | 回合到终态的路径，共三级：显式表态 → `turn/end` → 无活动/超时 |

## 2 四层与归属

| 层 | 位置 | 管什么 |
| --- | --- | --- |
| 平台行为 | `profiles/platforms/<id>/platform.yml` 的 `behavior` 段 + 会话覆盖 | 回不回、延后区间、分条参数 |
| 调度内核 | `src/scheduling/`（`batching` / `pacing` / `dispatcher` / `policy` / `cursor`） | 何时叫、等多久、算不算额度 |
| 接线 | `src/bridge.js` 的 `scheduleWakeV2` / `sendWakePromptV2` / `deliverPrompt` | 定时器、待唤醒队列、台账、投递 |
| 回合 | `src/turn/index.mjs` + `src/observability/turn-log.mjs` | 一次投递怎么收尾、写哪行台账 |

参数归属只有两条链：**行为**（`behavior.*`，可被会话覆盖，走 `src/session/behavior.mjs` 解析）与**调度**（`socialV2.wake.*`，全局一份，`resolveSchedulingPolicy` 解析）。两边不互相兜底。

## 3 一次唤醒的完整链路

`scheduleWakeV2(key, reason, promptOpts)` 是唯一入口，顺序固定：

| # | 判定 | 结果 | 代码 |
| --- | --- | --- | --- |
| 1 | `socialV2.enabled === false`，或 `socialV2.paused` | 直接返回，不留痕 | `src/bridge.js:16222` |
| 2 | 手动静默闸 `silenceAllowsStage(stage)` | 该阶段不允许则返回；`direct` 被拦记 `manualSilenceMissedDirect` | 同上 |
| 3 | 忙 | 已有 `pendingWakeTimer` 时**跳过**忙判定（那个定时器本身就是忙的来源）；否则把 `{reason, seq}` 压入 `pendingWakeReasons`（上限 20），记 `queuedBecause:'busy'` 后返回 | `src/bridge.js:16244` |
| 4 | 取消在途的 `followup`、清 `sleepTimer` | — | 同上 |
| 5 | 合并待唤醒原因 `merged`（按 `wakePriorityV2` 取最高），`tier = tighterTier(prev?.tier, tierOf(merged))` | — | 同上 |
| 6 | 内核决策 `planDispatch(...)` | `wake` 或 `defer(dueAt, waitMs, reason)` | `src/scheduling/dispatcher.mjs:37` |
| 7 | 定时器 | `delay = plan.waitMs`；`promptOpts.delayMs ≥ 0` 时整段覆盖为 `max(1000, delayMs)`；到点清 `pendingWakeBatch` 后 `sendWakePromptV2` | `src/bridge.js:16274` |
| 8 | 投递口预算 | 见 §6；预算在**这里**扣，不在决策时扣 | `src/bridge.js:15934` |

第 7 步无论 `plan.action` 为什么都会设定时器：`defer` 用 `waitMs`，`wake` 用 0（仍走 `setTimeout`，保证与其它定时器同一事件循环次序）。

接线传给内核的入参是固定的，不要以为内核能看到全部现场：

| 入参 | 生产取值 | 谁负责 |
| --- | --- | --- |
| `state.paused` | `socialV2.paused === true` | 第 1 步已拦；此处只为纯函数完整 |
| `state.busy` | 恒 `false` | 忙判定在第 3 步，内核只收到「不忙」 |
| `state.silenced` | 恒 `false` | 手动静默在第 2 步 |
| `state.deferred` | 恒 `null` | 延后回话走 §7 的定时器，不进决策 |
| `inbox.directed` | `tierOf(merged) === 'direct'` | 只在 `deferred` 分支被读 |
| `inbox.pending` / `lastAt` | 未读数 / `lastIncomingAt` | 观测用 |
| `batch.firstAt` / `prevAt` / `tier` / `reason` | 上一批的窗口起点 / 上一条入站时刻 | §5 |

`state.busy` / `state.silenced` / `state.deferred` 三支是纯函数的完整契约，由 `scripts/test-dispatcher.mjs` 覆盖；改接线顺序时先看这张表。

**段内入站不走这张表**：会话已经在「发言之后那一段」里（`inSegmentV2`：`runId > 0` 且状态 `observing` / `busy`）时，普通消息直接交给 `src/scheduling/scheduler.mjs`，由段内注入或 `checkMs` 回看开增量回合处理，不再经过积压阈值与 `planDispatch` 的忙判定（见 `docs/spec/SCHEDULING_SPEC.md` I6 与 D-020）。

## 4 决策顺序（`planDispatch`）

纯函数，无 IO。六步短路，先命中先返回：

| 序 | 条件 | 返回 | `queuedBecause` |
| --- | --- | --- | --- |
| 1 | `state.paused` | `defer`，`dueAt = now`，`waitMs = 0` | `'paused'` |
| 2 | `state.silenced` | `defer`，`dueAt = now`，`waitMs = 0` | `'silenced'` |
| 3 | `state.busy` | `defer`，`dueAt = now`，`waitMs = 0` | `'busy'` |
| 4 | `state.deferred.until > now` | `directed` → `wake`；否则 `defer` 到 `until` | 不设 |
| 5 | 合批窗口 > 0 | `defer`，`dueAt = now + window` | `'batch'` |
| 6 | 其余 | `wake`，`dueAt = now` | 不设 |

返回对象：`{ action, tier, dueAt, reason, batch: { from, to, count }, queuedBecause?, waitMs }`。`waitMs = max(0, dueAt - now)`。

`reason` 的推导（`reasonOf`）：

| 条件 | `reason` |
| --- | --- |
| `inbox.directed` | `'direct'` |
| `state.deferred.until > 0` | `'resume'` |
| 其余 | `'ambient'` |

合法取值登记在 `DISPATCH_REASONS = ['direct','ambient','resume','followup']`；`DISPATCH_QUEUE_REASONS = ['busy','batch','paused','silenced']`。`followup` 由时钟类唤醒 `followup` 自带（见 §7），不在 `reasonOf` 里推导。

### 4.4 写进提示词的那一层语义

台账记的是内部原因（`atMention` / `backlog` / `poke` …），提示词只写模型用得上的四类，由 `semanticWakeReason(reason)` 映射：

| 语义 | 来自哪些原因 | 模型该做的那件事 |
| --- | --- | --- |
| `direct` | `private` / `atMention` / `nameMention` / `question` / `poke` / `speaker` / `ownerRelay` | 有人在等它，认真回 |
| `followup` | `followup` | 刚说完话，回头看一眼要不要补 |
| `resume` | `resume` | 它自己约的「稍后再看」到点了 |
| `ambient` | 其余（积压、搭车、时钟、成员变化…） | 环境热闹，看情况参与 |

名字不再随平台或调度实现漂移：内部原因改名只影响台账与排障，不会改动模型看到的那句话。

## 5 合批窗口

窗口由 `windowOf({ policy, tier, now, batch })` 算出，`batchDelayMs` 落公式：

```
remaining = maxWaitMs - (now - firstAt)        // 从批首算起的绝对上限
remaining <= 0             → 0                 // 窗口到点，立刻叫
adaptiveDebounce === false → round(remaining)  // 不抖动：一律等到上限
last      = prevAt > 0 ? prevAt : firstAt      // 批内最后一条（首条就是批首）
quietLeft = quietMs - (now - last)             // 从最后一条算起的安静窗口
window    = round(min(remaining, max(0, quietLeft)))
```

四条边界：

- `firstAt` 缺省取 `now`，`prevAt` 缺省取 `0`（没有上一条时 `last` 取 `firstAt`）。
- 两个计时器同时跑：`quietMs` 从最后一条入站算起（追加重置），`maxWaitMs` 从批首算起（绝对上限），谁先到听谁的 —— 热闹群不会被无限续期。
- `quiet` 被 `maxWaitMs` 压住，配置写反（`quietMs > maxWaitMs`）不会让窗口超出上限。
- `adaptiveDebounce: false` 退化成「一律等到 `maxWaitMs`」，用于把抖动关掉的排查场景。

窗口参数两档各一组，读 `policy.batching[tier]`：

| 档 | 安静窗口 | 上限 |
| --- | --- | --- |
| `direct` | `directQuietMs` = 1200 | `directMaxWaitMs` = 3000 |
| `ambient`（idle） | `ambientQuietMs` = 8000 | `ambientMaxWaitMs` = 8000 |
| `ambient`（warm） | `ambientQuietMs` = 4000 | `ambientMaxWaitMs` = 8000 |
| `ambient`（hot） | `ambientQuietMs` = 2000 | `ambientMaxWaitMs` = 4000 |

表中的数值不是常量：`effectivePolicy()` 会按会话热度覆盖 ambient 那一组（见 §6.3）。热度只影响「多快叫它」与「多久能叫一次」，不改变谁能叫醒它。

`clock` 没有自己的窗口：`planDispatch` 只产出 `direct` / `ambient` 两个 tier，时钟类原因经 `tighterTier` 归入 ambient，按 ambient 组合批（`batchLimits(policy,'clock')` 也按 ambient 上限返回）。

## 6 两档 tier 与双桶预算

### 6.1 档位判定

`tierOf(reason)` 取冒号前的基名，再查两张表：

| 档 | 集合 | 成员 | 合批窗口 | 耗预算 |
| --- | --- | --- | --- | --- |
| `direct` | `DIRECT_WAKE_REASONS` | `private` `atMention` `ownerRelay` `speaker` | direct 组 | 是（direct 桶） |
| `clock` | `CLOCK_WAKE_REASONS` | `timeout` `resume` `followup` `idle` `scheduled` `admin` `silenceEnded` `roleRefresh` `bootstrap` | 按 ambient 组 | 否 |
| `ambient` | 其余（含 `poke`、未登记原因） | — | ambient 组 | 是（ambient 桶） |

两档之间没有第三档；同名原因带参数（`private:xxx`）按基名归类。

### 6.2 令牌桶

桶计**投递次数**，不按消息条数计：窗口里十句话合成一次投递，只花 1 个 token。

```
elapsed = now - bucket.at
grown   = refillMs > 0 ? elapsed / refillMs : capacity
tokens  = min(capacity, max(0, bucket.tokens) + grown)     // 保留小数
```

| 档 | 容量 | 回填间隔 |
| --- | --- | --- |
| `direct` | `directBudgetCapacity` = 3 | `directRefillMs` = 20000 |
| `ambient`（idle） | 3 | `3600000 / 4` = 900000 |
| `ambient`（warm） | 3 | `3600000 / 8` = 450000 |
| `ambient`（hot） | 3 | `3600000 / 12` = 300000 |

ambient 这一档按热度换桶：容量固定 3，回填间隔 = `3600000 / maxWakesPerHour[tier]`，即「每小时最多被它自己叫醒几次」直接写成配置，而不是让人从 refillMs 反推。读写两侧都用 `effectivePolicy()` 算出来的同一个桶——预算口和调度口各算一次会得到两个不同的桶。

三条不可省的细节：

- `tokens` 保留三位小数。取整会让「差一点就满」永远差一点，表现为桶打空后再也不恢复。
- 两档物理隔离：ambient 打空不影响 direct，热闹群不会把一条 @ 拖到几十秒后。
- 热度只换 ambient 的桶，不换 direct 的：有人找它这件事永远优先。
- 容量 ≤ 0 视为**不限额**，不是「禁止投递」：配置写坏不能把会话锁死。

### 6.3 打空后怎么处置

| 档 | 不允许时 | 台账 |
| --- | --- | --- |
| `clock`（`timeout` `resume` `bootstrap` `roleRefresh` `admin`） | 不进预算分支 —— 恢复与系统事件被拦住会让会话停在「到期且没有定时器」的死态 | — |
| `clock`（`followup` `idle` `silenceEnded` `probe`） | 按 ambient 桶算：这几类同样是系统自己想开口，不借时钟身份绕过限流；打空时与 ambient 同路（搭车重试） | `piggyback {key, reason}` |
| `direct` | **照常投递** + `wakeDirectOverflow++` | `directOverflow {key, reason, tokens}` |
| `ambient` | 不投递、不丢弃：`st.pendingAmbient = {reason, seq, at}`，只保留一个重试定时器，到点重排 `scheduleWakeV2(pending.reason)` | `piggyback {key, reason}` |

ambient 重试定时器的延迟 = `max(1000, min(600000, round(waitMs) || 5000))`；重复打空不叠加定时器。到点若「非时钟原因且未读已空」则跳过，不打扰。

投递失败要退回 token（`refundToken`），否则一次失败会把自己的重试卡住。桶状态落盘在 `state/session-runtime.json` 的 `wakePacing` 段，读侧视图 `pacingSnapshot` 只给控制台，模型看不到预算。

## 7 `deferred` / `resume` / `followup`

| 名字 | 谁产生 | 语义 | 档 | 耗预算 |
| --- | --- | --- | --- | --- |
| `deferred` | `turn_finish(terminal=deferred, until=…)` | 回合现在就结束，但到点要回来一趟 | — | — |
| `resume` | `armDeferredWakeV2` 的定时器 | `until` 到点，以时钟原因唤醒一次 | `clock` | 否 |
| `followup` | 回合收尾后的 `followup` 定时器（`scheduleFollowupV2`） | 回来补一次「还有没有落下的」检查 | `clock` | 否 |

延后回话的完整链路：

1. `POST /api/turn/finish` 收 `terminal=deferred`，读平台调度段的 `scheduling.turn.deferred`。
2. `enabled === false` → 直接降级成 `silent`，`until` 作废（平台没开就不许开）。
3. 否则 `parseUntil(until)`（`quiet:300s` / `after:5m` / 纯数字毫秒），再夹逼到睡眠租约的 `[wake.sleepMs.min, wake.sleepMs.max]`——延后回话与「下次什么时候来」用同一对边界，不再各存一份。
4. `turns.finish` 返回 `deferred:{untilAt, onEvent}`；接线调 `armDeferredWakeV2`，`setTimeout` 到点 `scheduleWakeV2(key,'resume')`。
5. 状态记在 `st.deferredWake = {untilAt, onEvent}`，**内存态**，进程重启不恢复。

`onEvent`：`directed`（只让被点名的消息提前打断）/ `any`（任何新消息都提前）。

`followup` 的触发点是回合收尾后的 `followup` 定时器（`scheduleFollowupV2`，间隔读 `socialV2.autoFollowupMs`，默认 30 秒）。它和 `resume` 一样是时钟类，不耗预算，也不参与合批。

冷场试探不在调度内核里：真正的试探在 `src/session/pace.mjs`，由 `spin.idle` 阶段的概率与冷却（调度段，两次试探的最小间隔）+ `reason === 'silenceEnded'` + `pace.probedAt` 判定，命中时 hold 原因为 `pace_probe`，走节奏闸门而不是调度内核。`reason === 'idle'` 与 `'proactive'` 分别取 `spin.idle` / `spin.proactive` 的概率与冷却。`DISPATCH_REASONS` 里因此没有 `probe`。

## 8 回合契约与 `turn_finish`

### 8.1 状态机

一次投递开一个回合，回合内所有步数记在同一个 `turnId` 上。收敛三级：

| 级 | 触发 | `via` |
| --- | --- | --- |
| 1 | 模型显式调 `turn_finish` | `explicit` |
| 2 | 收到 `turn/end` 事件 | `turn/end` |
| 3 | 到上限 | `deadline`（超时） |

同会话开新回合时，旧回合按 `unknown` + `via:'superseded'` 结掉；进程退出按 `unknown` + `via:'shutdown'`。两条超时：

| 常量 | 值 | 含义 |
| --- | --- | --- |
| `TURN_MAX_MS` | 300 000 | 单回合硬上限（从 `openedAt` 起算，不重置）；过程里不再有第二个静默窗口 |
| `DEFERRED_MAX_MS` | 600 000 | `until` 的绝对上限，平台 `maxQuietMs` 没写时用它 |

终态取值：`replied` `silent` `deferred` `failed` `timeout` `unknown`。前三个是「已表态」，后三个是异常收敛。

### 8.2 `POST /api/turn/finish`

| 项 | 内容 |
| --- | --- |
| 方法/路径 | `POST /api/turn/finish` |
| 必需头 | `x-agent-token`（缺 → 403「收尾必须携带 agent token」） |
| 校验顺序 | agent token → `v2SessionAllowed` → `v2ToolEnabled('turnFinish')` → `terminal` 取值 |
| 请求体 | `{ key, terminal, readThroughSeq?, until?, onEvent? }` |
| 成功响应 | `{ ok, key, terminal, readThroughSeq, deferred: {untilAt,onEvent} \| null }` |
| 无在途回合 | 409「当前没有进行中的回合」 |

`terminal` 只认三值：`replied`（说了话）、`silent`（看过不说）、`deferred`（稍后再说）；其它值 400。

`readThroughSeq` 的语义是**已展示连续水位**：只认模型真的看到过的连续区间，不传就不推进，不替模型猜。它和 `inbox` 的 `deliveredSeq` 是同一套 seq，成功后由 `acknowledgeMessagesV2` 一次性消费未读。

成功后附带：`st.lastActionAt = now`、`wakeConfig.noActionCount = 0`、`ensureWakeableV2`（保证下一次唤醒有触发条件）、落盘。

### 8.3 没有表态时

回合超时收敛为 `timeout`（`via:'deadline'`）或无活动收敛（`via:'lease'`）。这两种情况不会吞掉未读：未读还在缓冲里，下一次唤醒会把它们重新算进 `inbox.pending`。模型既没发消息也没调 `turn_finish` 时，台账里只会多一行 `unknown`/`timeout`，不会被当成「说过了」。

## 9 参数表

全部在 `config.json` 的 `socialV2.wake` 下，`resolveSchedulingPolicy` 负责校验与补默认；非法值回落默认，不报错。

| 键 | 默认 | 作用 | 边界 |
| --- | --- | --- | --- |
| `adaptiveDebounce` | `true` | 窗口是否随消息间隔抖动 | `false` → 一律等满上限 |
| `directQuietMs` | `1200` | direct 安静窗口（距最后一条） | 被 `directMaxWaitMs` 压住 |
| `directMaxWaitMs` | `3000` | direct 窗口上限（距批首） | > 0 |
| `ambientQuietMs` | `4000` | ambient 安静窗口（距最后一条） | 被 `ambientMaxWaitMs` 压住 |
| `ambientMaxWaitMs` | `8000` | ambient 窗口上限（距批首） | > 0 |
| `directBudgetCapacity` | `3` | direct 桶容量 | ≤ 0 = 不限额 |
| `directRefillMs` | `20000` | direct 回填间隔 | ≤ 0 = 一次回满 |
| `ambientBudgetCapacity` | `6` | ambient 桶容量 | ≤ 0 = 不限额 |
| `ambientRefillMs` | `300000` | ambient 回填间隔 | ≤ 0 = 一次回满 |
| `backlogEnabled` | `true` | 堆积补看开关 | — |
| `backlogWakeAfter` | `3` | 积压几条触发 | 正整数 |
| `backlogQuietMs` | `60000` | 积压静默多久触发 | 毫秒 |

不在这张表里的两项：

- `scheduling.turn.deferred { enabled }` 属于平台调度（回合组），见 `docs/spec/PROFILES_MODEL.md`；延后回话的时长上下界不单独配置，沿用 `wake.sleepMs`。
- 回合的三个超时是内核常量（`src/turn/index.mjs`），没有配置面。

## 10 台账与三条运维命令

### 10.1 `state/scheduling.jsonl`

封顶 5000 行，行形 `{ at: ISO, kind, ...fields }`，共 5 种 `kind`：

| `kind` | 何时写 | 字段 |
| --- | --- | --- |
| `deliver` | 每次真正投递 | `key` `reason` `tier` `latencyMs` `queuedBecause` `queueMs` `batchSize` |
| `directOverflow` | direct 桶打空仍投递 | `key` `reason` `tokens` |
| `piggyback` | ambient 搭车补发 | `key` `reason` |
| `overflow` | 未读溢出被裁 | `key` `count` `fromSeq` `toSeq` |
| `backlog` | 堆积触发 | `key` `count` `unread` |

`deliver` 的四个派生字段是排障主入口：`latencyMs = now - lastIncomingAt`（首条入站到开口）、`queuedBecause`（`busy` / `ambient-budget`，没排队就是 `null`）、`queueMs`（在队列里待了多久）、`batchSize`（这一次投递合了几条）。

### 10.2 三条命令

| 命令 | 读什么 | 输出 | 退出码 |
| --- | --- | --- | --- |
| `node scripts/stat-turnlog.mjs [--since ISO] [--file path]` | `state/turn-log.jsonl` + `.1` | `via` / `terminal` 分布、步数与工具调用、时长与 `promptChars` 的 n/mean/p50/p90/max、按唤醒原因分组的步数 | 0 |
| `node scripts/measure-message-link.mjs [--since ISO] [--sessions N] [--out path]` | `token-usage.jsonl`、`scheduling.jsonl`、`prompt-budget.jsonl`、`turn-log.jsonl`，外加 DSH 会话归档（zstd） | 基线 JSON（默认 `state/message-link-baseline.json`）+ 控制台摘要 | 0 |
| `node scripts/audit-prompt-behavior.mjs [--days 7] [--json]` | `state/turn-archive.jsonl` + `.1` | 按叫醒原因的回不回率与步数、分条数与单条字数分布、总结腔/主持人腔命中、各类别提示词平均字数与折叠占比 | 0 |
| `node scripts/inbox-parity.mjs [--json] [--limit N]` | `state/session-runtime.json` 的 unread 与 `state/inbox/<key>/` 事件流 | 逐会话对账：缓冲末 seq / 事件流末 seq / 样本数 / 缺事件 / 摘要覆盖 / 正文不符 | 有差异 1 |

`stat-turnlog` 只读，不改任何文件；`measure-message-link` 是唯一会写 `state/` 的那个，只写基线 JSON；`inbox-parity` 只读，差异用退出码表达，适合挂进巡检。

## 11 指标与反向指标

正向（`deliver` 与 `turn-log` 的派生量）：

| 指标 | 口径 | 目标 |
| --- | --- | --- |
| direct 延迟 P90 | `deliver.latencyMs` 里 `tier='direct'` 的 P90 | < 3s（窗口上限 3s + 一次投递） |
| 合批率 | `deliver.batchSize` 的 P50 | > 1（合并生效） |
| 排队时长 P90 | `deliver.queueMs` 的 P90 | 远小于 1 个窗口 |
| 预算熔断 | `directOverflow` 计数 | 0 |
| 搭车补发 | `piggyback` 占比 | 有但不连续成串 |
| 收尾表态率 | `turn-log.terminal ∈ {replied,silent,deferred}` 占比 | 接近 1 |
| 影子一致 | `inbox-parity` 差异会话数 | 0 |

反向（出现就说明调过头）：

- `queuedBecause:'busy'` 占比高 → 回合太长或收敛太慢，先查 `turn-log` 的 `via` 分布，别急着调窗口。
- `batchSize` P90 很大且 `latencyMs` 贴着上限 → 窗口偏大，群聊变「一次性播报」。
- `piggyback` 连续成串 → ambient 桶容量偏小或回填间隔偏大。
- `directOverflow` 非 0 → 不是限流信号，是异常熔断信号：先查为什么 direct 唤醒这么密。
- `terminal='silent'` 突增 → 平台行为 `wake` 组或语感提示词的问题，不是调度的问题。
- `terminal='unknown'` / `via='deadline'` 突增 → 模型不表态，查 `turn_finish` 是否被工具开关挡住。

## 12 维护约定

| 要改的东西 | 改哪里 | 必须一起改 |
| --- | --- | --- |
| 窗口公式或边界 | `src/scheduling/batching.mjs` | `scripts/test-dispatcher.mjs`、本文 §5 |
| 预算规则 | `src/scheduling/pacing.mjs` | `scripts/test-scheduling.mjs`、本文 §6 |
| 新增唤醒原因 | `src/scheduling/policy.mjs` 的两张集合 + `dispatcher.mjs` 的 `DISPATCH_REASONS` | 本文 §6.1 的表、`docs/spec/MESSAGE_LINK.md` 的原因表 |
| 新增台账字段 | `src/bridge.js` 的 `noteSchedulingEvent` 调用点 | 本文 §10.1、`scripts/measure-message-link.mjs` |
| 回合超时 | `src/turn/index.mjs` 三个常量 | `scripts/test-turn-contract.mjs`、`scripts/test-turn-log.mjs`、本文 §8 |

三条硬约定：

1. 窗口公式只在 `batching.mjs` 写一次，别在接线里再算一遍。
2. 预算只在投递口扣（`deliverPrompt` 之前），别在决策时预扣：决策时还不知道这次投递会不会被 busy 挡回。
3. 台账只追加不重写；`state/scheduling.jsonl` 由 `createCappedLogger` 轮转，别手写这个文件。

## 13 相关文档

- `docs/spec/MESSAGE_LINK.md`：链路契约与端点索引。
- `docs/spec/PROFILES_MODEL.md`：`scheduling.turn.deferred`、`style.md` 与 `mechanics.md` 的归属。
- `docs/design/SESSION_UNIFICATION.md`：回合状态机、`turn-log.jsonl`、游标。
- `docs/design/MESSAGE_LINK_REWORK.md`：批次划分与验收口径。
