# 消息可见性：图片、卡片与合并转发

> 状态：方案（待评审，未实施）。
> 本文定义"消息从平台进来，到模型看见"这条链路的目标形态，覆盖图片、表情、卡片、小程序、合并转发（含多层级嵌套）。
> 段模型的平台无关部分在 `src/user-side/*`，QQ 特有部分在 `src/user-side/adapters/qq/`。本文明确标出哪些是核心、哪些是平台实现。
> 相关：[PLATFORM_DECOUPLING.md](./PLATFORM_DECOUPLING.md)（中立消息段与降级规则）、[PROMPT_BUDGET.md](./PROMPT_BUDGET.md)（注入预算）。
> 实施规格：`docs/_internal/MEDIA_PIPELINE_SPEC.md`；任务清单 `docs/_internal/MEDIA_PIPELINE_TASKS.md`；偏差记录 `docs/_internal/MEDIA_PIPELINE_DEVIATIONS.md`。

---

## 1. 核心概念

### 1.1 中立消息段（Neutral Segment）

一条消息 = 有序段列表。每段至少两样东西：

```
{ type, data }
```

- `type` 是**开放词表**：核心定义已知类型与渲染规则，平台可以产出核心不认识的类型。
- **未知类型不得被塌成文本**。核心必须能原样携带 `{type, data}` 直到渲染层；渲染层再决定显示成什么。
- 渲染（拼成给模型看的一行）与存储（消息记录里的段列表）是两件事，**不能共用一份"占位字符串"**。

### 1.2 媒体（Media）

媒体是段上的一等属性，不是渲染产物：

```
{ kind: 'image'|'sticker'|'video'|'audio'|'file', index, mime, url?, file?, label?, summary? }
```

`index` 是消息内的稳定序号，供"按需取图"工具引用；`url`/`file` 是取数句柄，**回查时可用**。

### 1.3 卡片（Card）

卡片是结构化内容，不是"占位文本"：

```
{ kind: 'card', cardKind: 'link'|'mini-app'|'music'|'file'|'location'|'other', title?, desc?, url?, source?, app? }
```

核心定义 `card` 这个形状与渲染规则，平台适配器负责从原生格式解析出来。

---

## 2. 现状与缺陷

### 2.1 段解析：未知段被就地塌成文本

`src/user-side/adapters/qq/inbound.mjs:21-39` 只有 9 种段的映射（`image`、`mface`、`forward` 等），其余全部落到 `:41-55` 的 `PLACEHOLDER_TEXT` 表：

```js
const PLACEHOLDER_TEXT = Object.freeze({
  json: '[卡片消息]', xml: '[卡片消息]', share: '[链接]', node: '[合并转发]',
  light_app: '[小程序]', location: '[位置]', music: '[音乐]', ...
});
```

`:79-81` / `:90-94`：

```js
function placeholderSegment(type) {
  return { type: 'text', data: { text: PLACEHOLDER_TEXT[type] ?? `[${type || '未知段'}]` } };
}
```

注意它返回的是 **`type: 'text'`**：卡片、小程序在到达渲染层之前就已经"不是卡片了"，下游即使想处理也拿不到段类型，只剩一段字面量。

### 2.2 渲染：两套不一致的占位串

全仓唯一的主构造器是 `src/bridge.js:1972-2024` `segmentsToText()`，它的 `switch` **没有** `json` / `xml` / `node` 分支：

```js
case 'image': out.push('[图片]'); break;                       // :2012
case 'sticker': out.push('[表情]'); break;                     // :2016
case 'forward': out.push(d.id ? `[转发消息 id=${...}]` : '[转发消息]'); break;  // :2017
default: out.push(`[${seg?.type ?? '未知'}]`);                 // :2020
```

于是同一张卡片有两条不同路径：

- 正常入站（经适配层）→ `[卡片消息]`
- 引用解析（`resolveReplyInfo` 拿到 OneBot 原生段，`src/bridge.js:14387-14390` 直接喂 `segmentsToText`）→ `[json]` / `[xml]` / `[node]`

