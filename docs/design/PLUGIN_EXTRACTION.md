# 阶段②：把记忆与黑话从内核剥离为插件

> 0.5.0 路线第二段。第一段（插件系统本体）已完成并提交，契约见 `docs/spec/PLUGIN_KERNEL.md`。
> 本文回答三件事：为什么现在剥离、剥离成什么形状、按什么顺序做。
> 文中所有「删除」都是概念上的删除：改动合入后旧键、旧端点、旧页面在项目里不再存在，
> 不提供兼容层，也不写迁移脚本（`DEVELOPMENT_RULES.md` §1–§3）。

## 1 范围

做：把「本机轻量记忆」与「黑话词库/学习」整体移出内核，各自成为插件；顺带把 soulkit 的两个插件并成一个。

不做：插件市场（路线第三段）、人格 provider 契约（阶段① 已完成，保持现状）、`conversation-rules` 之外的聊天行为改造。

## 2 已拍板决策

| # | 结论 | 出处 |
|---|---|---|
| 1 | 核心**彻底不留记忆概念**：删 `memory-provider/1` 契约、`memory:provide` 权限、`local-digest` provider | 用户答问 1 |
| 2 | 拆成两个独立插件：自带轻量记忆 = **内置插件**；soulkit 的记忆与人格 = 一个 **外部插件 `soulkit`**。两套通常不同时开，不强制；同时开会并存两套记忆 | 用户答问 1 |
| 3 | Agent 能力做成**通用内核能力**（将来其他插件可用），不是为黑话定制的 | 用户答问 2 |
| 4 | 工具走运行时 `ctx.actions.register()`，新增 `action:register`，清单声明与注册一致（与注入块同一套规矩） | 用户答问 3 |
| 5 | 插件页面沿用 **iframe + 三条约定**（不新增宿主内模块机制） | 用户答问 4 |
| 6 | 数据与配置**一次性直迁**，不写迁移脚本；内置插件放 `builtin-plugins/` | 用户答问 5 |
| 7 | `conversation-rules.js` 拆分：规则的存储与文案（`normalizeRules`/`addRule`/`removeRule`/`rulesPromptBlock`）随记忆进插件；owner 会话准入校验与 peek 渲染留在核心 | 复核发现 |
| 8 | `src/social/memory-policy.js`（人物档案分层可见性）**留在核心**：它描述「谁是谁、哪些笔记对当前会话可见」，属于社交模型，不是用户记忆存储 | 复核发现 |

## 3 现状：耦合面有多大

记忆：
- `src/memory/{registry,local-store,ingest,defaults}.mjs`（registry 437 行、local-store 464 行）；
  `local-store.mjs` 反向 import 核心的 `social/conversation-rules.js`、`runtime/prompt-texts/notices/social.mjs`、`session/key.mjs`。
- `src/bridge.js`：`2135-2175` 建 store、注册 `local-digest`、建写回队列；`2418-2424` 内置块 `core-memory`。
- `src/actions/groups/memory.mjs` 6 个 op；HTTP 8 条 `/api/memory/*`；控制台 `pages/memory/page.js` **767 行**。
- `cfg.memory`：`inject.provider`、`providers.{local-digest,soulkit}`、`tools`、`handover`、`ingest`。
- 旁路：`/api/socialV2/owner-peek` 直接读 `localMemory.list().rules` 与 `localMemory.digest()`；`localMemory.touch(key, text)` 埋在入站链路（`appendSocialV2…` 内）；`src/bridge.js:9429` 把 `localMemory.digest(key)` 放进会话统计载荷。
- `src/social/conversation-rules.js`（102 行）被三处使用：`memory/local-store.mjs`（`rulesPromptBlock` 进记忆摘要）、`bridge-extensions.js:563` 再导出、`bridge.js` 的 owner-peek 端点与 `/api/memory/rules`（`validateOwnerConversationAccess`/`peekView`/`conversationRule*Text`）。规则数据本身存在 `local-memory.json` 里。

