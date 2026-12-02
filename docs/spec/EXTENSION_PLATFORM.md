# 桥接扩展平台（MCP / 技能 / 插件 / 预设）设计方案

> 状态：**设计记录（2026-11-08 评审）**，其中「扩展授权」一节的设计目标已被现行模型取代 —— 扩展不再按预设授权：MCP 页的 `enabled` 与技能页的 `active` 就是全局默认，Hub 只做目录与调用，不按会话求交（见 [PRESET_PERMISSION_MODEL.md](./PERMISSION_PRESET_MODEL.md) §五、[CONSOLE.md](./CONSOLE.md) §9）。单份预设的生成链、`qq-tool-restrict` / `qq-approval-gate` 的现行判定见 §8.1 与 [PRESET_PERMISSION_MODEL.md](./PERMISSION_PRESET_MODEL.md) §一/§四；其余章节保留评审当时的形态，凡与现行模型冲突处以上述两篇为准。
> 关系：本文修订 ](../_internal/PLUGIN_ROADMAP.md) §9/§10 中「MCP 清单管理、skills、插件市场、平台适配器不做/暂缓」的旧结论；实施顺序以本文为准。
> 读者：负责扩展页、DSH 预设、MCP 接入与插件市场的实现者。

---

## 0. 一页结论

桥接要做的不是「给三个只读页补几个按钮」，而是把 **MCP、技能、插件、DSH 预设**收敛成一套可发现、可启停、可按预设授权的扩展平台。

核心决定：

1. **桥接聚合**：对 DSH 暴露一个稳定的扩展入口，不让每次增删 MCP / 技能都重启 DSH。
2. **统一目录**：`extensions/` 放数据型扩展，`src/extensions/` 放实现，`state/extensions/` 放运行态；现有 `plugins/`、`skills/` 继续作为内置来源，由 catalog 合并，不立刻大搬迁。
3. **预设是授权中心**：MCP 工具、技能、插件注入、工具清单都按 DSH preset 配置；预设可结构化编辑，也允许直接改 YAML 高级编辑。
4. **默认保守**：默认预设只挂桥接需要的行；本地执行能力由执行体权限条目与守卫决定，不由预设声明。
5. **两档暴露**：默认用 `ext_list` / `ext_describe` / `ext_call` 元工具吸收长尾与动态扩展；高频且稳定的工具再「提升」为带命名空间的直连工具。纯元工具会把参数校验退化成字符串 JSON，纯直连会把所有工具塞进所有预设的 schema，两者都不够好。
6. **市场不建中心服务器**：复用「索引 JSON（provider + id）+ GitHub 安装源 + staging/备份回滚」；如果要做「扫描 GitHub 目标仓库」，作为独立的 source adapter，而不是假装 AstrBot 已经这么做。
7. **先修事故**：`compress` 被 `qq-tool-restrict.mjs` 的执行期 guard 拒绝，是当前最高优先级；它是模型侧压缩工具，不属于本地执行面。

---

## 1. 现状与问题

### 1.1 控制台现状

> 本节记录 2026-11-08 评审时的现状；技能页的现行行为（单一内部目录、内容只读、查看弹窗、工具栏注入开关）见 §6。

| 页面 | 现在能做什么 | 缺口 |
| --- | --- | --- |
| 插件 | 列表、启停、重载、详情、zip/目录安装、卸载、注入块、运行设置 | 插件配置不可改；无测试/日志/市场；`plugins.<id>.config` 只读 |
| MCP | 内置 server 真实工具清单；外部 MCP 新增/编辑/测试/刷新/日志/删除；Hub 元工具 | 技能尚未接入 Hub；「哪个预设能用」不再是配置项 —— 启停即全局默认 |
| 技能 | 只读扫描 `SKILL.md` | 不能安装、编辑、启停、删除；启停即全局默认，没有按预设分配 |
| 工具参考 | 已并入 MCP 页（server 概览 + 工具参考） | 独立页面与导航已移除，旧 `#reference` 重定向到 `#mcp` |
| 预设 | 只读查看单份预设的行表与工具面 | 只有 `profiles/agent-platforms/dsh/render.yml` 一份；能不能落地由执行体沙箱裁决，桥接只在注册期摘掉专属工具，界面只给只读结论 |

关键代码位置：

- `src/bridge.js` 的 `GET /api/extensions` 由 `src/extensions/catalog.mjs` 供数：内置 MCP 是 `bridge` 与当前平台两条（`src/extensions/mcp-inventory.mjs` 的 `builtinMcpServers()`），工具清单由各 server 的 `tools/list` 实测，不写死。`src/mcp/bridge.mjs` 提供 8 个核心工具，`src/mcp/platform.mjs` 提供 10 个（7 个核心动作组 + 平台动作组 + `status`）。
- `public/console/pages/reference/fields.js:5-15`：9 条硬编码工具说明，页面不发请求。
- `src/bridge.js:5321-5329`：`GET /api/presets` 只回 `{id, trust}`。
- `profiles/agent-platforms/dsh/render.yml` 是预设权威源（`preset` + 行表 + `compaction` + `persona.header`）；`adapters/render.mjs` 编译，`artifacts/dsh/qq-agent-presets/presets/bridge.patch.yml` 是生成物；`adapters/install.mjs` 安装进 DSH profile。预设只有这一份，id `bridge`。
- `artifacts/dsh/qq-agent-presets/qq-tool-restrict.mjs`：注册期摘除派生/集成类工具；执行期只拦恒拒清单与受保护凭据，不再读会话、`cwd` 或沙箱模式（`compress` 属于模型侧无害工具，放行）。

### 1.2 三个结构性问题

1. **没有统一模型**：插件、技能、MCP、预设各自一套目录、状态、接口、页面；前端只能「有就显示、没有就留空」。
2. **扩展改动与 DSH 生命周期绑死**：加 MCP server 要改 DSH profile、重启/重连；预设改 YAML 要手工 build/install；MCP 工具清单是连接时快照。
3. **授权不再分层**：MCP 与技能的启停是全局默认，没有「哪个预设能用」这一层；工具面的收窄仍由 `qq-tool-restrict.mjs` 执行（摘专属工具 + 凭据保护），界面只展示只读结论。

### 1.3 `compress` 事故

错误原文：

```text
工具 "compress" 不在 QQ 桥接白名单内，已拒绝（仅允许 QQ MCP 工具与无害模型侧工具）
```

