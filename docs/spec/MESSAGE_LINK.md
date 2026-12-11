# 消息链路重构 Spec（v1.0 · 实施基线）

> 三份文档分工：[MESSAGE_LINK_REWORK.md](../design/MESSAGE_LINK_REWORK.md) 讲**为什么改**（取证、缺陷、架构、验收口径）；[MESSAGE_LINK_PROMPT_DIFF.md](../design/MESSAGE_LINK_PROMPT_DIFF.md) 讲**提示词逐条怎么变**；本文讲**做成什么样**（数据形状、接口、时序、删除清单、测试）；[MESSAGE_LINK_TASKS.md](../design/MESSAGE_LINK_TASKS.md) 讲**分几批做、什么算做完、偏离了记在哪**。
>
> 状态：实施基线，未开工。任何实现与本文不一致，先按 TASKS §3 登记偏差。

## 0. 硬约束

| 编号 | 约束 | 评审怎么查 |
|---|---|---|
| C1 | 控制台只复用 `public/console/components/**` 的既有组件；新增组件放同一目录、沿用既有命名与间距；页面里不写内联样式、不重复定义卡片/表格/表单结构 | 页面 diff 里不出现新的 `style=` 与手写 CSS 类；新组件有同目录兄弟 |
| C2 | 不留兼容层：旧字段、旧工具、旧路由、旧文件名在所属批次同批删除；不做双读、不留 `legacy` 开关 | `grep` 旧符号为 0 |
| C3 | 注释只描述当前行为，不写「以前是 X / 曾经叫 Y」 | 逐条看新增注释 |
| C4 | 文档与代码同批更新：本文件、TASKS、受影响的 `docs/*.md`、控制台文案 | 每批 diff 里文档与代码同时出现 |
| C5 | 核心中性：`src/**` 不出现中文 `【`（`src/runtime/prompt-texts/**` 除外）、不出现平台词（群聊/私聊/QQ/拍一拍/合并转发） | 归属 lint |
| C6 | 可观测：每个新决策点写台账；新增字段进 §11 的采集口径 | `state/*.jsonl` 有数据 |

## 1. 范围

**在范围内**：Inbox、Dispatcher、Turn、Outbox、Context 五层；工具面三件套（`inbox_snapshot` / `say` / `turn_finish`）；提示词模板化与动作清单；平台侧 `mechanics.md` / `style.md` / `lexicon.yml` 与 `behavior.deferred`；旧路径删除与状态迁移。

**不在范围内**：平台网关（SnowLuma）与 OneBot 协议、DSH 适配器的会话协议、人格卡/记忆/审批/工作区、控制台其它页面、调度参数调优本身。

## 2. 不变量

每条都必须有自动化断言；没有断言的不变量不算数。

| 编号 | 不变量 | 断言方式 |
|---|---|---|
| INV-1 | 一条入站事件只写一次 Inbox，`seq` 会话内单调递增，重启不回退 | `test-inbox`：重放同一批事件 seq 不重号、不回退 |
| INV-2 | 任何被受理的唤醒原因，最终要么产生一次投递，要么留下一条 `deferred` 记录 | 台账对账：`pendingWakeReasons` 为空 或 每条都有归宿 |
| INV-3 | 同一会话同时最多一个回合；回合内的新事件只排队 | `test-turn-contract`：并发唤醒只产生一个回合 |
| INV-4 | 回合必有终态，取值只有 `replied` / `silent` / `deferred` / `failed` / `unknown` | `turn-log` 里 `terminal` 非空率 100% |
| INV-5 | 回合内不存在 > 5s 的阻塞调用 | 工具注册表 `maxBlockMs` 超限即审计告警；工具调用台账里无超限行 |
| INV-6 | 单条发送失败不影响其它会话；重试 ≤ 3；同会话内顺序保持 | `test-outbox`：注入失败后其它会话照常 |
| INV-7 | 提示词模板里的变量全部来自注册表；渲染结果不含 `op=` / `timeoutMs=` / `throughSeq=` | 归属 lint + 渲染断言 |
| INV-8 | 只有 `platform.yml` 的平台能完成一次完整唤醒渲染 | `test-neutral-platform` |
| INV-9 | 删除即消失：批次完成后旧符号 grep 为 0 | 各批门槛 + B7 总检 |
| INV-10 | 每次投递、每次终态、每次 deferred 都有台账行 | `turn-log` 的 `via` / `terminal` 分布与事件数对账（`terminal:'deferred'` 即 deferred 记录） |

## 3. 数据模型

### 3.1 Inbox 事件

```jsonc
{
  "seq": 1841,                 // 会话内单调，与平台原始序号解耦
  "at": 1795488853924,         // 平台时间（毫秒）
  "kind": "message",           // message | edit | recall | reaction | presence | member | digest
  "actor": { "id": "10086", "name": "阿离" },
  "body": [ { "type": "text", "text": "在吗" } ],   // 语义段，不是平台消息链
  "replyTo": 1839,             // 引用的事件 seq（无则省略）
  "mentions": ["self"],        // 语义：self / others 的 id
  "directed": true,            // 适配器判定：@ / 回复 bot / 私聊 / 点名
  "raw": { }                   // 仅 debug 档保留，生产默认不落盘
}
```

- `kind: "edit"` / `"recall"` 是**状态变更**：改写既有事件并追加一条记录，**不**单独触发唤醒。
- `kind: "digest"`：`{fromSeq, toSeq, count, heads: [...首行], summary}`，用于超容量折叠；它**同样唤醒**，只是不逐条展示。
- 存储：`state/inbox/<key>.jsonl`，append-only；按天切文件；单会话保留 `≤ 2000` 条或 `≤ 1 MiB`（先到者折叠为 digest）。

### 3.2 游标

| 名字 | 含义 | 谁推进 |
|---|---|---|
| `deliveredSeq` | 已展示给模型的最后一条 | 内核（投递成功后） |
| `readThroughSeq` | 模型明确确认处理到的最后一条 | 模型经 `turn_finish({readThroughSeq})` 声明；`turn/end` 收敛时**不**推进 |
| `pendingSince` | 最早未处理事件的到达时间 | 内核 |

三态分类沿用 `src/scheduling/cursor.mjs`：`explicitAck`（终态）/ `unreadStill`（仍需投递）/ `overflowed`（已用 digest 唤醒，不要求补读；`pendingWakePlanV2` 现在会按摘要补一次唤醒，`action:'digest'`）。

### 3.3 回合

```jsonc
{ "turnId": "m3x-1a2b", "key": "qq:group:100000006", "sessionId": "session-…",
  "reason": "direct", "tier": "direct",
  "startedAt": 1795488853924, "endedAt": 1795488860321,
  "terminal": "replied",       // replied | silent | deferred | failed | unknown
  "via": "turn/end",           // explicit | turn/end | lease | superseded
  "steps": 2, "toolCalls": 3, "promptChars": 5340, "outboxMs": 412 }
```

