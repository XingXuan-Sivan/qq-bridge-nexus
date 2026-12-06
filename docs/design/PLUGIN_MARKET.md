# 插件市场（0.5.0 阶段③）

> 设计过程稿：解释 `spec/PLUGIN_MARKET.md` 那份契约为什么这么定。**契约是权威**，本文只记录取舍理由与接缝；
> 两者不一致时以契约为准，并先修契约。
>
> 文档索引见 [README.md](../README.md)。

---

## 1. 目标与边界

插件市场要解决的是「让别人写的插件能被装上」，不是「建一个应用商店」。所以：

- **索引是一份静态 JSON**，放 GitHub raw 就够用。任何人对着一份按契约写的 JSON 就是一个源，不需要注册、不需要审核、不需要服务端。
- **控制台不假定条目来自哪里**：默认源只是 `config.json` 里的一个默认值，`src/plugins/market.mjs` 本身不写死任何 URL；用户可以删光默认源，只留自己的。
- **分类不由系统定义**。索引条目有 `category` 这个**自由文本**字段，系统既不列举也不校验取值——它只做一件事：把当前索引里真实出现过的值聚合成下拉选项。源里没有分类，市场页就没有分类筛选器。任何写死的分类表都是把某个源的约定硬编码成系统能力，会被下一个源打脸。
- **不做**：服务端索引托管、人工审核、评分评论、下载计数（由索引提供 `downloads`，桥接不统计）、静默自动更新、签名校验。

## 2. 数据模型

一份索引 = 契约 §2 的形状。三个决定值得记下：

1. **`name` 就是 `plugin.json` 的 id**。索引不引入第二套标识，安装后 `state/plugins/<id>/origin.json` 的 `ref` 与索引条目同名，卸载/更新都按一个 id 走。
2. **列表接口不传 `readme`**。readme 可以到 32KiB，几百条就是几 MB；它只在详情里按需取。
3. **单条坏数据不影响整份索引**。校验粒度是「条目」：字段超限、字段缺失、`download` 不是 http(s)，就把这条丢掉并计入 `dropped`；只有 `format` 不认识、`plugins` 不是数组、整份超过 1MB 才判整份非法。

## 3. 服务端：接口与取舍

| 接口 | 读/写 | 触网 |
| --- | --- | --- |
| `GET /api/plugins`（`market` 段） | 配置里的源清单 + 两个工具开关 | 否 |
| `GET /api/plugins/market?source=&refresh=1` | 索引 → 全量条目 + 每条 `installed` / `updateAvailable` | 是（缓存命中时不） |
| `GET /api/plugins/market/detail?source=&name=` | 单条（含 `readme`）+ 已装状态 | 是（同上） |
| `POST /api/plugins/market/install` | 地址归一 → 下载 → 装 | 是 |
| `POST /api/plugins/market/refresh` | 强制重抓并落盘缓存 | 是 |
| `GET\|POST /api/plugins/:id/update` | 查新版 / 执行更新 | 是 |

**为什么列表一次返回全量、不接收 `query/category/sort/page`**：索引本身有 1MB 上限（约 2000 条），一次拉完，搜索、筛选、排序、翻页全在本地做——切换筛选是零延迟、零请求，也不会出现「服务端按 A 排序、前端按 B 显示」这类两套排序的裂缝。参数只有一个 `source`（默认第一个源）与 `refresh=1`（跳过缓存）。

**源清单单独一条接口**，因为它只读配置、不触网：即使所有源都拉不到，用户仍能看到「我配了哪些源」并逐个重试。

**缓存**：内存 10 分钟 + 磁盘 `state/plugins/market/<sha1(url)>.json`。磁盘缓存的唯一用途是网络失败时还能把上一次的索引显示出来（响应带 `stale:true`），不是为了让刷新变快。同一个 URL 的并发请求合并成一次下载。

## 4. 界面

### 4.1 插件页：两个页内标签

「已安装 / 市场」是**同一张卡里的页内标签**（`tabsHtml` + `initTabs`），不写进 hash。理由：插件 id 可以是 `market`，`#plugins/market` 会被当成插件详情路由，两套语义共用一个 hash 位置迟早撞车。标签状态靠 `localStorage` 记住，与全局配置页的分段一致。