根因不是 preset 没挂 compaction，而是 `qq-tool-restrict.mjs` 的 guard 没有把 DSH 的模型侧 `compress` 当无害工具。`compress` 只压缩当前会话上下文，不读文件、不执行命令、不碰网络，应该进入 `SAFE_EXACT`。`write/edit/pwsh/bash/read/glob/grep/subagent/...` 不进入默认安全集，但可以由高权限 preset 显式声明（见 §4.6），不是全局永久封禁。

---

## 2. 设计原则

1. **桥接是扩展的 source of truth，DSH 只看到稳定入口。**
2. **配置态与运行态分离**：JSON 是配置态；连接、工具清单、错误是运行态；不能用「配置写成功」冒充「运行态已生效」。
3. **按 preset 授权，不按进程全局授权。** 同一个桥接进程可能服务 QQ 群、owner 私聊、运维 Agent；授权必须从会话 → preset → 扩展条目逐层求交。
4. **默认保守**：默认预设不含本地执行/文件/子代理；需要这些能力时由执行体权限条目与守卫在执行期决定，不由预设声明。
5. **保存前校验，失败可回滚**：安装、改 YAML、改 MCP 配置都走 staging/备份；不把半成品写进权威目录。
6. **控制台先展示真实状态，再加写操作。** 不做「假开关」；不能执行的按钮不放。
7. **不为兼容而保留旧实现**：v1 只读接口在 v2 页面落地时同步替换；不长期维护两套 catalog。

---

## 3. 统一模型

### 3.1 四类对象

| 类型 | 说明 | 权威源 | 运行态 |
| --- | --- | --- | --- |
| `mcp` | 一个 MCP server（stdio / SSE / Streamable HTTP）及其工具 | `extensions/mcp/<id>/server.json`，内置 server 仍由 `src/mcp-*.js` 提供 | 连接、工具清单、健康、错误 |
| `skill` | 一份 `SKILL.md`，只注入 name/description，正文按需读 | `extensions/skills/<id>/SKILL.md`（技能库是唯一来源） | 入库结果、启用状态 |
| `plugin` | 桥接进程内插件（钩子 / 人格 provider / 命令 / 注入块 / 自带页面） | `builtin-plugins/<id>/plugin.json`（内置）或 `plugins/<id>/plugin.json`（安装）+ `config.json` 的 `plugins` 段 | 加载状态、钩子、调用计数 |
| `preset` | DSH agent preset（提示词、工具面、compaction） | `profiles/agent-platforms/dsh/render.yml` | 安装后的 patch / 当前会话的 `agentPreset` 开关 |

说明：`preset` 不是「扩展」本身，但它是扩展授权的中心，所以放进同一个 catalog 视图；不把 preset 伪装成可安装插件。

### 3.2 ID 与命名

统一 id 采用 **`kind:namespace/name`** 的可读形式，文件路径使用安全 slug：

```text
mcp:builtin/bridge
mcp:external/github
skill:builtin/pdf
skill:local/my-writing
plugin:builtin/soulkit-persona
preset:builtin/chat-v2
```

规则：

- `builtin` / `local` / `external` / `market` 是保留 namespace；内置项不可删除、不可改名。
- 外部 id 从安装源归一化（GitHub `owner/repo` → `market/owner-repo`），不用显示名做 id。
- 工具对外名称必须带 server 命名空间：`<server-id>__<tool-name>`，避免 AstrBot 那种同名静默覆盖。
- 所有 id 只允许 `[a-z0-9][a-z0-9._-]*`，拒绝路径分隔符、控制字符、`..`。

### 3.3 目录布局

```text
extensions/                     # 数据型扩展（可备份、可导出）
  mcp/<id>/server.json          # 外部 MCP 描述（含 transport、args、env 引用）
  skills/<id>/SKILL.md          # 技能正文 + frontmatter（内部技能的唯一目录）
  sources.json                  # 市场源配置（registry / github / local）
src/extensions/                 # 实现代码
  catalog.mjs                   # 合并内置/外部，产出统一 catalog
  hub.mjs                       # MCP Hub（对 DSH 暴露）
  mcp-store.mjs                 # 外部 MCP 描述读写
  skill-store.mjs               # 技能落盘（写入 / 安装 / 启停 / 删除）
  skill-source.mjs              # 仓库来源（地址解析 / 发现 / 抓取 / 来源记录）
src/skills/                     # 技能索引（扫描 / 渲染 / 缓存）
state/extensions/               # 运行态（不提交）
  skills-state.json             # 每个技能的启停（只读来源也记在这里）
  skill-sources.json            # 从仓库安装的来源与 sha
  skill-backups/                # 覆盖安装前的旧版本备份
  logs/<server-id>.log          # stderr 环形日志
  staging/                      # 安装临时目录
```

现有 `plugins/`、`skills/` **不搬**：catalog 通过 source adapter 合并；等 P4 市场稳定后再评估是否把第三方数据迁到 `extensions/`。

### 3.4 Catalog 条目

```json
{
  "id": "mcp:external/github",
  "kind": "mcp",
  "name": "GitHub MCP",
  "description": "仓库、issue、PR",
  "version": "1.2.0",
  "source": "external",
  "builtin": false,
  "enabled": true,
  "health": "running",
  "capabilities": ["tools"],
  "configSchema": { "type": "object", "properties": {} },
  "tools": [
    { "name": "search_repos", "description": "...", "inputSchema": {} }
  ],
  "origin": { "type": "local-file", "path": "extensions/mcp/github/server.json" },
  "updatedAt": "2026-11-08T00:00:00.000Z"
}
```

约束：

- `configSchema` 由类型实现提供，前端用现有 `renderFields` / 表单组件渲染，不另造一套主题。
- `health` 只允许 `unknown | stopped | starting | running | error`；`running` 必须同时有最近一次 `tools/list` 时间。
- catalog **不返回 env 值**；只返回 `envKeys` 与是否已配置。
- 列表默认不返回完整 `inputSchema`；`ext_describe` 才返回，避免 UI/提示词被大 schema 撑爆。

### 3.5 内置与外置

内置（`builtin`）与外置（`external` / `market` / `local`）不是两套系统，只是 catalog 的 `source` 不同；UI 在同一个列表里按来源筛选，能力与状态字段一致。

| 行为 | 内置 | 外置 |
| --- | --- | --- |
| 启停 / 配置 / 测试 / 刷新 | 允许（按类型能力） | 允许 |
| 删除 / 卸载 / 改名 / 覆盖 | 禁止 | 允许 |
| 更新 | 随桥接发布，不单独更新 | 允许按 source 更新，失败回滚 |
| 物理位置 | 保持现有目录（`src/mcp-*.js`、`plugins/`、`skills/`） | 统一 `extensions/<kind>/<id>/` |

