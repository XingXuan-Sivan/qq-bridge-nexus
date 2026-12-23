# 控制台：结构、组件与门禁

改 `public/console/` 前先读本文。本文是控制台前端的**单一入口**：结构、目录规则、设计令牌、组件 API、契约与门禁都在这里。

> 历史批次，相关页面与档案模型已在 0.4.2 移除：文中提到的「话术与行为」页行为档案清单、`defaultBehavior`、`assets.behaviors`、`behaviors[]` 属于旧平台页；现行平台详情有「调度机制」页（`GET/PUT /api/platforms/:id/scheduling`，预设下拉 + 自动表单）与「行为表现」页（`GET/PUT /api/platforms/:id/behavior`、`POST /api/platforms/:id/behavior/restore`），会话详情的行为是只读展示。

配套文档：

| 文档 | 内容 |
| --- | --- |
| [CONSOLE_FORMS.md](./CONSOLE_FORMS.md) | 表单系统规格：16 个控件工厂、`createForm()` 内核、校验与条件显示、字段注解 |
| [CONSOLE_FORM_LESSONS.md](../design/CONSOLE_FORM_LESSONS.md) | 表单迁移踩坑与检查清单（迁页面前先读） |

---

## 1. 零构建结构

没有打包器、没有前端 npm 依赖，靠浏览器原生 ESM。

| 位置 | 作用 |
| --- | --- |
| `public/console/index.html` | 唯一入口：侧栏（底部是连接状态、版本号与新版本标签）、顶栏（折叠按钮 + 面包屑 + 全局搜索 + 主题 / 刷新两个无边框图标按钮，是 `<body>` 的直接子元素，窄屏排在导航之前）、各页 `<section>` 占位、弹窗（含「新版本」更新弹窗） |
| `public/console/js/app.js` | 启动：加载页面片段、初始化路由、绑定全局交互 |
| `public/console/js/router.js` | `consolePages` 路由表、`hydratePage()`（按需 fetch `pages/<name>/page.html` 与 `page.css`）、`parsePageHash()` / `onPageRoute()`（页面子路由）、hash 恢复、`onPageRefresh` |
| `public/console/js/api.js` | 所有 `/api/*` 调用与错误归一 |
| `public/console/js/ui.js` | `esc`、`showConsoleToast`、`setMsg` 等小工具 |
| `public/console/js/registry.js` | **平台注册表**（C7，原名 `js/platforms.js`）：`loadPlatforms()` 读 `GET /api/platforms/registry`（用户平台与 Agent 平台同一份响应），对外给 `registryMeta` / `platformLabel` / `capabilityLabel` / `conversationTypeLabel` / `conversationTypeTone` / `platformFilterOptions` / `platformLimits` 等查表函数与中文标签表。**页面不得再写死平台名**：列名、筛选、标签、上限都从这里取；全仓库只有这一个文件打这个端点 |
| `public/console/components/<name>/` | 组件：`<name>.js` 与 `<name>.css` 同住 |
| `public/console/css/*.css` | `tokens` → `base` → `layout` → `grid` → `components` → `utilities`，**顺序即层叠顺序** |
| `public/console/pages/<name>/` | 页面片段：`page.html` + `page.js` + `page.css`，由路由按需加载 |

关键约束：`index.html` 的 `<link>` 顺序决定层叠顺序；页面 CSS 在片段 hydrate 时才插入，所以**页面样式天然晚于全局样式**——这是「页面里的控件和右上角不一致」的常见来源。

---

## 2. 目录约定

```
public/console/
├─ index.html
├─ css/                 # 只有全局层
│  ├─ tokens.css        # 设计令牌（颜色、圆角、间距、字号、断点）
│  ├─ base.css          # 重置与排版基线
│  ├─ layout.css        # 骨架：侧栏、顶栏、工作区、滚动区
│  ├─ grid.css          # 栅格：.cols / .col-* / .stack / .cluster
│  └─ utilities.css     # 工具类（u-*），只做布局，不做外观
├─ components/          # 一个组件一个目录，js 与 css 同住
├─ pages/<name>/        # 页面片段（只在两页以上复用的东西才上提成组件）
└─ img/ gate/           # 静态资源、401 门页
```

六条规则：

1. **一个组件一个目录**，`<name>.js` + `<name>.css` 同住，方便连样式一起搬；样式跟着组件走，不汇到公共文件里。
2. **js 只导出工厂与绑定函数**：`xxxHtml(opts)` 返回 HTML 字符串、`bindXxx(root, opts)` 负责事件；不导出全局副作用、不在 import 时执行 DOM 操作。
3. **css 自包含**：组件 css 只写自己的类名（`.searchbox`、`.modal`…），**不写标签选择器、不做全局重置**；颜色/圆角一律取 `var(--…)` 令牌。唯一例外是 `components/sidebar/sidebar.css`：折叠动画靠 `<html data-sidebar>` 上的属性选择器改外壳 `<body>` 的栅格列宽，因为被折叠的正是 `body` 的栅格，没有任何组件自己的类能表达它。
4. **外观不许依赖标签属性**：不要用 `input[type=text]` 这种靠属性命中的规则当组件外观来源——漏写 `type` 就会退回浏览器默认样式。
5. **页面专属组件先留在页内**：只服务一个页面、短期不会复用的，写在 `pages/<name>/page.js`；等第二个使用者出现再上提到 `components/`。
6. **样式只在两处**：全局层（`css/`）与组件层（`components/*/*.css`）。页面 `page.css` 只写该页独有的布局微调。

### 2.1 加载方式

- 全局层：`index.html` 里按 `tokens → base → layout → grid → 各组件样式 → utilities` 顺序 `<link>`（顺序不能改）。
- 组件层：在 `index.html` 里逐个 `<link href="/console/components/<name>/<name>.css">`，放在全局层之后、页面片段之前。**不做 `@import` 聚合**。
- 页面层：由 `router.hydratePage()` 动态插入 `pages/<name>/page.css`，天然最后生效。
- 服务端：放行规则在 `src/bridge-runtime.js` 的 `GET /console/(css|components|js|img|fonts|pages|gate)/` 那一行（`src/http/static.mjs` 只校验前缀、穿越、符号链接与 MIME，没有目录白名单）。新增资源子目录时改这一处正则即可，安全边界不变。