### 2.3 存储：原始段在入库前丢失

`src/bridge.js:14475-14551 appendSocialV2Message` 的字段表（`:14514-14538`）只有 `text / plain / tail / media / forwardIds / hasMedia / hasForward / ...`，**不保存 segments，也不保存 `ext.raw`**（`inbound.mjs:171-200 oneBotToUnified` 把原生报文挂在 `ext.raw`，到这里就断了）。

后果：卡片在系统里只留下三个字，URL、标题、来源全部不可恢复。

### 2.4 图片：两条通路都没接上

**通路 A（直投多模态）实现完整、不可达。** `src/bridge.js:13770 deliverPromptNow()` 里：

```js
let content = [{ type: 'text', text: modelText }];
if (Array.isArray(opts.media) && opts.media.length > 0) {           // :13909-13913
  const imageParts = await resolveMediaList(opts.media, key);
  content = [{ type: 'text', text: modelText }, ...imageParts];
}
...
const accepted = await agentPort.prompt(sessionId, { content });    // :13922
```

但 `opts.media` 全仓只有这两行消费，**没有任何调用点传入**：`deliverPrompt` 的调用点（`:8548`、`:14001`、`:14016`、`:15307`、`:16827`）与两个上游 `sendWakePromptV2` / `scheduleWakeV2` 的全部 20 余处调用，无一构造 `media`。入站时算出的 `mediaList`（`:16149`）只进了 `messageMediaStore`（`:16153-16166`）。

配套的提示语 `mediaHintFor()`（`:12235-12238`，本该告诉模型"这条消息有图，请调用 `get_message_images`"）**零调用点**，是死代码。

**通路 B（按需取图工具）被预设置挡在 403。** `src/bridge.js:11341-11345`：

```js
if (!isAgentSession(key)) {
  sendJson({ ok: false, error: '纯聊天会话的图片已自动内联，按需图片工具只给 Agent 会话用' }, 403);
```

而 `isAgentSession` = `passthroughOf(key)` = `agentPresetOf(key) === 'agent-default'`（`:4177-4179`、`:4153-4158`）。本机 `config.json` 的 `agentPreset` 是字符串 `"qq-chat"`，被归一化成 `injected`，于是**默认配置下恒为 false**，工具永远 403。更讽刺的是错误文案说的"已自动内联"，正是 2.4 里那条不可达的分支。

图片能力位写在 `profiles/platforms/qq/platform.yml` 的 `actions.supports`；MCP 侧 `src/actions/groups/say.mjs`、`src/actions/groups/admin.mjs` 负责把 `image.data`/`image.mimeType` 变成真正的 `{ type:'image', mimeType, data }` 内容块，图片按能力表直投（§3.2b）。

**模型实际看到的**：文本只有 `[图片]`；快照 JSON 里 `media` 的 `file`/`url` 被 `src/model-view.js:23-42 compactMedia` 删掉，只剩 `{kind:'image', index:1}`；`hasMedia: true` 是唯一线索。

模型收不收图不再靠配置声明：桥接把图按能力表投递，被拒时记下错误码（`MODEL_DOES_NOT_SUPPORT_IMAGES`）并改投占位（§3.2b）。

### 2.5 卡片：三层全缺

- **解析**：全仓没有任何 JSON/XML 卡片解析器（`app` / `meta` / `title` / `desc` / `url` / `prompt` 全无）。
- **存储**：见 2.3。
- **回查**：`GET /api/socialV2/message-detail`（`src/bridge.js:10580-10634`）优先返回本地 `found.text`，否则 `resolveReplyInfo` 再 `slice(0, 200)`（`:14397`），`info.textTruncated = length >= 200`（`:10628`）。卡片最多得到 `[卡片消息]` 三个字。
- **话术**：没有任何提示词告诉模型 `[卡片消息]` 意味着什么，也没有可调用的工具。

### 2.6 合并转发：主层通，嵌套只送一层

