# 插件对外契约统一方案

> 范围：`src/plugins/`、`src/runtime/prompt-*`、`src/user-side/{event,inbound,outbound}.mjs`、`src/platforms/events.mjs`、`src/outbox/`、`builtin-plugins/*`、`docs/spec/PLUGIN_KERNEL.md`。
> 核对基准：`dev` @ `ac0333d`（工作区干净）。
> 本文描述**目标契约与实施步骤**；落地后，现行契约以 `docs/spec/PLUGIN_KERNEL.md` 为准，本文仅作过程记录。

## 0 结论

插件对外只有三件事可以做，另有一样东西由宿主单向告知：

| 分类 | 入口 | 能否改变主链 |
| --- | --- | --- |
| 观察已经发生的事实 | `onEvent(event)` | 不能。返回值没有业务含义。 |
| 在规定阶段改写消息 | `onInboundFilter(input)`、`onOutboundTransform(input)` | 能，各自申请权限，返回值受宿主校验。 |
| 为提示词节点准备本轮资料 | `ctx.prompt.register({ prepare, render, … })` | 能，但有总期限、按节点生效、按回合隔离。 |
| 关机 | `onShutdown()` | 不能。 |

配套的四个收口点：

- **一个事件封套**：`message.received` / `message.delivery` / `member.*` / `connection.*` 共用同一外层结构，类型是闭集，新增类型是加法。
- **一个观察点**：消息真正被记进会话流的那一刻派发一次；没被记账的消息不派发。
- **一个物理发送收口**：`sendAction()` 是全项目唯一的物理发送入口，投递回执在这里生成，不再散落在各个调用点。
- **一个配置出口**：`applyPluginConfig()` 贯穿启动、重载、控制台保存与安装演练，插件拿到的配置只有一份填好默认值、校验通过、深冻结的对象。

清单代际升到 `apiVersion: 4`。

## 1 现状核查

### 1.1 逐条核对评估文档

| 评估条目 | 核查结论 | 证据 |
| --- | --- | --- |
| 入站观察丢字段 | 属实 | `src/bridge.js` `handleIncomingImpl` 只传 `key/kind/userId/sender/groupId/text/at/backfill`；`event.message.id`、`event.message.time`、`event.message.segments`、`event.message.media` 全部没出去。 |
| 纯媒体消息可能到不了插件 | 属实 | 同一函数里 `if (!plainContent && !quoteTargetIsSelf) return;` 在插件通知之前返回，只有图片/表情/语音、没有文字的消息整条被丢。 |
| 观察与改写重复调用同一钩子 | 属实 | `plugins.notify('onInbound', payload)` 一次；紧接着 `plugins.filterInbound(...)`，其内部又对**所有** `onInbound` 插件 `invokeHook('onInbound', …)`，且权限只在拿到返回值后判断。开启 `plugins.filters.inbound` 时，一个只读插件会收到两种形状、两条调用。 |
| 观察早于审批/命令/静默判定 | 属实 | 通知发生在审批拦截与准入之后，但在命令闸门、定时静默、手动静默、记账策略之前。被命令消费、被静默无记录丢弃的消息同样会被观察到。 |
| `onPlatformEvent` 生产端与消费端形状错位 | 属实 | 生产端 `notify('onPlatformEvent', { event })`；`builtin-plugins/people/index.mjs` 的 `onPlatformEvent(event)` 直接读 `event?.member?.id`，拿到的是 `{ event }`，于是成员事件在真实链路上不生效。生产端还从返回值取 `effect.streamText` / `effect.wake`，把只读事件的返回值当成发送与唤醒指令。 |
| 连接事件混入会话语义 | 属实 | `sessionEventOfStatus()` 产出 `session.connected` / `session.disconnected` 且 `sessionKey: ''`。 |
| `onBeforeWake` 未接线 | 属实 | 内核导出 `beforeWake()`，`src/bridge.js` 无任何调用点；只有测试直接调它。真实唤醒走 `deliverPromptNow()` → `assemblePrompt()`，节点 `render` 同步执行，没有同轮异步准备。 |
| 清单与文档不一致 | 属实 | 代码 `API_VERSION = 3`，`docs/spec/PLUGIN_KERNEL.md` 仍写 `apiVersion: 2`、权限 15 项（实际 17 项）、钩子表缺 `onPlatformEvent`、权限表写 `ctx.prompt.registerBlock/decorate/override`（实际只有 `register`）、`ctx` 清单里有不存在的 `ctx.memory`。 |
| 启动配置与更新配置两条路径 | 属实 | 内核构建实例时把 `config.plugins[id]?.config ?? {}` 原样交给 `activate` 与 `ctx.config`，`transport.create()` 同样；而 `updatePluginConfig` / `testPluginConfig` 走 `applyPluginConfig`。结果是：按清单声明的默认值只在控制台保存过一次之后才存在。 |
| 派发把同一对象传给所有观察者 | 属实 | `callHook` 循环中把同一个 `payload` 引用交给每个插件，没有任何只读约束。 |
| `ctx.http.requestJson` 语义不全 | 属实 | 非 2xx 直接 `throw new Error('HTTP ' + status)`（字符串错误，插件只能正则解析状态码）；`redirect: 'follow'`；先 `arrayBuffer()` 整块读完再判 256 KiB 上限。 |
| 出站回执覆盖不全 | 属实 | `onAfterSend` 只在 `sendToQQ` 的文本步骤触发；`sendNoticeTo`、`sendOwnerDirect`、`POST /api/test-send` 直接 `callPrimitive('message.send')`，绕过 `sendAction`，回执与插件改写都看不到。 |
| 核心存在平台硬编码 | 属实（评估未列） | `sendOwnerDirect()` 写死 `conversation: { type: 'private', … }` 与 key `qq:private:<id>`。内核别处都已按 `platform.yml` 的 `conversationTypes` 解析（`ownerPrivateKey()` 就是），这一处是漏网的平台绑定。 |