- 内置项由 source adapter 提供 manifest，catalog 标记 `source: "builtin"`；不要求把现有内置搬进 `extensions/`。
- 内置项也必须有稳定 id、可显示的工具/技能/配置 schema；不能因为“内置”就只给一行只读摘要。
- 外置项安装/更新走 preview → staging → 校验 → 替换 → 回读；内置项没有安装步骤。
- 这与 AstrBot 的 `reserved` 一致：内置插件不可卸载/更新，但仍可启停、配置、查看状态；桥接把该保护扩展到 MCP/技能/预设，而不是只保护插件。

---

## 4. 运行时架构：Extension Hub

### 4.1 为什么需要 Hub

DSH 的 MCP client 是「一个 server 连接 → 一组工具」。如果桥接把每个外部 MCP 都直接写进 DSH profile：

- 新增/删除 server 要改 profile，可能触发 DSH 重连；
- 所有工具会出现在所有 preset 的 schema 里；
- 外部 server 一多，工具数量线性膨胀，且同名冲突没有命名空间。

Hub 把「连接外部世界」留在桥接进程内，对 DSH 只暴露一个稳定 MCP server；连接/断开/刷新都在桥接内完成。

### 4.2 暴露策略：元工具 + 提升工具

**默认（P2）**：Hub 只暴露三个元工具：

| 工具 | 作用 | 关键参数 |
| --- | --- | --- |
| `ext_list` | 列出当前会话可见的扩展与工具摘要 | `kind?`, `query?`, `token` |
| `ext_describe` | 取一个扩展/工具的完整 schema 与用法 | `id` 或 `server+tool`, `token` |
| `ext_call` | 调用某个 MCP 工具 | `server`, `tool`, `arguments`, `token` |

`token` 与会话绑定：Hub 用 token 反查会话 key，再按该会话的 preset 计算允许项；不能只信模型传入的 `preset` 字符串。

**提升（P4）**：对高频、稳定、schema 简单的工具，允许在 Hub 内注册为直连工具：

```text
mcp__bridge__github__search_repos
```

提升规则：

- 每个 preset 显式声明 `extensions.promote` 名单；默认空。
- 全局提升数量上限（建议 40 个），每个 server 上限（建议 12 个），避免 schema 爆炸。
- 名称强制 `<server>__<tool>`；冲突时拒绝提升，不静默覆盖。
- 提升/取消提升时 Hub 发 `tools/list_changed`，DSH 重新拉清单；不重启 DSH。
- 直连工具仍要在 Hub 内做 preset 授权；DSH 侧看到工具不等于该 preset 可调用。

**取舍**：纯元工具实现简单、上下文稳定，但模型要把参数拼成 JSON，错参率更高；纯直连体验最好，但工具数量与 preset 可见性不可控。先元工具、再按需提升，是两者之间可运营的折中。

### 4.3 请求链路

```text
DSH session
  → MCP client (bridge)
  → Hub tool call
  → token → session key
  → session profile → preset id
  → preset.extensions (mcp allow / skill allow / promote)
  → catalog entry (enabled? health?)
  → MCP client (external server)
  → result normalize
```

拒绝原因要可读：

- `扩展未启用`
- `该预设未授权此 MCP server`
- `该工具不在预设白名单`
- `server 未连接（健康状态 error）`
- `参数不符合 schema`

### 4.4 生命周期

每个外部 MCP server 一个状态机：

```text
stopped → starting → running
                 ↘ error → starting (retry/backoff)
running → stopping → stopped
```

- **懒连接**：首次 `ext_call` / 显式 test 时启动；列表页只显示 configured。
- **单飞**：同一 server 的 start/stop/refresh 用互斥锁 + in-flight promise，避免并发拉起两个进程。
- **超时**：初始化 30s、动态启用 30s、单次调用 60s（可按 server 配置覆盖，硬上限 300s）。
- **重连**：调用失败时有限重试；连接断开后标记 error，后台指数退避，不无限刷日志。
- **刷新**：`refresh(server)` 重新 `tools/list`；上游 `tools/list_changed` 时自动刷新并通知 DSH。
- **日志**：stdio stderr 进 `state/extensions/logs/<id>.log` 环形缓冲；控制台展示最近 200 行，敏感 env 脱敏。
- **测试**：临时 client 连接 → `tools/list` → 断开，返回工具数与耗时，不污染运行态。
- **回滚**：新增 server 先测连再落盘；更新失败恢复旧配置；启动失败保留配置但标 error，不删用户数据。

### 4.5 扩展授权：全局启停

MCP 与技能没有「按会话 / 按预设」这一层授权：MCP 页的 `enabled`、技能页的 `active` 就是全局默认，Hub 只按这些状态暴露工具与技能。

- 内置平台 MCP（`mcp__<平台 id>__*`，如 `mcp__qq__*`）：始终可见，工具面由平台声明的 `actions` 与守卫收窄。
- 外部 MCP：创建时的开关决定是否启用；启用即对全部会话可见，桥接不做会话级二次授权。
- 技能：`active` 的技能进入 `core-skills` 注入清单（`name` + `description` + 路径），正文由模型按需读。
- 工具级 `deny` 由两个插件给：`qq-tool-restrict.mjs`（注册期摘除派生/集成类工具）与 `qq-approval-gate.mjs`（`tools/pre-execute` 上决定 allow / ask / deny）。

### 4.6 能力边界：权限条目 → 沙箱模式 → 守卫与闸门

桥接不自建等级表：权限轴的值就是执行体权限目录里的条目名，桥接只保存名字、只透传 `/permission <条目名>`。执行期两个插件从 `ctx.sessions.get(exec.agent.id)` 取到真实会话，再 `ctx.sandboxPolicy.resolve({session})` 取工作目录；闸门另外读 `ctx.permissionPresets.current/resolve` 判断条目声明的审批策略：

| 层 | 依据 | 决定什么 |
| --- | --- | --- |
| 沙箱（执行体） | 权限条目里的 `sandbox` | 能不能写盘、能不能起命令——**这是唯一的能力边界** |
| 守卫 `qq-tool-restrict` | 注册期名单 + 会话工作目录 | 桥接专属工具一律不出现；群聊会话路径越界拒绝（不看权限档） |
| 闸门 `qq-approval-gate` | 条目里的 `approval` 与 `sandbox` | 只在「声明 `ask` 且沙箱无边界」时代执行体发问；其余交给执行体自己的升权审批 |

规则：