主层：入站文本 `[转发消息 id=...]`（`src/bridge.js:2017`），`forwardIds` 随消息入库，`rememberForwardIds` 登记可见性（`:12688-12699`，上限 1000）。取数走 `forwardRawCache`（`:12682-12685`，`forward.get`，慢取 120 秒）。端点 `GET /api/socialV2/forward-message`（`:10689-10754`）先做可见性校验，超时返回 504「稍后再调用一次即可，结果会缓存」。**入站不预取**，模型必须先调工具。

嵌套：`:10729-10743` 只预取一层，且：

```js
const nestedIds = mergeForwardIds(...formatted.messages.map(m => m.nestedForwardIds)).slice(0, 5);   // :10731
const ndata = await forwardRawCache.get(fid, { waitMs: FORWARD_NESTED_WAIT_MS });                    // :10734
formatForwardResponse(ndata, { maxMessages: 3, maxCharsPerMessage: 120 });                           // :10735
```

即：≤5 个 id、每个 ≤3 条、每条 ≤120 字。第三层要靠模型看到 `nestedPreviews[i].messages[].nestedForwardIds` 后再调一次。

识别缺口：

- `src/forward.js:159-162 segmentNestedForwardId` 只认 `seg.type === 'forward'`，**不认 `node`** —— 网关若把内嵌转发表达成 `node` 段，id 直接丢失，链断在看不见的地方。
- `src/forward.js:144-157 segmentMedia` 只认 `image` 与 `face`，**没有 `mface`** —— 转发里的表情包在媒体清单里不可见。
- `src/forward.js:51` 卡片同样是 `[卡片消息]`。

---

## 3. 目标模型

### 3.1 段模型（核心）

1. **开放词表 + 原样携带**：适配层产出的段，核心不认识的必须原样保留 `{type, data}`，禁止塌成 `type:'text'`。
2. **渲染与存储分离**：`describeSegments()` 只负责拼模型可见文本；消息记录里存的是段列表本身。
3. **一条消息一份身份 + 一份段列表**：渲染文本由段列表派生，不再另存一份 `text` 作为唯一真相（`text` 保留为便于检索的派生缓存）。

### 3.2 媒体（核心管线 + 平台取数）

四段分层。前三段是**核心**（与平台无关），第四段才由平台各自实现：

**① 引用（ref）** —— 消息段里只放引用，不放字节：

```ts
MediaRef = {
  kind: 'image' | 'audio' | 'video' | 'file' | 'sticker'
  origin: string                     // 'qq' / 'telegram' / …
  ref: { url?, path?, fileId?, raw? } // 平台能拿到什么就填什么
  mime?, bytes?, width?, height?, durationMs?, name?
  expiresAt?                          // url 的有效期（拿不到就不填）
}
```

**② 物化（materialize）** —— 真要投递前的一次性动作，可失败、可观测：

```
probe → cache（命中即用） → download(timeout, maxBytes) → normalize(mime / 尺寸) → encode（按执行体能力）
```

失败必须产出**带原因的占位**（例如「有一张图片，下载失败：403」），不允许静默消失——这是社区里最常见的坑（NoneBot 插件下载失败直接 `continue`，模型连"原本有张图"都不知道）。

**③ 能力（capability）** —— 每个 Agent 平台声明自己能收什么：

```ts
AgentMediaCapability = {
  image: { maxBytes, maxPerMessage, maxTotalBytes, maxPixels, mediaTypes }  // 由该平台的 image renderer 声明
  audio: { native: boolean }   // false ⇒ 必须转写成文本
  video: { native: boolean }   // false ⇒ 抽帧或只给路径
  file:  { native: boolean }   // false ⇒ 只给路径
}
```

能力**不写死在桥接里**：每个 Agent 平台注册自己的 renderer（§3.2b），能渲染哪些 `kind`、各自限制多少，都由 renderer 声明；没有对应 renderer 的模态自动降级。

执行体侧实证（决定能力表必须分平台）：