评估文档的隔离复现三点（观察钩子双调用、激活收不到默认值、人物插件收到包装后返回空）都能在代码上直接对上，结论采纳。

### 1.2 现状里的结构性成因

三处设计选择导致了上面几乎所有问题：

1. **一个钩子承担两种角色**。`onInbound` 既是「告诉我发生了什么」又是「你可以改这条消息」，于是同一份逻辑被两处调用，载荷还不同。`builtin-plugins/slang` 正是这个含混的产物：它声明了 `onInbound` 却没有 `inbound:filter` 权限，本质是观察者。
2. **观察点放在了处理流程的中段**。通知在「解析完、还没决定要不要」的位置发出，所以它看到的既不是原始消息（缺字段），也不是最终消息（后面还会被改、被丢）。
3. **物理发送没有单一收口**。`sendAction` 已经是大部分路径的收口，但文本回复、系统通知、管理通道、控制台测试发送各自保留了直连 `callPrimitive('message.send')` 的旧路，回执自然覆盖不全。

## 2 目标契约

### 2.1 代际与清单

`apiVersion: 4`。钩子闭集收缩为四个：

| 钩子 | 权限 | 语义 |
| --- | --- | --- |
| `ctx.conversations.read / subscribe` | `conversations:read` | 对已提交的会话记录做分页、增量、精确读取或订阅。见[对话数据流](LOGS_AND_CONVERSATIONS.md) |
| `onEvent` | `events:observe` | 只读观察。`events` 声明订阅哪些类型。 |
| `onInboundFilter` | `inbound:filter` | 规定阶段改写入站正文，可整条丢弃。 |
| `onOutboundTransform` | `outbound:transform` | 规定阶段改写出站段，可整条丢弃。 |
| `onShutdown` | — | 退出前的最后一次清理。 |

清单新增 `events` 顶层字段（数组，元素取自事件类型闭集）。规则：

- 声明 `onEvent` 必须声明非空 `events`；声明 `events` 必须声明 `onEvent`。二者缺一即清单非法。
- `events` 里的类型必须是已知类型；未知类型报错，不做前缀通配。
- 未订阅的类型不会派发给该插件（内核按订阅建索引，不是派发时过滤）。
- 钩子与权限的对应关系在清单校验阶段全部判完：`onInboundFilter` 缺 `inbound:filter`、`onOutboundTransform` 缺 `outbound:transform`、`onEvent` 缺 `events:observe`，都是清单错误，而不是运行时静默忽略。

推荐使用 `onEvent` 的插件不要申请 `inbound:filter`；想改写就别靠观察钩子的返回值——这条边界由类型系统与清单校验共同保证。

### 2.2 事件封套

