# SCHEDULING_SPEC — 调度内核规格（v1 草案）

> 状态：草案，2026-11-26。等确认后按 [SCHEDULING_TASKS.md](../design/SCHEDULING_TASKS.md) 分批实施。
> 上游：[SCHEDULING_AUDIT.md](../design/SCHEDULING_AUDIT.md)（问题清点）、[PRESENCE_V2_LIKE.md](../design/PRESENCE_V2_LIKE.md)（QQ 目标态）。
> 本文只定义**机制与契约**，不含平台手感值；手感值全部落在预设与平台档案里（§5、§6）。
> 开发规范：[DEVELOPMENT_RULES.md](./DEVELOPMENT_RULES.md)——不留技术债、新旧不并存。本文不写、也不允许实现任何「读旧键 / 双写 / legacy 开关」的过渡层。

## 0. 目标、非目标与「一致」的定义

### 0.1 目标

1. **平台中立**：内核只提供机制。QQ / Telegram / Discord / 未来平台都用同一套机制，差异只在平台档案。
2. **默认即好用**：新平台只写 4 个必填键（id / label / segments / conversationTypes）就能跑；不写任何调度配置时取内核默认预设（判定规则见 §6.1）。
3. **QQ 默认约等于 social-v2**：在真实群聊里，感知上的「在场感、接话时机、发言密度」与 v2 基本一致，且修掉 v2 的阻塞缺点。
4. **可调**：同一套机制通过 preset + 少量覆盖，能表达 `social-v1`（一代：每条消息即时反应、文本直发）与 `social-v2`（二代：稀疏唤醒 + 回合内保持与观察、工具发言）两档，以及中间的任意组合。
5. **可解释**：任何一次「说 / 不说」都能在台账里指出是哪条判据、哪个参数、哪个时刻决定的。

### 0.2 非目标

- 不追求「像人」的文案技巧（语气、表情选择属于 style 提示词与投递策略，不属于调度）。
- 不引入第二个回合引擎；回合契约（`src/turn/index.mjs`）保持不变。
- 不做跨会话协调（多群互相让路）。
- 不做学习/自适应调参（只做可观测，调参由人决定）。

### 0.3 「与 v2 基本一致」的可验收定义

不比较代码，只比较**可测行为**。同一活跃群、连续 24h：

| 指标 | v2 实测 | social-v2 目标 | 采集点 |
| --- | --- | --- | --- |
| 回合数/小时 | 4.4 | 4–6 | turn-log.jsonl |
| 每次发言条数 p50 | 2 | ≥2 | outbound.jsonl |
| 发言回合占比 | 27% | 25–40% | turn-log.jsonl |
| 唤醒→首条 p50 | 28.6s | ≤10s | scheduling.jsonl |
| 在场覆盖率（有人说话后 120s 内本会话处于开放回合的比例） | 未测（估计高） | ≥60% | 新增 `presence.jsonl` |
| 连续参与率（同一话题内第二次发言的比例） | 未测 | ≥35% | 新增 |
| 忙时回应 p90（引导送达回合内） | 阻塞到回合结束（可达数分钟） | ≤5s（steer 引导） | scheduling.jsonl `steer` |

「在场覆盖率」与「连续参与率」是新增指标，因为 v2 与 nexus 的差别主要不在次数而在**是否一直在场**：v2 用 5 分钟阻塞等待换来高覆盖率，nexus 用离散回合换来低覆盖率。只盯「唤醒次数 ≤12/h」会在上限内反复横跳却不改善观感（实测 9.47/h 仍显冷淡）。

## 1. 概念模型

| 概念 | 定义 | 现状对应 |
| --- | --- | --- |
| **事件** | 平台来的不可变输入（消息/拍一拍/成员变化/通知），带 `seq` | `src/inbox/index.mjs` |
| **会话** | `<platform>:<type>:<id>`，跨回合持久 | `src/session/key.mjs` |
| **回合** | 一次模型调用周期，有且只有一个在途 | `src/turn/index.mjs` |
| **在场** | 会话处于「回合开放」或「保持窗口内」的状态 | 部分：`pace.presenceUntilAt`（只对 backlog 生效） |
| **观察** | 发言后仍不离开、继续接收注入的一段窗口 | 缺失（只有 30s 后新开回合的 followup） |
| **引导** | 在长任务途中把高优先级消息插进当前回合（next-step） | 部分：`injectMidTurnV2` 只在 hot/direct 时尽力而为 |
| **投递** | 把一段模型输出变成平台消息序列 | `src/outbox/index.mjs` |
| **预算** | 每小时允许「开口」的次数，按档位 | `src/scheduling/heat.mjs` |
| **预设** | 一组参数打包，`preset` 名 + 覆盖 | 缺失 |

## 2. 会话调度状态机

**一个会话任一时刻处于且仅处于一个状态**。取代现状的「5 只定时器 + 5 个待决槽 + 靠「都不在」做守卫」的隐式状态。

实现：`src/scheduling/scheduler.mjs`；迁移表的逐条测试在 `scripts/test-scheduler.mjs`。

```
                 ┌──────────── event(direct) ────────────┐
                 │                                        ▼
  idle ──event──▶ delaying ──窗口到──▶ opening ──▶ busy ──发言──▶ observing
   ▲                │  ▲                  │            │            │
   │                │  └─ event(升级) ─────┘            │            │ 观察到期
   │                │                                  │ 无输出      │
   │                └──── 预算耗尽/静默 ────────────────┘            ▼
   └──────────────────────── suspended ◀── 退场 ──────────────── held(在场保持)
```

