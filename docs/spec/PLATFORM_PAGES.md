# 平台详情页：调度机制与行为表现

> 规格稿（P2 已落地：调度页 + 行为表现页）。平台详情页从「概览 / 配置 / 能力 / 机制与风格」改为「概览（含能力）/ 平台配置 / 调度机制 / 行为表现」；能力页暂时仍单独一页（并入概览留待后续）。
> 本文给两页的**完整配置项清单**，逐项标注归属（通用 / 能力门控 / 平台），并说明每项归到哪一页、为什么。
> 分组固定为：调度侧——合批、节奏、在场、预算、冷场与主动、引导、投递、回合、注入与上下文、睡眠租约；行为侧——触发面、表达与能力、表情包、提示词、接入与形态。

## 1. 信息架构

| 标签页 | 内容 | 表单来源 |
| --- | --- | --- |
| 概览 | 装配状态、连接、诊断、能力（原「能力」页并入） | 只读 |
| 平台配置 | 接入参数：账号、传输（ws/http）、会话类型、消息段、工具 | 平台契约字段 |
| 调度机制 | 时机与预算：什么时候开回合、多久退场、发多快、注入多少 | **核心 schema 自动生成** + 预设下拉 |
| 行为表现 | 内容与形态：提示词、触发面、表达、表情包 | 平台契约 + 能力清单合成 |

### 1.1 归属判定

- **调度机制**回答「**何时 / 多久 / 多快 / 多少**」：时间、频率、预算、窗口、注入量，以及**由预设直接决定**的形态（`delivery.mode` 在 v1 是 forward、v2 是 tool）。
- **行为表现**回答「**听什么 / 说什么 / 怎么呈现**」：提示词、触发面、表达方式、表情包。

### 1.2 归属标记（这次修正的关键）

判断一项是不是「通用」，看它是否由**平台契约**定义，而不是看它听起来像不像基础功能。

| 标记 | 含义 | 例子 |
| --- | --- | --- |
| **契约**（通用） | 平台契约里必须声明的字段，所有平台都有；平台没填就用内核默认，表单照常渲染 | 机制提示词与语感提示词、`conversationTypes`、`segments`、`capabilities` 声明、`tools`、`ack/commands` |
| **能力门控** | 字段本身是核心的，但**只有平台声明了对应能力/会话类型才渲染**；没声明就不出现（不是渲染成关） | `atMention` 需要 `at`；`quote` 需要 `quote`；拍一拍需要平台事件；表情包需要 `sticker`；媒体限制需要 `image/video/file`；语音需要 `voice` |
| **平台定义** | 内容由平台自己写，核心只提供槽位与默认 | 提示词正文、词表、别名、表情清单的接入方式 |

> 之前把「@ / 引用 / 表情包」标成通用是错的：这三个都是 QQ 适配器自己提供的能力，`platform.yml` 里也是逐个声明的（`capabilities: [quote, sticker, at, forward, send]`）。反过来，两份平台提示词文件（`prompt.active` 与 `behavior.prompt`）与其契约（`prompt.format` / `prompt.contract`）是**契约固定项**，任何平台都要声明，哪怕内容为空；平台的身份与称呼来自角色卡，不在这两页。
>
> 能力清单为空时的语义（`capabilityAllows`，`src/platforms/index.mjs`）：**空清单视为未声明，一律放行**（兼容老档案）；一旦声明了清单，就严格按清单门控。

## 2. 调度机制页（核心提供，平台可覆盖）

顶部预设下拉：`social-v2`（默认）/ `social-v1` / `自定义`。选中即按预设填满；任何一项改到与两个预设都不一致 → 自动变「自定义」。预设值在 `src/scheduling/config.mjs` 的 `SCHEDULING_PRESET_VALUES`，不是独立文件。

这一页全部是**核心机制**：即使平台没写 `scheduling` 段，整页也按默认值渲染（标「未覆盖」）。唯一带约束的是 `delivery.mode`（`tool` 需要平台声明 `send`，否则只能 `forward`）。

### 2.1 合批（batch）

| 键 | 类型 | 归属 | social-v2 | social-v1 |
| --- | --- | --- | --- | --- |
| `batch.quietMs` | ms | 核心 | 8000 | 0 |
| `batch.maxWaitMs` | ms | 核心 | 8000 | 0 |

### 2.2 节奏（pacing）

