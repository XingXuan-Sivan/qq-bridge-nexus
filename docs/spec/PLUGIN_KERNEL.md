# 桥接插件内核（现行契约）

> 插件是跑在桥接进程里的 `.mjs` 模块，只能通过 `ctx` 触碰桥接，不能访问 MCP、DSH 或 `src/` 里的内部对象。
> 动手写插件的分步教程见 [`docs/guides/PLUGIN_AUTHORING.md`](../guides/PLUGIN_AUTHORING.md)；契约冲突时以本文为准。
> 设计过程见 `docs/design/PLUGIN_SYSTEM_REFACTOR.md`，实现细节见 `docs/design/PLUGIN_SYSTEM_SPEC.md`；两者与本文冲突时，以本文（代码契约）为准。
> 内核文件都在 `src/plugins/`；测试入口 `npm run test:plugin`。

## 1 三个目录，三样东西

| 路径 | 是什么 | 谁改动 |
| --- | --- | --- |
| `builtin-plugins/<id>/` | 系统自带插件（随仓库分发、不可卸载）：`soulkit-memory`（Soulkit 记忆）、`media-av`（音视频处理）、`slang`（黑话词库） | 开发者，跟着代码走 |
| `plugins/<id>/` | 安装的插件（`plugins/` 本身不入库，卸载进 `state/_trash/`） | 控制台安装/卸载，或手动放目录 |
| `src/plugins/` | 内核实现，不是插件 | 内核开发者 |
| `state/plugins/<id>/` | 插件的运行数据（`ctx.state`、来源清单 `origin.json`） | 内核 |

一个插件目录必须自包含：清单、入口、图标、说明文档、自带页面都在目录里，不读目录外的文件。

## 2 目录与包内文件

```
builtin-plugins/<id>/          # 或 plugins/<id>/
├── plugin.json               # 清单，唯一入口
├── index.mjs                 # 入口，见 files.main
├── icon.svg                  # 图标，见 files.icon
├── GUIDE.md                  # 说明文档，见 files.detail
└── console/                  # 自带页面，见 files.console
    └── index.html
```

清单里的 `files` 四指针是包内相对路径；`resolvePackageFile(dir, rel)` 只接受包内普通文件（拒 `..`、绝对路径、符号链接），越界即视为没有这个文件。

图标（`files.icon`、侧栏菜单与控制台里的图标）统一由 `public/console/components/icon/` 渲染：`iconHtml()` 按 `{glyph}|{svg}|{src}|{font}` 四种来源产出标记，尺寸只有 `xs/sm/md/lg` 四档（18/24/32/36），控件里不写死像素。svg 走**内联渲染**——控制台把 data URL 解码成 svg 文本塞进页面（`<img>` 承载不了 `currentColor`，所以不用 `<img>`），因此插件图标要按 `currentColor` 画（`stroke`/`fill` 用 `currentColor`），深浅主题才各自可见；固定深色的图标在暗色主题下会糊进背景。png/jpg/webp 按原色显示、不随主题变化。图标字形与内建图形（时钟、日历、垃圾桶等）都登记在同一个组件里，页面不再各自内联一份 `<svg>`。

## 3 清单（`plugin.json`，`apiVersion: 4`）

```json
{
  "id": "soulkit",
  "name": "soulkit",
  "version": "1.0.0",
  "apiVersion": 4,
  "description": "从 soulkit 读取人格正文。",
  "tags": ["soulkit", "persona", "memory"],
  "platforms": ["qq", "telegram"],
  "coreVersion": ">=0.5.0,<1.0.0",
  "files": { "main": "index.mjs", "icon": "icon.svg", "detail": "GUIDE.md", "console": "console/index.html" },
  "permissions": ["roles:read", "http:request", "console:page"],
  "hooks": ["onShutdown"],
  "configSchema": { "type": "object", "properties": {} },
  "ui": { "menus": [{ "label": "人格", "group": "chat", "order": 8000, "icon": "☺" }] }
}
```

字段规则：

