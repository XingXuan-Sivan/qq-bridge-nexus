# 表情包协议

- 状态：**已实现（2026-11-28，P1–P6）**——`41dd167` 指令语法与表情协议、`54ca26a` 出站接线、`40d9bb9` 配置与单块提示词、`38d452a` 平台声明表情动作、`7b87755` 命中率闭环、最新一批「许可常驻 + 提醒制 + 稳定折叠」把 §9 的 A–F 全部落进代码。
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
- 写在哪都认（句子中间也算）；一条消息里同一名字最多一个；标记从正文里剥掉，不会出现在发出去的消息里。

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

1. 标记写在句子中间也认：`今天[[表情:无语]]真服了` 会变成「今天真服了」加一次请求；整行只有标记时，连这一行一起去掉。
2. 代码块/行内代码里的一律不认（复用快照系统已有的代码块扫描，思路同 AstrBot `context.py`）。
3. 转义：`\[[表情:…]]` 原样保留，去掉反斜杠。
4. 宽松输入：全角冒号 `：`、全角中括号 `［［］］` 也认；名字前后空白忽略。
5. 同名重复：一条消息里同一名字只取第一个，其余剥掉、不报错。
6. 格式不合法（单括号、参数超长、跨行、参数里含 `]]`）：原样保留，不处理。
7. 未知名字（格式合法但未注册）：**只摘掉标记本身**并记账 `result:'unknown_directive'`——既不把 `[[语音:…]]` 这种原始标记漏进聊天，也不报错。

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
- 每条请求都记台账：`state/stickers.jsonl` → `{at, key, intent, result: 'sent'|'miss'|'disabled'|'failed'|'repeated', entryId?}`。这是唯一的可观测面，不再有「发送失败」这种错误回执。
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

#### 我们的做法：许可常驻，概率只控制「提不提醒」

邀请制有一个盲点：它把「能不能发」和「提不提醒」绑在一起，于是模型自己想发、或用户明确要求发表情时，标记写出来也会被丢掉（台账 `not_invited`），而且模型拿不到任何反馈。现在把两件事拆开：

- **许可常驻。** `sticker.enabled` 与平台 `sticker` 能力都在场时，机制行（发 / 收）每轮都在；模型任何时候写 `[[表情:意思]]` 都照发，只受库匹配约束（发送额度与普通消息共用调度段的 `budget.send*`），发送前没有骰子。
- **提醒按几率。** `sticker.nudgeChance`（0–1，默认 0.2）每轮掷一次，命中才多一行「- 提醒：这一轮可以配一张表情，比如 [[表情:吃瓜]]。」（例子取自当轮参考名单，没有名单时退回「写法见上」）；`p = 1` 时每轮都提；`p = 0` 不提。它只决定「这一轮要不要多提一句」，发不发由模型写不写标记决定；语法在稳定段里讲，提醒只负责把话头递到嘴边。
- **提醒只说「可以说」，不说「能不能做」。** 被用户点名要图时，有没有提醒都照发。

| 几率 | 这一轮多什么 | 标记请求怎么处理 |
| --- | --- | --- |
| `p = 1` | 提醒行每轮都在（`这一轮可以配一张表情，比如 [[表情:吃瓜]]。`） | 照发 |
| `0 < p < 1`，命中 | 提醒行（同上） | 照发 |
| `0 < p < 1`，未命中 | 只有机制行与参考名单 | 照发 |
| `p = 0` | 只有机制行与参考名单 | 照发 |

- 真正防刷屏的是调度段的发送额度、每回合一张的协议与平台语感（`style.md`），不是概率。
- 收藏不受概率影响（§3.4）。

### 3.4 收藏与查看

标记只负责「发」。收藏、看图、写备注仍然是显式动作，但它们**属于平台能力**，不属于核心工具：