B0 落地的字段到 `promptChars` 为止；`outboxMs` 在 B6 加（Outbox 存在之前没有可测的出站耗时），`terminal` 的 `replied` / `silent` / `deferred` 在 B3 随显式终态补齐（B0 只有 `completed` / `failed` / `aborted` / `timeout` / `unknown`）。见 DEV-001。

### 3.4 Deferred

```jsonc
{ "until": { "kind": "quiet", "ms": 300000 },   // 或 { "kind": "at", "at": 1795489200000 }
  "onEvent": "any",                              // any | directed
  "reason": "silent-impatience",
  "createdAt": 1795488860000 }
```

- 上限：`behavior.deferred.maxQuietMs`（QQ 600000）、`minQuietMs`（默认 0）。
- 到期必须唤醒（`reason=resume`）；期间有事件且命中 `onEvent` → 取消 deferred 并按档位决定是否立刻唤醒。
- 管理员指令与被 @（`directed`）**不受** deferred 抑制。

### 3.5 出站结果事件

`say({media})` 立即返回 `{ handle, queued: true }`；后台完成后追加一条内部事件：

```jsonc
{ "kind": "outbox", "at": 1795488861000, "handle": "h-9c1",
  "status": "ok",            // ok | failed | retrying
  "attempt": 1, "messageIds": [ "..." ], "error": null }
```

失败事件进下一回合快照（模型才知道要不要跟对方解释）。

### 3.6 台账

| 文件 | 行 | 新增字段 |
|---|---|---|
| `state/turn-log.jsonl` | 每回合一行 | 见 §3.3 |
| `state/scheduling.jsonl` | 每次投递/延后/排队/丢弃 | 投递：`queuedBecause: busy\|ambient-budget\|null`、`queueMs`、`batchSize`；另两种 `kind`：`queue`（`because:'busy'`，进暂存队列）与 `drop`（`because: disabled\|paused\|silenced\|backfill-too-old\|inbound:<INBOUND_DROP>`，一次请求被明确放弃） |
| `state/prompt-budget.jsonl` | 每次唤醒 | `sessionId`、`total`、`blocks:[{id,owner,slot,status,mode,chars}]`（含合成块 `core-snapshot`） |
| `state/token-usage.jsonl` | 每 step 一行 | `turnId` |
| `state/deferred-log.jsonl` | 每次 deferred | **未落地**：`deferred` 不写独立文件，定时器在内存（`st.deferredWake`），结局记在 `turn-log` 的 `terminal:'deferred'` |

## 4. 模块与接口

| 模块 | 文件 | 职责 | 关键导出 |
|---|---|---|---|
| Inbox | `src/inbox/index.mjs` | 事件真源与游标 | `append` / `listSince` / `digest` / `cursor` / `advanceTo` / `stats` |
| 调度器 | `src/scheduling/scheduler.mjs` | 何时唤醒、合批、预算、档位、插入当前回合 | `createScheduler` / `windowDelay` / `steerDecision` |
| 策略 | `src/scheduling/policy.mjs` | 参数解析与档位分类 | `resolveSchedulingConfig` / `tierOf` / `batchLimits` |
| 合批 | `src/scheduling/batching.mjs`（改） | 两级窗口 | `batchDelayMs`（增 `resetOnAppend`） |
| 预算 | `src/scheduling/pacing.mjs`（保留） | 双桶令牌 | `takeToken` / `refundToken` |
| 游标分类 | `src/scheduling/cursor.mjs`（改） | 三态语义更新 | `classifyPendingWake` |
| Turn | `src/turn/index.mjs` | 回合生命周期与终态收敛 | `open` / `finish` / `settle` / `sweep` |
| Outbox | `src/outbox/index.mjs` | 分链、节奏、重试、后台发送 | `say` / `flush` / `stats` |
| 提示词 | `src/runtime/prompt-texts/{turn,actions,outbox}.md` + `registry.mjs` | 机制文本与变量 | `render` / `ACTIONS` |
| 平台档案 | `src/platforms/index.mjs`、`src/user-side/prompt.mjs`（改） | 加载 `mechanics.md` / `style.md` / `lexicon.yml` | `readPlatformBehavior` / `readPlatformPrompt` |

### 4.1 Inbox

```ts
append(key: string, event: InboxEvent): Promise<number>        // 返回 seq
listSince(key: string, seq: number, opts?: {limit?: number}): Promise<{events: InboxEvent[], digest?: Digest}>
digest(key: string, opts?: {maxChars?: number}): Promise<Digest | null>
cursor(key: string): Promise<{deliveredSeq: number, readThroughSeq: number, pendingSince: number}>
advanceTo(key: string, seq: number, field?: 'delivered'|'read'): Promise<void>
stats(): Array<{key: string, count: number, bytes: number}>
```

约束：`listSince` 的第二参数早于 `deliveredSeq` 时**钳制**到 `deliveredSeq`（同一段不重复展示）；单次返回 ≤ `limit`（默认 50）条，超出给 digest 指针。

### 4.2 调度器（scheduler）

```ts
createScheduler({ policy: (key) => Policy, ledger, takeBudget, openTurn, inject, alive, now?, rng?, setTimeout?, clearTimeout? }): {
  inbound(key, {tier, reason, priority, seq, at, firstAt}): void   // 入站：按状态分派
  retry(key, {at, reason, tier}): void                        // 到点重排
  abort(key, {reason, retryAt}): void                         // 收回这一枪（节奏闸门 hold 用）
  spoke(key, {at?, line?}): void                              // 开口成功
  finished(key, {terminal, until?}): void                     // 回合收敛
  sleep(key, {untilAt}): void                                 // 睡眠租约
  suspend(key, {because}): void                               // 主动退场
  forget(key): void                                           // 清态
  snapshot(key): State                                        // 含 state：idle|delaying|opening|busy|observing|held|suspended
  dispose(): void
}
```

一个会话任一时刻只有一个状态、一只定时器。`inbound` 按状态分派：`idle` / `suspended` 算窗口后进 `opening` 或 `delaying`；`delaying` 等窗口（可升档或提前到期）；`busy` 走 `steerDecision`（能插就注入，插不进就等回合结束）；`observing` 段内注入或开增量回合；`held` 里 direct 立刻开、ambient 等到期。`opening` 才是真开回合：`takeBudget` → `openTurn`，被拒时按 `denyCode` 记账并把到期推到 `retryAt`。

窗口（`windowDelay`）、预算换算（`pacing.mjs`）、触发分类（`policy.mjs` / `heat.mjs`）仍是纯函数，状态机只做分派；回归分别在 `scripts/test-scheduling-engine.mjs` 与 `scripts/test-scheduling.mjs`。