| 字段 | 规则 |
| --- | --- |
| `id` | `^[a-z][a-z0-9-]{1,39}$`，必须等于目录名 |
| `name` / `description` | 非空；`name` ≤60、`description` ≤200 |
| `version` | 严格 `x.y.z`（不允许预发布后缀） |
| `apiVersion` | 必须是 `4` |
| `enabledByDefault` | 可选布尔值，默认 `true`。仅内置插件在未设置 `plugins.plugins.<id>.enabled` 时使用。仅配置插件参数不会改变开关，控制台保存的启停选择优先。 |
| `tags` | 0–8 个，每个 1–24 字；分类不写进包，留给市场索引 |
| `platforms` | 0–8 个平台 id（`^[a-z][a-z0-9_-]{0,31}$`），与 `src/platforms/` 下的通道同名；不写表示所有平台 |
| `coreVersion` | 桥接版本区间：逗号分隔的且（如 `>=0.5.0,<1.0.0`），单段可省略比较符表示等于；不写表示所有版本 |
| `files` | 只认 `main`/`icon`/`detail`/`console` 四个槽；`main` 必填且存在 |
| `files.icon` | `.svg/.png/.jpg/.jpeg/.webp`，≤32 KiB |
| `files.detail` | `.md/.markdown`，≤256 KiB |
| `files.console` | `.html`，声明了就要申请 `console:page` |
| `permissions` | 可用权限见 §4 |
| `hooks` | 只认 `onEvent`、`onInboundFilter`、`onOutboundTransform`、`onShutdown` |
| `events` | 0–7 个事件类型（见 §6），无通配；声明即订阅 |
| `configSchema` | `type: "object"` + 标量或一层嵌套对象属性；类型只有 string/number/integer/boolean/array/enum/object |
| `actions` | 可选动作组：`{ key, label, ops[] }`；`key` 是 `^[a-z][a-z0-9_]{1,31}$` 且全局唯一，`ops` 1–20 个且不重复；声明即要求 `action:register`，必须与 `ctx.actions.register` 的注册一模一样 |
| `prompt` | 只有 `blocks`：每项 `{ id, label, when }`，必须与 `ctx.prompt.register` 注册的节点 id 一一对应，且声明 `prompt:provide` |
| `ui.menus` | 声明了就要有 `files.console` + `console:page`；`group` ∈ `admin`/`chat`/`ext`，`order` 0–9999，`label` 1–12 字，≤4 条；`icon` 是字形（≤4 码元，缺省 `◈`）或包内 `.svg` 相对路径（≤32 KiB） |

钩子、事件与权限的联动是硬校验，写了一半的配置不会被静默容忍：

- `onEvent` ⇔ `events` 非空，且申请 `events:observe`；
- `onInboundFilter` → `inbound:filter`；
- `onOutboundTransform` → `outbound:transform`；
- `prompt.blocks` → `prompt:provide`；
- `files.console` / `ui.menus` → `console:page`。

未知顶层键、未知权限、`apiVersion` 不是 4、`files` 指向不存在的文件、声明与注册对不上，都让该插件成为 `invalid`：其它插件照常运行，控制台显示原因。

## 4 权限

