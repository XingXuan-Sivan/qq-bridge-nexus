# 桥接插件内核（PLUGIN_KERNEL）

> 状态：目标设计（0.1.0 基线）· 实施阶段 P1
> 本文是插件机制的**唯一生效设计**。代码实现与本文不一致时，以本文为准并修正代码；新增能力先改本文再写代码。

---

## 0. 三个目录，三种东西，不要混

| 路径 | 是什么 | 由谁加载 | 例子 |
| --- | --- | --- | --- |
| `artifacts/dsh/` | **给 DSH 加载的 npm bundle**（预设行 + 守卫脚本） | DSH profile 的 `bundles` + `link:` | `qq-agent-presets` |
| `plugins/` | **桥接运行时插件**：本内核加载，进程内运行，只能通过 host-api 触碰桥接 | 桥接（`src/plugins/kernel.mjs`） | `soulkit-persona` |
| `src/plugins/` | 内核自身（发现、校验、钩子、权限、审计） | 桥接 | —— |

命名边界的原因：`plugins/` 是产品语义上的词，用户会以为「桥接的插件」在这里。重构前它装的是两个 DSH bundle，认知成本高；现在 bundle 归 `artifacts/dsh/`，`plugins/` 留给本内核。

---

## 1. 为什么需要（接缝）

重构前的桥接把「入站 → 组 prompt → 调 DSH → 发 QQ」写在 `src/bridge.js` 一条主链上。要加一类横切能力（人格来源、消息过滤、发送后处理），只有两条路：

- 直接改 `bridge.js` 的对应位置 —— 每加一个能力就改一次主链，互相耦合；
- 或者在内核里定义**少量稳定钩子**，能力做成插件挂上去。

选后者。内核只承诺四个接缝，已全部收敛成单点：

| 钩子 | 挂载点 | 说明 |
| --- | --- | --- |
| `onInbound` | `handleIncoming()`（`src/bridge.js:12694`）入口 | 私聊/群聊/断线补收都经过这里；默认只观察，`filters.inbound=true` 且插件有 `inbound:filter` 时可丢/改 |
| `onReplyDecorate` | `auditAndSend()` → `sendToQQ()` 的逐段发送前（`src/bridge.js:9099`） | 只对模型回复；可改写或取消某一段，失败一律回落原文 |
| `onAfterSend` | `sendToQQ()`（`src/bridge.js:8832`）成功发出之后 | 观察发送结果 |
| `onShutdown` | 进程退出前 | 释放资源 |

人格是一个**服务**而不是钩子：`currentRoleHintV2()`（`src/bridge.js:11318`）与 `buildWakePromptV2Core()`（`src/bridge.js:12058`）需要「这个会话用哪张卡」，内核提供 provider 注册表，桥接优先问 provider，没有才回落 `roles/*.md`。

---

## 2. 目录与文件

```
plugins/
  soulkit-persona/
    plugin.json          # 清单（唯一权威描述）
    index.mjs            # 入口：export function activate(ctx)
    README.md            # 可选，给使用者看
  soulkit-memory/        # 记忆 provider（memory:provide，见 docs/spec/MEMORY_SUBSYSTEM.md）
    plugin.json
    index.mjs
    README.md
src/plugins/
  kernel.mjs             # 发现、加载、钩子分发、人格注册表
  manifest.mjs           # 清单校验（纯函数，可单测）
  config.mjs             # plugins.json 读取、默认值、校验
  audit.mjs              # 审计落盘 + 轮转
  host-api.mjs           # 每个插件的 ctx 构造（权限在这里收口）
plugins.json             # 插件配置（独立文件，与 config.json 并列）
```

约定：

- 目录名必须等于清单里的 `id`（小写字母、数字、`-`，2–40 字符）。
- `main` 必须在插件目录内，禁止 `..` 与绝对路径。
- 一个插件一个入口；不允许插件目录里再嵌套插件。

---

## 3. 清单 `plugin.json`

```json
{
  "id": "soulkit-persona",
  "name": "soulkit 人格适配器",
  "version": "0.1.0",
  "description": "从 soulkit 取人格卡，替换 roles/*.md 作为人格来源",
  "main": "index.mjs",
  "apiVersion": 1,
  "permissions": ["persona:provide", "net:http"],
  "hooks": ["onInbound", "onReplyDecorate"]
}
```

| 字段 | 必填 | 约束 |
| --- | --- | --- |
| `id` | 是 | `^[a-z][a-z0-9-]{1,39}$`，且等于目录名 |
| `name` | 是 | 1–60 字符 |
| `version` | 是 | `x.y.z` |
| `main` | 是 | 相对路径，不得越出插件目录 |
| `apiVersion` | 是 | 当前只接受 `1` |
| `permissions` | 是 | 数组，元素必须在权限表内（见 §8） |
| `hooks` | 否 | 声明会注册的钩子；未声明的钩子在注册时报错 |
| `description` | 否 | ≤ 200 字符 |

校验失败：该插件**不加载**，`/api/plugins` 显示 `invalid` 与原因，启动日志一行告警；不影响其它插件与桥接主链。

---

## 4. 配置文件 `plugins.json`

独立文件，和 `config.json` 并列。不存在时用默认值（内核启用、只加载内置目录，不报错）。

