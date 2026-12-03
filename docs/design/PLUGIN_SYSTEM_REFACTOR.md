# 插件系统重构（0.5.0 阶段①）

把插件包定死成一份 v2 契约——清单四个包内文件指针、一张权限表、一条目录标准、一份数据落点——让 0.5.0 的后续两步只写插件、只加数据，不再回头改内核形状。

> 状态：方案稿，待批准后实施。
> 覆盖：`src/plugins/**`、`src/bridge.js`（插件接线与路由）、`public/console/pages/plugins/**`、`plugins/`、`.gitignore`、`docs/spec/{PLUGIN_KERNEL,FOLDER_MAP}.md`。
> 不在本文档范围：阶段②（剥离记忆/黑话）、阶段③（插件市场）。

## 0 结论

内核的运行时骨架是健康的：钩子、按权限裁剪的 `ctx`、生命周期审计、`staging → 校验 → 原子改名`、重载先建新后拆旧、注入块「清单声明 ↔ 运行期注册」双向对齐校验，这些都在正常工作。问题不在骨架，而在**外围形状**：

1. **插件包规格停在「能跑」**。清单只有十个字段，图标、说明文档、插件自带界面都没有容身处；而清单校验是严格的白名单，未知字段直接判 `invalid`。所以「加图标」「带一份 md 说明」不是加功能，是**改清单契约**，必须一次改到位。
2. **配置处于半迁移态**。`config.json > plugins` 已是事实主场（`kernel.mjs` 的 `persist` 走 `saveConfigSection('plugins')`），但 `updateSettings()` 仍写 `plugins.json`，测试也还在写它，文档、代码注释、控制台文案三种说法并存。
3. **插件目录没有来源概念**。内置插件与用户插件同放 `plugins/`、同入库；`plugins/` 没有被 gitignore，本机装的插件会被误提交；内置插件无法表达「不可卸载」。
4. **剥离记忆/黑话缺一块前置能力**：插件没有办法承载自己的控制台页面与接口。

本阶段的目标不是「加功能」，而是把**插件包是什么**定死成一份 v2 契约：一份清单 + 四个包内文件指针 + 一张权限表 + 一条目录标准 + 一份数据落点。定死之后，阶段② 只写插件，阶段③ 只加数据。

## 1 现状

### 1.1 内核提供的扩展面

| 面 | 插件怎么拿到 | 内核里谁消费 |
| --- | --- | --- |
| 五个钩子 | 清单 `hooks` + 入口导出同名函数 | `onInbound`（入站入口）、`onReplyDecorate`（发送前）、`onAfterSend`、`onOutbound`（降级前）、`onShutdown` |
| 提示词 | `ctx.prompt.registerBlock/decorate/override` | `prompt-blocks` 注册表，按 `PROMPT_STRUCTURE` 的类别落位 |
| 人格 provider | `ctx.persona.register` | `persona` 注册表，`plugins.persona.provider` 选一个或列一组 |
| 记忆 provider | `ctx.memory.registerProvider` | `memory/registry.mjs`，契约 `memory-provider/1` |
| 斜杠命令 | `ctx.commands.register` | 命令注册表，`source: 'plugin'` |
| 任务类型 | `ctx.scheduler.registerTaskType` | 定时任务，按 `id` 先到先得 |
| 用户侧适配器 | `ctx.adapters.register` | 用户侧平台适配 |
| 平台连接 | `ctx.transport.register` / `ctx.userPlatforms` | 连接层，`create(config.plugins[id].config)` 由内核调用 |
| Agent 平台 | `ctx.agentPlatforms.register` | 执行体端口 |
| 存储 / 外呼 / 发消息 | `ctx.state` / `ctx.http` / `ctx.message` | 直连 |

每个注册面在内核里都有对应的注销函数（`disposeEntry` 逐个调），没有出现「注册了撤不掉」的情况。

### 1.2 目录与落盘现状

```
plugins/<id>/{plugin.json,index.mjs,README.md}   运行时插件（内置与用户混放，均入库）
plugins/.staging-*/                              安装暂存（藏在插件根里，加载器要跳过）
state/plugins/<id>/<name>.json                   插件状态
state/plugin-audit.jsonl                         生命周期审计（5 MB × 3 轮转）
state/_trash/plugins-<id>-<ts>/                  卸载残留
plugins.json                                     旧配置（半废弃）
plugins.json.bak / plugins.example.json          旧配置残留
```

`plugins.dir` 这个配置项允许改插件根目录，但插件根现在其实是三个用途（内置、安装、暂存）共用的。

### 1.3 清单 v1 的十个字段

`id`（`^[a-z][a-z0-9-]{1,39}$`，必须等于目录名）、`name`、`version`（严格 `x.y.z`）、`main`、`apiVersion`（必须是 1）、`permissions`、`hooks`、`description`、`configSchema`、`prompt`。

白名单是硬编码的，多一个字段就 `invalid`。这就是「无法自定义图标」「无法带 md 说明」的唯一原因——不是没渲染，是根本没地方声明。

