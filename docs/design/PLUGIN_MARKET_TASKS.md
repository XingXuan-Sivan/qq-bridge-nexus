# 插件市场：任务清单

> 排期与验收口径。**契约是权威**（[PLUGIN_MARKET.md](../spec/PLUGIN_MARKET.md)），设计理由见
> [PLUGIN_MARKET.md](./PLUGIN_MARKET.md)。本文与实现不一致时先改契约再改本文。
>
> 文档索引见 [README.md](../README.md)。

---

## 0 总则

- **五个批次顺序不可颠倒**：后一批的验收依赖前一批的产物（接口 → 索引 → 界面 → 门禁）。
- 每批结束跑该批验收，全绿才进下一批；任何一批都可以单独 `git revert` 回退。
- 回退基线：`git tag market-baseline`。回退只靠 `git revert`，不写迁移脚本、不留兼容层。
- 全批禁止出现：分类枚举表、`/api/plugins/market/resolve`、服务端筛选/排序/分页、页面内联 `style`、手写分页标记、页面里写死平台名。
- 索引源由用户在控制台维护（`GET|POST /api/plugins/market/indexes`），生效源存 `plugins.market.active`：改源不要求重启，也不要求手改配置文件。
- 新增字段一律可选；未知字段忽略。

## 1 复核结论（设计 → 现状的出入）

实现时按左列写，右列是当前仓库的事实，两者不一致处在括号里注明处理方式：

| 设计要的 | 现状 | 处理 |
| --- | --- | --- |
| 卡片墙分页复用表格的 `.pager` | `pagerHtml` 在 `components/table/table.js` 内部、未导出 | 导出 `pagerHtml`，卡片墙与表格共用一套 `.pager`（D-05） |
| 市场条目进同一个详情页 | `mountPluginDetail` 只按本地面板加载 | 加 `source` 入口参数（D-06） |
| 两个页内标签不写 hash | 插件页只有 `#plugins/<id>` 一种子路由 | 标签只改 DOM，不调 `setConsolePage`（D-07） |
| 分类来自数据 | `market/index.json` 的条目还没有 `category` 的生成逻辑 | 生成脚本从 `sources.json` 的覆盖字段与上游清单取，缺就不写（D-03） |
| 默认可装 | `config.example.json` 的 `plugins` 段没有 `market` | 同批加（D-08） |
| 索引源在控制台里增删、点选生效 | 只有配置文件一条路 | 加 `indexes` 读接口 + 写接口与生效源（D-09） |

## 2 分批任务

### B1 契约与规范

- [x] `docs/spec/PLUGIN_MARKET.md` 整体重写（六个接口、自由分类、全量列表、`coreVersion` 区间、`platforms`、`stars`、错误码）
- [x] `docs/spec/HTTP_BOUNDARY.md` §2 补 400 判据
- [x] `docs/spec/CONSOLE.md` 组件表补 `pagerHtml`；§7 补市场门禁；§9 补插件页一行
- [x] `docs/spec/FOLDER_MAP.md` 加 `market/`、补 `src/plugins/market.mjs`
- [x] `docs/design/PLUGIN_MARKET.md` 重写为落地设计
- [x] `docs/design/PLUGIN_MARKET_TASKS.md`（本文）重排为五个批次
- [x] `market/README.md`：索引格式的对外说明 + 怎么加一条
- [x] `docs/guides/CONFIGURATION.md` 补 `plugins.market` 段
- [x] `npm run docs:index` 重生成索引

验收：`npm run docs:index:check` 通过；`spec/` 里不出现 `resolve`（除「明确不做」类说明）；分类相关表述只有「自由文本」一种。

### B2 后端