| 键 | 类型 | 归属 | v2 | v1 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `pacing.skipProbability` | 0–1 | 核心 | 0 | 0.15 | 普通闲聊被跳过的概率 |
| `pacing.cooldownMs` | ms | 核心 | 0 | 0 | 两次发言最小间隔 |
| `pacing.replyDelayMs` | range | 核心 | {1200,3000} | {2000,8000} | 拟人停顿（从行为段迁入） |

### 2.3 在场（presence）

| 键 | 类型 | 归属 | v2 | v1 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `presence.runMs` | range | 核心 | {1800000,1800000} | {900000,1800000} | 一段最长活多久 |
| `presence.observeMs` | ms | 核心 | 300000 | 0 | 段内静默多久结账 |
| `presence.quietMs` | ms | 核心 | 10000 | 0 | 在场窗口的缺省静默：最后一条来信后静这么久才叫醒 |
| `presence.requestMs` | ms | 核心 | 300000 | 0 | 一次在场窗口的上限；0 = 该平台不提供 `qq_presence` |

### 2.4 预算（budget）

| 键 | 类型 | 归属 | v2 | v1 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `budget.wakesPerHour` | count | 核心 | 12 | 0 | 每小时最多被主动叫醒几次（0 = 不限） |
| `budget.sendPerMinute` | count | 核心 | 8 | 8 | 按平台统计最近一分钟发送条数，接近阈值时逐级减速 |
| `budget.sendDelayCapMs` | ms | 核心 | 5000 | 5000 | 自适应减速间隔上限，填 0 关闭 |

### 2.5 冷场与主动（spin）

| 键 | 类型 | 归属 | v2 | v1 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `spin.idle.enabled` | boolean | 核心 | true | true | 开启冷场试探 |
| `spin.idle.afterMs` | ms | 核心 | 360000 | 360000 | 参与对话后安静多久才试探，0 关闭 |
| `spin.idle.probability` | 0–1 | 核心 | 0.25 | 0.25 | 试探概率 |
| `spin.idle.cooldownMs` | ms | 核心 | 1800000 | 1800000 | 上次发出试探后到下一轮首探的最短间隔 |
| `spin.idle.retryAfterMs` | ms | 核心 | 120000 | 120000 | 试探没被接住后多久再试 |
| `spin.idle.maxProbes` | count | 核心 | 0 | 1 | 最多追加几次（0 = 试一次就退） |
| `spin.proactive.enabled` | boolean | 核心 | true | true | 开启主动开话题 |
| `spin.proactive.afterMs` | ms | 核心 | 900000 | 1800000 | 长时间没人时主动开话题的阈值 |
| `spin.proactive.probability` | 0–1 | 核心 | 0.3 | 0.2 | 开话题概率 |
| `spin.proactive.intervalMs` | range | 核心 | {1800000,5400000} | {2700000,5400000} | 每次随机检查间隔 |
| `spin.proactive.unansweredMs` | ms | 核心 | 7200000 | 同左 | 主动开话题后无人回应的冷却 |
| `spin.dynamic.enabled` | boolean | 核心 | true | 同左 | 按发言和时段降低开话题概率 |
| `spin.dynamic.recentMs` / `recentFactor` | ms / 0–1 | 核心 | 1800000 / 0.5 | 同左 | 最近发过言的时间窗口和系数 |
| `spin.dynamic.nightStart` / `nightEnd` / `nightFactor` | 小时 / 小时 / 0–1 | 核心 | 23 / 8 / 0.3 | 同左 | 本地时钟，含开始、不含结束，同值关闭 |
| `spin.dynamic.hourlyCount` / `frequentFactor` | count / 0–1 | 核心 | 5 / 0.3 | 同左 | 近一小时发送条数达到阈值后的系数 |

面板将这三组中的时长换算为分钟。旧字段 `spin.proactive.cooldownMs` 仍可读取，按均值的 0.5–1.5 倍换算为随机区间。新旧字段同时存在时使用新区间。

### 2.6 引导（steer）

| 键 | 类型 | 归属 | v2 | v1 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `steer.gapMs` | ms | 核心 | 800 | 800 | 两条引导最小间隔 |
| `steer.maxPerTurn` | count | 核心 | 3 | 0 | 一回合最多插几次（0 = 一律等回合结束） |

### 2.7 投递（delivery）

| 键 | 类型 | 归属 | v2 | v1 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `delivery.mode` | enum | 核心（`tool` 需 `send`） | tool | forward | 调工具 / 文本直发（预设直接决定） |
| `delivery.gapMs` | range | 核心 | {1000,3000} | {1000,3000} | 条间停顿区间 |
| `delivery.maxMessageChars` | count | 核心 | 500 | 500 | 单条上限 |
| `delivery.mergeHalves` | boolean | 核心 | false | false | 半句合并 |
| `delivery.maxMessagesPerReply` | count | 核心 | 8 | 8 | 一条回复最多拆几条；超了直接 400 并提示合并（0=不限） |
| `delivery.longGapProbability` | 0–1 | 核心 | 0.2 | 0.1 | 条间改用长停顿的概率（长停顿固定 5–10 秒） |