### 1.4 权限现状（12 项）

`state`、`net:http`、`send:message`、`commands`、`inbound:filter`、`prompt:provide`、`persona:provide`、`memory:provide`、`task-type:provide`、`adapters:provide`、`transport:provide`、`agent-provider:provide`。（这 12 个名字本轮全部改名，见 4.3。）

裁剪方式是一个权限一个 `if (granted.has(...))` 块，没申请的权限对应的 `ctx` 属性**不存在**，越权是 `TypeError` 而不是静默失败。这个做法很好，应该保留。

### 1.5 现有兼容层（本次要清掉）

| 位置 | 内容 |
| --- | --- |
| `src/plugins/manifest.mjs` `PERMISSION_ALIASES` | `send:qq` → `send:message`，旧名仍被接受，只打一行 deprecation 日志 |
| `src/plugins/host-api.mjs` | `ctx.qq` 与 `ctx.message` 指向同一对象，注释写「0.1.x 插件按 send:qq 申请的就是这段能力」 |
| `src/plugins/host-api.mjs` | `fetchJson` 作为 `requestJson` 的旧签名保留 |
| `src/plugins/kernel.mjs:79` | 注释写「插件配置的新家是 config.json 的 plugins 段；老用法（不传 config/saveConfig）仍读写 plugins.json」 |
| `plugins/soulkit-persona/README.md` | 教用户改仓库根目录的 `plugins.json` |
| `public/console/pages/plugins/plugin-detail.js:107,169` | 表单说明写「保存后写入 plugins.json」 |

## 2 评估

### 2.1 值得保留的

- **一个注册面配一个注销函数**，`disposeEntry` 是唯一的拆除路径，卸载行为可预期。
- **权限裁剪在构造 `ctx` 时完成**，插件拿到的对象本身就是能力边界，不需要运行期判权。
- **清单声明与运行期注册双向校验**（声明了没注册、注册了没声明都判 `invalid`）。这一点比多数插件系统严格，也是本项目能保持「清单即真相」的原因。
- **安装三段式**：`staging` 目录 → 校验（禁符号链接、禁穿越、限大小）→ 原子改名。
- **重载先建新实例、成功才拆旧**；管理动作串行化。
- **审计带轮转**，生命周期事件齐全。

### 2.2 问题

按「契约债 / 形状债 / 缺能力 / 工程债」四类。

| # | 问题 | 证据 | 后果 |
| --- | --- | --- | --- |
| 契约债 1 | 配置双源：`config.json > plugins` 与 `plugins.json` 并存 | `kernel.mjs:86-88`（`persist` 有 `saveConfig` 时写 `config.json`，否则写 `plugins.json`）与 `kernel.mjs:1310-1327`（`updateSettings()` 绕过 `persist`，直接 `writeConfigFile(path.join(rootDir, PLUGIN_CONFIG_FILE))`） | 同一个内核把两处当权威：改单个插件配置写 `config.json`，改运行设置写 `plugins.json` |
| 契约债 2 | 三处旧名兼容 | 见 1.5 | 违反「新旧不并存」；删旧代码时无法判断是否还有人依赖 |
| 契约债 3 | 文档落后于实现 | `docs/spec/PLUGIN_KERNEL.md` 整篇按 `plugins.json` + `plugins/<id>` 写；`docs/_internal/PLUGIN_ROADMAP.md` §1 的「独立文件」决策与实现相反 | 后来者按文档改会改错 |
| 形状债 4 | 清单无图标/说明/界面位 | `manifest.mjs` 白名单 | 用户提出的两个缺陷的直接原因 |
| 形状债 5 | 没有来源（origin） | 安装器只移目录，不落来源 | 无法区分内置/安装，卸载、清点、阶段③ 的市场升级都没有依据 |
| 形状债 6 | 暂存目录放在插件根里 | `install.mjs` `mkdtemp(pluginsDir/.staging-)` | 加载器要写「跳过 `.` 开头」的特例；`rm -rf plugins/*` 这类操作有风险 |
| 形状债 7 | 内置与用户插件同目录同入库 | `git ls-files plugins` 6 个文件 | 用户装的插件会被误提交；内置插件无法「不可卸载」 |
| 形状债 8 | `plugins.dir` 是个假旋钮 | `config.mjs:113-118` 允许改写（只挡绝对路径与 `..`），`kernel.mjs:146` 用它拼插件根、`kernel.mjs:1036` 拼插件目录 | 改了会让 `builtin-plugins/` 找不到；这个旋钮没有真实用例，却让「插件根在哪」不再唯一 |
| 缺能力 9 | 插件无法承载自己的控制台页面/接口 | 控制台只有静态 `pages/<id>/` | 阶段② 剥离记忆/黑话时，它们的页面必须留在核心，或者改内核 |
| 工程债 10 | 四个插件测试没挂 npm script | `package.json` 无 `test:plugin` | `npm run test` 覆盖不到内核 |
| 工程债 11 | 配置模板残留 | `plugins.example.json`、`plugins.json.bak` | 新用户照着改会写错文件 |
| 工程债 12 | 说明文档无用武之地 | 两个自带插件都有 `README.md`，控制台无处展示 | 写了等于没写 |