- **单一询问者**：同一次调用只有一方发问。执行体有边界（`read-only` / `workspace-write`）时由它在越界前问；`danger-full-access` + `ask` 时由闸门问；`never` 谁都不问。
- **fail-closed**：拿不到 `exec.agent`、会话查不到、条目解析失败（`custom`），守卫只放行 SAFE 集、闸门直接拒。
- **不放宽上游**：闸门只在上游返回 `allow` 时介入，不把上游的 deny/ask 改成 allow。
- **审计不阻断**：拒因文案带工具名与原因，写入审计；`ask` 给中英两份 `displayReason`。

### 4.7 预设与权限变更何时生效

- **预设**：会话档案的 `agentPreset` 决定装不装桥接预设（`injected` / `agent-default`）。执行体没有热换预设的公开 API，换预设在新建或重建会话时生效；平台目录没有 `render.yml` 时恒为 `agent-default`。
- **权限**：`/permission <条目名>` 走执行体命令，控制台 `PATCH /api/sessions/<key>/profile` 与 `/panic` 同样即时下发；回读漂移由后台每 60 秒核对一次并重钉。


---

## 5. MCP 管理

### 5.1 外部 server 描述

`extensions/mcp/<id>/server.json`：

```json
{
  "schemaVersion": 1,
  "id": "github",
  "name": "GitHub MCP",
  "description": "仓库、issue、PR",
  "transport": "stdio",
  "command": "npx",
  "args": ["-y", "@modelcontextprotocol/server-github"],
  "env": { "GITHUB_TOKEN": "secret:github-token" },
  "cwd": null,
  "timeoutMs": 60000,
  "enabled": true,
  "trust": "external"
}
```

HTTP 形式：

```json
{
  "transport": "streamable_http",
  "url": "https://example.com/mcp",
  "headers": { "Authorization": "secret:example-token" }
}
```

规则：

- **启用状态由创建表单决定。** 新增时提供 `enabled` 开关；默认值可以开启（用户主动添加的扩展），也可以关闭，桥接不强制覆盖。保存后立即按该值生效，不再额外要求“二次启用”。
- **stdio 默认 allowlist，可显式放开。** 默认只允许常用运行时；高级开关 `allowArbitraryCommand` 打开后允许任意命令，但仍是 `command + args[]`，不经 shell、不允许字符串拼接；打开时显示风险提示并记审计。
- **HTTP 默认 https，可显式允许私网。** `allowPrivateNetwork` 打开后允许 localhost/局域网自建 MCP；始终拒绝云 metadata 地址与重定向到内网的跳转。
- `env` / `headers` 的值只允许 `secret:<name>` 引用；secret 存在 `state/extensions/secrets.json`（0600，控制台只显示“已配置”），不写进 catalog/日志。
- `trust` 只允许 `builtin | verified | external`；外部默认 `external`，控制台必须显示风险提示。
- **工具命名与冲突**：对外 `<server-id>__<tool>`；同名工具在 server 内拒绝；跨 server 不冲突。

### 5.2 工具发现与命名

- 连接后 `tools/list`，保存原始 `name`、`description`、`inputSchema`、`annotations`。
- 对外名称：`<server-id>__<tool-name>`；原始名保留在 `originName`。
- schema 做宽松归一化（属性级 `required: true` 提升为父级 required 数组），再做 JSON Schema 校验；畸形 schema 只影响该工具，不让整个 server 连接失败。
- 同名工具在同一 server 内拒绝；跨 server 因命名空间天然不冲突。
- 工具描述截断（列表 160 字，`ext_describe` 全文），防止提示词膨胀。

### 5.3 控制台页面

MCP 页面合并「工具参考」：

- 顶部：服务表格（名称/transport/状态/工具数/最近检查/操作）。
- 行展开：工具表（命名空间名、原始名、说明、schema 按钮、最近调用/错误）。
- 操作：新增、编辑、测试连接、启用/停用、刷新工具、看日志、删除。
- 工具参考不再是独立静态页；每个工具的完整说明与 schema 在这一页展开，由真实 catalog 提供。
- 预设授权不在此页做「每工具全局开关」；工具可见性统一去预设编辑器配置，避免两套开关。

---

## 6. 技能管理

### 6.1 数据与发现

- **唯一来源**：`extensions/skills/<id>/SKILL.md`，这是桥接管理的技能库；frontmatter 至少 `name`、`description`，可选 `version`、`tags`。桥接不扫任何其它目录，技能清单（`src/skills/index.mjs`）只认技能库给的 provider 数据。
- **将来扩展**：由插件注册的技能从同一条 provider 进来，`source` 标成 `plugin`；「来源」列就是为此保留的。展示名只在 `src/skills/index.mjs` 的 `SKILL_SOURCES` 登记表里定义，列表接口把 `sourceLabel` 与整张 `sources` 表一起下发，控制台不再维护第二份。
- **同名**：技能库内 id 唯一，重复 id 只认先出现的那条，不静默覆盖。
- 内容只读：页面不提供编辑入口（用户拍板），正文一律通过文件修改；`PATCH` 带 `content` 时写回技能库里的 `SKILL.md`。

### 6.2 启用与注入

- 单技能开关：`PATCH /api/extensions/skills/:id { active }`，状态记在 `state/extensions/skills-state.json` 的 `active` 表；技能库里的技能都可删除。
- 注入内容：只注入启用中技能的 `name + description + 路径`，正文由模型按需读（渐进披露）。
- 注入块 `core-skills`，数据源是技能索引的可见条目；行数/字数上限沿用现有配置。
- 技能内声明的脚本/工具在当前阶段**不执行**；那是插件或 MCP 的职责。以后 `skill` 工具单独讨论。

### 6.3 管理操作