所有事件共用一个外层结构，由宿主从已经过校验（`validateUnifiedEvent`）的内部对象投影而来：

```json
{
  "version": 1,
  "type": "message.received",
  "eventId": "evt-9f2c4a71b3d8e506",
  "sessionKey": "qq@main:group:123456",
  "address": { "platform": "qq", "account": "main", "conversation": { "type": "group", "id": "123456" } },
  "observedAt": "2026-12-12T09:24:00.000Z",
  "data": {
    "source": "live",
    "messageId": "p-42",
    "occurredAt": "2026-12-12T09:23:58.310Z",
    "author": { "id": "10001", "name": "星苒", "role": "member" },
    "text": "我们下周继续。",
    "atSelf": false,
    "quoteTargetIsSelf": false,
    "segments": [
      { "type": "reply", "data": { "messageId": "p-41" } },
      { "type": "text", "data": { "text": "我们下周继续。" } }
    ]
  }
}
```

字段约束：

- `version`：封套版本，恒为 `1`。与 `apiVersion` 是两件事：前者描述事件形状，后者描述插件 API 代际。
- `type`：闭集，见 §2.2.1。
- `eventId`：字符串，两种前缀。「稳定」形如 `evt-<16 位十六进制>`，由 `type + address + 消息/尝试身份` 推导，同一事实的实时入站、历史补收、插件重试得到同一个 id；「仅本次观测」形如 `obs-<递增序号>`，宿主拿不到稳定身份时使用。前缀本身就标明可用范围，不再额外加布尔标记。
- `sessionKey`：会话 key；连接事件为 `null`。
- `address`：`{ platform, account, conversation: { type, id } }`，全部由宿主从已验证的平台实例得出，插件不解析 key。
- `observedAt`：宿主看到这条事实的时间（ISO 8601）。
- `occurredAt`：平台提供并经校验的发生时间；平台没给就是 `null`。**不再用宿主补的时间冒充平台时间**——为此 `validateUnifiedEvent` 要在事件上保留时间来源（`timeSource: 'platform' | 'host'`），补出来的值只供宿主调度使用。
- `data`：按类型投影，见下。

派发前整个封套 `deepFreeze()` 一次，所有订阅者共享这同一个冻结对象。共享本身不是问题（冻结即为只读），逐插件克隆只会增加开销。

#### 2.2.1 类型闭集

| 类型 | 触发点 | `data` |
| --- | --- | --- |
| `message.received` | 消息被记进会话流之后 | `source`（`live`/`history`）、`messageId`、`occurredAt`、`author{id,name,role}`、`text`、`atSelf`、`quoteTargetIsSelf`、`segments` |
| `message.delivery` | 一次物理发送尝试结束时 | `attemptId`、`status`（`accepted`/`failed`/`unknown`）、`messageId`、`origin`（`reply`/`notice`/`plugin`/`console`/`task`）、`handle`、`step`、`segments`、`error{code,message}` |
| `member.joined` / `member.left` / `member.updated` | 平台通知经 `src/platforms/events.mjs` 归一后 | `member{id,name,card}`、`actor{id}`（能判定时） |
| `connection.opened` / `connection.closed` | 入站连接状态变化 | `reason`（自由文本，可空） |

`message.received` 的 `segments` 是**经策略后**的有效段：

- 入站过滤改了正文时，`segments` 重建为 `[{ type: 'text', data: { text } }, …原非文本段（保持相对顺序）]`，保证 `text` 与 `segments` 说的是同一件事。
- 段数据按类型白名单投影：`text`→`text`、`mention`→`target`、`reply`→`messageId`、`forward`→`id`、`file`→`name`、`image`/`voice`/`video`/`sticker`/`card`/`poke`→ 仅 `type` 与有界标量（时长、大小）。`file`/`url`/`path`/`base64` 一律不出去。
- `ext.raw`、平台原始 HTTP 回执、本机文件路径、凭据继续留在宿主内部。

`message.delivery` 的 `status` 判定：

- `accepted`：平台网关接受了这次调用，带回 `messageId`（可能为 `null`，取决于平台）。
- `failed`：明确失败（准入拒绝、段校验失败、平台返回错误）。
- `unknown`：超时等无法确认结果的失败。宿主对所有超时类错误统一打 `code = 'outbound_timeout'`，据此判定。