### 4.3 Turn

```ts
open(key, {reason, tier, snapshotSeq}): Turn
finish(turn, {terminal: 'silent'|'deferred'|'failed', readThroughSeq?, until?, onEvent?}): void
settle(turn, via: 'turn/end'|'timeout'): void   // 已交付过消息 → replied；否则 unknown
sweep(now): void                                 // 定时收敛超时会话
```

### 4.4 Outbox

```ts
say(key, segments: Segment[], opts?: {replyTo?: number, mention?: string, media?: MediaRef[], reactions?: Reaction[]}):
  Promise<{handle: string, queued: true}>
flush(): Promise<void>          // 测试与关停用
stats(): {chains: number, queued: number, failed: number}
```

- 每会话一条逻辑链（顺序）；每平台一条物理链（限速）。链内插入延迟：`gapBaseMs + 字数 × gapPerCharMs` + 抖动，参数来自 `behavior.send`。
- 媒体：先入队、立即返回 handle；上传与发送在后台，结果写 §3.5 的事件。
- 拆句检测：同回合内相邻两段拼起来像一句话 → 合并后发（不再只 warning）。

### 4.5 提示词模板与变量

- 文件：`src/runtime/prompt-texts/turn.md`、`actions.md`、`outbox.md`、`continuity.md`；只有这四个文件允许中文 `【`。
- `registry.mjs` 导出 `ACTIONS`（动作清单）与 `VARS`（变量全表）。渲染规则：
  1. `{{act.<key>}}` → 该动作的紧凑签名（如 `say(messages[])`）；
  2. 平台不具备该能力位 → **整段不渲染**；
  3. 未定义变量 → 启动时 `throw`（fail-fast）；
  4. 渲染结果里出现 `op=` / `timeoutMs=` / `throughSeq=` → 归属 lint 失败。

### 4.6 平台档案加载

| 文件 | 结构 | 进提示词？ |
|---|---|---|
| `platform.yml` | `prompt:{active,default}`、`behavior.{…,prompt,deferred}` | 否（配置） |
| `mechanics.md` | `<resident>`、`<ondemand>` 两层，层内语义标签分节 | resident 每轮；ondemand 按需（`admin(get_prompt, section)`） |
| `style.md` | 同两层，层内语义标签分节 | resident 每轮（受块预算约束）；ondemand 按需 |
| `lexicon.yml` | `endPhrases[]`、`terms`、`pokeVerbs[]` | 否（代码消费） |

校验：`platform.yml` 缺 `conversationTypes` → 抛错；缺 `prompt.format: 2` → 读不出来（不降级）；结构不合法 → 拒绝保存并带行号；满足 `prompt.contract` 的 `required` 只是提醒；`style.md` 为空 → 合法（平台只是没风格）。

### 4.7 工具面与端点

| 模型侧工具 | op | HTTP 端点 | 说明 |
|---|---|---|---|
| `inbox_snapshot` | `snapshot` | `POST /api/inbox/snapshot` | `{key, since?, limit?}` → 事件 + 游标 + 未读数 |
| `say` | `send` | `POST /api/outbox/say` | `{key, messages[], replyTo?, mention?, media?}` → `{handle}` |
| `turn_finish` | `finish` | `POST /api/turn/finish` | `{key, terminal, readThroughSeq?, until?, onEvent?}` |
| 既有能力组 | 不变 | 不变 | `get_member` / `act` / `memory` / `slang` / `admin` |

`send` / `read_messages` / `conversation_state` 三组内的旧 op 在 B4 同批删除（读消息类 op 由 `inbox_snapshot` 覆盖；`mark_read` / `set_wake_config` 由 `turn_finish` 覆盖）。

## 5. 行为规格

### 5.1 入站 → 唤醒决策

1. 适配器把平台负载转成 `InboxEvent`（含 `directed`、语义段），调 `append`。
2. 内核更新 `pendingSince`（若为空），通知 Dispatcher 重新 `plan`（去抖动，同一 tick 合并）。
3. Dispatcher 返回 `wake` → 开回合；返回 `defer` → 记台账（`queuedBecause`），设定时器或等事件。
4. **不丢**：即使达到容量上限，也生成 digest 事件并照常唤醒。

### 5.2 回合内

1. `open` → 组装快照（L0 规则 + L1 状态 + L2 事件 + 可选 L3）→ 推进 `deliveredSeq`。快照按档位给详略：`direct` 档给全文，其余档每条只留前 60 字并在快照头上写明「要全文用 `inbox_snapshot(since=…)` 读」——环境唤醒（积压、搭车、时钟）本来就不该把整段群聊塞进上下文。
2. 模型可调 `inbox_snapshot`（≤ 2 次/回合，第 3 次拒绝并提示用当前快照）、`say`、`turn_finish`。
3. 任何工具调用的 `maxBlockMs`（默认 5000）超限 → 记 `turn/tool-timeout`，工具返回失败但不终止回合。

### 5.3 终态收敛

| 路径 | 触发 | 结果 |
|---|---|---|
| ① 显式 | `turn_finish` | 按声明执行（silent / deferred / failed），推进 `readThroughSeq` |
| ② 回合结束 | 观测 `turn/end` | 已交付 → `replied`；未交付 → `unknown`（不推进游标，按 direct 再唤醒一次，限一次） |
| ③ 无活动/超时 | 空闲 45s（有工具在飞时 120s），或总时长 > 300s | 同 ②，并记 `turn/timeout` |

③ 的两档窗口是刻意的：一条 `pwsh` 跑一两分钟、一次大文件上传、一次慢查询都属于正常回合，用同一个 45 秒窗口去卡会把「工具还在跑」误判成「回合死了」，模型随后交回的去向就会撞上「没有在途回合」（409），这一轮说的话也白说。工具起止事件（`tool/start` 置位、`tool/end` 清位）负责在 45s / 120s 之间切换，硬上限 300s 不受影响。

### 5.4 deferred

到期 → `plan` 返回 `reason:'resume'`；到期时若回合在跑 → 事件并入当前回合，结束后立即交付（已定决策 7）。取消条件：命中 `onEvent` 的事件、管理员指令、被 @、会话重置。

### 5.5 崩溃与重启

- Inbox 是唯一真源：重启后从 `deliveredSeq` 续投；未完成回合按 `unknown` 收敛（`via:'timeout'`）。
- `deferred` 不落独立文件：定时器在内存（`st.deferredWake`），重启后按未读重判；结局记在 `turn-log` 的 `terminal:'deferred'`。

### 5.6 并发与限流

