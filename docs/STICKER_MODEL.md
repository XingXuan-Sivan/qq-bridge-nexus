# 表情包：索引式注入、意图式发送，收藏由模型发起但要够得着

- 状态：**已落地（2026-11-27）**；**发送与注入两节已被 [`STICKER_PROTOCOL.md`](STICKER_PROTOCOL.md) 取代**（收藏侧仍按本文执行）。实现：`src/user-side/sticker.mjs`（中立门面）、`src/user-side/adapters/qq/sticker/`（库、说明生成、策略文案），核心只留三键与两个闸门。影响面：`behavior.sticker.*`、`core-stickers` 注入块、`say` 工具面、`act` 的收藏动作、QQ 适配器的表情库。
- 一句话：**表情是 QQ 的平台能力，不是内核机制**。内核只留四样东西——能力门控、一个资源块插槽、意图式发送字段、一个 provider 接口；库、收藏、备注、限速、选图全归平台适配器。
- 两条边界（本轮定的）：
  1. **收藏由模型自己决定，不交给调度**：表情库是有限的，收藏也不是每轮都该发生的行为。内核要做的是让「看到 → 想收 → 收得动」这条链短到模型愿意走，而不是替它决定。
  2. **发送有概率闸门**：每轮掷一次，掷不中就这一轮不发；让人能按「这个号多爱发表情」调一个数。

---

## 1. 结论

| 现在 | 改成 | 为什么 |
| --- | --- | --- |
| 两个开关 `includeInPrompt` / `injectList` 做 AND，且「怎么发」的说明绑在清单上 | 一个数 `injectCount`（默认 8，0 = 不注入）；「怎么发」只要 `enabled` 就带上 | 现在 QQ 是 `includeInPrompt: true` + `injectList: false` ⇒ 整块为空、连说明都没有，表情等于没接上 |
| `maxListCount: 100` 像个「全量注入」开关 | 删掉 | 没有「全量」这回事；100 张即使只是想截断也会诱导人去开 |
| 模型记 id，用 `reactions: ["sticker:<id>"]` 发 | 模型说意思：`media: { type: "sticker", intent: "吃瓜" }`，平台侧选图 | 模型记不住 60 个 id，也不会去 `list_stickers`（历史 3 次、0 次发送） |
| 发不发全看模型心情，没有速率概念 | 加 `sticker.sendProbability`：每轮掷一次，掷不中这一轮就不发 | 「这个号多爱发表情」是一个可调的旋钮，不该靠提示词祈祷 |
| 收藏靠模型自觉，且要它自己找 `messageId` | **仍由模型决定**，但把摩擦降到一步：入站时给「这张可以收」的机会信号，收的时候不用报 id，收完给回执 | `collect_sticker` 历史 0 次：不是它不想收，是「发现 → 找 id → 写备注」三步都太重 |
| `sticker-lib.js`（390 行）等在核心里 | 迁到 `src/user-side/adapters/qq/sticker/` | 换平台时这些概念应当跟着 QQ 一起消失 |

---

## 2. 现状与问题

### 2.1 注入

```js
// src/bridge.js:4884
const list = sticker.enabled && sticker.includeInPrompt && sticker.injectList !== false
  && platformCapabilityV2('sticker')
  ? buildStickerContext(stickerEntries, { max: sticker.promptMaxStickers })
  : '';
return list ? `${buildStickerStrategyHint()}\n${list}` : '';
```

`includeInPrompt` 与 `injectList` 是**同义重复**（`src/session/behavior.mjs:448-462` 的字段标签分别是「把表情清单放进提示词」「随机给几张表情清单」），却做成 AND。QQ 当前 `injectList: false`，于是：

- `state/prompt-budget.jsonl` 最近每次唤醒都是 `{"id":"core-stickers","status":"empty","mode":"omit","chars":0}`；
- 主体不知道库里有 60 张表情，也不会知道有 `list_stickers` 这个动作。

### 2.2 发送