### 2.2 数据新鲜度

- **下拉 / 候选列表不做模块级永久缓存**：人格、平台、权限条目这类可在别处增删的目录，**每次打开弹窗都重拉**（如 `pages/sessions/page.js` 的 `ensurePersonaCatalog()`）；拉取失败沿用上一次结果，别让下拉突然空掉。拿到一次就永不失效，会表现为「在人格页新建了卡，回会话详情看不到，必须刷页面」。
- **「跟随全局（当前：…）」必须写出可读名字**：后端把整份定义一起给（`/api/sessions/<key>/profile` 的 `behavior`（`name` + `override`）、`permission`（`options` + `effective`）、`agentPreset`（含 `catalogDefault` 与 `options`）），页面侧再兜一层（取不到就用 id）——不允许出现只有一个破折号的选项。
- 缓存只给「不常变且自己维护生命周期」的东西（参考组件里的单飞与 TTL 写法）；目录类数据一律现取。

### 2.3 页面子路由

hash 形状是 `#<page>[/<sub>[/<tab>]]`：`page` 必须在 `consolePages` 里，`sub` / `tab` 对路由器是**不透明字符串**（`agent:dsh`、插件 id、页内分段名）。

- 页面用 `onPageRoute(page, ({ sub, tab }) => …)` 注册「子段变了要做什么」；路由器在片段 hydrate 完成后才调，所以注册写在 `init()` 里。
- 二级页的返回用 `setConsolePage(page, { sub: '' })`，**不用 `history.back()`** —— 从外部深链进来时栈里没有上一页，`back()` 会把用户送出控制台。
- 面包屑不参与子段：二级页自带标题与返回按钮，`consolePages` 不长第三列标题。
- 同页换子段也算一次离开，`setPageLeaveGuard()` 的第三参数 `{ fromSub, toSub }` 用来判断要不要拦未保存修改。

---

## 3. 设计令牌与栅格

### 3.1 语义别名

原则：**原变量名全部保留、一个不改**；只新增一层语义别名与两组新令牌（间距、断点）。新组件只写语义别名，老样式不动，逐步收敛。

| 语义 | 现有令牌（举例） | 语义别名（新增） |
| --- | --- | --- |
| 页面底色 | `--bg` | `--color-bg` |
| 卡片/面板 | `--surface` `--card` | `--color-surface` |
| 次级面 | `--surface-subtle` `--surface-sunken` `--surface-hover` | `--color-surface-2/3` |
| 正文/次要/占位 | `--text` `--text-secondary` `--muted` `--placeholder` | `--color-text` `--color-text-muted` `--color-text-faint` |
| 边框 | `--border` `--border-input` `--border-strong` | `--color-border` `--color-border-strong` |
| 强调 | `--accent` `--accent-hover` `--accent-soft-bg` `--accent-border-focus` | `--color-accent` `--color-accent-hover` `--color-accent-soft`（焦点环仍用 `--accent-ring`） |
| 语义状态 | `--ok` `--err` `--warn-fg` `--danger-solid` | `--color-ok` `--color-danger` `--color-warn` |
| 徽章 | `--pill-*-bg/fg` 6 个 | `--badge-{blue,green,red,muted}-bg/fg` |
| 圆角 | `--radius`(16) `--radius-sm`(10) | `--radius-md`(12) `--radius-pill`(999) |
| 阴影 | `--shadow-card/md/pop/modal` | `--elevation-1/2/3/4` |
| 字号 | 散落 `12px…20px` | `--text-xs/sm/base/md/lg/xl` |
| 间距 | 无（各处手写 4/6/8/10/12/14/17/20/24/30） | `--space-1..8` = 4/6/8/10/12/16/20/24 |
| 断点 | 散在 `@media` 里 | `--bp-sm` 760 `--bp-md` 900 `--bp-lg` 1180 `--bp-xl` 1500 |

### 3.2 栅格

页面根不再套外壳主网格：`main > section[data-page]` 是普通容器，页面里的块按纵向流排。需要分栏时**由区块自己声明**，用 `css/grid.css` 的 `.cols`（12 列）、`.col-1..12`、`.col-{sm,md,lg,xl}-*`、`.stack`（纵向堆叠）、`.cluster`（横向换行）。断点与上表一致，**移动优先 `min-width`**。

`.row` 仍是工具栏行；`.cols` 是显式栅格，不要给页面根加栅格类。

### 3.3 输入元素外观

基础输入规则用 `:where()` 降特异性，避免「必须靠顺序压过去」：

```css
:where(input:not([type=checkbox]):not([type=radio]):not([type=file]):not([type=range])),
:where(textarea), :where(select) { /* 原有外观 */ }
```

### 3.4 工具类

现有 `u-*` 只增不改；响应式显隐为 `u-hide` / `u-hide-md` / `u-show-md`，间距为 `u-gap-1..8`。工具类只做布局，不做外观；**不要用工具类控制组件宽度**（特异性会被组件规则盖掉）。

---

## 4. 组件 API

组件只导出**纯函数**（HTML 字符串）或幂等的 `init/hydrate` 函数，不自己找页面节点、不绑全局事件。页面 `page.html` 只留容器与宿主；卡片、折叠面板、标签、提示条等外壳一律由 JS 生成。

### 4.1 卡片 `card`

```js
cardHtml({ id, title, note, description, actions, body, footer, className, headId, bodyId })
mountCard(host, spec)   // 替换宿主内容并返回 section
```

- 固定输出 `<section class="card">`（不带位次类），`title` 写成 `<h2>`；`note` 写成 `h2[data-note]`，由 CSS `::after` 渲染到卡片头右侧。
- `actions` 放卡片头右侧；`description` 是标题下的说明（HTML 片段，调用方负责转义）；`body` 包进 `.card-body`；`footer` 包进 `.card-foot`。
- 卡片宿主用 `.page`（页面根）或 `.stack-page`（页内纵向堆叠区），宿主自己负责 22px 间距；卡片不再靠 `span-all` 占位。
- 页面切入动画不属于页面：它在壳层的路由表面上（`.page-heading` 与 `section[data-page]` 一起淡入，规则见 §6）。页面 CSS/JS 不写 `animation` / `@keyframes`，新页面零配置自动获得。
- 无标题的分组卡用 `className:'is-group'` + `collapseHtml`，或只给 `body`。

