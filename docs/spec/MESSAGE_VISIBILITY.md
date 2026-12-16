# 消息可见性：图片、卡片与合并转发

> 本文保留消息段、卡片与转发的设计依据。当前媒体接口与行为以[媒体收发与原件引用](MEDIA_IO_MODEL.md)为准。
> 本文定义"消息从平台进来，到模型看见"这条链路的目标形态，覆盖图片、表情、卡片、小程序、合并转发（含多层级嵌套）。
> 段模型的平台无关部分在 `src/user-side/*`，QQ 特有部分在 `src/user-side/adapters/qq/`。本文明确标出哪些是核心、哪些是平台实现。
> 相关：[PLATFORM_DECOUPLING.md](./PLATFORM_DECOUPLING.md)（中立消息段与降级规则）、[PROMPT_BUDGET.md](./PROMPT_BUDGET.md)（注入预算）。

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

图片能力位写在 `profiles/platforms/qq/platform.yml` 的 `actions.supports`；MCP 侧 `src/actions/groups/say.mjs`、`src/actions/groups/admin.mjs` 负责把 `image.data`/`image.mimeType` 变成真正的 `{ type:'image', mimeType, data }` 内容块，图片按能力表直投（§3.2）。

**模型实际看到的**：文本只有 `[图片]`；快照 JSON 里 `media` 的 `file`/`url` 被 `src/model-view.js:23-42 compactMedia` 删掉，只剩 `{kind:'image', index:1}`；`hasMedia: true` 是唯一线索。

模型收不收图不再靠配置声明：桥接把图按能力表投递，被拒时记下错误码（`MODEL_DOES_NOT_SUPPORT_IMAGES`）并改投占位（§3.2）。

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

### 3.2 媒体可见性

原件引用是消息可见性的一部分。已授权的模型能看到媒体类型、编号及必要元数据。平台私有来源留在桥接内。按需读取、撤回、模型能力协商、预算和故障处理见[媒体收发与原件引用](MEDIA_IO_MODEL.md)。

「平台配置 → 调度机制 → 消息注入」决定当前回合的消息窗口。展开附件使用「全局配置 → 媒体处理」的策略与预算。附件已给出引用、原件已取回、执行体受理内容和模型正确识别是四种不同结果。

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
| C3 | 媒体管线 | `src/media/` 处理引用、取件、策略与交付，平台适配器管理来源 |
| C3b | 能力探测 | 按执行体、模型和协议能力记录明确的图片拒收，重试时保留文本与引用 |
| C4 | 转发整形 | `src/forward.js` 的 `formatForwardResponse` 增加 `maxDepth` 与总预算；`segmentNestedForwardId` 认 `node`；`segmentMedia` 认 `mface` |
| C5 | 消息存储 | 记录里保留段列表（按上限裁剪），使回查不再依赖平台重取 |
| C6 | 注册表 | `ctx.media` 提供类型、定位、取件、处理、投递与生成六个注册点 |
| C7 | 配置 | `config.media`（defaults / kinds / transformers / resolvers）的 schema、默认值、校验（未注册 id 在保存阶段拒绝）与读写接口 |
| C8 | 控制台 | 「全局配置 → 媒体处理」管理策略、预算、组件、音频素材、近期结果和工件 |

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
7. **（已实施，M3）「看图能力」整条旧链路**：`src/dsh-model.js` 的 `KNOWN_VISION` 硬编码表、`VISION_SETTINGS` 的 `auto/yes/no` 手选、`knownVision()`、`canSeeImages()`、`normalizeVisionSetting()`，以及 `mediaTextParts()` / `mediaTextEntries()` 的文字占位口径——全部删除，由 §3.2 的能力自学习与统一占位替代。
8. **（已实施，M3）** 配置项 `platforms.agents.<agent>.options.vision` 删除；控制台「Agent 平台 → 模型 → 看图」控件与 `buildCatalogView()` 里的 `vision` 字段删除。

---

## 6. 决策点

### V1 默认投递策略

私聊及群聊直接提问按模型能力和预算处理。段内续谈可沿用直接对话信号。旁观群聊和近期历史保留引用，必要时通过 `media` 动作按需读取。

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
