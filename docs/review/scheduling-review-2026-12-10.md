# 会话调度审查报告

- 日期：2026-12-10
- 基线：`dev` @ `345cf56`（工作区有未提交的既有改动，本报告未改动任何源码）
- 范围：`src/bridge.js` 中调度相关段、`src/scheduling/*`、`src/turn/index.mjs`、`src/actions/groups/{presence,turn_finish,inbox_snapshot}.mjs`、`src/platforms/index.mjs`、`src/runtime/prompt-texts/turn.md`
- 规格：`docs/spec/SCHEDULING_SPEC.md` 及 `PRESENCE_*.md`
- 证据：`state/scheduling.jsonl`（2026-12-09T10:00Z–21:23Z，11.4h，3632 行）、`state/presence.jsonl`（19942 采样，18 会话）、`state/turn-log.jsonl`（4939 回合，15.5 天）

---

## 0. 结论摘要

调度**主链路是通的**：入站→合批→唤醒→开回合→说话→收尾→退场能完整跑完，三个观测面（台账/采样/回合日志）也都在落盘，排障材料比多数项目齐。问题不在"没做完"，而在**结构上有三处耦合**（准入、在场、预算），以及**一层已经脱钩的配置与文档**。

| # | 结论 | 严重度 | 证据 |
|---|---|---|---|
| 1 | 唤醒是"预记账 + 异步投递 + 20s 超时探测"的两阶段协议：调度器先记 open/turn_start/占住 busy，真正建回合的 `deliverWakeV2` 却还有第二套闸门（静默/角色卡/预算），闸门一 return 就没人回滚 | 高 | 11.4h 内 195 次 open、**94 次 abort（48%）**：stale_busy 47、pace 45 |
| 2 | `finished('replied')` 不校验状态：段已被 `runMs` 结掉（suspended）时会 `spoke()` 再 `startRun()`，产生没有回合的"幽灵段" | 高 | `scheduler.mjs:635-642` vs `569-578`；run_end `runMs` 158 次 |
| 3 | 两处未定义符号：`sampleHold`（`scheduler.mjs:653`）、`DEFERRED_MIN_MS`（`bridge.js:9317`），目前分别靠"配置键不存在"和"lease.min=300000 短路"侥幸不炸 | 高 | 全仓 `sampleHold` 0 命中；`DEFERRED_MIN_MS` 无定义无导入 |
| 4 | 预算退款无票据：`refundWakeBudgetV2` 无条件退 `st.wakeBudget`，静默拦截路径既不投递也不退款 → 令牌泄漏；重试/续话/注入各自绕开记账 | 中高 | `bridge.js:12799-12806`、`15439-15473`、`15495-15514` |
| 5 | "在场"有三套真相：调度器 `state`、presence 窗口对象、`turns.get()`；presence 全链 0 次使用 | 中高 | `turn-log` 中 `via=presence`=0；`scheduling.jsonl` 无 `presence_*` |
| 6 | 一层死代码/死配置：`dispatcher.mjs`（91 行）、`adaptiveDebounce`、`st.idleTimer`、`interrupt`、`spin.*.probability`、`shouldInjectAmbient`、`holdOnSilent`、`delivery.allowQuote/noQuoteInPrivate/longGapProbability` | 中 | 见 §4 |
| 7 | 规格与实现已分叉：presence 配置面、observing→held、heat 不得改窗、`inbox_snapshot(op=wait)`、§8 事件表 | 中 | 见 §3 |
| 8 | 实测指标离规格目标有距离：规格口径"在场覆盖率"≈**22.5%**（目标 ≥60%），ambient 预算拒绝 421 次/11.4h | 中 | 见 §5 |

一句话：**能跑，但正确性依赖"20 秒后发现不对再回滚"，配置有一层是装饰性的，文档描述的是另一套系统。**

---

## 1. 审查方法

1. **静态**：从 `bridge.js` 的装配点出发，沿 `wakeScheduler` 的全部 12 个调用面（`inbound/wake/fire/spoke/finished/abort/sleep/retry/suspend/snapshot/forget/dispose`）逐条走；对 `config.mjs` 的 schema 键做全仓"是否有读者"扫描。
2. **动态**：把 `scheduling.jsonl` 按 key 还原成时序，重点对齐 `plan→deny→open→abort→turn_end→run_end`；`presence.jsonl` 按分钟统计状态；`turn-log.jsonl` 统计终态/原因/时长。
3. **规格对照**：`SCHEDULING_SPEC.md` 逐条比对实现与 schema，区分"未实现 / 已改道未回写 / 文档内部矛盾"。

---

## 2. 实际架构（as-built）

### 2.1 组件与职责

| 组件 | 位置 | 职责 | 持久化 |
|---|---|---|---|
| `wakeScheduler` | `src/scheduling/scheduler.mjs` | 每会话状态机 `idle/suspended/delaying/opening/busy/observing/held`，全局单定时器 | 内存（`states`/`timers`） |
| 会话状态 `socialV2.conversations[key]` | `bridge.js` | `unread`/`wakeConfig`/`wakePacing`/`wakeBudget`/`presence`/`pace`/`backlogSinceWake` | `state/social-v2.json` |
| 准入闸门 | `bridge.js:12744` `openTurnForWakeV2` | 暂停/静默/角色卡/忙 | — |
| 投递闸门 | `bridge.js:15435` `deliverWakeV2InAddress` | **再次**判静默/角色卡；预算；pace；生成 prompt | — |
| 回合契约 | `src/turn/index.mjs` | `turns.open/finish`、`deferred until` 解析与钳制 | `state/turn-log.jsonl` |
| 在场窗口 | `bridge.js:9075-9137`、`12636-12716` | 模型主动开/续/取消；60s 采样结算 | `state/presence.jsonl` |
| 冷场试探 | `bridge.js:15664-15767` | `spin.idle/proactive` 到点唤醒 | 内存 timer |
| 策略 | `src/scheduling/config.mjs` + `heat.mjs` | schema→preset→policy；热度覆盖 | 平台档案 yaml |

### 2.2 一次入站到退场的实际时序

```
入站
 └ handleMessage → classifyDirect → appendSocialV2Message → noteConversationActivity
   → [reply 在场窗口? → presence_armed + scheduleWakeV2(delayMs)]   // 仅 direct reason
   → [在段内? → scheduler.inbound(ambient)]  → [backlog 阈值? noteBacklogArrivalV2]
   → scheduleWakeV2(reason) → scheduler.inbound → 状态机
        idle/suspended: windowDelay（合批）→ opening → fireOpening
        delaying: 升级规则 → opening，否则 markWaiting 等窗口
        busy: steer 通过 → inject；否则 markWaiting（1s×2^n，上限 30s）
        observing: runOver → endRun；否则刷新观察窗 → inject continuity / runPending
        held: direct → opening；否则等

fireOpening
 ├ takeBudget（direct 打空放行、ambient 打空拒绝）
 ├ openTurnForWakeV2  ← 闸门 A（暂停/手动静默/定时静默/角色卡/忙）
 │    └ ok → void deliverWakeV2(...).catch(abort)   ← 异步，先返回
 └ 记 open + turn_start + enter busy(busyCheckAt=+20s)

deliverWakeV2InAddress  ← 闸门 B（同样的静默/角色卡再判一次）
 ├ 直接 return（不回滚）→ 20s 后 fire: alive=false → abort(stale_busy)
 ├ 预算 preTaken / 再扣 / ambient 打空 → scheduleWakeV2 重排（调度器已被记为 busy）
 └ deliverPrompt → turns.open → prompt → agent

出站 say → scheduler.spoke（段内 exchanges++ / observe 重开）
收尾 turn_finish → settleTurnV2 → turns.finish → scheduler.finished
 ├ replied: observing 则只续观察；否则 spoke() 后再按 pending 重开
 ├ silent/deferred: endRun → suspended/held
 └ 段到期: fire → endRun('runMs') → suspended（回合仍在跑，直到自己 finish）
```