```json
{
  "enabled": true,
  "dir": "plugins",
  "watch": false,
  "limits": {
    "hookTimeoutMs": 2000,
    "maxPlugins": 32,
    "maxPromptAppendChars": 4000
  },
  "audit": { "enabled": true, "maxBytes": 5242880, "keep": 3 },
  "install": { "enabled": true, "maxBytes": 5242880 },
  "filters": { "inbound": false },
  "persona": {
    "provider": "soulkit",
    "cache": { "ttlMs": 300000, "minRefreshGapMs": 30000, "staleMaxMs": 86400000 }
  },
  "plugins": {
    "soulkit-persona": {
      "enabled": true,
      "config": { "baseUrl": "http://127.0.0.1:3110", "timeoutMs": 1200 }
    }
  }
}
```

规则：

- `enabled: false` 时内核不加载任何插件（配置仍校验，便于先备好再开）。
- `plugins.<id>.enabled: false` 只停这一个；`config` 原样交给插件，内核不解释字段。
- `persona.provider`：只启用这一个 provider（多个插件都声明 `persona:provide` 时其余被忽略）；`null`/缺省 = 第一个注册成功的生效。
- `persona.cache` 是**内核**的缓存策略，不是 provider 的字段：`ttlMs` 多久算新鲜、`minRefreshGapMs` 两次尝试的最小间隔、`staleMaxMs` 旧卡最多用多久（超过就回落本地卡）。
- `install.enabled: false` 时 `POST /api/plugins/install` 一律拒绝；`install.maxBytes` 同时限制上传包与解压后总量（默认 5MB，1MB–50MB）。
- `filters.inbound: false`（默认）时 `onInbound` 只观察，任何返回值都被忽略；打开后只有声明 `inbound:filter` 的插件能丢消息或改文字（见 §6.1）。
- 未知 `id` 只告警，不阻断启动（插件可能还没装）。
- 所有数值有上限（`hookTimeoutMs` ≤ 10000、`maxPlugins` ≤ 128、`maxBytes` ≥ 64KB），越界取默认并告警。
- 插件代码**不得**读写 `plugins.json`；需要持久化的东西走 `ctx.state`。

---

## 5. 生命周期

```
读取 plugins.json
  → 扫描 plugins/<id>/plugin.json（按 id 排序，稳定）
  → 校验清单 + 权限 + main 存在
  → import(main)            // 每次加载带 ?v=<mtime>，绕过 ESM 缓存
  → activate(ctx)  // 返回 { hooks?, dispose? }
  → 注册钩子（只允许清单声明的）+ 注册 persona provider
  → 运行中：钩子分发（每个钩子独立超时 + try/catch）
  → 退出：onShutdown 钩子 → dispose()（超时 2s）
```

- `activate` 抛错 → 该插件 `failed`，记审计，不重试（重启桥接或手动重载再试），不影响其它插件。
- 钩子抛错/超时 → 记审计 + 日志一行；该次调用视为无返回，**主链继续**。
- 插件之间不共享状态；相同钩子按清单 id 字典序执行，前一个的返回值不传给后一个（避免隐式耦合）。

### 5.1 运行期管理（P2a）

| 动作 | 接口 | 语义 |
| --- | --- | --- |
| 停用 | `POST /api/plugins/:id/disable` | 拆掉钩子、注销 provider、调 `dispose()`；进程内生效，**不写 `plugins.json`** |
| 启用 | `POST /api/plugins/:id/enable` | 从磁盘重新加载并激活；同样只改进程内状态 |
| 重载 | `POST /api/plugins/:id/reload` | 先构建新实例（钩子与 provider 暂存），成功后才拆旧实例并提交 |
| 全部重载 | `POST /api/plugins/reload` | 按 id 顺序逐个重载，单个失败不影响其它 |

- 重载失败时**旧实例继续运行**，错误记在 `status().plugins[].error` 与审计 `reload-failed`；不会出现「重载一半、插件没了」。
- 新实例的钩子与 provider 在 `activate` 成功前不进入全局索引，因此失败的新实例不会顶掉正在工作的旧 provider。
- 管理动作串行执行（内核内部一把锁），避免并发 reload 把钩子索引写乱。
- 「启用/停用」重启后回到 `plugins.json` 的决定；要永久生效请改配置（P2c 会做文件监听）。
- 停用/重载时正在执行的钩子可能仍在飞：分发前对状态做了快照并检查 `active`，被停用的插件不会再被新调用。

### 5.2 安装与卸载（P2b）

| 动作 | 接口 | 语义 |
| --- | --- | --- |
| 从目录安装 | `POST /api/plugins/install` + `{ "path": "D:\\dev\\my-plugin" }` | 复制到 `plugins/.staging-*/plugin`，校验清单后原子改名到 `plugins/<id>` |
| 从 zip 安装 | `POST /api/plugins/install` + `Content-Type: application/zip`（body 为原始字节） | 解压到暂存，要求**恰好一个**含 `plugin.json` 的根，再走同一套校验 |
| 卸载 | `DELETE /api/plugins/:id` | 先把目录移到 `state/_trash/plugins-<id>-<时间戳>/`，再 dispose 并从索引移除；不硬删 |

- 安装成功即激活（走 `buildInstance`）；激活失败会把刚放进 `plugins/` 的目录移进 `_trash` 回滚，不留半装状态。
- 清单不合法、id 非法、目标已存在 → 拒绝，且暂存目录在 `finally` 里清掉。
- 拒绝：绝对路径、`..` 段、符号链接（源目录与解压产物都查）、zip 路径穿越、超过 `install.maxBytes`、非 deflate/store 的压缩方法、加密/分卷/zip64。
- 安装**就是执行代码**：接口只对控制台令牌（owner）开放，每次 install/uninstall 都写审计；不做签名与来源校验（明确不做，见 §13）。
- `.staging-*` 目录不会被 `init()` 扫描，进程在安装中途崩掉也不会被当成插件加载。