- 从仓库安装：`POST /api/extensions/skills/discover` 先列出仓库里的技能，`POST /api/extensions/skills/install` 再拉选中的那几个。地址支持 `owner/repo`、`https://github.com|gitee.com/owner/repo`、`…/tree/<ref>/<子目录>` 与 `git@` 形式；发现顺序对齐 `npx skills add`（仓库根 `SKILL.md` → `skills/<name>/SKILL.md` → `dist/skills/<name>/SKILL.md`）。
- 抓取边界：只读 `api.github.com`、`raw.githubusercontent.com`、`gitee.com`，只走 https、不跟随重定向、15 秒超时；单文件 ≤1MB、单个技能 ≤25MB / ≤1000 文件、拒绝 `..` 路径；内容必须过 `validateSkillText` 才落盘，先写临时目录再整体 rename。
- 来源记录：`state/extensions/skill-sources.json` 记 `{ host, owner, repo, ref, dir, blob, sha, installedAt }`；列表里显示 `owner/repo@短 sha`。
- 检查更新：`POST /api/extensions/skills/check-updates` 按记录重新读仓库树、比对 `SKILL.md` 的 blob；有更新时行内出现「更新」，`POST /api/extensions/skills/:id/update` 覆盖安装（旧版本先备份到 `state/extensions/skill-backups/`）。
- 添加技能：控制台里「添加技能」就是安装入口（打开仓库地址弹窗），不再有手写 `SKILL.md` 的表单；内部技能直接改磁盘上的 `extensions/skills/<id>/SKILL.md`。
- 查看：弹窗里给属性表（名称 / ID / 来源 / 状态 / 说明 / 路径 / 大小 / 更新时间）+ 完整 `SKILL.md` 正文。
- 启停：任何来源都可以；删除：只允许内部来源。
- 控制台不提供「运行技能」按钮；技能是提示词资产，不是进程。

---

## 7. 插件与插件市场

### 7.1 现有插件内核的补齐

现有 `plugin.json` 已有 `id/name/version/main/apiVersion/permissions/hooks`；补齐：

```json
{
  "configSchema": { "type": "object", "properties": {} },
  "ui": { "views": [] },
  "market": { "license": "MIT", "homepage": "..." }
}
```

- `configSchema` 驱动控制台通用表单，存 `config.json` 的 `plugins.plugins.<id>.config`。
- `permissions` 继续由内核校验；市场页必须展示权限，不把「能装」等同于「可信」。
- 插件仍与桥接同进程（既定设计）；市场只解决分发，不引入沙箱承诺。

### 7.2 市场：三种 source，不建中心服务器

AstrBot 的实际实现不是逐仓库扫 GitHub：它用「社区索引 JSON + md5 缓存」，安装时才按 GitHub repo 读 metadata。桥接可以做得更灵活，但要区分三种来源：

| source | 作用 | 说明 |
| --- | --- | --- |
| `registry` | 社区/自建索引 JSON | 兼容 AstrBot 的条目形状（`owner/repo`、`download_url`、`marketplace_name`），支持 md5/ETag 缓存；全失败回落缓存 |
| `github` | 扫描 GitHub 目标仓库 | 用户配置 owner/repo 列表，或使用 GitHub Search API；只读 raw `plugin.json` 预检，不整仓克隆 |
| `local` | 本地目录 / zip | 开发与内网分发；仍走 staging 校验 |

**市场不承担信任**：索引只提供候选，安装前必须 preview（manifest、权限、大小、版本、来源 URL），由用户确认。

### 7.3 安装 / 更新 / 回滚

```text
resolve source → preview manifest → staging download
→ validate id/version/permissions/size → backup current
→ atomic replace → load → smoke check
→ commit; failure → restore backup
```

- 只允许覆盖同名 id；`builtin` 禁止覆盖/卸载。
- 更新记录 `source + ref + sha256`；支持固定 tag/SHA，不默认追 main。
- 安装失败不留下半目录；回滚失败保留备份并明确报错。
- 市场扫描结果缓存（ETag/md5 + TTL），避免 GitHub rate limit；刷新按钮显式失效。

### 7.4 市场 UI

- 列表：名称、作者、版本、权限摘要、来源、更新时间、信任级别。
- 详情：README、manifest、权限、版本、安装源、校验和。
- 操作：预览、安装、更新、卸载；内置项只读。
- 不做「一键安装全部」；不做自动更新默认开启。

---

## 8. DSH 预设

### 8.1 权威源与生成链

```text
profiles/agent-platforms/dsh/render.yml   # 权威源：preset + 行表 + compaction + persona.header
  → profiles/agent-platforms/dsh/render.yml       # 该平台的渲染规则：效果 → 行模板、展示名、行序、compaction
  → profiles/agent-platforms/dsh/adapters/render.mjs（renderPresetRows，构建与运行期共用）
  → profiles/agent-platforms/dsh/adapters/build.mjs（planArtifacts，调度器 scripts/build-artifacts.mjs）
  → artifacts/dsh/qq-agent-presets/presets/<id>.patch.yml
  → profiles/agent-platforms/dsh/adapters/install.mjs（scripts/install-agent-platform.mjs）安装到 DSH profile
```

预设编辑器只写意图段，再走渲染、生成、安装；不直接改生成物，否则下次 build 会覆盖。

> 预设编辑器已不存在：平台详情只保留只读「动作」分区（数据源 `GET /api/actions`）与「声明的动作能力」表（数据源 `platform.yml` 的 `actions` 段），扩展启停在 MCP / 技能页。下表 §8.2 / §8.5 是评审时的编辑器设想。

### 8.2 结构化视图 + YAML 高级编辑

结构化字段（评审时设想）：

- 基本信息：id、名称、说明、是否默认。
- 提示词：正文、变量、长度预算。
- 能力：允许的工具清单、禁用的工具清单、MCP 激活项、提升工具名单。
- compaction：是否启用、阈值、是否允许 `compress`（默认允许）。
- 扩展：允许的 MCP server、技能白名单。

高级编辑：直接编辑 YAML 文本；保存前：

1. YAML parse + 结构校验；
2. 必填 group/plugin 校验；
3. 能力声明校验：默认 `safe` 模板不含危险工具；`workspace` / `operator` / `custom` 可以显式声明危险工具；声明了危险工具的 preset 在保存、绑定会话、首次生效时显示警告，但允许保存；未在 catalog 中声明的工具拒绝，防止拼写绕过；
4. 显示 diff；写前备份；失败恢复。

**注释保留**：默认打开 YAML 原文（注释/空行原样保留）；结构化保存会按标准格式重写，可能丢注释，保存前明确提示并建议先备份。当前不做 CST 级保注释编辑；需要绝对保注释时用 YAML 视图。

### 8.3 工具声明与 `compress`

`qq-tool-restrict.mjs` 从“硬编码白名单”调整为“按 preset 声明执行”：

- `SAFE_EXACT`：模型侧无害工具，当前 `ask_user_question`、`todo_write`；**加入 `compress`**。
- `TOOL_CATALOG`：已知工具及风险分级（safe / workspace / operator），用于校验 preset 声明、生成 UI 勾选项；不在 catalog 中的工具拒绝，避免拼写/注入绕过。
- `SAFE_PREFIXES`：桥接 MCP 命名空间（`mcp__bridge__`、`mcp__<平台 id>__`，如 `mcp__qq__`）。
- 默认 `safe` preset 不含 `read/write/edit/pwsh/bash/glob/grep/subagent/...`；`workspace` / `operator` / `custom` preset 可以显式声明这些工具，guard 按声明放行，并在保存/绑定/首次生效时警告。
- 不做“永久 deny 列表”；只保留“未声明即拒绝”。这样开发者可以把完整 DSH 能力接入群，同时不会因为拼写错误把未知工具带进来。