排队中、被策略丢弃、方案里未尝试的步骤**不产生** `message.delivery`，只落审计（`outbound-denied` / outbox 自身的失败台账）。方案级 `onSettled` 继续归 outbox 内部使用。逐条回执与方案句柄是两层不同的东西：`handle`/`step` 只是把两层对上的引用，不是方案状态的替代。

### 2.3 入站过滤

```js
// 输入
{ sessionKey, address, source, text, textContent, author, at, atSelf, quoteTargetIsSelf }
// 输出（任选其一）
undefined | null                      // 不改
{ text: '改写后的正文' }               // 替换正文（上限 4000 字）
{ drop: true }                        // 整条丢弃
```

- 只调用一次，只有声明了 `onInboundFilter` 且有 `inbound:filter` 权限的插件参与，按插件 id 字典序链式执行，后一个拿到前一个的结果。
- 删除全局开关 `plugins.filters.inbound`：改写是否生效由「插件已启用 + 权限已授予」唯一决定。双重开关让「配置说开着」与「实际生效」变成两个真相，撤掉插件本身就是最直接的总闸。
- 过滤发生在**记进会话流之前**，因此被丢弃或改写的正文不会流入观察事件。
- 异常与超时：保留上一步结果并记审计，主链继续（现状语义，明确写进文档）。

### 2.4 出站改写与投递回执

```js
// 输入
{ sessionKey, address, origin, segments, part: { index, total } | null, handle, step, attemptId }
// 输出（任选其一）
undefined | null           // 不改
{ segments: [...] }        // 替换段（过 normalizeSegments 复校）
{ drop: true }             // 这条不发
```

- 合并 `onReplyDecorate` 与 `onOutbound`：两者本来就是「在降级前改这条出站消息」，只是一个能改文本、一个能改段。合并后统一按段表达，`part` 只描述「这是被拆分出的第几段」，不再有单独一套文本钩子。
- 位置固定在 `sendAction()`：先 `onOutboundTransform` → 再段校验 → 再能力降级 → 再审计 → 再 `dispatchSend`。插件拿不到「已降级」的段，无法用改写绕过能力声明。
- 改写后的文本仍要过一次敏感信息审计（现有 `sendToQQ` 里的复检上移到这里），不能借改写绕过。
- 目标会话、重试资格、平台能力由宿主决定，插件只能改内容。

### 2.5 提示词节点同轮准备

节点注册新增可选 `prepare`：

```js
ctx.prompt.register({
  id: 'people.presence',
  parent: 'people',
  when: { profiles: ['wake'] },
  // 真实唤醒前执行，返回本轮专属数据；不执行时 render 拿到 undefined
  prepare: async ({ sessionKey, reason, trigger, budgetMs, signal }) => { … },
  // 保持同步，读 prepare 的结果
  render: (ctx) => ctx.prepared?.['people.presence'] ?? '',
});
```

- 执行点：`deliverPromptNow()` 里 `settleIngestV2()` 与 `personaWarm()` 之后、`assemblePrompt()` 之前。触发消息与快照已确定，准备结果只属于本回合。
- 只对**本次会渲染**的节点执行（同一棵 `buildPromptTree()` 结果先算好，`prepare` 与 `assemble` 复用，避免构建两次）。
- 总期限 `prompt.prepareBudgetMs`，默认 700 ms（范围 0–5000，0 表示不准备）。所有节点的 `prepare` 并发执行，共用这一个截止时间；单节点超时按空结果处理，不拖住整轮。
- 迟到结果丢弃：核对比对 `isCurrentSession(key, sessionId)` 与插件代际，回合结束后返回的结果不进入任何上下文。
- 结果放在 `ctx.prepared[nodeId]`，深冻结，只有该节点自己声明消费；节点之间不共享。
- 取消：宿主传 `AbortSignal`，节点里的 `ctx.http.request` 直接接收同一个 signal。
- 预览（`promptPreview`）不执行 `prepare`：只读、不发外部请求，`ctx.prepared` 为空对象。

`onBeforeWake` 与内核里的 `beforeWake()` 一并删除。它从未进入真实唤醒路径，留着只会继续误导插件作者。

### 2.6 ctx 能力与权限

`KNOWN_PERMISSIONS` 在现有 17 项上增加 `outbound:transform`（18 项），其余不变：

