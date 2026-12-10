# 消息调度（唤醒 / 合批 / 预算 / 回合收尾）

> 状态：✅ 现行（B0–B6 已落地）。参数解析在 `src/scheduling/policy.mjs`，决策在 `src/scheduling/scheduler.mjs`（会话调度状态机），接线在 `src/bridge.js` 的 `scheduleWakeV2` / `deliverPrompt`，回合在 `src/turn/index.mjs`。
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
| 调度内核 | `src/scheduling/`（`scheduler` / `batching` / `pacing` / `policy` / `heat` / `steer` / `cursor`） | 何时叫、等多久、算不算额度、能不能插进当前回合 |
| 接线 | `src/bridge.js` 的 `scheduleWakeV2` / `sendWakePromptV2` / `deliverPrompt` | 定时器、待唤醒队列、台账、投递 |
| 回合 | `src/turn/index.mjs` + `src/observability/turn-log.mjs` | 一次投递怎么收尾、写哪行台账 |

参数归属只有两条链：**行为**（`behavior.*`，可被会话覆盖，走 `src/session/behavior.mjs` 解析）与**调度**（平台档案的 `scheduling` 段，经 `resolveSchedulingConfig` / `toEnginePolicy` 解析成引擎策略）。两边不互相兜底。

## 3 一次唤醒的完整链路

`scheduleWakeV2(key, reason, promptOpts)` 是唯一入口，它只做分流，判定交给调度器：

| # | 判定 | 结果 | 代码 |
| --- | --- | --- | --- |
| 1 | `socialV2.enabled === false`，或 `socialV2.paused` | 丢弃并记 `drop`（`because` = `disabled` / `paused`），不进调度器 | `src/bridge.js:15874` |
| 2 | `promptOpts.delayMs > 0`（预算回填、退避） | `wakeScheduler.retry(key, { at, reason, tier })`：到点重排，不占合批窗口 | 同上 |
| 3 | 其余 | `wakeScheduler.inbound(key, { tier, reason, priority, immediate })` | 同上 |
| 4 | 开回合前的准入 | `openTurn` 回调依次查 `socialV2.enabled` / `paused`、手动静默、定时静默、`roleRefresh` 去重、`isConversationBusyV2`；不通过就退预算并按 `denyCode` 记账 | `src/bridge.js:12754` |
| 5 | 投递 | 准入通过后 `deliverWakeV2` 组装提示词并投递，沿用 `opening` 时预扣的那笔预算 | `src/bridge.js:12799` |

`immediate` 只来自运营与定时触发：它让这一枪跳过合批窗口直接开。其余一律先进状态机，由 §4 的状态分派决定「立刻开 / 等窗口 / 插进当前回合 / 等它说完」。

调度器只拿到这些：`policy`（每次现取平台调度段）、`ledger`（台账）、`takeBudget`、`openTurn`、`alive`（忙的定义只有 `isConversationBusyV2` 一份）、`inject`（往在途回合塞消息）。它不读静默配置、不自己挂定时器细节，判定结果以 `openTurn` 的 `{ ok, busy, denyCode }` 回到状态机。

状态与迁移由 `scripts/test-scheduling-engine.mjs` 覆盖；合批公式、预算桶、游标这些纯函数由 `scripts/test-scheduling.mjs` 覆盖。改接线顺序时先看这两份。

**段内入站不吃合批窗口**：会话已经在「发言之后那一段」里（`inSegmentV2`：`runId > 0` 且状态 `observing` / `busy`）时，普通消息直接交给 `src/scheduling/scheduler.mjs`，由段内注入或内核 30 秒回看（`RUN_CHECK_MS`）开增量回合处理，不再重新等窗口（见 `docs/spec/SCHEDULING_SPEC.md` I6 与 D-020）。

## 4 决策：会话调度状态机

一个会话任一时刻只处于一个状态、只有一个到期时间，`inbound` 按状态分派，没有第二套判定：

| 当前状态 | 收到入站时怎么办 | 台账 |
| --- | --- | --- |
| `idle` / `suspended` | 算窗口（§5）：为 0 就进 `opening` 立刻开；否则进 `delaying` 等窗口 | `plan { dueAt }` |
| `delaying` | 新事件能升档（direct 压 ambient）或把到期提前，就重排；否则只记等待 | `plan { upgrade }` / `defer { because: 'batch' }` |
| `busy` | `steerDecision` 判能不能插进当前回合：能就注入，不能就等回合结束 | `steer` / `defer { because: 'busy' }` |
| `observing` | 段内直接注入；注入不进就立刻开增量回合 | `inject { continuity }` |
| `held` | direct 立刻开；ambient 等 hold 到期 | `defer { because: 'held' }` |

