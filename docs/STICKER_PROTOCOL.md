# 表情包协议

- 状态：**已实现（2026-11-28，P1–P4）**——`41dd167` 指令语法与表情协议、`54ca26a` 出站接线、`40d9bb9` 邀请制配置与单块提示词、`271e443` 平台声明表情动作。§9 的 A（邀请制）、B（标记语法）、C（收藏动作归属）、D（提示词链路统一）均已落进代码。
- 取代：`docs/STICKER_MODEL.md` 已整篇并入本文档（收藏口径见 §3.4）后删除。
- 参照实现：AstrBot `meme_manager`（`C:\Users\starl\Desktop\1_Tool\AstrBot\AstrBot\data\plugins\meme_manager`）、原 qq-bridge。

## 1. 要解决什么

现状（上一版落地）有三个结构性问题：

1. **发送是专门工具**：模型要先决定「我要发表情」，再挑一个 `intent`，再调 `media:{type:"sticker",intent}`；多一跳，且跳不过去就整条方案失败。
2. **意图匹配会失败**：`resolveStickerIntent` 分数不够就直接报错不发——模型说得偏一点就白说。
3. **随机清单没有意义**：为了「让模型知道有什么」，每次唤醒注入 N 张标签；既然发送改成标记制，清单就不该再占提示词。

参照 AstrBot 的做法：**模型在正文里写标记，系统把标记当请求解析，挑一张最接近的图发出去**（`mixins/event_handlers.py:1083-1084` 解析、`:1304-1341` 落图）。标记即请求，请求不等于送达；挑不到就只发文字。

## 2. AstrBot 如何「确保概率命中时真的会写标记」

不是靠闸门，是靠四层叠加（全部有代码/配置证据）：

| 层 | 做法 | 证据 |
| --- | --- | --- |
| 格式教学 | 系统提示里直接给格式：「从可用列表原样选取分类键，写成 `&&分类键&&`，每个标记独占一行…插件会移除标记」 | `_conf_schema.json:427`（默认 `prompt_head`） |
| 示例 | 两段可选教学示例（图文结合 / 纯文字 / 纯表情三种输出形式） | `_conf_schema.json:463`、`:477` |
| 频率提醒 | 可选的频率段：「参考节奏为每约 4 条助手回复中有 1 条配图…近期连续几条回复都没有配图时，优先配 1 张」 | `_conf_schema.json:449`（默认关闭） |
| 概率默认 100 | `probability_hit()` 在 `>=100` 时直接返回 true、不掷骰 | `utils.py:55-63` |

补充：还有一条「模型没写标记」的补强路径——开启情感辅助模型时，命中概率后会再问一次模型「这条回复该配哪些分类」（`event_handlers.py:1090-1124`），把结果并进 `found_emotions`。这条要多一次模型调用，我们暂不采用（§7 有说明）。

结论：**它的「保证」是提示词工程 + 默认不拦，不是运行时强制**。这也解释了为什么它敢用「标记」这种软协议。

## 3. 协议

### 3.1 标记：通用指令语法

```
[[表情:吃瓜]]
```

- 形状：`[[<名字>:<参数>]]`——双中括号、名字、冒号、单行参数。**这套语法不专属于表情**：凡是「模型在正文里请求系统做一个动作」的需求都用它（将来 `[[引用:123456]]`、`[[语音:在吗]]`、`[[停顿:800]]`）。
- 名字是简短中文词，参数是**意图**（一个词或短句，≤32 字），不要求是分类键。
- 必须独立成行；一条消息里同一名字最多一个；标记从正文里剥掉，不会出现在发出去的消息里。

为什么是 `[[…]]` 而不是别的：

| 候选 | 问题 |
| --- | --- |
| `&&分类&&`（AstrBot） | `&` 在聊天里不罕见；没有命名空间，加第二类指令就得换语法 |
| `[表情]` 单中括号 | 项目里已经是「收到的表情」占位符（`mechanics.md:16`、`PLATFORM_DECOUPLING.md:229`），会撞车 |
| `〔…〕` | 项目里已经是**可见标注**（`mechanics.md:11` 的 `〔跨群〕`、角色文档的 `〔一代〕`/`〔二代〕` 模式标记），模型会把它当正文语义 |
| `{{…}}` | MediaWiki 的 transclusion 形状，离模板/JSON 文本更近，模型容易在解释里顺手写上 |
| `[[…]]` | MediaWiki 的 wikilink 形状（「指向另一件事」）；中文聊天里几乎不出现；天然可加命名空间 |