P0 验收：`compress` 可被调用；`test-preset-local-tools.mjs` 把 `compress` 纳入「真实工具名」对账；默认 `safe` preset 仍不含本地执行工具；自定义 operator preset 可正常声明。

### 8.4 预设变更何时生效

- 新会话 / 重建会话：读取新 preset。
- 已开始过第一轮的会话：DSH 的 `agentPresets.select()` 会抛 `agent-preset/locked`，没有 rebind；只能显式新建/重建会话（上下文会丢，必须二次确认）。
- 尚未开始第一轮的会话：允许选择/切换 preset，这是 DSH 支持的窗口。
- 因此命令语义是：
  - `/preset <id>`：未开始会话直接切换；已开始会话提示“DSH 已锁定，需要重开会话”，确认后按新 preset 新建会话，取消不动作。
  - `/arm ...`：只改桥接 Hub 授权，不碰 preset，重启自动解除；不能补出原生工具。
- 目标是不重启 DSH；如果 DSH 版本要求 reload 才能读 preset，必须在文档与 UI 明说，不能假装热更新。


### 8.5 预设编辑器与扩展授权的关系

- MCP / 技能页只负责「有什么、是否健康」；「哪个 preset 能用」在 preset 编辑器里配置。
- 预设页显示每个扩展的授权状态（服务器级、工具级、技能级），不重复做全局开关。
- 保存 preset 时校验引用的 MCP/技能 id 仍存在；不存在只警告，不自动删除授权。

---

## 9. 控制台信息架构

```text
扩展
  插件          现有页面 + 配置/市场/日志
  MCP 与工具    服务表格 + 工具展开 + 测试/日志
  技能          列表 + 编辑/导入 + 启用
  预设          列表 + 结构化编辑 + YAML 高级编辑
```

- 「工具参考」不再单独占一级导航，合并到「MCP 与工具」。
- 「管理行为」保留命令/工具只读视图，但只列 DSH 侧命令与 Agent 工具，不再重复 MCP 工具清单。
- 页面内部用现有卡片/表格/表单组件；不新增一套扩展专属主题，不为黑白名单式开关另造 tab。
- 状态展示：`配置已保存` 与 `运行态已生效` 分开显示；错误显示可操作原因。

---

## 10. API 草案

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/api/extensions` | catalog 列表，支持 `kind/q/health` |
| GET | `/api/extensions/:id` | 条目详情（含 schema，敏感值脱敏） |
| POST | `/api/extensions/mcp` | 新增外部 MCP（preview/confirm） |
| PATCH | `/api/extensions/mcp/:id` | 修改配置/启停 |
| DELETE | `/api/extensions/mcp/:id` | 删除（先停连接） |
| POST | `/api/extensions/mcp/:id/test` | 临时连接测试 |
| POST | `/api/extensions/mcp/:id/refresh` | 重新发现工具 |
| GET | `/api/extensions/mcp/:id/logs` | stderr 环形日志 |
| POST | `/api/extensions/skills/discover` | 按仓库地址发现技能（不落盘） |
| POST | `/api/extensions/skills/install` | 从仓库安装选中的技能 |
| POST | `/api/extensions/skills/check-updates` | 比对已装技能的来源 sha |
| POST | `/api/extensions/skills/:id/update` | 更新单个从仓库安装的技能 |
| GET | `/api/extensions/skills/:id` | 技能详情（正文 + 文件信息） |
| PATCH | `/api/extensions/skills/:id` | 启停或改正文（技能库内统一可写） |
| DELETE | `/api/extensions/skills/:id` | 删除技能 |
| GET | `/api/extensions/presets` | 预设列表/结构 |
| PATCH | `/api/extensions/presets/:id` | 结构化保存 |
| PUT | `/api/extensions/presets/:id/yaml` | YAML 高级保存（校验 + diff） |
| POST | `/api/extensions/presets/:id/apply` | 生成/安装/回读 |
| POST | `/api/extensions/presets/:id/rollback` | 回滚上一版 |
| GET | `/api/extensions/market/sources` | 市场源 |
| POST | `/api/extensions/market/search` | 搜索（服务端聚合/去重） |
| POST | `/api/extensions/market/install` | 预览/安装 |

权限：

- 控制台 token：全部管理端点。
- agent token：只能经 Hub 的 `ext_list/ext_describe/ext_call`，不能调用管理 API。
- 所有写操作 JSON + 同源校验；审计记录 actor、目标 id、动作、结果。

---

## 11. 安全与审计

1. **外部 MCP 的启用状态由创建者决定**；新增要 preview（命令、URL、env 键、工具数），保存时按表单里的 `enabled` 生效，不强制默认关闭。
2. **stdio 默认 allowlist，可显式放开**：高级 `allowArbitraryCommand` 打开后允许任意命令；始终禁止 shell 字符串拼接、`-c/-e` 之类的内联执行与 host 网络。
3. **HTTP SSRF**：默认只允许 https；`allowPrivateNetwork` 打开后可访问 localhost/局域网；始终拒绝云 metadata 与重定向到内网。
4. **秘密**：`secret:` 引用，日志/API 永不回显；导出配置时只导出引用。
5. **插件供应链**：市场安装必须展示 permissions；内置/社区/本地三级 trust；同进程插件仍是高风险，不承诺沙箱。
6. **预设能力**：默认 `safe` 模板保守；`workspace` / `operator` / `custom` 由开发者显式选择；高权限接入群、绑定会话、首次生效时显示警告并审计；临时 `arm` 重启解除，长期权限靠建会话时选 preset。
7. **审计**：扩展安装/更新/删除、MCP 连接/工具调用失败、预设保存/应用、市场安装都写 `state/admin/audit.json`（或现有审计通道）。
8. **资源限制**：工具 schema 大小、返回内容大小、日志行数、并发连接数、总提升工具数都有硬上限。

---

## 12. 分期与验收

### P0 `compress` 白名单修复（最小、立即）

- 改 `qq-tool-restrict.mjs`：`SAFE_EXACT` 加 `compress`。
- 测试：`test-preset-local-tools.mjs` 对账；真实 QQ 群会话触发一次自动压缩。
- 验收：不再出现「工具 compress 不在白名单」；默认 `safe` preset 仍不含本地执行工具；自定义高权限 preset 不受影响。

### P1 Catalog + MCP 页合并工具参考

- 状态：**已完成（2026-11-09）**。实现与偏差见 `EXTENSION_PLATFORM_DEVIATIONS.md` E4–E6。
- 新增 `src/extensions/catalog.mjs`；`GET /api/extensions` v2 返回真实 MCP/技能条目（只读）。
- MCP 页显示 3 个内置 server 的真实工具数（运行时 `tools/list`，5 分钟缓存）；工具参考合并进同一页，旧 `#reference` 重定向到 `#mcp`。
- 验收：页面工具数与 MCP `tools/list` 一致（实测 51 个：1/2/48）；无假开关；static 全过、UI 29/29、audit 98/98。