### 4.2 折叠面板 `collapse`

```js
collapseHtml({ id, title, body, open, persist, plain, className, elementId })
hydrateCollapses(root)   // 恢复 persist 的展开状态（幂等）
```

输出 `<details class="settings-group"><summary>…</summary><div class="settings-content">…</div></details>`。页面级「默认展开第一组 + 按页面记忆」由 `components/groups/groups.js` 的 `initGroups(host,{pageId})` 负责，**不要**再叠一层 persist。

`plain: true` 加 `.is-plain`：去掉外框与底色，只留一行可点的小标题。用于**卡片内部的分类分组**（平台清单的两个分类）与**详情页的只读附注段**（原始声明）——这两种位置再套一张卡就会变成卡中卡。

**折叠动画是公共口径，不在各组件里各写一套**：

- 折叠卡片 / 折叠组（所有 `<details>`）：`css/base.css` 的 `details::details-content` 把内容盒 `block-size` 从 `0` 过渡到 `auto`，`content-visibility` 用 `allow-discrete` 延迟切换；组件只写外观。
- 折叠表与树表：行高由单元格内容撑开、`<tr>` 自己过渡不了。`components/collapse/collapse.js` 的 `foldTable()` 在点击时把参与折叠的每个单元格内容包进 `.fold-clip`，由 `components/table/table.css` 过渡「内容高度（`height: 0 ↔ auto`）+ 单元格上下内边距」——行高随内容连续变化，子行是逐行长出来的，下方的行（包括页面上跟随的卡片）跟着连续移动，不会再「子行瞬间跳出、只有底部空框在收」。
- 组件只提供 `apply`（真正的行显隐）与 `mark`（箭头/`aria-expanded` 立刻生效），动画与收尾时机都由 `foldTable` 统一管。
- 时长与缓动只来自 `tokens.css` 的 `--fold-dur` / `--fold-ease`；`prefers-reduced-motion: reduce`、浏览器不支持 `interpolate-size: allow-keywords`、或一次折叠超过 80 行（逐行重排会卡）时直接切换，不跑动画、也不留 `.fold-clip` 包装。

```js
foldTable(tableWrap, {
  open,
  rows,                                  // 参与动画的行（展开给下面一层，收起给整棵子树）
  apply: (value) => { /* 真正的行显隐 */ },
  mark: (value) => { /* 箭头 / aria 立刻更新 */ },
})
```

### 4.3 标签 `tag`

```js
tag(text, { type: 'default|primary|success|warning|danger|info', size: ''|'sm', title })
```

输出 `<span class="tag tag--<type>">`。`.pill` 已彻底删除，旧类名要改成 `tag`；动态拼接处同样用 `tag()` 或 `tag tag--*`。

### 4.4 提示条 `alert`

```js
alertHtml({ id, elementId, type, title, description, html, hidden, closable, boxed, persist, actions, className })
mountAlert(host, spec)
hydrateAlerts(root)      // 隐藏已关闭项 + 绑定关闭按钮（幂等）
dismissAlert(id, persist) / resetAlert(id)
```

- 结构：图标 + 标题 + 描述 +（可选）操作；`closable` 时带关闭按钮，按钮排在正文之后（右侧）。
- `boxed: true` 换成整圈边框的说明卡（`.alert--boxed`），用于「整段说明要先读」的场合；
  不传则只有左侧一条竖色条（`.alert` 的默认形态），适合一行结论。
- 页面里那种「一段要连着读完的说明」直接用 `boxed` 变体，**不要**再自造 `.xxx-note` 容器或另写一套颜色。
- 关闭状态记录在 `localStorage['qq-console:alert-dismissed']`（`persist:'session'` 用 sessionStorage）；`resetAlert(id)` 可恢复。
- 复杂内容走 `html` 参数，`description` 只放纯文本。纯页面说明**不要**收敛成 Alert。

### 4.5 消息提示 `message`

```js
toast({ type: 'info|success|warning|danger', title, message, duration, closable })
clearToasts()
setMsg(text, tone) / clearMsg()   // 页面内联状态行，app.js 依赖，勿删
```

`toast` 是全局堆叠（`.message-stack`），视口顶部居中、自上而下堆叠，悬停暂停计时；默认不显示关闭按钮，需要常驻或手动收起时传 `closable: true`。底色/边框/圆角/阴影与卡片同一套令牌，语气靠图标与标题色区分。`js/ui.js` 的 `showConsoleToast` 已转发到这里。

### 4.6 消息弹窗 `message-box`

```js
await confirmBox({ title, message, type, confirmText, cancelText, danger })  // → boolean
await alertBox({ title, message, type })                                    // → void
```

替代浏览器原生 `confirm/alert`（401 门页除外）；内部复用 `components/modal` 的三段式弹窗，按钮带 `[data-box-confirm]` / `[data-box-cancel]`，UI 回归测试按这两个选择器自动确认。

### 4.6b 图标 `icon`

```js
iconHtml({ icon, title, size, chip, tone, className })   // → HTML 片段
normalizeIcon(icon, title)                              // → { kind, value }
hydrateIcons(root) / observeIcons()                     // 内联 svg 与动态节点观察
```

- 页面上所有图标位都走这一份，不要在页面里另写字号或宽高。来源四种：`{ glyph }` 字形、`{ svg }` 包内 svg（路径或 data URL）、`{ src }` 位图、`{ font }` 外部图标库的 class（如 `bi bi-folder`）；直接传字符串时按后缀/空格/其它自动判定。
- 尺寸五档：`xs` 18px（侧栏）、`sm` 24px、`md` 32px、`lg` 36px（详情页头）、`xl` 44px（列表卡片）；`chip` 加外框与底色（平台卡、插件卡那种图标块），不加就是裸图形。
- svg 一律内联进 DOM（`[data-icon-src]` 占位 → 内联），因为 `<img>` 里的 `currentColor` 拿不到页面颜色，暗色主题下会糊进背景；位图没有这个问题，退回 `<img>` 按原色显示。data URL 自己 base64 解码（CSP 的 `connect-src` 拦 `fetch('data:')`）。

