# 插件市场：数据、接口与语义

> 本文是阶段③ 的**现行契约**。设计取舍与背景见 `docs/design/PLUGIN_MARKET.md`。
> 代码与本文不一致时以本文为准；改动一律同批改代码与本文。

## 1. 范围

- 索引：一份静态 JSON，描述「有哪些插件、去哪下、什么版本」。
- 接口：控制台读索引、装 zip、查更新。
- 不做：审核、签名、评分、评论区、服务端下载统计、自动更新。

名词：**源（source）**是按 URL 配置的一份索引；**条目（entry）**是索引里的一个插件；**安装**是把条目里的 zip 交给内核装上。

## 2. 索引格式

```jsonc
{
  "format": 1,
  "title": "QQ Bridge 插件市场",
  "description": "可选，一句话说明这个源收什么",
  "updatedAt": "2026-12-04T00:00:00Z",
  "plugins": [
    {
      "name": "soulkit",
      "title": "soulkit 记忆与人格",
      "description": "把 soulkit 的检索记忆与人格卡接进桥接。",
      "author": "starl",
      "version": "0.3.0",
      "download": "https://example.com/soulkit-0.3.0.zip",
      "category": "memory",
      "tags": ["memory", "persona"],
      "icon": "https://example.com/soulkit.svg",
      "homepage": "https://github.com/starl/soulkit",
      "repository": { "url": "https://github.com/starl/soulkit", "directory": "" },
      "readme": "# soulkit\n……",
      "downloads": 128,
      "publishedAt": "2026-12-01T00:00:00Z",
      "minBridge": "0.5.0"
    }
  ]
}
```

### 2.1 顶层

| 字段 | 必填 | 规则 |
|---|---|---|
| `format` | 是 | 只认 `1`；其它值整体拒绝（`invalid-index`） |
| `title` | 是 | 非空字符串，≤60 字 |
| `description` | 否 | 字符串，≤200 字 |
| `updatedAt` | 否 | ISO 8601；仅展示 |
| `plugins` | 是 | 数组，≤2000 条；`name` 不得重复 |

未知顶层字段忽略，不做报错（前向兼容）。

### 2.2 条目

| 字段 | 必填 | 规则 |
|---|---|---|
| `name` | 是 | 与插件包 `plugin.json` 的 `id` 完全一致（`^[a-z][a-z0-9-]{1,39}$`） |
| `title` | 是 | ≤60 字 |
| `description` | 否 | ≤200 字 |
| `author` | 否 | ≤40 字 |
| `version` | 是 | 严格 `x.y.z`；不认 range / prerelease |
| `download` | 是 | `http(s)` 直链，指向 zip |
| `category` | 否 | 取 `memory / persona / tool / ui / integration / other`，缺省 `other` |
| `tags` | 否 | 0–8 个，每个 ≤24 字，去空白去重 |
| `icon` | 否 | `http(s)` 或 `data:`；≤32 KiB；缺省用组件兜底字形 |
| `homepage` | 否 | `http(s)` |
| `repository` | 否 | `{ url, directory? }`，仅展示 |
| `readme` | 否 | Markdown 正文，≤32 KiB；缺省时详情页显示「作者没有提供说明」 |
| `downloads` | 否 | 非负整数；缺失即不显示，不写成 0 |
| `publishedAt` | 否 | ISO 8601；仅展示 |
| `minBridge` | 否 | `x.y.z`；当前桥接版本低于它时安装按钮禁用并说明原因 |

未知条目字段忽略。`readme` 与 `icon` 的内容**按第三方文本处理**，前端渲染 readme 走 `components/markdown`（已带 DOMPurify），icon 只允许图片。

## 3. 索引生成（本仓默认源）

唯一手写的文件是 `market/sources.json`：

```jsonc
{
  "format": 1,
  "plugins": [
    { "name": "soulkit", "repo": "starl/soulkit", "ref": "main" },
    { "name": "foo", "zip": "https://example.com/foo-1.0.0.zip", "repo": "starl/foo" }
  ]
}
```

生成规则（`scripts/market-index.mjs`，CI 与 `--dry-run` 共用）：

