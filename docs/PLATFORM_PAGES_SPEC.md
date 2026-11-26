# 平台详情页：调度机制与行为表现

> 规格稿。平台详情页从「概览 / 配置 / 能力 / 机制与风格」改为「概览（含能力）/ 平台配置 / 调度机制 / 行为表现」。
> 这份文档给的是**两页的完整配置项清单**，以及每一项归到哪一页的判定规则；同时也是"之前漏加、这次要补回来"的清单。

## 1. 信息架构

| 标签页 | 内容 | 表单来源 |
| --- | --- | --- |
| 概览 | 装配状态、连接、诊断、能力（原「能力」页并入） | 只读 |
| 平台配置 | 接入参数：账号、传输（ws/http）、会话类型、消息段 | 平台档案 · 手写字段 |
| 调度机制 | 时机与预算：什么时候开回合、多久退场、发多快、注入多少 | **核心 schema 自动生成** + 预设下拉 |
| 行为表现 | 内容与形态：听什么、说什么、怎么呈现、接什么 | 平台档案自动生成 + 平台自定义字段 |

### 1.1 判定规则（两者只按这一条分）

- **调度机制**回答「**何时 / 多久 / 多快 / 多少**」：时间、频率、预算、窗口、注入量。核心定义，平台可覆盖。
- **行为表现**回答「**听什么 / 说什么 / 怎么呈现 / 接什么**」：触发面开关、词表、提示词、表情、能力位、消息形态。

按这条规则，`trigger.events.*`（听什么）在**行为表现**；`batch / presence / budget / pacing / steer / turn / context / delivery 时序`在**调度机制**。

## 2. 调度机制页（核心提供，平台可覆盖）

顶部是一个**预设下拉**：`social-v2`（默认）/ `social-v1` / `自定义`。选中预设 → 表单按该预设填满；任何一项被改动到与两个预设都不一致 → 下拉自动变成「自定义」。预设和默认值都在核心里（`src/scheduling/config.mjs` 的 `SCHEDULING_PRESET_VALUES`），不是独立文件。

### 2.1 合批（batch）

| 键 | 类型 | social-v2 | social-v1 | 说明 |
| --- | --- | --- | --- | --- |
| `batch.quietMs` | ms | 4000 | 0 | 最后一条消息之后等多久 |
| `batch.maxWaitMs` | ms | 8000 | 0 | 从第一条消息算，最多等多久 |

### 2.2 节奏（pacing）

| 键 | 类型 | v2 | v1 | 说明 |
| --- | --- | --- | --- | --- |
| `pacing.skipProbability` | 0–1 | 0 | 0.15 | 普通闲聊被跳过的概率 |
| `pacing.cooldownMs` | ms | 0 | 0 | 两次发言的最小间隔 |
| `pacing.replyDelayMs` | range | {1200,3000} | {2000,8000} | 决定回复前的拟人停顿（**从行为段迁入**） |

### 2.3 在场（presence）

| 键 | 类型 | v2 | v1 | 说明 |
| --- | --- | --- | --- | --- |
| `presence.runMs` | range | {300000,300000} | {900000,1800000} | 一段最长活多久（**新增**） |
| `presence.checkMs` | ms | 30000 | {10000,30000} | 段内回看节奏（**新增**） |
| `presence.maxExchanges` | count | 12 | 12 | 一段最多交接几次（**新增**） |
| `presence.observeMs` | ms | 300000 | 0 | 段内静默多久结账 |
| `presence.waitMs` | ms | 45000 | 45000 | 单次 `inbox_snapshot(op=wait)` 的上限 |
| `presence.holdMs` | range | {0,0} | {0,0} | 回合结束后的静默保持期（默认关） |

### 2.4 预算（budget）

| 键 | 类型 | v2 | v1 | 说明 |
| --- | --- | --- | --- | --- |
| `budget.wakesPerHour.idle/warm/hot` | count×3 | 4/8/12 | 30/30/30 | 唤醒预算 |
| `budget.sendPerMinute` | count | 10 | 8 | **补回**：账号级发送限速（原 `limits.send`） |
| `budget.sendPerHour` | count | 140 | 60 | **补回**：同上 |

### 2.5 冷场与主动（spin）

| 键 | 类型 | v2 | v1 | 说明 |
| --- | --- | --- | --- | --- |
| `spin.afterMs` | ms | 1800000 | 360000 | 多久没人说话算冷场 |
| `spin.probability` | 0–1 | 0.2 | 0.25 | 冷场时主动开口的概率 |
| `spin.cooldownMs` | ms | 5400000 | 1800000 | 两次主动开口的间隔 |

