# 回到 v2 的手感：调度对照、social-v2 默认值与机制补充

> 状态：2026-11-26 方案稿。其中**机制与配置**（在场保持、观察窗、引导、预设键位）已被 [SCHEDULING_SPEC.md](../spec/SCHEDULING_SPEC.md) 取代；本文件保留 v2 的调研数据、逐项对照与论证过程。两处冲突时以 SPEC 为准。

这份文件回答三个问题：

1. social-v2 和现在的 nexus 在「什么时候开口」上到底差在哪，为什么 nexus 的群聊表现更差、token 反而更高。
2. 要让 QQ 平台默认跑出接近 v2 的手感，**配置**该怎么改（逐项对照，全部可调）。
3. 纯配置补不齐的部分，内核要补哪几个**中立机制**（不绑定平台语义），它们的接口、上下限和失败模式是什么。

不在本文件范围内：具体到代码行的改法（属于实施阶段，按 §6 的顺序逐批做）、语感与人格（继续归 `style.md` / 人格卡）。

写作口径：`social-v2` 指**行为特征**，不是「恢复 v2 的实现」。v2 的实现里有一段回合内强制阻塞（`qq_wait_for_messages` + 沉睡前强制观察），那是它最大的毛病，本方案不复刻；要复刻的是它带来的三个可观察结果——在场时间长、发言后有回看、被打断就让位。

---

## 1. 两代调度差在哪

先给结论：**nexus 不是「叫得太少」，而是「每叫一次只做一件小事」。** 它把「在场」拆成了很多次短回合，每次回合只看到一小段上下文、只说一句话；v2 则是少数几次长回合，每次回合里能看到整段对话、连说几句、而且说话之后还留在原地看有没有人接。

| 维度 | social-v2（qq-bridge-main） | nexus 现在 | 后果 |
| --- | --- | --- | --- |
| 一次回合多长 | 墙钟几分钟到十几分钟（`wait_for_messages` 最多等 300s，可连续多次） | 墙钟 p50 4.8s / p90 9.2s，硬上限 300s（`TURN_MAX_MS`） | v2 的「在场」发生在回合里；nexus 的回合一开就结束，人还没反应过来它已经走了 |
| 谁决定下一次醒来 | 模型自己：收尾时调 `qq_set_wake_config`（睡眠时长 + 触发条件 + 合批窗口），或 `qq_mark_read` 表示看过不接 | 调度器：`planDispatch` 六步决策 + 热度三档 + 双桶令牌 | v2 是模型自己排班，nexus 是系统排班；系统只能按条数和时间算，算不出「这句话是不是在等我」 |
| 在场怎么表达 | 回合内边听边回；说话前强制等够 300s 观察窗 | 发言后 30s 排一次 `followup` 新回合；`presenceWindowMs` 默认 0–0 | nexus 的「在场」只是「隔 30 秒再叫一次」，没有连续在场 |
| 发言后有没有回看 | 有，`replyCheck` 唤醒明说「回来检查是否有人回复」 | 有 `followup`，但提示词只说「被叫醒不等于必须说话」 | 回看存在，但模型不知道自己是在回看，容易当成又一次独立唤醒 |
| 冷场时怎么办 | `proactiveCheck` 时钟唤醒 + 提示「群里安静了一段时间，可以主动开话题」 | `probeAfterMs` 6 分钟 + `silenceEnded`；`wake.idle` 默认关 | 冷场基本没人管；`probability` 0.05 又让随机唤醒几乎不发生 |
| 正在干活时有人找 | 回合被 wait 占着，新消息只能排队等这一轮结束 | 同样排队（`isConversationBusyV2` → `pendingWakeReasons`），实测最长排了 **345.7 秒** | 两代都有这个毛病；nexus 因为回合短，感知上略好，但没有「让位」机制 |
| 一小时叫几次 | 实测 4.4 次 | 实测 21.2 次（基线日）/ 13.5 次（近 30h） | 3–5 倍。这是 token 与观感差异的主因 |
| 一次说几条 | p50 2 / p90 8 | p50 1 / p90 2 | nexus 像「冒个泡」，接不上话 |
| 唤醒到开口 | p50 28.6s | p50 4.4s | nexus 更快，但快不等于在场 |