| 事实 | 证据 |
| --- | --- |
| prompt 内容只有 `text` 与 `image` 两种 part：`{type:'image', mediaType, data(base64), name?}` | `dsh-attachment/src/types.ts:100-107` |
| 宿主会把 base64 图升格成 durable attachment，调用方无法引用没上传过的附件 | `dsh-attachment/src/types.ts:94-99` |
| 模型模态只有 `text` / `image`；不支持时报 `MODEL_DOES_NOT_SUPPORT_IMAGES` | `dsh-llm/src/types.ts:238-244`、`dsh-api-session-controller/src/commands.ts:353-357` |
| 图片限制由部署解析：`maxImageBytes / maxImagesPerMessage / maxMessageImageBytes / maxImagePixels / maxImageDimension / mediaTypes` | `dsh-attachment/src/types.ts:74-82` |
| **没有音频通道、没有视频通道** | 同上，`PromptContentPart` 无 audio/video 分支 |

因此：**语音必须转写成文本**（或作为文件给路径），**视频必须抽帧成图片**（或只给路径）——这不是策略选择，是执行体契约。

**④ 投递（delivery）** —— 纯函数决定哪些直投、哪些给提示：

```
mediaInjectionPolicy({ chatKind, session, mediaList, capability, budget })
  → { inline: MediaRef[], hints: string[], dropped: { ref, reason }[] }
```

- 默认：**私聊与「@ / 引用 bot」触发的回合**在预算内直投；**群聊**默认只给提示与工具入口（噪音与成本），可按会话覆盖。
- 模态不支持：图片 → 提示 + `get_message_images` 工具；音频 → 转写文本，无转写能力则明确提示"有语音但听不到"；视频 → 提示（可选抽帧）。
- 预算三档：单条张数、单轮总字节、会话总预算；超出的进 `dropped` 并转提示，**不静默截断**。

**这套分层带来的平台中立性**：用户平台只负责把原生段填成 `MediaRef`（QQ 用 `url`/`file`/`get_image`，其他平台用自己的字段）；执行体只负责声明能力并接受已物化的结果（DSH 收 base64 image part，ACP 收 image content block）。中间三段是同一份代码，新增平台不需要重写媒体处理。

**参考的既有实现**（调研结论，供对照）：

- AstrBot：组件只存 `file/url/path` 原始引用，由统一 `MediaResolver` 懒加载（`astrbot/core/utils/media_utils.py:657`）；「先归一化（`PreProcessStage`）再整形（`collect_initial_request`）」的两段式与我们①②的分界一致。
- LangBot：收消息即转 base64 并保留 url，请求前再刷新一次 url（`src/langbot/pkg/platform/image_urls.py`），对会过期的链接更稳，代价是存储膨胀。
- 共识：统一「段/元素数组 + 媒体只放引用」，失败给原因占位；有分歧的是「媒体处理放在适配器层还是消费层」——我们选**中间层**（物化器），因为桥接同时面对两个平台平面。

### 3.2b 可配置与可扩展：整条链路都是开放的（已定）

**一条硬约束决定了整块设计**：DSH 的 `session.modelCatalog` 返回的 `ModelCatalogModel` 只有 `id / name / description / reasoning / badge`（`dsh-api-session-controller/src/types.ts:111-118`），**不向客户端暴露 `inputModalities`**；宿主只在执行时用 `model.inputModalities` 校验，不支持就报 `MODEL_DOES_NOT_SUPPORT_IMAGES`（`dsh-api-session-controller/src/commands.ts:353-357`）。

因此桥接**无法预先知道**某个模型能不能收图。

**扩展面不是"语音/视频"，而是管线的每一段。** 核心只固定四段与它们之间的数据形状，每段都由注册表填充：