| 事实 | 坐标 |
| --- | --- |
| 发送只认 `reactions: ["sticker:<id>"]`，`say.media` 只收 `path`/`url` | `src/bridge.js:9762`、`src/bridge.js:3032` `sendStickerV2()` |
| 直发路由 `/api/socialV2/send-sticker` 存在，但**没有注册成模型工具** | `src/bridge.js:10435`；`src/tools/actions.mjs:111-122` 里没有 `send_sticker` |
| 模型侧只有 `list_stickers` 能拿到 id | `src/tools/actions.mjs` |
| 历史用量：`list_stickers` 3 次、表情发送 0 次 | `state/tool-calls.jsonl` |
| 库里 60 条全有 QQ 自带 `desc`，`localNote` 60 条全空，7 条 `useCount>0` | `state/stickers.json` |

结论：链路是通的，**入口对模型不可见**。让模型先查再发，等于要求它记住 60 个数字 id。

### 2.3 收藏

| 事实 | 坐标 |
| --- | --- |
| `act(op=collect_sticker)` 需要模型自己指定 `messageId` + 备注 | `src/tools/actions.mjs` |
| 提示词只有「看到特别对味的可以收一张」，没有默认动作 | `profiles/platforms/qq/style.md:43-45` |
| 收藏只有「模型调 `collect_sticker`」一条路，没有自动路径 | `src/bridge.js:10486-10508`、`src/user-side/adapters/qq/sticker-collect.js` |
| 限速（每分钟/每小时/备注字数）挂在路由上，模型看不到剩余额度 | `src/bridge.js:10495-10496` |
| 历史 `collect_sticker` / `sticker_note` 调用均为 0 | `state/tool-calls.jsonl` |

结论：收藏被设计成「模型主动发起的动作」，而它没有机会信号、没有低摩擦入口、也没有回执。**这不是提示词措辞问题，是这条链路的距离太长。**

### 2.4 分层

核心里躺着这些 QQ 概念：

- `src/sticker-lib.js`（390 行：库合并、备注、意图匹配、策略文案）；
- `src/sticker-describe.js`（看图描述）；
- `behavior.sticker.*` 十个字段（含 QQ 收藏限速）；
- `core-stickers` 注入块（`src/bridge.js:2372`）；
- `act` 的五个 sticker op（`src/tools/actions.mjs`）；
- `/api/socialV2/send-sticker` 路由。

真正住在平台侧的只有 `src/user-side/adapters/qq/sticker-collect.js`（网关差异：SnowLuma 收 base64、NapCat 要本地路径 + MD5 回查）。

---

## 3. 目标设计

### 3.1 配置面：核心三个键，平台自己的字段另算

| 键 | 类型 | 含义 | 默认 |
| --- | --- | --- | --- |
| `sticker.enabled` | boolean | 允许在这个平台发表情（平台没声明 `sticker` 能力时整组不出现） | 关（QQ 现有档案写开） |
| `sticker.injectCount` | count 0–30 | 每次唤醒随机注入几张；0 = 整块不出现 | 8 |
| `sticker.sendProbability` | probability 0–1 | 每轮掷一次：掷中才允许这一轮发表情；0 = 只收不发 | 0.5 |

- 删：`maxListCount`、`includeInPrompt`、`promptMaxStickers`。不保留旧键兼容（开发期，旧键从概念上不存在）。
- **概率闸门是「每轮一次」不是「每条一次」**：掷中的那一刻记进回合状态（`turn.stickerAllowed`），同一轮里连发两条不会被第二次掷骰掐掉；没掷中就整轮不发，模型提交时才收到 `quote`/`sticker` 级别的回执说明。这样「多爱发表情」是统计上可调的，而单轮内不会忽冷忽热。
- 收藏相关的四个数（`collectEnabled`、`collectMaxPerMinute`、`collectMaxPerHour`、`collectMaxRemarkChars`）**从核心行为段移出**，改成 QQ 平台档案里的字段，用 P4b 已落地的 `behaviorFields:` 声明，并指定 `group: sticker` 以便和三个核心键显示在同一张「表情包」卡里：

```yaml
behaviorFields:
  - name: collectEnabled
    label: 允许收藏别人的表情
    type: boolean
    default: true
  - name: collectMaxPerMinute
    label: 每分钟最多收藏几张
    type: count
    default: 4
```

- 注意措辞：这四个数**只是一层护栏**（防止模型一时兴起刷收藏），不是「什么时候收」的调度。收不收仍然由模型决定。
- 这样内核的 `behavior` 段不再出现「每分钟收藏几张」这种只有 QQ 有意义的旋钮。

### 3.2 注入：随机 N 张 + 一句怎么发