### 5.3 文件监听自动重载（P2c）

`plugins.json` 的 `"watch": true` 时，内核用 `fs.watch(plugins/, { recursive: true })` 监听插件目录，**默认关闭**。

- 只重载「变更文件所属的那一个插件」：路径按 `plugins/<id>/...` 解析成 id，其余插件不受影响。
- 同一插件 500ms 内的多次事件合并成一次重载（编辑器保存经常连发好几个事件）。
- 只重载 `active` 的插件；`disabled` / `invalid` 不动，避免删目录或半成品把状态刷成 `reload-failed`。
- 重载走与手动 `POST /api/plugins/:id/reload` 完全相同的 staging 流程：失败保留旧实例，审计记 `reload-failed`。
- 监听不可用（平台不支持 `recursive`、目录不可读、`watcher` 抛错）→ **降级为只手动重载**，日志一行，不影响桥接启动。
- 为什么默认关：开发时方便，生产上「保存到一半」会触发半成品重载；宁可手动点一次。

### 5.4 提示词：块、修饰与覆盖

插件往提示词里放内容只有一条路：进同一个注入块注册表，落进同一套类别标签。三个动作都由 manifest 声明、由 `ctx.prompt.*` 注册，两边必须兑现。

| 动作 | 注册 | 声明 | 能做什么 | 边界 |
| --- | --- | --- | --- | --- |
| `ctx.prompt.registerBlock(def)` | `prompt:provide` | 新增一个具名注入块（见 §5.4）；停用 / 卸载 / 重载时按 pluginId 自动注销 |
| `ctx.prompt.decorate(def)` | `prompt:provide` | 在目标块或类别前后补话、或就地替换文本（见 §5.4） |
| `ctx.prompt.override(def)` | `prompt:provide` | 整段替换目标块或让它本轮不投（见 §5.4）；一个块只允许一个覆盖 |
| 修饰 | `ctx.prompt.decorate(def)` | `prompt.decorates[]` | 在目标块或类别的正文前后补话，或就地替换文本 | 拿不走归属；一个目标可被多个插件修饰 |
| 覆盖 | `ctx.prompt.override(def)` | `prompt.overrides[]` | 整段替换目标块，或本轮不投 | 只认块名；一个块只允许一个覆盖 |

```js
// plugin.json
{
  "permissions": ["prompt:provide"],
  "prompt": {
    "tagPolicy": "allow-brackets",
    "blocks": [{ "id": "daily", "tag": "plugin", "priority": 120, "maxChars": 400, "template": "blocks/daily.md" }],
    "decorates": [{ "target": { "block": "core-style" }, "order": 10 }],
    "overrides": []
  }
}

// index.mjs
ctx.prompt.registerBlock({ id: 'daily', async render() { return await readDaily(); } });
ctx.prompt.decorate({ target: { block: 'core-style' }, order: 10, after: '别把「在吗」当完整的问题。' });
ctx.prompt.override({ target: { block: 'core-turn' }, disable: true });
```

- 类别只能取装配层的十二个名字（[PROMPT_STRUCTURE](./PROMPT_STRUCTURE.md) §4.3），插件自己的内容默认落 `plugin`。类别的先后由内核固定，插件不能插队。
- 流水线五步：块自身 `render` → 覆盖（至多一个）→ `transform`（按 `order` 升序、同 `order` 按插件 id）→ `before` / `after` 按同一顺序拼接 → 按段落边界截断后包标签。
- 限额：`maxChars` 必填（1–20000）。超出总预算时**只省略插件块**（从末尾往前），内置块照常全给；截断切不出干净边界就整块不投，记 `budget`。
- 声明与注册必须互相对上：声明了没注册、注册了没声明、修饰或覆盖指向不存在的块，插件一律判 `invalid`，错误写进 `status().error`。
- 模板：`template` 指向插件目录内的 `.md`，加载时读成正文，此时 `render` 只负责给模板供变量；读不到文件等同于没注册成功。
- 归属：`tagPolicy` 声明该插件正文允许出现什么（`deny` / `allow-tool-syntax` / `allow-brackets`），默认 `deny`；违规记审计，不阻断投递。
- 报告：`status().promptBlocks` 有 `blocks` / `decorations` / `replacements` 三段；控制台插件详情与「注入块」页读同一份。
- 单块 `render` 抛错只跳过该块（记 `error`），不影响其它块与主链路。
- 内置块与插件块共用同一个注册表与同一套类别顺序：贴纸参考（`core-stickers`）、技能清单（`core-skills`）、记忆摘要（`core-memory`）都由 `config.json` 的 `promptBlocks` 开关或收紧限额。
## 6. 钩子契约

### 6.1 `onInbound(payload)`

```js
{ key, kind: 'private'|'group', userId, groupId, text, textContent, at, backfill: boolean }
```

`text` 是当前消息自己的文字（不含引用原文），`textContent` 带引用上下文，两者都已通过模式校验与空文本过滤。

默认（`plugins.json` 里 `"filters": { "inbound": false }`）**只读观察**，返回值忽略。打开过滤后，声明了 `inbound:filter` 权限的插件可以返回：

```js
undefined                      // 不干预
{ drop: true }                 // 整条消息丢弃：不记录、不唤醒、不走命令
{ text: '替换后的正文' }        // 替换 text 与 textContent
```

