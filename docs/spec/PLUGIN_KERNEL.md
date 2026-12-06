# 桥接插件内核（现行契约）

> 插件是跑在桥接进程里的 `.mjs` 模块，只能通过 `ctx` 触碰桥接，不能访问 MCP、DSH 或 `src/` 里的内部对象。
> 设计过程见 `docs/design/PLUGIN_SYSTEM_REFACTOR.md`，实现细节见 `docs/design/PLUGIN_SYSTEM_SPEC.md`；两者与本文冲突时，以本文（代码契约）为准。
> 内核文件都在 `src/plugins/`；测试入口 `npm run test:plugin`。

## 1 三个目录，三样东西

| 路径 | 是什么 | 谁改动 |
| --- | --- | --- |
| `builtin-plugins/<id>/` | 系统自带插件（随仓库分发、不可卸载）：现有 `memory`（记忆）与 `slang`（黑话词库） | 开发者，跟着代码走 |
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

## 3 清单（`plugin.json`，`apiVersion: 2`）

```json
{
  "id": "soulkit",
  "name": "soulkit",
  "version": "1.0.0",
  "apiVersion": 2,
  "description": "从 soulkit 读取人格正文。",
  "tags": ["soulkit", "persona", "memory"],
  "platforms": ["qq", "telegram"],
  "coreVersion": ">=0.5.0,<1.0.0",
  "files": { "main": "index.mjs", "icon": "icon.svg", "detail": "GUIDE.md", "console": "console/index.html" },
  "permissions": ["persona:provide", "http:request", "console:page"],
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
| `apiVersion` | 必须是 `2` |
| `tags` | 0–8 个，每个 1–24 字；分类不写进包，留给市场索引 |
| `platforms` | 0–8 个平台 id（`^[a-z][a-z0-9_-]{0,31}$`），与 `src/platforms/` 下的通道同名；不写表示所有平台 |
| `coreVersion` | 桥接版本区间：逗号分隔的且（如 `>=0.5.0,<1.0.0`），单段可省略比较符表示等于；不写表示所有版本 |
| `files` | 只认 `main`/`icon`/`detail`/`console` 四个槽；`main` 必填且存在 |
| `files.icon` | `.svg/.png/.jpg/.jpeg/.webp`，≤32 KiB |
| `files.detail` | `.md/.markdown`，≤256 KiB |
| `files.console` | `.html`，声明了就要申请 `console:page` |
| `permissions` | 表见 §4，只认 15 个字符串 |
| `hooks` | 只认 `onInbound`、`onReplyDecorate`、`onAfterSend`、`onOutbound`、`onBeforeWake`、`onShutdown` |
| `configSchema` | `type: "object"` + 标量或一层嵌套对象属性；类型只有 string/number/integer/boolean/array/enum/object |
| `actions` | 可选动作组：`{ key, label, ops[] }`；`key` 是 `^[a-z][a-z0-9_]{1,31}$` 且全局唯一，`ops` 1–20 个且不重复；声明即要求 `action:register`，必须与 `ctx.actions.register` 的注册一模一样 |
| `ui.menus` | 声明了就要有 `files.console` + `console:page`；`group` ∈ `admin`/`chat`/`ext`，`order` 0–9999，`label` 1–12 字，≤4 条；`icon` 是字形（≤4 码元，缺省 `◈`）或包内 `.svg` 相对路径（≤32 KiB） |
| `prompt` | `blocks`/`decorates`/`overrides`，必须与 `ctx.prompt` 的实际注册一一对应 |

未知顶层键、未知权限、`apiVersion` 不是 2、`files` 指向不存在的文件，都让该插件成为 `invalid`：其它插件照常运行，控制台显示原因。

## 4 权限（15 项，代码里只认这些字符串）

| 权限 | 换来的 `ctx` 能力 |
| --- | --- |
| `state:store` | `ctx.state`（`state/plugins/<id>/<name>.json`） |
| `http:request` | `ctx.http.requestJson` |
| `message:send` | `ctx.message.send` |
| `command:register` | `ctx.commands.register` |
| `inbound:filter` | `onInbound` 允许 `{ drop }` / `{ text }`（替换上限 4000 字） |
| `prompt:provide` | `ctx.prompt.registerBlock/decorate/override` |
| `persona:provide` | `ctx.persona.register` |
| `task:provide` | `ctx.scheduler.registerTaskType` |
| `adapter:provide` | `ctx.adapters.register` |
| `transport:provide` | `ctx.transport.register` |
| `agent:provide` | `ctx.agentPlatforms.register` |
| `agent:ask` | `ctx.agent.ask/session/info`（桥接的 Agent 调用，见 §9） |
| `action:register` | `ctx.actions.register`（Agent 工具，见 §9） |
| `console:page` | `ctx.console.route` + `files.console` + `ui.menus` |

没申请的权限，对应属性**根本不存在**（越权调用是 `TypeError`，不是静默失败）。

## 5 生命周期

1. 读 `config.json > plugins`（唯一配置源）。
2. 依次扫 `builtin-plugins/`、`plugins/`，同 id 时内置优先，超 `limits.maxPlugins` 截断。
3. 校验清单 → `import(main? v=mtime)` → `activate(ctx)` → 收集钩子/路由 → `commit` 为 `active`。
4. 运行期 `enable`/`disable`/`reload` 由内核串行执行；`reload` 先建新实例，成功才拆旧实例。
5. `shutdown`：`onShutdown` → dispose（2 s 上限）→ 逐项注销（命令、注入块、记忆 provider、任务类型、适配器、transport、Agent provider、页面路由）。

状态只可能是 `active` / `disabled` / `invalid` / `failed` / `conflict` 之一；`invalid` 与 `failed` 不会自动重试。

## 6 钩子

| 钩子 | 触发点 | 能不能改消息 |
| --- | --- | --- |
| `onInbound` | 收到消息、交给 Agent 之前 | 仅 `inbound:filter`：`{ drop: true }` 或 `{ text }` |
| `onReplyDecorate` | 回复发出去之前 | 是：返回字符串或 `{ text }`，`{ drop: true }` 停止发送 |
| `onAfterSend` | 发送完成 | 否（只读） |
| `onOutbound` | 出站段降级之前 | 是：返回段数组或 `{ segments }`，段会过 `normalizeSegments` |
| `onBeforeWake` | 唤醒前、人格正文注入之后 | 是：返回字符串或 `{ text }`；链式，`text` 为空表示不注入；结果截到 20000 字 |
| `onShutdown` | 内核关机 | 否 |

链式钩子按插件 id 字典序执行，上一步的返回值是下一步的输入；单次超时 `limits.hookTimeoutMs`，超时记审计并继续主链。

## 7 `ctx`

- 身份与环境：`ctx.id` / `ctx.version` / `ctx.log` / `ctx.config`（深冻结）/ `ctx.now` / `ctx.random`。
- 内容面：`ctx.prompt`、`ctx.persona`、`ctx.memory`、`ctx.commands`、`ctx.scheduler`、`ctx.adapters`、`ctx.transport`、`ctx.agentPlatforms`、`ctx.actions`、`ctx.agent`。
- 插件提示词块进的是宿主同一个注册表（`deps.promptBlocks`）：控制台「注入块」页能看到、唤醒时才会真的渲染。
- 块归属：插件自有内容注册自己的块，**标签名默认是块 id**（显式写 `tag` 时必须合法且不能占用系统标签）；需要归到某个系统类别时声明 `into`（例如真正的长期记忆补注 `into: 'memory'`）。装配按标签分层：同一容器里多个来源各自包一层，单独一节不会多套壳；块内还可以再嵌套子块，子块同样用标签包住，没声明的标签在装配时判为不合规。**不要为了省事把插件私有数据塞进系统类别**——那会稀释该类别本来的语义，模型读到的是掺了某插件专属数据的通用段落；判断标准是「别的主语也会产出同类内容」，不是「放在这里比较方便」。
- 出站：`ctx.message.send(key, payload, options)` —— `payload` 只接受字符串、单个段或段数组；准入、段校验、降级、`onOutbound` 在内核里做完才发出去。
- 网络：`ctx.http.requestJson(url, options)` —— 只允许 http(s)，拒链路本地与云元数据地址，超时 200–10000 ms，响应体上限 256 KiB，`304` 返回 `{ status: 304, etag, json: null }`。
- 页面接口：`ctx.console.route({ method, path, handler })` —— `path` 以 `/` 开头，挂在 `/plugin-api/<id><path>`；`handler({ query, body, headers })` 返回 `{ json }` / `{ text }` / `{ status }`。
- 状态：`ctx.state.read(name)` / `ctx.state.write(name, value)`，落 `state/plugins/<id>/<name>.json`。

## 8 控制台

- 列表：`GET /api/plugins`（含 `id/name/version/status/icon/tags/platforms/coreVersion/builtin/hasDetail/console/menus/hooks/...`）。
- 详情：`GET /api/plugins/:id`；说明文档原文 `GET /api/plugins/:id/detail`。
- 包内资源：`GET /api/plugins/:id/asset?path=<相对路径>`，只发白名单扩展名。
- 插件页面：`/console-ext/<id>/<files.console>`，插件接口 `/plugin-api/<id>/*`。
- 管理：`PATCH /api/plugins/:id/config`、`POST /api/plugins/:id/{enable,disable,reload,test}`、`DELETE /api/plugins/:id`、`GET|POST /api/plugins/:id/update`、`PATCH /api/plugins/settings`；全部要控制台令牌，不在智能体令牌白名单里。
- 市场：`GET /api/plugins/market`、`GET /api/plugins/market/detail`、`POST /api/plugins/market/{install,refresh}`、`GET|POST /api/plugins/market/indexes`；同样要控制台令牌。安装只有「按索引或地址取 zip」一条通道，不再有上传安装包或指定本地路径的入口。

插件声明了 `ui.menus` 时，控制台会把它注册成**一个独立页面**：地址是 `#<插件 id>`，侧栏在对应分组多一个入口，面包屑取菜单的 `group`。侧栏只有一份数据源 `public/console/js/nav.js` 的 `BUILTIN_NAV`：系统项与插件项用同一个 `renderNav` 渲染、同一个 `navItemHtml` 结构、同一个 `order` 轴（系统项 10/20/…，插件项取 `ui.menus[].order`，缺省排在同组系统项之后），所以图标字号、选中态颜色、aria 属性不会两套。运行时注册在 `public/console/js/router.js` 的 `registerConsolePage(id, meta, hydrate)`：section 由路由器建进 `#mainContent`（单栏页面模型，见 `docs/spec/CONSOLE.md` §3.2），内容由 `app.js` 的 hydrate 塞入 iframe。插件被禁用、卸载或撤掉 `files.console` 时，页面与入口一起注销；当前正停在这个页面上会退回插件清单。

页面内容**整块归插件**：宿主只给一个撑满内容区的 iframe（`/console-ext/<id>/<files.console>`），不套卡片、不加标题或说明文字。详情页的「界面」标签展示同一页，同样不套卡片；详情页本体是两张卡（页头+标签条 / 标签正文），「界面」标签下第二张卡整体让位给 iframe。「界面」入口由 `files.console` 决定，与插件是否启用无关：插件卡片按钮常驻，未启用时置灰不可点；详情页「界面」标签常驻，未启用时标签页里只给说明、不加载 iframe（启用按钮在页头，不在标签页里另给一份）。启停或卸载后侧栏菜单与控制台状态即时同步，不需要手动刷新。

父页面把 `data-theme` 同步写进 iframe 文档，切换明暗即时生效；iframe 高度等于插件页**内容的底边**（同源沿 `contentDocument.body` 走一遍取最后一个可见块的下沿，跳过 `fixed`/`display:none`、穿进 `display:contents`；不用 `scrollHeight`——内容比视口短时它会被撑到视口高度，页面底部就留出一段空白），用 `ResizeObserver` + `MutationObserver` + 若干次延迟补测跟随内容变化，滚动发生在内容区，插件页内部不会出现第二条滚动条、也不会被固定高度截断。

弹窗按系统约定挂载：遮罩节点写在插件页 HTML 里，但 `openModal()` 打开时把它搬到**控制台文档的 `body`**（同源 iframe，`modal.js` 里做），关闭时搬回原文档。这样遮罩与内置页一样铺满整个窗口，而不是只盖住 iframe；样式由控制台已加载的 `modal.css` / `form.css` 提供，插件不需要自己写一套。Esc 键在父文档与 iframe 文档两边都监听。

插件页面是独立文档，**是否使用系统布局由插件自己决定**：页面按自己的需要 link 控制台的 css、import 控制台的组件，自建 class 与就近 `style`（不得重定义 `--` 变量或复制既有组件的样式）。控制台只保证宿主 iframe 撑满内容区、不叠加卡片或内边距；页面文档的 `body` 带 `console-embed` 类，它只做外壳复位——块流、零内外边距、无 gap，并清掉控制台的侧栏/顶栏网格——**不提供任何页面布局、不要求任何类名**。想沿用系统页面模型的插件，自己给根加 `.page`、页内堆叠区加 `.stack-page`（见 `docs/spec/CONSOLE.md` §3.2）；不想用就完全自己写，系统不检查插件页 DOM。旧的 `.page-stack` / `.span-all` 已随单栏页面模型移除，不再提供。

## 9 通用能力：Agent 工具与 Agent 调用

**Agent 工具（`action:register`）**：插件在 `activate` 里调 `ctx.actions.register({ key, label, ops })` 声明一组工具，内核校验它与清单 `actions` 段完全一致后登记进 `src/actions/registry.mjs` 的插件表；工具和其它核心工具一样进提示词与 `/api/actions` 快照。一个插件最多一个组，`key` 不能与核心组或其他插件重名（冲突只拒绝该组、写 `action-denied` 审计，插件其余部分照常跑）。op 的 `params` 用项目同一份 zod 实例，`requires` 引用平台 `platform.yml` 声明的能力位。

**Agent 调用（`agent:ask`）**：`ctx.agent` 三层，全部按插件串行（同一插件的调用排队，不同插件互不影响）：

| API | 说明 |
| --- | --- |
| `ask(text, { label, timeoutMs })` | 一次性问答，返回 `{ text }`；文本 ≤12000 字，超时默认 120000 ms |
| `session({ label, preset })` | 多轮会话，返回 `{ sessionId, preset, workspace, prompt(text), close() }`；`sessionId` 只读（诊断用） |
| `info(key)` | 只查该会话当前绑定的信息，不建会话 |

`preset` 由桥接按 `resolvePresetName` 严格校验，未知即报错；每次调用写 `agent-ask` 审计（`ok`/`ms`/`chars`/`label`/`queued`）。

## 10 安装、卸载、来源

1. 落 `state/_staging/stage-<随机>/`。
2. 读清单、校验 id 与目录名。
3. `builtin-plugins/<id>` 存在 → 拒绝（内置不能被安装版顶掉）；`plugins/<id>` 存在 → 替换（旧目录进 `state/_trash/`，失败搬回）。
4. 原子改名到 `plugins/<id>`，写 `state/plugins/<id>/origin.json`（`{ source, ref, remote?, market?, version, installedAt }`），重载插件。

卸载：插件目录与 `state/plugins/<id>/` 一起进 `state/_trash/<id>-<ts>/`（运行数据在 `data/` 子目录）；内置插件拒绝卸载。

## 11 审计

`state/plugins/audit.jsonl`，事件闭集：`activate`、`error`、`timeout`、`deactivate`、`enable`、`disable`、`enable-failed`、`reload`、`reload-failed`、`install`、`uninstall`、`inbound-denied`、`outbound-denied`、`console-denied`、`action-denied`、`agent-ask`。5 MB 轮转、保留 3 份。

## 12 验收与回归

`npm run test:plugin` 覆盖：清单与提示词声明（`test-manifest-prompt`）、内核装配与钩子（`test-plugin-kernel`）、市场索引解析与按地址安装（`test-plugin-market`）、配置表单（`test-plugin-config-schema`）、出站接管（`test-transport-plugin`）、Agent provider（`test-agent-provider`）、两个内置插件。索引生成器另有 `scripts/test-market-index.mjs`。全量回归见 `npm run test:audit`。

## 13 明确不做

插件级权限之外的沙箱、插件安装 npm 依赖、多 provider 竞争、任意事件总线、插件自建导航分组或注入任意 HTML。