- 会话内串行：一个回合 + 一个逻辑链；跨会话并行。
- 平台物理链：每平台一条，限速参数来自 `behavior.send` 与 `limits.send`。
- 同一 `handle` 的重试幂等：以 `handle` 为键去重。

### 5.6.1 回合内注入

有人直接找它（`direct` 档原因）而这一轮还在跑时，桥接把这批新消息合成一段 `midTurnInjection`，用 queue 模式投给同一会话，由 DSH 拼进**当前**回合，**不新开回合、不写回合台账**：

- 频次 3 秒一次、一次最多 5 条（再多让模型自己看快照）；
- 注入只是「提前看见」，原有排队原因照旧保留：模型没接住时，回合结束后的三态判定会再兜一次，不丢消息；
- 注入成功写 `scheduling.jsonl` 的 `kind:'inject'`（`ok`/`count`），失败也写一行（`ok:false` + `error`），不静默；
- 注入会让本回合的静默窗口重新计时（`turns.touch`），但硬上限不变。

### 5.7 回合占用与出站许可

回合收敛只负责把这一轮记成结论（`replied`/`silent`/`deferred`），不负责撤掉平台侧已发出的出站许可。
显式收尾与 `turn/end` 会撤许可，但**撤之前要等这个会话的出站队列排空**（`outbox.whenIdle()`）：
分条投递是后台跑的（句柄先还给模型，条间 0.8–6 秒），回合往往在最后一条之前就收尾了；
立刻撤会让第 2 条起在 `captureSendGuard` 处拿 `no_grant`，整条方案失败、只剩第一句。
`inactivity`/`deadline` 这两种兜底超时**不撤**：超时说明这一轮没有活动，不等于平台那一轮已经结束。
残留许可由平台 `turn-end`（同样等队列排空）或准入自己的 TTL 收走。

## 6. 提示词规格（块表）

| 块 id | slot | 来源 | 是否每轮 | 上限 |
|---|---|---|---|---|
| `core-safety` | identity | `runtime/safety-prompt.mjs`（变量化送达方式） | 是 | 400 |
| `core-role` / `core-identity` / `core-token` | identity | 既有 | 是 | 300 |
| `core-turn` | head | `prompt-texts/turn.md` | 是 | 300 |
| `core-mechanics` | behavior | 平台 `mechanics.md` 的 resident | 是 | 1200 |
| `core-style` | behavior | 平台 `style.md` | 是 | 2200 |
| `core-actions` | action | 注册表生成 | 是 | 500 |
| `core-state` | situation | 会话状态 | 是 | 200 |
| `core-events` | situation | 快照（新头） | 是 | 按档位 |
| `core-snapshot-ref` | situation | 「和上次一样」引用行 | 条件 | 120 |
| `core-outbox` | tail | `prompt-texts/outbox.md` | 仅后台结果 | 200 |

- 总量目标：wake profile ≤ 4000 字符（现状 5k–11k）；机制说明类 ≤ 10%。
- 删除：`core-pre-sleep`、`core-reply-rhythm`、`core-wake-task` 的 12 支话术（改数据 + 平台话术）、`core-wake-info` 的散文（改一行）。

## 7. 平台侧规格

- 目录（QQ 为例）：
  ```
  profiles/platforms/qq/
    platform.yml        # prompt.active=mechanics.md、behavior.prompt=style.md、behavior.deferred
    mechanics.md        # resident + ondemand
    mechanics.default.md
    style.md
    style.default.md
    lexicon.yml         # endPhrases / terms / pokeVerbs
    tools.yml           # 不变
  ```
- 体积目标：`mechanics.md` ≈1300、`style.md` ≈1900（合计 ≈3200，现状 9775）。
- 空平台：只有 `platform.yml`（含 `conversationTypes`）也必须能渲染，且渲染结果 < 4000 字符、不含工具名与平台词。

## 8. 配置与状态迁移

| 旧 | 新 | 处理 |
|---|---|---|
| `behavior.wait.*` | `behavior.deferred.{minQuietMs,maxQuietMs,enabled}` | 迁移脚本删旧键；读取端只认新键 |
| `state/session-runtime.json` 的 `preSleepWait*` / `wakeOverflow` / `pendingAmbient` | — | 迁移脚本删除（白名单在 `src/bridge.js:13792-13811`） |
| `platform.yml` 的 `prompt.active: prompt.md` | `mechanics.md` | 迁移脚本改写（或手改，B5 内一次性） |
| `behavior.prompt: behavior.md` | `style.md` | 同上 |
| `pendingWakeReasons` / `pendingBatch` 等运行态 | Inbox + Dispatcher 状态 | 不迁移（重启即空） |

迁移脚本要求幂等：跑两次结果一致；`--dry-run` 打印将要改的键。

## 9. 删除清单（符号级）

对应设计 §6 的 17 条，落到具体符号：

| # | 删除对象 | 位置 |
|---|---|---|
| 1 | `POST /api/socialV2/wait` 路由与 `activeWaits` 租约、429 分支 | `src/bridge.js`（等待处理器整段） |
| 2 | `preSleepWait*` 状态、`preSleepWaitBlockedV2`、`preSleepWaitMs` 五处兜底 | `src/bridge.js` |
| 3 | `preSleepText` / `replyText` / `【回复检查】` 话术 | `src/bridge.js` 提示词上下文构造 |
| 4 | wait / mark_read / set_wake_config 的口头契约 | `src/mcp-snowluma-safe.js` 工具描述、`src/tools/catalog.mjs` |
| 5 | `conversation_state` 的 `mark_read` / `set_wake_config` op | 同上 |
| 6 | 全局 `sendChain` 单链 | `src/bridge.js` 出站 |
| 7 | `/api/media/send` 同步上传 | `src/bridge.js` + `src/mcp-media.js` |
| 8 | `pendingWakeKeys` / `busyReasonV2` 忙等语义 | `src/bridge.js` 唤醒入口 |
| 9 | `overflow` 的「丢唤醒 + 让模型补读」分支 | `src/scheduling/cursor.mjs`、`src/bridge.js` 快照 |
| 10 | 详情页 60s 轮询触发的 `/permission` 注入 | `src/bridge.js` 会话详情 payload、`src/agent-side/adapters/dsh/port.mjs` |
| 11 | `MESSAGE_PACING.md` 与新契约冲突的段落 | 文档 |
| 12 | `behavior.wait` 段与 `state/session-runtime.json` 旧字段 | `src/session/behavior.mjs`、迁移脚本 |
| 13 | `prompt.md` 的 `boot` 段 | `profiles/platforms/qq/` |
| 14 | `behavior.md` 的等待段 | 同上 |
| 15 | 核心侧中文 `【` 字面量 91 处 | `src/**`（清单见设计 §12.3） |
| 16 | `EXPLICIT_END_RE` | `src/bridge.js` → `lexicon.yml` |
| 17 | `prompt.md` / `behavior.md` 文件名与读取路径 | 附录 B |