### 2.3 "在不在场"的三套真相

| 判据 | 谁维护 | 何时为真 | 生命周期 |
|---|---|---|---|
| `wakeScheduler.state ∈ {busy, observing}` | 调度器内存 | 有开放段/在跑回合 | 由 open/finished/fire 维护 |
| `st.presence` 窗口对象 | HTTP `/api/presence/request` | 模型显式申请 | 到 deadline / 收尾关闭 |
| `turns.get(key)` | 回合契约 | 真有回合在跑 | open→finish |

三者在正常路径上大致同步，但**错误路径上各走各的**：闸门 B 返回时 `turns` 没有、`state` 是 busy、presence 窗口可能还开着。这是 §4 S1 的根因，也是为什么 `turn_finish` 的 observe 闸门、唤醒延迟、段内注入要各自再判一遍。

---

## 3. 规格 vs 实现

| # | 规格条款 | 实现 | 判定 |
|---|---|---|---|
| D1 | §2.2 状态表：`observing` 观察到期 → `held`（"起保持定时器"） | `fire()`：observing 到期 → `endRun('silent')` → **`suspended`**（`scheduler.mjs:527-531`） | 实现与表冲突；且 §3 M4 自己写"holdMs 已删除、v2 没有这一段"，规格内部先矛盾 |
| D2 | §3 M4 presence 参数 `presence.plan {runMs, checkMs, maxExchanges, waitMs, observeMs}`；§5 表 `checkMs=30000`、`maxExchanges=12` | schema 只有 `runMs/observeMs/quietMs/requestMs`（`config.mjs:42-47`）；`checkMs` 是常量 `RUN_CHECK_MS=30000`；`maxExchanges` 全仓 0 命中 | 字段名与语义双分叉，文档未回写 |
| D3 | §3 M4 在场靠 `inbox_snapshot(op="wait")` 阻塞等待，夹在 1s–600s | 该 op 已删除（`inbox_snapshot.mjs` 只有 `snapshot`），替代品是 presence 窗口 | 文档过期；`PRESENCE_WINDOW_SPEC` 未在正文声明取代关系 |
| D4 | §3 M3：热度只影响预算上限与 ambient 注入，**不得改写合批窗口** | `effectivePolicy` 改写 `batching.ambient.quietMs/maxWaitMs`（hot 2000/4000，idle 8000）与 `backlog.quietMs`（`heat.mjs:131-153`） | 直接违反 |
| D5 | §5.5 B1：presence/steer 只进 schema，引擎暂不读 | presence 已被 `turn_finish`/`wake` 读取；steer 已注入 | 表过期 |
| D6 | §8 台账事件表：`plan/open/deny/steer/hold/observe_end` + presence.jsonl 固定字段 | 实际多了 `ambient/overflow/piggyback/queue/run_check/run_start/run_end/continuity_open/presence_armed/presence_open/close`；presence.jsonl 字段也扩了 | 事件表未回写 |
| D7 | §9 "替换后只留一条调度路径" | 仍有 5 个时间源：scheduler 单定时器、`spinTimer`、`presenceSampleTimer`、`silenceTick`、`sendLimitFlush`；`dispatcher.mjs` 另存一套合批算法 | "一条路径"未兑现 |
| D8 | §4.1 状态迁移表 `held` 由 `deferred` 收尾进入 | 实现一致；但 `silent + holdOnSilent` 分支为死分支（schema 无此键） | 部分实现 |
| D9 | §7 提示词变量 `presence.observeMs` | `turn.md:9` 只教了 observe 与 observeMs，未教 `quietMs`/`windowMs` | 能力存在但不可发现（见 S6） |

---

## 4. 缺陷清单

### P0（正确性 / 资源）

**S1 两阶段投递没有回执，靠 20s 超时探测兜底**

- 证据：`fireOpening` 记 `open`/`turn_start` 并 `enter busy` 后，`openTurnForWakeV2` 是 `void deliverWakeV2(...)` 同步返回（`bridge.js:12789`）。`deliverWakeV2InAddress` 在 `15439-15473` 再次判手动静默、定时静默、`roleRefresh`，命中即 `return`，**既不建回合也不 abort**。20s 后 `fire()` 见 `alive(key)===false` 才 `abort('stale_busy')`（`scheduler.mjs:505-509`）。
- 实测：11.4h 内 `open=195`、`abort=94`；其中 `stale_busy=47`、`pace_idle=24`、`pace_cooldown=21`、`denied_directed=2`。注意两类 abort 的后果不同：`pace_*` 来自 `bridge.js:13816` 且带 `retryAt`，会重排；`stale_busy` 来自 `scheduler.mjs:508` **不带 retryAt**，`abort()` 直接回到 `idle` —— 这条唤醒（可能是一次 @）就此丢掉，除非 `carry` 里还留着它。
- 影响：每一次这样的唤醒都白开一条 `turn_start`、占一份预算、晚 20s 才让路；`open` 数被虚增，`run_check`/`busy` 状态抖动，`turn_end` 与 `run_end` 对不上；`stale_busy` 那 47 次里有无法量化的"该回没回"。
- 根因：**准入判定有三份**（scheduler 的 `openTurn` 回调、`openTurnForWakeV2`、`deliverWakeV2InAddress`），但没有"投递结果"这条消息把三份同步回去。超时探测只能发现"没活着"，不能区分"被静默拦下 / 被角色卡跳过 / 投递异常 / 正在建会话"。
- 建议：见 §6.1（WakeReceipt）。最低成本的止血：`deliverWakeV2InAddress` 每个 `return` 前 `wakeScheduler.abort(key,{reason:code})`，并把 20s 探测降级为纯看门狗。

**S2 `finished('replied')` 在段已结束时会造幽灵段**

- 证据：
  ```js
  // scheduler.mjs:635-642
  if (terminal === 'replied') {
    if (st.state === 'observing') { reopenIfCarried(); return; }
    spoke(key);          // ← 不检查 inRun / state
    reopenIfCarried();
  }
  ```
  `spoke()` 在 `runOver` 时先 `endRun()` 再 `suspended`（`569-578`），随后 `finished` 又 `startRun()` → 一个没有 `turns` 支撑的段：`run_start` 有、`turn_start` 没有、`runExchanges` 从 1 起、`lastLine` 空。