- `sticker.enabled && library.size > 0` 时给「怎么发」的一句话（**与 N 无关**）；`injectCount > 0` 时再附 N 张清单。
- 清单沿用现有取法：有备注的优先，随机抽，不按使用次数排序（`src/sticker-lib.js:238`）。
- 块头明确标成「资料不是指令」（现有安全框定保留，见 `buildStickerContext` 的注释）。
- 总字符上限仍由 `prompt-budget` 记账，超出按现有淘汰规则让位。

发送说明从 `buildStickerStrategyHint()` 的六条压到两条（见 §3.3），不再复述「不要刷屏」这类本该由 `style.md` 管的话。

### 3.3 发送：模型表达意图，平台选图

| 层 | 责任 |
| --- | --- |
| 内核 | 提供 `media: { type: "sticker", intent: "<意思>" }` 这一个字段；把 `intent` 原样交给平台的 `stickerProvider.pick(intent)` |
| 平台（QQ） | `resolveStickerIntent()` 打分选图（完全相等 1 / 互相包含 0.9 / 二元组 Dice ≥0.34，tags +0.2，按 `score × (1/(1+useCount))^0.25` 抽签）；命中就发，**命中不上就明确报错、不发** |
| 模型 | 只说意思；想引用/点名时照常用 `replyTo` / `mention` |

- `reactions: ["sticker:<id>"]` 这个写法**保留**，作为「我确切知道是哪张」的低层通道（调试、复读机式重复），但不写进默认提示。
- `act(op=list_stickers)` / `get_sticker_image` 保留为主动浏览与看图，不进默认提示。
- 一条消息只能是一张表情、不能图文同气泡（现有约束不变）。
- 错误回执要写清「没找到意思对得上的表情」，让模型自己决定换说法还是不发。

**概率闸门（`sticker.sendProbability`）**

| 问题 | 决定 |
| --- | --- |
| 掷在哪一层 | 内核。发送入口按「本轮是否允许」判一次，模型与平台都不掷 |
| 掷几次 | **每轮一次**。掷中就把 `allowed=true` 记进回合状态（`turn.stickerAllowed`），这一轮里连发两条不会被第二次掷骰掐掉；掷不中整轮不发 |
| 掷不中怎么表现 | 表情段被丢弃，`say` 回执里带 `sticker: 'probability'`，模型当轮就看到「这轮不发」，不会反复重试 |
| 与「一回合最多一张」的关系 | 概率只管「这一轮要不要用表情」，张数仍由 `style.md` 的「一回合最多一张」约束，两者不叠加成乘法 |
| 0 与 1 | `0` = 只收不发；`1` = 只要模型想发就允许（仍有能力门控与体积/去重检查） |

这样「这个号多爱发表情」是一个统计上可调的旋钮，而不是靠提示词祈祷。代价是单轮内不可控：掷中就可能用，掷不中再贴切也不能用——这是有意的，避免「每句话都在掷骰」。

### 3.4 收藏：模型发起，把三步压成一步

收藏仍然由模型决定（表情库有限，收藏也不是每轮都该发生）。问题从来不是「它该不该决定」，而是**决定之后的动作太重**：发现 → 找 `messageId` → 写备注。历史 `collect_sticker` 0 次，就是这三步一起劝退的结果。

| 环节 | 现在 | 改成 |
| --- | --- | --- |
| 机会信号 | 入站只显示 `[表情]`，模型不知道能不能收 | 资源块里带一句「这轮看到的表情可以收（`act collect_sticker`）」；只在 `collectEnabled` 且未超限速时出现 |
| 指定对象 | 必须报 `messageId`/`seq` | `messageId` 变成可选：不给就取**本轮窗口里最近的一张**表情/图片（「刚才那张」）；也接受引用消息里的那张 |
| 回执 | 只有 `{emojiId, entry, remark}`，模型看不出成功与否 | 统一回 `{collected, emojiId, duplicate, remainingThisMinute}`；重复收藏返回 `duplicate: true` 而不是报错 |
| 备注 | 另调一次 `sticker_note` | `collect_sticker` 支持直接带 `note`/`tags`，一次调用完成「收 + 记」；不带也可以，之后再补 |
| 频率 | 无限速（限速挂在路由上，模型不知道） | 限速值随机会信号一起告诉模型（「这分钟还能收 2 张」），让它自己节省 |