数据来源：`docs/design/PRESENCE_BASELINE.md` §3（两代对照）、`state/scheduling.jsonl`（忙时排队 345,702ms 的样本）、`scripts/watch-message-link.mjs --json --hours 30`。

### 1.1 三个结构差异，解释了大部分观感

1. **回合是离散的，而且结束得太快。** nexus 的回合契约只允许 `replied / silent / deferred` 三种收尾，没有「继续待着」这个选项。模型要么说话、要么走开，中间没有「先听着」。v2 的「在场」恰恰是中间那一段。
2. **每次回合只看一小段。** 快照窗口 20 条、只有后 6 条给全文（`SNAPSHOT_BRIEF_CHARS = 60`，`src/bridge.js:15602`），24 小时有 825 条被挤出未读缓冲。看不到前文就无法接话，只能回最新一句。
3. **「被叫醒」和「我要说话」被拆成了两件事，但没有桥。** 提示词反复强调「被叫醒不等于必须说话」，却没有一句告诉模型「你刚说过话，现在是回来看有没有人接」——于是它每次都以同样的心态处理所有唤醒。

---

## 2. token 为什么会涨

### 2.1 先说结论与公式

一次唤醒的账单 ≈ `回合数 × 每回合 step 数 × 每次 step 重读的上下文 × (1 − 命中率 × 折扣)`。

nexus 在这条链上把**回合数**抬到了 v2 的 3–5 倍，把**每 step 上下文**也抬高了（会话更长、提示词块更多、压缩阈值 30 万 token 偏松，见 `src/auto-compact.js` 的 `thresholdTokens: 300_000`），命中率没有变差。两边相乘，总量自然涨。

### 2.2 实测数字

| 口径 | social-v2 | nexus 现状 | 来源 |
| --- | --- | --- | --- |
| 回合 / 24h | 104（4.4/h） | 508（21.2/h，基线日）；405（13.5/h，近 30h） | PRESENCE_BASELINE §3 / watcher |
| 唤醒 → 首条 | p50 28.6s / p90 760s | direct p50 1.2s；ambient p50 4.0s | 同上 |
| 每次发言条数 | p50 2 / p90 8 | p50 1 / p90 2 | 同上 |
| 每回合 step | **absent**（v2 侧未测） | p50 3 / p90 5 / max 15 | watcher `tokens.steps` |
| 每回合新输入（miss） | **absent** | p50 3,547 / p90 20,665 | watcher `tokens.missPerTurn` |
| 每回合输入当量 | **absent** | 54.8k（30h 合计 22.2M / 405 回合） | watcher `tokens.inputEqTotal` |
| 缓存命中率 | 98.11%（改造前 7 天） | 97.6–98.9% | MESSAGE_LINK_BASELINE / 台账 |
| 每天输入 token | **absent** | 11-24：618.4M；11-25：195.1M | `state/token-usage.jsonl`（只取 `k="turn"`） |
| 每天 step | **absent** | 11-24：3,322；11-25：1,429 | 同上 |

### 2.3 数据缺口要说清楚

**v2 侧的 token 基线现在拿不到**，原因有三，都要留痕：

1. `qq-bridge-main` 没有 `state/` 目录，`src/token-ledger.js` 只是写了「存到 `state/token-usage.jsonl`」，这份仓库从未在生产里跑过。
2. `.dsh/sessions` 里找不到 11-23/24 的 v2 生产归档：只有 `--C-Users-<用户名>-...-verify-live--`（0MB 文件）和 `--...-qq-bridge-enhanced-state-agents--`（mtime 停在 11-05/06）。
3. 因此本表 v2 列只能用**行为指标**（回合数、每条延迟）当代理，token 相关的格子一律标 `absent`，不拿估算冒充实测。

补法（按可靠性排序）：

- **A**：v2 若还有线上控制台，导出 usage 明细，按 `turn` 聚合一张同口径表（最好）。
- **B**：找到 v2 的 DSH 工作区归档，按 `turn/start`–`turn/end` 切分并累计 `request/header` 里的 usage（次好）。
- **C**：用 nexus 的「每回合输入当量 × 回合数比」估算 v2 总量（只能给区间，必须标注推算）。

在补到之前，**验收只认「回合数 × 每回合新输入」这两个 nexus 侧可测的量**，不引用推算出来的 v2 总量。