## 3 判据

一条：**会写进磁盘、或被第三方复制的形状，这次一次定死；只影响呈现的交互，可以后加。**

展开：

- 清单字段、权限名、目录布局、`state` 落点、安装产物 —— 定死。这些一旦有人写了插件、有了本机数据，再改就要迁移。
- 清单的 `tags` 与 `ui.menus` 同属这类：写进 `plugin.json`，一次定死。分类不写进包，属于阶段③ 的市场索引。
- 侧栏动态入口、市场页面、图标样式、详情页排版 —— 后加。它们不产生数据债，加的时候不需要动旧形状。
- 阶段② 需要的新 `ctx` 方法（后台 Agent 提问、声明 Agent 工具）—— 等阶段② 第一步连同实现一起加。理由：它们不影响清单形状，而现在没有第三方插件，加权限名不产生兼容负担；先写进文档反而会和代码脱节。

这条判据同时也回答了「参考 DSH 到什么程度」：DSH 的图标、详情指针、安装校验、注册面拆除都落在「形状」一侧，可以照搬结构；它的 Cordis DI/Fiber、`manifestVersion` + `dsh` 段双层声明、市场索引宽进校验落在「生态成本」一侧，我们不付。

## 4 目标设计

### 4.1 目录标准

```
builtin-plugins/<id>/     系统自带（入库，只读语义：可禁用、不可卸载）
plugins/<id>/             用户安装（gitignore，随安装生成）
state/plugins/<id>/       该插件的运行数据（ctx.state、origin.json）
state/plugins/audit.jsonl 生命周期审计
state/_staging/<id>-<ts>/ 安装暂存（同一文件系统，才能原子改名）
state/_trash/<id>-<ts>/   卸载/替换的旧目录与旧数据
```

- 来源写在路径上，不写在清单里：`builtin-plugins/` = 自带，`plugins/` = 安装。这样清点、备份、`.gitignore`、卸载策略全部由路径决定，不需要额外字段与列表文件。
- 插件包内固定四样东西（都不是强制，`files.main` 必需）：

```
<id>/
  plugin.json        清单
  index.mjs          入口（files.main）
  icon.svg           图标（files.icon）
  README.md          说明（files.detail）
  console/           自带界面（files.console）
```

`ctx.state` 的落点不变（`state/plugins/<id>/<name>.json`），但整个目录随插件生命周期走：卸载时连同数据一起进 `_trash`，不做静默删除。

### 4.2 清单 v2

```json
{
  "id": "soulkit-memory",
  "name": "SoulKit 记忆",
  "version": "1.1.0",
  "apiVersion": 2,
  "description": "把本地记忆换成 SoulKit 服务",
  "tags": ["memory", "soulkit"],
  "files": {
    "main": "index.mjs",
    "icon": "icon.svg",
    "detail": "README.md",
    "console": "console/page.html"
  },
  "permissions": ["memory:provide", "http:request", "console:page"],
  "hooks": ["onInbound"],
  "configSchema": { "type": "object", "properties": {} },
  "prompt": { "blocks": [], "decorates": [], "overrides": [] }
}
```

字段规则：

| 字段 | 规则 |
| --- | --- |
| `id` | 不变。必须等于目录名 |
| `name` | 不变。≤60 字，控制台显示名 |
| `version` | 不变。严格 `x.y.z` |
| `apiVersion` | **必须是 2**。不是 2 即 `invalid` |
| `description` | 不变。≤200 字，列表卡片用 |
| `tags` | 0–8 个，每个 1–24 字；去首尾空白、去重、不许空串。用于列表筛选与阶段③ 的市场检索；只回答「它是什么」，不做层级 |
| `files` | 四个键都是**包内相对路径**，禁止绝对路径、`..`、符号链接；`main` 必需且 `.mjs`/`.js`；`icon` 限 `svg/png/jpeg/webp` 且 ≤32 KiB；`detail` 限 `.md`/`.markdown` 且 ≤256 KiB；`console` 限 `.html`。后三者出现时，对应权限必须一并申请 |
| `permissions` | 见 4.3 |
| `hooks` | 不变 |
| `configSchema` | 不变（当前 4 种标量类型 + `enum`） |
| `prompt` | 不变（声明与注册必须一一对应） |
| `ui` | 只有 `menus` 一个键（见 4.5）。声明了菜单就必须有 `files.console` 与 `console:page`，否则 `invalid` |

路径校验统一收口成一个 `resolvePackageFile(dir, relPath)`：`realpath` 之后必须仍在插件目录内，返回绝对路径或 `null`。四个 `files` 走同一个函数，不再各写一遍。

为什么把 `main` 挪进 `files`：四个字段语义完全相同（都是「包内相对路径」），拼在一起才看得出一份校验、一条规则；`main` 单独留在顶层会让人以为它是 npm 的 `main`（不是，npm 走 `exports`，我们是自己读的）。

