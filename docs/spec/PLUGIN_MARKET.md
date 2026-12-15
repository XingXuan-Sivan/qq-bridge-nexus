# 插件市场契约

状态：**生效**（2026-12-04）。实现见 `src/plugins/market.mjs`（服务端）与 `public/console/pages/plugins/market-tab.js`（控制台）。

插件市场是「索引 + 安装」两件事：索引是一份静态 JSON，任何第三方都能自己生成、自己托管；控制台只负责把某个源的索引读出来给人看，并把选中的条目装成本地插件。本仓不运行市场服务器，也不保存任何用户数据。

## 1. 范围与边界

- 索引是**开放格式**：不要求条目来自本仓，不要求源属于官方。任何能通过 HTTPS 提供的 JSON，按 §2 写对就能被当成一个源。
- 市场不审核、不评分、不统计、不做服务端签名；安装时只请求**配置过的源**和**条目里的 `download`**。
- 分类不由代码假定。索引里写什么分类就显示什么分类；源里没有分类时，控制台不出现分类筛选。
- 市场只管「装」与「升级」。插件的启停、配置、卸载仍走 `PLUGIN_KERNEL.md` 的既有接口。

## 2. 索引格式（开放规范）

索引是一个 JSON 对象。

### 2.1 顶层

| 字段 | 类型 | 约束 |
| --- | --- | --- |
| `format` | number | 必填，只认 `1`。其它值判 `invalid-index` |
| `title` | string | 必填，≤60 字。源的显示名 |
| `description` | string | 可选，≤200 字 |
| `updatedAt` | string | 可选，ISO 8601 时间 |
| `plugins` | array | 必填，≤2000 条，`name` 不得重复 |

未知字段一律忽略（前向兼容）。索引体积上限 1MB，超限判 `too-large`。

### 2.2 条目

| 字段 | 类型 | 约束 |
| --- | --- | --- |
| `name` | string | 必填，必须与包内 `plugin.json` 的 `id` 完全一致，`^[a-z][a-z0-9-]{1,39}$` |
| `title` | string | 必填，≤60 字 |
| `description` | string | 必填，≤200 字 |
| `author` | string | 可选，≤40 字 |
| `version` | string | 必填，严格 `x.y.z`（三个十进制整数） |
| `download` | string | 必填，`http(s)` 的 zip 直链 |
| `category` | string | 可选，自由文本，≤24 字。不填即不参与分类 |
| `tags` | string[] | 可选，0–8 个，每个 ≤24 字 |
| `icon` | string | 可选，只接受 `data:image/...` 的 data URI，≤8KiB；其它值按「没有图标」处理 |
| `homepage` | string | 可选，`http(s)`；作者主页**或**仓库地址，二选一——详情页的「仓库」行在没有 `repository.url` 时用它 |
| `repository` | object | 可选，`{url, directory?}`，`url` 为 `http(s)` |
| `readme` | string | 可选，Markdown，≤32KiB。只在详情里返回 |
| `downloads` | number | 可选，非负整数。缺失即不显示下载量 |
| `publishedAt` | string | 可选，ISO 8601。缺失即不参与「最新发布」排序 |
| `coreVersion` | string | 可选，版本区间（逗号分隔的且，如 `>=0.5.0,<1.0.0`；单段可省略比较符表示等于）。本机桥接版本不满足则拒绝安装 |
| `platforms` | string[] | 可选，0–8 个平台 id（与清单同一个形态）。缺失即「所有平台」 |
| `stars` | number | 可选，非负整数。来源是仓库星数，缺失即不显示 |

`icon` 只收 data URI，是因为控制台 CSP 为 `img-src 'self' data:`，外域图片会被浏览器拦掉——与其写一个「看起来支持」的字段，不如把约束写死。

### 2.3 校验

加载时先校验 `format` 与顶层字段，再逐条校验条目：字段缺失或超出约束的条目**整条丢弃**并计入 `dropped`，不影响同索引里的其它条目；`format` 不对、`plugins` 不是数组、体积超限这三种情况整份索引判为非法。

