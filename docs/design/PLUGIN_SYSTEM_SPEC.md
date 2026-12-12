# 插件系统 v2 实施规格

> 定位：把 `PLUGIN_SYSTEM_REFACTOR.md` 的决策翻译成可以直接照着写代码的契约。决策有分歧时以设计文档为准，本文只回答「具体长什么样、校验顺序是什么、接口返回什么」。
> 实施前状态：`docs/spec/PLUGIN_KERNEL.md` 仍是 v1 契约，v2 落地前不改它；实施最后一步用本文替换它。
> 术语：**内核** = `src/plugins/**`；**宿主** = `src/bridge.js`；**控制台** = `public/console/**`；**包** = 一个插件目录。

## 1 目录与落盘

### 1.1 新布局（唯一）

```
builtin-plugins/<id>/          系统自带（入库；可禁用、不可卸载、不可安装覆盖）
plugins/<id>/                  用户安装（gitignore；启动时确保存在）
state/plugins/<id>/            该插件的运行数据：<name>.json、origin.json
state/plugins/audit.jsonl      生命周期审计
state/_staging/stage-XXXX/       安装暂存（随机名，成功或失败都删；与 plugins/ 同一文件系统才能原子改名）
state/_trash/<id>-<ts>/        卸载/替换的旧目录 + 旧数据
```

规则：

| 规则 | 内容 |
| --- | --- |
| 来源只由路径决定 | `builtin-plugins/` = 自带，`plugins/` = 安装。清单里没有、也不加 `builtin` 字段 |
| id 唯一性 | 两个根下同 id → 内置优先，安装的那份判 `conflict`，控制台禁用其「启用」按钮 |
| 启动顺序 | 读配置 → 确保两个根目录存在（`plugins/` 用 `mkdir` 补） → 扫描内置 → 扫描安装 → 校验 → 激活 |
| 扫描顺序 | 两个根合并后按 `id` 字典序；`limits.maxPlugins` 截断，被截断的记一条 `audit` 事件 `skipped` |
| 目录过滤 | 只认直接子目录且含 `plugin.json`；其它（含 `.` 开头）一律忽略，**不再写 `.staging-` 特例**（暂存已移出） |

### 1.2 包内文件

```
<id>/
  plugin.json     清单（必需）
  index.mjs       入口（清单 files.main，必需）
  icon.svg        图标（清单 files.icon，可选）
  README.md       说明（清单 files.detail，可选）
  console/        自带界面（清单 files.console，可选）
```

包内允许其它文件（作者自用资源），但内核与控制台只认这五个指针；`/console-ext/` 与 `/api/plugins/:id/asset` 之外的路径不会被读。

## 2 清单 v2

### 2.1 形状

```json
{
  "id": "soulkit-memory",
  "name": "SoulKit 记忆",
  "version": "1.1.0",
  "apiVersion": 2,
  "description": "把本地记忆换成 SoulKit 服务",
  "tags": ["memory", "soulkit"],
  "platforms": ["qq"],
  "coreVersion": ">=0.5.0,<1.0.0",
  "files": { "main": "index.mjs", "icon": "icon.svg", "detail": "README.md", "console": "console/page.html" },
  "permissions": ["memory:provide", "http:request", "console:page"],
  "hooks": ["onInbound"],
  "configSchema": { "type": "object", "properties": {} },
  "prompt": { "blocks": [], "decorates": [], "overrides": [] },
  "ui": { "menus": [{ "label": "记忆", "group": "chat", "order": 100, "icon": "◈" }] }
}
```

顶层键闭集，多一个即 `invalid`：
`id, name, version, apiVersion, description, tags, platforms, coreVersion, files, permissions, hooks, configSchema, prompt, ui`。
**删除**：`main`（并入 `files.main`）。

### 2.2 校验顺序与错误文案

`validateManifest(raw, dirName)` 按下列顺序检查，**遇到第一处致命错就返回**（`files` 四级联与 prompt 声明核对可继续累积，见下）；错误数组里每条都是给人看的中文短句，控制台原样显示。