`opening` 才是真开回合：领预算（`takeBudget`）→ 开回合（`openTurn`）。开不出来时：

| 情况 | 处置 | 台账 |
| --- | --- | --- |
| 预算不给，但给了 `retryAt` | 进 `delaying` 等到 `retryAt`，不丢这一枪 | `deny { code: 'ambient-budget' }` |
| 预算不给，没有 `retryAt` | 回 `idle` | `deny` |
| 回合还在跑，`tier === 'direct'` | 先塞进在途回合 | `queue { because: 'busy' }` |
| 回合还在跑，塞不进去 | 指数退避重排（1s 起、翻倍、封顶 30s），保证会话始终有一只定时器接着 | `piggyback` |
| 准入拒绝 | 回 `idle`（段内则留在 `observing`） | `deny { code: denyCode }` |

`busy` 带 20 秒租约：到点确认真的还有回合在跑，没有就按 `stale_busy` 收回重排，不停在「没有回合、也没有定时器」的态里。

`reason` 就是触发面给的原因（`private` / `atMention` / `backlog` / `resume` / `followup` / `proactive` …），档位由 `tierOf(reason)` 归类；调度器不重写原因，只把它折进下一次开口。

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

窗口由 `scheduler.mjs` 的 `windowDelay(policy, tier, event)` 算出，只读 `policy.batching[tier]` 的两个键：

```
quietMs   = max(0, batching[tier].quietMs)
maxWaitMs = max(0, batching[tier].maxWaitMs)
两个都为 0        → 0                          // 直接开，不进窗口
remaining = maxWaitMs - (now - firstAt)       // 从批首算起的绝对上限
remaining <= 0    → 0                          // 窗口到点，立刻叫
quietMs === 0     → max(0, remaining)          // 只靠上限
last      = event.at ?? now                    // 批内最后一条
quiet     = min(quietMs, maxWaitMs)
window    = round(max(0, min(remaining, quiet - (now - last))))
```

四条边界：

- `firstAt` 缺省取 `now`，`last` 缺省取 `now`（没有更新的入站时按当前时刻算）。
- 两个计时器同时跑：`quietMs` 从最后一条入站算起（追加重置），`maxWaitMs` 从批首算起（绝对上限），谁先到听谁的 —— 热闹群不会被无限续期。
- `quiet` 被 `maxWaitMs` 压住，配置写反（`quietMs > maxWaitMs`）不会让窗口超出上限。
- `immediate`（运营 / 定时触发）直接返回 0，不进窗口。

窗口参数两档各一组，读 `policy.batching[tier]`：

| 档 | 安静窗口 | 上限 |
| --- | --- | --- |
| `direct` | 0 | 0（被直接找上门不等窗口，`toEnginePolicy` 写死） |
| `ambient` | `batch.quietMs`（v2 预设 8000） | `batch.maxWaitMs`（v2 预设 8000） |

`effectivePolicy()` 会按会话热度覆盖 ambient 那一组：`hot` 收成 2000 / 4000，`idle` 把安静窗放到 8000、上限不变（见 §6.3）。热度只影响「多快叫它」与「多久能叫一次」，不改变谁能叫醒它。

`clock` 不是独立档位：它按 ambient 组算窗口，`batchLimits(policy,'clock')` 也返回 ambient 那一组。`src/scheduling/batching.mjs` 里的 `batchDelayMs()` 是同一公式的纯函数版本，只被测试直接调用。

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
| `direct` | 3 | 20000 |
| `ambient`（idle / warm / hot 共用一只桶） | 3 | `3600000 / budget.wakesPerHour`（v2 预设 12 → 300000） |

ambient 这一档的量由 `budget.wakesPerHour` 一个数决定：回填间隔 = `3600000 / wakesPerHour`，即「每小时最多被它自己叫醒几次」直接写成配置，而不是让人从 refillMs 反推；容量取 `heat.ambientCapacity`（默认 3），`wakesPerHour = 0` 视为不限。读写两侧都用 `effectivePolicy()` 算出来的同一个桶——预算口和调度口各算一次会得到两个不同的桶。