## 10. 测试计划

| 类型 | 脚本 | 覆盖 |
|---|---|---|
| 单元 | `test-inbox.mjs` | seq、digest、容量、重启不回退 |
| 单元 | `test-scheduling-engine.mjs` / `test-scheduling.mjs` | 状态机：忙/预算/合批/held；纯函数：窗口、桶、游标 |
| 单元 | `test-turn-contract.mjs` | 三种终态、turn/end 丢失、deferred 取消 |
| 单元 | `test-outbox.mjs` | 分链、顺序、重试幂等、失败隔离 |
| 契约 | `test-agent-port-tck.mjs`（既有） | 端口契约不被破坏 |
| 端到端 | `test-session-lifecycle.mjs`（改） | 入站→唤醒→投递→终态 |
| 端到端 | `test-neutral-platform.mjs`（新） | 空平台渲染 |
| 静态 | `verify:repo` 内三道闸 | 归属 lint、模板变量、出厂副本 |
| 回放 | `scripts/replay.mjs`（新） | 真实事件流重放，输出四项对比 |

## 11. 验收口径

| 指标 | 现状 | 目标 | 采集 |
|---|---|---|---|
| wait 类调用 | 203 / 42 turns | 0 | 工具台账 |
| step / turn（纯聊天） | p50 6 | ≤ 2 | `turn-log` |
| 回合墙钟 | p50 326s | ≤ 25s | `turn-log` |
| 入站→投递 p90 | 37.8s（含 8 样本） | direct ≤ 5s、ambient ≤ 60s | `scheduling.jsonl` + 归因 |
| 未展示消息 | 775 / 24h | 0 | `scheduling.jsonl` |
| 稳态 prompt | 5k–11k | ≤ 4k | `prompt-budget.jsonl`（按块） |
| cache miss / turn | 15.9k | ≤ 8k | `token-usage.jsonl` |
| 机制说明占比 | 36% | ≤ 10% | 块字符统计 |
| 平台侧总量 | 9775 | ≈3200 | 字符统计 |

## 12. 已定决策

1. `turn/end` 到来自动补齐终态（不挂「send 成功」）。
2. 一次性大版本、P2 同批删旧路径。
3. 等待类判断归内核（合批、静默、deferred、退避）。
4. 约束能系统维护的不交给模型。
5. 提示词不写死工具名与参数，用模板变量 + 注册表动作清单。
6. `inbox_snapshot` 每回合 ≤ 2 次，第 2 次必须带 `since`。
7. deferred 到期时若回合在跑：并入当前回合，结束后立即交付。
8. 核心中性、风格下沉（`style.md`）。
9. 文本按「换个平台还成立吗」归属。
10. 平台侧改名 `mechanics.md` / `style.md`，不留旧名。
11. 归属由三道闸守。
12. 「怎么调工具」只在核心一处。
13. 空平台出厂带中性 `mechanics.md` 骨架（可整段删）。
14. 具体句式归 `style.md`、性格归人格卡。
15. direct 合批窗口保留 1.2s，靠打字节奏消化。

## 13. 整体复核结论（本 spec 的核对记录）

**核对方式**：设计文档每条主张回代码找落点，不靠记忆。入站链路与平台提示词两条分别做了行号级盘点（结果见附录 A / B），调度内核、工具目录、行为参数、平台声明逐个读过。

**核对通过**：入站入口是 WebSocket 回调（`src/bridge.js:17805-17921`）而非 HTTP；落库只有 `appendSocialV2Message`（`15168`），seq = `lastUnreadSeq + 1`（`15194`）；唤醒决策链 `wakeOf`(`15408`) → `scheduleWakeV2`(`16273`) → `sendWakePromptV2`(`15935`) → `deliverPromptNow`(`14446`)，与设计描述一致；合批与双桶参数在 `src/scheduling/policy.mjs:35-48`；工具面确实是 `src/tools/catalog.mjs` 的 8 组；平台侧文件与读取点全部可定位。

**复核中发现并已修正的四处**：

| # | 原判断 | 核对结果 | 影响 |
|---|---|---|---|
| 1 | 运行态文件是 `state/social-v2.json` | 实际是 `state/session-runtime.json`（`bridge.js:310`），旧名只在 CHANGELOG 与迁移文档里 | 迁移脚本目标文件改正 |
| 2 | `scheduleReplyCheckV2` 可由合批窗口取代、删除 | 它承担「自己刚说完、回来看有没有追加」的职能，设计里对应 `followup` 原因 | 改为保留 + 语义映射，不删 |
| 3 | 工具组改造后剩 5 组 | 实际是 8 组（三件套替换三组，`get_member`/`act`/`memory`/`slang`/`admin` 不动） | 验收口径改正 |
| 4 | 提示词改动只影响 `prompt.md`/`behavior.md` 与两个页面 | 还有基准夹具 `scripts/fixtures/wake-prompt-golden.json`（逐字节烤死投递正文）与 `check-profiles.mjs:103` 的 `segmented` 断言会一起失效 | 追加「重烤夹具」任务 |

**仍未闭环（实施前必须先落）**：① 空平台测试需要一个只有 `platform.yml` 的最小平台目录（`src/platforms/index.mjs:50` 只列有 yml 的目录），目前不存在；② 控制台文案清单（附录 B.4）需逐条改，不能只改文件名；③ `deferred` 的 `onEvent: "speaker:<id>"` 需要平台侧提供「等某个人」的成员标识，现只有 `behavior.wake.speakerIds` 这一处来源，需确认复用方式。

## 附录 B：改名与删层的波及清单（B5 逐条勾）

### B.1 接口层 `src/bridge.js`