### 2.1 状态定义

| 状态 | 含义 | 进入条件 | 离开条件 |
| --- | --- | --- | --- |
| `idle` | 无待办，等事件 | 初始 / 退场 | 任何触发事件 |
| `delaying` | 已在合批窗口里等 | 触发但未到 `batch` 截止 | 窗口到 → opening；更高优先级事件 → 重算窗口 |
| `opening` | 正在开回合（准入 + 预算 + 建会话） | 窗口到 | 成功 → busy；被拒 → idle 并记 `deny` |
| `busy` | 回合在飞 | 回合 open | 回合结束 → observing |
| `observing` | 发言后仍在场，接收注入 | 回合内有发言且观察开关开 | 观察到期 → held；再有消息 → 延长（不超过上限） |
| `held` | 「稍后再说」的等待位（没有在途回合） | 回合以 `deferred` 收尾且带 `until` | 到点 → opening（resume）；期间 direct 事件 → 立刻 opening |
| `suspended` | 主动退场（潜水） | 保持到期 / 模型选 silent / 预算耗尽 | 任何触发事件 |

**关键取舍**：`observing` 与 `held` 都**不新建回合**，它们复用当前回合或只是「保持会话可被注入」。这修掉 v2 的阻塞：同一时间只有一个回合真的在跑；不同点是回合不会「说完就消失」，而是留在 `observing` 里等接话，可注入、可被引导。

### 2.2 状态迁移表（实现的唯一事实来源）

| 从 | 事件 | 到 | 动作 | 台账 kind |
| --- | --- | --- | --- | --- |
| idle | inbound(direct) | delaying | 计算窗口（direct 档） | `plan` |
| idle | inbound(ambient) | delaying | 计算窗口（ambient 档） | `plan` |
| delaying | inbound(更高优先级) | delaying | 重算窗口，升级 reason | `plan` |
| delaying | timer 到期 | opening | 准入 + 预算 | `open` |
| delaying | 预算/静默拒绝 | idle | — | `deny` |
| opening | 准入通过 | busy | `turns.open()` | `turn_start` |
| opening | 已有回合在跑 | busy | 沿用该回合，登记待注入 | `piggyback` |
| busy | 回合内发言 | observing | 记录 `lastSpokeAt`，起观察定时器 | `speak` |
| busy | 回合结束无发言 | suspended | — | `turn_end` |
| observing | inbound(任意) | observing | 段内直送：注入（有上限），延长观察；注入不进去记 `runPending`，等 `checkMs` 回看开增量回合 | `inject` / `run_check` |
| busy | 唤醒被提前放弃（`abort`） | observing（在段内）或 idle / delaying | 段内：`runPending += 1`、`runCheckAt` 顺延后回观察；段外：按 `retryAt` 排下一枪，否则退回 idle | `abort` |
| busy | 准入拒绝（`abort{deny:true}`） | suspended | **收段退场**：`run_end('turn:<code>')` + `turn_end(terminal:'denied')`，不重试；下一条真实入站再起段 | `abort` |
| observing | 观察到期 | suspended | 收段（`run_end`），等下一条入站 | `hold_end` |
| observing | 模型调用 `turn_finish(silent)` | suspended | 立即退场 | `turn_end` |
| held | inbound(ambient) | held | 更新待办，不唤醒 | `defer` |
| held | inbound(direct) | delaying | 0 延迟 | `plan` |
| held | 保持到期 | suspended | — | `hold_end` |
| busy | inbound(direct) | busy | 走 steer 引导（不取消回合），登记待办 | steer |
| busy | 任何状态 | suspended | 手动静默 / 暂停 | `suspend` |

### 2.3 不变式

- I1：`busy` 最多一个回合；引导（`steer`）不改变回合身份，也不允许把回合拆成两段。
- I2：任何时刻只有一个定时器（`nextAt` + 一个 timer），其余都是「下一个动作的时间戳」。
- I3：`observing` / `held` 不消耗唤醒预算（它们不新建回合）。
- I4：预算只在 `opening` 成功时扣，且只扣「开口」不扣「在场」。
- I5：状态机可被完整重放：给定事件序列 + 配置，状态轨迹确定（随机性来自显式 `rng` 注入）。
- I6：一旦 `opening` 答应了开回合（`openTurn` 回 ok），这次唤醒最终必须落到两种收口之一——`turn_start` 之后有回合收尾，或 `abort` 把状态机拉回可继续的状态。不允许「台账里记了 `open`、状态永远停在 `busy`」。所有投递前的提前返回（手动/定时静默、准入拒绝、节奏拦截、会话重置、投递失败）都要 `abort`。**准入拒绝例外**：它是判定而不是瞬时故障，走 `abort{deny:true}` 直接收段退场——按可重试故障处理，只会在同一个结论上重试到 `runCapAt`（实测私聊 1000000010 连问 31 次、占 30 分钟）。
- I7：**`busy` 必须有回合接着。** 进入 `busy` 只有两条正路：自己开成了（`opened.ok`）或消息塞进了一只真在跑的回合（`inject` 成功）。「想开一枪但外面还忙」（`opened.busy`）不是 `busy`——那是「它忙它的，我排我的」，一律落 `delaying` 退避重试（1s 起、翻倍、30s 封顶），保证任何时刻该会话都有一只定时器接着。另外 `busy` 自带 20 秒租约：到点用 `alive()` 探一次，回合不在了就按 `stale_busy` 收回。这两条是「收尾重开」那条死循环的根治，而不是在早退路径上再补一个 `abort`（D-021）。