### 2.4 降低 token 的着力点，按性价比排序

| 着力点 | 预期 | 代价 |
| --- | --- | --- |
| 把回合数从 13.5–21/h 压到 4–6/h | 输入总量降 60–75% | 响应变慢；靠 direct 档（1.2s）兜住「有人找」的场景 |
| 压缩阈值 300k → 120k，并在回合边界整理历史 | 每 step 上下文降 30–50% | 长任务更容易丢前文；需要「前情提要」块补 |
| 发言后观察窗内**不新开回合**，改在回合内等待 | 每多一条回复省掉「一整次唤醒」 | 需要 §4 的 M1 机制 |
| 快照只给后 6 条全文 → 10 条 | 观感变好，token 微增 | 与「降 token」相反，属于必要投入 |

注意最后一行：**social-v2 不是「一味省 token」**。v2 的输入总量并不低，它贵在少数几次长回合；nexus 现在贵在很多次短回合。方向是「少而厚」，不是「更少」。

---

## 3. `social-v2` 的定义（可验收的行为特征）

不绑定实现，只描述用户能感知到的东西：

| 特征 | 判据 | 现值（nexus） | social-v2 目标 |
| --- | --- | --- | --- |
| 在场时长 | 一次发言后，仍在「可被接话」状态的时长 | 30s（一次 followup） | ≥ 2 分钟，且期间有人接就立刻回 |
| 唤醒密度 | 每小时被叫醒次数 | 13.5–21.2 | **4–6** |
| 发言密度 | 发言回合占比 | 63.2% | 30–50% |
| 一次说几条 | 每次发言的 `messages` 条数 | p50 1 | p50 ≥ 2 |
| 被叫到就回 | direct 档唤醒 → 首条 | p50 1.2s | ≤ 3s（保持） |
| 忙时让位 | 有人在干活时 @，多久被打断 | 无打断，排队可达 345s | ≤ 90s 让位 |
| 引用节制 | 带 `replyTo` 的发言占比 | 100% | ≤ 40% |
| 看得到全文 | 24h 被挤出未读缓冲的条数 | 802（阈值 165） | ≤ 165 |

这八条就是「默认配置是否接近 v2」的验收表。任何一档预设都应该能对这张表报数。

---

## 4. 机制补充（内核中立，只提供机制）

四处改动，全部由 `behavior` 字段驱动；内核默认值保持「关闭 / 无效果」，因此别的平台不受影响。

### M1 在场等待：`inbox_snapshot(op="wait")`

**问题**：回合结束后模型就失去「继续听」的能力，只能等下一次被叫醒。

**机制**：给 `inbox_snapshot` 增加 `op="wait"`，参数 `{ timeoutMs, since? }`。调用后这一次工具调用挂起，直到：

- 有符合条件的新消息 → 立刻返回消息列表（含 `readThroughSeq`），回合继续；
- 超时 → 返回空列表 + `timedOut: true`；
- 有 direct 消息到达 → 立刻返回（这就是 v2 的「边听边回」，但由模型自己决定要不要等）。

**约束**（全部走配置，不写死）：

| 配置 | 默认（内核） | 含义 |
| --- | --- | --- |
| `behavior.pacing.waitMs` | 0（关闭） | 单次等待上限；0 表示这个平台不提供等待 |
| `behavior.pacing.maxWaitsPerTurn` | 0 | 一个回合最多等几次 |
| `behavior.pacing.waitTotalMs` | 0 | 一个回合累计等待上限 |
| `socialV2.presence.maxTurnMs` | 600000 | 有等待时回合墙钟上限（无等待仍是 300s） |

**边界**：等待不重开提示词、不新增回合，只延长当前回合；等待期间收到的消息照常进未读缓冲，不会丢；等待被 `totalMs` 截断时返回 `exhausted: true`，提示词要求模型收尾。

**和 v2 的区别**：v2 是**强制**在收尾前等待（`preSleepWaitBlockedV2`），不等等不了；这里是**可选动作**，模型可以不等直接收尾。这是刻意保留的差别——强制等待正是 v2 被阻塞的根源。

### M2 忙时让位：`interrupt`

**问题**：agent 正在跑长任务时，@ 它的消息只能排队（实测 345.7s）。

