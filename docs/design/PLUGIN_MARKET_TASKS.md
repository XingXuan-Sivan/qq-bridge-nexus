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
- 全批禁止出现：分类枚举表、`/api/plugins/market/indexes`、`/api/plugins/market/resolve`、服务端筛选/排序/分页、页面内联 `style`、手写分页标记、页面里写死平台名。
- 新增字段一律可选；未知字段忽略。

## 1 复核结论（设计 → 现状的出入）

实现时按左列写，右列是当前仓库的事实，两者不一致处在括号里注明处理方式：

| 设计要的 | 现状 | 处理 |
| --- | --- | --- |
| 卡片墙分页复用表格的 `.pager` | `pagerHtml` 在 `components/table/table.js` 内部、未导出 | 导出 `pagerHtml` 与 `bindPager`，表格内部改用它（D-05） |
| 市场条目进同一个详情页 | `mountPluginDetail` 只按本地面板加载 | 加 `source` 入口参数（D-06） |
| 两个页内标签不写 hash | 插件页只有 `#plugins/<id>` 一种子路由 | 标签只改 DOM，不调 `setConsolePage`（D-07） |
| 分类来自数据 | `market/index.json` 的条目还没有 `category` 的生成逻辑 | 生成脚本从 `sources.json` 的覆盖字段与上游清单取，缺就不写（D-03） |
| 默认可装 | `config.example.json` 的 `plugins` 段没有 `market` | 同批加（D-08） |

## 2 分批任务

### B1 契约与规范

- [x] `docs/spec/PLUGIN_MARKET.md` 整体重写（六个接口、自由分类、全量列表、`minCoreVersion`、错误码）
- [x] `docs/spec/HTTP_BOUNDARY.md` §2 补 400 判据
- [x] `docs/spec/CONSOLE.md` 组件表补 `pagerHtml` / `bindPager`；§7 补市场门禁；§9 补插件页一行
- [x] `docs/spec/FOLDER_MAP.md` 加 `market/`、补 `src/plugins/market.mjs`
- [x] `docs/design/PLUGIN_MARKET.md` 重写为落地设计
- [x] `docs/design/PLUGIN_MARKET_TASKS.md`（本文）重排为五个批次
- [x] `market/README.md`：索引格式的对外说明 + 怎么加一条
- [x] `docs/guides/CONFIGURATION.md` 补 `plugins.market` 段
- [x] `npm run docs:index` 重生成索引

验收：`npm run docs:index:check` 通过；`spec/` 里不出现 `resolve` / `indexes`（除「明确不做」类说明）；分类相关表述只有「自由文本」一种。

### B2 后端

- [x] `src/plugins/config.mjs`：`MARKET_SPECS`（`indexes` ≤8、每项 `{url,title}`、`url` 必须 `https:` 或回环 http）、`tools.{search,install}` 默认 `true`/`false`；`defaultConfig()` 给默认源；`normalizeConfig` 逐项越界回默认并计告警
- [x] `config.example.json`：同批加 `plugins.market`
- [x] `src/plugins/market.mjs`（新）：`compareVersion` / `resolveDownloadUrl` / `parseIndex` 三个纯函数 + `createMarket()` 门面（`list` / `detail` / `refresh` / `installFromUrl` / `checkUpdate` / `update`）；内存 10 分钟 + 磁盘兜底缓存；条目校验与 `dropped` 计数按契约 §2.3
- [x] `src/plugins/kernel.mjs`：`doInstall({kind, source, name, origin})` 合并 `origin`、新增 `origin(id)` 与只读 `config`，`status()` 下发 `market`（源清单 + 两个开关），`updateSettings` 支持 `market.tools`
- [x] `src/bridge.js`：市场四条路由 + `/:id/update` 一条，**都排在插件 id 路由之前**；`src/mcp/bridge.mjs` 加 `plugin_market` / `plugin_install`，模块加载时按开关决定是否注册
- [x] `scripts/test-plugin-market.mjs`：索引解析的丢弃粒度、`format≠1` 整份非法、四种地址归一、列表缓存与 `stale` 回退、`invalid-source`、市场安装的地址/版本校验、更新状态机
- [x] `scripts/test-plugin-kernel.mjs`：`origin` 带 `remote`/`market`、`status().market` 形状、`market.tools` 可改
- [x] `scripts/test-audit.mjs` 清单加 `test-plugin-market.mjs`，`package.json` 的 `test:plugin` 同步加一节