### 4.3 权限表 v2（13 项）

命名规则一条：**`<域>:<动作>`**。域是单数名词，动作取自闭集 `store / request / send / register / filter / provide / page`（阶段② 会加 `ask`）。新权限只能复用已有动作；要加新动词，先改这一行规则，不许各写各的。

| 权限 | 授予 | 旧名 |
| --- | --- | --- |
| `state:store` | 自有存储 | `state` |
| `http:request` | 外呼（禁内网元数据地址、256 KiB 上限） | `net:http` |
| `message:send` | 发 QQ 消息 | `send:message`（`send:qq` 别名一并删除） |
| `command:register` | 注册斜杠命令 | `commands` |
| `inbound:filter` | 改写/丢弃入站 | — |
| `prompt:provide` | 注入块、修饰、覆盖 | — |
| `persona:provide` | 人格 provider | — |
| `memory:provide` | 记忆 provider | — |
| `task:provide` | 定时任务类型 | `task-type:provide` |
| `adapter:provide` | 用户侧适配器 | `adapters:provide` |
| `transport:provide` | 平台连接 | — |
| `agent:provide` | Agent 平台 | `agent-provider:provide` |
| `console:page` | 在控制台挂自己的页面与接口 | 新增 |

「旧名」列只说明改名对应关系，代码里**一个都不接受**：`PERMISSION_ALIASES` 删除，表外的名字直接 `invalid`，不做告警兜底。改名成本被 `apiVersion: 2` 一次付清——v1 清单整类作废，v2 内部不存在两代名字。`agent:provide` 与阶段② 的 `agent:ask` 同域不同动作，不冲突。

`console:page` 是这一版唯一新增的权限，也是阶段② 的前置：它同时覆盖两件互为一体的事——静态页面（`/console-ext/<id>/…`）与该页面的数据接口（`/plugin-api/<id>/…`）。拆成两个权限没有意义，页面没有接口就是死的。

### 4.4 ctx 扩展面

新增两处，其余不动：

```js
// 声明一个接口，挂在 /plugin-api/<id><path>，鉴权与控制台其它接口一致（x-console-token）
ctx.console.route({ method: 'GET', path: '/entries', async handler({ query, body }) {
  return { json: { entries } };            // 或 { status, text } / { status: 204 }
} });
```

- `path` 必须以 `/` 开头，只做前缀拼接，不允许 `..`；`method` 限 `GET/POST/PATCH/DELETE`。
- `handler` 抛错 → 500 + 审计 `error`，不影响其它路由。
- 静态页面：`/console-ext/<id>/<相对路径>`，只服务该插件目录内的文件，扩展名白名单（`html/js/css/map/svg/png/jpeg/webp/woff2/json`），`Content-Security-Policy: sandbox allow-scripts allow-same-origin allow-forms`，`Cache-Control: no-store`（开发期插件页面改完刷新即生效）。
- 页面与控制台同源，插件页直接用 `fetch('/plugin-api/<id>/…')` 并带 `x-console-token` 头（`public/console/js/api.js` 已有封装）即可。

同时删掉 `ctx.qq` 与 `fetchJson` 两个旧名。

### 4.5 控制台如何展示插件

**图标内联。** 控制台 API 只认 `x-console-token` 请求头（`src/bridge.js:5786-5796`：cookie 只用于页面导航，API 明确不认它），所以 `<img src="/api/…">` 带不了令牌。图标因此在加载时读成 `data:<mime>;base64,…` 放进列表响应，上限 32 KiB（一张 128×128 PNG 或 3 KB 的 SVG 都远小于此）。按本地 32 个插件、多数用 SVG 估算，列表响应增量在百 KB 量级，可接受。

没有图标时用首字占位块（取 `name` 第一个字 + 主题色），不出现破图。

**说明文档：用现成的库，不自己写渲染器。** 控制台已有 vendor 范式（`public/console/components/code-editor/`：`entry.mjs` → esbuild → `vendor/codemirror.js` 单文件 IIFE、暴露 `window.ConsoleCM`、产物入库、运行时不依赖 `node_modules`），markdown 照同一套来：

- 新增 `public/console/components/markdown/{entry.mjs,markdown.js,markdown.css,vendor/markdown.js}`。`entry.mjs` 只 `export { marked, DOMPurify }`，产物挂 `window.ConsoleMarkdown`，随 `npm run build:console-vendor` 一起构建，`verify:console-vendor` 一并校验产物存在与体积上限。
- 依赖只加两个：`marked`、`dompurify`（devDependency，与 `esbuild` / `@codemirror/*` 同规格）。
- `GET /api/plugins/:id/detail` 返回**原始 markdown 文本**（≤256 KiB），不返回 HTML、不在服务端解析；浏览器侧 `DOMPurify.sanitize(marked.parse(text))`，外链统一加 `target="_blank" rel="noopener noreferrer"`。
- 相对图片：渲染完做一次 DOM 遍历，把非绝对地址的 `img[src]` 换成 `GET /api/plugins/:id/asset?path=<相对路径>`（带 `x-console-token`）取回的 blob URL。该路由只做三件事——`realpath` 必须在包内、扩展名白名单、单文件 ≤1 MiB，不解析 markdown、不做缓存。
- 为什么不写自己的子集：表格、嵌套列表、转义与消毒的边角会一直漏，漏一次修一次；marked + DOMPurify 打包约 60 KB，与 code-editor 那 418 KB 相比可以忽略。