### 2.8 回合（turn）

| 键 | 类型 | 归属 | v2 | v1 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `turn.deferred.enabled` | boolean | 核心 | true | true | 允许模型自排下次唤醒（从行为段迁入） |
| `turn.deferred.minQuietMs / maxQuietMs` | ms | 核心 | 60000 / 600000 | 同左 | 同上 |

### 2.9 注入与上下文

这一组**不在平台页重复定义**：唤醒快照的条数、全文条数、字符上限、是否内联、历史保留量，以及「未读多久算不实时 / 算旧账」，统一由「全局配置 → 消息注入」管理（服务端 `/api/config/message-inject`，默认值见 `WAKE_INJECT_BOUNDS` 与 `wakeInjectSettings`）。

| 键 | 默认 | 范围 | 说明 |
| --- | --- | --- | --- |
| `wakeMessageLimit` | 20 | 0–100 | 内联的未读条数，取**最新**这些条；0 = 只报条数与水位 |
| `unreadLimit` | 30 | 1–100 | 未读缓冲上限；`wakeMessageLimit` 不得大于它 |
| `fullTextMessages` | 6 | 0–20 | 末尾几条给全文，更早的只给一行 |
| `wakeRecentLimit` | 4 | 0–20 | 顺带的近期已读条数 |
| `wakeMaxChars` | 6000 | 500–20000 | 内联总字数上限；超出先丢更早的全文，再折成折叠摘要 |
| `staleChatMinutes` | 10 | 1–600 | 最新一条超过它就不算实时对话 |
| `staleSilentMinutes` | 120 | 5–2880 | 超过它按「旧账」处理：默认不回、只收尾；不得小于上一项 |
| `inlineWakeMessages` | 开 | — | 关掉后整块快照不出现 |

窗口外的更早未读会折成一行摘要随快照给出：水位（`readThroughSeq`）只推进「真正给过模型」的 seq，直接丢会永远卡在旧水位。

### 2.10 睡眠租约（wake）

| 键 | 类型 | 归属 | v2 | v1 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `wake.pauseSpin` | boolean | 核心 | true | true | 有限潜水期间暂停冷场试探和主动开话题 |
| `wake.infinite` | boolean | 核心 | true | true | 无限期潜水 |
| `wake.sleepMs` | range | 核心 | {300000,7200000} | 同左 | 一次潜水时长范围 |
| `wake.noActionLimit` | count | 核心 | 3 | 3 | 连续几次没动就重置 |

## 3. 行为表现页（契约项 + 能力门控 + 平台定义）

### 3.1 提示词（契约固定项，所有平台都有）

| 键 | 类型 | 归属 | 说明 |
| --- | --- | --- | --- |
| `prompt.format` | 整数，只能是 `2` | 契约 | 文件格式版本。缺它整份提示词读不出来，不做降级 |
| `prompt.contract` | 对象，按 `mechanics` / `style` 分 | 契约 | 每份文件承诺的语义标签：`required`（缺了提醒）、`recommended`、`maxChars` |
| `prompt.active` / `prompt.default` | 文件名 | 契约 | 机制说明的现用与出厂副本 |
| `behavior.prompt` | 文件名 | 契约 | 语感提示词（同目录下的 `*.default.md` 是出厂副本） |

文件正文只有两种容器：`<resident>`（每轮投）与 `<ondemand>`（按需取），层内再用语义标签分节（`<platform-shape>`、`<identity-rule>`、`<content-shapes>`、`<rare-shapes>`、`<pacing>` 之类）。**没有一个标签是装饰**：`prompt.contract` 里写的名字由程序逐轮核对，缺了在表单上标出来、可一键插入骨架，语法坏了直接拒绝保存并带行号。平台的身份与称呼不在这里——那来自角色卡（role card），两页都不重复。

### 3.2 触发面（听什么）

字段本身由核心定义，但**能听什么由平台能力与事件决定**：没声明 `at` 就不显示「被 @」，没有拍一拍事件就不显示「被拍」。