三条不可省的细节：

- `tokens` 保留三位小数。取整会让「差一点就满」永远差一点，表现为桶打空后再也不恢复。
- 两档物理隔离：ambient 打空不影响 direct，热闹群不会把一条 @ 拖到几十秒后。
- 热度只换 ambient 的桶，不换 direct 的：有人找它这件事永远优先。
- 容量 ≤ 0 视为**不限额**，不是「禁止投递」：配置写坏不能把会话锁死。

### 6.3 打空后怎么处置

| 档 | 不允许时 | 台账 |
| --- | --- | --- |
| `clock`（`timeout` `resume` `bootstrap` `roleRefresh` `admin`） | 不进预算分支 —— 恢复与系统事件被拦住会让会话停在「到期且没有定时器」的死态 | — |
| `clock`（`followup` `idle` `silenceEnded` `probe`） | 按 ambient 桶算：这几类同样是系统自己想开口，不借时钟身份绕过限流；打空时与 ambient 同路 | `deny { code: 'ambient-budget', retryAt }` |
| `direct` | **照常投递** + `wakeDirectOverflow++` | `directOverflow {key, reason, tokens}` |
| `ambient` | 不投递、不丢弃：进 `delaying` 等到 `retryAt`（`now + max(1000, waitMs)`）再开一枪 | `deny { code: 'ambient-budget', retryAt }` |

打空既不是丢弃也不是搭车：调度器把到期时间推到 `retryAt`，这一枪的内容原样留着，到点直接 `fireOpening`（重试不重复领预算）。`piggyback` 记的是另一件事——回合还在跑、又塞不进去，那一枪按指数退避重排（见 §4）。

投递失败要退回 token（`refundToken`），否则一次失败会把自己的重试卡住。桶状态落盘在 `state/session-runtime.json` 的 `wakePacing` 段，读侧视图 `pacingSnapshot` 只给控制台，模型看不到预算。

## 7 `deferred` / `resume` / `followup`

| 名字 | 谁产生 | 语义 | 档 | 耗预算 |
| --- | --- | --- | --- | --- |
| `deferred` | `turn_finish(terminal=deferred, until=…)` | 回合现在就结束，但到点要回来一趟 | — | — |
| `resume` | 调度器收到 `finished(terminal='deferred', until)`：进 `held` 挂 `holdUntil`，到点以 `resume` 叫一次 | 到点回来这一趟 | `clock` | 否 |
| `followup` | 语感层的 hold（`pace.retryAt`）到点后 `scheduleWakeV2(key,'followup')`（`src/bridge.js:13875`） | 回来补一次「还有没有落下的」检查 | `clock` | 否 |

延后回话的完整链路：

1. `POST /api/turn/finish` 收 `terminal=deferred`，读平台调度段的 `scheduling.turn.deferred`。
2. `enabled === false` → 直接降级成 `silent`，`until` 作废（平台没开就不许开）。
3. 否则 `parseUntil(until)`（`quiet:300s` / `after:5m` / 纯数字毫秒），先夹逼到 `[DEFERRED_MIN_MS, DEFERRED_MAX_MS]`（60 000–600 000，`src/turn/index.mjs`），接线再按睡眠租约 `wake.sleepMs`（默认 5 分钟–2 小时）夹一次。
4. `turns.finish` 返回 `deferred:{untilAt, onEvent}`；接线把它交给调度器的 `finished(key, { terminal: 'deferred', until })`，调度器进 `held` 挂 `holdUntil`，记 `hold { deferred: true }`。
5. 到点 `fire` 看到 `held` 里带着 `deferred`，就以 `resume` 开回合，记 `hold_end { resume: true }`；没带 `deferred` 的 `held` 直接转 `suspended`。

`onEvent`：`directed`（只让被点名的消息提前打断）/ `any`（任何新消息都提前）。

`followup` 是节奏闸门 hold 之后补的那一枪：`paceVerdict` 判 `hold` 时接线先 `abortWake` 让调度器收回这一枪，再按 `pace.retryAt` 调 `scheduleWakeV2(key,'followup',{ delayMs })`。它和 `resume` 一样是时钟类，不耗预算，也不参与合批。