**页面结构变化：**

- 列表卡片：左侧图标，标题行 `name` + 版本 + 状态，描述一行，下面原有标签（权限/钩子/命令数/块数/调用数）加上清单声明的 `tags`。
- 详情页四个标签：概览 / 配置 / **说明** / **界面**（后两个按 `files.detail`、`files.console` 是否存在出现）。
- 「界面」标签把 `/console-ext/<id>/<files.console>` 放进 iframe，占满内容区；iframe 引用主控台的既有全局样式表，只写自己页面的局部样式。

**侧栏注册点：只渲染声明过的那几条。** 导航是静态 DOM，插件项由清单声明、核心渲染，不做任意 HTML 注入：

```json
"ui": { "menus": [{ "label": "黑话词库", "group": "chat", "order": 40, "icon": "◇" }] }
```

- `group` 只能取既有三组的键 `admin` / `chat` / `ext`（对应 `index.html` 里三个 `nav-label`）。插件不能新增分组——分组是核心的排版决定。
- `order` 0–9999，缺省排在该组末尾；同 order 按插件 id。
- `icon` 可选，一个字符（emoji 或符号，≤4 码元），缺省 `◈`；外观仍由 `.nav-icon` 决定，插件不带图标文件。（0.5.0 阶段② 放宽：也接受包内 `.svg` 路径，见 `PLUGIN_KERNEL.md` 与 D-38。）
- 目标路由 `#ext/<id>` 由路由器现有的「页面 id + 子段」承载，不新开一套路由命名空间：`consolePages` 加一项 `ext`（标题「插件页面」），`sub` 是插件 id；`index.html` 加宿主 `<section data-page="ext" id="section-ext" hidden>`；内容由 `pages/ext/{page.html,page.js,page.css}` 三件套渲染（`hydratePage` 只认这个约定）。
- 侧栏项是 `button.nav-item[data-view="ext"][data-sub="<id>"]`，插在既有 `nav-label` 组的末尾。路由器要配合三处小改：`consolePageGroups` 加一个重建入口（它现在在模块加载时扫一次 `#mainNav`，动态项进来后必须重算才进得了面包屑与分组）、导航点击把 `data-sub` 透传给 `setConsolePage`（现在只传 `view/focus/target/pageTab`）、高亮同时比 `data-view` 与 `data-sub`（否则同一页的多条插件入口会一起点亮）。
- `app.js` 在每次 `/api/plugins` 快照更新后重建这些 `[data-view="ext"]` 项（幂等），启用/禁用/卸载/加载失败即增删；不写 `nav-label`，不写内联样式，不硬编码任何插件名或图标。
- `pages/ext/page.js` 从路由回调拿 `sub`，按 `/console-ext/<id>/<files.console>` 挂 iframe 占满内容区；页面骨架与类名复用 `components/`，只写本页的局部样式。
- 菜单属于清单形状，所以现在定死：没有 `files.console` 或 `console:page` 却声明 `ui.menus` = `invalid`，不留点不开的入口。

### 4.6 安装、来源与内置

- 安装只写 `plugins/`；内置插件在 `builtin-plugins/`，id 冲突时拒绝安装（不覆盖内置）。
- 每次安装/替换在 `state/plugins/<id>/origin.json` 记一行来源：

```json
{ "source": "directory", "ref": "C:/Users/…/my-plugin", "installedAt": "2026-12-02T…", "version": "1.2.0" }
```

`source` 取值 `directory` / `zip` /（阶段③ 再加 `market`）。内置插件不写此文件，来源由路径决定。

阶段③ 装市场插件、或者将来从 git 源装的插件，再往这个文件里加一个 `remote` 键（`{"type":"git","url":…,"ref":…}`），「有来源才可更新」（见 4.8）。现在不预留空字段——本地目录/zip 装的插件本来就没有可更新的远端。

- 卸载：内置 → 拒绝（`builtin`）；安装的 → 插件目录与 `state/plugins/<id>/` 一起移入 `state/_trash/<id>-<ts>/`。
- 暂存搬到 `state/_staging/<id>-<ts>/`，插件根里不再出现 `.staging-*`，加载器的 `跳过 . 开头` 特例可以只作为防御保留。
- 安装前的校验（禁符号链接、禁穿越、限 5 MB / 500 文件）与校验失败的回滚不变。

阶段③ 的市场只决定「往 `plugins/` 装什么」，不改这里的任何形状。

### 4.7 配置：只剩 `config.json`

