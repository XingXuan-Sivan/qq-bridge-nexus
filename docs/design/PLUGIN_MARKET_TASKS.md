# 插件市场：任务清单与偏差记录

> 配套：设计 `docs/design/PLUGIN_MARKET.md`、契约 `docs/spec/PLUGIN_MARKET.md`。
> 当前状态：方案与规格已写，**代码未动**。本文件只登记批次与偏差，不代替契约。

## 0 总则

- 分批做，每批自洽可验收：批与批之间代码不半成品、测试不红、文档与代码同批。
- 一批做完再开下一批；每批结束时勾掉本文件对应项，偏差记到 §3。
- 不留兼容层：`origin.json` 直接改成新形状，不读旧字段、不写迁移脚本。
- 注释只写当下；不写「原来如何」。
- 每批都跑 `node scripts/test-audit.mjs`（当前基线 174/174，任何新增测试会抬高这个数）。

## 1 复核结论（设计 → 现状的出入，已并入契约）

| 编号 | 发现 | 处理 |
|---|---|---|
| D-01 | `market` 匹配插件 id 正则 `[a-z][a-z0-9-]{1,39}`，`/api/plugins/market` 会被 `pluginAction` 吞成「id=market」 | 契约写死：market 路由必须排在 `pluginAction` 之前；M3 步骤里单列 |
| D-02 | 设计里条目同时有 `id` 与 `name` | 收成单一 `name`（= 插件 id），减少二义；契约 §2.2 |
| D-03 | 设计把索引生成放 `src/plugins/market-index.mjs`，但它只在 CI/本地跑，运行时不加载 | 改放 `scripts/market-index.mjs`，复用 `src/plugins/manifest.mjs` 的校验 |
| D-04 | 仓库没有 `.github/workflows`；Actions 提交需仓库开启 `contents: write` | 先交付脚本 + `npm run market:index`；workflow 作为 M2 的可选项，不作为验收前提 |
| D-05 | 设计写 `pages/plugins/market.js` 容易被当成新页面（`PAGE_MODULES`/侧栏） | 明确它是插件页内部视图模块，不注册页面、不进侧栏 |
| D-06 | 现有 `page.html` 只有 `#pluginsHost`，清单与详情是两个 `.page-stack`（`page.js:332-333`） | 页签渲染在清单视图内部：`[data-plugins-panel="installed"]` 装现有三张卡，`market` 装市场视图；详情视图在页签之外 |
| D-07 | 设计 §9 的命令是 `npm run market:index`，`package.json` 还没有这个脚本 | M2 加脚本名 `market:index`（`node scripts/market-index.mjs`） |
| D-08 | 契约要求 `downloads` 缺失即不显示，但实现容易写成 `0` | 验收里单列一条断言（fixtures 里放一条无 downloads 的条目） |

## 2 分批任务

### M1 内核：来源与更新

**目标**：`origin.json` 能记「来自哪个源、原始地址、该去哪更新」，并给出单插件的更新检查/执行。

- [ ] `src/plugins/kernel.mjs`：`doInstall({kind, source, name, origin})` 接受可选 `origin`，合并进 `origin.json`；`install()` 透传；`readOrigin` 原样返回。
- [ ] `origin.json` 形状定为 `{source, ref, remote?, market?, version, installedAt}`（契约 §7.1），写入处只此一处。
- [ ] `detail()` 的 `origin` 原样透出（已有），确认含 `remote`。
- [ ] 新增 `checkUpdate(id)`：无 `remote` → `{canUpdate:false, reason:'no-remote'}`；下载 zip → 读清单 → 比对版本 → `{current, latest, size, canUpdate}`；上游不可达 → `upstream-unreachable`。
- [ ] 新增 `doUpdate(id)`：staging → 校验（id 一致、apiVersion 兼容、版本必须更大）→ 旧目录进 `_trash` → 原子改名 → 重载 → 失败搬回；失败路径与 `doInstall` 一致。
- [ ] `src/bridge.js`：`GET/POST /api/plugins/:id/update` 加进 `pluginAction` 的 action 枚举（契约 §5）。
- [ ] `scripts/test-plugin-kernel.mjs`：新增「origin 带 remote」「no-remote」「版本比较」「更新失败回滚」四组用例。
- [ ] 文档：`docs/spec/PLUGIN_KERNEL.md` 加「安装来源与更新」小节。

**验收**：本地起一个静态 HTTP 服务放 0.1.0 的 zip，装上后 `origin.remote` 存在；换 0.2.0 的 zip 后 `GET .../update` 报可更新，`POST` 后版本变 0.2.0 且 `state/plugins/<id>/` 里的数据没丢。

### M2 索引生成

**目标**：`market/sources.json` → `market/index.json` 全自动，本地可预览。

- [ ] `scripts/market-index.mjs`：读 `sources.json`、逐条解析、校验、选 zip、取 downloads、写 `index.json`；`--dry-run` 只打印。
- [ ] `market/sources.json`（先放 `soulkit` 一条，`repo` 指向本仓或作者仓）、`market/index.json`、`market/README.md`（字段说明 + 怎么加一条）。
- [ ] `scripts/test-market-index.mjs` + `market/fixtures/`（假 HTTP）：覆盖缺版本、缺 Release、downloads 缺失、id 不一致、排序。
- [ ] `package.json`：`"market:index": "node scripts/market-index.mjs"`；`test:plugin` 链里不加（它是数据脚本，归 `test:audit` 清单）。
- [ ] 可选：`.github/workflows/market-index.yml`（手动 + 每日 + tag；`contents: write`）。不启用也不影响验收。
- [ ] 文档：`docs/spec/PLUGIN_MARKET.md` §3 与实现对齐（已写，按实现回填）。