**机制**：`sendWakePromptV2` 的 busy 分支增加一条前置判断——

```
if (tier === 'direct' && interrupt.enabled
    && turns.current(key).wallMs >= interrupt.afterMs
    && interruptsThisTurn < interrupt.maxPerTurn
    && now - lastInterruptAt >= interrupt.cooldownMs) {
  interruptCurrentTurn(key, reason);   // cancel + finish(via='interrupt') + 立即投递
}
```

`interruptCurrentTurn` 复用已有原语 `agentPort.cancel(sessionId)`（`src/agent-side/adapters/dsh/port.mjs:207`，底层 `session/cancel`），带 5s 超时；失败则退回原来的排队逻辑，不重试。

| 配置 | 默认（内核） | 含义 |
| --- | --- | --- |
| `behavior.pacing.interruptAfterMs` | 0（关闭） | 跑多久之后允许被打断 |
| `behavior.pacing.interruptMaxPerTurn` | 0 | 同一回合最多被打断几次 |
| `socialV2.interrupt.cooldownMs` | 60000 | 两次打断之间的最小间隔 |
| `socialV2.interrupt.directOnly` | true | 只有 direct 档能打断（ambient 永不让位） |

**记账**：`state/scheduling.jsonl` 新增 `kind="interrupt"`（`reason / wallMs / attempt / ok`），`turn-log.jsonl` 的 `via` 增加 `interrupt`。

**失败模式**：cancel 超时 → 保持 busy，消息继续排队，并记 `ok:false`；被打断的回合按 `terminal="unknown"` 记账，不当作 `failed`，避免污染失败率。

### M3 发言后观察窗：`observe`

**问题**：`autoFollowupMs` 只是「30 秒后再叫一次」，模型不知道自己是在回看，而且每叫一次就是一次完整唤醒（token 与观感双重成本）。

**机制**：`noteSpoken` 时记 `observeUntilAt = now + behavior.pacing.observeMs`。观察期内：

1. 新消息**跳过合批窗口**直接投递（reason 仍按 `direct`/`ambient` 归因，不伪造新原因）；
2. 若回合正处在 M1 的 wait 里，消息直接进 wait 的返回值，不新开回合；
3. 观察窗结束、且期间没人接，才排一次 `followup`（`followup` 只排一次，不链式续）。

| 配置 | 默认（内核） | 含义 |
| --- | --- | --- |
| `behavior.pacing.observeMs` | 0（关闭） | 发言后保持可接话的时长 |
| `socialV2.presence.observeChain` | 1 | 观察窗最多连续几次（1 = 只回看一次） |

**与 `autoFollowupMs` 的关系**：`observeMs` 决定「观察多久」，`autoFollowupMs` 决定「观察结束后多久叫一次」。两者都配时取 `max(observeMs, autoFollowupMs)`，避免两次唤醒叠在一起。

### M4 在场窗口：`presenceWindowMs` 的语义扩展

现在 `presenceWindowMs` 只在 `pace.mjs` 里挡 `probe`/`backlog`（`presenceUntilAt`），对唤醒节拍没有影响。social-v2 下让它多一个作用：**窗口内把热度档位抬一档**（idle→warm→hot），从而用更短的合批窗口、更快的 ambient 补桶。窗口结束自然回落，不需要额外定时器。

**验收**：窗口内 ambient 投递 p50 应从 4.0s 降到 ≤ 2.5s；窗口外不变。

---

## 5. 配置项改动对照清单

两档预设：`social-v1`（一代仿真：活跃期 + 每条消息即时反应、文本直发）与 `social-v2`（二代仿真：稀疏唤醒 + 在场保持 + 工具发言；QQ 默认）。下表「现在」列即 nexus 当前生效值；完整的 22 项键名、取值范围与解析顺序见 [SCHEDULING_SPEC.md](../spec/SCHEDULING_SPEC.md) §5，这里只列与「现在」不同的项。改动只作用于 QQ 平台默认，内核 `DEFAULT_*` 不动。

### 5.1 旧键怎么折进新键