- 删除 `plugins.json`、`plugins.json.bak`、`plugins.example.json`、`config.mjs` 里的 `PLUGIN_CONFIG_FILE` 与写盘分支、`.gitignore` 里的 `plugins.json` 行（改为 `plugins/`）。
- `updateSettings()` 改走 `saveConfigSection('plugins', next)`，与单插件配置同一条写路径。
- 删除 `plugins.dir` 配置项：插件根由内核常量决定（`builtin-plugins/` + `plugins/`），不再可配。
- `persona.provider` 改名 `persona.providers`，只收数组（空数组 = 不使用插件人格，顺序即优先级）。现状同时接受字符串与数组，等于同一份配置有两个形状；数组足以表达单值，读方少一个分支。
- 保留 `enabled` / `watch` / `limits` / `audit` / `install` / `filters` / `persona` / `plugins` 九段，其余形状不变。

`config.example.json` 已经有 `plugins` 段，不需要再加。

### 4.8 更新（系统与插件）

参考 AstrBot 的两套更新器，它们是分开的，我们也分开：

- 系统更新（`astrbot/core/updater.py` + `astrbot/core/zip_updater.py`）：查发布接口 → 取该 tag 的 `source.zip` → 下载 → 整包替换 → 重启。认的是「版本号 + 包」，不认本地目录里有什么。
- 插件更新（`astrbot/core/star/updater.py`）：`git clone --depth 1` 或 zip → 读远端元数据的 `version` → 与本地比 → 替换目录。认的是「来源 + 版本」。

**系统更新（独立一小步，与插件形状无耦合）**

- 检查：`GET /api/system/update` 返回 `{ current, latest, notes, canUpdate, reason }`。`canUpdate=false` 的三种情形要说清：工作区有未提交改动、不是 git 仓库、远端不可达。
- 执行：`POST /api/system/update` = `git fetch` → 确认可快进 → `git merge --ff-only` → 更新 `package.json` 版本号 → 提示重启。失败不动本地；`state/`、`profiles/` 不参与合并。
- 不做：自建发布服务器（用 GitHub 的 tag 与 Release）、热替换正在运行的进程（重启由部署方式决定）、把 `node_modules` 纳入更新。

**插件更新（阶段③ 与市场一起做，形状现在定死）**

- 前提是「有来源」：`origin.json` 没有 `remote` 的插件不提供更新（本地目录/zip 装的，更新 = 重新安装）。
- 检查：`GET /api/plugins/:id/update` 用 `remote` 拉清单 → 比 `version`（严格 `x.y.z`，按数字段比较）→ 返回 `{ current, latest, size }`。
- 执行：拉到 `state/_staging/<id>-<ts>/` → 校验（清单 `id` 必须与目标一致、`apiVersion` 必须兼容）→ 旧目录进 `state/_trash/<id>-<ts>/` → 原子改名 → 重载 → 失败原路还原并保留旧目录。
- 内置插件不走这条路：版本随系统更新，界面里不出现「更新」按钮。

两件事共用一条规则：**更新只换目录内容，不改 `state/`**。插件数据（`state/plugins/<id>/`）在更新中原样保留，只有卸载才连数据一起进 `_trash`。

### 4.9 界面一致性与组件复用

控制台已有 25 个组件（`code-editor` 是 CodeMirror 封装，不在此数），每个是 `<name>.js`（导出 `*Html` 或 `mount*` 函数）+ `<name>.css`（只引用 `tokens.css` 的变量；`groups` 只有 js、没有 css）：`action-dock / agent-model / alert / card / collapse / date / detail-head / detail-panel / form / groups / key-value / message / message-box / modal / pricing-panel / prompt-card / search-box / select / split-view / table / tabs / tag / terminal / tile / time`。页面代码 import 这些函数拼结构，样式全部走类名。

规则（新增页面与本轮的插件页面都适用）：

- 只允许两类资产：`public/console/css/{tokens,base,layout,grid,utilities}.css` 与 `components/<name>/<name>.{js,css}`。
- 禁止内联 `style="…"`、禁止复制一份卡片/表格/toast 的样式、禁止在页面里重定义 `--` 变量或圆角、阴影、间距。
- 缺件才新建：落 `components/<name>/`，命名与现有 25 个一致，颜色与间距只取 `tokens.css`，并照 `form/demo.*` 的做法补一个 demo。
- 插件页面同样只用这两类资产：`/console-ext/<id>/` 下的 HTML `<link>` 上面那几张 css，`<script type="module">` 从 `/console/components/…` import。插件不打包自己的设计系统，也不覆盖控制台的全局选择器。
- 评审判据：`pages/**` 与 `components/**` 里 `style="` 零命中（宽高由 JS 计算的进度条除外）；页面里新出现的 class 名只允许在 `components/` 下有定义。

## 5 阶段②的前置校验

拿「把记忆、黑话做成插件」倒推，本阶段补完 `console:page` 之后，两个插件差什么：

**记忆（soulkit-memory 这类）**：`memory:provide` 够用；配置是 url + 开关，现有 `configSchema` 够用；「记忆」一级页的数据（列表、搜索、清理）搬到插件页面 + `ctx.console.route`。**不需要内核新增能力。**