- 核心 `act` 不硬编码 `list_stickers` / `get_sticker_image` / `collect_sticker` / `sticker_note` / `set_sticker_remark`；这些 op 由平台的 `stickerProvider.actions()` 声明（`[{ op, flag, label }]`），桥接按声明裁剪 `act` 的 op 列表与 MCP 工具面（`src/mcp-snowluma-safe.js` 注册前查 `stickerOps`）。
- 平台没有声明某个动作时，提示词与工具面都不出现它。
- 收藏不受 `nudgeChance` 影响：`sticker.enabled` 与平台 `sticker` 能力都在场时，未命中轮也保留标题、收藏条数与「收」一行。
- 收藏一次调用就够：`act` 的 `collect_sticker` 支持带 `note` / `tags` / `remark`，`messageId` 可省（缺省收「刚看到的那张」）；同一张重复收藏返回 `duplicate: true`，不占额度。
- 频率护栏由平台档案的 `behavior.platform.stickerCollect*` 声明（QQ 只有每小时一档），桥接只负责执行（先预占、失败回滚）；超限回 429，并在响应里带 `remainingHour`。
- 不做后台自动采集：收藏的触发权留在模型手里，库不会被没人清理的图撑大。

## 4. 核心 / 平台分界

| 层 | 位置 | 职责 |
| --- | --- | --- |
| 指令语法 | `src/markup/directives.mjs`（新） | `[[名字:参数]]` 的注册表与解析器；不内置任何具体名字，表情是第一个注册者 |
| 协议 | `src/stickers/protocol.mjs`（新） | 注册 `表情` 指令；把指令参数变成请求对象；不含任何平台词 |
| 运行时 | `src/stickers/runtime.mjs`（新） | 出站文本 → 解析 → 调 provider → 发图 / 记账；配额检查 |
| 提示词 | `src/runtime/prompt-texts/sticker.md`（稳定机制）+ `sticker-live.md`（每轮会变的动态行），都进 `PROMPT_TEXT_IDS`；折叠引用行在 `notices/identity.mjs` | 一个【表情包】块：稳定部分（发 / 收）按台账折叠成一行引用；参考名单、提醒、上次没配上作为动态行每轮都带（§5）。工具名与 op 名由动作注册表现算后经变量注入，不含平台名词 |
| 接口 | `src/stickers/provider.mjs`（新） | `StickerProvider` 形状：`available()`、`resolve(intent)`、`send(entry, ctx)`、`actions?()`、`resolveLimits?()` |
| QQ 实现 | `src/user-side/adapters/qq/sticker/index.mjs`（已有目录） | 库、模糊匹配、发送、收藏、限速；`platform.yml` 的 `behaviorFields` 继续放收藏参数 |

约束：

- 核心不得出现 `stickerCollectPerHour`、`emoji_id`、`margin` 这类平台词；核心只知道「能力 `sticker` 存在 + 有一个 provider」。
- 平台不声明 `sticker` 能力时，整个协议静默关闭（提示词不出现、解析器不启用）。
- 未来插件化：`registerStickerProvider(platformId, provider)` 由适配器在 `index.mjs` 注册；第三方实现只需实现同样接口即可替换（可演进点）。

## 5. 提示词怎么改

三条硬约束先于文案：

- **一个块、一个标题。** 表情的机制、提醒、参考、收藏全在现有的 `core-stickers` 块里，标题唯一【表情包】；不新开 `core-sticker-markers` / `core-sticker-collect`。
- **一条链路。** 文案住模板：稳定机制在 `src/runtime/prompt-texts/sticker.md`，每轮会变的行在 `sticker-live.md`，都走 `createPromptTexts`（启动读一次、变量缺值抛错、支持 `<!-- if:x -->` 条件段）；工具名由动作注册表算出后经变量注入。
- **机制在核心，语感在平台。** 「怎么发、怎么收、条数上限」是机制，住核心模板；「什么时候值得发、什么时候该收」是语感，住平台 `profiles/platforms/qq/style.md` 的【表情包】节。两者不混写。

### 5.1 稳定机制（`sticker.md`）

```md
【表情包】收藏里有 {{sticker.total}} 个表情。
<!-- if:sticker.collect -->
- 收：{{sticker.collect}}
<!-- /if -->
- 发：想配一张时，在正文里写 [[表情:吃瓜]]——括号里换成你想表达的意思（情绪、动作或梗）。系统挑一张最接近的，挑不到就只发文字；一条消息一张、一回合一张，标记本身不会发出去。
<!-- if:sticker.sample -->
- 可用表情：{{sticker.sample}}。它们是从表情库随机抽的，合适就直接使用，不合适可写自己的意思。
<!-- /if -->
```