冷场与主动开话题由桥接的冷场计时器排期（`afterMs` 到点才排一枪，重排间隔为 `cooldownMs` 均值的 0.5–1.5 倍随机），是否真的开口由 `paceVerdict` 按 `probability` 掷**一次**骰决定：`spin.idle.{afterMs,probability,cooldownMs,retryAfterMs,maxProbes}` 管「刚聊完的试探」，`spin.proactive.{afterMs,probability,cooldownMs}` 管「长时间没人时主动开话题」。会话处在睡眠租约（`wake.sleepUntil` 或 `wake.infinite`）时这两类都不排；真实来电（@ / 私聊 / 关键词，由触发面决定）照常叫醒。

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
| `DEFERRED_MIN_MS` / `DEFERRED_MAX_MS` | 60 000 / 600 000 | `until` 的绝对上下界；接线再按 `wake.sleepMs` 的租约夹一次（§7） |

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

全部在平台档案的 `scheduling` 段（`profiles/platforms/<id>/platform.yml`），`resolveSchedulingConfig` 校验、`toEnginePolicy` 摊成引擎策略；不在 `SCHEDULING_SCHEMA` 表里的键直接报错，不做旧键映射。

| 键 | 默认（social-v2） | 作用 | 边界 |
| --- | --- | --- | --- |
| `batch.quietMs` | `8000` | ambient 安静窗口（距最后一条） | 被 `batch.maxWaitMs` 压住 |
| `batch.maxWaitMs` | `8000` | ambient 窗口上限（距批首） | > 0 |
| `presence.quietMs` | `10000` | 在场申请里「最后一条来信后静多久才叫醒」的缺省 | 0 = 立刻 |
| `budget.wakesPerHour` | `12` | 每小时最多被叫醒几次，换算成 ambient 桶的回填间隔 | 0 = 不限 |
| `budget.sendPerMinute` | `8` | 每分钟最多发几批 | 0 = 不限 |
| `budget.proactivePerHour` | `12` | 自己开口那类发送的小时上限 | 0 = 不限 |
| `pacing.cooldownMs` | `0` | 两次开口的最小间隔 | 毫秒 |
| `pacing.replyDelayMs` | `{1200, 3000}` | 回复前等待 | 毫秒区间 |
| `pacing.skipProbability` | `0` | 积压越多越容易先不说话 | 概率 |
| `steer.gapMs` | `800` | 两条插入之间的最小间隔 | 毫秒 |
| `steer.maxPerTurn` | `3` | 一次回合最多插几条 | 0 = 一律等回合结束 |

`direct` 档的窗口与预算桶是派生值，不单独配置：窗口恒 0 / 0，桶容量 3、回填 20 秒（`src/scheduling/config.mjs` 的 `toEnginePolicy`）。

不在这张表里的两项：

- `scheduling.turn.deferred { enabled }` 属于平台调度（回合组），见 `docs/spec/PROFILES_MODEL.md`；延后回话的时长上下界不单独配置，沿用 `wake.sleepMs` 与 §7 的内核常量。
- 回合的三个超时是内核常量（`src/turn/index.mjs`），没有配置面。

## 10 台账与三条运维命令

### 10.1 `state/scheduling.jsonl`

封顶 5000 行，行形 `{ at: ISO, kind, ...fields }`。`kind` 由调度器与接线两侧写，排障先看这几组：

| 组 | `kind` | 何时写 |
| --- | --- | --- |
| 入队与等待 | `plan`（`dueAt` / `upgrade` / `retry` / `carry`）、`defer`（`because` = `batch` / `busy` / `held`） | 进合批窗口、被挡回、回合忙时重排 |
| 开口与回合 | `open`、`turn_start`、`turn_end`、`speak`、`inject`、`steer`、`deny`、`queue`、`piggyback` | 开回合、插入与注入、准入或预算拒绝 |
| 段与在场 | `run_start`、`run_end`、`continuity_open`、`hold`、`hold_end`、`run_check`、`presence_open`、`presence_wake`、`presence_close`、`presence_armed` | 一段的起止、在场窗口的申请 / 到点 / 关闭 |
| 睡眠与退场 | `sleep`、`sleep_end`、`suspend`、`abort`、`forget` | 睡眠租约排期、到点与收回 |
| 投递 | `deliver`、`directOverflow`、`drop`（`because` = `disabled` / `paused` …）、`pace`、`ambient`、`backlog`、`overflow` | 真正投递、预算熔断、丢弃与节奏判定 |