索引里的 `category` 大小写与首尾空白按原样保留，去重与排序由控制台完成。

## 3. 索引生成

本仓的索引由脚本生成，不手改。

- `market/sources.json` 是唯一手写清单：`{format: 1, plugins: [{name, repo, ref?, directory?, zip?}]}`。`repo` 为 `owner/repo`，`directory` 是 `plugin.json` 相对仓库根的目录（省略即仓库根），`zip` 可覆盖默认的 Release 下载地址。
- `scripts/market-index.mjs` 对每条逐个处理：读仓库里的 `<directory>/plugin.json`（走 GitHub Contents API，`ref` 省略时用仓库默认分支）校验 `id`/`version` → 取最新 Release 里第一个 `*.zip` 的下载地址、`download_count`、`published_at` → 合并 `sources.json` 里维护者手填的 `title`/`description`/`category`/`tags`（可选）→ 输出按 `name` 排序的 `market/index.json`。
- `zip` 与 Release 二选一：给了 `zip` 就不查 Release，条目也没有 `downloads`/`publishedAt`；没给就必须有 Release，仓库还没发过包时该条被跳过。
- 单条失败只打印到 stderr 并跳过，全部失败才以非零码退出。`--dry-run` 只打印不写文件。
- CI 里跑一次生成，`git diff --exit-code market/index.json` 不为空即失败——索引必须与清单同步提交。

## 4. 链接安装的地址解析

`POST /api/plugins/market/install` 收一个 `url`，服务端负责把四种写法归一成 zip 直链：

| 写法 | 归一结果 |
| --- | --- |
| `https://host/path/x.zip` | 原样使用 |
| `owner/repo` | `https://codeload.github.com/owner/repo/zip/HEAD` |
| `https://github.com/owner/repo` | `https://codeload.github.com/owner/repo/zip/HEAD` |
| `https://github.com/owner/repo/tree/<ref>/<sub>` | `https://codeload.github.com/owner/repo/zip/<ref>`，装完只保留 `<sub>` |

其它写法一律 `invalid-url`。`<sub>` 指向的目录里必须恰好有一个含 `plugin.json` 的根，否则 `not-a-plugin`。禁止 `file:`、相对路径、带认证信息的 URL。

## 5. 控制台接口

所有接口都以控制台令牌鉴权，响应体统一 `{ok, ...}`；失败为 `{ok:false, error, code?}`。鉴权与状态码口径见 `HTTP_BOUNDARY.md` §4。

### 5.1 源清单与维护

`GET /api/plugins` 的 `market` 段给出源清单、生效源与两个 AI 开关：

```
GET /api/plugins
→ { ok, ..., market: { indexes: [{url, title}], active: <url>, tools: {search: bool, install: bool} } }
```

`title` 由索引自己给出（`plugins.market.indexes[].title` 可留空）；`active` 是当前生效源的地址，为空时按第一条。两个 AI 开关的写入口是 `PATCH /api/plugins/settings`。

源的增删改与切换生效源走同一对接口，控制台在弹窗里维护：

```
GET  /api/plugins/market/indexes
POST /api/plugins/market/indexes { indexes: [{url, title?}], active? }
→ { ok, indexes, active, unreadable: [<url>] }
```

只接受 http(s) 地址（本机调试允许 `http://127.0.0.1:端口`），去重、最多 8 条；非 URL 或非 http(s) 直接 400，不做静默丢弃。`title` 缺省时后端读一次该索引的 `title`，读不到就留空并把这些地址放进 `unreadable`（保存照旧生效，界面把它们标出来）。`active` 不在提交的清单里时退回第一条。

索引源属于插件内核的配置（`plugins.market`），写入口只有 `PATCH /api/plugins/settings` 背后那一个：内核一次完成「写盘 + 刷新内存」，所以保存后立即生效、不需要重启，也不存在第二份会覆盖它的副本。

### 5.2 列表

```
GET /api/plugins/market?source=<url>[&refresh=1|&wait=1]
→ { ok, source, title, description, updatedAt, total, dropped, entries, stale, refreshing, fetchedAt, recheckMs }
```

