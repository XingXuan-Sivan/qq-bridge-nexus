# 复核：在场连续性与平台两页

> 复核对象：`PRESENCE_CONTINUITY.md`（下称 C）与 `PLATFORM_PAGES_SPEC.md`（下称 P）。
> 方法：逐项对 v2/v1 源码时序、对当前实现、对两份文档互相矛盾处；只记录会改变实现的结论。

## 1. 结论

三句话：

1. **C 的时序映射成立**（触发 / 保持 / 观察 / 结束四段对得上 v2），但字段定名与寿命语义要先收敛，否则 schema、页面、引擎三处会各说各话。
2. **P 的归属判定已修正**（契约 / 能力门控 / 平台定义），但缺一块关键机制：**平台自定义字段**今天无法落地（未知字段直接抛错），行为页「平台自己定义的配置」目前无处存。
3. **C 的成本模型不成立**，必须改。省的是每次唤醒的快照字符（约 4.6k 字符 ≈ 1.5k token），不是每步重读的会话上下文（实测 11-24 平均 186k token/step）。连续性改善的是观感，不是账单。

## 2. 问题清单

### 2.1 两份文档之间

| # | 问题 | 处置 |
| --- | --- | --- |
| X-01 | C 用 `runMs`（段最长 300s）与 `observeMs`（段内静默）表达同一件事，P 又把两者并列，读者无法区分 | `runMs` = 硬上限（默认 1800s）；`observeMs` 改名语义为「段内静默结账」，v2 = 300s |
| X-02 | C §7 的回滚开关 `presence.continue` 不在 P 清单、也不在 schema | 不新增开关：`runMs = 0` 即关闭连续性（单一开关原则） |
| X-03 | `presence.checkMs` 在 C 表里 v1 是 `{10000,30000}`，字段类型却写 ms | 统一为 range，v2 `{30000,30000}` |
| X-04 | `presence.holdMs` 无 v2 对应、默认 0、机制保留 | **删除**。没有预设用它，留着就是第二套在场语义 |
| X-05 | P 的 `delivery.burst.*` 三键与 outbox 的 `gapMs` 是同一件事的两种写法 | 收敛为 `delivery.maxMessagesPerReply` + `delivery.longGapProbability`；间隔仍由 `gapMs` 表达，不设第三套 |
| X-06 | `context.*` 的层级（全局 / 平台）未定 | 见 §4 待定；本文按**全局保留、平台页只读展示**写方案（理由：注入量是成本旋钮，与平台无关） |

### 2.2 文档与实现冲突

| # | 问题 | 证据 | 处置 |
| --- | --- | --- | --- |
| C-01 | `presenceWindowMs` / `probeAfterMs` 在 P 的清单里没有归宿 | `src/session/pace.mjs` 仍在读这两个键（在场门、试探去重） | `presenceWindowMs` 由 `presence.observeMs` 取代后删除；`probeAfterMs` 合并进 `spin.cooldownMs` |
| C-02 | `delivery.mode` 迁到调度页，但代码里形态由 `behavior.delivery.forwardFinal` 决定 | `src/bridge.js:4416` `delivery: behaviorOf(key).delivery.forwardFinal ? 'forward' : 'tool'` | 改读 `schedulingPolicyV2().delivery.mode`，删 `forwardFinal`，否则两处真相 |
| C-03 | 行为页要「平台自定义字段」，但 `normalizeBehavior` 对未知字段抛错 | `src/session/behavior.mjs` `不支持字段「…」` | 新增 `platform.yml` 的 `behaviorFields:` 声明 + 存储 `behavior.platform.<name>`，核心只做类型校验 |
| C-04 | 能力门控需要字段级元数据，`FIELD_TYPES` 只有类型 | 同上 | 新增 `FIELD_REQUIRES`（`{ field: { capability?, conversationType?, event? } }`），渲染与保存都读它 |
| C-05 | 引用闸门只判「> 0」，私聊也照样引 | `src/bridge.js:9751` 只看数值与平台能力 | 改成两个明确开关：`delivery.allowQuote`（允许引用）与 `delivery.noQuoteInPrivate`（私聊不带）；出站两条路径共用 `quoteAllowedFor()`（2026-11-27 落地） |
| C-06 | 调度配置只读，页面要能写 | 只有 `GET /api/scheduling/state` | 增 `GET/POST /api/platforms/:id/scheduling`，写 `platform.yml` 的 `scheduling` 段（原子写 + 校验 + 预设判定） |
| C-07 | 段的观测字段不存在 | `presence.jsonl` 只记状态快照 | 采样加 `runStartAt / runExchanges / runEndedAt / endReason`；`turn-log` 加 `runExchanges` |
| C-08 | 段内增量提示词没有模板与变量 | `turn.md` 只有整段唤醒文案 | 新增 `run-increment.md`（或 `turn.md` 的分支）+ 变量 `run.exchanges` / `run.newCount`，同步 registry、lint、golden |