- 触发条件：段被 `runMs`（30 分钟）结掉后，回合才 finish。实测 `run_end` 中 `runMs` 占 158/1222 采样，真实频率不低。
- 影响：幽灵段会在 `observing` 里挂 5 分钟，期间入站消息走 continuity 注入到不存在的回合（注入失败 → `runPending` → `run_check` 空转）；`turn-log` 的 `runExchanges` 统计被污染。
- 建议：`finished` 只对 `state==='busy'` 调 `spoke()`；`observing/suspended` 一律走 `reopenIfCarried`；`spoke()` 加 `segmentId` 幂等（同一回合只 `spoke` 一次）。

**S3 两处未定义符号（潜伏 ReferenceError）**

- `scheduler.mjs:651-655`：
  ```js
  } else if (terminal === 'silent' && policy?.presence?.holdOnSilent && !carried) {
    endRun(...); enter(key, 'held', { holdUntil: now + sampleHold(policy) });
  ```
  `sampleHold` 全仓只有这一处引用，无定义、无导入；`presence.holdOnSilent` 也不在 schema（`config.mjs` 无此键），所以当前不可达。
- `bridge.js:9317`：`Number(lease.min) || DEFERRED_MIN_MS`，`DEFERRED_MIN_MS` 未定义、未导入（`src/turn/index.mjs` 只有 `DEFERRED_MAX_MS=600_000`），当前靠 `lease.min=300000` 短路。
- 影响：任何一次"把 `presence.holdOnSilent` 打开""把 `wake.sleepMs.min` 调成 0"的配置改动，立刻 500 / 进程内异常。
- 建议：要么补定义并配 schema（推荐：`holdOnSilent` 不进 schema，直接删分支），要么删。`DEFERRED_MIN_MS` 在 `turn/index.mjs` 补 `export const DEFERRED_MIN_MS = 60_000` 并在 `parseUntil` 里用，别在调用点硬编码。

**S4 预算记账无票据，存在确定性的令牌泄漏路径**

- 证据：`takeWakeBudgetV2` 扣费后把凭据塞进 `st.wakeBudget`（`bridge.js:12736`）；`deliverWakeV2InAddress` 的静默/角色卡闸门在**预算消费之前**（`15439-15473` 早于 `15495`）直接 `return` → `st.wakeBudget` 留在原地。之后 `fire(busy)` 判 `alive=false` → `abort(stale_busy)`，**不退款**；下一次 `fireOpening` 又扣一笔并覆盖 `st.wakeBudget` → 第一笔永久泄漏。
- 另外 `refundWakeBudgetV2` 无条件退 `st.wakeBudget`，不校验这笔是否真的为"本次"扣的；`retry`（`scheduler.mjs:423`）跳过扣费但 `deliver` 侧仍可能再扣一次（`15498`）。
- 影响：ambient 桶被"看不见的唤醒"提前耗光，表现为"明明没说话却一直 429/延迟"，实测 `deny=421`（全部 `ambient-budget`），无法区分真超限和泄漏。
- 建议：见 §6.3（票据化）；短期在 `abort` 与 `deliver` 的所有 `return` 前统一 `refundWakeBudgetV2`，并给 `st.wakeBudget` 加 `id`。

**S5 presence 窗口的 deadline 语义与注释矛盾**

- `bridge.js:9103-9106`：`deadlineAt = min(now + windowMs, runCapAt > now ? runCapAt : now + windowMs)`。`runCapAt` 只在 `startRun` 时设置；若申请时**不在段内**（常见：模型在回合里为"下一段"申请），`runCapAt` 为 0 → 窗口按 `windowMs`（最长 1h）存活，但它并不拥有任何段，到点时既没有回合可续也没有注入通道；若在段内只剩 2 分钟，窗口被静默砍到 2 分钟，模型无感知。窗口生命周期因此与段解耦，`deadlineAt` 只对"段内申请"这一种情况有意义。
- 影响：模型对"我还能听多久"的心智模型与实际不一致；renew 上限 2 次也救不回来。
- 建议：窗口生命周期显式绑定 `segmentId`：无段时只允许 `requestMs ≤ 段剩余` 或直接 409；有段时把 `segment.deadlineAt` 写进响应，让模型知道真实上限。

**S6 presence 的 reply 窗口只覆盖 direct 唤醒，最常用路径不吃**

- `bridge.js:16667-16671`：`if (reason && reply窗口)` 才延迟。`backlog`/`ambient`（群聊里最常见的"攒够了叫你"）走 `scheduleWakeV2` 不延迟；`continuity` 直接注入。
- 影响：模型即便学会 `presence(purpose=reply)`，在群聊里也几乎感受不到"来人接话前先等 quietMs"的效果；而 `quietMs` 恰恰是群聊防抢话的关键参数。
- 建议：把窗口判定上移到 `planDispatch` 的统一入口（见 §6.1），对所有非 `direct` 的 tier 生效；或在 `scheduleWakeV2` 里统一加 `presenceQuietRemainingV2`（现在只在 `wakeOf` 之后一处）。

### P1（功能缺口 / 死配置）

**S7 `dispatcher.mjs` 是死模块，且与 scheduler 的合批是两套算法**

- `planDispatch` 只在 `bridge.js:194` 被 `import`，全文件 0 调用；`dispatcher.mjs` 91 行、`DISPATCH_*` 常量、`windowOf` 无人用。
- 两套合批：`dispatcher.windowOf` 用 `policy.batching[tier].{quietMs,maxWaitMs}` + `adaptiveDebounce`；`scheduler.windowDelay` 用同一份但语义按 tier 分（`257-270`）。`adaptiveDebounce` 是 `toEnginePolicy` 里硬编码 `true`（`config.mjs:416`），没有读者。
- 影响：读者会以为"改 dispatcher 就能改调度"，实际改了不生效；两套算法任一处修 bug 另一处不动。
- 建议：删除 `dispatcher.mjs` 与 `planDispatch` import；若坚持保留纯函数作为单测锚点，就让 scheduler 反过来调它，二选一，不允许并存。

**S8 热群"忙时注消息"是死路径**

- `shouldInjectAmbient` 只在 `heat.mjs:41` 定义、`bridge.js:233` import，全仓 0 调用；`scheduler.inbound` 的 busy 分支只对 `tier==='direct'` 注入（`scheduler.mjs:466-473`）。
- 影响：`heat.injectAmbient` 这个配置项完全无效；热群在它写半句话时来的消息只能等 30s 重试，而不是"塞进去让它一起看"。
- 建议：要么在 busy 分支调用 `shouldInjectAmbient`（需要传 heat 与 policy），要么删掉这个导出与配置项——不要留"看起来有"的开关。

**S9 `spin.*.probability` 从未被读**

- schema 有 `spin.idle.probability`、`spin.proactive.probability`（`config.mjs:58,63`，UI 标签"试探概率/开话题概率"），`spinPlanOf`/`armSpinTimer` 只读 `afterMs/cooldownMs/retryAfterMs/maxProbes`（`15696-15730`），`probability` 全仓仅 schema/文案命中。
- 现状（2026-12-10 深夜修）：概率已接上，且只在 `paceVerdict` 掷一次；`armSpinTimer` 不再掷骰（见附录 H）。
- 影响：管理员在控制台调概率，行为零变化；这类"哑开关"比没有更伤信任。
- 建议：要么在到点时按概率抽样（并补 `retryAfterMs` 语义），要么从 schema 与 UI 删除。

**S10 未读上限 30 硬编码，溢出静默发生**