**验收**：`npm run market:index -- --dry-run` 打印条目；删掉某条的 Release 后该条被跳过并给出原因；生成的 `index.json` 能让 M3 的接口读出来。

### M3 服务端接口

**目标**：五个市场接口 + 配置项，`market` 不被插件 id 通配吞掉。

- [ ] `src/plugins/market.mjs`：`listIndexes / list / detail / refresh / install / resolveDownload`；内存 10 分钟 + 磁盘缓存 `state/plugins/market/<sha1(url)>.json`；同 URL 并发合并。
- [ ] `src/plugins/config.mjs`：`MARKET_SPECS`（`indexes` ≤8、`tools.{search,install}`），`defaultConfig().market`，`normalizeConfig` 校验；`config.example.json` 同批加。
- [ ] `src/bridge.js`：注册五条路由，**放在 `pluginAction` 之前**（D-01）；装配 `market` 时把 `plugins.install.maxBytes` 与 `context.fetch` 传进去。
- [ ] `scripts/test-plugin-market.mjs`：索引校验、三种来源解析、错误码、分页排序、`GET` 不返回 `readme`、`market` 不被 `:id` 吞。
- [ ] `scripts/test-audit.mjs` 清单加 `test-plugin-market.mjs`。
- [ ] 文档：`docs/spec/HTTP_BOUNDARY.md` 的插件区补五条；`docs/guides/CONFIGURATION.md` 补 `plugins.market`。

**验收**：`curl`（带令牌）能列源、列条目、看详情；访问 `/api/plugins/market` 返回市场而不是 404/插件详情；装一个本地 zip 成功。

### M4 界面

**目标**：插件页多一个「市场」标签，结构、间距、组件与既有页面一致；链接安装可用；两个 AI 开关可改。

- [ ] `public/console/pages/plugins/page.js`：清单视图外包 `tabsHtml` + `initTabs`，两个面板（D-06）；页签选中记 `localStorage`，与全局配置页一致。
- [ ] `public/console/pages/plugins/market.js`（内部模块，不注册页面）：工具栏（源选择/搜索/分类/排序）+ `tileHtml` 卡片墙 + 分页；卡片显示 `作者 · vX · ↓N`，按钮按「安装 / 打开 / 更新」三态。
- [ ] 复用 `mountPluginDetail` 渲染市场详情（未安装时隐藏配置/界面/审计）。
- [ ] 链接安装：`安装插件` 卡里加地址输入 + 「预览」弹窗（`modalHtml` + `renderFields`），预览显示 id/版本/权限后确认安装。
- [ ] 运行设置里加 `tools.search` / `tools.install` 两个开关（`switchField`），保存走 `PATCH /api/plugins/settings`。
- [ ] `public/console/pages/plugins/fields.js`：新增 `MARKET_FIELDS`（工具栏与开关）；不新增 css 文件。
- [ ] `scripts/test-console-static.mjs`：断言新面板与关键 id 存在。

**验收**：浏览器里两个标签互切不丢状态；市场卡片与已安装卡片视觉一致；未安装详情的标签数量正确；开关保存后 `config.json` 里 `plugins.market.tools` 变化；刷新后保持。

### M5 文档收口与全量验收

- [ ] `docs/spec/PLUGIN_MARKET.md` 按实现回填（若有偏差先记 §3 再改文档）。
- [ ] `docs/spec/FOLDER_MAP.md` 加 `market/`、`state/plugins/market/`。
- [ ] `docs/README.md` 重生成（`npm run docs:index`）。
- [ ] `npm run test:plugin`、`node scripts/test-audit.mjs` 全绿。
- [ ] 交付说明：新增配置项、新增接口、升级方式（无迁移）。

## 3 偏差记录

| 编号 | 批次 | 偏差 | 影响 | 处理 | 状态 |
|---|---|---|---|---|---|
| D-01 | 复核 | `market` 会被插件 id 正则吞掉 | 路由 404 或返回插件详情 | 契约 §5 与 M3 步骤写死顺序 | 已定 |
| D-02 | 复核 | 条目 `id`/`name` 二义 | 索引与清单对不上时难判断 | 统一 `name` | 已定 |
| D-03 | 复核 | 索引生成脚本落点 | 运行时无谓加载 | 放 `scripts/` | 已定 |
| D-04 | 复核 | 仓库无 workflow，Actions 需写权限 | 自动化可能不可用 | 脚本优先，workflow 可选 | 已定 |
| D-05 | 复核 | `market.js` 可能被误当页面 | 多出一个侧栏入口 | 明确为内部模块 | 已定 |
| D-06 | 复核 | 页签插入点与现有两视图结构冲突 | 详情视图被包进 tabs | 页签只在清单视图内部 | 已定 |
| D-07 | 复核 | 缺 `market:index` 脚本 | 命令跑不通 | M2 补 | 已定 |
| D-08 | 复核 | `downloads` 易被写成 0 | 卡片显示假数据 | fixtures 加断言 | 已定 |