## 3. 八个机制

编号沿用 AUDIT §6，接口为建议签名，实施时可微调但要保持语义。

### M1 触发（trigger）

```js
trigger.classify(event, behavior, policy) -> {
  reason,        // 'private'|'atMention'|'quote'|'keyword:x'|'question'|'nameMention'|'poke'|'backlog'|'idle'|'silenceEnded'|'followup'|'resume'|'timeout'|'bootstrap'|'scheduled'|'ownerRelay'
  tier,          // 'direct' | 'ambient'
  priority,      // 数值，取代 WAKE_PRIORITY 表
}
```

- `direct` 判据：私聊 / @ / 引用 / 关键词命中 / 指定成员发言 / 拍一拍 / 管理员转达。
- `ambient` 判据：其余一切（普通群消息、静默到期、定时）。
- 现状的 13 种 reason **保留**（台账与提示词都要用），但 `tier` 由 reason 表推导，不再散落在 `policy.mjs` 与 `heat.mjs` 两处。

### M2 合批（batch）

```js
batch.window(now, {firstAt, lastAt, quietMs, maxWaitMs}) -> delayMs
```

沿用 `src/scheduling/batching.mjs` 的两级计时（`quiet` 距最后一条，`maxWait` 距批首），**不引入自适应**（实测 adaptive 的收益无法归因；见 AUDIT §5 #16）。删掉 `adaptiveDebounce` 开关，只保留参数。

### M3 预算（budget）

```js
budget.take(conversation, now) -> {ok, bucket, remaining, refillAt}
```

令牌桶，按小时补充。保留现状的三档（idle/warm/hot），但 **heat 只影响两个值**：每小时上限与是否注入 ambient，**不再改写合批窗口**（现状 `effectivePolicy()` 在 hot 档把 quiet 改成 2000ms 是典型「策略编进机制」）。

### M4 在场（presence）

> 2026-12-09 起本节的在场机制由 `PRESENCE_WINDOW_SPEC.md` 取代：模型侧用 `qq_presence` 开窗口，`presence.*` 只保留 `runMs/observeMs/quietMs/requestMs`；`checkMs` 由内核常量 `RUN_CHECK_MS`（30s）固定，`maxExchanges`/`waitMs` 不存在。下面保留原设计推演，供理解动机。

```js
presence.plan(state, behavior) -> {runMs, checkMs, maxExchanges, waitMs, observeMs}
```

- `runMs`：一段对话的硬顶（v2 = 30 分钟），`checkMs`：段内多久回看一眼（v2 = 30 秒），`maxExchanges`：段内最多来回几次。旧的 `holdMs` 静默保持期已删除——v2 没有这一段，留着就是第二套在场语义。
- `waitMs`：观察窗内每注入一条新消息，窗口往后顺延的时间（受 `observeMs` 封顶）。
- `observeMs`：发言后观察窗的总上限（v2 的 `preSleepWaitMs` 的等价物，但**不阻塞**——它只是「不主动离开」的上限）。
- 三者都由 `pacing.*` 的 ms 值给出，`min/max` 随机取一次（沿用 `presenceWindowMs` 的形状，语义扩展为对所有 reason 生效，不再只对 `backlog`）。

**在场靠两件东西兑现**：注入通道（`injectMidTurnV2`）把新消息塞进在途回合；`inbox_snapshot(op="wait")` 让模型自己决定「再听一会儿」。后者是有上限的阻塞等待（默认上限 `presence.waitMs.max`，夹在 1s–600s），到点返回空、有新事件立刻返回，因此不会把回合永久占住，也不会让模型空转。

### M5 观察（observe）

```js
observe.shouldExtend(state, event, behavior) -> boolean
```

- 在 `observing` 内每来一条消息：注入（受 `inject.maxLines` / `inject.minGapMs` 限制）+ 延长 `observeUntil = min(now + waitMs, hardCap)`。
- 模型主动等待时（`op="wait"`）：等待期间每 15s `turns.touch` 一次，避免 45s 静默把回合判死；有新事件立刻返回，到点返回空。
- `hardCap = min(pacing.maxTurnMs, turn.maxMs)`，默认 300s，可调。
- 不产生新回合、不扣预算；`scheduleFollowupV2` 已删除，「说完再回来看一眼」由模型在回合内 `wait` 完成，或由调度器在 `held` 到期时 `resume`。

### M6 引导与让路（steer）

用户裁决（2026-11-26）：「利用 agent 的任务引导机制，在任务执行途中插入消息作为引导，而不是直接强行打断」。

依据：DSH 的 inbox 有**两个投递边界** `next-turn` 与 `next-step`（`src/agent-side/adapters/dsh/client.mjs:212-238`）；回合运行中调用 `session/prompt`（`agentPort.prompt`，默认 `mode:'queue'`，`port.mjs:200`）会落到 `next-step`，模型在**下一个 step 边界**读到，不需要取消回合。nexus 已有这条通道：`injectMidTurnV2`（`bridge.js:16418`）用同一个调用把新消息塞进在途回合，30h 台账里 `inject 23` 次、`ok:true`。

```js
steerDecision({steer, state, turn, tier, reason, now}) -> {ok, because}
```

已实现（`src/scheduling/steer.mjs`，状态机 `busy` 分支调用）。触发条件：

1. 状态 `busy`；
2. 事件 `tier === 'direct'`（@ / 私聊 / 引用 / 关键词）；
3. 本回合 steer 次数 < `steer.maxPerTurn`（默认 3）；
4. 距上次 steer ≥ `steer.gapMs`（默认 800ms）；`steer.maxPerTurn` 为 0 时一律不插，等回合结束。

