# 在场连续性（presence continuity）

> **状态：已落地（2026-11-27，P3 批次）。** 调度器段状态、段内立即投递、`checkMs` 静默回看、`runMs`/`maxExchanges` 结账、增量提示词（`continuity.md`）与 `presence.jsonl` 段字段都已进代码；观测口径见 §5、§7。
>
> 2026-12-10 起在场窗口由 `qq_presence` 承载（`presence.{runMs,observeMs,quietMs,requestMs}`），本文的 `checkMs`/`maxExchanges` 描述属 2026-11-27 批次历史；现行口径见 `PRESENCE_WINDOW_SPEC.md`。
>
> 设计稿。基准是 social-v2 的**实际时序**：什么时候被叫起来、什么时候算"还在听"、什么时候算"看过了"、什么时候退场。
> 机制可以换（v2 靠回合内阻塞等待，nexus 不阻塞），但这四段的观感要一样；同一套调度换一组配置，要能变回 social-v1 的形态。

## 0. 一句话

把"发言之后的一段对话"当成**一段**处理：一段只开一次回合、只给一次完整快照，后续消息以**增量**继续在同一段里回；一段够久没人说话，就按 v2 的观察时长退场。

## 1. 基准：v2 是怎么走的

参数都在 `qq-bridge-main/src/bridge.js`，下面的行号是它当前的坐标。

| 段 | v2 做什么 | 参数 | 观感 |
| --- | --- | --- | --- |
| 触发 | 触发面命中后开合批窗口，窗口结束唤醒 | `batchWindowMs: 8000`（:851） | 被 @ 立刻回；闲聊最多等一个窗口 |
| 保持 | 发言后再排一次"回复检查"，到点回来看看有没有人接 | `autoReplyCheckMs: 30000`（:803、:11411） | 说完话 30 秒后会"回头看一眼" |
| 观察 | 潜水前必须在回合内等满一段观察窗，窗内任何新消息立刻返回 | `preSleepWaitEnabled: true`、`preSleepWaitMs: 300000`（:837-838） | 说完话到真正消失之间，有 5 分钟"人还在" |
| 结束 | 设下一次唤醒条件（睡眠窗口 + 触发面）后收尾 | `qq_set_wake_config` + `sleepMinMs/sleepMaxMs` | 到点潜水；到点或被叫再醒 |

一句话概括 v2 的观感：**@ 立刻回、闲聊一个窗口内回、说完有 30 秒回看、消失前有 5 分钟还在听。**

## 2. 映射到 nexus（机制不同，时序一致）

nexus 不用"模型在回合里等"，用"回合在记账上开着"来实现同样的四段。

| 段 | nexus 的做法 | 对应配置 | 可观测延迟 |
| --- | --- | --- | --- |
| 触发 | 触发面命中 → 合批窗口 → 开回合（与今天相同） | `trigger.events.*`、`batch.*` | direct ≤1.2s；群聊 4–8s |
| 保持 | 说完话**不结账**，段继续开着；到 `checkMs` 时如果这段还活着，给一次"回看"增量 | `presence.checkMs`（v2=30000） | 回看点 ±1s |
| 观察 | 段开着期间，任何新消息**立即**作为增量推给模型（不等窗口）；段的寿命是 `observeMs` | `presence.observeMs`（v2=300000） | 段内新消息 ≤2s |
| 结束 | 窗口内没人说话 → 结账（`silent`）→ 睡眠租约 | `wake.sleepMs`（v2=5min–2h） | 与 v2 一致 |

与 v2 的差别只有一处：v2 的"在场"是模型**占着回合在等**，nexus 的"在场"是回合开着但模型**空闲**。观感相同（新消息都立刻被接上），代价不同（nexus 不阻塞 agent 任务）。

段内交互不再重发：完整快照只在段首出现一次，之后每条增量只带新消息与一句"接着上面这段"。

## 3. 硬约束