### 4.7 卡片 `tile`

```js
tileHtml({ id, title, icon, badges, meta, description, tags, facts, error, actions, body, interactive, className })
```

- `badges` / `actions` 是 HTML 片段（调用方转义文本）。
- `meta` 是来源信息行（作者、星数、下载量这类一句话补充），与标题同排显示在图标右侧、标题下方，单行省略不换行；`facts` 是适用范围信息（平台、桥接版本这类），可给字符串或 `{ text, title }`，渲染在自定义标签下面，用描边样式与自定义标签区分（一个是分类、一个是声明条件）。卡片头部「图标 + 标题/来源两行」的结构与行距由 `.tile-head` 统一给，页面不要再各自写。
- `tags` 是字符串数组，卡片只给一行：放不下时由 `fitTiles` 在行尾收成 `+n`（悬停列出被收起的标签），页面不写折叠逻辑。
- `description` 固定两行、超出省略；`fitTiles` 量出溢出时补 `title`，悬停看全文。
- `icon` 是 `{ glyph | src | svg | font, tone }`（`tone` = `accent`/`ok`/`warn`/`danger`），交给 `components/icon` 组件渲染；**不传也渲染图标位**，内容取标题首字（弱化一档）。这样 DOM 结构不因有无自定义图标而分叉，作者将来补图标只需传参。
- 给了 `body` 就不再输出默认的标题/描述/标签行（此时图标也由调用方自己放）。
- `interactive: true` 让整张卡可点：输出 `role="button"` + `tabindex="0"`，配合页面的点击委托（排除卡内的 `button` / `a`）与 `Enter` / 空格键进二级页。平台清单与插件清单就是这么用的。
- 渲染完调一次 `fitTiles(root)`（`import { fitTiles } from '../../components/tile/tile.js'`）：介绍的两行截断提示与标签行的 `+n` 都在这一步算；组件自己监听视口变化重测，页面不再各写 `resize`。
- 插件页、人格页与平台清单的列表都用它，样式 `.tile` / `.tile-head` / `.tile-head-body` / `.tile-actions` 共享（均在 `components/tile/tile.css`）；图标位本身是 `components/icon` 的 `lg` 档带框图标块。

### 4.8 其它

| 组件 | 导出 | 说明 |
| --- | --- | --- |
| `split-view` | `splitViewHtml({ id, listLabel, listHtml, detailHtml, empty, toolbar, className })` / `splitItemHtml({ key, title, meta, badges, active, attrs })` / `setSplitActive(root, key)` / `initSplitView(root, { onSelect, onEnter })` | 左栏宽度的唯一开关是 CSS 变量 `--split-list-w`（默认 `minmax(272px, 348px)`），页面在自己的 `page.css` 里对宿主作用域重设它，组件不接收宽度参数；`toolbar` 槽里放 `tableToolbarHtml()` 生成的工具栏（槽内搜索框按整栏撑开、工具栏不再留表格的上边距）；`split-detail` 是一列分节卡（flex column，卡间距 16px），多张 `cardHtml()` 直接放进去，不再另套容器；窄屏 ≤900px 自动上下堆叠。**现仅 MCP 页使用**，并把 `--split-list-w` 重设为 `minmax(300px, 360px)`：平台页已改为「卡片网格清单 + 二级页」（见 [CONSOLE_FORMS.md](./CONSOLE_FORMS.md) §4），不再适合塞进两栏 |
| `table` | `tableHtml(columns, rows)` / `dataTableHtml({ columns, rows, …, fit })` / `tableToolbarHtml({ … })` | 页面不许手写表格骨架；工具栏 + 表体 + 分页的完整表格用 `dataTableHtml`。键值表（属性 / 开关这类两三列的短表）传 `fit: true` 去掉 1000px 最小宽度，否则会在分栏右栏、窄卡片里溢出并被硬切。卡片墙（`.tile-list`）要分页时用导出的 `pagerHtml(page, pages)` + `bindPager(nav, { page, pages, onPage })`，与表格共用同一套 `.pager` 样式，页面不另写分页标记 |
| `tabs` | `tabsHtml({ items, active, attr, compact, label, id, className })` / `initTabs(container, { attr, panelAttr, panels, persist, onChange, panelOf })` | 页内分段标签的唯一实现：标签条 + 面板显隐 + 可选的 `localStorage` 记忆。`items` 里给 `count` 就渲染计数槽，之后用 `setCount(id, n)` 更新；多个标签共用一块面板时传 `panelOf(id)` 映射面板名（分栏共用候选列表的页面）。键盘 Home/End/左右箭头换焦，`select(id)` 同时同步 `aria-selected` 与 `tabindex`。页面不再手写 `.page-tabs` 标记或自己绑点击 |
| `detail-head` | `detailHeadHtml({ title, code, meta, badges, backLabel })` | 二级页页头：返回按钮（`data-detail-back`，点击由页面的事件委托接住）+ 标题 + 可选的 `code` 次级标识 + 一行说明 + 右侧徽标。`title` / `code` / `backLabel` 由组件转义，`meta` 与 `badges` 是已渲染的片段（调用方转义）。样式 `components/detail-head/detail-head.css` 写 `grid-column: 1 / -1`，直接放进 `display:contents` 的二级页外壳即可；现在它放在 `detail-panel` 大卡里，那条网格声明在卡内不再生效（卡不是网格容器）；平台详情与插件详情共用 |
| `key-value` | `keyValueHtml({ rows, columns })` | 键值网格：把两三列、行数又少的「属性 / 值」表格摊成「两对一行」（`columns` 可 1–3）。值可以是 HTML 片段（标签、代码、补充说明），调用方转义；一行放不下就只开一对（`columns: 1`），长值给 row 加 `wide` 独占整行。**短属性优先用它，不要用 `dataTableHtml`**——两列表格会一屏只放十行、剩下都是留白，还给人「这是可排序数据集」的错觉 |
| `detail-panel` | `detailPanelHtml({ body })` / `detailSectionHtml({ title, note, actions, body })` / `detailCardHtml({ title, note, value, text, hint, actions, body })` / `detailCardsHtml(cards, { wide })` | 详情页版面：**整页就是一张大卡**，页头、结论句、标签条与面板都在卡里；卡内按分区排，分区之间靠分隔线分层；分区里的短内容用带边框小卡（`.detail-panel-card`），给 `value` 就是「标签 / 数值 / 脚注」的数字卡，`wide` 用于药丸清单或带表单的一组。大卡里再挂 `cardHtml` 的组件（平台、行为档案）会被统一降成小卡外观。**详情页不要再用多张 `.card` 平铺，也不要把页头留在卡外** |
| `sidebar` | `initSidebar({ scope, root, toggle })` → `{ state, set, toggle }` | 侧栏外壳（`.sidebar` 与 `<body>` 的栅格）留在 `css/layout.css`，内部结构与折叠动画都在 `components/sidebar/sidebar.css`。折叠状态写在 `<html data-sidebar="expanded\|collapsed">`；初值由**非 module 的 `js/sidebar-boot.js`** 在样式表之前先写（与 `theme-boot.js` 同理，否则首屏会先按展开画一遍再收起），`initSidebar()` 只在之后接管。折叠是**迷你态**而不是消失：栅格收到 `64px`（动画就是 `grid-template-columns` 的 `.26s` 过渡，`prefers-reduced-motion` 时关掉），品牌只留图形、`.nav-label` 换成分隔线、`.nav-text` 收起、`.nav-count` 变成图标右上角小角标、底部只留连接状态的圆点，**导航图标仍可点、仍能切页**，所以折叠态不挂 `inert` / `aria-hidden`；按钮同步 `aria-expanded` / `aria-label`（折叠侧栏 / 展开侧栏），localStorage 键 `qq-console-sidebar`；≤760px 折叠不生效（窄屏走顶部横条，并隐藏底部状态 / 版本那一行与品牌标题行）。折叠按钮 `.nav-toggle` 与顶栏主题、刷新按钮同一档：`.btn.btn-plain` + 无边框（`css/base.css` + `css/layout.css` 的 `.icon-button`），页面不写自己的折叠逻辑 |
| `search-box` | `searchBoxHtml({ id, placeholder, value, label, className })` / `bindSearchBox(input, onQuery, { onEnter })` | 固定产出 `type="search"` + `class="search-box"`，宽度用 `input.search-box--w240` 而不是工具类。现在**只有顶栏一份**（`#consoleSearch`），页面里不再放搜索框 |
| `modal` | 三段式弹窗 | 被 `message-box` 复用 |
| `form` | 见 [CONSOLE_FORMS.md](./CONSOLE_FORMS.md) | 表单控件工厂与 `createForm()` |