| 段 | 核心职责 | 谁来实现 | 注册点 |
| --- | --- | --- | --- |
| `kind` 词表 | `MediaRef.kind` 是开放词表，核心不认识也必须原样透传 | 平台适配器 / 插件可新增模态 | `registerKind({ id, describe, schema })` |
| `resolve` 取数与物化 | probe → cache → download → 落到本地字节 | 用户平台（QQ 用 url/file/get_image）；插件可加新的取数源 | `registerResolver({ kinds, available, resolve })` |
| `transform` 处理 | 转写、抽帧、描述、压缩、OCR…产出文本或新字节 | 内置若干，插件扩展 | `registerTransformer({ id, kinds, available, run })` |
| `render` 投递 | 把已物化结果变成该执行体的原生 part | Agent 平台适配器（DSH 产出 image part，ACP 产出 image block，未知平台产出路径） | `registerRenderer({ agent, kinds, render })` |

`mediaInjectionPolicy()` 只做一件事：按配置与当前能力，把一条 `MediaRef` 排成 **`kind → strategy → resolver/transformer 链 → renderer`**，再交给预算裁剪。

**① 配置（全局配置 → 扩展功能页）—— 按模态 × 按段，都可覆盖**

```jsonc
{
  "media": {
    "defaults": { "strategy": "auto", "budget": { "maxItems": 3, "maxBytes": 8000000, "maxPixels": 4000000 } },
    "kinds": {
      "image": { "strategy": "auto" },                                  // auto | direct | hint
      "audio": { "strategy": "transcribe", "transformers": ["whisper"] },// auto | direct | transcribe | hint
      "video": { "strategy": "hint",     "transformers": [], "maxFrames": 6 },
      "file":  { "strategy": "path" }
    },
    "transformers": { "whisper": { "endpoint": "", "model": "", "apiKey": "" } },
    "resolvers":    { "qq": { "timeoutMs": 15000, "maxBytes": 8000000 } },
    "cache":        { "days": 3 }
  }
}
```

- 未知 `kind`（插件新增的模态）自动落到 `defaults`，不报错、不丢弃；
- `strategy` 的取值是**该模态可用的策略集合**，由已注册的 renderer/transformer 决定；控制台只列真能用的；
- `kinds.<kind>.transformers` 是**优先清单**：同一策略有多个实现时按这个顺序挑；点了名的都不可用就按「配置的处理组件当前不可用」提示，不会换成用户没选的组件；
- `transformers` / `resolvers` 里出现未注册的 id 时，配置保存阶段就拒绝（不留"配了但不生效"的静默失败）。

**工件存储**：物化结果按内容落在 `state/media/inbound/<两位前缀>/m_<sha256 前 16 位>.bin`（同内容只存一份），索引与统计另存 `index.json` / `refs.json` / `stats.json`；派生物在 `state/media/derived/<id>/`。默认保留 **3 天**（`media.storage.days`，范围 1–30）且总量不超过 **512MB**（`media.storage.maxBytes`），超期或超量按最旧优先淘汰，**每小时**跑一次 sweep，启动与保存配置时也各跑一次。控制台「扩展功能」页可看用量，清理走同一套 sweep。

**② 能力自学习（模型能力不可查询，只能试）**

- 首次直投失败且错误码属于 `MODEL_DOES_NOT_SUPPORT_IMAGES` / `UNSUPPORTED_CONTENT` → 把 `(provider, model)` 记为不可收图，本轮改用占位或转写重投；
- 记录存 `state/media-capability.json`，按 `provider/model` 键；切换模型或用户点「重新探测」时清除；
- 「看图能力」于是不再是配置项，也不再是硬编码白名单（旧实现见 `src/dsh-model.js:32-35`，只收录两个模型，表外一律当看不见）。

**③ 注册表（核心公开接口，插件与内置实现同一形状）**

```js
ctx.media.registerKind({ id, describe });
ctx.media.registerResolver({ kinds, available, resolve });      // → { bytes, mime, meta }
ctx.media.registerTransformer({ id, kinds, available, run });   // → { text?, bytes?, meta? }
ctx.media.registerRenderer({ agent, kinds, available, render });// → PromptContentPart[]
```