- 多个插件按 id 顺序链式执行，前一个的 `text` 是后一个的输入；`drop` 直接短路，后面前插件不再执行。
- 没申请 `inbound:filter` 的插件返回动作会被忽略（审计 `inbound-denied`），只观察不受影响。
- 替换文本上限 4000 字，超了忽略并记审计；`drop` 发生在写入社交历史之前，消息不会留痕——只该用于垃圾消息/明确拦截。
- 钩子抛错或超时：保留上一步结果，主链按当前文本继续。

### 6.2 `onReplyDecorate(payload)`

```js
{ key, text, partIndex, totalParts }
```

发送前逐段调用（只对模型回复生效，确认语/系统通知不装饰）。返回值：

- 字符串：替换这一段；
- `{ text }`：同上，便于以后加字段；
- `{ drop: true }`：取消这一段（其余段照发）；
- `undefined` / `null`：不改。

按插件 id 顺序**链式**执行，后一个拿到前一个改过的 `text`。任何一步抛错或超时都保留上一步的结果（最差是原文），装饰失败不会让消息发不出去；装饰后的文本仍会再过一次敏感信息审计，不能借装饰绕过。

### 6.3 `onAfterSend(payload)`

```js
{ key, text, ok: boolean, error?: string }
```

只读观察。用途：记账、失败告警、触发后续动作（后续动作也要走 host-api）。

### 6.4 `onOutbound(payload)`

```js
{ key, address: { platform, account, conversation }, segments }
```

出站改造。`segments` 是中立段（[PLATFORM_DECOUPLING.md](./PLATFORM_DECOUPLING.md) §3.4），返回：

- 段数组，或 `{ segments }`：替换整份消息（前一步的结果是后一步的输入）；
- `false` / `{ drop: true }`：取消这条出站消息；
- `undefined` / `null` / 其它形状：不改（例如只返回 `{ text }` 会被忽略，而不是猜意图）。

约束（顺序不能反）：

- 钩子在**降级之前**执行，插件看到的是中立段而不是本平台报文；能力降级与准入仍在它之后由内核完成。
- 返回的段过同一道 `normalizeSegments` 校验；非法段记审计 `outbound-denied` 并保留上一步结果，消息照发。
- 不需要额外权限：能改的只是段，能力边界由 `capabilities` 与降级把关。
- 钩子抛错或超时：保留上一步结果。

### 6.5 `onShutdown()`

无参数，同步或异步均可，超时 2s。

---

## 7. host-api（`ctx`）

每个插件拿到的 `ctx` 是**按权限裁剪**的：没申请的能力，对应属性为 `undefined`。

| 属性 | 权限 | 说明 |
| --- | --- | --- |
| `ctx.id` / `ctx.version` | —— | 清单里的值（只读） |
| `ctx.log(message)` | —— | 带 `[plugin:<id>]` 前缀，进桥接日志 |
| `ctx.config` | —— | `plugins.json` 里该插件的 `config`，深冻结 |
| `ctx.state.read(name)` | `state` | 读 `state/plugins/<id>/<name>.json`，不存在返回 `null` |
| `ctx.state.write(name, value)` | `state` | 原子写（临时文件 + rename），值必须可 JSON 序列化 |
| `ctx.persona.register(provider)` | `persona:provide` | 注册人格 provider（§8），同时只能有一个生效 |
| `ctx.persona.unregister()` | `persona:provide` | 注销自己注册的 provider |
| `ctx.memory.registerProvider(provider)` | `memory:provide` | 注册记忆 provider（[MEMORY_SUBSYSTEM.md](./MEMORY_SUBSYSTEM.md) §2.1）；同一时刻可以有多个，注入源由 `memory.inject.provider` 单选 |
| `ctx.memory.unregisterProvider()` | `memory:provide` | 注销自己注册的记忆 provider |
| `ctx.commands.register(def)` | `commands` | 注册插件命令（P3b，见 [COMMAND_REGISTRY.md](./COMMAND_REGISTRY.md) §8）；卸载/停用/重载时按 pluginId 自动注销 |
| `ctx.prompt.registerBlock(def)` | `prompt:provide` | 注册具名注入块（P4，见 §5.4）；卸载/停用/重载时按 pluginId 自动注销 |
| `ctx.scheduler.registerTaskType(def)` | `task-type:provide` | 注册一种定时任务类型（见 §8.1）；任务存在 `state/scheduler.json`，重启后仍在 |
| `ctx.adapters.register(kind, adapter)` | `adapters:provide` | 注册两端适配器（`kind: 'platform' \| 'agent'`，见 [RESOURCE_MODEL.md](../archive/models/RESOURCE_MODEL.md) §3.1）；只登记描述，不接管收发；同 id 的 `vars` 会覆盖 `platform.yml` 的取值；卸载时按 pluginId 自动注销 |
| `ctx.message.send(key, payload, opts)` | `send:message` | 主动发消息。`payload` 是字符串、单个段或段数组；段校验、能力降级、`onOutbound` 都由内核完成后才到平台实现 |
| `ctx.qq.send(key, payload, opts)` | `send:message` | 同上的旧名（0.1.x 的 `send:qq` 申请的就是这段能力），两者是**同一个对象** |
| `ctx.userPlatforms.register(def)` | `transport:provide` | 注册一个 UserPlatform（`{ id, capabilities, create(config) }`）。id 不得与内置或其它插件平台冲突；卸载/停用时按 pluginId 注销并调用实例的 `close()`（上限 2s） |
| `ctx.userPlatforms.list()` | `transport:provide` | 当前已注册的平台（内置 + 插件） |
| `ctx.agentPlatforms.register(def)` | `agent-provider:provide` | 注册一个 Agent 平台（`{ id, label, capabilities, configSchema?, createRuntime(opts), createRuntime(opts) }`）。`createRuntime`（连接层，成员表见 [EXECUTION_BODY_GENERALIZATION.md](../design/PLATFORM_EXECUTION_BODY.md) §4.1）缺失即拒；id 不得顶替内置或其它插件的平台；卸载/停用时按 pluginId 注销 |
| `ctx.agentPlatforms.list()` | `agent-provider:provide` | 当前已注册的 Agent 平台（内置 + 插件，含 `owner` / `source` / `issues`） |
| `ctx.http.requestJson(url, opts)` | `net:http` | 同上，但返回 `{ status, etag, json }`；`304` 时 `json: null`（条件请求用） |
| `ctx.http.fetchJson(url, opts)` | `net:http` | 仅 `http/https`、超时、响应体上限 256KB；只返回 JSON |
| `ctx.now()` / `ctx.random()` | —— | 便于测试注入 |