| 权限 | 能力 | 与钩子的关系 |
| --- | --- | --- |
| `events:observe` | `onEvent` | 必需 |
| `inbound:filter` | `onInboundFilter` | 必需 |
| `outbound:transform` | `onOutboundTransform` | 必需（新增；现状 `onOutbound` 不需要任何权限） |
| `prompt:provide` | `ctx.prompt.register` | 覆盖 `prepare` |
| `member:read` | `ctx.members.list` | 与成员事件无关：一个是名录查询，一个是事件流 |
| `wake:request` | `ctx.wake.request` | 插件想让模型开口时走这里，不再靠事件返回值 |

其余能力（`state:store`、`http:request`、`message:send`、`command:register`、`persona:provide`、`task:provide`、`adapter:provide`、`transport:provide`、`agent:provide`、`agent:ask`、`action:register`、`console:page`）保持现状。属性存在性即权限：没申请的属性根本不存在。

### 2.7 配置唯一出口

`applyPluginConfig(schema, raw)` 在四个位置统一使用：

1. 构建实例：`activate(ctx)` 的 `ctx.config`。
2. 插件 transport / agent provider 的 `create(config)`。
3. `updatePluginConfig` / `testPluginConfig`。
4. 安装演练（装完先按清单校验一遍配置，失败就不落盘）。

规则：校验失败即 `invalid`，不进入 `activate`；`entry.config` 存的就是这份填好默认值、深冻结的对象，`detail()` 原样返回。控制台表单、插件读到的值、落盘值三者一致。

### 2.8 派发与隔离

- **代际**：每次构建实例递增 `entry.generation`。派发前捕获代际，回调返回后再核对一次；一个已被重载的旧实例迟到的结果直接丢弃，不写入任何状态。
- **观察队列**：`onEvent` 的派发不进入收发等待链。每个插件一条有界 FIFO（默认 256 条，`limits.observeQueue` 可调），按插件串行以保持顺序；满了丢最旧的并累加计数，超时与丢弃写 `observe-dropped` 审计（只记类型与条数，不带正文）。
- **冻结**：事件封套深冻结后共享；改写类钩子传的是浅拷贝，插件之间互不影响。
- 内核对所有代际、条数、超时都只记审计与计数，不打日志刷屏。

### 2.9 网络

`ctx.http.requestJson` 改名为 `ctx.http.request`，返回**结果对象而不是抛 HTTP 错误**：

```js
const res = await ctx.http.request(url, {
  method: 'GET', headers, body, timeoutMs, signal,
  redirect: 'manual',        // 默认不跟随
  maxBytes: 256 * 1024,
});
// res:
// { ok, status, headers: { etag }, body: string, json: any|null,
//   error: { code, message } | null }
```

- `ok` 只在 2xx 为真；`status` 永远是数字（网络层失败时为 `0`）。
- 空体（204、304）→ `json: null`，`status` 保留。
- 稳定错误码：`blocked_url`、`network`、`timeout`、`aborted`、`redirect`、`too_large`、`invalid_json`。插件按 `error.code` 分支，不再从 `HTTP 410` 这类字符串里正则。
- 默认 `redirect: 'manual'`（不跟随）。显式传 `follow` 时每次跳转都重新过地址校验，最多 3 跳。
- 大小上限在读取过程中执行（流式累加，超限立即 abort），不再整块读完再判。
- `signal` 由调用方传入（`prepare` 会传宿主的取消信号），与 `timeoutMs` 取先到者。

## 3 生产接线

### 3.1 入站

```
实时入站 ─┐
历史补收 ─┴→ 归一校验 → 准入 → 控制类分流（审批/命令）→ onInboundFilter
                                                          ↓
                                              记进会话流（appendSocialV2Message）
                                                          ↓
                                          message.received 派发（只读，离开等待链）
```

改动点：

- 去掉 `if (!plainContent && !quoteTargetIsSelf) return;`。纯媒体、纯引用消息按结构化消息处理：`textContent` 由 `segmentsToText` 给出占位（`[图片]` 等），照常记账、照常派发。
- 观察点从「通知 + 过滤之前」移到「记账之后」。三处 `appendSocialV2Message` 调用（定时静默、手动静默、主路径）统一改走一个 `commitSocialV2Message()` 包装：它负责落记录并派发 `message.received`。这样「允许记账的静默消息」也有事件，「关掉静默记录」的消息没有。
- 被审批、命令、未准入、策略丢弃的消息不产生事件——它们本来就没进会话流。
- 补收与实时共用同一个提交入口；`data.source` 区分来源，`occurredAt` 取平台时间（`validateUnifiedEvent` 保留来源），`messageId` 与实时一致，因此 `eventId` 也一致，插件可以按身份去重。补收不再需要 `backfill` 布尔标记。