**黑话词库**：入站观察（`onInbound`）、注入块（`prompt:provide`）、持久化（`state`）、页面与接口（`console:page`）都够；缺两样：

1. 后台 Agent 提问——学习会话现在是核心自己建内部工作区、起 DSH 会话、发提示词、跟事件。需要 `ctx.agent.ask({ prompt, timeoutMs })` → 文本，权限 `agent:ask`。
2. 声明 Agent 工具——`slang_query` / `slang_submit` 现在是核心动作组的一部分，需要 `ctx.actions.register(...)`，权限 `action:provide`，声明仍走 `src/actions/` 的同一份声明形状。

这两项在阶段② 第一步加（权限名届时定），不升 `apiVersion`（它们是 `ctx` 方法，不是清单形状）。现在没有第三方插件，加权限不产生兼容负担。

## 6 分步落地

每步都能单独跑起来、单独验收，不需要中间态兼容。

**① 配置单源。** 删 `plugins.json` 相关代码与文件；`updateSettings` 改走 `saveConfig`；控制台文案改口；测试里的写盘改到 `config.json`。
判据：全仓 grep `plugins.json` 只在 `CHANGELOG` 与归档文档里出现；`npm run test:plugin` 全绿。

**② 目录标准。** 新建 `builtin-plugins/`，两个自带插件整体迁入；`plugins/` 加进 `.gitignore` 并在启动时 `mkdir -p`；`state/plugins/audit.jsonl`、`state/_staging`、`state/_trash` 就位；删 `plugins.dir`。
判据：`git status` 干净；`ls plugins/` 为空且能被自动创建；内核日志显示两个内置插件加载成功。

**③ 清单 v2 与权限改名。** `files` 四指针 + `apiVersion: 2` + `resolvePackageFile` 统一校验 + 图标/说明/界面三类权限联动校验；13 项权限按 4.3 改名，`PERMISSION_ALIASES`、`ctx.qq`、`fetchJson` 同一步删除（它们和被改的名字是同一件事）；两个自带插件补 `icon.svg`（各画一个）。
判据：`node scripts/test-plugin-kernel.mjs` 覆盖新校验（缺权限、越界、超限、类型不符）；故意写坏的清单得到可读的 `invalid` 原因；旧权限名一律 `invalid`。

**④ 控制台展示。** `components/markdown/` 与 `npm run build:console-vendor` 产出 vendor 文件、图标内联、`/api/plugins/:id/detail` 返回原始 markdown、`/api/plugins/:id/asset` 读包内资源、列表卡片改版（含 `tags`）、详情页加「说明」标签。
判据：`npm run verify:console-vendor` 通过；两个自带插件的 README 在控制台看得到、图能显示；相对路径图片经 asset 路由出图；越界 `path` 返回 404。

**⑤ 插件自带界面与侧栏注册点。** `console:page` 权限、`/console-ext/<id>/*` 静态路由、`ctx.console.route`、`/plugin-api/<id>/*` 分发、`ui.menus` 校验与 `app.js` 的导航重建、`#ext/<id>` 路由、详情页「界面」标签。
判据：一个测试用插件挂一页 + 一个接口，在控制台里点得开、数据出得来；越界路径 404；禁用后侧栏项消失、启用后回来；没有 `files.console` 却声明 `ui.menus` 的清单被拒。

**⑥ 安装与来源。** `origin.json`、内置不可卸载、暂存移位、卸载连数据进 `_trash`。
判据：装一个本地目录插件 → 有 `origin.json` → 卸载 → 插件与数据都在 `_trash`；对内置插件点卸载被拒。

**⑦ 系统更新。** 4.8 前半：`GET/POST /api/system/update`、控制台「调试与运维」里的入口、失败即不动的快进流程。
判据：有未提交改动时 `canUpdate=false` 并给出原因；干净仓库能快进到新 tag；失败后 `git status` 与版本号都不变。

**⑧ 收尾。** `package.json` 加 `test:plugin` 并把四个脚本挂进 `test:audit` 清单；两个自带插件的 README 按新口径改写；`docs/spec/PLUGIN_KERNEL.md` 整篇重写为 v2；`docs/spec/FOLDER_MAP.md` 与新路由；`docs/guides/CONFIGURATION.md` 删 `plugins.json` 段；`npm run docs:index`。
判据：`npm run test:audit` 全绿；`npm run docs:index` 无 diff；grep 不出任何旧口径。

## 7 不做的