### 4.9 搜索框：一个具体的反例

**现象**：右上角全局搜索与页面内搜索外观不一致，页面里的看起来「像没上样式」。

**根因**：页面里的搜索框写成 `<input class="u-maxw-240 search-box">`，**没有 `type` 属性**；而输入框基础外观规则当时是 `input[type=text],input[type=search],…`。`[type]` 不匹配 → 整条规则不生效 → 只剩浏览器默认描边。

**做法**：组件固定产出 `type="search"`；`input.search-box` 自包含声明背景/描边/圆角/内距/字号与 Safari 原生装饰；全局层不再写搜索框外观；静态断言锁住「`input.search-box` 是唯一定义处、`#consoleSearch` 带 `type="search"`」。

**现状**：原来 `.page-heading` 里那个搜索框会随每页重复出现，现已删掉，全局搜索只剩顶栏一份（`#consoleSearch` + `#searchResults`，`positionConsoleSearch()` 用 `position:fixed` 定位结果面板）；表格自己的本地筛选（`tableToolbarHtml` 的 `search`）仍留在工具栏里，与全局导航搜索是两件事。

**判据**：1440 宽下顶栏搜索框在描边、圆角、高度、字号上只有一份定义；`node scripts/test-console-static.mjs` 通过；把 `type` 或 class 删掉时断言能红。

---

## 5. 表单

表单不做零散 `field`，统一并入表单系统：16 个控件工厂（文本/数字/密码/多行/下拉/单选组/多选组/复选/开关/文件/日期/时间/日期时间/时间区间/只读/动作区）+ `createForm()` 内核（类型化取值、字段与跨字段校验、条件显示、提交态、脏值守卫）+ 字段注解（说明/警告/危险/文档）。

完整规格与迁移步骤见 [CONSOLE_FORMS.md](./CONSOLE_FORMS.md)；迁页面时对照 [CONSOLE_FORM_LESSONS.md](../design/CONSOLE_FORM_LESSONS.md) 的检查清单。

---

## 6. 必须不变的契约

改样式可以，这些不能动：

- **每个 DOM id 存在且唯一**（`scripts/test-console-ui.mjs` 的 `Legacy config IDs remain present and every DOM ID is unique`）。
- **写载荷基线原样**（`scripts/console-ui-contracts.json`，逐条比对 `method` + `path` + `body`）：统计面板、平台注册表、会话档案、配置写入这些既有写口都在基线里；改造后新增的只读页面与平台详情改版不进基线，由专项用例覆盖。
- **基线是改造前的快照**：录制时控制台仍是 `scripts/fixtures/console.before.html` 那一版，所以基线只认「改造前就有的写口」。改造后新加的写口不进基线（每条都有专项用例），由夹具的 `unknownRequests` 兜住「调了没人认领的路线」。
- 12 个导航目标（`consolePages` 的键，按「管理 / 聊天行为 / 扩展」三组平铺）全部可达、轮询不清草稿；移动/平板无文档级横向溢出；深色模式跟随系统偏好；`prefers-reduced-motion` 关装饰动画。
- **切入动画只有一个来源**：`css/layout.css` 的 `#mainContent.is-entering > .page-heading` 与 `> section[data-page]`，由 `js/router.js` 在每次切页时「移除 → 回流 → 重新加上」重放；页面 CSS 不得出现 `@keyframes` / `animation`（`scripts/test-console-static.mjs` 会拦）。

契约确实变了才重录：`node scripts/test-console-ui.mjs --accept-contracts`，并在提交信息里写明原因。

---

## 7. 门禁与验收