### P2 Hub + 外部 MCP + 预设授权

- `src/extensions/hub` MCP server（`ext_list/ext_describe/ext_call`）；bridge 配置一个稳定 `mcp-bridge`。
- 外部 MCP CRUD/测试/刷新/日志；连接态/工具清单/错误可视化。
- 预设的 MCP allowlist 与工具级 allow/deny；Hub 执行期校验。
- 验收：新增外部 server 不需要重启 DSH；未授权 preset 调用被拒；断线/超时/日志可见；`compress` 正常。

**2026-11-09 状态：P2 已实现、验收并提交（`de95c4a`）。** 新增 `src/mcp-bridge-ext.js`（`ext_list/ext_describe/ext_call`）、`src/extensions/{mcp-store,secrets,mcp-runtime,hub,hub-token}.mjs`；bridge 接 4 条管理 API、Hub 内部 API 与 `state/extensions/hub-token`；MCP 页支持外部 MCP 新增/编辑/测试/刷新/日志/删除；外部 MCP 与技能的启用是全局开关（MCP 页 `enabled` / 技能页 `active`），不再按预设目录给 `extensions.yml`。真机已验证外部 `test-ext` 的 CRUD/测试/日志，以及 Hub `list/describe/call` 与 401/403。2026-11-09 后续把 MCP 页重构为统一表格/四段弹窗：来源与状态用 `.pill`、失败提示进工具栏、工具栏筛选/刷新、操作列最多编辑/测试/删除、配置按连接方式自动套模板、footer 测试连接，并新增 `POST /api/extensions/mcp/test` 草稿测试（不落盘）；无 body DELETE 走通用 CSRF 例外。范围边界见 ](../_internal/EXTENSION_PLATFORM_DEVIATIONS.md) E7–E12（内置 MCP/插件工具暂不提升、tools/list_changed 先显式 refresh、ext_list 不自动连接、Hub 本身需一次 DSH 重启、外部 MCP 安全默认值、草稿测试 API 与无 body DELETE）。

### P3 技能 / 插件配置 / 预设编辑器

- 技能导入/编辑/启停/删除 + preset 技能白名单 + `core-skills` 数据源切换；Hub 的 `ext_describe` 支持读技能正文。
- 插件 `configSchema` 通用表单 + 日志/测试。
- 预设只读展示 + 工具面只读卡；扩展启停是全局的（MCP `enabled` / 技能 `active`）；`compress` 归入 compaction 区块。
- 验收：改预设不手工 build；保存失败可回滚；危险工具必须显式声明并给出警告；未知工具被拒绝。

**2026-11-09 状态：P3 技能管理与插件 configSchema 子批已实现并验收。**（现行口径见 §6：技能内容只读，来源只有技能库内部，以及将来由插件注册的 `plugin`。）技能：内部技能存 `extensions/skills/<id>/SKILL.md`，状态 `state/extensions/skills-state.json`，备份 `state/extensions/skill-backups/`；支持新增、从仓库安装、启停、删除，只读来源（DSH_HOME、额外目录）只能查看正文。当时另有 ZIP 导入（已由仓库安装取代）。`GET/POST /api/extensions/skills`、`POST /api/extensions/skills/import`、`GET/PATCH/DELETE /api/extensions/skills/<id>`；Hub `ext_describe` 支持 `skill` 读正文；`core-skills` 注入按技能页的 `active` 过滤（全局默认，不再按预设）。插件：`plugin.json` 可选 `configSchema`（受支持的 JSON Schema 子集），`PATCH /api/plugins/<id>/config` 写 `config.json` 的 `plugins` 段并重载，`POST /api/plugins/<id>/test` 只校验；插件详情用 schema 动态表单 + 测试/日志，无 schema 显示原始 config。验收：`test-skill-store` 3/3、`test-plugin-config-schema` 4/4、技能/catalog/hub 相关 14/14、插件内核/清单 21/21、static 全过、UI 31/31、audit 101/101；真机 API 往返、ZIP 导入、启停/删除、Hub 技能正文、插件 config PATCH/test 与详情表单均通过。偏差见 E13/E14。预设编辑器随后完成：`src/presets/store.mjs` 以 `profiles/agent-platforms/dsh/agents/<id>/` 为源，提供元数据/扩展授权/YAML 读取写入、备份与 apply/rollback；`/api/extensions/presets` 系列 API；控制台新增预设页（列表 + 内联三段编辑器），保存前校验 YAML，应用执行 build + setup-dsh，失败回滚。`test-preset-store` 5/5、static 全过、UI 32/32、audit 102/102，真机 GET/PUT/validate/apply/rollback 均通过；共用 guard 无法按 preset 放行原生工具，见 E15。

### P4 市场与 GitHub source

- `market/` source adapter：registry（AstrBot 兼容）、github（owner/repo 列表或 Search）、local。
- 预览/安装/更新/回滚；缓存与 rate limit；信任级别与权限展示。
- 验收：从 GitHub 安装一个测试插件；失败回滚；内置插件不可覆盖；市场搜索不阻塞页面。

### P5 提升工具 / `skill` 工具 / 会话覆盖

- 高频工具提升为直连（命名空间 + 上限 + list_changed）。
- 原生 `skill` 工具（若 DSH 侧提供稳定契约，复用 P3 的技能正文读取）；会话级扩展覆盖。
- 验收：提升不导致 schema 爆炸；未授权 preset 仍无法调用；技能正文按需读取。

---

## 13. AstrBot 对照