| 不做 | 理由 |
| --- | --- |
| 插件签名、来源校验、市场 registry / GitHub 源 | 阶段③，届时只加数据与一条来源取值 |
| `engines` 版本门禁 + 精确豁免文件 | DSH 需要它是因为有 npm 第三方生态与 pnpm 依赖图；我们的插件是本地目录、更新靠整包/目录替换，`apiVersion` 足够 |
| 自建发布服务器、自有更新通道 | 用 GitHub 的 tag 与 Release；系统更新就是一次 `git merge --ff-only`（4.8） |
| 插件依赖安装（pip/npm 拉三方包） | 插件是本地目录里的 `.mjs`，没有依赖清单；需要新库就随包带 vendor 产物 |
| Cordis 式 DI / Fiber / 声明式服务注入 | 现有钩子 + 显式注销已经等价，引入就是两套生命周期 |
| `manifestVersion` + `dsh` 段式的双层声明 | 我们的清单是严格白名单，每个字段只有一个强制点，不需要「声明了但不一定检查」的第二层 |
| 配置 schema 的密钥脱敏、嵌套对象、动态选项 | 现有 4 种标量 + `enum` 覆盖了两个自带插件的全部需要；等真有需求再加，届时不动清单形状 |
| 插件市场宽进校验（未知字段忽略、`null` 当缺失） | 与严格清单自相矛盾；要宽也只该宽在索引导入侧，且带 `format` 版本号 |
| 插件任意注入 HTML、自建导航分组 | 只接受 `ui.menus` 声明，只进既有三组（4.5）；注入 HTML 就等于把控制台的排版交给插件 |

## 8 影响面

| 范围 | 文件 |
| --- | --- |
| 内核 | `src/plugins/{manifest,config,kernel,host-api,install,config-schema}.mjs` |
| 宿主接线 | `src/bridge.js`（`createPluginKernel` 参数、`/api/plugins*` 路由、`/api/system/update`、`/console-ext/*`、`/plugin-api/*`、控制台页面路由） |
| 控制台 | `public/console/pages/plugins/{page,plugin-detail,fields}.js`、`public/console/js/{app,router}.js`（侧栏重建与 `#ext/<id>`）、新增 `public/console/components/markdown/`、`scripts/{build,verify}-console-vendor.mjs`、`package.json`（devDeps: `marked`、`dompurify`） |
| 插件目录 | `plugins/` → `builtin-plugins/`（两个插件 × 3 文件 + 两个 `icon.svg`） |
| 配置 | `config.example.json`（无需改）、`.gitignore`、删 `plugins.json*` 与 `plugins.example.json` |
| 测试 | `scripts/test-plugin-{kernel,install,config-schema}.mjs`、`test-transport-plugin.mjs`、`scripts/test-config-unify.mjs`、新增 `test-plugin-console.mjs`；`package.json` |
| 文档 | `docs/spec/PLUGIN_KERNEL.md`（重写）、`docs/spec/FOLDER_MAP.md`、`docs/spec/{EXTENSION_PLATFORM,PERSONA_PROVIDER}.md`（涉及 `plugins.json` 的段落）、`docs/guides/CONFIGURATION.md`、`README.md:329-330`、两个自带插件 README、无版本号的 `CHANGELOG.md` 新条目 |
| 不追改 | `CHANGELOG.md` 历史条目、`docs/release/**`、`docs/archive/**` —— 它们是历史记录 |

`docs/_internal/` 下的 `PLUGIN_ROADMAP.md`、`STATUS.md`、`PARITY.md`、`UNIFY_PLAN.md` 是本地笔记（未入库），其中插件段落与本文冲突的，按本文覆盖。

## 9 已定与待定

本轮已定，§4 已按此改写：

| 项 | 结论 | 依据 |
| --- | --- | --- |
| 目录 | 两目录 `builtin-plugins/` + `plugins/` | AstrBot 也是这么分的：`astrbot/builtin_stars/` 的模块打 `reserved` 标记、不可卸载，用户插件在 `data/plugins/`。不是我们自创的形状 |
| 说明文档 | vendor `marked` + `DOMPurify`，同 code-editor 范式 | 不重复造轮子；自研子集的边角会一直漏 |
| 插件自带界面 | 纳入本次（`console:page`） | 否则阶段② 剥离时还要再改一次内核、路由、权限表 |
| 权限名 | 统一 `<域>:<动作>`，13 项一次改齐 | 旧名一律不接受，成本由 `apiVersion: 2` 一次付清 |
| `persona.provider` | 改名 `persona.providers`，只收数组 | 同一份配置现在有字符串与数组两个形状 |
| 更新 | 系统更新独立一步（§6 ⑦）；插件更新随阶段③ | 两者唯一耦合点是 `origin.json` 的 `remote` |
| 标签与分类 | 包内只有 `tags`（0–8 个自由词）；分类留给阶段③ 的市场索引 | AstrBot 的插件元数据只有 name/desc/version/author，检索元数据全在索引侧；DSH 也是包内 `keywords`、索引侧 `categories`/`labels` |
| 界面注册点 | 只做 `ui.menus` 一个声明点，只进既有三组 | 页面、卡片、表单已有 25 个组件；再放任意 HTML 或自建分组就是第二套风格 |

待定，等做到那一步再定：

1. **阶段② 之后侧栏「记忆」「黑话词库」两个一级页的去向。** 页面搬进插件自带界面之后，是留一个指向插件页的入口，还是删掉这两项、统一从「扩展 → 插件」进。取决于届时插件页放多深，现在定是猜。