| 位置 | 现状 | 目标 |
|---|---|---|
| `7162` | 正则 `/^\/api\/platform\/prompts(?:\/([a-z][a-z0-9-]{0,39}))?(?:\/(restore))?$/` | 不改（路由与文件名解耦） |
| `7168-7171` | `GET /api/platform/prompts` → `listPlatformPrompts()` | 不改 |
| `7173-7185` | `GET /api/platform/prompts/:id`，`:7176` 读 `section`、`:7182` 调 `promptSectionText`、`:7178-7181` 非法值 400 | 删 `boot` 可选值；`section` 白名单跟 `PROMPT_SECTIONS` 走 |
| `7186-7192` | `PUT …/:id` → `writePlatformPrompt`，audit `config.platform_prompt.write` | 不改逻辑，只改文案里的文件名 |
| `7193-7198` | `POST …/:id/restore` → `restorePlatformPrompt` | 不改 |
| `7206` | 正则 `/^\/api\/platforms\/([^/]+)\/behavior(?:\/(restore))?$/` | 不改 |
| `7211-7218` / `7220-7223` | `behaviorView()` / `GET …/behavior` → `readPlatformBehavior` | 不改，字段组改 `wait`→`deferred` |
| `7224-7259`（`:7245-7249`） | `PUT …/behavior`，仅 `hasOwn(body,'prompt')` 时写提示词文件 | 不改 |
| `7261-7266` | `POST …/behavior/restore` | 不改 |
| `9018` / `9026-9041` | `GET /api/socialV2/prompt`（`admin(op=get_prompt)`）；`:9034` `section==='behavior' ? behaviorPromptFull : platformPromptSectionFor` | 删 `boot`；hint 文案 |
| `9077-9081`（`:9080`） | hint 硬编码 section 名与 `DELIVERED_PROMPT_SECTIONS.join(' + ')` | 改为按常量生成 |
| `4284-4293` / `4299-4308` | `readPlatformPromptFor` / `platformPromptFor`（`deliveredPromptText`） | 改为 `deliveredMechanicsText` |
| `4310-4313` / `4315-4331` | `platformPromptSectionFor` / `platformPromptSizesFor` | 同上，段名减一层 |
| `4339` | `RULE_SECTIONS = [...PROMPT_SECTION_VALUES, 'behavior']` | 随常量收敛 |
| `4352-4372` | `behaviorPromptDecide` / `behaviorPromptTextFor` / `behaviorPromptFull`（`:4368` 点名文件名） | 改名 `stylePrompt*` |
| `2415-2421` / `2422-2428` | 注入块 `core-platform-prompt` / `core-behavior-prompt` | 改名 `core-mechanics` / `core-style`（块 id 变更要同步 `promptBlocks` 覆盖键与测试） |
| `85` / `89` | 头注释点名 `prompt.md` 三层 | 改注释 |

### B.2 适配层

| 位置 | 现状 | 目标 |
|---|---|---|
| `src/mcp-snowluma-safe.js:453-464`（`:459`、`:463`） | `qq_get_prompt` 的 `section` 枚举含 `boot`，describe 写「full=平台话术三层全文」 | 枚举去 `boot`，describe 改「mechanisms 全文 / ondemand / style」 |
| `src/prompt-blocks.js:29-30` | 引用行硬编码 `section=full` / `section=ondemand` / `section=behavior` | 改为 `mechanics` / `style` 两个段名 |

### B.3 存储与解析

| 位置 | 现状 | 目标 |
|---|---|---|
| `src/user-side/prompt.mjs:26,28,30` | `PROMPT_SECTIONS=['resident','boot','ondemand']`、`PROMPT_SECTION_VALUES`、`DELIVERED_PROMPT_SECTIONS=['resident','boot']` | `['resident','ondemand']`；`DELIVERED=['resident']` |
| `prompt.mjs:41-80` | `splitSections` 固定桶 `{resident,boot,ondemand}` | 桶减一层；「boot 标记」判为未知层（直接报错，不留兼容） |
| `prompt.mjs:90-107` | `parsePlatformPrompt` 两处降级（无标记 / 有 problem 都整份当 resident） | 保留降级语义，段名换 |
| `prompt.mjs:110-118,121-124` | `promptSectionText` / `deliveredPromptText` | 改名 `deliveredMechanicsText` |
| `prompt.mjs:132-141,143-165,204-221,223-229` | `ensurePlatformFactory` / `readPlatformPrompt` / `writePlatformPrompt` / `restorePlatformPrompt`，文件名常量 `prompt.md` / `prompt.default.md`（`:134,136,145,150-151,191,216,225`） | `mechanics.md` / `mechanics.default.md` |
| `prompt.mjs:190-197` | `backup()` 写 `state/platform-backups/<id>/<stamp>.md` | 不改 |
| `src/platforms/index.mjs:169-175`（`:174`） | `promptFileOf` 缺省返回 `'behavior.md'` | 缺省 `'style.md'` |
| `platforms/index.mjs:160-167` | `stripSectionMarkers` | 不改 |
| `platforms/index.mjs:184-248`（`:219-221,228`） | `readPlatformBehavior`：`promptName`、`factoryPath = promptName.replace(/\.md$/,'.default.md')`、「语感提示词文件缺失」 | 字段名与文案改 `style` |
| `platforms/index.mjs:282-315`（`:297-302,308-312`） | `writePlatformBehavior` 摘出并写回 `prompt` 文件名 | 同上 |
| `platforms/index.mjs:318-328` | `restorePlatformBehavior` | 同上 |
| `src/runtime/prompt-compose.mjs:1-2` | 注释点名 `prompt.md` | 改注释 |
| `src/platforms/registry.mjs:264-270,307,340,408,442` | `assets.prompt{active,hasDefault}` 透传 | 不改（读 `platform.yml`） |
| `profiles/platforms/qq/platform.yml:14-16,20` | `prompt:{active: prompt.md, default: prompt.default.md}`、`behavior.prompt: behavior.md` | `mechanics.md` / `mechanics.default.md` / `style.md` |

### B.4 控制台

| 位置 | 现状 | 目标 |
|---|---|---|
| `platform-detail.js:69,71-73` | `TAB_VOICE = {id:'voice', label:'话术与行为'}` | 文案改「机制与风格」 |
| `platform-detail.js:417-421,441-470` | `voiceHtml()` + `mountVoice()`（`:446` GET、`:456` PUT、`:463` restore） | 接口不变，文案与段名改 |
| `platform-detail.js:432-433,436-437,452` | 降级提示与卡片 hint 反复讲 resident/boot/ondemand 与 `prompt.md` | 改为「resident / ondemand」与 `mechanics.md` |
| `behavior-panel.js:98,194,224,272` | `endpoint = /api/platforms/<id>/behavior`，读/写/还原 | 接口不变；`wait` 字段组换 `deferred` |
| `behavior-panel.js:159-166`（`:161`） | 第二张提示词卡，hint 点名 `behavior.md` | `style.md` |
| `platforms/page.js:110`、`router.js:25` | 标签与 blurb「话术」 | 文案 |
| `pages/prompt-blocks/fields.js:31,49`、`pages/prompt-blocks/page.js:359,365` | 描述「平台话术 / 行为提示词」投递方式 | 块 id 改名后同步 |
| 复用组件 | `components/prompt-card/prompt-card.js`（`mountPromptCard:10`，状态「与出厂一致」`:53`）、`code-editor`、`detail-panel`、`form` | 不新增组件、不加样式 |

### B.5 测试与校验