> **落地（2026-11-27，P4）**：这一组渲染在「行为表现」页的第一张卡上，存储仍是 `platform.yml` 的 `scheduling.trigger`；调度页不再出触发面。能力门控读 `capabilities`（空清单 = 老档案，一律放行），事件门控读 `events`（没声明就不显示，没有「老档案放行」）。两个引用开关（`delivery.allowQuote`、`delivery.noQuoteInPrivate`）跟着 `quote` 能力出现，归本页「引用」卡。

| 键 | 类型 | 归属 | 出现条件 | qq 默认 |
| --- | --- | --- | --- | --- |
| `trigger.events.private` | boolean | 核心 | 有 direct 会话类型 | 开 |
| `trigger.events.atMention` | boolean | 能力门控 | `capabilities` 含 `at` | 开 |
| `trigger.events.quote` | boolean | 能力门控 | 含 `quote`（能识别别人引用你） | 开 |
| `trigger.events.poke` | boolean | 能力门控 | 平台有拍一拍事件 | 开 |
| `trigger.events.memberJoin` | boolean | 能力门控 | 平台有入群事件 | 关（补回） |
| `trigger.events.nameMention` | boolean | 核心 | — | 开 |
| `trigger.events.question` | boolean | 核心 | — | 开 |
| `trigger.events.keyword` | boolean | 核心 | — | 开 |
| `trigger.events.keywords` | string[] | 平台定义 | 同上 | 4 个（v2 默认 16 个，补回） |
| `trigger.events.speakerIds` | id[] | 平台定义 | — | 空 |
| `trigger.events.anyMessage` | boolean | 核心 | — | 关 |
| `trigger.events.probability` | 0–1 | 核心 | — | 0 |
| `trigger.events.backlog` | boolean | 核心 | 群聊（非 direct） | 开 |
| `trigger.events.silenceEnded` | boolean | 核心 | — | 开 |
| `trigger.aliases` | string[] | 平台定义 | — | 见档案（补回） |

### 3.3 表达与能力（说什么 / 怎么呈现）

| 键 | 类型 | 归属 | 出现条件 | 说明 |
| --- | --- | --- | --- | --- |
| `delivery.allowQuote` | boolean | 能力门控 | 含 `quote` | 发言是否允许带引用；关掉后模型给了 `replyTo` 也会被丢掉 |
| `delivery.noQuoteInPrivate` | boolean | 能力门控 | 含 `quote` | 私聊默认不带引用（一对一没有「在回哪句」的歧义） |
| `send.ack` | string | 契约 | — | 收到确认短句 |
| `send.commands` | boolean | 契约 | — | 是否响应指令 |
| `media.maxBytes / maxPixels / maxCount` | count×3 | 能力门控 | 有媒体段（`image/video/file`） | 媒体限制 |
| `voice.enabled` | boolean | 能力门控 | 含 `voice` | 语音 |
| `capabilities` | string[] | 契约（声明） | — | 平台能力清单，勾选式 |

### 3.4 表情包（QQ 这类平台独有，单独一组）

| 键 | 类型 | 归属 | 出现条件 | 说明 |
| --- | --- | --- | --- | --- |
| `sticker.enabled` | boolean | 能力门控 | 含 `sticker` | 表情包总开关 |
| `sticker.nudgeChance` | probability（0–1） | 能力门控 | 同上 | 每轮按几率多提一句「这一轮可以配一张表情」；1 = 每轮都提，0 = 不提。是否真的发由模型调 `send_sticker` 决定 |
| `sticker.samplePerTurn` | count（0–30） | 能力门控 | 同上 | 表情块里给几张参考名字（只抄名字更容易配上）；0 = 只写协议、不给参考 |
| `sticker.sampleEveryWakes` | count（1–30） | 能力门控 | 同上 | 每几轮换一批参考；到点或收藏条数变了，表情块重新完整出现一次 |

> **落地（2026-11-27，P4b + 表情重做；2026-11-29 参考并进折叠块）**：核心只保留上面四个键，全部要 `sticker` 能力（`FIELD_REQUIRES`）；
> 表情发送没有专属次数上限：和普通消息共用调度段的 `budget.sendPerMinute` / `budget.sendDelayCapMs`；
> 能力清单为空的老档案一律放行，渲染与保存读同一张表，所以「看不到的字段也存不进去」。
> 收藏开关、收藏限速、单张体积是**这个账号的收藏夹规矩**，不进内核——
> 由平台在 `behaviorFields:` 里声明（QQ 的三个：`stickerCollectEnabled`、`stickerCollectPerHour`、
> `stickerMaxBytes`，都写 `group: sticker`），
> 和上面三键显示在同一张「表情包」卡里。
> 发送是动作：模型调 `act`（`op=send_sticker`）单独发一个表情气泡，正文里不写任何标记，见 `docs/spec/STICKER_BEHAVIOR.md`。

