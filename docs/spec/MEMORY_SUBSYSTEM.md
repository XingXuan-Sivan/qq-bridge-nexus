# 记忆（内置插件）

> **历史文档**　以下内容仅记录退役前的行为。旧插件代码保存在源码仓库的 `retired-plugins/`，不随发布包分发。当前配置见 [Soulkit 记忆](../../builtin-plugins/soulkit-memory/GUIDE.md)。

状态：0.5.0 阶段② 已实现。记忆不再是核心子系统——内核里没有记忆概念，能力由内置插件 `retired-plugins/memory/` 提供，走的是插件内核的公共能力（注入块、动作、控制台路由、状态存储）。

相关：`PLUGIN_KERNEL.md`（清单、权限、注入块、动作）、`PLUGIN_EXTRACTION.md`（阶段② 的范围与决策）、`FOLDER_MAP.md`（目录）。

## 1. 边界

核心不再提供的东西（这些键与端点**不存在**，不是「留了兼容」）：

| 曾经的形态 | 现在 |
| --- | --- |
| `config.json.memory`（`inject` / `providers` / `tools` / `handover` / `ingest`） | 全部删除；参数进 `config.json.plugins.plugins.memory.config` |
| 权限 `memory:provide`、`ctx.memory` | 删除；插件只用 `state:store` / `prompt:provide` / `action:register` / `console:page` |
| 核心注入块 `core-memory` | 删除；插件注册块 `memory` |
| 动作组 `memory`（6 个 op） | 删除；插件注册组 `memory_tools` |
| `/api/memory*`、控制台「记忆」页 | 删除；页面由插件的 `files.console` 提供 |
| `admin` 的 `owner_group_rule`、`owner-peek` 的规则与摘要 | 删除；规则在插件页面里维护，`owner-peek` 只交会话消息 |

## 2. 插件形态

`retired-plugins/memory/`：`plugin.json`、`index.mjs`、`store.mjs`、`GUIDE.md`、`icon.svg`、`console/{index.html,page.css,page.js}`。

- **权限**：`state:store`（数据）、`prompt:provide`（注入块）、`action:register`（工具）、`console:page`（页面与接口）。
- **注入块**：`id: memory`、`tag: memory`、`priority: 210`、`profiles: ['context']`、`timing: on-change`、`maxChars: config.inject.maxChars ?? 2400`；`render({ key })` 同步返回当前会话的记忆段，取不到就返回空串（不抛、不 await）。
- **动作**：一个组 `memory_tools`（label「记忆」），6 个 op——`memory_recall`（检索）、`memory_note`（记一句）、`memory_append`（记一条）、`memory_query`（看记忆）、`memory_remove`（删一条）、`memory_clear`（清空）；全部 `requires: ['memory']`，参数用内核给的同一份 `zod`。`tools.recall` / `tools.note` 关闭时对应 op 返回「工具未启用」。
- **页面**：`console/index.html` 只 link 控制台现有样式（`tokens/base/layout/grid/utilities`）与组件 css，引 `theme-boot.js` 同步明暗；数据只走 `/plugin-api/memory/*`，浏览器用同源 cookie 鉴权。自定义样式集中在 `page.css`。
- **配置项**（`configSchema` 三段，控制台自动成表单）：`inject.maxChars`（0–20000，默认 2400）；`limits.*`（条数与字数上限）；`tools.{recall,note}`。

## 3. 数据

- 路径：`state/plugins/memory/store.json`（由内核的 `ctx.state` 管理，插件不自己拼路径）。
- 结构：`{ "<会话 key>": { topics: [], thoughts: [], impressions: {}, rules: [] } }`；条目 `{ id, text, at }`，印象 `{ id, target, traits[], interactionCount, lastSeenAt }`，规则 `{ id, text, at }`（≤ 200 字）。
- 用户身份：键是核心的会话键（`<platform>:<kind>:<id>`），插件只按 key 读写，不跨会话。
- 脱敏：写入前统一过 `redactKnownTokensOnly`；`sk-` / `Bearer` / `token=` 形态的串还会被插件自己再抹一次。

## 4. 控制台接口（`/plugin-api/memory`）

| 方法与路径 | 作用 |
| --- | --- |
| `GET /state` | 当前配置与上限 |
| `GET /entries?key=` | 该会话的四类条目 |
| `POST /entries` | 新增条目（`category` 必填） |
| `PATCH /entries` | 改条目（`category` + `id`） |
| `DELETE /entries` | 删条目 |
| `POST /entries/clear` | 清空（可只清一类） |
| `GET /sessions` | 有记忆的会话列表与计数 |
| `POST /sessions` | 建空会话 |
| `DELETE /sessions` | 删会话记忆 |

全部经内核的 `limits.hookTimeoutMs` 超时与 256KB 响应上限。

## 5. 停用与卸载

- 停用：块、动作、页面入口一起消失；数据留在 `state/plugins/memory/store.json`。
- 卸载：内置插件不可卸载（内核拒绝）。要换实现就替换 `retired-plugins/memory/` 目录。
- 记忆插件的块与其它块一样受 `config.json.promptBlocks.memory.{enabled,maxChars}` 覆盖。

## 6. 验收

- `npm run test:plugin` 全绿；`node scripts/test-audit.mjs` 全绿。
- 关掉插件：唤醒提示词里没有记忆段；打开后出现，且长度不超过 `inject.maxChars`。
- 工具：`tools.recall=false` 时 `memory_recall` 不暴露；开的时候结果带会话边界（不跨会话）。
- 页面：插件页签打开无控制台报错；增删改条目与清空立即反映到提示词。