| 旧键 | 新键 | 为什么 |
| --- | --- | --- |
| `socialV2.wake.*`（17 项，静默 `toInt`） | `scheduling.trigger / batch / budget / backlog` | 语义不变，并入同一份 schema，写错会报错 |
| `pacing.presenceWindowMs` | `presence.holdMs` | 现在只挡 `backlog`，改成通用「在场窗口」 |
| `pacing.probeAfterMs` / `idleAfterMs` / `idleEveryMs` | `spin.afterMs` / `spin.probability` / `spin.cooldownMs` | 三个键其实在说同一件事：冷场了要不要试探 |
| `send.allowQuote`（布尔） | `quote.probability` | 布尔表达不了「偶尔引用」，实测因此变成 100% |
| `pacing.observeMs` / `waitMs` / `maxWaitsPerTurn` / `waitTotalMs` | `presence.observeMs` / `waitMs` / `maxWaits` / `totalMs` | 从行为层挪到调度层，和其它节奏参数放一起 |
| `pacing.interruptAfterMs` / `interruptMaxPerTurn` | `steer.gapMs` / `steer.maxPerTurn` + `interrupt.mode` | 默认从「抢占」改为「引导」（§4 M2） |

### 5.2 触发与合批

| 配置键 | 现在 | `social-v1` | `social-v2` | 说明 |
| --- | --- | --- | --- | --- |
| `trigger.mode`（新） | —（攒批） | `everyMessage` | `mention+batch` | 每条消息都评估，还是先攒后判 |
| `trigger.ambientProbability`（新） | —（恒 1） | 0.1 | 1 | 一代「普通消息 10% 概率进入活跃」 |
| `directQuietMs` | 1200 | 0 | 1200 | 有人直接找，不攒批 |
| `directMaxWaitMs` | 3000 | 0 | 3000 | 同上 |
| `ambientQuietMs` | 4000 | 0 | 4000 | 无人点名的合批静默窗 |
| `ambientMaxWaitMs` | 8000 | 0 | 8000 | 群里连续说话时别切成两半 |
| `backlogWakeAfter` | 3 | 0（关） | 5 | 攒够几条才主动看一眼 |
| `backlogQuietMs` | 60000 | 0 | 120000 | 等群里安静 2 分钟再开口 |

### 5.3 在场、观察与收尾

| 配置键 | 现在 | `social-v1` | `social-v2` | 说明 |
| --- | --- | --- | --- | --- |
| `presence.holdMs` | 0–0（只有 `backlog` 挡） | 0 | 120000–300000 | 说完留在场 2–5 分钟 |
| `presence.waitMs` | 无动作 | 0 | 45000 | 回合内单次等待上限 |
| `presence.observeMs` | 30000（另开一回合） | 0 | 300000 | 发言后的观察窗 |
| `steer.gapMs` | — | —（关） | 800 | 忙时插话的最短间隔 |
| `interrupt.mode` | — | `off` | `steer` | 引导优先，`preempt` 只作可选升级 |
| `turn.maxMs` | 300000 | 60000 | 600000 | 有等待时的墙钟上限（v2 的 wait 是 300s×2） |
| `deferred.minQuietMs` | 60000 | 0（关） | 20000 | 「一会儿」最短 20s |
| `deferred.maxQuietMs` | 600000 | 0 | 180000 | 「一会儿」最长 3 分钟 |

### 5.4 预算与冷场

| 配置键 | 现在 | `social-v1` | `social-v2` | 说明 |
| --- | --- | --- | --- | --- |
| `budget.wakesPerHour` | 4/8/12（heat 三档） | 0（不限） | 4/8/12 | 冷却由活跃度和冷场试探自然形成 |
| `heat.windowMs` | 180000 | —（不参与） | 180000 | 只用于预算缩放与是否注入 |
| `heat.hotMessages` | 5 | — | 5 | 同上 |
| `heat.injectAmbient` | true | false | true | 回合中注入保留 |
| `spin.afterMs` | `probeAfterMs` 360000 | 360000 | 1800000 | 多久没动静算冷场 |
| `spin.probability` | `idleSkipProbability` 1（形同关闭） | 0.25 | 0.2 | 冷场时主动开口的概率 |
| `spin.cooldownMs` | `idleEveryMs` 0 | 120000 | 5400000 | 两次试探之间至少隔多久 |
| `pacing.skipProbability` | 0 | 0.15 | 0 | 一代会随机吞掉一些消息 |
| `suppress.cooldownMs` | 0 | 0 | 10000 | 两条发言之间至少隔 10s |