- **不做后台自动采集**：AstrBot 的 `auto_collect` 是「按采样概率把看到的图自动进待审队列」，那套适合有 WebUI 的产品；我们没有审核界面，自动收进来的东西没人清理，还会把库撑大。收藏的触发权留在模型手里。
- 但要修一个真问题：`state/stickers.json` 里 60 条 `localNote` 全空、53 条从未用过。**收进来不等于能用**，所以「收 + 记」要合成一步，备注才是让这张图以后找得到的唯一凭据。
- 台账：`state/sticker-collect.jsonl` 记「谁在哪个会话收了哪张、是否重复、有没有当场写备注」，用来回答「模型到底会不会收」。

### 3.5 分层：核心 / QQ 适配器

```
核心（src/）
├── src/session/behavior.mjs        # 只剩 enabled / injectCount / sendProbability 三个键
├── src/prompt-blocks.js            # 资源块插槽（不再叫 sticker）
├── src/tools/actions.mjs           # say.media.type='sticker' 的 schema；调 provider
└── src/user-side/platform/sticker.mjs  # 接口定义：describe() / pick(intent) / send() / collect()

QQ（src/user-side/adapters/qq/sticker/）
├── library.mjs      # 库的读写、合并、去重（现 src/sticker-lib.js 的大部分）
├── intent.mjs       # resolveStickerIntent / rememberStickerAlias
├── describe.mjs     # 看图描述（现 src/sticker-describe.js）
├── collect.mjs      # 网关差异与限速（现 src/user-side/adapters/qq/sticker-collect.js）
└── index.mjs        # 注册 stickerProvider
```

核心只通过 `platform.sticker` 这个接口拿「有没有库、能不能发、按意思挑一张」，不认识 `emoji_id`、不认识 QQ 收藏接口。

---

## 4. 两份参照实现

### 4.1 原 qq-bridge（`C:\Users\starl\Desktop\1_Tool\AstrBot\qq-bridge-main`）

nexus 的表情设计基本是从它继承的，看清它就能知道「今天这些问题是怎么来的」：

| 它有什么 | 位置 | 结论 |
| --- | --- | --- |
| `cfg.socialV2.sticker.{enabled, includeInPrompt, promptMaxStickers}` 三个键 | `qq-bridge-main/src/bridge.js:5263-5268` | 注入只有「要不要」和「最多几张」，**没有随机、没有概率、没有「只收不发」** |
| 注入块拼装：`includeInPrompt !== false ? buildStickerContext(entries, promptMaxStickers ?? 8, key) : ''` | 同上 | 「怎么发」的说明由 `buildStickerStrategyHint()` 单独给，不绑在清单上——**nexus 后来把它绑上去了，这是退步** |
| 收藏动作 `collectSticker` 需要模型自己给消息引用 | `qq-bridge-main/src/bridge.js:5218-5228`、`:6010` 起的路由 | 与 nexus 相同：摩擦高，于是 0 次 |
| 没有「发送概率」概念 | — | 用户这次要补的旋钮，原 bridge 没有 |

一句话：**原 bridge 的注入面是对的（能力开关 + 张数上限），nexus 把它做成了三个语义重叠的开关；原 bridge 没解决的是「什么时候发」和「怎么让模型愿意收」。**

### 4.2 AstrBot `meme_manager`（`AstrBot/data/plugins/meme_manager`）

| 它做的 | 借鉴与否 | 说明 |
| --- | --- | --- |
| 注入「分类名 + 一句描述」的映射，模型输出标记，插件解析后发送 | ✅ | 就是本文的「索引 + 意图」，我们用「备注 + 意思」代替分类 |
| 模型只表达意图，选图在插件侧 | ✅ | 与我们 `resolveStickerIntent` 同构 |
| 注入模板化、可裁剪、只列有内容的分类 | ✅ | 对应 `injectCount` 与「有备注优先」 |
| `generation.emotion.probability`（默认 100）+ `max_memes_per_message`（默认 -1） | ✅ 借语义，不借粒度 | 它就是「每句话按概率带表情」；我们按**轮**掷一次，因为 nexus 的回合是一段连续在场，不是一问一答 |
| `generation.message.enable_mixed` + `mixed_probability`（默认 50） | ⚠️ 不抄 | 它允许「文字 + 表情同一条」；QQ 消息形态不允许图文同气泡，我们保持「一回合最多一张、单独气泡」 |
| `auto_collect.sampling_probability`（默认 100）+ 逐次升高的采样（第 8 次必收）+ 7 天过期 + 待审队列 | ❌ 明确不做 | 自动采集适合有 WebUI 审核的产品；我们没有审核台，收进来没人清理。收藏的触发权留在模型手里 |
| 视觉模型分类 + 去重 + 待审 | ⚠️ 只借去重 | 分类体系是它的产品形态，我们没有分类 |
| 表情市场、图床云同步、语义向量检索、分类管理页 | ❌ | 与「直接读 QQ 收藏、保持轻量」冲突 |