布局照 `spec/CONSOLE.md` §9 的插件页口径，组件一一对应：

| 位置 | 组件 | 要点 |
| --- | --- | --- |
| 工具栏 | `tableToolbarHtml` | 四个槽各归位：搜索进 `search`、筛选进 `filters`、主按钮进 `actions`、计数进 `meta`；不往 `actions` 里塞一排控件 |
| 分类筛选 | `tableToolbarHtml` 的 `filters[0]` | 只有当前索引里出现过分类时才渲染，选项按出现次数排 |
| 排序 | `filters[1]` | 名称 / 下载量 / 最新发布；某一项没有任何条目带对应字段时，该选项不出现 |
| 卡片墙 | `tileHtml` + `.tile-list` | 自适应多列，不写栅格 |
| 分页 | `pagerHtml`（`components/table` 导出） | 卡片超过一页才出现，与表格共用 `.pager` 样式 |
| 详情 | `mountPluginDetail` | 与已安装插件同一个二级页 |
| 链接安装 | `modalHtml` + `openModal` | 一个地址输入 + 确定，不复用表单系统 |
| 空态 / 错误 | `alertHtml` | 「没有配置索引源」「这个源里没有匹配的插件」「源不可达」分别是三种文案 |

### 4.2 卡片内容

插件卡与市场卡是同一个结构，只在「来源信息行」与操作区不同（`tileHtml` 的 `tags` 与 `facts` 两个槽）：

1. 图标 + 标题 + 徽标（版本、已安装、有更新）
2. 来源信息行：已安装卡是作者；市场卡是「作者 · ★ 星数 · ⤓ 下载数」
3. 介绍：固定两行，超出省略号，悬停看全文
4. 自定义标签：单行，按实际宽度收尾，放不下时在行内收成 `+n`，悬停列出被收起的标签
5. 适用范围行：支持的平台 + 支持的桥接版本；没写就是「所有平台」「所有桥接版本」
6. 操作区：已安装卡「配置 / 启停 / 重载 / 卸载」，有自带界面时多一个「界面」；市场卡未装「安装」，已装「详情」，索引版本更高时「更新」+「详情」

版本徽标在有更新时显示 `↑ v<最新版本>`（`--warning` 色）只是提示、不可点击：悬停显示「有新版本：v<已装> → v<最新>」，升级在详情页。权限清单、命令数、注入块数不进卡片，全部在详情页的「基本信息」里。

### 4.3 详情复用

市场条目点进去就是 `#plugins/<id>`，与已安装插件同一个页面，只是**入口不同、信息源不同**：

- 已安装：`GET /api/plugins/<id>`（本地面板）。
- 未安装：`GET /api/plugins/market/detail?source=&name=`（索引条目），页面只显示市场信息 + 安装按钮，不渲染配置/界面/审计三个需要运行插件的分区。
- 已安装且索引有更高版本：在详情头多一行「市场：<源> · <最新版本>」与更新按钮。

`mountPluginDetail(target, id, { tab, onTab, onBack, onChanged, source })` 的 `source` 参数就是这条入口：传了它，详情页先用索引条目渲染头部，再叠加本地面板（如果装了）。这样市场不需要第二套详情实现。

### 4.4 链接安装

一个输入框（`searchBoxHtml` 的输入形态不用，改 `modalHtml` 内的普通 `input` + 表单字段）接收四种地址写法（契约 §4），后端归一成 zip 直链后下载。不做「预览再确认」：安装是幂等拒绝的（同 id 已存在直接报 `id-mismatch`），预览只会多一个接口和一次网络往返。

## 5. AI 工具

`plugin_market`（`search` / `detail` / `sources`）与 `plugin_install`（`install` / `uninstall`）两个工具，受 `plugins.market.tools.{search,install}` 控制：关掉时工具根本不出现在工具面（不是调用时报错）。`search` 只保留前 20 条摘要，避免把整份索引塞进模型上下文；审计记录 `via:'agent'`。