- 标题、收、发、可用表情都在一个【表情包】下用 `- ` 行区分，段落形态与【送达方式】【能力边界】这些核心块一致；顺序固定为标题 → 收 → 发 → 可用表情。
- 「收」是机制：教模型用什么动作收、参数长什么样；「什么时候值得收」的语感在 `style.md`（§5.6）。
- 参考名单也放在稳定段里：它跟着折叠一起省，`sampleEveryWakes` 到点或库变了才换一批、整块重给一次（§5.3）。

### 5.2 动态行（`sticker-live.md`）

```md
<!-- if:sticker.nudge -->
- 提醒：{{sticker.nudge}}
<!-- /if -->
<!-- if:sticker.miss -->
{{sticker.miss}}
<!-- /if -->
```

- 这两段每轮都可能变：提醒掷骰、miss 有时效。它们**不进折叠指纹**。
- 参考名单已经并进稳定段（§5.1）：名单变一批就整块重给，不再每轮跟在引用行后面重新列一遍。

### 5.3 折叠：稳定部分只留一行引用

`src/prompt-blocks.js` 的台账按块收录指纹（sha256 前 16 位）。表情块的判定对象是**稳定文本**（§5.1），动态行不参与：

| 情况 | 这一轮渲染什么 |
| --- | --- |
| 首次 / 指纹变了（含换批参考、收藏条数变了）/ 超过 30 轮或 12 小时 | `sticker.md` 全文 + 动态行 |
| 指纹没变 | `【表情包】和上次一样，没有变化（写 [[表情:意思]] 就能配图）。` + 动态行 |
| 块被预算压掉 | 只有 `BLOCK_REFS.sticker` 一行引用，动态行也不带 |

判定在 `src/bridge.js`：`planFor('sticker', stickerStableTextV2(key))` → `blockPlan.sticker`；渲染由 `stickerBlockRenderedV2(key, plan)` 负责（`plan.delivery === 'ref'` 换引用行），动态行始终拼在最后。

参考名单的滚动：`stickerSampleV2(key)` 把这一批存在 `state.stickerSample`（`{ wake, limit, total, values }`），`wakePromptCtx` 每轮把 `state.stickerWakes` 加一。缓存命中条件是「条数没变、上限没变、还没到 `sampleEveryWakes` 轮」；一旦重抽，稳定文本变了指纹，表情块就重新完整出现一次，下一轮再回到一行引用。

表情块声明的是 `profiles: ['wake', 'continuity']`：段内续谈也是新回合，表情块与提醒行照样出现，只是沿用唤醒那一刻的折叠判定（续期不推进强刷计数）。续期正文本身是 `core-continuity` 块，两个档案共用 `renderProfileSync` 这一条渲染链路。

### 5.4 变量从哪来

| 变量 | 谁提供 | 内容 |
| --- | --- | --- |
| `sticker.total` | provider `available()` 长度 | 库条数 |
| `sticker.collect` | provider `collectHint({ opName })` | QQ：`用 act（op=collect_sticker） 收进收藏（note:"什么意思", tags:[…]），messageId 可省。` |
| `sticker.sample` | provider `sample({ limit })` | 参考名字：`吃瓜、摸鱼、笑死`；同一批里稳定，`sampleEveryWakes` 轮后重抽 |
| `sticker.nudge` | 核心按 `nudgeChance` 渲染 | `这一轮可以配一张表情，比如 [[表情:吃瓜]]。`（例子取当轮参考名单；没有名单时 `这一轮可以配一张表情，写法见上。`） |
| `sticker.miss` | 核心按上一轮的 miss 记录渲染 | `上次想配「无语」没配上，库里近似的有：汗、嫌弃脸。` |

provider 拼工具名时用核心传进来的 `opName()`（`src/bridge.js` 的 `actionNamers().opName`，输出 `act（op=collect_sticker）`）。平台自己决定 op 叫什么，核心不写死 `collect_sticker`。

### 5.5 显示条件

| 内容 | 出现 | 不出现 |
| --- | --- | --- |
| 整个块 | `sticker.enabled` + 平台声明 `sticker` 能力 + provider 可用 + 库非空 | 关掉表情 / 平台无能力 / provider 不可用 / 库为空 |
| 发行 | 同上（常驻） | 同上 |
| 收行 | provider 声明了收藏动作 | 平台只读库（没有收藏动作） |
| 可用表情行 | 库非空且 `samplePerTurn > 0` | 上限 0 / 库为空 |
| 换批时机 | `sampleEveryWakes` 轮到了，或收藏条数变了 | 没到点、库也没变（沿用上一批） |
| 提醒行 | `nudgeChance` 命中或为 1 | 未命中 / `p = 0` |
| 上次没配上 | 上一轮有 miss 记录（30 分钟内），只提一次 | 没 miss / 过期 / 已提过 |