### 2.6 引导与打断（steer）

| 键 | 类型 | v2 | v1 | 说明 |
| --- | --- | --- | --- | --- |
| `steer.gapMs` | ms | 800 | 800 | 两条引导的最小间隔 |
| `steer.graceMs` | ms | 60000 | 60000 | 回合快结束时不再插 |
| `steer.maxPerTurn` | count | 3 | 0 | 一回合最多插几次（0=不插） |
| `interrupt.mode` | enum | steer | off | steer / preempt / off |

### 2.7 投递时序（delivery）

| 键 | 类型 | v2 | v1 | 说明 |
| --- | --- | --- | --- | --- |
| `delivery.gapMs` | range | {800,6000} | {1000,3000} | 连发间隔 |
| `delivery.maxMessageChars` | count | 500 | 500 | 单条上限 |
| `delivery.mergeHalves` | boolean | false | false | 半句合并 |
| `delivery.burst.enabled` | boolean | true | true | **补回**：连发模式 |
| `delivery.burst.maxMessages` | count | 8 | 8 | **补回**：一次最多连发几条 |
| `delivery.burst.longGapProbability` | 0–1 | 0.2 | 0.1 | **补回**：长间隔概率 |

### 2.8 回合（turn）

| 键 | 类型 | v2 | v1 | 说明 |
| --- | --- | --- | --- | --- |
| `turn.maxMs` | ms | 600000 | 1800000 | 单回合硬顶 |
| `turn.deferred.enabled` | boolean | true | true | 是否允许模型自己排下次唤醒（**从行为段迁入**） |
| `turn.deferred.minQuietMs / maxQuietMs` | ms | 60000 / 600000 | 60000 / 600000 | 同上 |

### 2.9 注入与上下文（context）

这一组原来在「全局配置 → 拓展功能」，按平台收敛过来（**从全局迁入**）。

| 键 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `context.wakeMessageLimit` | count | 20 | 一次唤醒最多带几条 |
| `context.fullTextMessages` | count | 6 | 后几条给全文 |
| `context.wakeRecentLimit` | count | 4 | 带上最近几条自己说的话 |
| `context.wakeMaxChars` | count | 6000 | 唤醒快照字符上限 |
| `context.inlineWakeMessages` | boolean | true | 唤醒时内联消息正文 |
| `context.recentLimit` | count | 100 | 会话历史保留条数 |
| `context.unreadLimit` | count | 30 | 未读上限 |
| `context.initialPromptMaxChars` | count | 2000 | 首条提示词上限 |
| `context.briefChars` | count | 60 | **补回**：非全文消息的摘要长度（原硬编码 `SNAPSHOT_BRIEF_CHARS`） |

### 2.10 睡眠租约（wake）

| 键 | 类型 | v2 | v1 | 说明 |
| --- | --- | --- | --- | --- |
| `wake.infinite` | boolean | true | true | 无限期潜水 |
| `wake.sleepMs` | range | {300000,7200000} | {300000,7200000} | 一次潜水的时长范围 |
| `wake.noActionLimit` | count | 3 | 3 | 连续几次没动就重置 |

## 3. 行为表现页（平台定义）

自动生成，但字段来源是**平台档案**，不是核心 schema。

### 3.1 触发面（听什么）

| 键 | 类型 | qq 默认 | 说明 |
| --- | --- | --- | --- |
| `trigger.events.private/atMention/quote` | boolean×3 | 开 | 私聊、@、引用 |
| `trigger.events.nameMention/question/poke` | boolean×3 | 开 | 叫名字、提问、拍一拍 |
| `trigger.events.keyword` | boolean | 开 | 关键词总开关 |
| `trigger.events.keywords` | string[] | 4 个 | **补回**：关键词表（v2 默认 16 个） |
| `trigger.events.speakerIds` | id[] | 空 | 指定成员说话 |
| `trigger.events.anyMessage` | boolean | 关 | 每条消息 |
| `trigger.events.probability` | 0–1 | 0 | 每条消息随手冒泡 |
| `trigger.events.backlog/silenceEnded/idle` | boolean×3 | 开/开/关 | 积压、潜水结束、冷场 |
| `trigger.events.memberJoin` | boolean | 关 | **补回**：新人入群 |
| `trigger.aliases` | string[] | 见档案 | **补回**：叫法/别名（@ 前缀、称呼） |

### 3.2 表达与能力（说什么 / 怎么呈现）