- `source` 省略时用生效源 `plugins.market.active`，生效源不在清单里时退回第一条；不在配置里的 `source` 判 `invalid-source`（400）。
- 普通读取优先使用最近一次校验通过的快照。快照过期时立即返回旧条目，`stale` 表示数据过期或上次刷新失败，`refreshing` 表示已有刷新任务。两者可以独立出现。
- `wait=1` 等待当前刷新完成，已有新鲜结果或处于失败退避期时直接返回。`refresh=1` 用于手动刷新，跳过有效期和退避，同一来源仍共用在途请求。刷新失败时保留旧快照，首次读取无缓存才返回错误。
- `fetchedAt` 是最后一次成功校验的时间，`recheckMs` 是距离下次检查的毫秒数。索引网络超时为 10 秒，安装包下载超时为 60 秒。
- 控制台先呈现本地插件，版本徽标与市场列表共用按来源存放的索引。`refreshing` 为真时跟进一次 `wait=1`，新数据就绪后就地更新。切换来源会隔离旧响应。搜索、分类和分页仅在本地计算。手动刷新失败时提示结果并保留可用卡片。
- 返回该源的**全部**条目，不做筛选与分页——索引本身受 2000 条上限约束，一次取回后由控制台做搜索、分类、排序、分页，交互才不依赖每次请求。
- 每条附带 `installed`（已安装为 `{version, status}`，未安装为 `null`）与 `updateAvailable`（布尔，由后端比较版本得出）。列表不返回 `readme`。

### 5.3 详情

```
GET /api/plugins/market/detail?source=<url>&name=<name>
→ { ok, entry, installed: {version, status} | null }
```

`entry` 是 §2.2 的完整条目（含 `readme`）。条目不存在判 `not-found`。

### 5.4 安装

```
POST /api/plugins/market/install { url, source?, name? }
→ { ok, id, version }
```

`url` 按 §4 解析后下载（上限 5MB、超时 60s），校验 `plugin.json` 的 `id` 为合法插件、本机桥接版本满足 `coreVersion` 区间，然后走与 zip 安装完全相同的落盘流程，最后写 `origin.json`（§7）。已装同 id 时按 `PLUGIN_KERNEL.md` 的覆盖规则处理。

只带 `url` 是链接安装（`origin.source = 'zip'`）。同时带 `source` 与 `name` 表示从市场条目安装：`url` 必须等于该条目的 `download`，`origin.source = 'market'` 并写入远端来源；`name` 与包内 `id` 不一致时判 `id-mismatch` 并把刚装的那份撤掉。

错误码：`invalid-url`、`download-failed`、`not-a-plugin`、`id-mismatch`、`unsupported-version`、`too-large`、`invalid-source`、`not-found`。

### 5.5 刷新

```
POST /api/plugins/market/refresh { source }
→ { ok, source, fetchedAt, stale, refreshing, recheckMs }
```

强制重新校验并返回缓存状态，保留可用快照。需要同时获取条目时使用列表接口的 `refresh=1`。

### 5.6 更新检查与执行

```
GET  /api/plugins/:id/update → { ok, status, current, latest? , reason? }
POST /api/plugins/:id/update → { ok, id, from, to }
```

`GET` 的 `status` 为 `available` / `latest` / `unavailable`；`unavailable` 时带 `reason`（`no-remote`、`upstream-unreachable`、`not-found`）。解析顺序：`origin` 是市场来源且 `remote`/`market` 齐全、源仍在配置里时用该源；**没有 `origin`**（手工放进 `plugins/` 的目录）时在所有已配置源里按插件 id 找同名条目，找到即视为可更新、更新后把来源补成市场来源；`origin` 存在但不是市场来源（zip）时判 `no-remote`。`POST` 重装新版本并写 `origin.json`；不是 `available` 时判 `not-found`。

### 5.7 路由顺序

`/api/plugins/market*` 必须在插件 id 路由之前匹配——`market` 本身也符合插件 id 的形状。`/:id/update` 只匹配 `GET`/`POST`，其余方法 404。

## 6. 配置