约束：

- `ctx.state` 的文件名只允许 `^[a-z0-9][a-z0-9-]{0,40}$`，禁止 `..`。
- `ctx.message.send` 的目标 `key` 必须已存在于桥接的会话表；不存在直接拒绝（防止插件凭空造会话）。
- 出站内容仍会过令牌与敏感信息拦截；插件没有「绕过准入直接发」的入口（它就是经桥接的 `sendAction`）。
- `ctx.http.fetchJson` 不允许访问环回地址以外的内网段（与 `safe-fetch.js` 的策略一致），供 soulkit 这类本机服务例外放行需在配置里显式声明 `allowLoopback: true`。
- 插件注册的 Agent 平台要真正装配，还得把 `platforms.active.agent` 指向它并**重启桥接**：Agent 平台句柄是进程内单例，运行期静默换掉会让「谁在跑这个会话」不可追溯。正在当 Agent 平台的实例也不能随插件卸载 —— 那次注销会被拒绝并记一条日志，插件其余部分照常卸载。

---

## 8. 权限表

| 权限 | 含义 | 风险 |
| --- | --- | --- |
| `state` | 读写自己的状态目录 | 低（隔离在 `state/plugins/<id>/`） |
| `persona:provide` | 提供人格卡 | 中（影响 AI 说话方式） |
| `send:message` | 主动发消息（0.1.x 的 `send:qq` 按别名接受，加载时提示改名） | 高（可能骚扰） |
| `net:http` | 出站 HTTP | 中（数据外发） |
| `commands` | 注册插件命令 | 中（命令会被用户直接调用；内置命令优先，冲突不覆盖） |
| `prompt:provide` | 新增块 / 修饰块 / 覆盖块 | 高（直接影响模型每轮看到的内容；`maxChars` 必填、总预算只裁插件） |
| `adapters:provide` | 注册平台/Agent 适配器描述 | 低（只登记能力与提示词变量，不改收发路径）。内置平台的描述不住在代码里：C2b 起 `vars` / `configSchema` 都在 `profiles/platforms/<id>/platform.yml` |
| `task-type:provide` | 注册定时任务类型 | 中（到点会真的发消息；走现有白名单、限额、免打扰与模式判定） |
| `inbound:filter` | 入站丢消息/改文字 | 高（丢消息不留痕、改文字会影响命令判定；默认 `filters.inbound=false` 时不生效） |
| `transport:provide` | 提供 UserPlatform 实现（连接与发送） | 高（接管一个平台的网络与协议；不得顶替内置平台 id） |
| `agent-provider:provide` | 提供 Agent 平台实现（连接层） | 高（可被选为当前 Agent 平台，接管桥接与 Agent 平台之间的全部通信；不得顶替内置平台 id，也不能自证能力 —— 声明的能力位先过 `createAgentPort` 的装配闸门，过不了就是一条 `capability_overclaimed` 诊断） |

规则：

- 清单申请了但代码没用：允许（权限是上界，不是必须）。
- 代码用了但清单没申请：`ctx` 上根本没有该属性，调用即 `TypeError`。
- 权限变更必须改清单并重启桥接；内核不做热更新（P1 明确不做）。

### 8.1 定时任务类型（`task-type:provide`）

插件可以让「定时任务」里出现自己的类型，比如「每周一抓一次周报发给我」。桥接只负责**到点、发去哪儿、限额、免打扰**，具体做什么由插件实现。

```js
ctx.scheduler.registerTaskType({
  id: 'weekly-digest',          // 小写 + 连字符，和插件 id 同一套规则
  label: '周报摘要',             // 控制台下拉里显示的名字
  description: '把最近 7 天群聊做成摘要', // 可选，一句话说明
  // 可选：把用户填的表单（任意 JSON）规范成要存进任务的 payload；抛错即拒绝保存。
  validate(input) {
    const week = String(input?.payload?.week ?? '').trim();
    if (!week) throw new Error('要填哪一周');
    return { week };
  },
  // 必填：每个发送对象调用一次；返回 { status: 'sent' | 'skipped' | 'failed', reason? }。
  async run(task, context) {
    // task.payload 是上面 validate 的返回值；task.targets / task.schedule 也可读
    // context: { target, manual, scheduledAt, whenText, log }
    await context.log(`跑 ${task.id} 给 ${context.target}`);
    return { status: 'sent' };
  },
});
```