黑话：
- `src/bridge.js` **243 处**引用；`state/slang.json`、`state/slang-session.json`。
- 学习链路依赖内部 DSH 会话：`resolvePresetName` → `internalWorkspace('slang','黑话研究')` → `agentPort.ensureSession` → `prompt` → `waitLearnerTurn(120s)` → 解析 JSON。
- 内置块 `core-slang`（`context` 档、`on-change`）；`src/actions/groups/slang.mjs` 2 个 op；HTTP 11 条；控制台页 28KB；`cfg.slang`。

内核缺口（不补，两个插件都写不出来）：
1. 插件无法注册工具（`src/actions/registry.mjs` 只认 `core` 与 `platform` 两种来源）。
2. 插件无法调用 Agent。
3. 插件注入块**实际没有渲染出口**：`kernel.mjs:170` 是 `deps.promptBlocks ?? createPromptBlockRegistry(...)`，而 `bridge.js:2541-2551` 没传 `promptBlocks`，插件块落进私有注册表。
4. `config-schema.mjs` 只支持扁平标量，记忆/黑话配置都是嵌套对象。

## 4 目标形态

```
builtin-plugins/memory/     本机轻量记忆：存储 + 注入块 + 6 个工具 + 自带页面
builtin-plugins/slang/      黑话：词库 + 学习会话 + 注入块 + 2 个工具 + 自带页面
plugins/soulkit/            外部插件：soulkit 记忆注入 + 写回队列 + 人格 provider
```

内核只保留四件中立的事：插件加载、注入块注册、工具注册、注入内容进提示词。
「记忆」「黑话」这两个词在核心里不再出现。

## 5 内核要补的通用能力

### 5.1 `ctx.agent`（权限 `agent:ask`）

三层统一入口，插件所有 Agent 需求都走这里：

```js
const { text } = await ctx.agent.ask('……');                    // 一次性
const s = await ctx.agent.session({ key, preset });            // 多轮：s.sessionId / s.preset / s.workspace / s.prompt()
const info = ctx.agent.info(key);                              // 只查不建，可能为 null
```

- `sessionId` 是**只读诊断信息**；插件拿不到 `agentPort`，也不能把 sessionId 传回桥接内部。
- preset 缺省为桥接 preset，显式传入时由桥接 `resolvePresetName(strict)` 校验，未知则报错——不做白名单，也不额外加权限。
- 会话创建、工作区、事件收集都在桥接侧（`deps.askAgent` / `deps.agentSession`），内核只做校验、按 key 串行、超时与审计。将来插件要别的 Agent 能力，也扩在这一层，不另开口子。

### 5.2 `ctx.actions.register()`（权限 `action:register`）

清单声明（与注入块同一套「声明即事实」）：

```json
{
  "actions": {
    "group": "memory",
    "label": "记忆",
    "ops": ["memory_recall", "memory_note", "memory_append", "memory_query", "memory_remove", "memory_clear"]
  }
}
```

运行期：

```js
ctx.actions.register({
  key: 'memory',
  label: '记忆',
  summary: '本机轻量记忆：检索、写入、整理。',
  ops: [{
    op: 'memory_recall',
    label: '回忆',
    summary: '按一句话检索长期记忆',
    requires: ['memory'],
    params: { query: z.string().describe('你想回忆什么') },
    run: async ({ key, query }) => ({ content: [{ type: 'text', text: await recall(key, query) }] }),
  }],
});
```

- 注册时校验：group/op 名字合法、与清单声明逐项一致、无重复、`params` 都是 zod schema（`import { z } from 'zod'` 会解析到项目同一份实例）。
- 注册表加第三来源：`registerPluginGroup(pluginId, raw)` / `unregisterPlugin(pluginId)`，`groupsOf()` 按 core → platform → plugin 排序，插件组 `order` 基数 300。插件卸载/重载必须注销，否则工具表会留着幽灵。
- `requires` 仍由平台 `platform.yml` 的 `actions` 段声明（qq 已有 `memory/slangQuery/slangSubmit`），核心保持平台中立。