| 约束 | 值 | 原因 |
| --- | --- | --- |
| direct 首条 | ≤1.2s | 私聊/@ 是最需要"立刻"的场合 |
| 群聊触发 | 4–8s 合批，不再放大 | 10–30s 会让回复明显变慢（已否决） |
| 段内增量 | ≤2s | 段内是"接着聊"，不能再走一次合批 |
| 段最长寿命 | `presence.runMs`（v2 = 1800000） | 超过就该退场，避免一段挂一整天 |
| 在场窗口上限 | `presence.requestMs`（v2 = 300000），到期写一条 `presence_wake` | 窗口不占回合，到点才叫醒 |
| 回合硬顶 | `turn.maxMs` 600s | 段的寿命不得超过它 |

## 4. 配置：一套调度，两种形态

### 4.1 在场配置项（4 项）

| 键 | 类型 | 含义 |
| --- | --- | --- |
| `presence.runMs` | range | 一段的硬上限；到点无论有没有人说话都结账 |
| `presence.observeMs` | ms | 段内静默多久算结束（v2 = 300000） |
| `presence.quietMs` | ms | 在场窗口的缺省静默：最后一条来信之后静这么久才叫醒（v2 = 10000） |
| `presence.requestMs` | ms | 一次在场窗口的上限（v2 = 300000）；0 = 该预设不提供在场，`qq_presence` 能力位不出现 |

窗口本身不占回合：模型用 `qq_presence(op=request, purpose=reply|observe, quietMs, windowMs)` 声明在场、`op=cancel` 撤回；窗口到期才叫醒它，并在 `scheduling.jsonl` 写一条 `presence_wake`。窗口状态每分钟采样一次，落在 `presence.jsonl`。`presence.runMs` 是段硬顶，v2 = 1800000。

### 4.2 两档预设（同一套机制）

| 配置 | social-v2 | social-v1 |
| --- | --- | --- |
| `trigger.events.anyMessage` | false | true |
| `trigger.events.probability` | 0 | 0.1 |
| `trigger.events.atMention / keyword` | true / true | true / true |
| `trigger.events.nameMention / question / poke` | true / true / true | false / false / true |
| `trigger.events.backlog / silenceEnded` | true / true | false / false |
| `batch.quietMs / maxWaitMs` | 4000 / 8000 | 0 / 0 |
| `presence.runMs` | {1800000, 1800000} | {900000, 1800000} |
| `presence.observeMs` | 300000 | 0 |
| `presence.quietMs` / `requestMs` | 10000 / 300000 | 0 / 0 |
| `pacing.skipProbability` | 0 | 0.15 |
| `spin.afterMs / probability / cooldownMs` | 1800000 / 0.2 / 5400000 | 360000 / 0.25 / 1800000 |
| `budget.wakesPerHour` | 12 | 0（不限） |
| `delivery.mode` | tool | forward |
| `delivery.allowQuote` / `noQuoteInPrivate` | true / true | false / true |
| `steer.{gapMs,maxPerTurn}` | 800 / 3 | 800 / 0 |
| `turn.maxMs` | 600000 | 1800000 |

两档的差别只有四条主线：**被叫起来的稀疏度**（v1 每条消息 10% 概率进段）、**段有多长**（v2 五分钟观察窗，v1 十五到三十分钟活跃期）、**段内节奏**（v2 立刻接，v1 十到三十秒轮询）、**怎么说话**（v2 调工具，v1 文本直发）。

v1 的「冷场试探」是 `spin.idle`；v1 的「主动开口」是 `spin.proactive`；v1 的「强制回复名单」用 `trigger.events.keywords` 表达。

## 5. 状态机与实现要点

- `scheduler` 增加段字段：`runId/runStartAt/runCapAt/runExchanges/runCheckAt/runCheckMs/runPending/runEndReason/lastLine`（`runId=0` 表示不在段里）；`finished(replied)` 不再直接结账，而是留在 `observing`（段开着）。
- 段内新消息：`inbound()` 在 `observing` 状态下**立即**投递（不走合批窗口）；能注入就注入（`runPending += 1`），注入不进去（没有在途回合）就立刻开一个 `reason='continuity'` 的回合，**不吃合批窗口、不扣唤醒预算**。
- 回看点（`RUN_CHECK_MS`，30 秒一次）到点：**静默回看**——先顺延下一次回看点，`runPending > 0` 才开增量回合；没有待办就只记一条 `run_check{open:false}` 继续等。不为了"看一眼"花一次唤醒。
- 段的寿命：`runCapAt`（`presence.runMs`）到点即结账；`observeMs` 到点结账 `silent`。
- 结账：写 `turn-log` 的 `runId/runExchanges/continuity/runEndReason`，台账记 `run_start` / `run_end` 一对。
- 提示词：段首用完整 `turn.md` + 快照；段内增量用 `continuity.md`（上一句 + 这段时间的新消息 + 第几次交接），不再重复规则、角色、机制。
- 可观测：`presence.jsonl` 每行带段字段；`replay-scheduling.mjs --runs` 统计段数、交接次数、时长与结束原因。