验收：`node scripts/test-plugin-market.mjs`、`npm run test:plugin`、`npm run test:audit` 全绿；`grep -r "market/indexes\|market/resolve" src/` 为 0。

### B3 索引

- [ ] `market/sources.json`：真实插件清单（本仓 `soulkit` 至少一条），含 `title` / `description` / `category` 覆盖
- [ ] `scripts/market-index.mjs`：拉 `plugin.json` → 校验 id/版本 → 选最新 Release 的 `*.zip` → 取 `download_count` / `published_at` → 按 name 排序写 `index.json`；`--dry-run` 只打印
- [ ] `market/index.json`：生成产物，随清单一起提交
- [ ] `scripts/test-market-index.mjs` + `market/fixtures/`：缺版本、缺 Release、`downloads` 缺失、id 不一致、排序、`--dry-run` 不写盘
- [ ] `package.json`：`"market:index": "node scripts/market-index.mjs"`

验收：`npm run market:index` 后 `market/index.json` 非空且 `plugins.length ≥ 1`；再跑一次 `git diff --exit-code market/index.json` 无改动（幂等）。

### B4 前端

- [ ] `components/table/table.js`：导出 `pagerHtml` / `bindPager`，`dataTableHtml` 内部改用它们
- [ ] `pages/plugins/page.js`：清单视图外包 `tabsHtml` + `initTabs`，两个面板；`localStorage` 记住标签；标签切换不写 hash（D-07）
- [ ] `pages/plugins/market-tab.js`（新）：源下拉（>1 个源才显示）→ 搜索 + 分类 + 排序（只渲染有数据的项）→ 卡片墙 → `pagerHtml` 分页 → 三种空态
- [ ] `pages/plugins/plugin-detail.js`：`mountPluginDetail(..., {source})`，未安装时只渲染市场区与安装按钮
- [ ] `pages/plugins/fields.js`：运行设置加 `tools.search` / `tools.install` 两个开关
- [ ] 链接安装：`modalHtml` + 地址输入，失败按错误码给中文提示
- [ ] `scripts/test-console-static.mjs`：断言市场面板存在、无分类枚举、分页走 `pagerHtml`

验收：`node scripts/test-console-static.mjs`、`test-console-page-css` 全绿；1440 宽截图四张（已安装 / 市场有数据 / 市场空 / 详情未安装）留档。

### B5 收口

- [ ] 按实现回填契约（有偏差先记 §3 再改文档）
- [ ] `npm run docs:index`
- [ ] 全量门禁：`test:plugin`、`test:audit`、`test:regressions`、`test-console-static`、`test-console-page-css`
- [ ] 冷启动日志检查：不出现「兼容 / 迁移 / 回退 / legacy」
- [ ] 交付说明：新增配置键、新增接口、默认源、升级方式（无迁移）

## 3 偏差记录

| 编号 | 偏差 | 结论 |
| --- | --- | --- |
| D-01 | `/api/plugins/market` 会先被插件 id 路由匹配（`market` 符合 id 形状） | 市场路由整段排在 `pluginAction` 之前 |
| D-02 | 旧契约的列表接口带 `query/category/sort/page` | 改为只收 `source` + `refresh`，筛选排序分页全在前端（索引有 1MB 上限） |
| D-03 | 旧契约把 `category` 定为 6 值枚举 | 改为自由文本 ≤24 字，控制台按实际出现的值聚合成筛选器，一个都没有就不渲染 |
| D-04 | 旧前端调 `/api/plugins/market/resolve` | 删除该接口，链接归一放在 `POST /api/plugins/market/install` 内部 |
| D-05 | `pagerHtml` 藏在 `table.js` 内部 | 导出 `pagerHtml` / `bindPager`，卡片墙与表格共用一套 `.pager` |
| D-06 | `mountPluginDetail` 只能读本地面板 | 加 `source` 参数：有它就先渲染市场条目，未安装时不渲染配置/界面/审计 |
| D-07 | 标签若写 hash 会与插件 id `market` 撞车 | 页内标签只切 DOM 与 `localStorage`，不进路由 |
| D-08 | `config.example.json` 没有 `market` 段 | 与 `config.mjs` 同批加，默认源写默认值，`market.mjs` 不写死 URL |