### 5.3 插件注入块接线修复

`bridge.js` 的 `deps` 补 `promptBlocks: corePromptBlocks`，让插件块进真正被渲染的注册表；`test-plugin-kernel.mjs` 加一条断言：注册的块能出现在 `renderProfileSync('wake', ctx)` 里。

### 5.4 新增钩子 `onBeforeWake({ key, reason })`

唤醒前、构建提示词前的异步钩子（超时沿用 `limits.hookTimeoutMs`，失败只记审计）。
用途是通用缓存预热：记忆插件要在这一轮注入前把远端摘要拉下来（现在由桥接硬编码调 `memoryRegistry.warm`）。
插件里的同步块 render 只读缓存，不在这条钩子里做注入。

### 5.5 `config-schema.mjs` 支持一层嵌套对象

`type: 'object'` + `properties`（值仍是现有标量/enum/array），用来表达：

```json
{ "type": "object", "properties": {
  "inject": { "type": "object", "properties": { "maxChars": { "type": "integer", "default": 2400 } } }
} }
```

只做一层，够记忆/黑话/ soulkit 用；不做数组嵌套、条件显示、动态选项。

### 5.6 插件页面三条约定（Q4 = A）

1. 页面应 `link /console/js/theme-boot.js` + `/console/css/{tokens,base}.css`（按需再加 `layout/utilities`），组件用绝对路径 import（`/console/components/table/table.js`）；**优先复用系统样式与组件**，确需自定义时允许自建 class 与就近 `<style>`，但不要重定义 `--` 变量、不要复制卡片/表格样式——这是规范，不做代码拦截。
2. 数据只走 `/plugin-api/<id>/*`（`ctx.console.route`），令牌从 `localStorage.getItem('consoleToken')` 取——同源，不需要 AstrBot 那种父窗口代理。
3. shell ↔ 页面只保留一个 postMessage 握手：`ready` / `resize` / `refresh`（插件重载后 shell 发 `refresh`）。

## 6 插件设计

### 6.1 `memory`（内置）

- 权限：`state:store`、`prompt:provide`、`action:register`、`console:page`。
- 块：`memory-local`，tag `memory`、priority 210、`profiles:['wake']`、同步 render，内容 = 现有 `localMemory.digest(key)` + 规则段。
- 工具：group `memory`，6 个 op 与现在同名（`memory_recall` 等），实现直接调本插件存储，不再绕 `/api/memory/*`。
- 页面：`console/index.html` + 页面模块，迁移现有 767 行页面，改 `/api/memory/*` → `/plugin-api/memory/*`。
- 配置：`inject.maxChars`、`limits.*`（沿用 `LOCAL_MEMORY_LIMITS`）、`tools.recall/note`、`handover.enabled`。
- 数据：`state/plugins/memory/local-memory.json`。
- 规则能力：`conversation-rules` 的增删查与提示词拼接一并搬进插件（当前核心也只有记忆在用它）；核心若还有别处需要规则，先查清再决定是否保留一个中性模块。

### 6.2 `slang`（内置）

- 权限：`state:store`、`prompt:provide`、`action:register`、`agent:ask`、`console:page`。
- 块：`slang`，tag `memory`、priority 110、`timing:'on-change'`、`profiles:['context']`。
- 工具：group `slang`，2 个 op（`slang_query`/`slang_submit`），实现直接读词库，不再走 `/api/socialV2/slang/*`。
- 学习：`onInbound` 收集窗口（payload 与现在 `feedSlangWindow` 同一份文本）+ 冷却 + `ctx.agent.ask()` 提炼；`onBeforeWake` 预热；`onShutdown` 落盘。
- 页面：词库管理页迁移，`/api/slang*` → `/plugin-api/slang/*`。
- 配置：`enabled`、`extractMinMessages`、`extractCooldownMs`、`injectMax`、`autoResearch`、`inferenceThresholds`。
- 数据：`state/plugins/slang/{slang.json,slang-session.json}`。