拒绝原因可观测：`disabled` / `tier` / `limit` / `gap`。

动作：拼一条引导消息（谁在等、几条、`wake.directed` 提示）→ `agentPort.prompt(sessionId,{content})` → `turns.touch(key)` → 台账 `steer`。**不取消回合、不新建回合、不扣预算**（只让当前回合多走一步）。排队原因照旧保留；回合结束时若仍未被接住，直接开新回合（跳过合批窗口）。


**不做什么**：不尝试「保留半成品再续写」（DSH 无此语义）；不对非 direct 事件 steer（会变成刷屏）；不在 steer 里重发快照（只给增量摘要，控制 token）。

**与段内增量的分工**：普通群消息进不了 steer（`tier !== 'direct'` 直接拒），但**在段内（`observing` / `busy`）它们不再被积压阈值吞掉**——入站时若该会话已在段里，消息直接交给调度器：`busy` 时先尝试段内注入，注入不进去就记 `runPending`，`busy` 结束、段继续时由 `checkMs` 回看开增量回合（见 D-020、`inSegmentV2`）。所以「回合开着时普通消息也能被看到」靠的是段内增量 + 回看，而不是放宽 steer。

### M7 投递（delivery）

```js
delivery.plan(messages, behavior, platform) -> {steps, gaps, quote, at, typing, forward}
```

- 只保留 5 个机制旋钮：`maxMessageChars`、`gapMs{min,max}`、`quote.probability`、`typing`（能力位）、`forward`（能力位）。
- 删：`gapBaseMs/gapPerCharMs/gapJitterMs/burstIntervalMs/longGapProbability/longGapMs/maxGapMs` → 合并为 `gapMs{min,max}`（按字数线性映射，缺省 800–10000）。
- 删：半句合并的 3 条启发式（默认关；如需保留，只能作为 `delivery.mergeHalves: boolean`，默认 false）。
- 引用改概率（默认 0.15，QQ 目标 ≤40%），`at` 只挂第一条。

### M8 收尾（settle）

```js
settle.apply(turn, {terminal, until, onEvent}, state) -> next
```

- `replied` → `observing`；`silent` → `suspended`；`deferred` → `held(until)`。
- `until` 解析失败降级 `silent`（沿用 `parseUntil`）。
- 收尾时写一条 `turn_end` 台账，含 `statePath`（本回合经历的状态序列），用于回放校验。

## 4. 与现有实现的映射（改动锚点）

| 机制 | 现状位置 | 处置 |
| --- | --- | --- |
| 触发分类 | `src/scheduling/policy.mjs` `DIRECT_WAKE_REASONS` + `heat.mjs` `CLOCK_SPEAK_REASONS` | 合并为 `trigger.mjs` 一张表 |
| 合批 | `src/scheduling/scheduler.mjs` 的 `windowDelay` + `bridge.js:15874 scheduleWakeV2` 的分流 | 窗口只在 `windowDelay` 算，`scheduleWakeV2` 只管丢弃 / 重排 / 交棒给 `scheduler.inbound` |
| 预算 | `bridge.js:16035 sendWakePromptV2` 内扣桶 + `heat.mjs` `bucketTierOf` | 移入 `scheduler.opening`，投递口只读结果 |
| 在场 | `src/session/pace.mjs:94`（只对 backlog） | 通用化，并提到状态机 `held` |
| 观察 | `bridge.js:16211 scheduleFollowupV2`（新开回合） | 改为 `observing` + 注入；followup 降级为兜底 |
| 引导 | 仅 `injectMidTurnV2`（hot/direct 才触发） | 提取为 `steer.mjs`，direct 一律引导，含间隔与次数上限 |
| 投递 | `src/outbox/index.mjs` `planOutboundMessages` | 参数收敛，逻辑保留 |
| 收尾 | `src/turn/index.mjs` `finish` + `settleByEvent` | 不动契约，只加 `statePath` |
| 定时器 | `pendingWakeTimer`/`sleepTimer`/`followupTimer`/`backlogTimer`/`ambientRetryTimer` | 合并为 `state.timer` 一个 |

## 5. 配置面（46 项）

### 5.1 形状