### 3.2 出站

所有物理发送收敛到 `sendAction(address, segments, opts)`：

| 调用点 | `origin` | 处理 |
| --- | --- | --- |
| `sendToQQ` 文本步骤 | `reply` | 改为 `sendTextByKey(…)`，去掉 `decorateReply`，`part` 由拆段序号与总数给出 |
| `sendNoticeTo` | `notice` | 改走 `sendAction` |
| `sendOwnerDirect` | `notice` | 改走 `sendAction`，会话 key 用 `ownerPrivateKey()`，不再写死 `'private'` / `qq:` |
| `sendPluginMessage`（`ctx.message.send`） | `plugin` | 已走 `sendAction` |
| outbox 步骤（媒体、语音、`say`） | `task` | 已走 `sendAction`，补传 `handle`/`step` |
| `POST /api/test-send` | `console` | 改走 `sendAction`（准入与敏感信息校验保持在前面） |

`message.delivery` 在 `sendAction` 内生成：`attemptId` 每次调用新生成，成功/失败/超时按 §2.2.1 判定，`segments` 用 `dispatchSend` 返回的 `degraded`（真正发出去的段）。

### 3.3 唤醒

`deliverPromptNow()`：

```
settleIngestV2 → personaWarm → 取触发消息/快照 → buildPromptTree
   → plugins.preparePrompt({ tree, key, sessionId, reason, trigger, budgetMs, signal })
   → assemblePrompt({ tree, ctx: { …wakeCtx, prepared } })
   → isCurrentSession 复核 → 投递
```

`promptPreview` 复用同一个 `buildPromptTree`，但不执行 `prepare`，`ctx.prepared` 为空对象。

### 3.4 连接与成员

- `sessionEventOfStatus()` 产出 `connection.opened` / `connection.closed`，`sessionKey: null`，`address` 保留平台与账号。
- `platformEventOfNotice()` 继续产出中立成员事实（`member.joined` / `member.left` / `member.updated`），由封套构建器包装后派发。
- 生产端不再从插件返回值取 `streamText` / `wake`。成员变化的**事实入流**由宿主政策生成：`trigger.events.member`（映射平台声明的 `memberJoin` 事件），默认开启；写进会话流的是从事件本身得出的一句话（`[加入] 名称（id）加入了本会话`），不需要插件表达意见。是否打断模型由插件用 `ctx.wake.request` 决定。

## 4 核心 / 平台边界

| 位置 | 性质 |
| --- | --- |
| `src/plugins/event-envelope.mjs`（新增） | 核心。事件类型闭集、封套构建、字段白名单投影、`eventId` 推导、深冻结。不认识任何具体平台。 |
| `src/platforms/events.mjs` | 平台适配边界。把平台通知翻成中立事实（`member.*`），把连接状态翻成 `connection.*`。中立名称是契约，映射表只在这里。 |
| `src/plugins/kernel.mjs` / `host-api.mjs` / `manifest.mjs` / `config-schema.mjs` | 核心。钩子分发、权限、配置、网络、代际与队列。 |
| `src/runtime/prompt-nodes.mjs` / `prompt-assemble.mjs` | 核心。节点 `prepare` 的声明与校验；装配仍是纯同步函数。 |
| `src/bridge.js` | 核心。三个接线点（入站提交、出站收口、唤醒准备）。任何平台差异都必须来自 `platform.yml` 或适配器，不得在桥接里出现平台名。 |
| `profiles/platforms/<id>/platform.yml` | 平台声明。`events`、`conversationTypes`、`capabilities` 决定这个平台能产生哪些事件、哪些会话形状。 |

本次唯一需要动到平台侧的是：`sendOwnerDirect` 改用 `ownerPrivateKey()`（依赖 `conversationTypes`，已经存在），以及成员事件的中立名继续由 `src/platforms/events.mjs` 承担。**其余改动全部在核心侧**，不新增平台分支。