- [x] `src/plugins/config.mjs`：`MARKET_SPECS`（`indexes` ≤8、每项 `{url,title}`、`url` 必须 `https:` 或回环 http）、`active`（必须是清单里的地址）、`tools.{search,install}` 默认 `true`/`false`；`defaultConfig()` 给默认源；`normalizeConfig` 逐项越界回默认并计告警
- [x] `config.example.json`：同批加 `plugins.market`
- [x] `src/plugins/market.mjs`（新）：`compareVersion` / `resolveDownloadUrl` / `parseIndex` 三个纯函数 + `describeSource` + `createMarket()` 门面（`list` / `detail` / `refresh` / `installFromUrl` / `checkUpdate` / `update`）；内存 10 分钟 + 磁盘兜底缓存；条目校验与 `dropped` 计数按契约 §2.3；列表每条带 `installed` / `updateAvailable`
- [x] `src/plugins/kernel.mjs`：`doInstall({buffer, name, origin})` 只收 zip 缓冲区，`origin(id)` 与只读 `config` 就位，`status()` 下发 `market`（源清单 + 生效源 + 两个开关），`updateSettings` 支持 `market.tools`
- [x] `src/bridge.js`：市场五条路由（列表 / 详情 / 安装 / 刷新 / 索引源读写）+ `/:id/update` 一条，**都排在插件 id 路由之前**；`src/mcp/bridge.mjs` 加 `plugin_market` / `plugin_install`，模块加载时按开关决定是否注册
- [x] `scripts/test-plugin-market.mjs`：索引解析的丢弃粒度、`format≠1` 整份非法、四种地址归一、列表缓存与 `stale` 回退、`invalid-source`、市场安装的地址/版本校验、更新状态机
- [x] `scripts/test-plugin-kernel.mjs`：`origin` 带 `remote`/`market`、`status().market` 形状、`market.tools` 可改
- [x] `scripts/test-audit.mjs` 清单加 `test-plugin-market.mjs` 与 `test-market-index.mjs`，`package.json` 的 `test:plugin` 同步加一节

验收：`node scripts/test-plugin-market.mjs`、`npm run test:plugin`、`npm run test:audit` 全绿；`grep -r "market/resolve" src/` 为 0。

### B3 索引

- [x] `market/sources.json`：本仓 `soulkit` 一条，含 `title` / `description` / `category` / `tags` 覆盖
- [x] `scripts/market-index.mjs`：拉 `plugin.json` → 校验 id/版本 → 选最新 Release 的 `*.zip` → 取 `download_count` / `published_at` → 按 name 排序写 `index.json`；`--dry-run` 只打印
- [x] `market/index.json`：默认源已经指向 `XingXuan-Sivan/qq-bridge-soulkit` 的 Release，条目由 `npm run market:index` 生成并随清单提交
- [x] `scripts/test-market-index.mjs`：正常合成、三类跳过、给了 zip 不打 Release、描述截断与 tags 去重、无 `directory` 落仓库根
- [x] `package.json`：`"market:index": "node scripts/market-index.mjs"`

验收：`npm run market:index` 后 `market/index.json` 非空且 `plugins.length ≥ 1`；再跑一次 `git diff --exit-code market/index.json` 无改动（幂等）。

### B4 前端

- [x] `components/table/table.js`：导出 `pagerHtml`；卡片墙与表格共用一套 `.pager`
- [x] `pages/plugins/page.js`：清单视图外包 `tabsHtml` + `initTabs`，两个面板；`localStorage` 记住标签；标签切换不写 hash（D-07）
- [x] `pages/plugins/market-tab.js`（新）：索引源（弹窗里增删、点选即生效）→ 搜索 + 分类 + 排序（只渲染有数据的项）→ 卡片墙 → `pagerHtml` 分页 → 三种空态
- [x] `pages/plugins/settings.js`（新）：运行设置与市场工具开关收进「插件设置」弹窗（D-11）
- [x] `pages/plugins/plugin-detail.js`：`mountPluginDetail(..., {source})`，未安装时只渲染市场区与安装按钮；详情与平台详情同构（D-12）
- [x] 链接安装：弹窗输入地址，失败按错误码给中文提示
- [x] `scripts/test-console-static.mjs`：断言市场面板存在、无分类枚举、分页走 `pagerHtml`、工具栏走 `tableToolbarHtml`

验收：`node scripts/test-console-static.mjs`、`test-console-page-css` 全绿；控制台回归套件 58/58 通过（夹具带三条目 + 两条源 + 一条可更新的已装插件）。契约基线按当前控制台重录一次（`--accept-contracts`）：新增 `POST /api/plugins/market/indexes` 一条、平台行为保存体收敛到后端下发字段，其余 42 条逐字未变。

### B5 收口

- [x] 按实现回填契约（§3 偏差全部已定）
- [x] `npm run docs:index`（`docs/README.md` 只跟着改了 `PLUGIN_SYSTEM_SPEC.md` 的日期）
- [x] 全量门禁：`test:plugin`（5/15/9/4 四段）、`test:audit`（175/175）、`test-console-static`、`test-console-page-css`（13/13）、`docs:index:check`
- [x] 冷启动日志检查：新增与改写文件里没有「兼容 / 迁移 / 回退 / legacy」字样
- [x] 交付说明：新增配置键 `plugins.market.{indexes,active,tools}`；新增接口 `GET|POST /api/plugins/market/indexes`，删除 `POST /api/plugins/install`；默认源在 `config.mjs` 的 `defaultConfig()`；升级方式 = 无需迁移，旧配置缺 `market` 段按默认值补齐