## 6. 成本模型

先把账算对：每步成本的大头不是提示词，是**每步重读的会话上下文**。state/token-usage.jsonl 实测 11-24 一天 618.4M 输入 token / 3,322 步，平均 186k token/步；其中提示词部分 p50 只有 4,613 字符（约 1.5k token），占单步不到 1%。

| 项 | 现状（每次唤醒一份快照） | 一段式 |
| --- | --- | --- |
| 提示词份数 | N 份完整快照 | 1 份完整 + N−1 份增量 |
| 每份字符 | p50 4,613 | 段首 4,613；增量约 600–900 |
| 单步上下文 | 10–20 万 token | 不变 |
| 唤醒/台账记录 | N 条 | 1 条 |

所以连续性带来的是：**观感更连续、唤醒与台账更少、提示词字符降到约 55%–65%**；对总输入 token 的影响是个位数百分比，不能当降本手段宣传。降本要另做：压缩阈值、会话切分、减少 step。

## 7. 验收

对齐 v2 的观测量，而不是只对齐内部状态：

| 指标 | 目标 |
| --- | --- |
| direct 首条延迟 | p90 ≤ 1.5s |
| 群聊首条延迟 | p90 ≤ 8s |
| 段内后续延迟 | p90 ≤ 2s |
| 说完到潜水 | 300s ± 30s（有配置时按配置） |
| 每小时唤醒 | 4–6（v2 实测 4.4） |
| 每段交互次数 | p50 1、p90 3 |
| 每回合新输入 | ≤ 现状 110%（A4 不变） |

`presence.jsonl` 记段：`{at,key,state,reason,tier,dueAt,observeUntil,holdUntil,deferred,runId,runStartAt,runCapAt,runExchanges,runPending,runEndReason}`；调度台账记 `run_start` / `run_end`（含 `endReason`、`runMs`、`exchanges`）。

```bash
node scripts/replay-scheduling.mjs --runs        # 段数、交接次数、时长、结束原因
node scripts/replay-scheduling.mjs --runs --json
```

## 8. 分阶段

- **P1**：段状态 + 段内立即投递 + `observeMs` 结账（先群聊，私聊不变）。→ 已随 P3 落地。
- **P2**：`checkMs` 回看 + `maxExchanges` + 增量提示词。→ 已随 P3 落地（回看为静默；增量见 `continuity.md`）。
- **P3**：`social-v1` 预设按上表校准（轮询节奏与跳过概率），跑一周对照。→ 未做，见 `docs/design/SCHEDULING_TASKS.md` 的 P5。

## 9. 风险

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| 段挂太久，成本反升 | 中 | `runMs`、`maxExchanges`、A4 守住 110% |
| 段内增量丢上下文 | 中 | 增量带"上一句说了什么"的一句话摘要 |
| 模型在段里空转 | 中 | 静默 `observeMs` 到点结账 |
| 与 steer/长任务冲突 | 低 | 段内 direct 仍走 steer；长任务结束在段内继续 |

## 10. 待决

1. ~~`checkMs` 的"回看"是否要在段内可见（发一条"我看看"还是静默回看）？~~ 已定（2026-11-27）：静默回看，只有真有待处理消息才开增量回合。
2. `social-v1` 的 `delivery.mode: forward` 是否要在 QQ 上真的启用（会用回文本直发）？
3. ~~段内增量的摘要由谁生成（调度器拼最近两句，还是模型自己带）？~~ 已定：调度器拼「上一句 + 这段时间的新消息」，走 `continuity.md`。

## 11. 不在本文范围

- 跨会话的在场（一个群一个段，互不影响）。
- 段的持久化（重启后段不恢复，按新回合处理）。