- 内置 resolver：`qq`（OneBot `url` / `file` / `get_image`）、`http`（通用下载）。
- 内置 transformer：`transcribe`（可配端点与密钥）、`frames`（ffmpeg 抽帧，未安装则不注册）、`shrink`（压缩到预算内）、`placeholder`（生成带原因的占位文本）。
- 内置 renderer：DSH 的 `image-part`（`{type:'image', mediaType, data}`）、通用的 `path`（给本地路径）、`text`（只给文本）。
- **新增一个 Agent 平台只需注册一个 renderer**；新增一个用户平台只需注册一个 resolver；新增一种模态只需 `registerKind` + 一个 resolver。

**④ 默认策略（已定）**

| 模态 | 私聊 / @ 或引用 bot 的回合 | 群聊 |
| --- | --- | --- |
| 图片 | 预算内直投 | 只给提示 + 工具入口 |
| 语音 | 有转写 transformer 则转写，否则占位 | 同左（转写成本低） |
| 视频 | 默认占位；配了 `frames` 才抽帧 | 占位 |
| 文件 | 给路径 + 名称 + 大小 | 同左 |
| 未知模态 | 走 `defaults.strategy`；至少给一句「有一条 <kind> 消息」 | 同左 |

### 3.3 卡片（核心形状 + 平台解析）

`card` 段只有五个业务字段，长度上限由核心定死（`CARD_LIMITS`）：

| 字段 | 含义 | 上限 |
| --- | --- | --- |
| `title` | 标题 | 200 |
| `desc` | 描述 / 摘要 | 300 |
| `url` | 跳转链接 | 2048 |
| `source` | 来源标签（`tag` / `<source name>` / `appname`） | 64 |
| `app` | 应用标识（`app` / `serviceID` / `appid`） | 64 |
| `cardKind` | 命中的平台形态：`news` / `music` / `xml` / `light_app` … | 32 |

- 规范化要求 `title` / `desc` / `url` 至少一个非空；否则由平台侧就地降级成文本占位，而不是造一个空卡片。
- 渲染统一走 `cardText()`：`[卡片 · 标题 · 来源] https://…`；没有标题也没有来源时是 `[卡片]`。
- QQ 适配器只做“报文 → 五个字段”的翻译：`json` 取 `meta` 里第一个命中的形态对象（`CARD_META_ORDER`），`xml` 取 `<title>` / `<summary>` / `url=` / `<source name=>`，`light_app` 取 `appname` / `prompt`。解析不出来就退回文本占位，**不再整段丢失**。

### 3.4 合并转发（核心整形 + 平台取数）

分成两层职责，避免纯函数被网络与超时污染：

- **核心整形** `src/forward.js` 的 `formatForwardResponse(data, { maxMessages, maxCharsPerMessage, remainingChars })` 只格式化**一层**，返回该层消息、`nestedForwardIds` 与剩余预算。
- **递归与取数** 由桥接的 `readForwardTree()` 负责：先取主层，再按 `config.forward` 决定要不要继续取，预算对象在整棵树里传递。

`config.forward` 的四个数（默认值 / 范围）：

| 键 | 默认 | 范围 | 含义 |
| --- | --- | --- | --- |
| `maxDepth` | 2 | 1–3 | 含主层最多展开几层；到顶只留 id |
| `maxMessages` | 10 | 1–20 | 每层最多几条 |
| `maxCharsPerMessage` | 500 | 20–2000 | 每条正文最多多少字 |
| `totalChars` | 6000 | 500–40000 | 整棵树共享的正文字符预算 |

- `node` 型嵌套段与 `forward` 同等对待；转发里的 `mface`、`image` 都进统一的 `MediaRef`。
- 取不到的层（还在加载 / 超时 / 预算用尽 / 环状引用）在**该节点**标注原因，不让整棵树失败。
- 消息详情（`get_message_detail`）的正文上限是 `limits.messageDetailChars`（默认 1200），与引用预览的 200 字分开。

---

## 4. 改动清单

### 4.1 核心（与平台无关）