### 5.5 投递与行为层

| 配置键 | 现在 | `social-v1` | `social-v2` | 说明 |
| --- | --- | --- | --- | --- |
| `delivery.mode`（新） | `tool` | `forward` | `tool` | 文本即消息，还是必须调发送工具 |
| `delivery.maxMessageChars`（新） | 无上限 | 500 | 500 | 两代都是 500 |
| `gapMs` | `replyDelayMs` 1200–3000 | 1000–3000 | 800–6000 | 分条间隔 |
| `quote.probability`（新） | `allowQuote: true`（实测 19/19） | 0 | 0.15 | 引用从「开/关」变成概率 |
| `send.burstMaxMessages` | 8 | 8 | 8 | 一次最多 8 条 |

### 5.6 新增字段的落点

新增字段分两类，落点不同，别混：

1. **调度字段**（`trigger.*` / `batch.*` / `presence.*` / `budget.*` / `spin.*` / `steer.*` / `quote.probability` / `gapMs` / `deferred.*` / `turn.maxMs`）：进 `src/scheduling/config.mjs` 的 schema 与 preset 表，由 `resolveSchedulingPolicy` 统一产出，**不再进** `behavior.mjs`。
2. **平台档案字段**（`delivery.mode` / `delivery.maxMessageChars`）：进平台档案 schema + 能力降级表；`delivery.mode` 的默认值由平台能力推导（见 SPEC §6.1），不要求人工填。

这样 `behavior.mjs` 的 49 个键只保留「这个群怎么说话」的行为项（表情、@、引用开关的旧键随迁移删除），调度节奏只有一个入口。

---

## 6. 提示词改动完整对照清单

原则：**内核提示词只说机制（能做什么、怎么收尾），平台提示词说这个地方什么样**。v2 的唤醒文案之所以有效，是因为它每次都告诉模型「你为什么醒来」，而不是靠更长的人格描述。

### 6.1 逐条对照

| 位置 | 现在 | social-v2 改成 | 依据 |
| --- | --- | --- | --- |
| `src/runtime/prompt-texts/turn.md` 第 1 段 | `唤醒原因：{{wake.reason}}；上次回合以来新增 {{wake.batch}} 条。`（`wake.reason` 取值是英文 `direct/followup/resume/ambient`） | 改为中文句子：`direct`→「有人直接找你」；`followup`→「你刚说过话，回来看看有没有人接」；`resume`→「你约的『一会儿』到点了」；`ambient`→「群里在聊，你之前在场」 | 模型读不出 `ambient` 是什么；v2 的 `replyCheck` / `proactiveCheck` 就是靠这句话定位心态 |
| 同文件第 2 段 | `有人直接找你，别用沉默收场。`（条件 `wake.directed`） | 保留；补一句「这一轮先处理它，别接着做手上的事」 | 配合 M2 打断后的心态 |
| 同文件收尾段 | 「被叫醒不等于必须说话……说过话写 replied；看过决定不说写 silent；现在不说、稍后要回来说 deferred」 | 保留三段，新增：`silent` 要写「为什么不说」（一行理由）；`deferred` 的 `until` 上限改为可配（默认 180s，原来写死 300s 示例） | v2 的 `qq_mark_read` 也要求交代「看过」，只是没要求理由 |
| `turn.md` 新增条件段 `if:presence.wait` | 无 | 「你可以用 `inbox_snapshot(op="wait", timeoutMs=…)` 在回合里等一会儿：有人直接找你时会立刻返回。最多等 {{presence.maxWaits}} 次、合计 {{presence.totalMs}}；等够了就收尾，不要一直等。」 | M1 的唯一入口；不写这段模型不会用 |
| `turn.md` 新增条件段 `if:presence.observe` | 无 | 「你刚发过言。接下来 {{presence.observeMs}} 内如果有人接，就直接接着聊；没人接就收尾，不要重复打招呼。」 | v2 的「沉睡前观察」等价物，但不强制 |
| `turn.md` 新增条件段 `if:wake.interrupted` | 无 | 「刚才有人在等你，你手上的事被打断了。先看新消息；原来那件事如果还重要，处理完再回去。」 | M2 打断后必须解释，否则模型会当成自己出错 |
| `src/runtime/prompt-texts/outbox.md` | 「指向某条消息带 replyTo」 | 补一句「只有接的不是最新一条、或容易被误会成回别人时才带 `replyTo`；连着发几条时让第一条指清楚就够了」 | 现在引用率 100%，文案里没有任何节制要求 |
| `src/runtime/prompt-texts/actions.md` | 「参数以工具的 schema 为准」 | 不变 | — |
| `profiles/platforms/qq/mechanics.md` 新增 `[在场与离场]` 段 | 无 | 「群聊里可以停留一会儿，也可以走开：停留多久由这个群的节奏决定，不需要你自己计时。走开不用打招呼；回来不用解释去哪了。」 | 现在 `mechanics.md` 完全没提「在场」，模型只能从 `style.md` 猜 |
| `profiles/platforms/qq/style.md`「主动开话题」段 | 「或收到『主动机会』唤醒时」 | 改为「或冷场被叫醒时」 | `主动机会` 是 v2 的原因名，nexus 里已经不存在 |
| `style.md`「像真人一样漏看/迟到/离场」段 | 「不想聊了可以自然离场，但不要频繁潜水/消失」 | 保留，补一句「刚说完话别马上消失，留一会儿看有没有人接」 | 与 M3 对齐 |
| `src/bridge.js:15602` `SNAPSHOT_BRIEF_CHARS` | 60 | 160（`socialV2.context.briefChars` 可配） | 60 字只能看到半句话，接不上 |