- `bridge.js:1493` `unreadLimit: 30`；`trimUnreadV2` 每次溢出记一条 `overflow`（`12827`）。11.4h 内 164 次，合计丢 164 条消息出模型上下文（摘要会补，但原消息不可见）。
- 影响：活跃群（实测单群 250 回合/24h）里模型会"漏看"，且漏看是设计内的、不可配的。
- 建议：`unreadLimit` 进 schema（`batch.unreadLimit` 或 `wake.unreadLimit`），默认 30 保持一致；`overflow` 事件里带 `droppedSeqs` 以便复盘。

**S11 `turn_end` 台账不记 `replied`，观测面缺口**

- `finished` 只在最后 `else` 分支记 `turn_end`（`scheduler.mjs:657-660`），`replied` 走 `spoke()` 不记；`turn-log.jsonl` 有终态但 `scheduling.jsonl` 无法回答"这个回合说了话没有"。
- 建议：`spoke()` 或 `finished('replied')` 补一条 `turn_end`（带 `replied:true`），或让 `run_end` 承担；台账 schema 加版本号。

**S12 配置面与规格不一致（presence/预算/中断）**

- 规格 `presence` 是 `{runMs, checkMs, maxExchanges, waitMs, observeMs}`；schema 是 `{runMs, observeMs, quietMs, requestMs}`。
- 规格 `budget.wakesPerHour` 是 `{idle,warm,hot}` 三档（§5 表），schema 是单个数字。
- 规格有 `interrupt.mode`；schema 无 `interrupt.*`，`toEnginePolicy` 仍返回 `cfg.interrupt`（`undefined`），`config.mjs:521` 把 legacy `interrupt` 归一成 `steer`。
- 建议：以 code 为准回写规格，或补齐；二者必须有一个"真源"，并在 CI 里做 key 集合 diff（见 §6.4）。

**S13 `toEnginePolicy` 硬编码了 7 组"看起来可调"的值**

`batching.direct={0,0}`、`pacing.direct={3,20000}`、`pacing.ambient={6,300000}`、`backlog={enabled:true,wakeAfter:3,quietMs:60000}`、`heat={windowMs:180000,hotMessages:5,ambientCapacity:3,injectAmbient:true}`（`config.mjs:416-435`）。schema 里没有对应键，UI 调不到；规格 §5 却说这些是配置项。

**S14 静默/角色卡判定重复两遍，且顺序不同**

`openTurnForWakeV2`（`12746-12777`）与 `deliverWakeV2InAddress`（`15439-15473`）各判一次手动静默、定时静默、`roleRefresh`；两处使用的 reason 基名、`manualSilenceStageForReason` 的入参不同，任何一处补规则另一处就漂。这是 S1 的直接来源。

**S15 `presence` renew 上限可被"取消再申请"绕过**

`prev.renews>=2` 只对活跃窗口生效（`9093-9096`）；`cancel` 删除窗口，再 `request` 时 `renews=0`。规格说"最多续 2 次"，实际无硬上限。

### P2（可维护性 / 一致性）

- **S16** 三套在场真相（§2.3）没有统一查询入口；`isConversationBusyV2`、`activePresenceV2`、`turns.get` 各判各的。
- **S17** `abort` 原因枚举分散在 bridge 与 scheduler 两处字符串字面量，无统一常量；台账里 `because` 与 `reason` 字段名混用（`drop` 用 `because`，`deny` 用 `reason`）。
- **S18** `turn-log` 中 447/4939 条 `reason` 为空（9%），无法归因；`via` 只有 `explicit/turn/end/lease` 三值，`presence` 缺席（因为从未使用）。
- **S19** `presence.jsonl` 60s 采样、40000 行上限（约 37 小时），长周期指标（周/月覆盖率）算不出来；字段与规格 §8 声明的 `{at,key,state,consecutiveMs,unread,lastSpokeAt}` 不一致。
- **S20** `st.idleTimer` 只被 `clearSocialV2Timers` 清理、全文件无赋值（`15875-15882`）；`interrupt` 只出现在 `toEnginePolicy` 返回值里。
- **S21** `noteWakeDropped(null, ...)`（`17353`）产生 `key=null` 的台账行，聚合时要特殊处理。
- **S22** `openTurnForWakeV2` 同步返回 `{ok:true}`，但 `deliverPrompt` 的真实结果只进日志不进台账；`deliver` 事件的 `latencyMs/queueMs/batchSize` 只写不读，没有看板消费。
- **S23** "直接找上门"的原因集有两份且不一致：`src/scheduling/policy.mjs:11` = `{private, atMention, ownerRelay, speaker}`，`src/bridge.js:15179` = `{atMention, nameMention, question, poke, private, speaker, ownerRelay}`。`tierOf()` 用前者 → `question`/`poke`/`nameMention` 被归为 ambient：吃 15–20s 合批窗口、消耗 ambient 预算桶；而静默穿透、`silenceMissedDirect`、`steer` 判定用后者，把它们当 direct 放行。同一个"有人点名问它"的事件，在限流与穿透两层得到相反答案；`semanticWakeReason()`（`policy.mjs:57-67`）也把 `question` 映射成 ambient，提示词里的唤醒行会写成"环境唤醒"。
- **S24** `steer.graceMs`（"回合快结束别插话"）实际永不生效：`steer.mjs:31-32` 要求 `turn.endsAt > 0`，而 `bridge.js` 全文没有 `endsAt` 字段（grep 0 命中），回合对象只有 `openedAt/lastAt`。该参数在 schema 里可调、文档里写着，行为上恒为 no-op；配合 `maxPerTurn=3`，插话可能落在收尾前几秒而随回合一起丢失。同类：`policy.mjs` 的 `batchLimits()` 导出无任何调用方。
- **S25** `delivery.allowQuote`、`delivery.noQuoteInPrivate`、`delivery.longGapProbability` 三个 schema 键在 UI 上可调，但没有任何生效路径：前两个只被 `config.mjs:199-207` 的 `quoteAllowedFor`/`quoteDropReasonFor` 消费，而这两个函数全仓 0 调用（发送层 `bridge.js:9638/11041` 只读 `mergeHalves/maxMessageChars`）；`longGapProbability` 全仓只有 schema 与 preset 两处出现。即"关掉引用"不会真的丢 `replyTo`，"私聊不引用"也不会生效。

---

## 5. 实证

### 5.1 调度台账（2026-12-09T10:00Z–21:23Z，11.4h，4 个会话）

| kind | 次数 | 说明 |
|---|---|---|
| plan | 592 | 入站触发计划 |
| backlog | 576 | 积压触发 |
| deny | 421 | **全部** `ambient-budget` |
| defer | 245 | batch 188 / busy 57 |
| open | 195 | 调度器记账的开回合 |
| turn_start | 195 | 与 open 1:1 |
| deliver | 195 | 真正进入投递 |
| pace | 193 | pace 判定 |
| overflow | 164 | 每次丢 1 条未读 |
| speak | 124 | 出站 |
| run_check | 120 | open=false 96 / true 24 |
| ambient | 118 | 段内注入 |
| abort | 94 | stale_busy 47 / pace_idle 24 / pace_cooldown 21 / denied_directed 2 |
| continuity_open | 91 | 段内增量回合 |
| queue | 75 | busy 排队 |
| drop | 73 | 全部 `inbound:not_admitted` |
| turn_end | 65 | 仅 silent 64 / failed 1（**无 replied**） |
| run_start / run_end | 32 / 31 | 段 |
| piggyback / inject / hold_end / steer / forget | 12 / 10 / 7 / 3 / 1 | — |

