# 平台详情页：调度机制与行为表现

> 规格稿。平台详情页从「概览 / 配置 / 能力 / 机制与风格」改为「概览（含能力）/ 平台配置 / 调度机制 / 行为表现」。
> 本文给两页的**完整配置项清单**，逐项标注「通用 / 平台」，并说明每项归到哪一页、为什么。
> 分类沿用本文的固定分组：合批、节奏、在场、预算、冷场与主动、引导、投递、回合、注入与上下文、睡眠租约；行为侧：触发面、表达与能力、表情包、提示词、接入与形态。

## 1. 信息架构

| 标签页 | 内容 | 表单来源 |
| --- | --- | --- |
| 概览 | 装配状态、连接、诊断、能力（原「能力」页并入） | 只读 |
| 平台配置 | 接入参数：账号、传输（ws/http）、会话类型、消息段 | 平台档案 |
| 调度机制 | 时机与预算：什么时候开回合、多久退场、发多快、注入多少 | **核心 schema 自动生成** + 预设下拉 |
| 行为表现 | 内容与形态：听什么、说什么、怎么呈现、接什么 | 平台档案 + 通用项默认值，自动生成 |

### 1.1 归属判定

- **调度机制**回答「**何时 / 多久 / 多快 / 多少**」：时间、频率、预算、窗口、注入量、以及**由预设直接决定**的形态（如 `delivery.mode` 在 v1 是 forward、v2 是 tool）。
- **行为表现**回答「**听什么 / 说什么 / 怎么呈现 / 接什么**」：触发面开关、词表、提示词、表情、能力位。

### 1.2 「通用 / 平台」标记

| 标记 | 含义 |
| --- | --- |
| **通用** | 核心提供默认值与表单字段。平台档案没写也会自动渲染，显示默认值；平台可覆盖 |
| **平台** | 由平台档案定义（或平台目录自带），没有就不渲染 |

最小平台（只有 id / label / segments / conversationTypes）也能看到：调度页**全部通用项** + 行为页的**通用项**（触发面、表达与能力、表情包），只是默认值。

## 2. 调度机制页（核心提供，平台可覆盖）

顶部是预设下拉：`social-v2`（默认）/ `social-v1` / `自定义`。选中即按预设填满；任何一项改到与两个预设都不一致 → 自动变「自定义」。预设值在 `src/scheduling/config.mjs` 的 `SCHEDULING_PRESET_VALUES`，不是独立文件。

### 2.1 合批（batch）· 全部通用

| 键 | 类型 | 通用 | social-v2 | social-v1 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `batch.quietMs` | ms | 通用 | 4000 | 0 | 最后一条消息之后等多久 |
| `batch.maxWaitMs` | ms | 通用 | 8000 | 0 | 从第一条消息算，最多等多久 |

### 2.2 节奏（pacing）· 全部通用

| 键 | 类型 | 通用 | v2 | v1 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `pacing.skipProbability` | 0–1 | 通用 | 0 | 0.15 | 普通闲聊被跳过的概率 |
| `pacing.cooldownMs` | ms | 通用 | 0 | 0 | 两次发言的最小间隔 |
| `pacing.replyDelayMs` | range | 通用 | {1200,3000} | {2000,8000} | 回复前的拟人停顿（从行为段迁入） |

### 2.3 在场（presence）· 全部通用

| 键 | 类型 | 通用 | v2 | v1 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `presence.runMs` | range | 通用 | {300000,300000} | {900000,1800000} | 一段最长活多久（新增） |
| `presence.checkMs` | ms | 通用 | 30000 | {10000,30000} | 段内回看节奏（新增） |
| `presence.maxExchanges` | count | 通用 | 12 | 12 | 一段最多交接几次（新增） |
| `presence.observeMs` | ms | 通用 | 300000 | 0 | 段内静默多久结账 |
| `presence.waitMs` | ms | 通用 | 45000 | 45000 | 单次 `inbox_snapshot(op=wait)` 上限 |
| `presence.holdMs` | range | 通用 | {0,0} | {0,0} | 回合结束后的静默保持期（默认关） |

### 2.4 预算（budget）· 全部通用

| 键 | 类型 | 通用 | v2 | v1 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `budget.wakesPerHour.idle/warm/hot` | count×3 | 通用 | 4/8/12 | 30/30/30 | 唤醒预算 |
| `budget.sendPerMinute` | count | 通用 | 10 | 8 | 补回：账号级发送限速（原 `limits.send`） |
| `budget.sendPerHour` | count | 通用 | 140 | 60 | 补回：同上 |

### 2.5 冷场与主动（spin）· 全部通用

| 键 | 类型 | 通用 | v2 | v1 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `spin.afterMs` | ms | 通用 | 1800000 | 360000 | 多久没人说话算冷场 |
| `spin.probability` | 0–1 | 通用 | 0.2 | 0.25 | 冷场时主动开口的概率 |
| `spin.cooldownMs` | ms | 通用 | 5400000 | 1800000 | 两次主动开口的间隔 |