```yaml
# 平台档案（profiles/platforms/qq/platform.yml）只需写差异
scheduling:
  preset: social-v2        # social-v1 | social-v2
  trigger:
    mode: mention+batch    # everyMessage | mention+batch | batchOnly
    events:                # 什么消息能叫起一轮回合（原来在 behavior.wake，整组搬过来）
      private: true        # 私聊
      atMention: true      # 被 @
      quote: true          # 被引用
      nameMention: true    # 消息里叫到名字
      question: true       # 看着像在问问题
      keyword: true        # 命中关键词（关键词表在 keywords 里）
      poke: true           # 被拍一拍
      anyMessage: false    # 每条消息都算
      backlog: true        # 没人点名但积了一层
      silenceEnded: true   # 潜水到期
      idle: false          # 冷场够久主动开口
      probability: 0       # 普通消息随手冒泡的概率（0=不掷骰子）
      keywords: [机器人, 小助手, ai, bot]
      speakerIds: []
  wake:                    # 睡眠租约：说完话之后怎么歇、歇多久
    infinite: true         # true=无限期潜水，直到被事件叫醒
    sleepMs: {min: 300000, max: 7200000}
    noActionLimit: 3       # 连续几次叫醒都没动作就重置回默认租约
  batch:
    quietMs: 8000          # 群里安静多久再开口
    maxWaitMs: 8000        # 最长攒多久（距第一条）
  presence:
    runMs: {min: 1800000, max: 1800000}   # 一段对话最长多久
    observeMs: 300000         # 发言后观察窗上限（qq_presence observe 的默认窗口）
    quietMs: 10000            # 在场窗口缺省静默：最后一条来信后静这么久才叫醒
    requestMs: 300000         # 一次在场窗口的上限；0 = 该平台不提供 qq_presence
  budget:
    wakesPerHour: {idle: 4, warm: 8, hot: 12}  # 三档按 heat 选，0=不限
  spin:
    afterMs: 900000        # 安静多久后开始判定主动冒泡
    probability: 0.3       # 每次判定的成功概率；判定只掷一次（在 pace 里）
    cooldownMs: 3600000    # 判定间隔的均值，实际在 0.5–1.5 倍之间随机；闸门与重排归冷场计时器
  pacing:
    skipProbability: 0     # 已合批但决定不说（选择性沉默）
    cooldownMs: 0          # 说完话后的冷却，期间群里的闲话不跟；0 = 不设
  steer:
    gapMs: 800             # 两次引导的最小间隔
    maxPerTurn: 3          # 一次回合最多插几条；0 = 一律等回合结束
  delivery:
    mode: tool             # tool（模型调发送工具）| forward（文本直发，一代语义）
    allowQuote: true
    noQuoteInPrivate: true
    gapMs: {min: 800, max: 6000}
    maxMessageChars: 500
    mergeHalves: false     # 半句合并：默认关，模型换行分条就是明确意图
  turn:
    maxMs: 600000          # 单回合上限（v2 是 wait 300s×最多两次）
```

### 5.2 两档预设（内核只存这张表）

参数取自 bridge 两代的真实默认值：`social-v1` 对齐 `qq-bridge-main` 的 `social.*`（`bridge.js:762-800`、`socialLoopTick` `bridge.js:10020-10114`），`social-v2` 对齐 `socialV2.*` 与 `defaultWakeConfigV2`（`bridge.js:801-830`、`9031-9063`）。

| 键 | `social-v1`（一代：即时反应） | `social-v2`（二代：稀疏唤醒 + 在场，**默认**） |
| --- | --- | --- |
| `trigger.events.anyMessage` | true（每条消息都算叫到） | false |
| `trigger.events.probability` | 0.1（10% 的普通消息会叫起它，`triggerProbability`） | 0（靠积压与冷场，不掷骰子） |
| `trigger.events.backlog` / `silenceEnded` / `idle` | 关 / 关 / 关 | 开 / 开 / 关 |
| `trigger.events.nameMention/question/poke` | 关 | 开 |
| `wake.infinite` / `wake.sleepMs` / `wake.noActionLimit` | true / 300000–7200000 / 3 | 同左 |
| `batch.quietMs` / `maxWaitMs` | 0 / 15000（活跃期 10–30s 检查间隔取中位） | 8000 / 8000（v2 `batchWindowMs` 8000） |
| `presence.runMs` | 15–30min | 30min |
| `presence.quietMs` / `requestMs` | 0 / 0（不提供在场窗口） | 10s / 5min |
| `presence.observeMs` | 0 | 300000（观察窗默认上限） |
| `budget.wakesPerHour` | 0/0/0（不限） | 4 / 8 / 12 |
| `spin.afterMs` / `probability` / `cooldownMs` | 360000 / 0.25 / 1800000（冷场 6min 试探；v1 另有 30min 主动开话题，合并进 spin） | 900000 / 0.3 / 3600000（判定间隔均值 30–90min） |
| `pacing.skipProbability` | 0.15（60s 内刚说过话则 0，`skipProbability`） | 0 |
| `pacing.cooldownMs` | 0（一代没有冷却，靠 10–30s 检查间隔） | 0 |
| `steer.gapMs` / `steer.maxPerTurn` | — / — | 800 / 3 |
| `delivery.mode` | forward（文本直发，空格分条，`burstEnabled`） | tool（`qq_send_message`/`qq_reply`） |
| `delivery.allowQuote` | false（一代没有引用工具） | true |
| `delivery.gapMs` | 1000–3000（`burstIntervalMinMs/MaxMs`；长间隔 10% 2500–5000） | 800–6000 |
| `delivery.maxMessageChars` | 500（`maxReplyChars`） | 500 |
| `turn.maxMs` | 60000（一代没有回合内长等待） | 600000（对齐 v2：单次 wait 300s、最多两次） |

两档的差别只有四条主线：**触发稀疏度**（每条 vs 攒批+唤醒）、**是否保持在场**（hold/observe）、**怎么说话**（forward vs tool）、**是否引用**。`astrbot-like`（每条消息即回合、无在场）与旧的「攒批唤醒」现状，都可以用这两张表加几行覆盖表达，不再单列预设。

**命名渊源**：`social-v1` / `social-v2` 曾经是旧「方案 id」（`runtime.defaultPlan` / `platforms.users.<id>.defaultPlan`，正则 `/^social-v[12]$/`）。那个字段与解析分支已随旧方案层一起删除（B1 同批，见 TASKS B1）；名字沿用是为了和 bridge 的 `qq-chat` / `qq-chat-v2` 一一对应，语义已从「方案」重定义为「预设」。

### 5.3 覆盖顺序

`内核 DEFAULT_SCHEDULING` → `preset` → 平台档案 `scheduling.*`。会话级调度覆盖暂不开（P2 起做平台调度页；单会话要不要覆盖属于之后的设计决定），所以现在的链条止于平台层。