`config.json > plugins.market`：

```json
{
  "indexes": [
    { "url": "https://raw.githubusercontent.com/XingXuan-Sivan/qq-bridge-nexus/dev/market/index.json",
      "title": "QQ Bridge 插件市场" }
  ],
  "tools": { "search": true, "install": false }
}
```

- `indexes`：最多 8 个，第一个为默认源；每项 `{url, title}`，`url` 必须 `https:`（`http:` 仅允许 `127.0.0.1`/`localhost` 便于本地调试），`title` ≤60 字。空数组合法。
- `tools.search`：`plugin_market`（只读浏览）的工具开关，默认 `true`。
- `tools.install`：`plugin_install`（装与卸）的工具开关，默认 `false`。
- 两个开关只决定「给不给这个工具」，不表示装得了或装不了：`plugin_install` 必须带会话令牌发起，能不能装由那次会话自己的权限与审批决定——插件系统不另立权限层。

默认值写在 `src/plugins/config.mjs` 的 schema 里；`src/plugins/market.mjs` 不写死任何 URL。

## 7. 安装记录与更新来源

安装成功后在 `state/plugins/<id>/origin.json` 写入：

```json
{ "source": "zip" | "directory" | "market",
  "ref": "<原始输入>",
  "remote": "<索引源 URL，仅 market>",
  "market": "<条目 name，仅 market>",
  "version": "x.y.z",
  "installedAt": "ISO 8601" }
```

`source` 取安装入口，不用路径推断。不是从市场装的插件没有 `remote`/`market`：有 `origin` 的直接判 `unavailable/no-remote`，没有 `origin` 的按 id 在已配置源里认领（见 5.6）。`origin.json` 只由安装流程写，控制台只读。

## 8. AI 工具

- `plugin_market`：`action` 为 `search`（`query?`、`source?`）、`detail`（`name`）、`indexes`。`search` 返回条目精简字段（`name/title/description/author/version/category/tags/downloads/publishedAt`），最多 20 条并提示是否截断；`indexes` 读 `GET /api/plugins` 的 `market.indexes`，每条带 `active`。
- `plugin_install`：`action` 为 `install`（`url`）或 `uninstall`（`name`）。两者都走控制台已有的 HTTP 路由，鉴权、缓存、落盘与审计复用同一套实现。

对应开关关闭时工具不出现在工具列表里（与权限工具的开关口径一致）：开关在 MCP server 进程启动时读取，改完配置新会话生效。开关开着也只代表「有了入口」；`plugin_install` 用会话令牌走 `/api/plugins/market/install` 与 `DELETE /api/plugins/:id`，权限与审批沿用该会话已有的那套，控制台不为插件安装加第二道判定。

## 9. 安全

- 只请求配置里的源与条目里的 `download`；不跟随重定向到非 `https` 目标。
- 索引缓存 `state/plugins/market/<sha1(url)>.json` 有效期为 10 分钟，重启后仍可用。按源保存 ETag 和 Last-Modified，收到 304 时沿用内容并续期。校验通过后原子写盘。首次失败后等待 1 分钟，连续失败时等待时间翻倍，最长 10 分钟。索引请求同时最多 3 个，多源检查按配置顺序选取匹配结果。
- 下载先落临时文件、校验通过才解包；解包拒绝绝对路径、`..`、符号链接与超过 500 个文件（与 zip 安装同一道上限）。
- 控制台渲染 `readme` 走 `components/markdown`，不允许 HTML 直出。

## 10. 验收

1. `node --check` 相关模块通过；`npm run test:plugin` 全绿。
2. 新增单测覆盖：索引校验（非法 format / 条目丢弃 / 超限）、地址归一（四种写法 + 拒绝项）、缓存命中与 `stale`。
3. 控制台：市场标签在「有分类 / 无分类 / 空源 / 未配置源」四种数据下都不出现空白控件；分页与表格页共用同一套 `.pager`。
4. `node scripts/test-console-static.mjs`、`node scripts/test-console-page-css.mjs` 全绿。
5. `npm run test:audit` 全绿。