| # | 文件 | 改动 |
| --- | --- | --- |
| C1 | 新增 `src/user-side/segments.mjs` | 段类型开放词表、`isKnownSegment`、`describeSegments`、`card`/`media` 渲染规则；未知段原样透传 |
| C2 | 段模型消费方 | 去掉"占位即 text"的路径；渲染层统一走 `describeSegments` |
| C3 | 媒体管线 | 新增 `src/user-side/media.mjs`：`MediaRef` 构造与校验、物化器（probe/cache/download/normalize/encode）、`AgentMediaCapability` 类型与能力表解析；新增 `mediaInjectionPolicy()`（纯函数，可单测）；接入唤醒路径 |
| C3b | 能力探测 | 不依赖模型目录（`ModelCatalogModel` 不暴露 `inputModalities`）：由直投失败的错误码 `MODEL_DOES_NOT_SUPPORT_IMAGES` / `UNSUPPORTED_CONTENT` 驱动，按 `provider/model` 记入 `state/media-capability.json`，控制台可「重新探测」 |
| C4 | 转发整形 | `src/forward.js` 的 `formatForwardResponse` 增加 `maxDepth` 与总预算；`segmentNestedForwardId` 认 `node`；`segmentMedia` 认 `mface` |
| C5 | 消息存储 | 记录里保留段列表（按上限裁剪），使回查不再依赖平台重取 |
| C6 | 注册表 | `ctx.media` 的四个注册点（`registerKind` / `registerResolver` / `registerTransformer` / `registerRenderer`）与内置实现；插件走同一接口 |
| C7 | 配置 | `config.media`（defaults / kinds / transformers / resolvers）的 schema、默认值、校验（未注册 id 在保存阶段拒绝）与读写接口 |
| C8 | 控制台 | 「扩展功能 → 媒体处理」：按模态的策略与预算、已注册 resolver/transformer/renderer 及其可用性与来源、重新探测按钮 |

### 4.2 QQ 平台适配器

| # | 文件 | 改动 |
| --- | --- | --- |
| Q1 | `src/user-side/adapters/qq/inbound.mjs:21-55` | `SEGMENT_DRAFTS` 扩展为完整映射；删除 `PLACEHOLDER_TEXT` 塌陷；`json`/`xml`/`light_app` 产出 `card` 段；`node` 与 `forward` 同形 |
| Q2 | 同上 `:60-64 pickMedia` | 保留 `summary` / `sub_type` / 尺寸；`mface` 保留 `summary` |
| Q3 | 新增 `src/user-side/adapters/qq/card.mjs` | JSON 卡片与 XML 卡片解析 |
| Q4 | `src/bridge.js:1972-2024 segmentsToText` | 删除；改调 `describeSegments` |
| Q5 | `src/bridge.js:14387-14390` | 引用解析同样走 `describeSegments`，消除 `[json]`/`[卡片消息]` 两套口径 |
| Q6 | `src/bridge.js:14514-14538` | 入库字段增加 `segments`（裁剪后） |
| Q7 | `src/bridge.js:11341-11345` | `isAgentSession` 限制删除或按会话档案真实判定（见 V1） |
| Q8 | `src/bridge.js:12235-12238 mediaHintFor` | 接进唤醒路径（配合 C3），删除死代码状态 |
| Q9 | `src/model-view.js:23-42 compactMedia` | 保留 `index` 与 `kind`，另带一句可调用工具的提示 |

### 4.3 文档与测试

| # | 文件 | 改动 |
| --- | --- | --- |
| X1 | `docs/spec/PLATFORM_DECOUPLING.md` | 中立段与降级规则按新模型更新 |
| X2 | `docs/spec/PROMPT_BUDGET.md` | 媒体注入的预算账目 |
| X3 | 新增脚本用例 | 卡片解析、未知段透传、媒体策略、转发递归深度 |

---

## 5. 旧口径作废