### 2.3 C 的成本模型（必须改）

当前测算「输入字符降到 55%–65%」只算了提示词，没算每步重读的会话上下文。实测（`state/token-usage.jsonl`）：

- 11-24 一天 618.4M 输入 token / 3,322 步 → 平均 186k token/步；
- 每步的快照部分 p50 只有 4,613 字符（≈1.5k token），占单步不到 1%。

所以连续性的真实收益是：

1. 观感：模型看到的是连续对话，不是每次重新被叫醒；
2. 唤醒次数下降（一段一条记录），台账与预算更真实；
3. token 只小幅下降（<5%），**不该作为降本手段宣传**。降本要另做：压缩阈值、会话切分、减少 step。

doc C §6 按此重写。

## 3. 收敛后的字段契约

调度页（全部核心；`delivery.mode = tool` 需平台声明 `send`）：

```
batch.quietMs / maxWaitMs
pacing.skipProbability / cooldownMs / replyDelayMs(range)
presence.runMs(range) / observeMs / checkMs(range) / maxExchanges / waitMs
budget.wakesPerHour.{idle,warm,hot} / sendPerMinute / sendPerHour
spin.afterMs / probability / cooldownMs
steer.gapMs / graceMs / maxPerTurn
interrupt.mode
delivery.mode / gapMs(range) / maxMessageChars / mergeHalves / maxMessagesPerReply / longGapProbability
turn.maxMs / deferred.{enabled,minQuietMs,maxQuietMs}
wake.infinite / sleepMs(range) / noActionLimit
```

注入与上下文（`context.*` 九项）按 §4 待定项处理：全局或平台级二选一，不双入口。

行为页：

```
契约：prompt.mechanics / prompt.style / ack / commands / slang / capabilities 声明 / 接入五项
门控：trigger.events.{atMention←at, quote←quote, poke←事件, memberJoin←事件, private←direct}
       delivery.allowQuote←quote / media.*←媒体段 / voice.enabled←voice / sticker.*←sticker
核心：trigger.events.{nameMention,question,keyword,anyMessage,probability,backlog,silenceEnded,idle}
平台：trigger.events.{keywords,speakerIds} / trigger.aliases / behavior.platform.*（自定义字段）
```

删掉的：`presence.holdMs`、`behavior.pacing.{presenceWindowMs,probeAfterMs,idleAfterMs,idleEveryMs}`、`behavior.delivery.{forwardFinal,merge}`（merge 与 `mergeHalves` 重名，留一个）。

## 4. 待定（3 项，需要你拍板）

1. `context.*` 放全局还是平台级？（推荐全局：成本旋钮与平台无关；平台页只读展示并给跳转）
2. `delivery.maxMessagesPerReply` 默认值？（v2 是 8；推荐 8，0 表示不限）
3. v1 的 `budget.wakesPerHour` 怎么写？（v1 本来没有预算；推荐 `{idle:30,warm:30,hot:30}` 并注明"仅护栏"）

## 5. 实施方案

### P0 契约收敛（文档）