| 门禁 | 覆盖什么 |
| --- | --- |
| `node scripts/test-console-static.mjs` | 结构约定：页面必须用 `tableHtml`、不许手写 `className='meta ok\|err'`、组件导出齐全、`input.search-box` 唯一定义在顶栏且带 `type`、页面里不得再出现搜索框；市场面板不许出现分类枚举表、分页必须复用 `pagerHtml` |
| `PLAYWRIGHT_MODULE=playwright-core npm run test:console-ui` | 浏览器回归：点得动、请求发得出、29 条写载荷契约基线、几何与分页、移动端无横向溢出 |
| `npm run test:audit` | 全量脚本回归（提交前必跑） |
| 截图 | 视觉一致性：`sessions` / `platforms` / `persona` / `overview` 三档（1440 / 1180 / 760） |

新增组件时同时补：导出函数断言、共享样式断言、至少一个页面迁移。

---

## 8. 长页面的重排成本（2026-11-07 实测）

现象：DevTools 设备模式拖拽改视口宽度时页面又卡又抖；直接拖窗口反而流畅。

`social-v2` 全部分组展开、1600→1288 宽逐档改，主线程 `Performance.getMetrics`：

| 场景 | TaskDuration / 次 | LayoutDuration / 次 |
| --- | --- | --- |
| 默认（只展开第一组，3238 节点 / 2869px） | 4.9ms | 0.8ms |
| 16 组全展开（6905px） | 30.7ms | 15.9ms |
| 全展开 + `.settings-group{content-visibility:auto}` | **7.3ms** | **1.6ms** |
| 全展开 + 去掉顶栏 `backdrop-filter` | 30.4ms（无变化） | 15.9ms |

结论：**不是毛玻璃、也不是 transition**——设备模式每移动一像素就改一次布局视口，浏览器必须整棵树重排，成本随「已渲染内容」线性增长。修法：

```css
.settings-group {
  content-visibility: auto;
  contain-intrinsic-size: auto 600px;
}
```

`contain-intrinsic-size` 用 `auto` 记住上次高度，滚动条不跳。代价：折叠组内部 `position:sticky` 后代在组处于屏外时不可靠；当前表格都分页（≤20 行），可接受。`usage` 页默认状态每次重排仍要 16ms（图表绘制占大头），属后续单独优化。

---

## 9. Agent 平台 / 预设 / 权限 / 扩展页的界面口径

这些界面共用一条规矩：**值从哪来写清、写口只有一个**。三条轴与存储分层见
[PROFILES_MODEL.md](./PROFILES_MODEL.md) §1.1 / §1.2，权限条目透传与守卫见
[PRESET_PERMISSION_MODEL.md](./PERMISSION_PRESET_MODEL.md) §三 / §四。