1. **（已实施，M4）** `PLACEHOLDER_TEXT` 与 `placeholderSegment` 的"塌成 text"行为：`json`/`xml`/`light_app` 现在进 `cardDraft`，只有解析不出字段时才就地降级成文本占位。
2. **（已实施，M4）** `segmentsToText` 与 `forward.js` 里各自一套的占位串：卡片渲染统一走 `cardText()`。
3. **（已实施，M3）** `mediaHintFor` 已删除（接线后确认无调用方）。
4. **（已实施，M3）** `isAgentSession` 拦截图片工具的 403 已删除。
5. **（已实施，M4）** `nestedPreviews` 固定 `≤5 / 3 条 / 120 字` 的硬编码：改为 `readForwardTree()` 按 `config.forward` 递归 + 全树共享预算。
6. **（已实施，M4）** `segmentNestedForwardId` 只认 `forward`：现在 `node` 与 `forward` 同等对待。
7. **（已实施，M3）「看图能力」整条旧链路**：`src/dsh-model.js` 的 `KNOWN_VISION` 硬编码表、`VISION_SETTINGS` 的 `auto/yes/no` 手选、`knownVision()`、`canSeeImages()`、`normalizeVisionSetting()`，以及 `mediaTextParts()` / `mediaTextEntries()` 的文字占位口径——全部删除，由 §3.2b 的能力自学习与统一占位替代。
8. **（已实施，M3）** 配置项 `platforms.agents.<agent>.options.vision` 删除；控制台「Agent 平台 → 模型 → 看图」控件与 `buildCatalogView()` 里的 `vision` 字段删除。

---

## 6. 决策点

### V1 默认投递策略（已定：V1-a）

选定「私聊与「@ / 引用 bot」的回合直投、群聊只给提示 + 工具入口」，落成配置见 §3.2b（`media.image.strategy` 与预算）。曾经考虑过的另两种：全按需（多一次工具往返，模型常不调，等于看不见）、全直投（群聊噪声与成本高，群里的图多数与 bot 无关）。

**配套已定项**：

1. `isAgentSession` 的 403 限制**删除**——它没有安全意义，唯一效果是把功能关掉。
2. 语音与视频：核心提供「直投 / 转写 / 抽帧 / 占位」四种策略，可配置（全局配置 → 扩展功能页），并可通过插件注册 handler 扩展（§3.2b）。
3. 「看图能力」配置项整条链路废弃，由能力自学习替代（§3.2b、§5 第 7–8 条）。

### V2 卡片解析范围

- **V2-a（推荐）**：解析 `title` / `desc` / `url` / `source` / `app` 五个字段，其余忽略。
- **V2-b 全字段**：保留完整 meta，模型可见部分再截断。成本是存储与上下文开销。

### V3 合并转发递归预算

- **V3-a（推荐）**：`maxDepth=2`（主层 + 一层嵌套完整展开），第 3 层起只给 id + 提示；每层 ≤10 条、每条 ≤500 字，全树总预算复用 `wakeMaxChars`。
- **V3-b 更深**：`maxDepth=3`。成本是慢取（单层最长 120 秒）与上下文膨胀。

### V4 是否入库保留原始段

- **V4-a（推荐）**：保留裁剪后的段列表（卡片字段、媒体句柄、嵌套 id），不保留完整原生报文。
- **V4-b**：同时保留 `ext.raw`，便于事后解析新类型。成本是存储增长与敏感信息面扩大。

---

## 7. 验收

1. 一张 JSON 卡片入站后，模型看到的文本含标题与来源，`get_message_detail` 能回查到同样内容。
2. 私聊发一张图，模型无需调用工具即可描述图片内容（V1-a 下）；群聊发一张图，模型收到可调用的提示且工具不再 403。
3. 一条三层嵌套的合并转发，模型一次调用能看到前两层的内容，第三层给出可继续拉取的 id。
4. 未知段类型（新出现的平台段）不被吞掉，渲染为可识别的占位且原始类型保留在记录里。
5. `grep -rn "PLACEHOLDER_TEXT\|\[卡片消息\]" src/` 只应命中 `card` 渲染的一处。