一句话：**借它的「索引 + 意图 + 概率」，不借它的「自动采集 + 分类 + 市场」。**

---

## 5. 迁移批次

| 批次 | 内容 | 文件量 | 验收 |
| --- | --- | --- | --- |
| **P1 配置面收缩** | `injectCount` + `sendProbability` 取代三键；注入逻辑改成「说明与 N 解耦」；概率闸门按轮掷一次；QQ 档案、行为页、夹具、测试同步 | 6–10 | `prompt-budget` 里 `core-stickers` 不再 `omit`，chars > 0；`sticker.injectCount=0` 时整块消失；`sendProbability=0` 时这轮表情全被丢且回执写 `sticker: 'probability'`；旧键在任何文件里检索为 0 |
| **P2 发送意图式** | `say.media` 加 `type:'sticker'` + `intent`；平台 `pick()`；工具 schema 与提示词；匹配失败不发 | 6–9 | 发「吃瓜」能命中带「吃瓜/看戏」备注的那张；说「发张不存在的」返回明确错误且无出站；`list_stickers` 从默认提示消失 |
| **P3 provider 抽离** | `sticker-lib.js` / `sticker-describe.js` 迁入 QQ 适配器；核心接口 + 注册；收藏限速随之下沉 | 10–15 | `src/` 里除适配器外无 `emoji_id`、无 `add_custom_face`；换 mock 平台仍能跑（provider 返回空实现） |
| **P4 收藏与观测** | 机会信号、`collect_sticker` 免 id + 一次性写备注、回执与台账、统计口径（每周表情率 / 收藏率 / 备注率） | 5–8 | 24 小时内能看到 `sticker-collect` 有行；不给 `messageId` 也能收最近一张；重复收藏回 `duplicate: true`；周报能给出「发了几张 / 收了几张 / 记了几条」 |

**状态（2026-11-27）**：P1–P3 已落地，P4 的收藏侧（机会信号、`messageId` 可省、一次写完备注、`duplicate` 回执）也已落地；P4 的统计口径（周报「发了几张 / 收了几张 / 记了几条」）尚未接线。四个批次合并为一次提交——它们是同一处设计的四段，拆开反而会留下半截状态。

## 6. 已决事项（用户 2026-11-27 批准）

1. **`injectCount` 默认 8、允许 0** —— 采用。
2. **发送改成 `intent` 式**（保留 `reactions:sticker:<id>` 作低层通道）—— 采用。
3. **`sendProbability` 默认 0.5、每轮掷一次**（0 = 只收不发）—— 采用。
4. **收藏限速四项下沉到平台档案**（`behaviorFields:`）—— 采用。

---

## 7. 风险与不做

| 风险 | 处理 |
| --- | --- |
| `intent` 匹配不准，模型反复换说法 | 失败回执写清库里有哪几类（不列全表），并允许 `reactions:sticker:<id>` 兜底 |
| 概率闸门让「很贴切但不能用」，模型困惑 | 回执明确写 `sticker: 'probability'`，并说明「这一轮不发」；模型不需要重试 |
| 随机注入每次不同，风格漂移 | 只随机抽样不改排序权重；使用次数仍靠 `useCount` 慢速累积 |
| 收藏摩擦降低后模型乱收 | 平台层限速仍是护栏；`duplicate` 去重；`collectEnabled` 可关 |
| 核心抽离后 mock 平台没有表情 | provider 返回空实现，资源块自动不出现；能力门控已在 |

不做：**后台自动采集**（用户定：由模型决定）、分类体系、表情市场、WebUI 管理页、图床/云同步、语义向量检索、图文同气泡、群聊引用式节流（沿用上一轮决定）。