### 6.3 `soulkit`（外部，合并现有两个插件）

- 权限：`state:store`、`persona:provide`、`prompt:provide`、`http:request`、`console:page`（钩子不需要权限，走清单）。
- 人格：保留现有 `persona` 注册逻辑（读 `/api/persona/card`），管理面经 `/plugin-api/soulkit/*` 由插件自带页面提供。
- 记忆：块 id `soulkit`（与插件同名），tag `memory`、priority 200、`profiles: ['context']`，`onInbound` 预取 `/api/recall`、render 只读缓存；`maxChars` 配置化。
- 写回：`onInbound` + `onAfterSend` 攒事件，批量 POST `/api/ingest`；队列落 `state/plugins/soulkit/ingest.json`（经 `ctx.state`）。
- 配置：`baseUrl`、`world`、`timeoutMs`、`memory.{view,maxChars,timeoutMs}`、`ingest.{enabled,maxQueue,batchSize,flushIntervalMs,timeoutMs}`。
- 从 `plugins/` 安装即可用（不入库）。

## 7 从核心里删除的东西

| 类别 | 具体 |
|---|---|
| 记忆实现 | `src/memory/registry.mjs`、`local-store.mjs`、`ingest.mjs`、`defaults.mjs`；`local-store` 内的规则存储与 `src/social/conversation-rules.js` 的规则部分（`normalizeRules`/`addRule`/`removeRule`/`rulesPromptBlock`/`CONVERSATION_RULE_LIMITS`） |
| 记忆旁路 | `localMemory.touch()` 入站调用、`src/bridge.js:9429` 的 `memory` 统计字段、`owner-peek` 的 `ownerRules`/`memoryText` 入参、`bridge-extensions.js:563` 里规则相关再导出 |
| 黑话实现 | `src/bridge.js` 中 `SLANG_FILE`/`SLANG_SESSION_FILE`、`slangWindows`、`learnerSessions/Waiters/Collectors`、`saveSlangStore`、`queueSlangTask`、`ensureSlangLearnerSession`、`invalidateSlangLearnerSession`、`waitLearnerTurn`、`runSlangExtraction`、`runSlangResearch`、`maybeQueueSlangExtraction`、`feedSlangWindow`、`allowSlangSubmit`、`publicSlangEntry`、`slangBlockText` |
| 内置块 | `core-memory`、`core-slang` |
| 动作组 | `src/actions/groups/memory.mjs`、`slang.mjs`（工具由插件注册） |
| HTTP | `/api/memory*` 8 条（含规则增删的 `/api/memory/rules`）、`/api/slang*` 11 条、`/api/socialV2/slang/{query,submit}` 2 条；`/api/socialV2/owner-peek` 去掉 `ownerRules`/`memoryText` 两个入参；规则增删改由 `/plugin-api/memory/rules` 承接 |
| 控制台 | `pages/memory/`、`pages/slang/` 两套页面与侧栏项；改为插件 `ui.menus` 提供 |
| 配置 | `cfg.memory`、`cfg.slang` 整段；`/api/memory/`、`/api/slang` 相关路径守卫 |
| 权限 | `memory:provide` |
| 文档 | `docs/spec/MEMORY_SUBSYSTEM.md` 删除（内容进插件 README + `PLUGIN_KERNEL.md` 的 provider/权限说明）；`PLUGIN_KERNEL.md` 权限表与钩子表、`FOLDER_MAP.md`、`CONFIGURATION.md`、`PLUGIN_SYSTEM_{SPEC,TASKS}.md` 同批改 |

## 8 数据与配置的一次性直迁

改动落地时手工执行一次（不是脚本，不提交到仓库）：