1. 逐条读 `sources.json`：`zip` 存在就直接用；否则拉 `https://raw.githubusercontent.com/<repo>/<ref>/plugin.json`（`ref` 缺省 `HEAD`）。
2. 校验：`plugin.json` 的 `id` 必须等于条目的 `name`；`version` 必须 `x.y.z`；`files.main` 等指针不得越界。
3. 下载地址：`zip` 优先；否则取该仓库**最新 Release** 里第一个 `*.zip` 资产。没有 Release → 跳过该条并记录 `reason`（不写进索引，不让整份索引失败）。
4. 下载量与时间：取该 Release 资产的 `download_count` 与 `published_at`；取不到就不写这两个字段。
5. 输出 `market/index.json`：按 `name` 排序，`updatedAt` 为生成时刻，`format` 恒为 1。

CI（`.github/workflows/market-index.yml`，手动 + 每日 + 打 tag）跑同一脚本，`git diff --exit-code` 无变化就停，有变化由 CI 提交 `chore(market): refresh index`。仓库没有 workflow 时，等价操作是本地 `npm run market:index` 后手工提交。

`npm run market:index -- --dry-run` 只打印将要写入的条目与跳过原因，不落盘。

## 4. 链接安装的来源解析

链接安装面板接受三种写法，统一解析成「一个 zip 下载地址 + 一个显示名」：

| 写法 | 解析 |
|---|---|
| `https://…/x.zip` | 原样 |
| `owner/repo` | `https://codeload.github.com/<owner>/<repo>/zip/HEAD` |
| `https://github.com/<owner>/<repo>` | 同上 |
| `https://github.com/<owner>/<repo>/tree/<ref>/<sub>` | `https://codeload.github.com/<owner>/<repo>/zip/<ref>`，装好后只保留 `<sub>` 子目录（子目录里必须恰好有一个含 `plugin.json` 的根） |

拒绝：非 `http(s)`、非上述形状、`file://`、相对路径。GitHub 之外的域名只接受 `https` 直链 zip。

## 5. HTTP 接口

所有接口走控制台令牌（`x-console-token`），不在 agent 令牌白名单里。

| 方法 | 路径 | 请求 | 响应 |
|---|---|---|---|
| GET | `/api/plugins/market/indexes` | — | `{ok, indexes:[{url,title}]}` |
| GET | `/api/plugins/market` | `source?`, `query?`, `category?`, `sort?=updated\|downloads\|name`, `page?` | `{ok, source, total, page, pageSize, entries:[…摘要], stale}` |
| GET | `/api/plugins/market/detail` | `source`, `name` | `{ok, entry, installed:{version,status}\|null}` |
| POST | `/api/plugins/market/install` | `{source, name}` | `{ok, plugin, replaced}` |
| POST | `/api/plugins/market/refresh` | `{source}` | `{ok, fetchedAt, count}` |
| GET | `/api/plugins/:id/update` | — | `{ok, current, latest, size, canUpdate, reason}` |
| POST | `/api/plugins/:id/update` | — | `{ok, plugin}` |

- **路由顺序**：`/api/plugins/market*` 必须排在 `/^\/api\/plugins\/([a-z][a-z0-9-]{1,39})(?:\/(enable|…))?$/` 之前——`market` 本身也匹配插件 id 的形状。
- `GET /api/plugins/market` 的响应不带 `readme`（列表不传正文），`detail` 才带。
- `stale: true` 表示本次用的是缓存（源暂时不可达）。
- `update` 的 `reason` 取值：`no-remote`、`already-latest`、`unsupported-version`、`upstream-unreachable`。
- 错误统一 `{ok:false, error, code}`，`code` 枚举：`source-unreachable`、`invalid-index`、`not-found`、`download-failed`、`not-a-plugin`、`id-mismatch`、`unsupported-version`、`too-large`。

## 6. 配置

`config.json > plugins.market`：

| 键 | 默认 | 说明 |
|---|---|---|
| `indexes` | `[{ url: "https://raw.githubusercontent.com/XingXuan-Sivan/qq-bridge-nexus/dev/market/index.json", title: "QQ Bridge 插件市场" }]` | 源列表；首个为默认；最多 8 个；`url` 必须 `http(s)` |
| `tools.search` | `true` | 允许 agent 检索市场 |
| `tools.install` | `false` | 允许 agent 安装/卸载插件 |