| 位置 | 现状 | 目标 |
|---|---|---|
| `scripts/test-platform-prompt.mjs:15,40-67` | 读 `prompt.md`；断言 7 个 boot 标题、`section=ondemand` 出现在 boot（`:57`）、`prompt.default.md === prompt.md`（`:67`） | 去掉 boot 断言，改断 resident + ondemand；保留副本逐字一致 |
| `scripts/test-voice-system.mjs:177-179` | 读 `prompt.md`，断言含 `op=send_voice` / `op=list_voices` | 工具用法移核心后，改断言「平台侧不出现 op=」 |
| `scripts/test-voice.mjs:208-212` | 同上 | 同上 |
| `scripts/test-passthrough-plan.mjs:19` | 夹具写 `prompt.md` | 夹具换 `mechanics.md` |
| `scripts/test-platform-registry.mjs:52` | 断言 `qq.assets.prompt.active` | 不变（读 yml） |
| `scripts/check-profiles.mjs:74-87,89-107`（`:103`） | 校验 `behavior.prompt` 文件存在、`prompt.active/default` 存在且 `parsePlatformPrompt().segmented === true` | 段数改 2；新增 `mechanics.md` / `style.md` 存在性 |
| `scripts/console-ui-fixture.mjs:30-41,62-75,824,1175,1701-1702` | 自带三层样本（含 `<!-- section: boot -->`）与 `/api/platform/prompts` 夹具 | 样本改两层 |
| `scripts/test-console-ui.mjs:471-497` | 断言行为 PUT 不带 `prompt`、提示词卡与行为面板分离 | 不变 |
| `scripts/fixtures/wake-prompt-golden.json:3-63` + `test-prompt-golden.mjs:16-17` | 把 `prompt.md` 投递正文逐字节烤进基准 | 重新烤制（块 id 与段名都变） |
| `scripts/console-ui-contracts.json:157,224,291,296` | `/api/platforms/qq/behavior(+restore)` 契约 | 不变 |
| `profiles/schemas/platform.schema.json:51-58,59-70` | `prompt.{active,default}` 必填、`behavior.prompt` 必填 | 不改（文件名来自 yml） |
| `profiles/schemas/behavior.schema.json:6,8-11` | `additionalProperties:false` 封住 `behavior` 段 | 新增 `deferred` 组；删 `wait` |

## 附录 A：现状坐标索引（改造插入点）

> 定位以每行引用的符号/代码片段为准（搜那一段就能找到当前位置）；行号只是写这份索引时的提示，`src/**` 一改就会漂。

### A.1 入站

| 位置 | 现在做什么 | 目标 |
|---|---|---|
| `src/bridge.js:17805-17809` | `new SnowLumaWebSocketClient({ url: cfg.userPlatform.wsUrl, accessToken, reconnect: true })` | 不改（网关层） |
| `src/bridge.js:17863` | `configureUserPlatformInbound(() => bot)` | 不改 |
| `src/bridge.js:17887-17921` | 每实例 `createInboundPipeline({ origin, admit, resolve, deliver, onDrop })` | `deliver` 里追加 `inbox.append` |
| `src/user-side/inbound.mjs:68-107` | 管线四段：`validateUnifiedEvent`(:70) → `admit`(:77-81) → `resolve`(:86-93) → `deliver`(:99)；丢弃码 `INBOUND_DROP`(:21-26) | B1 只加第 5 段 `record`（影子写 Inbox） |
| `src/user-side/adapters/qq/inbound.mjs:376-475` | `connectOneBot`：`accept`(:400-418) 剔除自发(:403)、`oneBotToUnified`(:406) | 在这里产出 `directed` 与语义段 |
| `src/bridge.js:17911-17913` | `notice` → `handleNoticeEvent`，其余 → `handleIncoming` | `notice` 转为 Inbox 的 `presence` / `reaction` 事件 |
| `src/bridge.js:16893-16902`、`:16910` | `handleIncoming` = `withAddress` + `trackIngestV2` → `handleIncomingImpl`；去重 `:16919-16920`（`seenMsgIds`） | 保持去重，事件写 Inbox |

### A.2 落库与游标

| 位置 | 现在做什么 |
|---|---|
| `src/bridge.js:310` | `SESSION_RUNTIME_FILE = state/session-runtime.json` |
| `src/bridge.js:15168` | 唯一落库函数 `appendSocialV2Message(key, sender, textContent, plainContent, quoteTargetIsSelf, messageId, media=[], userId=null, forwardIds=[], extra={})` |
| `src/bridge.js:15194` / `:15220` | `seq: (st.lastUnreadSeq \|\| 0) + 1`；写后 `st.lastUnreadSeq = msg.seq` |
| `src/bridge.js:15193-15219` | 消息字段：`seq/messageId/sender/senderId/userId/botRole/groupRole/text/plain/tail/quoteTargetIsSelf/direct/isSelf/media/hasMedia/forwardIds/hasForward/time/backfill` |
| `src/bridge.js:15170-15171`、`:15225-15228` | 环形上限：`recentMessages` 100、`unread` 30；落盘再截 200 / 100（`:13793-13794`） |
| `src/bridge.js:13358-13369` | `trimUnreadV2` 把挤出的消息交给 `noteOverflow`（`src/scheduling/cursor.mjs:22-32`） |
| `src/bridge.js:13778-13813` | `saveSocialV2State()`：顶层 `{paused, conversations}`，白名单 `:13792-13811`，`atomicWriteJson` |
| `src/bridge.js:15235-15275`、`:15277-15299`、`:17287-17304` | 同构落库：poke、自己发出的消息、notice |

### A.3 唤醒决策