| 键 | 类型 | 说明 |
| --- | --- | --- |
| `delivery.mode` | enum | `tool`（调发送工具）/ `forward`（文本直发）——**可在界面改** |
| `delivery.quoteProbability` | 0–1 | 引用概率（0.15 表示约一成五带引用，需要按概率采样） |
| `capabilities` | string[] | `quote/sticker/at/forward/send/...`，勾选式 |
| `send.ack` | string | 收到确认的短句 |
| `send.commands` | boolean | 是否响应指令 |
| `send.slang` | enum | 群黑话使用强度 |
| `sticker.enabled / includeInPrompt / injectList` | boolean×3 | 表情包总开关、是否写进提示词、是否注入清单 |
| `sticker.promptMaxStickers` | count | 提示词里最多列几个 |
| `sticker.collect.{enabled,maxPerMinute,maxPerHour,maxRemarkChars}` | mixed | 收藏表情的开关与限速 |
| `media.maxBytes / maxPixels / maxCount` | count×3 | 媒体限制（平台能力） |
| `voice.enabled` | boolean | 语音 |

### 3.3 提示词（这个平台的口吻）

| 键 | 类型 | 说明 |
| --- | --- | --- |
| `prompt.identity` | markdown | 平台身份/称呼 |
| `prompt.mechanics` | markdown | 这个平台的机制说明（发送工具、引用规则等） |
| `prompt.style` | markdown | 语感提示词 |

### 3.4 接入与形态（平台配置页，不在这两页）

| 键 | 说明 |
| --- | --- |
| `account` | 账号 |
| `transport.wsUrl / httpUrl / accessToken` | 连接 |
| `conversationTypes` | 群 / 私聊 / 频道 |
| `segments` | 支持的消息段 |
| `tools` | 工具清单与默认开关（原「能力」页的表格并入概览，勾选放在这里） |

## 4. 预设下拉的判定逻辑

```
当前生效值 == social-v2 的值？ → 显示 social-v2
当前生效值 == social-v1 的值？ → 显示 social-v1
否则 → 自定义
```

- 选中预设：整张表单按预设值填一遍，保存时写 `preset: social-v2`。
- 改动任意一项：写 `preset: 自定义`（不再跟随预设）。
- 表单里每个字段都显示"当前值 / 预设值"的差异标记，方便看出改过什么。

## 5. 自动生成机制

- 调度页字段来自 `src/scheduling/config.mjs` 的 `SCHEDULING_SCHEMA`（类型、范围、默认）+ `SCHEDULING_PRESET_VALUES`；后端暴露 `GET /api/platforms/<side>:<id>/scheduling/spec`，前端 `behavior-panel.js` 同款渲染器按 spec 生成。
- 行为页字段来自 `src/session/behavior.mjs` 的 `FIELD_TYPES/FIELD_LABELS`（平台档案），外加平台自定义的 `prompt.*` 与 `capabilities`。
- 最小平台：没有 `scheduling` 段也能生成调度页（全部显示内核默认），行为页只有提示词与能力两项，其余留空。

## 6. 这次要补的项（汇总）

| 项 | 归页 | 性质 |
| --- | --- | --- |
| `context.*`（5 项注入 + 4 项历史/首条 + `briefChars`） | 调度 | 从全局配置迁入 + 1 项解硬编码 |
| `budget.sendPerMinute / sendPerHour` | 调度 | 从 `limits.send` 迁入 |
| `delivery.burst.*`（3 项） | 调度 | 补回 v2 的连发节奏 |
| `pacing.replyDelayMs` | 调度 | 从行为段迁入 |
| `presence.runMs / checkMs / maxExchanges` | 调度 | 新增（在场连续性的三个旋钮） |
| `turn.deferred.*` | 调度 | 从行为段迁入 |
| `trigger.events.memberJoin` | 行为 | 补回 v2 的入群问候 |
| `trigger.events.keywords` 默认 16 个 | 行为 | 补回 v2 词表 |
| `trigger.aliases` | 行为 | 补回叫法配置 |
| `delivery.quoteProbability` 按概率采样 | 行为 | 修实现（现在只当开关） |
| `delivery.mode` 可改 | 行为 | 修实现（现在只能改 yml） |

## 7. 不在本文范围

- 会话级触发覆盖（v2 的 `qq_set_wake_config` 支持会话级触发器）——已确认删掉，要恢复需单独立项。
- 平台页「概览」的具体信息排布。
- 真实群 24h 观测（另一个待办）。