## 5 移除清单

以下概念在改动落地后不存在，代码、注释、配置模板、控制台、文档里都不再出现：

- 钩子 `onInbound`、`onOutbound`、`onReplyDecorate`、`onAfterSend`、`onPlatformEvent`、`onBeforeWake`。
- 内核方法 `notify`（按钩子名派发的通用通道）、`beforeWake`、`decorateReply`、`decorateOutbound`、`filterInbound` 的旧语义。替换为 `emitEvent` / `dispatchInboundFilter` / `dispatchOutboundTransform` / `preparePrompt`。
- 配置项 `plugins.filters.inbound` 及其控制台开关。
- 事件类型 `session.connected` / `session.disconnected`。
- `onPlatformEvent` 返回值 `{ streamText, wake }` 与 `{ activity }`。
- `ctx.http.requestJson`。
- 文档里的 `ctx.memory`、`ctx.prompt.registerBlock/decorate/override`。

不留兼容层：不做旧钩子到新钩子的适配，不做旧配置键的读取与提示，不做旧事件类型的别名。清单 `apiVersion` 不等于 4 的插件直接 `invalid`，控制台显示原因。

## 6 自带插件

### 6.1 `people`

- 清单：`apiVersion: 4`；`hooks: ["onEvent"]`；`events: ["message.received", "member.joined", "member.left", "member.updated"]`；权限去掉 `inbound:filter`，保留 `events:observe` / `member:read` / `wake:request` 等。
- `onEvent(event)`：
  - `message.received` → `store.observeMessage({ sender: event.data.author, sessionKey: event.sessionKey })`，保留现有一小时一次的保留策略清理，触发条件改用 `event.data.source === 'live'` 之外的判断逻辑不变。
  - `member.*` → `store.recordMemberEvent(...)`（入参改为中立事实对象），按 `joinEvents.wakeOn` / `leaveEvents.wake` 决定是否 `ctx.wake.request({ sessionKey, reason: 'memberEvent' })`。
  - 不再返回任何值：流提示由宿主政策生成。
- 提示词节点保持不变（`people` / `people.presence`），`render` 读 `ctx.config`（现在是填好默认值的冻结对象）。

### 6.2 `slang`

- 清单：`apiVersion: 4`；`hooks: ["onEvent"]`；`events: ["message.received"]`；权限加 `events:observe`。
- 观察回调改为读封套：`sessionKey`、`data.text`、`data.author.id`、`data.source`。历史补收的消息继续不学习（`data.source === 'history'` 直接跳过）。
- 其余（学习、研究、控制台、动作）不动。

### 6.3 `memory`

- 只有清单 `apiVersion: 4`；它不使用任何钩子。

## 7 测试与门禁

需要同步修改：

| 文件 | 改动 |
| --- | --- |
| `scripts/test-plugin-kernel.mjs` | 夹具全部改用新钩子与 `events` 声明；新增「一个只读插件只收到一次同一形状的事件」「同一封套对象冻结」「代际过期结果被丢弃」「观察队列满时丢最旧并计数」 |
| `scripts/test-manifest-prompt.mjs` | `apiVersion` 断言改 4；新增 `events` 与 `onEvent` 配对校验、未知事件类型、缺权限三组用例 |
| `scripts/test-people-plugin.mjs` | 直接调 `onEvent(封套)`；新增「生产包装与消费者形状一致」用例（用真实封套构建器构造） |
| `scripts/test-builtin-plugins.mjs` | `slang.hooks.includes('onEvent')` |
| `scripts/audit-bridge-harness.mjs` | 假内核的 `decorateOutbound` / `decorateReply` 改为 `dispatchOutboundTransform` / `emitEvent` |
| 新增 `scripts/test-plugin-event-contract.mjs` | 封套投影、`eventId` 稳定性（实时与补收同一 id）、媒体段白名单、`message.delivery` 三态 |
| 新增 `scripts/test-plugin-http.mjs` | 401/409/410/503、连接失败、重定向、超限、取消、非 JSON 各有可判定结果 |

门禁：`npm run test:plugin`（加入上述两个新脚本）、`npm run verify:imports`、`npm run docs:index:check`。

## 8 文档