1. `state/local-memory.json` → `state/plugins/memory/local-memory.json`
2. `state/slang.json` → `state/plugins/slang/slang.json`；`state/slang-session.json` → `state/plugins/slang/slang-session.json`
3. `state/memory-ingest-pending.json` → `state/plugins/soulkit/ingest-queue.json`（可选，只影响一次补发）
4. `config.json`：删 `memory`、`slang` 两段；在 `plugins.plugins` 下加 `memory`/`slang`/`soulkit` 三项（config 内容由旧段映射）
5. 旧文件不保留副本。

插件首次加载时若数据文件不存在，按空库启动（与现在一致）。

## 9 控制台

- 侧栏：记忆 → `#ext/memory`（`chat` 组、order 与现在位置一致）；黑话 → `#ext/slang`。核心 `index.html` 里这两项删除。
- 页面：迁移后仍用同一套 css 与组件（绝对路径），观感不变；`/api/*` 全部换成 `/plugin-api/<id>/*`。
- 插件页在 iframe 里，shell 只负责菜单、标题与跳转。

## 10 分批任务

| 批 | 内容 | 验收 |
|---|---|---|
| X1 | 内核通用能力：`agent:ask`、`ctx.actions.register`、`promptBlocks` 接线、`onBeforeWake`、嵌套 configSchema；`test-plugin-kernel` 增例 | 五个能力各自有测试；全量 `node scripts/test-audit.mjs` 绿 |
| X2 | `builtin-plugins/memory`：存储 + 块 + 工具 + 页面 + 配置；核心删记忆；`test-memory-*` 迁移成插件测试 | 记忆功能与现在等价；`/api/memory*` 零命中 |
| X3 | `builtin-plugins/slang`：词库 + 学习（`ctx.agent.ask`）+ 块 + 工具 + 页面；核心删黑话 | 学习链路可用；`test-slang-*` 迁移；`/api/slang*` 零命中 |
| X4 | `plugins/soulkit`：合并记忆+人格；核心删 ingest/provider 残留 | 人格与记忆注入等价；写回队列落新路径 |
| X5 | 文档与偏差：spec/guides/设计文档全部改完，`npm run docs:index`；`PLUGIN_SYSTEM_TASKS.md` 记偏差 | 旧口径 grep 为零 |
| X6 | 全量验收 + 提交 | `npm run test:plugin` 与全量审计全绿 |

每批独立提交，改完一批再开下一批。

## 11 不做的事

- 不做「插件页面模块」（DSH 式插槽）——控制台不是 React，没有客户端构建管线。
- 不做 AstrBot 式 postMessage 请求代理——同源 iframe 直接读令牌即可。
- 不做插件级沙箱、权限审批、签名校验（`PLUGIN_KERNEL.md` 已有结论）。
- 不做「记忆 provider 抽象」的保留方案——按决策 1 整块删除。
- 不给旧键提示、不做双读、不写 `scripts/migrate-*`。

## 12 风险与代价

- **提示词金样会变**：`test-prompt-golden`/`test-prompt-fold`/`test-core-prompt-blocks` 里含 `core-memory`/`core-slang` 的期望要同批更新，块 id 变化可能影响台账（`foldLedger` 按块名记账）。
- **黑话学习会话的生命周期**从桥接挪到 `ctx.agent.session()`（按 key 管理、`prompt` 多次往返、`close` 释放），这是最容易出错的一处：原来的 `waitLearnerTurn` 事件收集要重写。
- **owner-peek 能力缩水**：只读视图不再带长期规则与记忆摘要——这是「记忆不再是核心概念」的必然结果，需要在文档里写清楚。
- **两套记忆同时开会并存**：`memory` 与 `soulkit` 两个块都会进提示词（tag 都是 `memory`）；按用户决定接受，不强制互斥。
- **owner 侧能力缩水**：`owner-peek` 不再回长期规则与记忆摘要（只留消息）；规则增删从 `/api/memory/rules` 变成 `/plugin-api/memory/rules`（控制台令牌，原来也只在控制台与 AI 的 manage 面）。这是概念收口的必然结果，文档里写死，不留旧端点。