`deliver` 的派生字段是排障主入口：`latencyMs = now - lastIncomingAt`（首条入站到开口）、`heat`（这一枪按哪一档热度算）、`queuedBecause`（`batch-window` / `retry` / `busy-batch` / `busy-busy` / `busy-held` / `defer` / `ambient-budget`，没排队就是 `null`）、`queueMs`（在队列里待了多久）、`batchSize`（这一次投递合了几条）。

在场窗口兑现时写 `presence_wake`（`key` `reason` `purpose` `windowMs` `quietMs` `waitedMs`）——它是「这次是被在场窗等到的」唯一凭证。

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
| direct 延迟 P90 | `deliver.latencyMs` 里 `tier='direct'` 的 P90 | < 1s（direct 不进合批窗口） |
| 合批率 | `deliver.batchSize` 的 P50 | > 1（合并生效） |
| 排队时长 P90 | `deliver.queueMs` 的 P90 | 远小于 1 个窗口 |
| 预算熔断 | `directOverflow` 计数 | 0 |
| 忙时重排 | `piggyback` 占比 | 有但不连续成串 |
| 收尾表态率 | `turn-log.terminal ∈ {replied,silent,deferred}` 占比 | 接近 1 |
| 影子一致 | `inbox-parity` 差异会话数 | 0 |

反向（出现就说明调过头）：

- `queuedBecause` 里 `busy-*` 占比高 → 回合太长或收敛太慢，先查 `turn-log` 的 `via` 分布，别急着调窗口。
- `batchSize` P90 很大且 `latencyMs` 贴着上限 → 窗口偏大，群聊变「一次性播报」。
- `piggyback` 连续成串 → 回合迟迟不收尾、插不进也开不出，先查回合收敛而不是调度。
- `directOverflow` 非 0 → 不是限流信号，是异常熔断信号：先查为什么 direct 唤醒这么密。
- `terminal='silent'` 突增 → 平台行为 `wake` 组或语感提示词的问题，不是调度的问题。
- `terminal='unknown'` / `via='deadline'` 突增 → 模型不表态，查 `turn_finish` 是否被工具开关挡住。

## 12 维护约定

| 要改的东西 | 改哪里 | 必须一起改 |
| --- | --- | --- |
| 窗口公式或边界 | `src/scheduling/scheduler.mjs` 的 `windowDelay` | `scripts/test-scheduling.mjs`（公式）、`scripts/test-scheduling-engine.mjs`（状态机）、本文 §5 |
| 预算规则 | `src/scheduling/pacing.mjs` | `scripts/test-scheduling.mjs`、本文 §6 |
| 新增唤醒原因 | `src/scheduling/policy.mjs` 的两张集合 + `src/scheduling/heat.mjs` 的 `bucketTierOf` | 本文 §6.1 的表、`docs/spec/MESSAGE_LINK.md` 的原因表 |
| 新增台账字段 | `src/bridge.js` 的 `noteSchedulingEvent` 调用点 | 本文 §10.1、`scripts/measure-message-link.mjs` |
| 回合超时 | `src/turn/index.mjs` 三个常量 | `scripts/test-turn-contract.mjs`、`scripts/test-turn-log.mjs`、本文 §8 |

三条硬约定：

1. 窗口公式只在 `scheduler.mjs` 的 `windowDelay` 写一次，别在接线里再算一遍。
2. 预算只在 `opening` 前由调度器的 `takeBudget` 预扣一次，投递口沿用 `st.wakeBudget`；被准入闸门拒掉要 `refundWakeBudgetV2` 退回，别在决策时重复扣。
3. 台账只追加不重写；`state/scheduling.jsonl` 由 `createCappedLogger` 轮转，别手写这个文件。

## 13 相关文档

- `docs/spec/MESSAGE_LINK.md`：链路契约与端点索引。
- `docs/spec/PROFILES_MODEL.md`：`scheduling.turn.deferred`、`style.md` 与 `mechanics.md` 的归属。
- `docs/design/SESSION_UNIFICATION.md`：回合状态机、`turn-log.jsonl`、游标。
- `docs/design/MESSAGE_LINK_REWORK.md`：批次划分与验收口径。