### 6.2 文案草案（可直接作为改后文本）

`turn.md` 改后全文（条件段按开关裁剪）：

```md
<!-- if:wake.reason -->
{{wake.line}}；上次回合以来新增 {{wake.batch}} 条。
<!-- /if -->
<!-- if:wake.interrupted -->
刚才有人在等你，你手上的事被打断了。先看新消息；原来那件事如果还重要，处理完再回去。
<!-- /if -->
<!-- if:wake.directed -->
有人直接找你，这一轮先处理它，别接着做手上的事。
<!-- /if -->
<!-- if:presence.observe -->
你刚发过言。接下来 {{presence.observeMs}} 内如果有人接，就直接接着聊；没人接就收尾，不要重复打招呼。
<!-- /if -->
<!-- if:presence.wait -->
想多听一会儿可以用 {{act.wait}}（timeoutMs）：有人直接找你时会立刻返回。最多 {{presence.maxWaits}} 次、合计 {{presence.totalMs}}；等够了就收尾。
<!-- /if -->

被叫醒不等于必须说话。收尾用 {{act.finish}} 交去向：说过话写 replied；看过决定不说写 silent，附一句为什么不说；现在不说、稍后要回来说 deferred，并给 until（如 quiet:180s），只想被点名时再回来加 onEvent=directed。
没交去向的回合按沉默结算；消息没内联时用 {{act.snapshot}} 读。
```

新增模板变量：`wake.line`、`wake.interrupted`、`presence.observeMs`、`presence.wait`、`presence.maxWaits`、`presence.totalMs`、`act.wait`。变量必须登记进 `KNOWN_VARIABLES`（`src/runtime/prompt-texts/registry.mjs`），缺值会直接抛错——这是刻意的，避免提示词静默留白。

### 6.3 不该改的

- `style.md` 的语感段落（反 AI 味、主体性、分条、引用节奏）整体保留：它描述的是「怎么说话」，与调度无关，改了会牵动人格。
- `mechanics.md` 的「认人」「内容形态」段落不动。
- 不把 v2 的唤醒原文整段搬回来：`【沉睡前强制等待】` 这类要求与 M1 的可选等待冲突。

---

## 7. 实施顺序与验收

按「先能回滚、再动机制」排：