### 5.6 语感在平台：`style.md` 的【表情包】节

从原 bridge（`qq-bridge-main/dsh/agent-presets/qq-chat-v2/agent.cordis.yml:55-60`）抄回，抽掉工具名，落进 `profiles/platforms/qq/style.md`（`style.default.md` 同）：接梗/吐槽/赞同/自嘲/安慰/无语/告别都可以来一张、对不上语境用文字接；别人用表情回你或明显冲你发时大概率回一张、可只发表情不配字；斗图一般两三回合就收、对方停你也停；普通闲聊大约三五轮一张、别每条都只发表情、别一轮连发多张；严肃/正式/敏感别硬塞；看到特别对味想留着的收一张。

边界：**「收」的动作与参数是机制（核心块），「什么时候值得收」是语感（`style.md`）**。同理，「发」的语法与条数上限是机制，「什么场合发、多久发一次」是语感。

### 5.7 旧文案的去向

P3 删掉的 `style.md`【表情】两条并回语感节；原核心块里的「场合」行撤销（它属于语感），改由 `style.md` 描述。机制句的对应关系：

| 旧句 | 现在在哪 |
| --- | --- |
| 一回合最多一张 | 发行（`一条消息一张、一回合一张`） |
| 刚发过就别连着发 | 提醒行 `p = 100` 版 |
| 对方刚发了表情，可以回一张 | `style.md`【表情包】 |
| 想不出贴切的就不发 | `style.md`【表情包】 |
| 看到特别对味…收一张 | `style.md`【表情包】 |
| 收的时候顺手写个备注 | `style.md`【表情包】 + provider 的 `collectHint` 参数 |

### 5.8 删掉的旧实现

- `library.mjs` 的 `buildStickerStrategyHint()` 与 `buildStickerContext()`（P3/P5 已删）。
- `stickerBlockPartsV2()` 的二次拼装与「还能收 N 张」机会信号。
- `style.md` 里 P3 留下的「场合」并入核心的那段（已撤销）。
- `stickerInviteV2` / `STICKER_RESULT.notInvited`（邀请制退场）。

## 6. 删掉什么

| 删除项 | 位置 | 理由 |
| --- | --- | --- |
| `media:{type:"sticker", intent}` | `src/bridge.js` `/api/outbox/say` 解析 | 标记取代 |
| `reactions:["sticker:<id>"]` | `src/bridge.js` 发送分支 | 同上 |
| `/api/socialV2/send-sticker` | `src/bridge.js` | 同上 |
| `prepareStickerV2` / `stickerSendGateV2` / `sendStickerV2` 的闸门部分 | `src/bridge.js` | 概率与工具一并退场；发送改由 provider 负责 |
| `sticker.injectCount` | `src/scheduling/config.mjs`、`behavior.mjs`、平台档案、面板 | 不再有随机清单，注入数量无意义 |
| `sticker.sendProbability` | 同上 | 换成 `sticker.nudgeChance`（0–1，许可常驻 + 提醒制，语义变了，不是改名兼容；中间那版邀请制已退场） |
| 随机清单注入 | `stickerBlockPartsV2`、`core-stickers` 块 | 不再需要 |

保留：表情库（`state/stickers.json`）、`resolveStickerIntent`（改成 provider 内部实现，不再对模型报错）、收藏动作、`describe` 管线、平台收藏限速字段。

## 7. 为什么不用 AstrBot 的「情感辅助模型」

它解决的是「模型没写标记、但这一条其实该配图」的漏发。代价是每条命中都要多一次模型调用，且选出的是分类键、需要我们的库有等价分类（我们没有分类）。在标记制下漏发只是少一张图，不影响对话；先不做，留作可选扩展（`sticker.assist = true`）。

## 8. 批次与验收