每小时 open：14、34、24、54、31、18、3、6、1、7、3。峰值 54/h，超过 `wakesPerHour=12` 的预设——因为该上限只约束 ambient 桶，continuity/queue 重开不计。

### 5.2 在场采样（19942 行，18 会话，18.75h）

| state | 占比 |
|---|---|
| idle | 94.5% |
| suspended | 3.5% |
| delaying | 0.9% |
| observing | 0.8% |
| busy | 0.3% |

`runEndReason`：`silent` 683、`turn:silent` 381、`runMs` 158。段内 `runExchanges` 最高 17（采样口径）/65（台账口径），多数为 1。

### 5.3 回合日志（4939 回合，372.6h）

- 终态：replied 2814 / silent 1990 / deferred 67 / failed 54 / timeout 10 / completed 4。
- 入口：explicit 4414（89%）/ turn/end 515 / lease 10。
- 唤醒原因：continuity 1974（40%）、backlog 1079、空 447、atMention 293、poke 284、private 277。
- 时长：p50 4.5s，p90 10.6s，max 869s；步数 1–2 步占 83%。
- 近 24h 单群最高 250 回合（≈10.4/h）。

### 5.4 规格口径的"在场覆盖率"

口径（规格 §1.2）：**有人说话后 120s 内，该会话处于开放回合的比例**。用 `presence.jsonl` 的分钟采样 + `scheduling.jsonl` 的 `plan` 事件近似（同一 key 前 2 分钟内有过入站计划，且 state ∈ {busy, observing}）：

- 窗口内样本 342 条，其中 77 条处于开放回合 → **22.5%**，目标 ≥60%。

这是近似值（分钟粒度、`plan` 代替消息时间戳），但量级足以说明：**discrete 回合模型离"一直在场"仍有明显差距**，且 `delaying 0.9% + observing 0.8%` 说明段本身很少被打开。

### 5.5 解读

1. **限流不是主因**：`ambient` 容量 6、回填 5 分钟（=12/h），与预设一致；421 次拒绝里有相当一部分是 S4 的泄漏造成的"假打空"。
2. **abort 率 48% 是主因**：一半的"开回合"没变成回合，意味着台账上的 `open` 不能当作"说了话"的证据，指标会系统性偏乐观。
3. **段很短、很稀**：`observing` 仅 0.8% 采样，`runMs` 结束 158 次——段要么没开，要么开了 30 分钟被硬切。

---

## 6. 结构性修改建议

目标不是"修掉 22 个点"，而是让**下一类 bug 无处藏身**。四条主线，按依赖顺序。

### 6.1 准入回执（WakeReceipt）：把"预记账 + 超时探测"换成"请求—回执"

现状：调度器先记 open，投递再判一次，失败靠 20s 后 `alive=false` 猜。

目标协议：

```
plan  = { id, key, tier, reason, windowUntil, budget: token|null, deadline }
open(plan) -> { accepted: true, receipt }         // 唯一准入点
            | { accepted: false, code, retryAt }  // 明确拒绝
```

- 所有闸门（暂停/手动静默/定时静默/角色卡/预算/pace）只在 `open()` 内判一次；`deliverWakeV2` 退化成"拿到 receipt 就投递，失败 `settle(receipt, 'failed')`"。
- 调度器只依 `accepted/rejected` 迁移：accepted → busy；rejected → delaying(retryAt) 或 idle，并 refund。
- 20s `alive` 探测降级为纯看门狗（只处理进程内异常），不再承担正常拒绝路径。

收益：abort 从"正常路径"变成"异常路径"；`open`/`turn_start` 只会在真有回合时出现；预算扣/退一一对应。

### 6.2 在场统一：Segment 做一等公民，presence 只是它的约束

- 把 `run` 改名为 `segment`，结构化为 `{ id, startedAt, capAt, exchanges, lastLine, presence: { windowId, purpose, quietMs, deadlineAt, satisfiedAt } | null }`。
- `wakeScheduler.state` 不再单独表达"在不在场"：`busy/observing` 由 `segment` 派生；`held` 只是 `{ deferredUntil }`。
- `/api/presence/request` 只修改 `segment.presence`（无段时 409 或按 §6.1 的 plan 开段），删除独立的窗口对象与 60s 采样结算——`timeout` 由段的 deadline 统一触发。
- 所有查询走 `segmentOf(key)`；`turns.get` 只回答"有没有真的 agent 回合"。

收益：S5/S6/S15/S16 一起消失；`turn_finish` 的 observe 闸门、唤醒延迟、段内注入不再各判各的。

### 6.3 预算票据化

- `token = { id, bucket, amount: 1, at }`，随 `plan` 走；`settle(receipt)` 时确认消费；`refund(token.id)` 幂等。
- `continuity`/`retry`/`steer 注入` 显式标 `exempt: 'continuity'`，不参与扣费也不参与退款。
- 删除 `st.wakeBudget` 这个隐式单槽（它是 S4 的根源），改由 `receipt` 携带。

### 6.4 配置单一真源

- schema 是唯一契约；`toEnginePolicy` 只做"改名 + 补默认"，不再填魔数。把 §S13 的 7 组硬编码提成 schema 键（默认值等于现网值，保证行为不变），或删掉对应 UI。
- 加一个"消费者注册表"：每个 schema 键声明 `readBy: ['bridge.js:xxx', ...]`，单测断言"每个键至少一个读者、每个读者键都在 schema 里"。这是防"哑开关"再生的唯一低成本办法。
- `resolveSchedulingConfig` 的未知键报错很好，保留；再加"写入但不生效"告警（键存在、无读者）。
- 语义常量收敛：`directReasons`（tier / 静默穿透 / steer / 提示词唤醒行）只留一份导出，`bridge.js` 不再自建第二份（S23）；`steer.graceMs` 要么接上真实的 `endsAt`（回合对象增加 `endsAt = openedAt + maxMs`），要么从 schema 删除（S24）。

### 6.5 观测贯穿

- 引入 `wakeId`/`segmentId`/`turnId`，从 `plan` 贯穿到 `turn_end`/`run_end`；台账每条带 `v:2`。
- 补 `turn_end(replied)`、`presence_wake`（窗口到期叫醒）、`abort(code)` 的 `code` 枚举校验。
- `drop`/`deny` 统一字段名（`code`），`key=null` 单独归 `platform` 维度。
- 覆盖率指标由 `presence.jsonl` + `plan` 事件在脚本里算（`scripts/` 已有 `watch-message-link.mjs` 可扩展），不靠人肉。

### 6.6 文档治理

- `SCHEDULING_SPEC.md` 与 `PRESENCE_*` 合并成一份"当前契约"，带 `status: as-built`；过期的 `checkMs/maxExchanges/waitMs`、`held 迁移`、`inbox_snapshot(op=wait)` 要么改代码要么改文档，不允许并存。
- §8 事件表与 §5 配置表由代码生成（或 CI diff）：`node scripts/spec-drift.mjs` 校验 schema keys ↔ 文档表、ledger kinds ↔ 文档事件表。