### B6 卡片统一与声明式适用范围

- [x] 清单新增 `platforms` / `coreVersion`（区间语义），内核 `summarize()` 透出
- [x] 索引生成读清单的平台与区间，条目带 `platforms` / `coreVersion` / `stars`
- [x] `tileHtml` 支持 `tags`（单行，按宽度收 `+n`）与 `facts`（平台 / 桥接版本），组件的 resize 自己兜
- [x] 插件卡与市场卡同构；权限、命令、注入块撤到详情「基本信息」
- [x] 插件卡：版本徽标在有更新时变金色 `↑ vX` 并可就地升级；有自带界面时多一个「界面」
- [x] 市场卡：作者 · ★ · ⤓ 一行；已装且有更新时给「更新」，原「打开」改「详情」
- [x] 本地多状态测试市场 `npm run market:dev`（五条源，含可升级与无星数条目）
- [x] 详情页「基本信息」新增「平台」「桥接版本」两行

验收：`test:plugin`、`test-audit`、`test-console-static`、`test-console-page-css`、`docs:index:check` 全绿。

## 3 偏差记录

| 编号 | 偏差 | 结论 |
| --- | --- | --- |
| D-01 | `/api/plugins/market` 会先被插件 id 路由匹配（`market` 符合 id 形状） | 市场路由整段排在 `pluginAction` 之前 |
| D-02 | 旧契约的列表接口带 `query/category/sort/page` | 改为只收 `source` + `refresh`，筛选排序分页全在前端（索引有 1MB 上限） |
| D-03 | 旧契约把 `category` 定为 6 值枚举 | 改为自由文本 ≤24 字，控制台按实际出现的值聚合成筛选器，一个都没有就不渲染 |
| D-04 | 旧前端调 `/api/plugins/market/resolve` | 删除该接口，链接归一放在 `POST /api/plugins/market/install` 内部 |
| D-05 | `pagerHtml` 藏在 `table.js` 内部 | 导出 `pagerHtml`，卡片墙与表格共用一套 `.pager` |
| D-06 | `mountPluginDetail` 只能读本地面板 | 加 `source` 参数：有它就先渲染市场条目，未安装时不渲染配置/界面/审计 |
| D-07 | 标签若写 hash 会与插件 id `market` 撞车 | 页内标签只切 DOM 与 `localStorage`，不进路由 |
| D-08 | `config.example.json` 没有 `market` 段 | 与 `config.mjs` 同批加，默认源写默认值，`market.mjs` 不写死 URL |
| D-09 | 索引源原先只能手改配置文件、改完还要重启 | 控制台「索引源」弹窗增删与点选生效，走 `GET|POST /api/plugins/market/indexes`；生效源落 `plugins.market.active`，保存即按新清单重读 |
| D-10 | 安装入口曾有三条（上传 zip / 本地目录 / 市场） | 只留市场按索引或地址取 zip；内核 `doInstall({buffer, name, origin})` 同步收窄，安装卡与 `POST /api/plugins/install` 整条删除 |
| D-11 | 运行设置占一张卡、开关散在页面上 | 收进「插件设置」弹窗（结构对齐会话详情弹窗），页面上只留一张插件清单卡 |
| D-12 | 插件详情是上下两张卡 | 改成与平台详情同构的单卡：页头、标签条与正文同在一张卡里 |
| D-13 | 插件卡上并列权限标签与命令/注入块计数 | 卡片只留自定义标签与适用范围行，计数进详情「基本信息」 |
| D-14 | 清单用 `minCoreVersion` 表达最低版本 | 改成 `coreVersion` 区间（如 `>=0.5.0,<1.0.0`），与参考项目同语义 |
| D-15 | 清单无法声明平台与桥接版本 | 加 `platforms`（0–8 个通道 id，不写=所有平台）与 `coreVersion`（不写=所有版本）；不匹配只提示、不禁装 |
| D-16 | 标签按数量折叠（超过 3 个折 `+n`） | 改成按实际宽度收尾，由 `tile` 组件统一处理，页面不再各写一套 |