| 界面 | 数据源 | 写口 | 口径 |
| --- | --- | --- | --- |
| 平台页（清单 + 二级页） | `GET /api/platforms/registry`（用户平台与 Agent 平台同一份响应，清单与详情共用这一份快照） | `PATCH /api/platforms/registry/<side>/<id>/config`、`POST /api/platforms/registry/agent/<id>/probe` | 清单是**一张非折叠卡**：顶部工具栏（刷新 / 搜索 / 计数）+ 两个分类的普通下拉栏（`collapseHtml({ plain: true })`）+ 卡片网格，与「人格与角色」的卡片墙同形；诊断块（仅 error）在同一张卡里、工具栏之上。路由 `#platforms/<side>:<id>[/<tab>]` 进二级页；二级页固定「概览 / 配置 / 能力」，用户平台多两页「调度机制」「行为表现」（不按平台 id 分支）：概览 = 运行状态键值网格 + 运行事实小卡（用户平台：承载会话 / 最近活动 / 动作能力；Agent 平台：执行体模块 / 能力条目）+ 诊断表，配置 = `configSchema` 表单与模型卡，能力 = 一句话结论 + 注册表下发的分组清单（每项一枚「名字 + id」药丸）+ 声明的动作能力（`platform.yml` 的 `actions` 段：能力位、默认状态、可挂反应）+ 动作快照（`GET /api/actions`，可用 / 已关闭 / 缺能力位都列出）+ 原始声明（折叠），调度机制 = 预设下拉（social-v2 / social-v1 / 自定义）+ 由调度 schema 自动生成的十组表单（每组一张卡，字段标「当前值 / 预设值」差异）+ 保存为 `platform.yml` 的 `scheduling:` 段差异，行为表现 = 两组表达字段（`delivery` / `sticker`：表情是「总开关 / 每轮给几张 / 允许发的概率」三键，QQ 的收藏限速那几项跟着平台声明并进同一张卡）的表单（时间与节拍归「调度机制」页，不在这一页）+ 语感提示词卡（`style.md`，代码编辑器）+ 「还原出厂」，还原只覆盖提示词正文、不动行为字段。平台名、能力位、上限、`configSchema` 全从注册表取，页面不写死；探活结论写回注册表条目，不另存一份 |
| 平台›原始声明（能力位矩阵） | 注册表条目（同上） | 无（只读） | 降级到「能力 › 原始声明」的普通下拉（`collapseHtml({ plain: true })`）且默认折叠：两侧都只列「能力位」，空项给「—」。Agent 平台不再声明提示注入通道或权限条目——条目名由执行体运行时目录给出，不在静态声明面上 |
| 平台›动作（只读） | `GET /api/actions` | 无（只读） | 表列是组 / 来源 / 操作 / 状态 / 说明；状态与原因由服务端算好（可用 / 已关闭 / 缺能力位），被裁掉的动作也列出来，缺哪个能力位一眼可见。动作来自 `src/actions/registry.mjs` 与平台声明 `src/user-side/adapters/<id>/actions.mjs`，能力位来自 `profiles/platforms/<id>/platform.yml` 的 `actions` 段。本页不出现插件行或预设正文。MCP 与技能不在这里勾选：它们的启停是全局默认，去「扩展」页改 |
| 会话详情›执行体（只取 `instanceForeign`） | `GET /api/sessions/<key>/agent` 只取 `instanceForeign` | 无（只读） | 执行体与权限条目不在会话里复述：Agent 平台名与能力位在「平台›该 Agent 平台›能力」，权限条目在「全局配置›权限条目」与运行卡。会话只用 `/agent` 的 `instanceForeign` 决定危险操作卡里要不要给「在新 Agent 平台上重开」 |
| 全局配置›Agent 平台（默认平台 + 模型与思考强度） | `GET /api/config/runtime` + `GET /api/status` + 注册表条目（`config` + `modelCatalog`）+ `GET /api/platforms/registry/agent/<id>/models` | `POST /api/config/runtime`；`PATCH /api/platforms/registry/agent/<id>/config`（与平台详情的模型卡同一个写口） | **一张卡、两个按钮**（`#agentRefresh` / `#agentSave`）。默认平台只落盘：`#agentDefaultSelect` 写配置面，`#agentRunningReadout` 同时写「配置面已改为 X，重启后生效」与「本进程仍在跑 Y」；模型控件（`components/agent-model`，控件 id `agentModel*`）跟着选中的平台走，不写死平台，没声明 `models` 能力位时只少这段控件、卡片与两个按钮仍在。保存先写默认平台（变了才写，服务端先预检探活），再写模型设置；两个写口分开报结果。选项来源、目录不可用的兜底、第三方提供方确认、看图能力提示与平台详情那份完全一致 —— 两处只是同一个组件的两次挂载（`prefix` 传 `platform` / `agent`） |
| 平台›调度机制 | `GET /api/platforms/<id>/scheduling`（`values` 扁平值 + `spec` + `preset` / `effectivePreset` / `presets`）；`?preset=social-v1` 预览另一档 | `PUT /api/platforms/<id>/scheduling`（只收 `{ preset, values }`） | 字段按调度 schema 的十组自动生成（触发 / 唤醒 / 合批 / 在场 / 预算 / 冷场 / 节奏 / 引导 / 投递 / 回合，每组一张卡），字段带中文标签与「当前值 / 预设值」差异标记；顶部预设下拉现算：当前生效值等于哪档就显示哪档，改任一项即「自定义」。保存只写与预设不同的差异，后端原子写 `platform.yml` 的 `scheduling:` 块，改完热生效 |
| 平台›行为表现 | `GET /api/platforms/<id>/behavior`（`values` 扁平值 + 提示词正文 + 出厂副本 + `spec`） | `PUT /api/platforms/<id>/behavior`（只收 `{ values, prompt? }`）；`POST /api/platforms/<id>/behavior/restore` | 字段按 `behavior` 段分组渲染（`delivery` / `sticker`，两组各一张卡；平台声明的字段按 `group` 落进对应那张卡），保存只提交改过的扁平键（键即字段名，如 `commands`、`nudgeChance`、`stickerCollectPerHour`），后端按段合并后原子写 `platform.yml` 的 `behavior:` 块；提示词单独保存，`prompt` 不出现时不动 `style.md`。还原**只**把 `*.default.md` 复制回生效文件，行为字段不动。保存即热生效，下一次唤醒按新值合并；页面不出现「模式」「档案」这类选项 |
| 会话详情›运行卡（预设 / 行为 / 权限 / 模型） | `GET /api/sessions/<key>/profile` 的 `agentPreset`（`mode` / `value` / `options` / `catalogDefault`）/ `behavior`（`name` + `override`）/ `permission`（`value` / `effective` / `peer` / `options`）/ `model` / `effectiveModel` | `PATCH /api/sessions/<key>/profile`（行为不在此列） | 预设是一个开关「使用 Agent 默认预设」（`injected` ↔ `agent-default`，`inherit` 跟随全局），权限是下拉，**行为只读**：显示生效名与「跟随平台 / 本会话有覆盖」，没有下拉；权限首项写「跟随全局（当前：…）」，不许只剩一个破折号。只提交改过的项，不混入其它字段。权限回读读不到时如实标「读不出来」，不写成「没改过」。模型按「会话值 → 平台配置 → 未设置」显示生效值；保存时模型目录不可用按原值存并回 `warnings`，不当成失败；页面把 `warnings` 拼进保存结果（`已保存（模型未校验：目录不可用）`，`⚠` 前缀让 toast 走 warning 配色） |
| 会话详情›显示名 | `GET /api/sessions` 的 `displayName` / `health` | `POST /api/session/rename`（唯一写口） | 列表行「重命名」按钮打开弹窗（没有 `sessionId` 时置灰）；它同时改对端标题与档案 `displayName`，详情头部只读。`PATCH /profile` 收到 `displayName` 一律 400 |
| 运行总览›指标格「用户平台」 | 注册表快照（`listPlatforms('user')` 的 `inboundState`） | 无（只读） | 格子里是**已连接的用户侧平台条数**，不是某个平台名：判据是每条实例的入站结论 `inboundState.state === 'open'`（真的在收），不是「默认出站实例是哪个」。`title` 写「x / y 条用户实例已接管：名称」，不让一个数字没有分母；注册表未就绪时写 `—`。副行仍是上游健康摘要（`#metricUpstream`） |
| 全局配置›权限条目 | `GET /api/config/permission`（`options` 条目清单 + `default`） | `POST /api/config/permission` | 选项就是执行体权限目录（`permissionPresets.catalog()`）给的条目名，桥接不自建等级表；写口径只有 `default` 一项，没有总开关、没有限时授权。目录不可用时保留原值并标「目录不可用」，不静默清空 |
| 插件页（已安装 / 市场） | 已安装与源清单 `GET /api/plugins`（含 `market.indexes`、`market.active` 与 `market.tools`）；市场条目 `GET /api/plugins/market?source=`；条目详情 `GET /api/plugins/market/detail?source=&name=` | `POST /api/plugins/<id>/<enable\|disable\|reload>`、`DELETE /api/plugins/<id>`、`GET\|POST /api/plugins/market/indexes`、`POST /api/plugins/reload`、`PATCH /api/plugins/settings`（运行设置与 `market.tools`）、`POST /api/plugins/market/install {url}`、`GET\|POST /api/plugins/<id>/update` | 「已安装 / 市场」是**同一张卡里的两个页内标签**（`tabsHtml` + `initTabs`），不写 hash——`market` 与插件 id 同名，会撞 `#plugins/<id>` 子路由。两个标签共用一条工具栏与同一套卡片墙：已安装 = 刷新 + 状态筛选 + 搜索 + 计数 + 「插件设置」「全部重载」，市场 = 刷新索引 + 搜索 + 分类 + 排序 + 计数 + 「索引源」「通过链接安装」；**分类与排序只用索引里真实出现过的值**，源里没有分类就整个下拉不出现，不写死枚举。两者都用 `.tile-list` 排卡片，超过一页才出 `.pager`（复用 `pagerHtml`）。运行设置与安装通道不占卡片：两者都进「插件设置」弹窗，形制与会话详情弹窗一致。插件只有一种二级页 `#plugins/<id>`，已安装卡片与市场条目进的是同一个：市场来源的条目在详情头多一行「市场：<源> · <版本>」与安装 / 更新按钮，其余版面完全一致。已安装卡片的版本标签在有新版时变金色并带 ↑，只作提示、不可点击（悬停文案与市场卡片一致：`有新版本：v<已装> → v<最新>`）；详情页在有新版时页头多一个主色「更新」按钮（不显示版本号）。状态动作分色：启用绿、停用黄，列表卡片与详情页同一套 |