---

## 7. 分阶段落地

| 阶段 | 内容 | 验收（用现有台账） |
|---|---|---|
| **P0 止血**（0.5–1 天） | 修 S2（`finished` 只对 busy `spoke` + `spoke` 幂等）；修 S3（删 `holdOnSilent` 分支 / 补 `DEFERRED_MIN_MS`）；S1 最低成本版：`deliver` 每个 `return` 前 `abort(code)`；S4 泄漏路径先补 `refund` | `stale_busy` 归零；abort 率 <10%；`turn_start` 与 `turn_end` 数量对齐；`presence_observe_pending` 不回归 |
| **P1 协议**（~1 周） | WakeReceipt + 预算票据（S1/S4/S14）；`shouldInjectAmbient` 接上或删（S8）；`spin.probability` 实现或删（S9）；`unreadLimit` 进 schema（S10） | abort 率 <5%；预算 `deny` 可逐条解释（有 receipt）；`inject` 在 hot 群 busy 时 >0；schema 无"无读者"键 |
| **P2 统一**（~2 周） | Segment 一等公民 + presence 并入（S5/S6/S12/S15/S16）；删 `dispatcher.mjs`/`adaptiveDebounce`/`idleTimer`/`interrupt`（S7/S20）；文档回写 + CI 漂移检查（S12/D1–D9） | 在场覆盖率 ≥60%（规格口径）；`via=presence` >0；spec↔schema diff = 0；`run_end(runMs)` 占比下降 |

约束：

- 每个阶段都**只动一条主线**，不同时改状态机与投递协议；每步都能单独回退（P0 的补丁天然可回退；P1/P2 按 receipt 字段加版本号）。
- 不新增"兼容旧路径"的开关；迁移期若必须，time-box 到阶段结束并删除。
- 每个阶段先在单群（`qq:group:100000006`，流量最高）灰度 24h，用 §5 的指标回归。

---

## 8. 明确不建议做的事

1. **不要给 `deliverWakeV2InAddress` 再加一层 if**——那会把 S1 变成三层闸门。要么上移，要么删。
2. **不要保留 `dispatcher.mjs` 作为"参考实现"**——它会持续诱使后来者改错文件；要单测就把逻辑抽成 `batchDelayMs` 的纯函数测试。
3. **不要把 presence 做成第二个状态机**——它只能是 segment 的字段，否则 §2.3 的"三套真相"会变四套。
4. **不要为"覆盖率"直接调大 `runMs`/预算**——先修 abort 与泄漏；指标会自己上来，而调参只会把问题藏进更长的段。
5. **不要在文档里写"当前不读"然后留着 UI**——要么实现，要么删 UI（S9 就是教训）。

---

## 附录 A：配置键 → 读者（抽样）

| schema 键 | 读者 | 状态 |
|---|---|---|
| `batch.quietMs/maxWaitMs` | `scheduler.windowDelay` / `dispatcher.windowOf` | 生效（dispatcher 死） |
| `presence.runMs/observeMs/quietMs/requestMs` | `scheduler.observeUntilFrom`、`bridge.js:9098-9106`、`turn_finish` 闸门 | 生效 |
| `presence.holdOnSilent` | — | **schema 不存在**，代码有（死分支） |
| `budget.wakesPerHour` | `config.toEnginePolicy` → `heat` / `pacing` | 生效（三档→单值，语义丢失） |
| `spin.idle.probability` | — | **无读者**（S21） |
| `spin.proactive.probability` | — | 修复前无读者（S21）；现由 `paceVerdict` 读取（附录 H） |
| `steer.graceMs` | `steer.mjs:31-32` 需 `turn.endsAt`，从未传入 | **无读者**（S26，死参数） |
| `pacing.replyDelayMs` | `pace.replyDelayOf` | 生效 |
| `delivery.gapMs/maxMessageChars/mergeHalves/maxMessagesPerReply` | `bridge.js:9638`、`11041`、发送层 | 生效 |
| `delivery.allowQuote/noQuoteInPrivate/longGapProbability` | `quoteAllowedFor`/`quoteDropReasonFor`（0 调用） | **无读者**（S25） |
| `turn.deferred.enabled` | `bridge.js:9310` | 生效 |
| `interrupt.*` | — | **schema 不存在**，`toEnginePolicy` 返回 undefined |

## 附录 B：关键行号速查

- `scheduler.mjs`：`startRun` 139、`endRun` 153、`observeUntilFrom` 173、`dueAtOf` 181、`arm` 194、`windowDelay` 257、`inbound` 303、`fireOpening` 417、`fire` 496、`spoke` 569、`finished` 602、`abort` 675；常量 29–43；`sampleHold` 653。
- `bridge.js`：`planDispatch` import 194、`createWakeScheduler` 231、`takeWakeBudgetV2` 12719、`openTurnForWakeV2` 12744、`refundWakeBudgetV2` 12799、`unreadLimit` 1493、`deliverWakeV2InAddress` 15435、预算块 15495-15514、`turn/finish` 9263、observe 闸门 9280、`DEFERRED_MIN_MS` 9317、`presence/request` 9075、deadline 9103、`settleTurnV2` 4715、`finished` 4752、`clearSocialV2Timers` 15875、`presenceSampleTimer` 12682、spin 15664、`noteSpoken` 14046、`presence_armed` 16667。
- `config.mjs`：`toEnginePolicy` 412、`adaptiveDebounce` 416、pacing 423-424、backlog 428、heat 429-435、presence schema 42-47、spin probability 58/63。
- `heat.mjs`：`heatOf` 102、`effectivePolicy` 123（batching 改写 131-141）。

---

## 附录 C：2026-12-10 复核追加（S26–S28）

### S26 `steer.graceMs` 无输入，且界面名易误读

- `src/scheduling/steer.mjs:31-32` 与 `:128-131` 要求 `turn.endsAt > 0` 才启用收尾宽限，但 `bridge.js` 从未把 `endsAt` 传给 `steerDecision`（全仓 `turn.endsAt` 只在注释/类型里出现）→ **`graceMs` 是死参数**，60000 的「收尾宽限」实际不生效。
- `qq-bridge-main/src/bridge.js` 搜 `maxPerTurn|steer` = 0：main 没有「单回合最多插几次」的限制；nexus 的 `steer`（忙时把直接找上门的消息插进在途回合）是独有能力，`maxPerTurn=3` 合理，应保留。
- 界面名「单回合最多插几次」会被读成 bot 主动插话，实际是被动接收。已拍板改为「消息中途插入上限」，分组「插话」→「中途插入」（`config.mjs:91-168` 的 `SCHEDULING_GROUPS` 与字段标签）。

### S27 睡眠租约不是唤醒闸门（比 §3 S9 更彻底）

`bridge.js:12500-15850` 区间 41 处 `wakeConfig` 引用逐行核对：默认值/加载/保存/刷新（12936-13178、13304-13367）、prompt 展示（15277-15278）、投递时清空与失败恢复（15535-15579）——**没有一处参与 `scheduleWakeV2`/`openTurnForWakeV2`/`deliverWakeV2` 的放行判断**。`bridge.js:15280` 注释明写「睡眠租约（wakeConfig）不再参与」；`12987` 注释「可唤醒性只看平台档案的触发面」。且投递成功会清 `sleepUntil`（15538），所以潜水连「到点才醒」都保不住。修法只能在主动源排期入口加闸门（见 UX 文档 §5.3），不能在投递侧补救。