- 改 C：寿命语义、成本模型、删 `holdMs`、`checkMs` 改 range。
- 改 P：删 `holdMs`/`burst.*`，加 `maxMessagesPerReply`/`longGapProbability`，补 `probeAfterMs → spin.cooldownMs` 的去向说明。
- 退出：两份文档字段名与 §3 完全一致，无「保留但无归宿」的键。

### P1 配置面迁移（代码，不动行为）

- schema 加字段（`maxMessagesPerReply`、`longGapProbability`、`runMs/checkMs/maxExchanges` 已有则复用），删 `holdMs`。
- `delivery.mode` 接线到 `src/bridge.js:4416`；删 `behavior.delivery.forwardFinal`。
- `pace.mjs` 改读 `spin.cooldownMs`，删 `presenceWindowMs`/`probeAfterMs`；`replyDelayMs` 从行为段删。
- 迁移 `profiles/platforms/qq/platform.yml` 与 5 个会话档案。
- 退出：`rg 'presenceWindowMs|probeAfterMs|forwardFinal'` 在 `src profiles` 为 0；`test-audit` 全绿。

### P2 调度页（控制台）

- 后端 `GET/POST /api/platforms/:id/scheduling`：返回 `{schema, values, presets, preset, problems}`；写入走「比较预设 → 相等存 preset，否则存显式值 + preset: custom」。
- 前端新增「调度机制」标签页，表单复用现有 `behavior-panel.js` 的字段渲染与保存交互（同一套组件，不新写样式）；顶部预设下拉；字段标「未覆盖 / 已覆盖」。
- 退出：切换预设 → 表单填值 → 改一项 → 自动「自定义」→ 保存 → 重进页面值一致；`test-console-ui` 覆盖三条路径。

### P3 在场连续性（运行）

- `scheduler` 加段：`runStartAt`、`runExchanges`、`runId`；`finished(replied)` 留段；`observing` 期新消息立即投递（已有），`observeMs` 静默结账，`checkMs` 回看，`runMs` 硬顶。
- 段内增量提示词（新模板 + 变量 + golden）。
- 台账：`turn-log` 加 `runExchanges`；`presence.jsonl` 加段字段；`replay-scheduling` 支持 `--runs` 统计段分布。
- 退出：`test-scheduling-engine` 补 6 条用例；`replay-scheduling --strict` 不丢枪；真实群 24h 观测量达标（观感指标，不看 token）。

### P4 行为页

- `FIELD_REQUIRES` 门控 + `behaviorFields` 自定义字段机制。
- 前端「行为表现」标签页：按 capabilities 渲染，门控项不出现；平台自定义字段分「通用 / 本平台」两段。
- 退出：最小平台只出现契约项；QQ 出现全部门控项；自定义字段往返一致。

### P5 v1 校准

- `social-v1` 预设按 §3 表填值；`delivery.mode: forward` 实跑验证（文本直发链路）。
- `replay-scheduling` 对齐 v1 时序：触发稀疏度、段长、段内轮询、退场。
- 退出：v1 形态下「一段 15–30 分钟、每 10–30 秒看一次、15% 跳过」在回放里成立。

## 6. 依赖与顺序

P0 → P1 → P2 → P3 → P4 → P5。P2 依赖 P1（字段存在），P3 依赖 P1（键名），P4 依赖 P1（门控元数据），P5 依赖 P3 与 P4。

每阶段单独提交，`test-audit` 全绿是硬门槛；P3 上真实群前先用 `replay-scheduling` 回放。

## 7. 风险

| 风险 | 缓解 |
| --- | --- |
| 段式让「一次长回合」变多步，成本不降反升 | 段内 step 上限（`maxExchanges` 12）+ 段硬顶（`runMs`）+ 每段新输入监控 |
| 增量提示词信息不足，模型接不上上文 | 增量带最近 2 条全文 + 段首摘要一行；golden 覆盖 |
| 门控把老平台档案判成"非法" | 空能力清单放行（已实现）；保存时才提示 |
| 预设判定把浮点/range 判错 | 判定用规范化后的结构比较，不比较原文 |