未知键**必须报错**（沿用 `behavior.mjs` 的严格校验），不再静默回落。现状是拼错会静默走默认值，这是「调了没反应」的主要来源；改完后任何不在 schema 里的键都当场报错。

### 5.4 旧键的处置（改完即不存在）

B1 之后，运行时**只认识当前 schema**，没有「旧键」这个概念。旧键与拼写错误完全同类：`validateScheduling()` 报「未知键」，错误信息由**当前 schema** 现场生成——列出同段允许的键，或最接近的 1–2 个当前键。**不存在旧→新的映射表**：代码、测试、启动日志里都不保留旧键名，也不认识它们。

下面这张表是**给人看的改动清单**，不是运行时知识：B1 执行时照着改，B1 关闭时从这里删掉，只留 git 历史。（所以 B1 关闭后，本文里也不会有这些名字。）

| 旧键 | 新键 | 说明 |
| --- | --- | --- |
| `socialV2.wake.backlogWakeAfter` + `backlogQuietMs` | `batch.quietMs` + `spin.*` | backlog 的「攒 N 条再说」由合批窗口与冷场试探吸收 |
| `socialV2.wake.ambientQuietMs/ambientMaxWaitMs` | `batch.quietMs/maxWaitMs` | 同名语义 |
| `socialV2.wake.directQuietMs/directMaxWaitMs` | `batch.quietMs/maxWaitMs`（direct 档单独可覆盖） | 保留 direct 两档，但默认同值 |
| `socialV2.wake.directBudgetCapacity/directRefillMs/ambientBudgetCapacity/ambientRefillMs` | `budget.*` | 两套桶合并成一套「按触发类型取容量」 |
| `socialV2.wake.heat.*` | `budget.wakesPerHour` | 热度只按每小时唤醒数换算；窗口 3 分钟、5 条即热、热档注入是内核常量，不再单配 |
| `socialV2.wake.backlogEnabled` | 删除 | 恒开；要关就把 `trigger.events.backlog` 置 false |
| `socialV2.autoFollowupMs` | `presence.observeMs` | 从「新开回合」改为「窗口内注入」 |
| `pacing.presenceWindowMs` | 删除 | 在场由 `presence.observeMs`（段内静默）表达，不再有第二个窗口 |
| `pacing.probeAfterMs` / `idleAfterMs` / `idleEveryMs` | `spin.{afterMs,probability,cooldownMs}` | 三个键在说同一件事 |
| `send.gapBaseMs/gapPerCharMs/gapJitterMs/burstIntervalMs/longGapProbability/longGapMinMs/longGapMaxMs/maxGapMs` | `delivery.gapMs` | 8 → 1 |
| `send.burstEnabled/burstMaxMessages` | 删除 | 「一次最多几条」由账号级 `limits.send` 兜底，平台不重复设限 |
| `send.maxMessageChars` | `delivery.maxMessageChars` | 同名语义 |
| `send.allowQuote` | `delivery.allowQuote` + `delivery.noQuoteInPrivate` | 布尔保留，另加「私聊不引」；出站两条路径共用同一个闸门 |
| `suppress.skipProbability` / `idleSkipProbability` | `pacing.skipProbability` | 两个键合并 |
| `suppress.cooldownMs` | `pacing.cooldownMs` | 冷却从行为段搬到调度段 |
| `behavior.wake.private/at/quote/name/question/keyword/poke` | `trigger.events.{private,atMention,quote,nameMention,question,keyword,poke}` | 触发面整组从行为段搬到调度段；`at`→`atMention`、`name`→`nameMention`、`keyword`→`keywords` |
| `behavior.wake.anyMessage/probability/backlog/silenceEnded/idle` | `trigger.events.*` | 同名语义；`probability` 是唯一保留的小数键 |
| `wakeConfig.triggers`（`qq_set_wake_config` 的入参） | 删除 | 工具只写睡眠租约；触发器由平台档案声明，运行期不可改 |
| `socialV2.wake.sleepMinMs/sleepMaxMs` + `wakeConfig.sleepMs` | `wake.sleepMs` | 睡眠区间只有一个真相 |
| `socialV2.wake.noActionLimit` | `wake.noActionLimit` | 同上 |

**B1 关闭时的门禁**：`rg "socialV2|autoFollowupMs|presenceWindowMs|probeAfterMs|idleAfterMs|idleEveryMs|allowQuote|idleSkipProbability|gapBaseMs" src profiles scripts config.json` 为 0；反向测试用拼写错误构造（如 `scheduling.batch.quiteMs`），**不引用**已退役键名，否则测试本身就变成了旧口径的墓碑。

### 5.5 B1 的生效边界（配置先落、机制后接）

B1 只换配置面，运行时行为保持等值。哪些键已经会被读、哪些只进 schema，写清楚，避免「调了没反应」再次发生：

| 键 | B1 行为 |
| --- | --- |
| `trigger.*`、`batch.*`、`budget.wakesPerHour` | 立即生效（触发判定、合批窗口、热档预算换算） |
| `spin.*`、`pacing.skipProbability` / `cooldownMs`、`delivery.*` | 立即生效（冷场开口、选择性沉默与冷却、引用与分条间隔） |
| `presence.*`、`steer.*`、`delivery.mode`、`turn.maxMs` | 立即生效（在场窗口由 `qq_presence` 开、慢轨判 `steerDecision`、投递口按 `delivery.mode` 选工具或文本直发） |