### S28 `docs/_internal/prompts/` 是本地快照，不是运行时源

`.gitignore:61` 整目录忽略；`git log` 为空（从未提交）；`scripts/build-release.mjs:27` 的 `EXCLUDE_PREFIXES` 排除；全仓代码 0 引用；安装态 `~/.dsh` 与活档案 `profiles/platforms/qq/` 均无 `qq_wait_for_messages`。运行时真源是 `src/runtime/prompt-texts/turn.md` 与 `src/actions/groups/presence.mjs`。快照里有 5 行已删除工具的指令（`qq_wait_for_messages` ×4 份、`qq_mark_read` ×1、`qq_set_wake_config` 相关表述），已拍板同步为 `qq_presence` 写法。

## 附录 D：复核命令与结果（2026-12-10）

| 检查 | 结果 |
|---|---|
| `presence_open/close/armed`（`state/scheduling.jsonl`） | 0 |
| `"via":"presence"`（`state/turn-log.jsonl`） | 0；`terminal=deferred` 67 |
| `state/presence.jsonl` 状态分布（21094 条） | idle 19986 / suspended 706 / delaying 181 / observing 165 / busy 56 |
| `spin.proactive.probability` 读者（排除 config.mjs） | 0（修复前；现 1 处，在 `paceVerdict`） |
| `DEFERRED_MIN_MS` 出现次数 | 1（`bridge.js:9317`，无定义） |
| `longGapProbability` / `maxMessagesPerReply` 读者 | 0 / 0 |
| `wakeConfig` 在 `bridge.js:12500-15850` | 41 处，全为租约读写，无闸门 |
| `qq-bridge-main/src/bridge.js` 搜 `maxPerTurn` 与 `steer` | 0 |

## 附录 E：落地状态（2026-12-10 当日收尾）

本附录记录本轮实际改动的范围；附录 A/B 的行号与「死键」结论是改动前快照，行号已偏移，状态以本表为准。

### 已落地

| 项 | 改动 | 对应 |
|---|---|---|
| 延后回话下限 | `src/turn/index.mjs` 定义 `DEFERRED_MIN_MS = 60_000` 并导出；`bridge.js` 导入，`turn_finish(deferred)` 的窗口夹在 1–10 分钟 | S3 |
| 在场归因 | `deliverWakeV2InAddress` 在有活动窗口时写 `presence_wake`（`key/reason/purpose/windowMs/quietMs/waitedMs`） | S12 的最小闭环 |
| 冷场闸门 | `bridge.js` `sleepLeaseBlocksSpinV2`：`wake.infinite` 或 `sleepUntil > now` 时，`spin.idle` 与 `spin.proactive` 都不唤醒；睡眠期不消耗 `maxProbes` | S9/S27 的主动源部分 |
| 冷场概率 | 概率接上后收归一处：`paceVerdict` 掷一次骰，`armSpinTimer` 不再掷（附录 H） | S21 |
| 分条节奏 | `planOutboundMessages`：六成连发、四成停 `gapMs`；`longGapProbability` 命中时停 5–10 秒；v2 预设 `gapMs` 对齐 1000–3000 | S25 的分条部分 |
| 条数上限 | 发送口按 `maxMessagesPerReply` 拦截，超量返回 400 让模型合并 | S25 |
| 中途插入命名 | 删 `steer.graceMs`（死参数）；分组改「中途插入」、上限改「消息中途插入上限」；`interrupt` 映射与策略字段一并删除 | S26 |
| 死代码 | 删 `src/scheduling/dispatcher.mjs`、`scripts/test-dispatcher.mjs`、`adaptiveDebounce`、`shouldInjectAmbient`、`scheduler.finished` 的 `holdOnSilent/sampleHold` 分支 | S7/S8/S20 |
| R1 派生 | `readPlatformScheduling` 在 `capabilities` 之外补读 `tools.yml` 的 `risk: send` | M6/R1 |
| 提示词 | `src/runtime/prompt-texts/turn.md`、`src/actions/groups/presence.mjs` 工具说明；`docs/_internal/prompts/` 四份快照同步改为 `qq_presence` 写法 | S28 |

### 未落地（仍按 §7 的 P1/P2 排队）

- WakeReceipt 与预算票据（S1/S4/S14）：`abort` 仍按 `st.wakeBudget` 全局退，扣错桶/重复退的理论窗口还在。
- `finished()` 对 `observing` 直接返回、不记 `spoke()`（S2）：本轮回合已回话时观察窗不会续期，属状态机语义问题，牵动 `spoke` 幂等，未在本次动。
- Segment 一等公民与 presence 并入（S5/S6/S12/S15/S16）：在场仍是独立窗口，未落成 segment 字段。
- `unreadLimit` 进 schema（S10）、在场覆盖率与 `via=presence` 指标验收（§7 P2 验收项）。
- 文档漂移 CI（`spec-drift`）：本轮人工回写了 `docs/spec`，脚本未做。

### 验证

| 检查 | 结果 |
|---|---|
| `node scripts/test-scheduling-config.mjs` | 全绿（含 R1 工具表回退、48 叶子断言） |
| `test-scheduler / test-heat / test-scheduling-engine / test-scheduling` | 全绿 |
| `test-presence / test-pace / test-turn-contract / test-outbox / test-outbox-say` | 全绿 |
| `test-silence-schedule / test-session-proactive / test-steer` | 全绿 |
| `npm run verify:repo` | 114 通过 / 0 失败 |
| `npm run verify:imports` | 123 文件 / 414 具名导入通过 |
| `npm run verify:prompt-contract` | 通过 |
| `node scripts/check-prompt-texts.mjs` | 通过（turn 模板渲染 259 字 ≤ 260） |
| `node scripts/test-audit.mjs` | 176/176 全过（含 `test-prompt-golden` 基线重录） |
| `npm run docs:index:check` | 通过（新增 review 文档已入索引） |

## 附录 G · 追加修复（2026-12-10 夜）

背景：用户先要求「修复发现的问题」，随后说明第 4 条（冷场主动开口）需要进一步说明。本轮只修 1–3，**proactive 的 `afterMs`/跳冷概率保持原样**，等用户补充后再动。

### G1 准入拒绝 = 结论，不是故障

- `src/scheduling/scheduler.mjs` 的 `abort(key, { reason, retryAt, deny })` 新增 `deny`：
  `deny:true` → `endRun('turn:<code>')`、清 `pending/carry`、`suspended`、`turn_end(terminal:'denied')`，**不重试**；默认路径不变（`pace`/`session_reset`/`deliver_failed` 仍可重试）。
- `src/bridge.js` 准入拒绝处改为 `abortWake(turn.code, undefined, { deny: true })`，日志补「本段收口」。
- 台账面：`open → turn_start → abort(deny) → run_end → turn_end(denied)` 现在能配平，`run_end.endReason` 记 `turn:denied_*`。
- 现场依据：私聊 `1000000010` 在 `10:14:25Z–10:40:39Z` 连续 31 次 `continuity` 准入拒绝（`DENY_CODES.directed`），`run 42` 从 `10:13:55Z` 挂到 `10:43:55Z`，期间 `open/turn_start` 各 32 条、`turn_end` 0 条。