### 2.6 引导（steer）· 全部通用

| 键 | 类型 | 通用 | v2 | v1 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `steer.gapMs` | ms | 通用 | 800 | 800 | 两条引导的最小间隔 |
| `steer.graceMs` | ms | 通用 | 60000 | 60000 | 回合快结束时不再插 |
| `steer.maxPerTurn` | count | 通用 | 3 | 0 | 一回合最多插几次（0=不插） |
| `interrupt.mode` | enum | 通用 | steer | off | steer / preempt / off |

### 2.7 投递（delivery）

| 键 | 类型 | 通用 | v2 | v1 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `delivery.mode` | enum | 通用 | tool | forward | 发言方式：调工具 / 文本直发（**预设直接决定，故放调度页**） |
| `delivery.gapMs` | range | 通用 | {800,6000} | {1000,3000} | 连发间隔 |
| `delivery.maxMessageChars` | count | 通用 | 500 | 500 | 单条上限 |
| `delivery.mergeHalves` | boolean | 通用 | false | false | 半句合并 |
| `delivery.burst.enabled` | boolean | 通用 | true | true | 补回：连发模式 |
| `delivery.burst.maxMessages` | count | 通用 | 8 | 8 | 补回：一次最多连发几条 |
| `delivery.burst.longGapProbability` | 0–1 | 通用 | 0.2 | 0.1 | 补回：长间隔概率 |

### 2.8 回合（turn）· 全部通用

| 键 | 类型 | 通用 | v2 | v1 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `turn.maxMs` | ms | 通用 | 600000 | 1800000 | 单回合硬顶 |
| `turn.deferred.enabled` | boolean | 通用 | true | true | 允许模型自己排下次唤醒（从行为段迁入） |
| `turn.deferred.minQuietMs / maxQuietMs` | ms | 通用 | 60000 / 600000 | 60000 / 600000 | 同上 |

### 2.9 注入与上下文（context）· 全部通用

这一组原来在「全局配置 → 拓展功能」，按平台收敛过来。

| 键 | 类型 | 通用 | 默认 | 说明 |
| --- | --- | --- | --- | --- |
| `context.wakeMessageLimit` | count | 通用 | 20 | 一次唤醒最多带几条 |
| `context.fullTextMessages` | count | 通用 | 6 | 后几条给全文 |
| `context.wakeRecentLimit` | count | 通用 | 4 | 带上最近几条自己说的话 |
| `context.wakeMaxChars` | count | 通用 | 6000 | 唤醒快照字符上限 |
| `context.inlineWakeMessages` | boolean | 通用 | true | 唤醒时内联消息正文 |
| `context.recentLimit` | count | 通用 | 100 | 会话历史保留条数 |
| `context.unreadLimit` | count | 通用 | 30 | 未读上限 |
| `context.initialPromptMaxChars` | count | 通用 | 2000 | 首条提示词上限 |
| `context.briefChars` | count | 通用 | 60 | 补回：非全文消息的摘要长度（原硬编码） |

### 2.10 睡眠租约（wake）· 全部通用

| 键 | 类型 | 通用 | v2 | v1 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `wake.infinite` | boolean | 通用 | true | true | 无限期潜水 |
| `wake.sleepMs` | range | 通用 | {300000,7200000} | {300000,7200000} | 一次潜水的时长范围 |
| `wake.noActionLimit` | count | 通用 | 3 | 3 | 连续几次没动就重置 |

## 3. 行为表现页（通用项自动渲染 + 平台自定义项）

### 3.1 触发面（听什么）

| 键 | 类型 | 通用 | qq 默认 | 说明 |
| --- | --- | --- | --- | --- |
| `trigger.events.private / atMention / quote` | boolean×3 | 通用 | 开 | 私聊、@、引用 |
| `trigger.events.nameMention / question / poke` | boolean×3 | 通用 | 开 | 叫名字、提问、拍一拍 |
| `trigger.events.keyword` | boolean | 通用 | 开 | 关键词总开关 |
| `trigger.events.keywords` | string[] | 通用 | 4 个 | 关键词表（v2 默认 16 个，补回） |
| `trigger.events.speakerIds` | id[] | 通用 | 空 | 指定成员说话 |
| `trigger.events.anyMessage` | boolean | 通用 | 关 | 每条消息 |
| `trigger.events.probability` | 0–1 | 通用 | 0 | 每条消息随手冒泡 |
| `trigger.events.backlog / silenceEnded / idle` | boolean×3 | 通用 | 开/开/关 | 积压、潜水结束、冷场 |
| `trigger.events.memberJoin` | boolean | 通用 | 关 | 新人入群（补回） |
| `trigger.aliases` | string[] | 通用 | 见档案 | 叫法/别名（@ 前缀、称呼，补回） |