约束与行为：

- 同一 id 只保留**先注册**的那个：后注册的插件只记日志（不覆盖、不报错）。
- 任务保存时调用 `validate`；它返回的值就是 `payload`，必须可 JSON 序列化（建议对象）。
- 到点执行时每个 target 调一次 `run`，单次超时 60 秒；抛错记 `failed`，任务**不自动停用**，下次照常。
- 停用/卸载/重载插件时按 pluginId 注销类型：已存在的任务**保留在文件里**（不会删），执行时返回 `failed`（原因「任务类型未注册」），控制台里的类型名显示为空。
- 类型未注册时不能新建这类任务（`未知任务类型「x」`），编辑已有任务时也一样。
- 执行仍受既有约束：会话在当前模式下可用、定时静默策略、每日条数/间隔限额、白名单。

---

## 9. 人格 provider 契约

完整设计（三层优先级、缓存与降级、控制台）见 [`PERSONA_PROVIDER.md`](./PERSONA_PROVIDER.md)。这里只写插件作者必须遵守的部分。

### 9.1 接口（`persona-provider/1`）

```js
ctx.persona.register({
  id: 'soulkit',
  contract: 'persona-provider/1',
  capabilities: { perSession: true, conditional: true, listable: false },
  async get(key, { etag } = {}) {
    // 三选一：
    return { status: 'card', card: { name: '星苒', text: '……' }, etag: 'W/"1"' };
    // return { status: 'none', reason: 'unbound' };          // 这个会话没有卡
    // return { status: 'not-modified', etag: 'W/"1"' };      // 条件请求命中 304
  },
});
```

- `get` 允许异步；桥接的注入点是同步的，由内核的注册表在唤醒时 `warm()` 一次，注入时只读缓存。
- 返回 `card` 时 `name`/`text` 必填；**指纹不用给**，内核按 `name + text` 算（16 位十六进制，供角色刷新去重）。
- `get` 抛错 = 本次不可用：注册表保留旧卡（`staleMaxMs` 内继续用），超时后回落本地卡；连续失败只告警一次。
- TTL、单飞、最小刷新间隔、旧卡降级、持久化都在注册表里。**provider 不要自己再写一套缓存**，否则会出现两份 TTL、两套行为。

### 9.2 与桥接的接线

| 位置 | 行为 |
| --- | --- |
| `currentRoleHintV2(key)`（注入正文） | 三层解析：L1 会话覆盖 → L2 provider 缓存卡 → L3 全局本地卡；`off` 硬覆盖 |
| `currentRoleFingerprintV2(key)` | 同一张卡的指纹，决定是否注入「角色卡已更新」；没卡时也给稳定指纹 |
| `buildWakePromptV2Core` / `buildWakeReminderPromptV2` / `admin`（`op=get_prompt`） | 角色名用同一解析结果，不再各自读 `roles/*.md` |
| `deliverPromptNow(key)`（唤醒时） | 先 `personaWarm(key)`（异步、有超时、失败不阻塞），再组 prompt |
| `/role` 命令与「人格与角色」页 | **同一个解析入口**：`resolvePersonaTarget()` 先认本地 `roles/*.md`，再认外部 `provider:id`（裸名在各 provider 目录里唯一匹配，重名要求写全），所以命令与下拉看到的候选完全一致；`refresh(key)` 按 `config.role.saveApply` 决定「下次唤醒 / 立即」生效。provider 不接管「选哪张卡」，选择权仍在人或会话覆盖（L1/L3）；`off` 对 provider 生效 |

### 9.3 soulkit 适配器（第一个插件）

- 端点已实现（`soulkit/src/api/http.mjs`）：`GET {baseUrl}/api/persona/card?platform=qq&key=<group:…|private:…>`。
  - 命中 → `{ ok: true, mode: 'card', name, text, sha, chars, etag, … }` + `ETag`。
  - 未绑定 → `{ ok: true, mode: 'none', reason: 'unbound' }`；没有 key → `reason: 'no-key'`。
  - 带 `If-None-Match` 命中缓存 → `304`。
- 适配器把 `mode: 'none'` 映射为 `status: 'none'`，把卡片正文开头的 `【人格卡：名字｜sha】` 行剥掉（桥接自己会注入【当前角色】），其余原样交给注册表。
- `baseUrl` 默认 `http://127.0.0.1:3110`；`timeoutMs` 默认 1200（200–5000）。插件没有钩子，刷新时机由内核决定。
- `plugins.json` 建议显式写 `persona.provider: "soulkit"`：多个 provider 插件同时装着时，避免「谁先注册谁生效」的隐式行为。

---

## 10. 审计

- 文件：`state/plugin-audit.jsonl`，一行一个 JSON。
- 字段：`{ ts, plugin, event, detail?, durationMs?, error? }`；`event ∈ {activate, error, timeout, deactivate, enable, disable, enable-failed, reload, reload-failed, install, install-failed, uninstall, uninstall-failed, inbound-denied}`。
- `inbound-denied`：插件返回了入站动作但没有 `inbound:filter`，或替换文本超长——动作被忽略，原消息继续。
- 轮转：超过 `audit.maxBytes`（默认 5MB）时 rename 为 `.1`…`.N`（保留 `keep` 份），当前文件清空。
- `audit.enabled: false` 时只写日志，不落盘。
- 钩子成功调用**不逐条**记审计（噪声），只记 `activate/error/timeout`；批量统计见 `/api/plugins` 的计数。