| 权限 | 换来的 `ctx` 能力 |
| --- | --- |
| `state:store` | `ctx.state`（`state/plugins/<id>/<name>.json`） |
| `http:request` | `ctx.http.request` |
| `message:send` | `ctx.message.send` |
| `command:register` | `ctx.commands.register` |
| `inbound:filter` | `onInboundFilter` 允许 `{ drop }` / `{ text }`（替换上限 4000 字） |
| `outbound:transform` | `onOutboundTransform` 允许返回段数组 / `{ segments }` / `{ drop: true }` |
| `events:observe` | 按清单 `events` 订阅，`onEvent` 收到事件封套 |
| `member:read` | `ctx.members.list` |
| `wake:request` | `ctx.wake.request` |
| `prompt:provide` | `ctx.prompt.register` |
| `media:provide` | `ctx.media.kind/locator/resolver/transformer/processor/renderer/generator`，见[媒体组件](../guides/PLUGIN_AUTHORING.md#媒体组件)。生成器还需管理员显式授权 |
| `conversations:read` | `ctx.conversations.read / subscribe`，按会话读取含正文的记录或订阅提交后的变更 |
| `roles:read` | `ctx.roles.list/read/resolve` |
| `roles:write` | `ctx.roles.create/update/rename` |
| `roles:delete` | `ctx.roles.delete` |
| `roles:assign` | `ctx.roles.assign` |
| `task:provide` | `ctx.scheduler.registerTaskType` |
| `adapter:provide` | `ctx.adapters.register/unregister` |
| `transport:provide` | `ctx.transport.register/unregister` |
| `agent:provide` | `ctx.agentPlatforms.register/list` |
| `agent:ask` | `ctx.agent.ask/session/info`（桥接的 Agent 调用，见 §9） |
| `action:register` | `ctx.actions.register`（Agent 工具，见 §9） |
| `console:page` | `ctx.console.route` + `files.console` + `ui.menus` |

`ctx.platforms` 不需要权限：它是当前启用的用户平台 id 列表（冻结数组），插件用它守卫自己的激活范围。

没申请的权限，对应属性**根本不存在**（越权调用是 `TypeError`，不是静默失败）。

## 5 生命周期与配置

1. 读 `config.json > plugins`（唯一配置源）。
2. 依次扫 `builtin-plugins/`、`plugins/`，同 id 时内置优先，超 `limits.maxPlugins` 截断。
3. 校验清单 → `import(main? v=mtime)` → `activate(ctx)` → 收集钩子/路由 → 核对声明与注册 → `commit` 为 `active`。
4. 运行期 `enable`/`disable`/`reload` 由内核串行执行；`reload` 先建新实例，成功才拆旧实例。
5. `shutdown`：`onShutdown` → dispose（2 s 上限）→ 逐项注销（命令、提示词节点、任务类型、适配器、transport、Agent provider、页面路由）。

状态只可能是 `active` / `disabled` / `invalid` / `failed` / `conflict` 之一；`invalid` 与 `failed` 不会自动重试。

配置项：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 内核总开关；关掉后所有插件停用 |
| `watch` | `false` | 开发用文件监听：只重载变更的那个插件，500 ms 内的连发合并成一次 |
| `limits.hookTimeoutMs` | `2000` | 单次钩子执行上限与未声明时限的页面接口默认值（100–10000） |
| `limits.maxPlugins` | `32` | 加载上限（1–128） |
| `limits.observeQueue` | `256` | 每个插件的事件队列长度（8–1024）；满了丢最旧的一条并记 `observe-dropped` |
| `limits.prepareBudgetMs` | `700` | 一次唤醒内所有节点 `prepare` 共用的总预算（100–5000）；超出的节点这一轮没有数据 |
| `audit.enabled` / `audit.maxBytes` / `audit.keep` | `true` / 5 MB / 3 | 插件审计日志 |
| `install.enabled` / `install.maxBytes` | `true` / 5 MB | 安装入口与包大小上限 |
| `market.indexes` / `active` / `tools` | 一条默认源 / 第一条 / `search` 开、`install` 关 | 索引源与 AI 工具开关，字段见 `CONFIGURATION.md` |
| `plugins.<id>` | — | 每个插件的启停与 `configSchema` 配置；字段内核不解释，原样交给插件 |

## 6 事件与钩子

### 6.1 事件

事件类型是闭集（`EVENT_TYPES`），新增类型是加法，不做前缀通配。封套形如：

```json
{
  "version": 1,
  "type": "message.received",
  "eventId": "evt-1a2b3c4d5e6f7788",
  "sessionKey": "qq:private:123",
  "address": { "platform": "qq", "account": "", "conversation": { "type": "private", "id": "123" } },
  "observedAt": "2026-12-12T03:04:05.000Z",
  "data": {}
}
```

| 类型 | 产生时机 | `sessionKey` | `data` |
| --- | --- | --- | --- |
| `message.received` | 一条消息记账之后（实时或补收） | 会话 key | `{ source: "live"｜"history", stable, messageId, occurredAt, author: { id, name, role }, text, atSelf, quoteTargetIsSelf, segments }` |
| `message.delivery` | 一次物理发送尝试有结果 | 会话 key | `{ attemptId, status: "accepted"｜"failed"｜"unknown", origin: "reply"｜"notice"｜"plugin"｜"console"｜"task", messageId, segments, error }` |
| `member.joined` / `member.left` / `member.updated` | 平台成员事件 | 群会话 key | `{ member: { id, name, card }, actor, memberId }` |
| `connection.opened` / `connection.closed` | 用户平台链路的连接与断开 | `null` | `{ reason }` |

- 封套深冻结，所有订阅者共享同一个对象。
- `eventId`：能从平台事实推出稳定身份时是 `evt-<sha1 前 16 位>`（实时、补收、重启后同一条消息得到同一个 id）；否则是本次观测序号 `obs-<n>`。前缀本身就是「这个 id 能不能跨实时/补收/重启对齐」的答案。
- `observedAt` 是宿主看到它的时间；`data.occurredAt` 只认平台给的时间，没有就是 `null`。
- `segments` 经投影白名单：文本只留 `text`，`mention` 留 `target`，`reply` 留 `messageId`，`forward` 留 `id`，`file` 留 `name`，其它媒体只留 `duration`/`size`/`width`/`height`/`seconds`。平台原始报文、本机路径、凭据不会进来。
- `accepted` 是「平台网关收下了」，不是「对方读了」；超时这类无法确认结果的失败是 `unknown`；被策略丢弃、排队中、根本没尝试的步骤不产生回执。

投递规则：

- 订阅 = 清单 `events` 里列出类型 + `events:observe` + `onEvent` 钩子，三者缺一即 `invalid`。
- 每个插件一条有界队列，按到达顺序串行处理；积压超过 `limits.observeQueue` 时丢**最旧**的一条并记 `observe-dropped` —— 观测者要的是最近的现场，静默丢弃会让插件以为这段时间没人说话。
- 重载或停用之后，旧实例队列里剩下的事件不再执行（按代际丢弃）。
- 生产链不等待 `onEvent`；插件慢或抛错只影响它自己。

### 6.2 钩子（四个）

| 钩子 | 触发点 | 能做什么 |
| --- | --- | --- |
| `onEvent(event)` | 有订阅的事件到达 | 只读（封套已冻结） |
| `onInboundFilter({ event, text })` | 消息交给 Agent 之前 | 仅 `inbound:filter`：返回 `{ drop: true }` 丢弃整条；或返回 `{ text }` 改正文（≤4000 字） |
| `onOutboundTransform({ sessionKey, address, segments, part, origin })` | 所有出站消息降级之前 | 仅 `outbound:transform`：返回段数组或 `{ segments }`；返回 `false` 或 `{ drop: true }` 丢弃这条消息 |
| `onShutdown()` | 内核关机 | 收尾，2 s 上限 |

- `onInboundFilter` 与 `onOutboundTransform` 按插件 id 字典序链式执行，后一个看到前一个的结果。
- 单次执行上限 `limits.hookTimeoutMs`；超时记 `timeout`、抛错记 `error`，然后继续主链：入站保留上一步文本，出站保留上一步段。
- 返回形状不认识就忽略 —— 改造失败不能让消息发不出去。
- 钩子不能往提示词里加内容：那件事只能通过 `prompt` 段注册节点，节点能被单独关掉、单独限额、随卸载撤销，钩子做不到这三点。

## 7 `ctx`

- 身份与环境：`ctx.id` / `ctx.version` / `ctx.log` / `ctx.config`（深冻结）/ `ctx.now()` / `ctx.random()` / `ctx.platforms`（当前启用的用户平台 id，冻结数组）。
- 状态：`ctx.state.read(name)` / `ctx.state.write(name, value)`，落 `state/plugins/<id>/<name>.json`，写入先落临时文件再原子改名。
- 名录：`ctx.members.list(sessionKey)` —— 只认群会话，返回 `[{ id, displayName, card, role }]`；读不到就是空数组，错误留在桥接日志。
- 唤醒：`ctx.wake.request({ sessionKey, reason, text })` → `{ ok, coalesced, error? }`。`reason` ≤80 字、`text` ≤500 字；同一会话的同一个 `reason` 30 秒内合并为一次。
- 内容面：`ctx.prompt`、`ctx.roles`、`ctx.commands`、`ctx.scheduler`、`ctx.adapters`、`ctx.transport`、`ctx.agentPlatforms`、`ctx.actions`、`ctx.agent`。
- 提示词节点：`ctx.prompt.register(definition)` 注册的是宿主同一个节点注册表里的一项，控制台显示注册结果，实际投递按 `when.profiles` 选择。节点字段：`id`、`label`、`parent`、`order`、`when: { profiles, reasons }`、`delivery: { channel, mode, fold }`、`section`、`render`、`prepare`。
  - `prepare({ sessionKey, reason, trigger, role, budgetMs, signal, report })` 在本次投递前并发跑，返回值放进 `ctx.prepared[node.id]`；超出 `limits.prepareBudgetMs`、抛错或被取消的节点，这一轮没有数据。`trigger` 是叫起这一轮的入站投影（字段见 `PROMPT_STRUCTURE.md` §2），时钟类唤醒为 `null`；`signal` 在会话被重置或退役时取消。
  - 节点可在空结果时调用 `report?.(code)`，只接收 `no-trigger`、`no-match`、`unbound`、`disabled`、`unavailable`、`timeout`。有正文时按实际渲染记账。`continuity` 同时覆盖段内续谈和回合内追加，后者仅在统计中称为 `midturn`。来源表按已受理的投递统计，排除不适用时机。预览返回 `blocks`，不调用 `prepare`，也不写台账。
  - 需要参与段内续谈的插件，在清单 `prompt.blocks` 与 `ctx.prompt.register` 中同时声明 `when: { profiles: ['wake', 'continuity'] }`。只在续谈时使用可仅填 `continuity`。段内新回合、向在途回合追加消息都使用 `continuity`。`reason` 可能仍是本次入站的具体原因，避免只匹配名为 `continuity` 的原因。新消息提供当轮 `trigger` 和已生效的人格 `role`。缺少合适的材料时返回空串，标签由宿主统一包装。
  - 在途追加沿用会话、角色变更校验及限时。退役或换角期间取回的结果不投递，后到的消息不会被先前的取数消费。续谈示例见 `scripts/test-prompt-trigger.mjs`。
  - 撤回时，宿主会使包含已定位原话或引用的待投快照失效。插件如果保留短期追问材料，也需要订阅 `message.revoked` 并使对应会话的在途查询失效。HTTP 请求即使在超时或取消后成功返回，也不得使用迟到的正文。已送达外部服务的原文遵守各服务的撤回与遗忘协议。见 `scripts/test-soulkit-prompt-journey.mjs`。
  - `render(ctx)` 在装配时同步跑，只读 `ctx.prepared` 与装配上下文，返回字符串。
  - 插件顶层节点不写 `order`（位次由插件区决定）；不能占用保留名；一个节点归谁由内核按来源填写，插件不能自报。
- 出站：`ctx.message.send(key, payload, options)` —— `payload` 只接受字符串、单个段或段数组；段校验、能力降级、`onOutboundTransform` 在内核里做完才发出去，返回 `messageId` 或 `null`。`options` 只认 `timeoutMs`；回执里的 `origin` 由宿主固定为 `plugin`、分片位置由宿主给 —— 插件不能自报这两项。
- 网络：`ctx.http.request(url, options)` 永远返回同一个结果对象，插件不必在「拿到了响应」与「抛了异常」之间分两条路走：

  ```
  { ok, status, headers: { etag, location }, body, json, error: { code, message } | null }
  ```

  - 只有 2xx 且未发生解析失败时 `ok` 为真；传输层失败时 `status` 是 `0`。
  - `error.code` 闭集：`blocked_url`（网址非法，或指向链路本地/元数据地址）、`network`（DNS/连接/TLS 失败，或读到一半断开）、`timeout`、`aborted`（调用方取消）、`redirect`（跟随跳转时落到不允许的地址，或超过跳转上限）、`too_large`（响应体超过 `maxBytes`，边读边限）、`invalid_json`（声明了 `json: true` 但正文不是合法 JSON）。
  - `timeoutMs` 200–30000（默认 5000）；`maxBytes` 1 KiB–2 MiB（默认 256 KiB）。
  - `redirect` 默认 `'manual'`：不跟跳转，3xx 与 `location` 原样返回；传 `'follow'` 时每次跳转都重新过地址校验，最多 3 跳。
- 页面接口使用 `ctx.console.route({ method, path, handler, timeoutMs?, maxBytes? })`。允许 GET、POST、PATCH、DELETE。路径以 `/` 开头且不含 `..` 或 `?`，挂在 `/plugin-api/<id><path>`。处理函数接收 `{ query, body, headers, signal }`，返回 `{ json }`、`{ text }` 或 `{ status }`。限时默认继承钩子设置，可按路由声明 100–60000 整数毫秒。响应体按 UTF-8 字节计量，默认 256 KiB，可声明 1 KiB 至 2 MiB。数值越界拒绝注册。路由超时返回 504，超时或卸载时取消信号。下游读取应传递该信号。写入可能已完成，超时后先核对结果，禁止自动重复写入。此处的时限不增加聊天取数预算。

## 8 控制台

- 列表：`GET /api/plugins`（含 `id/name/version/status/icon/tags/platforms/coreVersion/builtin/hasDetail/console/menus/hooks/...`）。
- 详情：`GET /api/plugins/:id`；说明文档原文 `GET /api/plugins/:id/detail`。
- 包内资源：`GET /api/plugins/:id/asset?path=<相对路径>`，只发白名单扩展名。
- 插件页面：`/console-ext/<id>/<files.console>`，插件接口 `/plugin-api/<id>/*`。
- 管理：`PATCH /api/plugins/:id/config`、`POST /api/plugins/:id/{enable,disable,reload,test}`、`DELETE /api/plugins/:id`、`GET|POST /api/plugins/:id/update`、`PATCH /api/plugins/settings`；全部要控制台令牌，不在智能体令牌白名单里。
- 市场：`GET /api/plugins/market`、`GET /api/plugins/market/detail`、`POST /api/plugins/market/{install,refresh}`、`GET|POST /api/plugins/market/indexes`；同样要控制台令牌。安装只有「按索引或地址取 zip」一条通道。

插件声明了 `ui.menus` 时，控制台会把它注册成**一个独立页面**：地址是 `#<插件 id>`，侧栏在对应分组多一个入口，面包屑取菜单的 `group`。侧栏只有一份数据源 `public/console/js/nav.js` 的 `BUILTIN_NAV`：系统项与插件项用同一个 `renderNav` 渲染、同一个 `navItemHtml` 结构、同一个 `order` 轴（系统项 10/20/…，插件项取 `ui.menus[].order`，缺省排在同组系统项之后），所以图标字号、选中态颜色、aria 属性不会两套。运行时注册在 `public/console/js/router.js` 的 `registerConsolePage(id, meta, hydrate)`：section 由路由器建进 `#mainContent`（单栏页面模型，见 `docs/spec/CONSOLE.md` §3.2），内容由 `app.js` 的 hydrate 塞入 iframe。插件被禁用、卸载或撤掉 `files.console` 时，页面与入口一起注销；当前正停在这个页面上会退回插件清单。

页面内容**整块归插件**：宿主只给一个撑满内容区的 iframe（`/console-ext/<id>/<files.console>`），不套卡片、不加标题或说明文字。详情页的「界面」标签展示同一页，同样不套卡片；详情页本体是两张卡（页头+标签条 / 标签正文），「界面」标签下第二张卡整体让位给 iframe。「界面」入口由 `files.console` 决定，与插件是否启用无关：插件卡片按钮常驻，未启用时置灰不可点；详情页「界面」标签常驻，未启用时标签页里只给说明、不加载 iframe（启用按钮在页头，不在标签页里另给一份）。启停或卸载后侧栏菜单与控制台状态即时同步，不需要手动刷新。

父页面把 `data-theme` 同步写进 iframe 文档，切换明暗即时生效；iframe 高度等于插件页**内容的底边**（同源沿 `contentDocument.body` 走一遍取最后一个可见块的下沿，跳过 `fixed`/`display:none`、穿进 `display:contents`；不用 `scrollHeight`——内容比视口短时它会被撑到视口高度，页面底部就留出一段空白），用 `ResizeObserver` + `MutationObserver` + 若干次延迟补测跟随内容变化，滚动发生在内容区，插件页内部不会出现第二条滚动条、也不会被固定高度截断。

弹窗按系统约定挂载：遮罩节点写在插件页 HTML 里，但 `openModal()` 打开时把它搬到**控制台文档的 `body`**（同源 iframe，`modal.js` 里做），关闭时搬回原文档。这样遮罩与内置页一样铺满整个窗口，而不是只盖住 iframe；样式由控制台已加载的 `modal.css` / `form.css` 提供，插件不需要自己写一套。Esc 键在父文档与 iframe 文档两边都监听。

插件页面是独立文档，**是否使用系统布局由插件自己决定**：页面按自己的需要 link 控制台的 css、import 控制台的组件，自建 class 与就近 `style`（不得重定义 `--` 变量或复制既有组件的样式）。控制台只保证宿主 iframe 撑满内容区、不叠加卡片或内边距；页面文档的 `body` 带 `console-embed` 类，它只做外壳复位——块流、零内外边距、无 gap，并清掉控制台的侧栏/顶栏网格——**不提供任何页面布局、不要求任何类名**。想沿用系统页面模型的插件，自己给根加 `.page`、页内堆叠区加 `.stack-page`（见 `docs/spec/CONSOLE.md` §3.2）；不想用就完全自己写，系统不检查插件页 DOM。

## 9 通用能力：Agent 工具与 Agent 调用

**Agent 工具（`action:register`）**：插件在 `activate` 里调 `ctx.actions.register({ key, label, ops })` 声明一组工具，内核校验它与清单 `actions` 段完全一致后登记进 `src/actions/registry.mjs` 的插件表；工具和其它核心工具一样进提示词与 `/api/actions` 快照。一个插件最多一个组，`key` 不能与核心组或其他插件重名（冲突只拒绝该组、写 `action-denied` 审计，插件其余部分照常跑）。op 的 `params` 用项目同一份 zod 实例，`requires` 引用平台 `platform.yml` 声明的能力位。

**Agent 调用（`agent:ask`）** 由 `ctx.agent` 按插件串行调度。同一插件的调用排队，不同插件互不影响。

| API | 说明 |
| --- | --- |
| `ask(text, { key, label, timeoutMs, preset })` | 一次性问答，返回 `{ text }`；文本 ≤12000 字，超时 1000–300000 ms（默认 120000） |
| `session({ key, label, preset })` | 多轮会话，返回 `{ sessionId, preset, workspace, prompt(text), close() }`；`sessionId` 只读（诊断用） |
| `info(key)` | 只查当前能力与已有工作区，返回 `{task,maxInput,reason?,conversation,conversationMaxInput,conversationReason?,model?,provider?,priced?,workspace?}`，不创建应用会话 |
| `ask(text,{mode:'conversation',key,channel,label,title,operation,attempt,timeoutMs?,signal?})` | 在可见专用会话中执行一轮。成功时与下方受限任务返回相同字段 |
| `ask(text,{mode:'task',key,label,title,operation,attempt,timeoutMs?,signal?})` | 受限一次请求。成功返回 `{status:'completed',text,executionRef,usageRef,model,finishReason:'stop',workspaceRef,sessionRef}` |
| `info(key,{operation,attempt})` | 只按本插件、本用途核对，未登记返回 `null`。其余返回执行引用、计量引用、模型和状态。回执有效时可取回原结果 |

`key` 是用途键，匹配 `^[a-z][a-z0-9_-]{0,31}$` 且不能与对象原型字段冲突。普通问答和多轮默认分别为 `ask`、`session`，同一用途复用同一实例的绑定。旧槽位缺用途或实例时保留为待核对。普通模式的 `preset` 由桥接严格校验。受限模式禁止传入预设、账号、平台或会话。标题和标签只供显示，分别最多 80、40 个 UTF-16 单元，不含控制符。操作号、尝试号均为字符串，匹配 `^[A-Za-z0-9._:-]{1,160}$`。完整输入最多 `maxInput` 个 UTF-16 单元且不超过 12000，不裁剪。超时 1000–300000 毫秒，涵盖队列，支持 AbortSignal。

**专用会话** 只在 `conversation === true` 时可用。需要当前应用就绪、有效预设、配置的供应商与模型，以及工作区、会话改名和模型选择能力。ACP 缺少可见工作区时由 `conversationReason` 给出原因。完整输入上限为 `conversationMaxInput`（65536 个 UTF-16 码元），传入的文本保持原样。标签、标题、用途、操作号、尝试号与超时规则和受限任务相同。两种模式均禁止指定会话 ID、预设和平台。

插件决定首次请求的时机。宿主按插件建可见工作区，按插件、用途、实例、`channel`、预设及模型配置复用已正常完成的会话。`channel` 由插件提供，必须是 64 位小写十六进制摘要。来源或授权边界变化时必须更换摘要。此模式保留应用中的会话历史，应用可能保存输入、输出并加载工具或其他上下文。DSH 0.2.2-rc.2 的 `SessionCreateRequest` 没有 `mcpServers` 参数，无法靠空列表禁用工具。需要强隔离时只能选择声明并核验 `task` 的端口。

宿主在投递前登记等待者和订阅。普通端口的 `ok:true,isCommand:false` 只代表投递回执，还要取得同一会话、同一编号回合的实时开始、非空输出和正常结束。DSH 还校验 `user/message` 回显的输入标识。快照仅补记已知回合的用量。人工插入、审批、提问、模型不一致和未正常结束都会阻止交付。工具事件仅允许一次由适配器识别的内置上下文压缩，必须在同轮确认输入后开始、按调用号取得明确成功回执，再获得最终文本和正常结束。完成压缩后停止复用。受限任务仍禁止所有工具和压缩。

**专用会话生命周期**。同分区最多复用至 24 轮。下次投递会让累计输入超过 80,000 个 UTF-16 码元、累计值不可核实或空闲 24 小时，均换新会话。单次输入限制独立生效。超时、取消或回合归属不明时停止复用，无法按请求号取消的平台可能仍在运行。成功回执在本进程保留至多 10 分钟、最多 128 条，重启或淘汰后查询返回 `expired`。最后一次请求结束 120 秒后，宿主通过 `events.forget(sessionId,{close:true})` 释放专用订阅。保留执行与计量引用。

只有支持 `session` 且实现 `archiveOwnedSession` 的应用可自动归档。宿主按实例和工作区保留最近 10 个已退役的专用会话，另保留在用、状态不明和受保护的会话。适配器核对完整回合、请求号、工作区和置顶状态，跳过人工介入，不强停或删除会话。归档进度写入任务索引，不重发请求。详见[归档与复查](../design/MEMORY_AGENT_PROCESSING.md#专用会话的轮换与归档)。

**幂等与计量** 适用于专用会话和受限任务。两者共用插件、用途、操作号和尝试号组成的幂等键，先登记再投递。状态为 `preparing/sending/accepted/running/completed/failed/unknown/cancelled/expired`。重复尝试只查证，不重新发问。相同身份不同内容一律拒绝。失败后先查状态，`unknown` 可能计费，不能自行重试。任务审计只含插件、用途、阶段、短号、模型、长度、排队、耗时和脱敏故障。索引 `state/plugin-agent-tasks.sqlite` 不存输入、候选或访问令牌。计量沿用 Token 账本，按 `plugin:direct:<pluginId>.<key>` 和 `usageRef` 关联步骤、重试与迟到用量。内部事件不进入聊天和对话订阅。

**受限任务** 要求端口显式声明 `task`、工作区、改名和模型能力。`taskPolicy()` 与 `verifyTaskSession(sessionId, expected)` 必须同时证明 `noTools/isolatedContext/visibleWorkspace/exclusive/acceptance`。隔离覆盖全部工具、记忆、人格、历史、工作区内容和衍生任务。独占要求这一执行发生时不能插入人工输入，平台必须在 `prompt({task:true})` 受理时持续强制执行条件。核验须返回实际会话、预设、工作区和模型。受理回执需 `ok:true,accepted:true,isCommand:false`。回合结束事件只唤醒核对，`readTask(sessionId,requestId)` 须按原请求返回不可编辑回执，含请求号、回合、实际模型和状态，成功还需 `finishReason:'stop'` 和正文。无法查证时保留待核对。取消前只查该请求，确认仍运行才可对独占会话取消。没有最终业务回执时不自动归档。

已核对 DSH 0.2.2-rc.2 安装包的 `dsh-api-session-controller/src/types.ts`、`dsh-agent-preset-registry/src/index.ts`、`dsh-tools/src/index.ts` 与 `dsh-permission-presets/src/index.ts`。创建和投递接口具有预设、请求号、受理回执，但没有可验证的上下文和工具隔离。读取预设只能查声明，权限目录控制沙箱和审批。工具限制和执行守卫需安装在应用进程内，不能靠远程预设名证明。当前适配返回 `task:false`，普通问答和研究工具保持原权限。


## 10 安装、卸载、来源

1. 落 `state/_staging/stage-<随机>/`。
2. 读清单、校验 id 与目录名。
3. `builtin-plugins/<id>` 存在 → 拒绝（内置不能被安装版顶掉）；`plugins/<id>` 存在 → 替换（旧目录进 `state/_trash/`，失败搬回）。
4. 原子改名到 `plugins/<id>`，写 `state/plugins/<id>/origin.json`（`{ source, ref, remote?, market?, version, installedAt }`），重载插件。

卸载：插件目录与 `state/plugins/<id>/` 一起进 `state/_trash/<id>-<ts>/`（运行数据在 `data/` 子目录）；内置插件拒绝卸载。

## 11 审计

`state/logs/audit/plugins/audit.jsonl`，事件闭集：

- 生命周期与配置：`activate`、`deactivate`、`disable`、`enable`、`enable-failed`、`reload`、`reload-failed`、`config`。
- 安装与卸载：`install`、`install-failed`、`uninstall`、`uninstall-failed`。
- 运行期：`error`、`timeout`、`inbound-denied`、`outbound-denied`、`observe-dropped`、`prepare-error`、`prepare-timeout`、`action-denied`、`transport-denied`、`agent-provider-denied`、`agent-ask`。

5 MB 轮转、保留 3 份。

## 12 验收与回归

`npm run test:plugin` 覆盖：清单与提示词声明（`test-manifest-prompt`）、内核装配与钩子（`test-plugin-kernel`）、事件契约（`test-plugin-event-contract`）、契约 IO（`test-plugin-contract-io`）、市场索引解析与按地址安装（`test-plugin-market`）、配置表单（`test-plugin-config-schema`）、出站接管（`test-transport-plugin`）、Agent provider（`test-agent-provider`）、内置插件（`test-builtin-plugins`）与段内触发（`test-prompt-trigger`）。索引生成器另有 `scripts/test-market-index.mjs`。全量回归见 `npm run test:audit`。

## 13 明确不做

插件级权限之外的沙箱、插件安装 npm 依赖、多 provider 竞争、订阅闭集之外的事件、插件自建导航分组或注入任意 HTML。

### 普通人格卡的来源展示与同步

启用的插件可通过 `ctx.console.route` 注册 `GET /role-links`，需要 `roles:read` 与 `console:page`。返回 `{ json: { label, links: [{ ref, sync, changed }] } }`。只声明自己已关联的普通卡，`ref` 为宿主稳定引用，`changed` 表示本地卡相对上次同步发生变化。列表通过 `GET /api/roles?links=1` 获取当前关联，宿主附加真实插件 ID。没有唯一关联时不提供同步入口。宿主不保存来源正文或本地卡之外的副本。

具备 `roles:write` 的插件可注册 `POST /role-sync`。控制台只发送所选卡的 `{ ref, revision }`，插件必须再次检查关联与本地修订，且只更新这一张。成功返回 `{ json: { ok: true, status: 'current' } }` 或 `updated`，冲突返回 409 和 `{ ok: false, error }`。写入仍走普通卡接口。

## 读取对话记录

声明 `conversations:read` 后获得 `ctx.conversations`。该权限涉及聊天正文，宿主在读取和交付通知时检查会话准入，插件还须核对自身业务授权。禁止把任意会话查询暴露给聊天工具。实时事件和角色权限均不包含此能力。

`ctx.conversations.read(key, options?)` 同步返回 `{ messages, before, after, more }`。传完整会话标识，超出范围抛出 `conversation_denied`。页内按本地递增序号排列，`limit` 默认 50，最多 100。游标限定在同一会话和同一读取范围内。

| 调用选项 | 语义 |
| --- | --- |
| 无游标 | 最近一页。向前翻页使用返回的 `before`，为空即停止 |
| `before` | 读取严格早于该序号的一页 |
| `after` | 读取严格晚于该序号的一页，0 从最早开始。处理成功后保存返回的 `after`，`more` 为真时继续 |
| `id` | 精确取一条，已移除或其他会话的记录返回空数组 |
| `changes: true` | 在正常收发之外包含失败、未知回执和撤回标记，可与任一游标组合 |

`before`、`after`、`id` 互斥，取非负安全整数。`ctx.conversations.subscribe(handler)` 返回取消函数，回调接收提交后的单条变更，不回放存量。通知受插件队列容量和生命周期约束。需要补读时按会话持久化游标，按 `id` 幂等处理，避免同时从 `onEvent` 收取相同对话。

记录只读。`id` 是本机序号，`eventId` 标识事件，`ref` 是可用的平台消息标识。`sessionKey/address` 定位会话，`at/observedAt` 为记录时间的毫秒数和 ISO 表示。`role/turnId` 记录可用的角色快照和回合关联，`media` 只含描述。`direction/authorId/author/text` 供显示。业务处理读取 `type` 和 `data` 中的消息段、来源、时间、作者、引用或回执状态。`message.revoked` 只保留定位所需信息。允许缺失的字段不可用当前身份猜测。范围与保留期见[对话记录](OPS_SPEC.md#按会话查看对话)。

## 提示词与人格的权限边界

`prepare` 获得当前会话允许的角色引用、修订、名称与启用状态。宿主在媒体准备、插件取数和受理边界核对身份。正文由有权限的读取接口提供。插件写入人格后产生的修订不能自行获准进入系统层。

插件的 `continuity` 声明同时参与独立续谈与在途追加。宿主补发独立规则不会扩大插件档案。插件挂接到平台节点时仍按自身的投递策略输出，不能把附带内容提升为系统指令。系统快照不向插件开放。详见[提示词结构](PROMPT_STRUCTURE.md)。