| 维度 | AstrBot 实际做法 | 桥接采用/不采用 |
| --- | --- | --- |
| 插件元数据 | `metadata.yaml` + `_conf_schema.json`；`author/name` 作 id | 采用 manifest + configSchema；id 用稳定 slug，不用显示名 |
| 插件市场 | 社区索引 JSON + md5 缓存；安装时才读 GitHub raw；分类接口为空、搜索在前端 | 采用 index/cache/preview；补服务端搜索、分类、权限；不建中心市场服务器 |
| 安装回滚 | staging + 全量备份 + 失败恢复 | 采用；补更新失败回滚与固定 ref |
| 技能 | `SKILL.md` frontmatter；全局 active；人格白名单；渐进披露 | 采用渐进披露与 frontmatter；桥接增加 preset 级授权 |
| MCP 暴露 | 每工具直接注册，无 server 前缀、无 list_changed；同名静默覆盖 | **不采用**；Hub 元工具 + 命名空间 + 显式 refresh/list_changed |
| MCP 粒度 | server 级 + 全局 tool 开关 + persona | 桥接做 preset 级 MCP/工具授权；不复制全局-only |
| MCP 安全 | stdio allowlist、禁 eval、HTTP/SSE；无独立审计 | 采用 allowlist/SSRF/超时；补审计与 secret 引用 |
| 预设 | `abconf_*.json` + UMO 路由，插入序无优先级 | 不复制；桥接用单预设 + 会话级 `agentPreset` 开关 + 权限条目 |
| 会话插件 | enabled/disabled，disabled 优先 | 可借鉴；桥接 P5 再做会话覆盖 |
| 目录 | 多存储碎片化，无统一 extensions | **不采用**；统一 catalog + `extensions/` 数据目录 |

### 13.1 关于「扫描 GitHub 市场」

AstrBot 的现状是「索引 JSON + GitHub 安装源」，不是逐仓库扫描。桥接若要做「类似扫描 GitHub 目标仓库」：

- 作为 `github` source adapter：用户配置 owner/repo 清单或关键词，桥接用 GitHub API/raw 读取 `plugin.json` 做预检；
- 结果进入同一个 catalog，不另建一套市场模型；
- 不默认全 GitHub 搜索（噪声、rate limit、供应链风险）；至少要求 owner/repo 或明确关键词；
- 安装仍走 preview + staging + 回滚。

---

## 14. 风险与待拍板

### 14.1 风险

1. **工具 schema 膨胀**：元工具减少数量，但错参率上升；提升工具要限量。
2. **外部 MCP 不可信**：可能返回恶意内容、超时、崩溃；必须隔离进程、限流、日志；默认不自动信任，但启用与授权由创建者决定。
3. **插件同进程**：市场插件仍可访问桥接内存与文件；不承诺沙箱，只做权限展示与审计。
4. **预设 YAML 复杂**：直接编辑可能破坏 group/插件结构；必须 schema + 能力声明 + 备份。
5. **DSH 版本差异**：`tools/list_changed`、preset 加载时机、工具名会随版本变；用契约测试锁住。
6. **GitHub rate limit / 供应链**：缓存、固定 ref、校验和、人工确认。

### 14.2 待拍板 / 已确认

已确认：

1. Hub 暴露：接受「P2 先元工具，P4 再提升高频工具」。
2. 市场来源：先做 registry 兼容，再做 GitHub owner/repo 扫描，不默认全 GitHub 搜索。
3. 高权限：默认预设安全，但开发者可定义/选择 `workspace`、`operator` 甚至绑定到群；临时 `arm` 只扩 Hub 工具、重启解除；长期高权限靠建会话时的 preset；警告 + 审计，最终决定权在开发者。
4. 外部 MCP：启用状态由创建时的开关决定，不强制默认关闭。
5. `/preset`：未开始会话可直接切换；已开始会话提示“需重开会话”，确认后按新 preset 新建会话，取消不动作；不静默重置。

仍需确认：

5. `stdio` 的高级放开：`allowArbitraryCommand` 是否默认出现在创建表单（默认关，但可见）？还是折叠到“高级”里，避免误用？
6. 预设编辑：接受「YAML 原文默认、结构化保存会重写并警告」；还是要求结构化保存也必须保留注释（需要 CST，成本更高）？
7. 技能：接受「`core-skills` 发现 + `ext_describe` 按需读正文」的混合方案；还是要在 P3 就接原生 `skill` 工具？

---

## 15. 变更记录

> 实施过程中与本文档不一致的临时改动、分期调整、验收缺口，登记在 ](../_internal/EXTENSION_PLATFORM_DEVIATIONS.md)；阶段收尾必须回写本文档或明确不做。

- 2026-11-08：初稿。基于当前控制台只读页、`qq-tool-restrict.mjs` 的 `compress` 事故、AstrBot 插件/MCP/技能/预设调研；提出桥接聚合、统一 catalog、元工具 + 提升工具、预设 YAML 与 GitHub source adapter。
- 2026-11-08：按评审意见修订。能力模型从「永久 deny」改为「默认安全集 + 高权限显式解锁」，允许高权限预设绑定群；`arm` 后续收敛为进程内临时授权，重启解除；外部 MCP 启用状态由创建者决定；`stdio` 增加 `allowArbitraryCommand`、HTTP 增加 `allowPrivateNetwork`；预设编辑明确 YAML 原文优先、结构化保存会重写并警告；技能改为 `core-skills` 发现 + `ext_describe` 按需读正文。
- 2026-11-08：补「内置/外置」统一规则（§3.5）与 `arm`/预设切换边界（§4.7、§8.4）。依据 DSH `agentPresets.select()` 的实现，已开始过第一轮的会话会返回 `agent-preset/locked`，没有 rebind；`arm` 只做 Hub 层授权，不承诺给已运行会话补原生工具。
- 2026-11-08：按最新决策收敛：`arm` 仅本次进程有效、重启自动解除；`/preset` 未开始会话直接切，已开始的提示需重开会话，确认后按新 preset 新建会话；内置可启停/配置/测试，但不可删除/改名/覆盖/卸载/单独更新。
- 2026-11-08：P0 启动。`compress` 加入 `qq-tool-restrict.mjs` 的 `SAFE_EXACT` 并补回归断言；偏差台账见 ](../_internal/EXTENSION_PLATFORM_DEVIATIONS.md)。
- 2026-11-09：P3 技能、插件 configSchema、预设编辑器三子批完成。技能/插件配置见 `STATUS` 6.9/6.10；预设编辑器以 `profiles/agent-platforms/dsh/agents/` 为源，提供元数据/扩展授权/YAML 编辑、校验、备份、apply/rollback，控制台新增预设页；偏差 E13–E15。P0 `compress` 仍 Partial，P4/P5 未动工。