---

## 11. 控制台

- 导航新增一项「桥接插件」（`data-view="plugins"`，`section-plugins`），位于「人格与角色」之后。
- 页面内容：插件目录与人格 provider 来源、每个插件的 id/名称/版本/状态/hooks/调用与失败次数/最近错误；每张卡片带「配置」「启用/停用」「重载」「卸载」。
- 「配置」排在启停之前，点它直接打开详情页的配置标签；「卸载」用项目自带的红边危险按钮（`btn small danger`）。
- 「安装插件」折叠区：上传 zip 或填服务器本地目录；安装即执行代码，页面上有明确提示。
- 二级页（`#plugins/<id>[/<tab>]`）按「概览 / 配置 / 审计」三页：概览给清单（权限/钩子/入口）+ 计数 + 最近错误；配置由 `configSchema` 生成表单；审计给该插件最近 20 条。页头带完整的插件状态动作（启用/停用、重载、卸载），与清单卡片同一组接口。
- 启用状态没有单独的「写入 plugins.json」开关：`POST /api/plugins/:id/enable|disable` 先把 `plugins.<id>.enabled` 写回配置再改运行态，重启后保持；落盘失败就不动运行态。
- 「内置注入块」折叠区：`core-stickers` / `core-memory` 的开关与字符上限；保存写 `config.json`，**立即生效**。
- 「运行设置」折叠区：`filters.inbound`、`watch`、高级里的 `limits.hookTimeoutMs` / `limits.maxPromptAppendChars`、`install.enabled`；保存写 `plugins.json`，**立即生效**（除 `persona.provider` 需重启）。
- 接口：
  - `GET /api/plugins` → `{ enabled, dir, watch, watching, filters: { inbound }, install: { enabled, maxBytes }, limits, audit, persona: { id, plugin, ... } | null, plugins: [...], coreBlocks: { total, maxTotalChars, blocks, catalog: [{ id, label, enabled, maxChars, registered, calls }] } }`（没有 provider 生效时 `persona` 为 `null`）
  - `GET /api/plugins/:id` → `{ ok, plugin: { ...插件摘要, manifest, permissions, apiVersion, config, source: { dir, main }, audit: [最近 20 条] } }`
  - `POST /api/plugins/:id/reload` → `{ ok, plugin }`；失败 `{ ok: false, error, plugin }`（旧实例继续跑）
  - `POST /api/plugins/:id/enable` / `disable` → `{ ok, plugin }`；先把 `plugins.<id>.enabled` 写回配置，再启用/拆实例
  - `POST /api/plugins/reload` → `{ ok, results: [{ id, ok, error }] }`
  - `POST /api/plugins/install` → 目录安装收 `{ path }`（JSON），zip 安装收原始 body；成功 `{ ok, plugin }`，失败 `{ ok: false, error }`
  - `DELETE /api/plugins/:id` → `{ ok, id, trash }`（`trash` 为相对路径；失败 `{ ok: false, error }`）
  - `PATCH /api/plugins/settings` → body 只认 `watch`、`filters.inbound`、`limits.{hookTimeoutMs,maxPromptAppendChars}`、`install.enabled`、`persona.provider`；其余字段（包括 `plugins`）忽略；校验失败整份不落盘，返回 `{ ok: false, error }`；成功 `{ ok, config, restartRequired, warnings }`
  - `PATCH /api/prompt-blocks` → body `{ promptBlocks?: { <id>: { enabled?, maxChars? } }, limits?: { total?, perBlockDefault? }, delivery?: { platform?, behaviorInjection?, refreshWakes?, refreshHours? } }`；`maxChars: null` 表示恢复默认；成功 `{ ok, promptBlocks, limits, delivery }`
- 读取需要控制台令牌；这些接口都不在 agent token 白名单里，QQ 会话内的 AI 调不到。
- 所有写接口要求 `Content-Type: application/json`（控制台的 `api()` 已自动带），否则返回 415；例外是插件 zip 上传（`application/zip`）与插件卸载的 `DELETE`（无请求体），Origin 校验对两者同样生效。

---

## 12. 失败隔离与上限

| 情况 | 行为 |
| --- | --- |
| 清单非法 | 不加载，`invalid`，启动日志一行 |
| `activate` 抛错 | `failed`，记审计，不重试 |
| 钩子抛错 | 记审计 + 日志，主链继续 |
| 钩子超时 | 记 `timeout`，主链继续（超时的 Promise 不取消，但结果丢弃） |
| prompt 追加超长 | 截断到 `maxPromptAppendChars`，日志一行 |
| 插件数超 `maxPlugins` | 按 id 排序截断，日志告警 |
| 重载失败 | 旧实例继续跑，错误记 `reload-failed`；新实例的钩子/provider 未提交，不会污染注册表 |
| 停用 | 拆钩子 + 注销 provider + `dispose()`；正在飞的钩子调用结果仍会被丢弃（状态快照在调用前） |
| 管理动作并发 | 内核串行执行，后到的动作排队，不会写乱钩子索引 |
| 安装失败（清单/加载） | 刚放进 `plugins/` 的目录移进 `state/_trash` 回滚；暂存目录在 `finally` 清掉；记 `install-failed` |
| 安装/卸载期间进程崩溃 | 残留 `.staging-*` 不被 `init()` 扫描；已提交的安装目录若清单坏了也只是 `invalid`，不影响其它插件 |
| 卸载失败（目录移不走） | 返回错误且**不** dispose 运行实例，记 `uninstall-failed`，避免「目录还在、插件却没了」 |
| 文件监听不可用 | `fs.watch` 抛错或 `watcher` 发 error → 停止监听、日志一行，后续只手动重载；不影响桥接启动 |