### G2 observe 窗口跨 `deferred` 保留

- `turn_finish(deferred)` 只关 `purpose=reply` 窗口；`purpose=observe` 保留到 `deadlineAt`，由 `presenceSampleTimer` 到期按 `timeout` 收。
- 依据：`100000006` 的 observe 窗口在 `run_end(deferred)` 两秒后被 `closePresenceV2('deferred')` 关掉，`presence_wake` 无从产生，`via=presence` 长期为 0——「退场前再听一段」等于没听。
- 存量一致性：`reply` 窗口仍随 `deferred` 关闭（`test-presence` 的 reply 用例保持绿）。

### G3 规格回写

- `docs/spec/SCHEDULING_SPEC.md` §2.2：增 `busy + deny → suspended` 行；修正 `observing 到期 → held` 为 `suspended`；I6 写明「准入拒绝是判定，不是瞬时故障」。
- `docs/spec/PRESENCE_WINDOW_SPEC.md` §6.1/§6.2/§6.3/§7：到期扫描改为实际的 `presenceSampleTimer`（60s）；`deferred` 关窗只对 `reply` 生效，`observe` 保留并说明原因。

### 增量验证

| 检查 | 结果 |
|---|---|
| `node scripts/test-scheduling-engine.mjs` | 32/32（新增 2 条 deny 用例：段内收口、段外不钉住） |
| `node scripts/test-presence.mjs` | 6/6（新增 observe 跨 deferred 用例） |
| `test-turn-contract / test-admission` | 16/16、7/7 |
| `test-scheduling-config / test-scheduler / test-heat / test-steer / test-pace` | 全绿 |
| `test-silence-schedule / test-session-proactive` | 4/4、6/6 |
| `node scripts/test-audit.mjs` | 176/176（88s） |
| `npm run verify:repo` | 114 通过 / 0 失败 |
| `npm run verify:imports` | 123 文件 / 414 导入通过 |
| `npm run verify:prompt-contract` | 通过 |
| `npm run docs:index:check` | 重新生成后通过 |

## 附录 H · 冷场主动频率对齐 main（2026-12-10 深夜）

背景：用户定「冷场主动属主动行为，应与其他主动行为一样由白名单统一管理」（m01761），随后定「实际频率应当和 main 的一致」（m01780）。

### H1 修复前为什么几乎不开口

- 冷场计时器（`armSpinTimer`）先 `rollSpinV2(0.3)`，命中才 `scheduleWakeV2('proactive')`；投递后 `paceVerdict` 又按 `spin.proactive.probability` 掷一次 → 0.3² = 0.09。
- 判定间隔固定 90 分钟（`cooldownMs 5400000`），且 `pace_idle` 回 `retryAt = now + 90min`，`bridge.js:13878` 照此排一枪 `followup` → 每轮都开出一个 20 秒后被 `stale_busy` 收掉的孤儿回合。台账 `1000000011`：`plan:34 deliver:14 pace:14 abort:20 open:14 turn_start:14 turn_end:4`。
- 有效频率 ≈ 90min / 0.09 ≈ 16.7h；main 是 15min 起判、30–90min 一次、p=0.3，期望 ≈ 3.3h。

### H2 改动

| 位置 | 改动 |
|---|---|
| `src/session/pace.mjs` | `pace_idle` 不再返回 `retryAt`（排期归冷场计时器），掷骰仍只在此处 |
| `src/bridge.js` `armSpinTimer` | proactive 分支删掉 `rollSpinV2`；重排改为 `cooldown × (0.5 + random())` |
| `src/bridge.js` 投递口 | `followup` 仅在 `retryAt > now` 时排，消除 0ms 孤儿回合 |
| `src/scheduling/config.mjs` | v2 预设 `spin.proactive.cooldownMs` 5400000 → 3600000（抖动后 30–90min）；标签改「开话题判定间隔」 |
| `scripts/test-pace.mjs` | 判定四改为断言不返回 `retryAt` |

### H3 仍未对齐

main 的四个概率修饰因子（`pendingThoughts×1.4`、30 分钟内说过×0.5、23:00–08:00×0.3、1 小时内自己刷屏×0.3）nexus 没有；nexus 夜间另有睡眠租约抑制，部分抵消但不能替代。等实跑一轮再看是否移植。

### H4 验证

| 检查 | 结果 |
|---|---|
| `test-pace` | 10/10 |
| `test-scheduling-config` | 21/21 |
| `test-scheduler` | 7/7 |
| `test-scheduling-engine` | 32/32 |
| `test-heat` / `test-steer` | 11/11、5/5 |

---

## 附录 I · 注入窗口与时间感（2026-12-10 深夜）

### I1 缺陷（三处，均经真实台账确认）

- **窗口取最旧**：`buildWakeSnapshotV2` 用 `slice(0, maxUnread)`，预算不足时 `break` 丢掉的是**最新**几条；控制台 hint 却写「按最近的优先保留」。
- **没有时间感**：快照不带「最新一条多久以前」，模型把十分钟前的旧账当实时对话接。
- **续读没有落点**：`partial` 只写「先处理当前消息」，不说续读起点与收尾水位；`unreadLimit` 只在 `config.json`，UI 不可见，且 `wakeMessageLimit` 上限 100 大于缓冲 30。

### I2 改动

| 位置 | 改动 |
|---|---|
| `src/bridge.js` `buildWakeSnapshotV2` | 窗口取最新 `maxUnread` 条；更早未读折成一行摘要先给，`readThroughSeq` 因此继续推进 |
| `src/bridge.js` `wakeTimeSenseV2` | 新增时间感：几点、最新一条多久以前、`staleChatMinutes`/`staleSilentMinutes` 三档提示，超沉默档加「旧账」警告 |
| `src/runtime/prompt-texts/notices/core.mjs` | 新增 `core.snapshot.time`；`snapshotNotice` 改为 main 口径的续读与水位约定 |
| `/api/config/message-inject` + `wakeInjectSettings` + `WAKE_INJECT_BOUNDS` | 新增 `unreadLimit` / `staleChatMinutes` / `staleSilentMinutes`；两条跨字段校验 |
| `public/console/pages/config/inject-section.js` | 新增三个字段；修正 `wakeMaxChars` 与 `wakeMessageLimit` 的说明 |

### I3 语义取舍

- 没有改成「直接丢最旧」：`readThroughSeq` 只推进「真正给过模型」的 seq，直接丢会让水位永远卡住。折成一行摘要是同时保住水位与预算的唯一做法。
- 预算连摘要都放不下时 `break`，水位停在那里——宁可下一轮再看，也不假装已处理。
- `wakeMessageLimit` 默认保持 20（main 为 12）：nexus 没有 in-turn wait 兜底。

### I4 验证

| 检查 | 结果 |
|---|---|
| `test-message-inject` | 3/3（新增缓冲/时间感越界与两条跨字段校验） |
| `test-token-economy` | 29/29 |
| `test-inbox-snapshot` | 5/5 |
| `test-console-ui` | 60/60 |
| `verify:repo` / `verify:imports` / `verify:prompt-contract` | 114/0、123 文件 414 导入、通过 |