| 批次 | 内容 | 是否动代码 | 回滚方式 | 验收 |
| --- | --- | --- | --- | --- |
| S0 | 本文件 + 索引 | 否 | — | — |
| S1 | §5 的纯配置项（不含新增字段） | 否 | 改回现在的值（`preset: social-v2` 的覆盖项逐个回滚） | 唤醒密度 ≤ 8/h、每次发言 p50 ≥ 2 |
| S2 | M1 `wait` 动作 + `presence.*` 字段 | 是 | 字段置 0 即关闭 | 发言后 2 分钟内有接话时，回合能连续处理，不新开唤醒 |
| S3 | M3 观察窗 + M4 窗口抬档 | 是 | 同上 | ambient 投递 p50 ≤ 2.5s；`followup` 占比下降 |
| S4 | M2 打断 | 是 | `interruptAfterMs: 0` | 忙时 direct 排队 p90 从 22s 降到 ≤ 5s；`interrupt` 记账可见 |

每批收尾都跑：

```bash
node scripts/watch-message-link.mjs --hours 24 --json
```

对照 §3 的八条判据报数，并把「未达标 / 部分达标」写进 `docs/design/PRESENCE_TASKS.md` 的偏差表，不留在口头。

### 7.1 反向指标（防止改过头）

| 指标 | 阈值 | 越界说明 |
| --- | --- | --- |
| 每小时唤醒 | > 8 | social-v2 没生效，节拍仍太密 |
| 发言回合占比 | > 55% | 变成「有叫必回」 |
| 每次发言条数 p50 | < 2 | 仍是单气泡 |
| direct 唤醒→首条 p90 | > 5s | 合批误伤了 direct |
| 打断次数 / 小时 | > 6 | 打断太频繁，agent 干不成事 |
| 24h 溢出 | > 165 | 快照窗口仍不够 |

---

## 8. 风险与不做的事

**不做**：

- 不恢复 `preSleepWait` 的强制等待（v2 被阻塞的根源）。
- 不恢复「一个回合活十几分钟」的无限在场（token 与时延都不可控）。
- 不恢复「每条消息都叫醒」的即时模式（AstrBot 老路）。
- 不为「像人」加随机阻塞或随机沉默（`PRESENCE_MODEL.md` 设计原则第 2 条）。
- 不做话题判定（热度只用条数 + 自己是否刚说过话，见决策 D1）。

**风险**：

| 风险 | 触发条件 | 处理 |
| --- | --- | --- |
| 等待把回合拖长，token 上升 | `waitMs` 配得过大 + 群很吵 | `waitTotalMs` 封顶；等待不重开提示词，只多一次工具往返 |
| 打断误伤长任务 | `interruptAfterMs` 太小 | 只对 direct 生效；每回合上限 2 次；冷却 60s |
| 观察窗导致重复唤醒 | `observeMs` 与 `autoFollowupMs` 叠加 | 取 `max()`，并且 `followup` 只排一次 |
| 压低唤醒后「叫不动」 | `ambientRefillMs` 过大 | direct 档不受影响；`backlogWakeAfter` 兜底 |
| 配置项散落三处 | 新增字段漏 `FIELD_TYPES` | 见 §5.4；`node scripts/test-behavior.mjs` 会拦 |

---

## 9. 附：口径与数据来源

| 数 | 来源 | 复现 |
| --- | --- | --- |
| 回合数、发言占比、每次条数 | DSH 会话归档 + `state/turn-log.jsonl` | `node scripts/watch-message-link.mjs --json --hours 24` |
| 投递延迟、排队归因 | `state/scheduling.jsonl` | 同上 `latency` 段 |
| token 每日增量 | `state/token-usage.jsonl`，只取 `k="turn"`（`k="base"` 是累计快照，重复写，不能求和） | `scripts/measure-message-link.mjs` |
| v2 对照指标 | `docs/design/PRESENCE_BASELINE.md` §3、`docs/design/MESSAGE_LINK_BASELINE.md` §4 | 归档在 `--...-qq-bridge-*--` 工作区 |
| 回合契约常量 | `src/turn/index.mjs`（45s / 120s / 300s / 600s） | — |
| 策略默认值 | `src/scheduling/policy.mjs` `DEFAULT_POLICY` | — |
| 行为默认值 | `src/session/behavior.mjs` `DEFAULT_BEHAVIOR` | — |
| QQ 平台默认 | `profiles/platforms/qq/platform.yml` `behavior` 段 | — |

> 口径提醒：`latencyMs` 是从「最后一条来信」算到「投递」的距离，对 `clock` 档天然包含模型自己约的等待，混在一起看会把 p90 抬到无意义量级；响应性只看 `tier=direct`。