### 3.4b 平台自定义字段（`behaviorFields`）

平台可以由自己定义本平台才有的行为字段，内核只做类型校验与表单，不给语义：

```yml
behaviorFields:
  - name: replyStyle        # 存储键：behavior.platform.replyStyle
    group: delivery         # 显示在哪张卡里：delivery / sticker
    label: 回复风格          # 表单标签；缺省用字段名
    type: enum              # boolean / probability / ms / count / bytes / string / stringArray / idArray / enum
    values: [简洁, 详细]     # 仅 enum
    default: 简洁            # 缺省按类型取零值
    requires: { capability: voice }   # 可选：能力 / 事件 / 会话类型门控
```

- 存储位置固定是 `behavior.platform.<name>`，控制台扁平名是 `platform.<name>`。
- 声明写错（名字不合规、类型不认识、`group` 不认识、enum 没给 values、重名）读档案时就报出来，
  并按「这个平台没有自定义字段」继续跑——一处声明错误不清空整个平台的语感配置。
- 字段渲染在 `group` 指定的那张卡里（内置字段之后），**不另开分类**；`requires` 不满足就不出现。

### 3.5 接入与形态（「平台配置」页）

| 键 | 归属 | 说明 |
| --- | --- | --- |
| `account` | 契约（必填） | 账号/实例标识 |
| `transport.wsUrl / httpUrl / accessToken` | 契约 | 连接参数（由适配器定义字段） |
| `conversationTypes` | 契约（必填） | 群 / 私聊 / 频道，映射到内核形状 |
| `segments` | 契约（必填） | 支持的消息段（at/image/...） |
| `tools` | 契约（必填） | 工具清单与默认开关 |

## 4. 渲染规则

1. 调度页：字段集合 = 核心 schema，取值 = 预设/平台覆盖；整页永远渲染。
2. 行为页：字段集合 = 契约固定项（`prompt.format` / `prompt.contract` / 两份提示词文件、`ack/commands`、`capabilities` 声明、接入五项）+ **按平台声明的能力与事件展开**的门控项。
3. 门控项在平台没声明时**不出现**（不显示为"关"），避免让人以为"关掉了"。
4. 平台档案里写了但平台没声明的项（例如没 `sticker` 却写了 `sticker.enabled`）→ 保存时提示「这个平台没有该能力」，不静默保存。
5. 最小平台：调度页全出；行为页出提示词三份 + `ack/commands` + 接入五项，其余等平台声明能力后再出现。

## 5. 预设下拉的判定逻辑

```
当前生效值 == social-v2 的值？ → social-v2
当前生效值 == social-v1 的值？ → social-v1
否则 → 自定义
```

选中预设 → 整张表单按预设填一遍，保存 `preset`；改动任意一项 → `preset: 自定义`。每个字段显示「当前值 / 预设值」差异标记。

## 6. 这次要补的项（汇总）

| 项 | 归页 | 归属 | 性质 |
| --- | --- | --- | --- |
| 注入与上下文九项 | —— | 注入块系统 | 已移交注入块系统统一管理，平台页只读摘要 |
| `budget.sendPerMinute / sendDelayCapMs` | 调度 | 核心 | 在本页「额度」卡调整发送节奏，查看实际减速记录 |
| `delivery.maxMessagesPerReply / longGapProbability` | 调度 | 核心 | 补回 v2 连发节奏（间隔复用 `gapMs`，不设第二套） |
| `pacing.replyDelayMs` | 调度 | 核心 | 从行为段迁入 |
| `presence.runMs / observeMs / quietMs / requestMs` | 调度 | 核心 | 在场窗口四键（`qq_presence`） |
| `turn.deferred.*` | 调度 | 核心 | 已从行为段迁入（P2）：`turn.deferred.{enabled,minQuietMs,maxQuietMs}` |
| `delivery.mode` | 调度 | 核心（需 `send`） | 从行为段迁入 |
| `trigger.events.memberJoin` | 行为 | 能力门控 | 补回 v2 入群问候 |
| `trigger.events.keywords` 默认 16 个 | 行为 | 平台定义 | 补回 v2 词表 |
| `trigger.aliases` | 行为 | 平台定义 | 补回叫法配置 |

## 7. 不在本文范围

- 会话级触发覆盖（v2 的 `qq_set_wake_config` 支持会话级触发器）——已确认删掉，要恢复单独立项。
- 「概览」页的信息排布。
- 真实群 24h 观测。