开关只管「给不给入口」。装不装得了由发起它的那次会话决定：`plugin_install` 必须带会话令牌，控制台的集中关卡把调用绑到那个会话，权限与审批沿用会话已有的那套——插件系统不另立权限层，也不因为「是市场来的」放宽或收紧。

## 6. 与现有代码的接缝

| 文件 | 改什么 |
| --- | --- |
| `src/plugins/config.mjs` | `MARKET_SPECS`：`indexes`（数组、≤8、`https` 必需）与 `tools.{search,install}`；`defaultConfig()` 给默认源与开关；`normalizeConfig` 校验 |
| `src/plugins/market.mjs`（新） | 索引拉取与缓存、条目校验、链接归一、安装与更新检查；不 import `bridge.js`，依赖从参数注入 |
| `src/plugins/kernel.mjs` | `doInstall` 接受 `origin` 并合并进 `origin.json`；新增 `checkUpdate` / `doUpdate`（`checkUpdate` 的返回值附带 `entry`——去掉 `readme` 的索引条目，详情页的版本卡与作者/发布时间直接用它，不再单独打一次市场详情接口） |
| `src/bridge.js` | 六条路由，排在插件 id 路由之前；AI 工具挂到已有工具面 |
| `config.example.json` | `plugins.market` 段 |
| `public/console/pages/plugins/page.js` | 清单视图外包 `tabsHtml`，两个面板共用工具栏 |
| `public/console/pages/plugins/market-tab.js`（新） | 市场面板：拉源 → 拉索引 → 本地搜索/筛选/排序/分页 → 卡片墙 → 复用详情 |
| `public/console/components/table/table.js` | 导出 `pagerHtml` / `bindPager` 供卡片墙复用 |
| `scripts/market-index.mjs`（新） | 按 `market/sources.json` 生成本仓默认索引 |
| `market/`（新） | `sources.json`（手写）+ `index.json`（生成）+ `README.md`（开放格式说明） |

## 7. 明确不做

- 不做市场服务端、不做分类枚举、不做标签词典。
- 不做本地索引的「猜作者/猜分类」：索引说什么就是什么，缺就不显示。
- 不做插件评分、评论、举报、下载统计。
- 不做自动更新：`GET /api/plugins/:id/update` 只回答「有没有新版」，装不装由用户点。
- 不做签名与来源校验：只保证「下载到的 zip 里的 id 与索引条目一致、版本不倒退」。

## 8. 索引自动化（本仓默认源）

`market/sources.json` 是唯一手写清单：每个条目写「插件 id + 仓库地址 + 可选 ref/子目录」，可选 `title` / `description` / `category` / `tags` 覆盖上游清单里没有的展示字段。

`scripts/market-index.mjs` 逐条：拉 `plugin.json` → 校验 id 与版本 → 取最新 Release 里第一个 `*.zip` → 取 `download_count` / `published_at` → 写进 `index.json`（按 name 排序）。CI 用 `git diff --exit-code market/index.json` 判断索引是否与清单同步；`--dry-run` 只打印不写盘。

不启用定时抓取的 workflow：索引什么时候变，取决于 `sources.json` 什么时候改、上游什么时候发版，定时任务只会制造无意义的提交。

## 9. 更新

更新只对 `origin.json` 里 `source:'market'` 且带 `remote` 的插件有效。`remote` 记的是「索引里的 `download` 地址」，更新时不必重新拉索引也能直接下一份；想确认有没有新版还是要拉索引比对 `version`。

规则：版本必须严格更大（`semver` 三段比较），否则 `already-latest`；`apiVersion` 与当前内核不兼容则拒绝；下载或校验失败时旧目录原样保留（先 staging 再原子换名，与安装同一套路径）。

## 10. 演进规范

- 索引新增字段一律可选，未知字段忽略——这是让第三方源与新版控制台并存的前提。
- **分类永远不引入枚举**。要让分类有语义，应该改索引作者填的 `category` 值，不是改桥接里的常量表。
- 索引格式版本只在**破坏性**变更时加一；加可选字段不加版本。
- 接口只增不改：删参数、改响应形状都属于破坏性变更，要同时改契约与静态门禁。