| 位置 | 现在做什么 | 目标 |
|---|---|---|
| `src/bridge.js:17151-17194` | 唯一入站管道：标 direct → 写未读 → `wakeOf` → `scheduleWakeV2`；否则 `noteBacklogArrivalV2` / `scheduleWakeV2('backlog')` | 改由 Dispatcher 决定 |
| `src/session/admission.mjs:55-62` | `classifyDirect` → `private/at/quote/keyword`（调用点 `:17157-17164`） | 产出 `directed` 布尔存 Inbox |
| `src/bridge.js:15408-15433` | `wakeOf(behavior, st, event)`：`private → anyMessage → atMention → quote → nameMention → keyword: → question → speaker: → probability` | 触发面保留，判定归 Dispatcher |
| `src/bridge.js:16273-16351` | `scheduleWakeV2`：合并窗口、`merged`、`tighterTier`、`batchLimits`+`batchDelayMs`、`pendingWakeBatch`、定时器 | 由 `Dispatcher.plan` 取代 |
| `src/scheduling/batching.mjs:30-41`、`:47-49` | `batchDelayMs`（首条 `base`，其后 `max(base, 0.8×gap)`，硬顶 `maxWaitMs`）；`tighterTier` | 增 `resetOnAppend`（窗口内追加重置 quiet） |
| `src/scheduling/policy.mjs:9`、`:16`、`:24-29`、`:35-48`、`:106-108` | 原因集合、`tierOf`、`DEFAULT_POLICY`、`batchLimits` | 删 wait 相关；增 `quiet` 自适应与 `deferred` 参数 |
| `src/scheduling/pacing.mjs:68-103` | `takeToken` / `refundToken` 双桶 | 保留 |
| `src/bridge.js:15935-16083` | `sendWakePromptV2`：静默闸门 → roleRefresh 跳过 → 忙则暂存 → 预算 → 清定时器 → `deliverPrompt` → 失败退 token | 静默/预算/忙判定移入 Dispatcher；`preSleep*` 全删 |
| `src/bridge.js:15990-16008` | `scheduleFollowupV2`（30s、问号 ×1.5、15s 内自发 ≥3 ×1.3） | 保留，`reason` 就是 `followup`（自己刚说过话回来看看），参数走 `pacing` |
| `src/bridge.js:16145-16166`、`:3761` | `isConversationBusyV2` + `TURN_BUSY_LEASE_MS`（15 分钟） | 改读 Turn 状态 |
| `src/bridge.js:13432-13465` | backlog 计数与 `fireBacklogWakeV2` | 归 Dispatcher 的 `backlog` 规则 |
| `src/bridge.js:13467-13490`、`:13577-13591`、`:16437-16477` | 潜水配置、`ensureWakeableV2`、睡眠定时器 | 保留睡眠租约，删 `preSleepWait` 相关判定 |
| `src/bridge.js:14674-14710` | 每会话串行队列 `promptQueues` → `processPromptQueue` → `deliverPromptNow` | 由 `Turn.open` 取代排队语义 |

### A.4 `deliverPromptNow`（`src/bridge.js:14446-14670`）与目标归属

| 步 | 现状 | 目标 |
|---|---|---|
| 1-2 | `wakeBlocked()` / `agentReady` → `recordOfflineWake` | 保留 |
| 3-4 | `openTurn` 签发许可；`paceVerdict` hold → 改期 | 归 `Turn.open` |
| 5-7 | `ensureSession` → `healArchivedSessionV2` → 再判 `wakeBlocked` | 保留（自愈已在 `934fce6`） |
| 8 | `settleIngestV2`（`REPLY_INGEST_WAIT_MS = 4000`） | 保留为 Inbox 落盘等待 |
| 9-12 | `personaWarm`/`memoryWarm` → `blockPlan` → `renderProfileSync('wake')` | 归 §6 块表 |
| 14-16 | 快照 + `schedulingNoticeV2` + slang 上下文 | 归 `core-events`（新头） |
| 19 | `mediaPartsFor` → 多段 content | 媒体改 `say({media})` 的 handle |
| 21 | `agentPort.prompt` 循环（not-found 自愈、图片不支持降级） | 保留 |
| 25 | `markSeen` 仅当 `core-persona-refresh` 为 injected/truncated | 保留 |
| 27 | `noteWakeBudget` | 改按块记账 |

### A.5 运行态（`state/session-runtime.json`）

- 顶层：`{ paused, conversations }`（`src/bridge.js:13780`）。
- `conversations[key]` 白名单字段（`:13792-13811`）：`recentMessages`、`unread`、`lastUnreadSeq`、`lastReadThroughSeq`、`lastWakeReason`、`lastIncomingAt`、`lastAiReplyAt`、`lastActionAt`、`agentToken`、`bootstrapSent`、`backlogSinceWake`、`sendTimes`、`stickerCollectTimes`、`preSleepWaitSatisfiedAt`、`preSleepWaitObservedAt`、`preSleepWaitAccumMs`、`pace`、`seenForwardIds`。
- 只存内存（重启清零）：`wakeConfig`、`wakePacing`、`pendingWakeTimer`、`pendingWakeBatch`、`pendingWakeReason`、`pendingWakeReasons`、`pendingWakeOperator`、`ambientRetryTimer`、`pendingAmbient`、`wakeOverflow`、`wakeMergedCount`、`wakeDirectOverflow`、`sleepTimer`、`replyCheckTimer`、`backlogTimer`、`idleTimer`、`modelSeenSeqs`。
- 例外：`wakeConfig` / `wakePacing` 落会话档案的 `profile.wake`（`:13789`），重启不清零。

### A.6 「延后 / 暂存 / 丢弃」分支（INV-2 的改造面）

| 分支 | 位置 | 状态字段 |
|---|---|---|
| 重复 messageId | `src/bridge.js:16919-16920` | `seenMsgIds` |
| 空正文且非引用自己 | `:17001` | — |
| 插件过滤 `{drop}` | `src/bridge.js:16741` | `plugins.dispatchInboundFilter` |
| 定时静默不唤醒 | `:17074-17092` | `silenceMissedDirect` |
| 手动静默 | `:17095-17107`、`:16281-16288`、`:15944-15950`、`:15957-15964` | `manualSilenceMissedDirect` |
| 全局暂停 | `:17172-17175` | `socialV2.paused` |
| 补收太旧 | `:17165-17168` | `backfill.tooOld` |
| 会话忙暂存（上限 20） | `:15986-15994`、`:16296-16304` | `pendingWakeReasons` |
| `roleRefresh` 已读 | `:15969-15972` | 角色指纹 |
| ambient 桶空 → 降级搭车 | `:16016-16019`、`:13392-13411` | `pendingAmbient`、`ambientRetryTimer` |
| direct 桶空 → 照常投递 | `:16012-16015` | `wakeDirectOverflow` |
| 执行体未就绪 | `:14455-14460` | `offlineWakes` |
| 派发时已暂停 | `:14454` | — |
| `openTurn` 拒绝 | `:14471-14473` | `turn.code` |
| 节奏 hold → 改期 | `:14483-14488` | `pace.retryAt` |
| 创建期被重置 → 重试 | `:14493-14496` | `enqueueForRetry` |
| 未读溢出 | `:13358-13369` | `wakeOverflow`（replay 时 `overflowed` 不补） |
| 已显式回执 | `:16408` | `lastReadThroughSeq` |
| 合批窗口撤销 | `:13414-13421` | `pendingWakeTimer`、`pendingWakeBatch` |

以上 19 条在 B2 收敛为「queue + deferred」，唯一允许的丢弃是「插件明确 drop」与「补收太旧」，且都要写台账。

### A.7 覆盖链路的现有测试

`test-qq-inbound`、`test-unified-event`、`test-unified-inbound`、`test-inbound-body-fields`、`test-admission`、`test-pace`、`test-scheduling`、`test-silence-schedule`、`test-session-proactive`、`test-session-lifecycle`、`test-session-reset`、`test-reply-wait`、`test-token-economy`、`test-audit-regressions`、`test-integration-v030`、`test-backfill`、`test-message-inject`、`test-owner-relay`。