三处刻意的行为变化：
1. `batching.direct` 固定 `{quietMs: 0, maxWaitMs: 0}`——被人直接找上门不再攒批。原来的 1.2s/3s 只会让「在吗」变成「人呢」。
2. 引用拆成两个开关：`delivery.allowQuote` 决定能不能带，`delivery.noQuoteInPrivate` 决定私聊带不带（默认不带）。30 小时内 19 条发言引用了 19 次，其中绝大多数在私聊——一对一的引用气泡只是噪音。
3. `burstMaxMessages` 的「一次最多 8 条」硬上限取消：账号级 `limits.send` 仍然兜底，平台不再重复设限。

## 6. 平台能力契约（新平台开箱即用）

平台档案新增**可选** `capabilities:` 列表；内核按能力降级，不因缺能力报错：

| capability | 缺省行为 |
| --- | --- |
| `quote` | 不引用，`allowQuote` 忽略 |
| `sticker` | 不发表情，`sticker.*` 全部忽略 |
| `typing` | 不打字 |
| `at` | 不 @，用纯文本提及 |
| `forward` | 长文按 `maxMessageChars` 切分 |
| `reaction` | 不回应表情/贴纸 |
| `send` | **影响默认档位**：未声明 → 默认 `social-v1`（`delivery.mode: forward`，文本即消息）；声明 → 默认 `social-v2`（`delivery.mode: tool`）。见 §6.1 |

实现：`platform.yml` 的 `capabilities` 由 `readPlatformScheduling()` 解析（小写、去重、未知项忽略），并随结果返回；`send` 也可以从 `tools.yml` 的 `risk: send` 推出来，两处任一满足即可。QQ 档案已声明 `[quote, sticker, at, forward, send]`——它的引用/表情能力本来就在适配器里，这里只是把同一事实写进档案，行为不变。降级的具体表现：档案没写 `quote` → 允许引用也不带；没写 `sticker` → 提示词里不请求表情（连表情清单都不注入）。「正在输入」不属于调度面，仍由适配器能力位决定。没声明 `capabilities` 一律视为不限制，老档案照旧。

新平台**最小档案**（可运行）：

```yaml
id: tg
label: Telegram
segments: { at: { type: mention, idKey: id } }
conversationTypes: { group: group, private: direct }
# 以上 4 项必填；其余全部取内核预设
# 没有 capabilities.send → 默认 social-v1（delivery.mode: forward，文本即消息）
```

规则：平台档案**不允许**定义新的调度语义（不得出现 `scheduling.*` 之外的调度键）；要改手感只能覆盖 §5 列出的 46 项或换 preset。这样「新增平台」= 写 4 行 + 可能要一个 adapter，不需要重新理解调度。

### 6.1 默认预设怎么定（已确认：R1 能力派生）

上面的最小档案没有 `scheduling.preset`，内核按**平台是否声明 `send` 能力**决定默认档位：

| 平台声明 | 默认 preset | `delivery.mode` | 表现为 |
| --- | --- | --- | --- |
| 未声明 `send` | `social-v1` | `forward` | 文本即消息，4 行档案即可说话 |
| 声明 `send` | `social-v2` | `tool` | 必须调发送工具，稀疏唤醒 + 在场保持 |

理由：`social-v2` 的「发言」语义是**模型必须调发送工具**（文本输出只是思考）。平台没有 `send` 时，v2 只剩调度节拍，模型说不了话——那会变成「v1 的发送语义 + v2 的稀疏唤醒」，两种都不是。让「能不能发言」决定默认档位，新平台才是真的开箱即用。显式写 `scheduling.preset` 时永远以显式值为准（允许把有 `send` 的平台压回 `social-v1`）。

`send` 能力的判定就是平台档案 `capabilities:` 里有没有这一项，和 `quote`/`sticker` 同一条路径（`src/user-side/transport.mjs` → `segments.mjs` 的 `degradeSegments`），不引入新概念。

## 7. 提示词契约

调度只通过这几个变量影响提示词（其余走现有 registry）：

| 变量 | 含义 | 何时出现 |
| --- | --- | --- |
| `wake.reason` | 本次唤醒的一句话原因 | 每次回合 |
| `presence.observeMs` | 「听完这一轮的观察窗有多长」（毫秒） | 每次回合 |
| `act.presence` | 在场动作的调用形态（`qq_presence`，`op=request/cancel`） | 每次回合 |
| `wake.steered` | 这一轮已经被塞进来的消息条数（>0 才说「有人在等」） | steer 过的回合 |

必须登记进 `src/runtime/prompt-texts/registry.mjs` 的 `KNOWN_VARIABLES`；未登记的变量在渲染时报错（现状是静默留空）。

`turn.md` 已加一段：说完话想多听一会儿，就当场 `wait`；等到了接着回，等空了再收尾。收尾仍是 `replied` / `silent` / `deferred` 三选——**不新增第四种终态**：留在场是「回合还没结束」，不是一个新去向。

## 8. 台账与可观测性

`scheduling.jsonl` 新增 kinds（保留现有 `deliver/queue/inject/piggyback/overflow`）：

| kind | 字段 | 用途 |
| --- | --- | --- |
| `plan` | reason, tier, delayMs, batchCount | 每次排程 |
| `open` | reason, budgetLeft, statePath | 每次开回合 |
| `deny` | code, statePath | 准入/预算拒绝 |
| `steer` | reason, gapLeftMs, turnWallMs, injected | 每次引导 |
| `hold` / `hold_end` | 状态迁移 | 观察窗结束或 deferred 等待结束 |
| `observe_end` | injected, extendedMs | 观察窗结束 |