---

## 13. 已实现范围与明确不做

**已实现**：

- P1：内核（发现、校验、配置、钩子、权限、审计、人格注册表）；`onInbound` / `onReplyDecorate` / `onAfterSend` / `onOutbound` / `onShutdown` 接线；人格 provider 生效于 `currentRoleHintV2` + `buildWakePromptV2Core`；第一个插件 `soulkit-persona`；控制台只读页。
- P2a：运行期启用/停用/重载/详情（见 §5.1 / §11），控制台操作按钮与详情弹窗。
- P2b：本地目录 / zip 安装、卸载进 `state/_trash`、控制台安装区与「卸载」按钮（见 §5.2）。
- P2c：`watch: true` 时按文件变更自动重载对应插件（见 §5.3）；默认关闭。
- P4：`ctx.prompt.registerBlock` / `decorate` / `override` 三个动作（见 §5.4），注册随 `commit` 入表、停用按 pluginId 注销；块按类别与 priority 排队、块级限额、超总预算只省略插件块；内置块与插件块共用同一注册表。
- 出站装饰：`onReplyDecorate` 链式改写/取消模型回复的某一段（见 §6.3），装饰失败或超时一律回落原文。
- 入站过滤：`filters.inbound: true` 时 `onInbound` 可返回 `{ drop }` / `{ text }`（见 §6.1），需 `inbound:filter` 权限；默认关闭，关闭时返回值全部忽略。
- 定时任务类型：`ctx.scheduler.registerTaskType`（见 §8.1），需 `task-type:provide`；类型按 pluginId 注销，任务本身留在 `state/scheduler.json`。

**明确不做（避免半成品）**：

- 插件市场、下载、签名、来源校验。
- 插件访问 MCP 工具或 DSH 内部对象。
- 多 provider 竞争（同一时刻只有一个 `persona:provide` 生效，后注册者覆盖并告警）。
- 事件总线式的任意钩子（只认 §6 五个名字）。

> P2 及以后的规划（启停/重载、安装卸载、命令注册、注入块、MCP/Skills 门槛）见 [PLUGIN_ROADMAP](../_internal/PLUGIN_ROADMAP.md)。本文件只描述**已经实现**的能力；路线图里的条目在落地前不会写进这里。

---

## 14. 验收

1. `plugins.json` 不存在 → 桥接正常启动，`/api/plugins` 返回空列表 + 默认配置。
2. 非法清单（坏 JSON / id 与目录不符 / 越界 `main`）→ 该插件 `invalid`，其它插件正常。
3. 钩子抛错或卡死 → 消息照常处理，审计有 `error`/`timeout` 记录。
4. 启用 `soulkit-persona` 且 soulkit 在线 → 唤醒 prompt 里的人格来自 soulkit，`【当前角色】` 名字一致；soulkit 离线 → 回落 `roles/*.md`，不报错。
5. 未申请 `send:message`（或旧名 `send:qq`）的插件拿不到 `ctx.message` / `ctx.qq`；未申请 `transport:provide` 的插件拿不到 `ctx.userPlatforms`。
6. P2a：停用后钩子不再被调用、provider 不再解析；启用后恢复；重载读到新代码与新版本；重载一个 `activate` 抛错的插件 → 旧实例仍在、错误可见。
7. P2b：目录安装成功即激活、重复安装被拒；坏清单不残留目录与暂存；zip 里 `../`、超限、多个根都被拒；卸载把目录移进 `state/_trash` 且运行实例先被 dispose。
8. P2c：默认 `watch:false`；设 `true` 后改 `plugins/<id>/index.mjs` 会在 5 秒内重载该插件（`counters.reloads` 增长），改 `plugins.json` 本身不会触发热生效；监听不可用时桥接照常启动。
9. P4：两个插件各注册一个块 → 落在各自声明的类别里；单块超 `maxChars` 按段落边界截断、合计超总预算的插件块整块省略；停用其中一个 → 它的块与它做的修饰 / 覆盖一并消失；声明了却没注册 → `invalid`。
10. 出站装饰：两个插件链式改写 → 后一个看到前一个的结果；`{ drop: true }` 取消该段；装饰抛错或超时 → 原文照发；停用后链自动缩短。
11. 入站过滤：默认 `filters.inbound:false` 时插件返回 `{ drop }` 不生效、消息照常处理；打开后同一条消息被丢弃/改写；没申请 `inbound:filter` 的插件动作被忽略并记 `inbound-denied`；替换文本超 4000 字被忽略。
12. 定时任务类型：插件注册后控制台「定时任务」的内容区出现该类型；保存时 `validate` 抛错会被拦下；到点每个 target 调一次 `run`，超 60 秒或抛错记 `failed` 且任务不停用；停用插件后类型消失、已有任务仍在文件里、编辑这类任务被拒（`未知任务类型`）。
13. `npm run test:audit` 通过；`test-plugin-kernel.mjs`（清单/配置/超时/关闭/启停重载/监听/命令/注入块/出站装饰/入站过滤/任务类型）、`test-plugin-install.mjs`（安装/回滚/穿越/卸载）、`test-scheduler.mjs`（时区/规则/引擎/命令/桥接/控制台/插件任务类型）与 `test-soulkit-persona.mjs`（拉卡/缓存/回落/TTL）全绿。