- **P1 协议与解析**（核心）：`protocol.mjs` + 单测（句子里也认、代码块、转义、多标记、超长意图、剥离后文本）；不做任何发送改动。
- **P2 出站接线**：`/api/outbox/say`、`/api/send` 与 forward 分支统一走「解析 → 剥离 → provider.resolve → 发图 + 台账」；删专用发送通道；重启可见。
- **P3 提示词与配置**：新增模板 `sticker.md` 并接进 `core-stickers` 块（一个【表情包】标题）；`act.list` 改走 `actionSummary()` 并列出 op；`behavior.sticker` 收缩为 `enabled` + 提醒概率 + 参考条数；删 `buildStickerStrategyHint()`、清单注入；面板与契约同步。
- **P4 平台化收尾**：`act` 的 sticker op 改由 provider 声明；`provider.mjs` 接口文档化；旧文档的收藏口径并进本文档 §3.4。
- **P5 命中率**：`sticker.samplePerTurn` + `provider.sample()` 给参考名字；`miss` 落台账并在下一轮唤醒提醒一次；`isUndescribed` 改成只认 `localNote` / `tags`，让 `describe` 队列重新有活干（§3.3）。
- **P6 许可常驻与折叠**：`inviteProbability` → `nudgeChance`（只控制提醒，标记一律发）、删 `not_invited`；块拆成稳定 `sticker.md` + 动态 `sticker-live.md`，稳定部分按 `prompt-blocks` 台账折叠成一行引用；语感回到平台 `style.md` 的【表情包】节（§5）。
- **P7 次数上限收口**：删发送侧 `sticker.maxPerHour`（与调度段的全局发送额度重复）与收藏侧的每分钟档（与每小时档重复），收藏只留每小时一档；台账 `quota` 结果码退场。
- **P8 参考名单并进折叠块**：参考名字从动态行挪进稳定段（跟着折叠省），按 `sampleEveryWakes`（默认 4）换批、收藏条数变了立刻重抽；换批或库变会让稳定文本换指纹，表情块重新完整出现一次（§5.1–§5.3）。

每批单独提交，`node scripts\test-audit.mjs` 全绿（P5 之后 169/169）；真群冒烟待跑：写标记 → 出图；写标记但库里没有 → 只出文字。

## 9. 决策记录

- **A. 频率**：**已定**——许可常驻 + 提醒制。`sticker.nudgeChance`（0–1，默认 0.2）只控制「这一轮要不要主动提一句」；模型写出的标记一律发送（发送额度沿用调度段的全局限额）。盲点：邀请制会在用户点名要表情时静默丢标记，已改，见 §3.3。
- **B. 标记语法**：**已定** `[[表情:吃瓜]]`。语法是通用的 `[[<名字>:<参数>]]`，靠注册表扩展（`src/markup/directives.mjs`），表情只是第一个注册者；将来引用、语音、停顿等都复用同一形状，见 §3.1。
- **C. 收藏动作**：**已定**留在 `act` 里，但 op 列表由平台的 `stickerProvider.actions()` 声明；核心不硬编码任何 sticker op，平台没声明就不出现。
- **D. 提示词链路**：**已定**表情相关提示词只在 `core-stickers` 一个块里、只用一个【表情包】标题；稳定机制住 `sticker.md`、动态行住 `sticker-live.md`，工具名与 op 名经 `actionNamers().opName()` 现算。同时修 `act.list` 看不到 op 名、`actionSummary()` 无调用方两处。
- **E. 命中率**：**已定**——每轮给几条参考名字（`samplePerTurn`，0 = 不给），抽样「有备注/标签优先 → 用得少优先 → 随机」；名单每 `sampleEveryWakes` 轮换一批（1–30，默认 4）；没配上时下一轮唤醒提醒一次；`isUndescribed` 不再把官方 `desc` 当说明。见 §3.3。
- **F. 折叠与分层**：**已定**——稳定部分（含参考名单）折叠、动态行（提醒 / miss）尾随；换批或收藏变化时稳定文本换指纹、整块重给一次；语感归平台 `style.md`，机制归核心模板；收藏的动作属机制、时机属语感。
- **G. 标记位置与说明顺序**：**已定**——标记写在句子中间也认（线上抓到 4 次「文字 + 标记」同写被当正文原样发出，见 §3.1 规则 1）；说明顺序固定为标题 → 收 → 发 → 可用表情；提醒行带一个当轮参考名当例子（`这一轮可以配一张表情，比如 [[表情:吃瓜]]。`），没有名单时退回「写法见上」。