### 3.2 表达与能力（说什么 / 怎么呈现）

| 键 | 类型 | 通用 | 说明 |
| --- | --- | --- | --- |
| `delivery.quoteProbability` | 0–1 | 通用 | 引用概率（0.15 = 约一成五带引用，需要按概率真采样） |
| `send.ack` | string | 通用 | 收到确认的短句 |
| `send.commands` | boolean | 通用 | 是否响应指令 |
| `send.slang` | enum | 通用 | 群黑话使用强度 |
| `capabilities` | string[] | 平台 | 勾选：`quote / sticker / at / forward / send` 等 |
| `media.maxBytes / maxPixels / maxCount` | count×3 | 通用 | 媒体限制（平台没有就按默认） |
| `voice.enabled` | boolean | 通用 | 语音 |

### 3.3 表情包（单独一组）

| 键 | 类型 | 通用 | 说明 |
| --- | --- | --- | --- |
| `sticker.enabled` | boolean | 通用 | 表情包总开关 |
| `sticker.includeInPrompt` | boolean | 通用 | 是否把表情写进提示词 |
| `sticker.injectList` | boolean | 通用 | 是否注入表情清单 |
| `sticker.promptMaxStickers` | count | 通用 | 提示词里最多列几个 |
| `sticker.collect.enabled` | boolean | 通用 | 是否允许收藏 |
| `sticker.collect.maxPerMinute / maxPerHour` | count×2 | 通用 | 收藏限速 |
| `sticker.collect.maxRemarkChars` | count | 通用 | 备注长度 |

### 3.4 提示词（这个平台的口吻）

| 键 | 类型 | 通用 | 说明 |
| --- | --- | --- | --- |
| `prompt.identity` | markdown | 平台 | 平台身份/称呼 |
| `prompt.mechanics` | markdown | 平台 | 机制说明（发送工具、引用规则等） |
| `prompt.style` | markdown | 平台 | 语感提示词 |

### 3.5 接入与形态（放在「平台配置」页）

| 键 | 通用 | 说明 |
| --- | --- | --- |
| `account` | 平台 | 账号 |
| `transport.wsUrl / httpUrl / accessToken` | 平台 | 连接 |
| `conversationTypes` | 平台 | 群 / 私聊 / 频道 |
| `segments` | 平台 | 支持的消息段 |
| `tools` | 平台 | 工具清单与默认开关 |

## 4. 通用项自动渲染

- 渲染器拿「核心默认 + 平台覆盖」合成取值，**字段集合来自核心 schema**，所以平台什么都不写也有整页表单。
- 平台档案里没有的通用项显示默认值，并标「未覆盖」；保存时只写改过的项。
- 平台特有项（提示词、能力位、接入）只在档案存在时出现。
- 最小平台：调度页 10 组全出；行为页出触发面、表达与能力、表情包三组（提示词留空、接入只有 id/label/segments/conversationTypes）。

## 5. 预设下拉的判定逻辑

```
当前生效值 == social-v2 的值？ → social-v2
当前生效值 == social-v1 的值？ → social-v1
否则 → 自定义
```

选中预设 → 整张表单按预设填一遍，保存 `preset`；改动任意一项 → `preset: 自定义`。每个字段显示「当前值 / 预设值」差异标记。

## 6. 这次要补的项（汇总）

| 项 | 归页 | 通用 | 性质 |
| --- | --- | --- | --- |
| `context.*`（九项含 `briefChars`） | 调度 | 通用 | 从全局配置迁入 + 解硬编码 |
| `budget.sendPerMinute / sendPerHour` | 调度 | 通用 | 从 `limits.send` 迁入 |
| `delivery.burst.*`（三项） | 调度 | 通用 | 补回 v2 连发节奏 |
| `pacing.replyDelayMs` | 调度 | 通用 | 从行为段迁入 |
| `presence.runMs / checkMs / maxExchanges` | 调度 | 通用 | 新增（在场连续性旋钮） |
| `turn.deferred.*` | 调度 | 通用 | 从行为段迁入 |
| `delivery.mode` | 调度 | 通用 | 从行为段迁入（预设直接决定） |
| `trigger.events.memberJoin` | 行为 | 通用 | 补回 v2 入群问候 |
| `trigger.events.keywords` 默认 16 个 | 行为 | 通用 | 补回 v2 词表 |
| `trigger.aliases` | 行为 | 通用 | 补回叫法配置 |
| `delivery.quoteProbability` 按概率采样 | 行为 | 通用 | 修实现（现在只当开关） |

## 7. 不在本文范围

- 会话级触发覆盖（v2 的 `qq_set_wake_config` 支持会话级触发器）——已确认删掉，要恢复单独立项。
- 「概览」页的信息排布。
- 真实群 24h 观测。