新增 `presence.jsonl`（每分钟一行）：`{at, key, state, consecutiveMs, unread, lastSpokeAt}`，用于算「在场覆盖率」。

`/api/scheduling/state`（只读）分两层返回，控制台直接展示，避免用户猜「到底哪个参数生效」：

- **B1 起（平台级）**：`platform` / `preset` / `config`（档案里写的值）/ `problems`（被夹到边界的项）/ `effective`（`toEnginePolicy` 翻译后的引擎策略）。
- **B2 起（会话级）**：追加 `sessions: [{ key, state, nextAt, budget }]`，来自状态机引擎快照。

## 9. 替换方式与回退

1. **同批替换**：B1 落地时同一个提交里改完 schema → `resolveSchedulingPolicy` 调用点 → 控制台表单（`FIELD_TYPES` / `FIELD_LABELS` / `behaviorFieldSpecs()`）→ 平台档案 → 提示词模板 → 本文与 TASKS。中途不留「新旧并存」的中间态。
2. **只留一条调度路径**：B2 直接删掉五只旧定时器（`pendingWakeTimer` `bridge.js:16552`、`sleepTimer` `:16694`、`followupTimer` `:16225`、`backlogTimer` `:13590`、`ambientRetryTimer` `:13535`）与对应待决槽。新状态机接手后，旧路径的代码、配置键、状态字段同批删除，不存在第二套可切。
3. **部署侧数据同批改**：`config.json`、`profiles/platforms/qq/platform.yml` 里的旧键在 B1 的同一个提交里改掉；启动遇到旧键与遇到拼写错误完全同等（未知键报错），不告警、不翻译。
4. **回退只有一种**：`git revert` 整批。B1 不改运行时行为，revert 后手感与今天完全一致；B2 之后要回退也是 revert，而不是切开关。
5. **灰度**：预发布期不做灰度开关。要验证先在测试群跑满 24h 指标（§10 A3/A4），达标再合并。
6. **直通与清理（B2 实施中定下）**：`scheduleWakeV2(key, reason, { immediate: true })` 用于运营/定时类触发（`scheduled`、`roleRefresh`、`silenceEnded`），它们不进合批窗口——等一轮窗口只会让"现在就生效"变成"四秒后生效"。`forgetConversationCaches` 同时清掉该会话的调度状态（`wakeScheduler.forget`），否则删掉的会话会在状态机里留下永不到期的 `held`。`silence.config().options.directWakes` 打开时，定时静默里放行 direct 原因（被 @ 仍然要能开回合），这两条都写进 §2 的迁移表而不是散落在调用点。
7. **忙只有一处判**：`deliverWakeV2` 不再自己判忙、也不再暂存唤醒理由；忙不忙由调度器决定（`inbound` → 排队 / 引导），投递侧只剩按会话的串行队列。两条判据并存会让"排了队又没人叫"这种状态重新出现。

## 10. 验收

| 编号 | 场景 | 判据 | 命令 |
| --- | --- | --- | --- |
| A1 | 计划不丢枪 | 每个 `plan` 在 120s 内要么开出回合、要么被 `deny` 收口；未闭合数 0 | `node scripts/replay-scheduling.mjs --strict` |
| A2 | 引导 | 长任务中 @ 机器人，≤5s 回合内看到新消息并回应；不产生 cancel | 手工 + `scheduling.jsonl` |
| A3 | 在场 | 24h 在场覆盖率 ≥60%、连续参与率 ≥35% | `node scripts/watch-message-link.mjs --hours 24` |
| A4 | 成本 | 每回合新输入 token 不高于现状 110% | `state/token-usage.jsonl` |
| A5 | 新平台 | 最小档案 + mock adapter 跑通 smoke | `node scripts/test-platform-minimal.mjs` |
| A6 | 配置 | 未知键报错；preset 切换后 `/api/scheduling/state` 生效值正确 | `node scripts/test-scheduling-config.mjs` |

## 11. 风险

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| `observing` 拉长回合，token 反升 | 中 | 观察窗内注入只给增量（不重发快照）；`turn.maxMs` 硬顶；A4 守住 110% |
| 引导撞上超长工具 | 模型要等工具返回才看到消息，延迟=工具时长（最长 120s） | 提示词说明「有新消息待处理」；超出的部分由 `turn.maxMs` 收尾，下一段再补 |
| 同批替换漏改调用点 | 旧键报错或参数静默不生效 | §5.4 的 9 个名字 grep 门禁 + `test-scheduling-config.mjs` 反向用例（写旧键必须被拒）+ 冷启动用真实 `platform.yml` 跑一遍 |
| preset 语义被平台档案污染 | 中 | §6 规定平台档案不得定义调度语义，CI 校验 |
| 在场覆盖率指标被刷（开回合不发言） | 低 | 与「发言回合占比」「条数」联合判定 |

---

**已确认**：M6 采用 steer 引导（不强行打断）；在场用一个「段」表达（`presence.runMs` 硬顶、`observeMs` 段内静默、内核固定 30s 回看），不再有 `holdMs` 静默保持期；`turn.maxMs` 对齐 v2 取 600s；预设只要两档 `social-v1` / `social-v2`（默认 `social-v2`），不再保留 nexus-like/astrbot-like 命名；默认档位按 R1 派生：平台声明 `capabilities: [send]`，或 `tools.yml` 里有工具标了 `risk: send`，都落到 `social-v2`；两处都没有才用 `social-v1`（`src/platforms/index.mjs` 的 `readPlatformScheduling`）。

**待确认**：无。下一步只在用户点头后开 B1。