四条落地细节：

- **一次取全**：会话详情不复述平台声明面，`/agent` 只为「在新平台上重开」取 `instanceForeign`；平台清单与二级页共用一份注册表快照，切标签不重拉。
- **插件详情概览**：先「市场信息」四张卡（版本 / 作者 / 下载量 / 星标，位置固定、缺数据写 `—`，不进基本信息表），后「基本信息」——每条都显示、没有值写 `—`（版本、作者、发布时间、仓库、分类、标签、平台、桥接版本、API 版本、传输与 Agent、注入块）；名称、id、描述、状态由页头承担，不重复。注入块用标签列出块 id。装上之后才有的事实全部在「审计」页：来源（`市场 · <索引名>` / `内置` / `未知`）、加载于、文件修改于、入口、权限、钩子、命令、动作、钩子调用/调用失败/热重载/本轮注入四张计数卡、最近错误（没有记录也写「没有记录」）与最近 12 条审计记录；计数的注脚写明「本次启动以来的进程内值，重启归零」。「仓库」取市场条目的 `repository.url`，没有就回落 `homepage`，只显示 `owner/repo`。
- **写口只有一个**：会话的两项运行参数（预设开关 / 权限条目）只走 `PATCH /api/sessions/<key>/profile`，默认 Agent 平台只走 `POST /api/config/runtime`（不混进平台配置），全局权限条目只走 `POST /api/config/permission`，行为只走 `PUT /api/platforms/<id>/behavior`（会话页只读）。同一个值出现第二个写口就是缺陷。
- **失败写在块内**：写后回读不一致、写口拒绝（409）都在块内联报错，不弹全局 toast、不静默改回。

---

### 日志与运维

`operations` 的标签依次为「日志」「对话」「运维操作」。日志设置通过工具栏按钮打开标准弹窗。两端共用 `components/terminal/log-reader.js`，由 `terminalHtml` 和 `terminalLineHtml` 渲染终端，表单、工具栏和状态摘要使用共用组件。桥接与控制中心分别提供鉴权与操作确认。定制日志行前缀时通过 `formatPrefix(row)` 提供纯文本，正文单独取自 `row.message`。终端按容器可用宽度排版，换行保留正文自身的缩进。接口见[运维规范](OPS_SPEC.md)。

工具栏使用 `tableToolbarHtml`，最左侧用 `leading` 放筛选按钮，接着排列来源、级别、启动批次和搜索框。切换来源后重置批次。右侧依次为日志设置、清屏和全屏。清屏仅清空当前显示，保留查询条件和日志订阅。搜索停顿 300 毫秒或按回车时提交。打开筛选弹窗时按来源和批次加载候选，组件与事件名联动，平台和插件合并登记项和实际记录值。共用选择控件，保留已选值。筛选弹窗使用独立草稿，取消保留查询，重置清除全部条件。设置和详情使用 `modalHtml`，内容区采用 `card-stack`、`surface` 卡片和折叠组。关联日志在展开后加载，使用自适应宽度的分页表格。

`logViewer` 接受宿主提供的 `client` 和来源命名函数。进入日志视图时查询最新一页并按游标订阅。选中文字或上翻时保留位置，到顶自动加载，回到底部继续跟随。

| 选项 | 用法 |
| --- | --- |
| `toolbar` | 传 `false` 隐藏工具栏，也可用对象选择 `sources`、`level`、`batch`、`advanced`、`search`、`settings`、`clear`、`screen`，通过 `extra` 提供额外筛选项 |
| `source` | 限定来源，切换时调用 `open(source)`，隐藏时调用 `leave()` 释放订阅 |
| `fill` | 在高度受限的容器内占满剩余空间，日志行在组件内部滚动 |
| `details`、`history` | 分别控制点击详情和向上加载历史 |
| `command` | 提供执行函数时通过 `bindTerminalCommand` 启用命令输入。执行权限和确认由宿主负责 |

控制中心的服务详情使用无工具栏的只读模式，接口平台提供来源和最低级别筛选，命令输入仅在控制中心「日志」启用。对话列表使用 `dataTableHtml`，预览使用 `transcriptPreview` 和标准弹窗，正文以纯文本展示。

## 10. 不做的事

- 不引框架（Vue/React/Svelte）与打包器：当前体量下收益不抵引入成本，且会破坏「改完刷新即生效」。
- 不引 CSS 预处理器：变量已用 CSS 自定义属性表达。
- 不引 Bootstrap 整包：只是借它的组织与纪律。现有令牌与组件已够用，整包替换等于全量重录 29 条契约。
- 不做运行时组件注册（插件 UI 是另一件事，见 [HTTP_BOUNDARY.md](./HTTP_BOUNDARY.md) 的插件 UI 沙箱）。

## 提示词结构与人格

节点表沿用树表、筛选和标签组件。按服务端 `paths` 过滤回合，不从续谈推断在途追加。最近记录区分短提醒、全文、引用、系统确认和待确认。全局统计不代表某一会话的当前规则。

会话预览分别展示预计系统正文、脱敏消息、按需入口和节点结果。未执行动态取数的项目单独标记。人格卡标记管理员确认的修订，保存前说明授权范围。会话管理显示已选人格及其投递状态。接口见[提示词结构](PROMPT_STRUCTURE.md)。