| # | 检查 | 错误文案 |
| --- | --- | --- |
| 1 | 是对象 | `清单必须是 JSON 对象` |
| 2 | 顶层键闭集 | `未知字段：xxx` |
| 3 | `id` 形态 | `id 必须是 2–40 位小写字母/数字/连字符，且以字母开头` |
| 4 | `id` = 目录名 | `id（xxx）与目录名（yyy）不一致` |
| 5 | `apiVersion === 2` | `apiVersion 必须是 2（当前 xxx）` |
| 6 | `name` 非空、≤60 | `name 不能为空且不超过 60 字` |
| 7 | `version` 严格 `x.y.z` | `version 必须是 x.y.z` |
| 8 | `description` ≤200 | `description 不超过 200 字` |
| 9 | `tags` 0–8 个、每个 1–24 字、去空去重后仍合法 | `tags 最多 8 个，每个 1–24 字` |
| 10 | `platforms` 0–8 个平台 id，形态 `^[a-z][a-z0-9_-]{0,31}$`，重复的合并 | `platforms 里的平台 id 要以小写字母开头，只含小写字母、数字、下划线与连字符` |
| 11 | `coreVersion` 是逗号分隔的版本区间，单段为「比较符 + x.y.z」 | `coreVersion 不是合法的版本区间：xxx` |
| 12 | 每个权限 ∈ 13 项表 | `未知权限：xxx` |
| 13 | 每个 hook ∈ 5 个 | `未知钩子：xxx` |
| 14 | `files` 只含四个键、值都是相对路径且通过 `resolvePackageFile` | `files.main 必须是包内 .mjs/.js` |
| 15 | `files.icon` 扩展名 ∈ `svg/png/jpeg/webp`、≤32 KiB | `files.icon 只能是 svg/png/jpeg/webp，且不超过 32 KiB` |
| 16 | `files.detail` 扩展名 ∈ `md/markdown`、≤256 KiB | `files.detail 只能是 .md/.markdown，且不超过 256 KiB` |
| 17 | `files.console` 扩展名 = `.html`；声明了必须申请 `console:page` | `files.console 只能是 .html，且需要 console:page` |
| 18 | `ui` 只有 `menus`；`menus` ≤4 条；`label` 1–12 字；`group ∈ {admin,chat,ext}`；`order` 0–9999 整数；`icon` 是字形 ≤4 码元，或包内 `.svg` 相对路径（≤32 KiB） | `ui.menus[0].group 只能是 admin/chat/ext` |
| 19 | 声明了菜单 ⇒ 有 `files.console` 且申请 `console:page` | `声明 ui.menus 需要 files.console 与 console:page` |
| 20 | `configSchema` 过 `normalizeConfigSchema` | 由它抛：`configSchema 只支持 object + string/number/integer/boolean/array（可带 enum）` |
| 21 | `prompt` 段只用三个键 | `prompt 只支持 blocks/decorates/overrides` |

图标不要求任何权限：列表卡片要显示它，读的人是内核，不是插件页。

### 2.3 `resolvePackageFile(dir, rel)`

唯一路径出口，`manifest.mjs` 导出：

```js
resolvePackageFile(dir, rel) → { abs: string, bytes: number } | null
```