| 文档 | 改动 |
| --- | --- |
| `docs/spec/PLUGIN_KERNEL.md` | 全面重写 §3–§7：`apiVersion 4`、18 项权限、四个钩子、`events` 字段、封套、`ctx.prepared`、`ctx.http.request`、`sendAction` 收口；删掉 `ctx.memory` 与旧方法名 |
| `docs/spec/PLUGIN_MARKET.md` | 核对清单校验条款（当前没有 `apiVersion` 约束以外的差异，确认后按需补一句） |
| `docs/design/PLUGIN_SYSTEM_SPEC.md` | §2 清单示例与校验表更新为 4 |
| `docs/design/PEOPLE_PLUGIN_SPEC.md` | §2.1 `onPlatformEvent` 一节改写为 `onEvent` + 宿主政策生成流提示 |
| `builtin-plugins/slang/GUIDE.md`、`builtin-plugins/people/GUIDE.md` | 钩子名称与行为描述 |
| `CHANGELOG.md` | 追加本次条目（不改历史条目） |

文档目录变化后跑 `npm run docs:index`。

## 9 实施批次

四个批次，每批独立可验收、可提交：

| 批次 | 内容 | 通过条件 |
| --- | --- | --- |
| 1 契约与内核 | `event-envelope.mjs` 新增；`manifest.mjs`（钩子、`events`、权限、配对校验）；`kernel.mjs`（派发、代际、队列、配置出口、`preparePrompt`）；`host-api.mjs`（`ctx.prepared` 透传、`ctx.http.request`）；`config-schema` 接入启动路径；`config.mjs` 移除 `filters.inbound` | 内核层面：只读插件只收到一次同一形状事件；启动与保存的配置一致；`apiVersion 3` 的清单被判非法；`ctx.http.request` 的七种失败各有稳定码 |
| 2 消息入口与回执 | `bridge.js`（`commitSocialV2Message`、纯媒体、出站收口、`message.delivery`）、`src/user-side/event.mjs`（时间来源）、`src/platforms/events.mjs`、`config.example.json`、控制台插件设置页 | 实时与补收同一条消息得到同一 `eventId`；四类发送路径都产生回执；部分成功逐条准确 |
| 3 唤醒准备与自带插件 | `prompt-nodes.mjs`（`prepare` 校验）、`prompt-assemble.mjs`、`deliverPromptNow`、`people`、`slang`、`memory` | 快速查询在当轮注入；超时/异常时回合照常投递且另一会话看不到结果；预览不发外部请求；成员事件在真实链路生效 |
| 4 文档与门禁 | §7、§8 全部条目 | `npm run test:plugin`、`verify:imports`、`docs:index:check` 全绿 |

## 10 验收回放

| 场景 | 预期 |
| --- | --- |
| 接收与补收同一条消息 | 同一 `eventId`；`data.source` 不同；`occurredAt` 来自平台；引用目标与媒体描述保留 |
| 纯图片消息 | 记账并派发 `message.received`，`text` 为占位、`segments` 带 `image` |
| 入站过滤改写 | 观察事件里的 `text` 与 `segments` 一致，看不到改写前正文 |
| 命令 / 审批 / 未准入 | 不产生 `message.received` |
| 静默（记录开启 / 关闭） | 开启时产生事件，关闭时没有 |
| 发送部分成功 | 第一段 `accepted`、第二段 `unknown`、第三段无回执但落审计 |
| 成员事件 | 生产端与 `people` 共用同一封套；流提示由宿主生成；`people` 只发唤醒请求 |
| 同轮上下文 | 快速查询注入当轮；超时、异常、会话重置、插件重载都只影响那一轮的准备结果 |
| 配置 | 启动 / 保存 / 安装三处得到同一份规范化配置；坏配置报同样的字段路径 |
| 网络 | 401/409/410/503、连接失败、重定向、大响应、取消分别有可判定结果 |
| 平台 | 多平台并存时 `sendOwnerDirect` 发到 owner 自己的地址；无 `sessionKey` 的连接事件不进入会话流程 |

## 11 本次不纳入

- 宿主侧持久化事件队列（当前依赖补收覆盖）。等实际丢失率有数据再说。
- `request.received`（加好友 / 入群邀请）事件。封套是加法扩展，需要时补一个类型即可。
- 媒体字节或带凭据 URL 的取数契约。观察事件只给受限描述，取数另设接口。
- 插件级沙箱、插件安装 npm 依赖、任意事件总线。