先例：MediaWiki 用 `[[Page|label]]` 表示「引用另一个对象」（[Help:Transclusion](https://en.wikipedia.org/wiki/Help:Transclusion)）；Markdown 生态的通用指令提案（remark-directive，`::youtube[…]{…}`）也是「一套语法承载任意扩展」的思路（[remark-directive](https://github.com/remarkjs/remark-directive)）。区别是我们只用一个形状、不做块级指令。

解析规则（核心，与平台无关）：

1. 只认独立成行的标记；写进句子中间的（`今天[[表情:无语]]真服了`）不认，原样保留——避免误删正文。
2. 代码块/行内代码里的一律不认（复用快照系统已有的代码块扫描，思路同 AstrBot `context.py`）。
3. 转义：`\[[表情:…]]` 原样保留，去掉反斜杠。
4. 宽松输入：全角冒号 `：`、全角中括号 `［［］］` 也认；名字前后空白忽略。
5. 同名重复：一条消息里同一名字只取第一个，其余剥掉、不报错。
6. 格式不合法（单括号、参数超长、跨行、参数里含 `]]`）：原样保留，不处理。
7. 未知名字（格式合法但未注册）：**整行剥掉**并记账 `result:'unknown_directive'`——既不把 `[[语音:…]]` 这种原始标记漏进聊天，也不报错。

#### 指令注册表（可演进的部分）

```js
// src/markup/directives.mjs：只管语法与注册表
registerDirective('表情', { maxArg: 32, parse: (arg) => ({ intent }) })
parseDirectives(text) -> { text, directives: [{ name, arg, value, raw, known }] }

// src/stickers/protocol.mjs：注册「表情」、把参数变成请求
readStickerRequests(text) -> { text, requests: [{ intent, raw }] }
```

执行（挑图、发图、记账）在 `src/stickers/runtime.mjs`，注册表本身不执行动作。

- 核心只提供注册表与解析器，**不内置任何具体名字**；表情是第一个注册者（`src/stickers/protocol.mjs` 里注册 `表情`）。
- 加新功能 = 加一条注册项，语法与解析器都不动；插件可注册自己的名字，从而替换或扩展默认实现（与 §4 的 provider 接口互补：注册表管「怎么被请求」，provider 管「请求到了怎么实现」）。
- 同名重复注册在启动期报错，不静默覆盖。
- 安全：参数是模型写的，handler 必须自己校验（长度、字符集、白名单），不得直接拼进路径或命令。

### 3.2 请求语义

- 标记 = 请求；**系统不保证一定发**。挑不到合适的就只发文字，模型不会收到错误。
- 每条请求都记台账：`state/stickers.jsonl` → `{at, key, intent, result: 'sent'|'miss'|'quota'|'disabled', entryId?}`。这是唯一的可观测面，不再有「发送失败」这种错误回执。
- 图片**单独一条消息**发在文字之后（QQ 不能图文同气泡）；文字为空时只发表情（等价于 AstrBot 的 image-only reply）。

### 3.3 频率控制

#### AstrBot 的概率到底怎么用（回答「该方面 AstrBot 是怎么做的」）

- 读配置：`generation.emotion.probability`（1–100，默认 100）→ `self.emotions_probability`（`main.py:212-216`）。
- 掷骰位置：**每条回复在 `_resp_impl` 里掷一次**（`event_handlers.py:1088`），结果存进 `event.extra['meme_manager_legacy_probability_hit']`；发送阶段直接复用（`:1309-1314`），注释写明是为了避免「情感模型调用」与「发送」各掷一次导致概率叠加成 p²。
- 判定函数：`probability_hit()`（`utils.py:55-63`）——`<=0` 直接 false，`>=100` 直接 true（**不掷**），中间才 `randint(1,100) <= p`。
- 语义：它**不阻止模型写标记**（标记照样会被剥掉），只决定「已经选中的分类要不要落成图片」；没命中就是纯文字，模型拿不到任何错误。
- 同时它还闸住「情感辅助模型」的调用（`:1090`）。
- 另一条老路径 `_build_emotion_images_for_event` 自己又掷一次（`:586-588`），与新路径不是同一处。

结论：AstrBot 的概率是「发送前的一道软闸」，且默认 100 等于常开；真正的频率控制交给了提示词里的节奏段（`_conf_schema.json:449`，默认关闭）和模型自己的判断。

#### 我们的做法：邀请制（你选的方案 2）

一个可调概率 `sticker.inviteProbability`（0–100，默认 20），每轮开始时掷一次：

| 概率 | 这一轮注入什么 | 标记请求怎么处理 |
| --- | --- | --- |
| `p = 100` | 机制段 + **节奏句（`p = 100` 版）**「想配就配，刚发过就别连着发。」+ 语感两条 | 一律发送 |
| `0 < p < 100`，命中 | 机制段 + **节奏句（邀请版）**「这一轮可以配一张。」+ 语感两条 | 一律发送 |
| `0 < p < 100`，未命中 | **什么都不注入**：机制段、节奏句、语感都不出现 | 正常不会有标记；若模型仍写了，剥掉不发，台账记 `not_invited` |
| `p = 0` | 不注入 | 等同关闭；`sticker.enabled = false` 也可以达到同样效果 |

- 「命中后一律放行」= **没有发送阶段的二次骰子**；`maxPerHour` 仍是硬上限（防刷屏），超了记 `quota`。
- 机制段本身也只在「`p = 100` 或本轮命中」时注入——未命中轮模型根本看不到标记语法，所以「静默丢弃」只在模型凭历史记忆仍写标记时出现，属异常路径，用 `not_invited` 台账观测，不做错误回执。
- 实际发送率 ≈ `p` × 邀请轮里模型真写了标记的比例，不是严格 `p`；要严格放开就把 `p` 调到 100。
- 节奏句与「发」的语感是同一类东西（都是「这一轮什么时候发」），拼成一段注入：节奏句由核心按 `p` 渲染，语感来自平台 `style.md`（§5-B）。
- **收藏不受概率影响**：收的语感（核心块 `core-sticker-collect`）与收藏动作说明（`act` 的动作描述）只要能力在就恒定出现，未命中轮也照样有，否则模型会以为「这轮不能收」（§5-C）。

#### 命中率：给参考名字 + 没配上要说一声

库里的表情通常只有 QQ 给的官方短名（`desc`），没有人工标签；模型看不见词表，只会按自己的说法写标记，而 `resolveStickerIntent` 的相似度门槛又在 0.34，于是「表情少的时候几乎配不上」。三处修法：

- **给参考名字**（`sticker.samplePerTurn`，0–30，默认 8）：只在被邀请那一轮列 `- 库：吃瓜、摸鱼、瞎……`。抽样是「有备注/标签的优先 → 用得少的优先 → 每轮重洗」，并写明「这些是随手抽的；合适就直接写它们的名字，不合适照写自己的意思」，避免模型硬凑。
- **没配上要说一声**：某轮请求 `resolve` 为空时落台账 `miss` 并记下意图；下一次唤醒的表情块顶部提示「上次想配『无语』没配上，库里近似的有：汗、嫌弃脸。」——30 分钟内有效、只提醒一次；有近似候选才列名字，没有就让模型换个更具体的说法。提示只进下一轮唤醒，不塞进当轮对话。
- **补说明的口径**（`isUndescribed`）：官方 `desc` 只算系统短名，不算人工说明；只有 `localNote` 或 `tags` 齐全才认为这条已说明，否则 `describe` 队列永远挑不到人。

`samplePerTurn = 0` 时只写协议、不给参考。

### 3.4 收藏与查看

标记只负责「发」。收藏、看图、写备注仍然是显式动作，但它们**属于平台能力**，不属于核心工具：

- 核心 `act` 不硬编码 `list_stickers` / `get_sticker_image` / `collect_sticker` / `sticker_note` / `set_sticker_remark`；这些 op 由平台的 `stickerProvider.actions()` 声明（`[{ op, flag, label }]`），桥接按声明裁剪 `act` 的 op 列表与 MCP 工具面（`src/mcp-snowluma-safe.js` 注册前查 `stickerOps`）。
- 平台没有声明某个动作时，提示词与工具面都不出现它。
- 收藏不受 `inviteProbability` 影响：`sticker.enabled` 与平台 `sticker` 能力都在场时，未命中轮也保留标题、收藏条数与「收」一行。
- 收藏一次调用就够：`act` 的 `collect_sticker` 支持带 `note` / `tags` / `remark`，`messageId` 可省（缺省收「刚看到的那张」）；同一张重复收藏返回 `duplicate: true`，不占额度。
- 频率护栏由平台档案的 `behavior.platform.stickerCollect*` 声明，桥接只负责执行（先预占、失败回滚）；超限回 429，并在响应里带 `remainingMinute` / `remainingHour`。
- 不做后台自动采集：收藏的触发权留在模型手里，库不会被没人清理的图撑大。

## 4. 核心 / 平台分界

| 层 | 位置 | 职责 |
| --- | --- | --- |
| 指令语法 | `src/markup/directives.mjs`（新） | `[[名字:参数]]` 的注册表与解析器；不内置任何具体名字，表情是第一个注册者 |
| 协议 | `src/stickers/protocol.mjs`（新） | 注册 `表情` 指令；把指令参数变成请求对象；不含任何平台词 |
| 运行时 | `src/stickers/runtime.mjs`（新） | 出站文本 → 解析 → 调 provider → 发图 / 记账；配额检查 |
| 提示词 | `src/runtime/prompt-texts/sticker.md`（新模板，进 `PROMPT_TEXT_IDS`）+ `src/runtime/prompt-texts/notices/*` 现有速记函数 | 一个【表情包】块：发 / 场合 / 收（§5）；工具名与 op 名由动作注册表现算后经变量注入，不含平台名词 |
| 接口 | `src/stickers/provider.mjs`（新） | `StickerProvider` 形状：`available()`、`resolve(intent)`、`send(entry, ctx)`、`actions?()`、`resolveLimits?()` |
| QQ 实现 | `src/user-side/adapters/qq/sticker/index.mjs`（已有目录） | 库、模糊匹配、发送、收藏、限速；`platform.yml` 的 `behaviorFields` 继续放收藏参数 |

约束：

- 核心不得出现 `stickerCollectPerMinute`、`emoji_id`、`margin` 这类平台词；核心只知道「能力 `sticker` 存在 + 有一个 provider」。
- 平台不声明 `sticker` 能力时，整个协议静默关闭（提示词不出现、解析器不启用）。
- 未来插件化：`registerStickerProvider(platformId, provider)` 由适配器在 `index.mjs` 注册；第三方实现只需实现同样接口即可替换（可演进点）。

## 5. 提示词怎么改（这是你要的「具体改成什么样」）

两条硬约束先于文案：

- **一个块、一个标题。** 表情的机制、节奏、语感、收藏全在现有的 `core-stickers` 块里，标题统一成【表情包】；不新开 `core-sticker-markers` / `core-sticker-collect`，也不在 `style.md` 另起一段【表情】。它们都属于同一件事，不另立分类。
- **一条链路。** 文案住在提示词模板 `src/runtime/prompt-texts/sticker.md`，和 `turn.md` / `actions.md` / `outbox.md` 走同一套 `createPromptTexts` 渲染链（启动读一次、变量缺值直接抛、支持 `<!-- if:x -->` 条件段）；工具名一律由动作注册表算出后经变量注入，`library.mjs` 与 `bridge.js` 里不再有手写的表情文案。

### 5.1 模板内容（新增 `src/runtime/prompt-texts/sticker.md`，进 `PROMPT_TEXT_IDS`）

```md
【表情包】收藏里有 {{sticker.total}} 个表情。
<!-- if:sticker.invite -->
- 发：{{sticker.invite}}想配一张时，单独一行写 [[表情:吃瓜]]——括号里换成你想表达的意思（情绪、动作或梗）。系统挑一张最接近的，挑不到就只发文字；一条消息一张、一回合一张，标记本身不会发出去。
- 场合：接梗、自嘲、无语、告别时来一张，对方发了表情可以回一张；严肃话题、连续刷屏、拿表情敷衍时不发。
<!-- /if -->
<!-- if:sticker.sample -->
- 库：{{sticker.sample}}。这些是随手抽的；合适就直接写它们的名字，不合适照写自己的意思。
<!-- /if -->
<!-- if:sticker.collect -->
- 收：看到对味的可以收一张，顺手写个备注，以后好找；一次别收一堆。{{sticker.collect}}
<!-- /if -->
<!-- if:sticker.miss -->
{{sticker.miss}}
<!-- /if -->
```

- 命中轮约 200 字（含 8 个参考名字；模板本体 360 字，`check-prompt-texts` 可查）；未命中轮只剩标题 + 收，约 55 字。
- 标题、机制、场合、收都在一个【表情包】下用 `- ` 行区分，段落形态与【送达方式】【能力边界】这些核心块一致。

### 5.2 变量从哪来

| 变量 | 谁提供 | 内容 |
| --- | --- | --- |
| `sticker.total` | provider `available()` 长度 | 库条数 |
| `sticker.invite` | 核心按 `inviteProbability` 渲染 | 命中：`这一轮可以配一张。`；`p = 100`：`想配就配，刚发过就别连着发。` |
| `sticker.collect` | provider 渲染 | QQ：`收用 act（op=collect_sticker, note:"什么意思", tags:[…]），messageId 可省。` |
| 条件段 `sticker.invite` | 核心：`p = 100` 或本轮命中 | 控制「发」「场合」两行出不出 |
| `sticker.sample` | provider `sample()`，核心按 `samplePerTurn` 取几条 | 参考名字：`吃瓜、摸鱼、笑死` |
| `sticker.miss` | 核心按上一轮的 miss 记录渲染 | `上次想配「无语」没配上，库里近似的有：汗、嫌弃脸。` |
| 条件段 `sticker.sample` | 被邀请 + 库非空 + `samplePerTurn > 0` | 控制「库」这行出不出 |
| 条件段 `sticker.miss` | 上一轮有 miss 记录且未过期 | 控制「上次没配上」那行出不出 |
| 条件段 `sticker.collect` | provider 是否声明了收藏动作 | 控制「收」这行出不出 |

provider 拼工具名时用核心传进来的 `nameOf(group, op)`——就是 `promptVarsV2` 里已有的 `opName()`（`src/bridge.js:16143`，输出 `act（op=collect_sticker）`）。平台自己决定 op 叫什么，核心不写死 `collect_sticker`。

### 5.3 显示条件

| 内容 | 出现 | 不出现 |
| --- | --- | --- |
| 整个块 | `sticker.enabled` + 平台声明 `sticker` 能力 + provider 可用 | 关掉表情 / 平台无能力 / provider 不可用 |
| 发 + 场合 | 额外要求 `p = 100` 或本轮命中邀请 | 未命中 / `p = 0` |
| 库（参考名字） | 发 + 场合的条件，且库非空、`samplePerTurn > 0` | 未命中 / 上限 0 / 库为空 |
| 上次没配上 | 上一轮有 miss 记录（30 分钟内），与本轮是否受邀无关 | 没 miss / 已过 30 分钟 / 已提醒过一次 |
| 收 | 额外要求 provider 声明了收藏动作；**与概率无关** | 平台只读库（没有收藏动作） |

### 5.4 顺带修 `src/tools/actions.mjs` 的工具清单链路

先更正上一条消息里的一处错判：`actionsForPlatform()` **不是**死代码，`src/bridge.js:16131` 的 `promptVarsV2` 每轮都在用它按能力位裁剪；真死的是 `actionSummary()`（`src/tools/actions.mjs:262`，全仓库零调用方）。这留下两个真问题：

1. **模型看不到 op 名。** `act.list` 是手写拼接（`src/bridge.js:16156`：`${action.key}：${action.summary}`），只给组摘要；`act` 的六个 op（`send_poke / list_stickers / get_sticker_image / collect_sticker / sticker_note / set_sticker_remark`）只活在 MCP schema 的 `op` 参数描述里。于是「模型怎么知道用哪个工具」不是表情独有的问题，所有多 op 组都这样。
   修法：`act.list` 改用 `actionSummary()`，并让它在有 `ops` 时追加 op 清单，渲染成

   ```
   act：消息之外的动作：拍一拍、收藏表情、写表情备注、查看收藏。
     · send_poke 拍一拍（群聊要 targetUserId）
     · collect_sticker 把刚看到的表情收进收藏（可带 note/tags，messageId 可省）
     …
   ```

   提示词自己把 op 名说全，不再依赖模型去读 schema。

2. **同一个说法有两份手写串。** `src/user-side/adapters/qq/sticker/library.mjs:350` 与 `src/bridge.js:4966` 各写了一遍 `act（op=collect_sticker, note:"什么意思"）`。修法：provider 统一用 `nameOf()` 拼（见 5.2），这两处随 `buildStickerStrategyHint()` / `stickerBlockPartsV2()` 一起删。

验收：`test-prompt-blocks.mjs` 与 `test-prompt-golden.mjs` 更新后，golden 里 `act` 的清单应出现六行 op；`node scripts\check-prompt-texts.mjs` 通过（新模板的变量必须登记进 `KNOWN_VARIABLES`）。

### 5.5 原有两条语感文案的去向

旧文案（`profiles/platforms/qq/prompts/style.md` 现在的【表情】段）：

```
【表情】
- 一回合最多一张；刚发过就别连着发。对方刚发了表情，可以回一张；想不出贴切的就不发。
- 看到特别对味、想留着以后用的表情，可以收一张。收的时候顺手写个备注，以后才找得到。
```

搬进同一个块，一句不丢：

| 旧句 | 去哪 | 为什么 |
| --- | --- | --- |
| 一回合最多一张 | **发**行（`一条消息一张、一回合一张`） | 数量约束是机制，同时给「一回合只发一张」提供依据 |
| 刚发过就别连着发 | **`sticker.invite`** 的 `p = 100` 版 | `p < 100` 时节奏由概率决定，再写这句会与邀请打架 |
| 对方刚发了表情，可以回一张 | **场合**行（保留） | 社交判断，与概率无关 |
| 想不出贴切的就不发 | **场合**行（「没贴切的就不发」并入） | 抵消邀请的「被要求感」：邀请只是许可 |
| 看到特别对味…可以收一张 | **收**行（「看到对味的可以收一张」） | 保留动机 |
| 收的时候顺手写个备注，以后才找得到 | **收**行（「顺手写个备注，以后好找」）+ provider 行的 op 与参数 | 动机留核心，机制归 provider |

### 5.6 删掉的旧文案

- `src/user-side/adapters/qq/sticker/library.mjs:343-353` 的 `buildStickerStrategyHint()` 整段（时机/频率/发法/系统闸门）。
- `stickerBlockPartsV2()`（`src/bridge.js:4951-4972`）的二次拼装与「还能收 N 张」机会信号。
- `buildStickerContext()` 的清单注入——不再有「随机 N 张」。
- `style.md` 的【表情】段两条（内容已全部并入 5.1）。

## 6. 删掉什么

| 删除项 | 位置 | 理由 |
| --- | --- | --- |
| `media:{type:"sticker", intent}` | `src/bridge.js` `/api/outbox/say` 解析 | 标记取代 |
| `reactions:["sticker:<id>"]` | `src/bridge.js` 发送分支 | 同上 |
| `/api/socialV2/send-sticker` | `src/bridge.js` | 同上 |
| `prepareStickerV2` / `stickerSendGateV2` / `sendStickerV2` 的闸门部分 | `src/bridge.js` | 概率与工具一并退场；发送改由 provider 负责 |
| `sticker.injectCount` | `src/scheduling/config.mjs`、`behavior.mjs`、平台档案、面板 | 不再有随机清单，注入数量无意义 |
| `sticker.sendProbability` | 同上 | 换成 `sticker.inviteProbability`（邀请制，语义变了，不是改名兼容） |
| 随机清单注入 | `stickerBlockPartsV2`、`core-stickers` 块 | 不再需要 |

保留：表情库（`state/stickers.json`）、`resolveStickerIntent`（改成 provider 内部实现，不再对模型报错）、收藏动作、`describe` 管线、平台收藏限速字段。

## 7. 为什么不用 AstrBot 的「情感辅助模型」

它解决的是「模型没写标记、但这一条其实该配图」的漏发。代价是每条命中都要多一次模型调用，且选出的是分类键、需要我们的库有等价分类（我们没有分类）。在标记制下漏发只是少一张图，不影响对话；先不做，留作可选扩展（`sticker.assist = true`）。

## 8. 批次与验收

- **P1 协议与解析**（核心）：`protocol.mjs` + 单测（独立成行、代码块、转义、多标记、超长意图、剥离后文本）；不做任何发送改动。
- **P2 出站接线**：`/api/outbox/say`、`/api/send` 与 forward 分支统一走「解析 → 剥离 → provider.resolve → 发图 + 台账」；删专用发送通道；重启可见。
- **P3 提示词与配置**：新增模板 `sticker.md` 并接进 `core-stickers` 块（一个【表情包】标题；发 / 场合 / 收三段行，条件段见 §5.3）；`act.list` 改走 `actionSummary()` 并列出 op（§5.4）；`behavior.sticker` 收缩为 `enabled` + `inviteProbability` + `maxPerHour`；删 `style.md` 的【表情】段、`buildStickerStrategyHint()`、清单注入；面板与契约同步。
- **P4 平台化收尾**：`act` 的 sticker op 改由 provider 声明；`provider.mjs` 接口文档化；旧文档的收藏口径并进本文档 §3.4。
- **P5 命中率**：`sticker.samplePerTurn` + `provider.sample()` 给参考名字；`miss` 落台账并在下一轮唤醒提醒一次；`isUndescribed` 改成只认 `localNote` / `tags`，让 `describe` 队列重新有活干（§3.3）。

每批单独提交，`node scripts\test-audit.mjs` 全绿（P5 之后 169/169）；真群冒烟待跑：写标记 → 出图；写标记但库里没有 → 只出文字；超上限 → 台账 `quota`。

## 9. 决策记录

- **A. 频率**：**已定**——邀请制（方案 2）。`sticker.inviteProbability`（0–100，默认 20）每轮掷一次：命中 → 注入机制段 + 节奏句（邀请版），该轮标记一律发送；未命中 → 机制段与节奏句都不注入；`p = 100` → 不掷，机制段 + 节奏句（节奏版）常驻，节奏交还模型。`maxPerHour` 仍是硬上限，见 §3.3。
- **B. 标记语法**：**已定** `[[表情:吃瓜]]`。语法是通用的 `[[<名字>:<参数>]]`，靠注册表扩展（`src/markup/directives.mjs`），表情只是第一个注册者；将来引用、语音、停顿等都复用同一形状，见 §3.1。
- **C. 收藏动作**：**已定**留在 `act` 里，但 op 列表由平台的 `stickerProvider.actions()` 声明；核心不硬编码任何 sticker op，平台没声明就不出现。
- **D. 提示词链路**：**已定**表情相关提示词只在 `core-stickers` 一个块里、只用一个【表情包】标题（发 / 场合 / 收三行），文案住模板 `src/runtime/prompt-texts/sticker.md`，工具名与 op 名经 `nameOf()` 从动作注册表现算；不再出现【配图】【收藏】【表情】多个标题，也不再在 `library.mjs` / `bridge.js` 手写串。同时修 `act.list` 看不到 op 名、`actionSummary()` 无调用方两处（§5.4）。
- **E. 命中率**：**已定**——每轮给几条参考名字（`samplePerTurn`，0 = 不给），抽样「有备注/标签优先 → 用得少优先 → 随机」；没配上时下一轮唤醒提醒一次；`isUndescribed` 不再把官方 `desc` 当说明。见 §3.3。