- 拒绝：非字符串、空串、以 `/` 或 `\` 开头、含 `..` 段、含盘符、解析后 `realpath` 不在 `dir` 内、不是常规文件（符号链接一律 `null`）。
- `bytes` 用 `stat` 大小，供清单上限校验与 asset 路由复用（**不再各写一遍 stat 与越界判断**）。

## 3 权限与 ctx

### 3.1 表（13 项，代码里只认这 13 个字符串）

```
state:store  http:request  message:send  command:register  inbound:filter
prompt:provide  persona:provide  memory:provide  task:provide  adapter:provide
transport:provide  agent:provide  console:page
```

`PERMISSION_ALIASES` 与任何「旧名仍接受 + 打日志」的分支**全部删除**。

### 3.2 ctx 属性映射（未申请 ⇒ 属性不存在）

| 权限 | ctx 属性 |
| --- | --- |
| `state:store` | `ctx.state.{read,write}`（`state/plugins/<id>/<name>.json`） |
| `http:request` | `ctx.http.requestJson`（删 `fetchJson`：它是同一能力的旧签名） |
| `message:send` | `ctx.message.send`（删 `ctx.qq`） |
| `command:register` | `ctx.commands.register` |
| `inbound:filter` | 无新属性（钩子声明位） |
| `prompt:provide` | `ctx.prompt.{registerBlock,decorate,override}` |
| `persona:provide` | `ctx.persona.{register,unregister}` |
| `memory:provide` | `ctx.memory.{registerProvider,unregisterProvider}` |
| `task:provide` | `ctx.scheduler.registerTaskType` |
| `adapter:provide` | `ctx.adapters.{register,unregister}` |
| `transport:provide` | `ctx.transport.{register,unregister}` |
| `agent:provide` | `ctx.agentPlatforms.{register,list}` |
| `console:page` | `ctx.console.route` |

不受权限约束、始终存在：`ctx.id/version/log/config/now/random/userPlatforms`。

### 3.3 `ctx.console.route`

```js
ctx.console.route({ method: 'GET', path: '/entries', async handler({ query, body, headers }) {
  return { json: {...} };      // 或 { status?, text? } / { status: 204 }
} });
```

- `method ∈ {GET,POST,PATCH,DELETE}`；`path` 以 `/` 开头、不含 `..`、不含 query。
- 同插件重复注册同一 `method+path` → `activate` 抛错 → 插件 `failed`。
- 返回体上限 256 KiB；`handler` 抛错 → `500 {error:'插件接口出错'}`，`audit('error')`，会话不中断。
- 路径最终是 `/plugin-api/<id><path>`。

## 4 内核

### 4.1 构造与依赖

```js
createPluginKernel({ rootDir, builtinRoot, stateDir, log, config, saveConfig, deps })
```

- `rootDir` = `plugins/`（安装），`builtinRoot` = `builtin-plugins/`（内置）；**删除由配置项推导插件根的分支**。
- `deps` 不变：`commandRegistry, memoryRegistry, adapterRegistry, transportRegistry, agentRegistry, sendMessage, hasSession, fetch`；新增 `builtinRoot` 走参数不走 deps。
- 返回对象的方法集不变，`updateSettings()` 里写 `plugins.json` 的分支删除。侧栏要的菜单不单开方法，随 `status()` 一起返回（见 §7.3）。

### 4.2 条目状态机

`stopped → active`，失败态 `invalid / failed / conflict`，人为关 `disabled`。

| 状态 | 含义 | 可转出 |
| --- | --- | --- |
| `active` | 已激活 | disable / reload / uninstall |
| `disabled` | 配置里 `plugins.<id>.enabled=false` 或控制台关掉 | enable / reload |
| `invalid` | 清单校验失败 | 只读（重载才重判） |
| `failed` | `activate` 抛错 | reload |
| `conflict` | 同 id 内置优先 | 只读 |

### 4.3 生命周期

`init()`：确保根目录 → 读配置 → 扫描（内置然后安装）→ `loadOne` 逐个 → `commit` → 写 `audit('activate'|'error'|'skipped')`。

`loadOne(dir, {builtin})`：

1. `resolvePackageFile(dir,'plugin.json')` 不通过 → `invalid`。
2. `validateManifest` → 不过 → `invalid`（`error` = 首条文案）。
3. 读 `files.main` → `import(pathToFileURL(abs).href + '?v=' + mtimeMs)`。
4. `activate(ctx)`；抛错 → `failed`（`error` = `e.message`）。
5. 收集 `hooks` 里导出为函数的项；声明了但没导出 → 忽略并在 `detail` 里显示「已声明未导出」。
6. `prompt` 声明与注册双向核对（沿用现有规则：声明未注册 / 注册未声明 / 修饰目标块不存在 → `invalid`）。
7. `commit()` 时按 `registerX` 顺序注册，任一步抛错 → 回滚已注册项 → `failed`。

`dispose` 顺序不变（钩子 → dispose(2s) → persona → command → promptBlock → memory → taskType → adapter → transport → agent）；`dispose` 内单步抛错只记日志，不中断后续。

### 4.4 审计

事件闭集（`state/plugins/audit.jsonl`）：

```
activate  error  timeout  deactivate  enable  disable  enable-failed
reload  reload-failed  install  install-failed  uninstall  uninstall-failed
inbound-denied  outbound-denied  transport-denied  agent-provider-denied
route-denied  skipped  update  update-failed
```

行形状不变：`{ts, event, id, detail?}`；按 5 MB × 3 轮转。

### 4.5 `status()` / `detail(id)`

`status()` 增 `builtinDir`、`plugins[]` 每项增：`builtin: boolean`、`enabled: boolean`（配置值）、`icon: string | null`（`data:` URL）、`hasDetail: boolean`、`console: string | null`（`files.console` 相对路径）、`menus: [{label,group,order,icon}]`、`tags: string[]`、`origin: {source, ref, installedAt, version} | null`。

`detail(id)` 增同样字段，`audit` 仍返回最近 20 条。

**图标读取**：内核在 `summarize` 时读 `files.icon`（`resolvePackageFile` + 扩展名白名单 + ≤32 KiB），转 `data:<mime>;base64,…`；读失败（缺文件、超大、非白名单）→ `icon: null`，不报错、不影响状态。

## 5 宿主接线（`src/bridge.js`）

### 5.1 内核构造

```js
createPluginKernel({
  rootDir: path.join(ROOT, 'plugins'),
  builtinRoot: path.join(ROOT, 'builtin-plugins'),
  stateDir: STATE_DIR,
  log,
  config: cfg.plugins ?? null,
  saveConfig: (next) => saveConfigSection('plugins', next),
  deps: { /* 不变 */ },
});
```

### 5.2 路由表

| 方法 | 路径 | 返回 |
| --- | --- | --- |
| GET | `/api/plugins` | `status()`（含图标、tags、menus、origin） |
| GET | `/api/plugins/:id` | `detail(id)` |
| GET | `/api/plugins/:id/detail` | `{markdown}`，404 若无 `files.detail` |
| GET | `/api/plugins/:id/asset?path=` | 原始字节（`content-type` 按扩展名），任何失败都是 404 |
| POST | `/api/plugins/install` | 不变（body 或 `{path}`） |
| POST | `/api/plugins/:id/{enable,disable,reload}` | 不变 |
| DELETE | `/api/plugins/:id` | 内置 → `400 {error:'内置插件不能卸载'}` |
| PATCH | `/api/plugins/:id/config` | 不变 |
| POST | `/api/plugins/:id/test` | 不变 |
| PATCH | `/api/plugins/settings` | 不变（但落盘改 `config.json`） |
| GET/POST | `/api/system/update` | 见 §8 |
| GET | `/api/system/release` | GitHub 仓库最新 Release（`?refresh=1` 跳过缓存），见 §8.1 |

`/plugin-api/<id>/<path>` 与 `/console-ext/<id>/<path>` 不走 `/api/` 前缀，分别在鉴权之后/之前处理：

- 注册顺序：`/api/plugins/:id/{detail,asset,update}` 必须排在 `/api/plugins/:id` 之前，否则会被通配吃掉。

- `/console-ext/*`：**放在控制台资源白名单位置（`src/bridge.js` 现有「鉴权之前放行子资源」的那段）**，只服务 `<包>/` 内文件，扩展名白名单 `html/js/mjs/css/map/svg/png/jpeg/webp/woff2/json/md`，`Cache-Control: no-store`，`Content-Security-Policy: sandbox allow-scripts allow-same-origin allow-forms`。
- `/plugin-api/*`：鉴权与控制台其它 API 一致（同源 cookie 或 `x-console-token` 头）；先 `decodeURIComponent` 再按最长前缀匹配插件的已注册路由；未知 → 404，方法不符 → 405。

### 5.3 静态路由的安全边界

- 路径先 `decodeURIComponent`，再 `path.normalize`；解析后 `realpath` 必须仍在包目录内；不在 → 404（不回显路径）。
- 不列目录（`index.html` 命中即返回，否则 404）。
- 只读 GET/HEAD。

## 6 安装 / 卸载 / 来源

### 6.1 安装

```
1. 落 state/_staging/stage-<随机>/（从 zip 或成员目录）
2. 读清单 → id 合法 → 与目标目录名一致
3. 若 builtin-plugins/<id> 已存在 → 400 '内置插件不能被覆盖'（内置不能被安装版顶掉）
4. 若 plugins/<id> 已存在 → 走「替换」：旧目录 → state/_trash/<id>-<ts>/，新目录 rename 占位；
   占位失败把旧版本搬回原处（替换要么换成、要么保持原样，不留半截目录）
5. 写 state/plugins/<id>/origin.json
6. 重载该插件，返回 { ok, plugin, replaced }
```

`origin.json`：

```json
{ "source": "zip" | "directory", "ref": "<上传文件名或来源路径>", "version": "1.1.0", "installedAt": "2026-12-02T08:00:00.000Z" }
```

- `directory` 的 `ref` 是成员目录路径；`zip` 的 `ref` 是上传时的原文件名（请求头 `x-plugin-filename`，前端 `encodeURIComponent` 后用，解码失败回落 `plugin.zip`）。
- 阶段③ 追加 `remote: { type: "github" | "registry" | "zip", url, ref }`——**字段名现在定死，值后加**。
- `origin.json` 由内核写，删除插件时随 `state/plugins/<id>/` 一起进 `_trash`。

### 6.2 卸载

| 情况 | 行为 |
| --- | --- |
| 内置 | 拒绝：`内置插件不能卸载`（`{ ok: false, error }`） |
| 安装 | 插件目录 → `state/_trash/<id>-<ts>/`；`state/plugins/<id>/` → 同一回收站目录下的 `data/` |
| 残留 | `_staging` 每个安装动作结束即删（成功改名、失败清理）；`_trash` 不自动清 |

### 6.3 校验（不变，只换落点）

`inspectTree`：禁符号链接、禁非常规文件、≤5 MB、≤500 文件；zip 解压后必须恰好一个含 `plugin.json` 的根。

## 7 配置（唯一真相：`config.json > plugins`）

### 7.1 段形状

```json
{
  "enabled": true,
  "watch": false,
  "limits": { "hookTimeoutMs": 2000, "maxPlugins": 32, "maxPromptAppendChars": 4000 },
  "audit": { "enabled": true, "maxBytes": 5242880, "keep": 3 },
  "install": { "enabled": true, "maxBytes": 5242880 },
  "filters": { "inbound": false },
  "persona": { "providers": [], "cache": { "ttlMs": 300000, "minRefreshGapMs": 30000, "staleMaxMs": 86400000 } },
  "plugins": { "soulkit-memory": { "enabled": true, "config": {} } }
}
```

删除：`dir`（假旋钮）、`persona.provider`（字符串或数组 → `persona.providers` 数组）。
`normalizeConfig` 遇到 `dir` / `provider` 不再识别（键被丢弃，且不提示——旧键从概念上不存在）；`persona.providers` 只收数组，数组项必须是已注册的 persona provider id，否则该轮解析跳过该项并记日志。

### 7.2 写盘

| 动作 | 落盘 |
| --- | --- |
| 启停插件 | `config.plugins.<id>.enabled` → `saveConfigSection('plugins')` |
| 改插件配置 | `config.plugins.<id>.config` → 同上 |
| 改运行设置 | 同上（**删掉写 `plugins.json` 的分支**） |

`PLUGIN_CONFIG_FILE`、`readConfigFile`、`writeConfigFile`、`serializeConfig` 从 `config.mjs` 删除；测试里对它们的直接调用一并改掉。

### 7.3 菜单来源

菜单不单开接口，随 `status()` 走：`status().plugins[]` 里 `active` 且声明了 `ui.menus` 的项，其 `menus` 已含全部字段；控制台需要的派生字段是页面地址：

```js
{ pluginId, label, group, order, icon, page: '/console-ext/<id>/<files.console>' }
```

侧栏按 `group`（`admin`/`chat`/`ext`）、`order`、`pluginId` 排序；`file.console` 缺失的项不会出现在 `active` 插件里（清单校验第 17 条已挡住）。

## 8 系统更新

`GET /api/system/update` →

```json
{ "current": "0.5.0", "latest": "0.5.1", "notes": "…", "canUpdate": true, "reason": null, "reasonText": null }
```

`canUpdate=false` 的 `reason` 闭集：`not-git`（无 `.git`）、`dirty`（已跟踪文件有改动）、`no-remote`（无 `origin` 或 fetch 失败）；`reasonText` 是同一原因的人话（如「仓库有未提交的改动，先提交或暂存」），由服务端给，控制台直接显示。`latest` 取 `origin` 分支 tip 的 `package.json` 版本（`git show <remote>/<branch>:package.json`），只作展示；**有没有更新只看 `git rev-list --count HEAD..<remote>/<branch>` 是否大于 0**，不比 semver 大小、也不比版本号是否相等——本地领先远端时不提示更新；`notes` 是 `git log --oneline --max-count=20 HEAD..<remote>/<branch>`。

`POST /api/system/update` 序列（任一失败即中止）：

```
1. git rev-parse --is-inside-work-tree        → 否则 400 not-git
2. git status --porcelain --untracked-files=no → 有输出 → 400 dirty
3. git fetch --prune origin                    → 失败 502 '拉取失败：…'
4. git merge --ff-only <remote>/<branch>       → 非快进 409 '本地有提交，不能快进更新'
5. 重新读 package.json 版本
6. 返回 { ok, updated, from, to, restartRequired }
```

- 不 `npm install`、不重启进程、不碰 `node_modules` 与 `state/`、不写迁移脚本。
- 控制台入口：全局配置页「版本与更新」卡片（检查/更新两个按钮 + 结果提示）；`canUpdate=false` 时更新按钮禁用并显示 `reasonText`。

### 8.1 新版本提示（GitHub Release）

`GET /api/system/release`（可选 `?refresh=1` 跳过缓存）→

```json
{ "ok": true, "current": "0.5.0", "latest": "0.5.1", "hasUpdate": true, "name": "v0.5.1", "notes": "## …", "url": "https://github.com/…", "publishedAt": "2026-01-01T00:00:00Z", "checkedAt": 1767225600000 }
```

- 仓库地址只认 `package.json` 的 `repository` 字段（`parseGithubRepo()` 支持 `https://` 与 `git@` 两种写法），不在代码里另写一份 owner/repo。
- 拉 `https://api.github.com/repos/<owner>/<repo>/releases/latest`，带 `accept: application/vnd.github+json` 与 `user-agent`，超时 `AbortSignal.timeout`；`notes` 是 Release 正文（截断 20000 字）。
- `hasUpdate` 比 semver（`src/lib/version.mjs` 的 `compareVersions`，与 SnowLuma 安装共用同一份）：`latest` 比本地新才算。
- 缓存：成功 10 分钟、失败 60 秒；并发请求共用一次 inflight；失败返回 `{ ok: false, error }` 并照常带 `current`，控制台不显示标签也不报错。
- 控制台：侧栏底部版本号右侧的「新版本」标签（`tag` 组件的 `as: 'button'`）→ 点开 `modal`，弹窗正文用 `renderMarkdown()`（与插件介绍页同一组件），底栏「关闭」/「更新」；「更新」调 `POST /api/system/update`，成功后提示重启并撤掉标签。

## 9 控制台

### 9.1 列表页（`pages/plugins/page.js`）

- 卡片：`tileHtml`，左图标（`icon` 或首字占位）、标题 `name`、版本、状态标签、描述、标签行（`tags` + 权限/钩子/命令数/块数/调用数）、错误行、动作（配置/启停/重载/卸载，内置隐藏卸载）。
- 筛选：顶部 `search-box` 按 `tags`/`name`/`id` 过滤本地已加载列表（不发请求）。
- 说明文案改为「插件目录 `builtin-plugins/`（自带）与 `plugins/`（安装）；契约见 `docs/spec/PLUGIN_KERNEL.md`」。

### 9.2 详情页（`pages/plugins/plugin-detail.js`）

标签顺序：概览 / 配置 / 说明 / 界面；后两个仅在 `hasDetail` / `console` 存在时出现。
- 说明：`GET /api/plugins/:id/detail` → `renderMarkdown(container, text, { onResolveImage })`；`onResolveImage` 把相对路径换成 `/api/plugins/:id/asset?path=` 的 blob URL（`apiBlob` 带令牌取字节）。
- 界面：`<iframe class="ext-frame" src="/console-ext/<id>/<console>">`，同源、不加 `sandbox`（插件即受信任代码）；页面 HTML 走 `pluginAssetHeaders()`，即 `X-Frame-Options: SAMEORIGIN` + `frame-ancestors 'self'` + 允许内联样式/脚本，否则同源 iframe 会被 §3 的默认头挡掉。
- 配置表单的说明文案删除「写入 plugins.json」，改为「保存后写入 `config.json` 的 `plugins` 段」。

### 9.3 组件

新增两个组件，形态与现有组件一致（`components/` 由 25 个增至 27 个）：

```
components/markdown/{entry.mjs, markdown.js, markdown.css, vendor/markdown.js}
components/icon-block/{icon-block.js, icon-block.css}   // 有图标用 <img>，没有用首字
```

`markdown.js` 导出 `renderMarkdown(el, text, {onResolveImage})`，内部 `DOMPurify.sanitize(marked.parse(text), {ADD_ATTR:['target']})`，外链补 `target="_blank" rel="noopener noreferrer"`；所有颜色只用 `tokens.css` 变量。

`scripts/build-console-vendor.mjs` 增加第二段 build（`globalName: 'ConsoleMarkdown'`）；`scripts/verify-console-vendor.mjs` 增加产物存在性与体积上限（≤200 KB）。

### 9.4 路由与侧栏

- `consolePages.ext = ['插件页面', '插件自带界面', '插件声明的界面，装什么就有什么。']`；`index.html` 加 `<section data-page="ext" id="section-ext" hidden>`；新增 `pages/ext/{page.html,page.js,page.css}`。
- `router.js` 三处：`consolePageGroups` 改为可变（导出 `refreshConsolePageGroups()`，内部重扫 `#mainNav`）；导航点击透传 `data-sub`；高亮同时比 `data-view` 与 `data-sub`（都没有 `data-sub` 的按钮按旧规则）。
- `app.js` 新增 `syncPluginNav()`：拉 `/api/plugins`，取各 `active` 插件 `menus`（见 §7.3）重建 `#mainNav` 里 `[data-ext]` 项（插在所属组末尾）→ 调 `refreshConsolePageGroups()`。启用/禁用/卸载后各页动作会触发重拉，节流 300 ms。
- 菜单项 DOM：`<button class="nav-item" data-view="ext" data-sub="<id>"><span class="nav-icon" aria-hidden="true">◈</span><label></button>`，`icon` 缺失用 `◈`。

## 10 无迁移策略

按项目规则：**一次切换，不写迁移脚本、不留旧键只读**。

| 旧物 | 处理 |
| --- | --- |
| `plugins.json`、`plugins.json.bak`、`plugins.example.json` | 删除文件；本机 `config.json > plugins` 已是完整段，直接生效 |
| `state/plugin-audit.jsonl` | 删除；新审计从 `state/plugins/audit.jsonl` 重新开始 |
| `plugins/<id>` 里的两个自带插件 | `git mv` 到 `builtin-plugins/`，同批改清单为 v2 |
| 插件 `state/plugins/<id>/*.json` | 形状未变，原地继续用 |
| `docs/_internal/PLUGIN_ROADMAP.md` 的「独立配置文件」结论 | 实施时在 §1 加一行「已被 `PLUGIN_SYSTEM_REFACTOR.md` 取代（配置并回 `config.json`）」，不重写历史 |

## 11 测试

| 文件 | 覆盖 |
| --- | --- |
| `scripts/test-plugin-kernel.mjs` | 生命周期、权限裁剪（越权 TypeError）、钩子超时、审计、重载、`builtin` 不可卸载 |
| `scripts/test-plugin-market.mjs` | 索引解析与校验、按地址安装、安装失败码、更新检查、索引源标题读取 |
| `scripts/test-plugin-config-schema.mjs` | 4 种标量 + enum + 默认值 + `additionalProperties:false` |
| `scripts/test-transport-plugin.mjs` | 平台 create 拿控制台配置 |
| `scripts/test-manifest-prompt.mjs` | 清单与提示词声明一致 |
| `scripts/test-builtin-plugins.mjs` | 两个内置插件的装配与钩子 |

`package.json` 的 `"test:plugin"` 串起 `test-plugin-kernel`、`test-plugin-market`、`test-manifest-prompt`、`test-plugin-config-schema`、`test-transport-plugin`、`test-agent-provider`、`test-builtin-plugins`，并入 `test:audit` 的 `tests[]` 清单。

## 12 文档同一批改动

| 文件 | 改什么 |
| --- | --- |
| `docs/spec/PLUGIN_KERNEL.md` | 用本文重写为 v2 契约（删 `plugins.json`、v1 字段、12 项权限） |
| `docs/spec/FOLDER_MAP.md` | 加 `builtin-plugins/`，改 `plugins/` 描述与 `state/plugins/` |
| `docs/guides/CONFIGURATION.md` | 插件段改为 `config.json > plugins`，删 `dir`，`provider` → `providers` |
| `docs/spec/PLATFORM_EXTENSIONS.md` 等处提到 `plugins/<id>` | 按 §1.1 改 |
| `README.md` | 插件章节：目录、清单字段、示例、控制台入口 |
| `docs/_internal/PLUGIN_ROADMAP.md` | §1 加一行「已被取代」 |
| `docs/README.md` | `npm run docs:index` 重新生成 |

## 13 判据清单

- [ ] `grep -n "plugins.json" src public scripts package.json README.md docs/spec docs/guides` 零命中（`CHANGELOG.md`、`docs/release`、`docs/archive` 除外）
- [ ] `grep -rn "PERMISSION_ALIASES\|ctx.qq\|plugins.dir\|persona.provider\b" src public` 零命中
- [ ] `git ls-files plugins` 为空；`git ls-files builtin-plugins` 只有 `.gitkeep`（soulkit 两个插件作为安装版留在 `plugins/`，见 TASKS D-43）
- [ ] `npm run test:plugin` 全绿；`npm run test:audit` 含新测试
- [ ] 控制台：列表有图标与 tags；详情页「说明」渲染表格与图片；「界面」出 iframe；侧栏出现声明菜单的插件项；`style="` 在 `pages/**` 零命中
- [ ] `npm run verify:console-vendor` 通过
- [ ] `GET /api/system/update` 在干净仓库返回 `canUpdate` 正确；脏工作区返回 `dirty`