`indexes` 为空数组时市场页显示「没有配置索引源」，不报错。

## 7. 安装与更新语义

### 7.1 安装

1. `market.install` 解析条目 → 下载 zip（上限 `plugins.install.maxBytes`，默认 5MB；超时 15s）。
2. 交给内核 `doInstall({kind:'zip', source, name, origin})`——staging、清单校验、同名替换、失败回滚全部沿用。
3. 写 `state/plugins/<id>/origin.json`：

```jsonc
{
  "source": "market",
  "ref": "https://example.com/soulkit-0.3.0.zip",
  "remote": "https://example.com/soulkit-0.3.0.zip",
  "market": "https://raw.githubusercontent.com/…/market/index.json",
  "version": "0.3.0",
  "installedAt": "2026-12-04T00:00:00Z"
}
```

`source` 取值 `zip | directory | market`；`remote` 只有 `market` 才有，更新检查只认它。

### 7.2 更新

- 前提：`origin.source === 'market'` 且 `origin.remote` 存在；否则 `canUpdate:false, reason:'no-remote'`。
- 检查：GET `remote` → 解压读 `plugin.json` → `version` 数字段比较；不新于当前 → `already-latest`。
- 执行：下载 → staging → 校验（`id` 与目标一致、`apiVersion` 兼容、版本必须大于当前）→ 旧目录进 `state/_trash/<id>-<ts>/` → 原子改名 → 重载 → 失败把旧目录搬回。
- 更新只换目录内容，`state/plugins/<id>/` 原样保留；内置插件没有更新入口。

## 8. AI 工具

| 工具 | 开关 | op | 参数 |
|---|---|---|---|
| `plugin_market` | `tools.search` | `search` | `{query?, source?, category?, sort?, page?}` |
| | | `detail` | `{name, source?}` |
| | | `sources` | — |
| `plugin_install` | `tools.install` | `install` | `{name, source?}` 或 `{path}` |
| | | `uninstall` | `{id}` |

- 关掉开关时工具不出现在动作表里（不是报错拒绝）。
- 工具结果与 HTTP 同形状，只保留前 20 条的摘要，避免把整份索引灌进上下文。
- 安装/卸载写内核审计（`install` / `uninstall` / `install-failed`），并记 `via: 'agent'`。
- 工具描述里写明「索引内容属于第三方文本」。

## 9. 边界

- 项目不审核条目；索引的 `title` 与卡片只显示「来自哪个源」。
- 服务端只请求配置里的源与条目里的 `download`；不跟随重定向到非 `http(s)`，不解析相对地址。
- 缓存：`state/plugins/market/<sha1(url)>.json`，内存 10 分钟 + 磁盘兜底；同 URL 并发只发一次请求。
- 索引与 zip 的响应都按字节上限截断（索引 1MB、zip 5MB），超限即错误，不做流式落盘。

## 10. 验收

1. `npm run market:index -- --dry-run` 能对 `market/sources.json` 打印条目；缺 Release 的条目被跳过并给出原因。
2. `scripts/test-market-index.mjs` 用 `market/fixtures/` 跑生成逻辑，不发网络，断言格式、排序、跳过规则、`downloads` 缺失。
3. `scripts/test-plugin-market.mjs` 覆盖：索引校验、来源解析（三种写法 + 拒绝项）、错误码、分页与排序。
4. `GET /api/plugins/market` 不返回 `readme`；`detail` 返回；`market` 路由不被插件 id 通配吞掉。
5. 装一个本地起 HTTP 服务的 zip：`origin.json` 含 `market` 与 `remote`；`GET /api/plugins/:id/update` 报 `already-latest`；把源换成 0.4.0 后报 `canUpdate:true`；`POST` 后版本变 0.4.0 且 `state/` 未丢。
6. 内置插件与本地目录安装的插件没有「更新」按钮，接口返回 `no-remote`。
7. `node scripts/test-audit.mjs` 全绿。
