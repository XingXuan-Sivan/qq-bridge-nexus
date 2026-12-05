# 阶段② 实施规格：记忆与黑话插件化

> 配套文档：方案 `PLUGIN_EXTRACTION.md`、任务与偏差 `PLUGIN_EXTRACTION_TASKS.md`、内核契约 `../spec/PLUGIN_KERNEL.md`。
> 本规格是实施时的唯一判据：实现与本文不一致时，先改文档再改码。

## 1 边界

「核心不留记忆概念」的判据只有一条：**`src/` 里不再存在用户记忆的存储、注入、召回、管理实现**。

留在核心的（不算记忆概念）：

| 模块 | 理由 |
|---|---|
| `src/social/memory-policy.js` | 人物档案的分层可见性策略（谁是谁、哪些笔记对当前会话可见），属于社交模型，且被 `renderPeopleBlock` 用于人物块 |
| `src/social/conversation-rules.js` 的 `validateOwnerConversationAccess`、`peekView` | owner 会话准入与只读视图渲染 |
| `runPromptBlock`/`prompt-blocks` 内核 | 中立能力 |

## 2 内核新增能力

六项都在 `src/plugins/` 与 `src/actions/`，不涉及平台适配器。每项落地时必须同时更新 `docs/spec/PLUGIN_KERNEL.md`。

### 2.0 清单版本门槛

内核 `API_VERSION` 由 1 升到 **2**（新增清单 `actions` 段、新钩子 `onBeforeWake`）。插件必须声明 `apiVersion: 2`，声明 1 的清单直接判 `invalid`；**不做双版本支持**，现有内置与外部插件在对应批次里一次改完。

### 2.1 `ctx.agent`（权限 `agent:ask`）

统一入口分三层，共用同一套校验、超时与审计。插件的任何 Agent 需求都从这里走，不另开口子。

**① 一次性问答（多数场景）**

```js
const { text } = await ctx.agent.ask('提示词正文', { key, label: '黑话提炼', timeoutMs: 120000 });
```

**② 显式会话（需要多轮、或需要知道会话信息）**

```js
const s = await ctx.agent.session({ key, label: '黑话研究', preset: 'qq-bridge' });
s.sessionId;   // 只读，仅用于日志与诊断
s.preset;      // 实际生效的 preset 名
s.workspace;   // 该会话的工作目录
await s.prompt('第一轮');
const { text } = await s.prompt('第二轮');
await s.close();
```

**③ 只读查询（不创建会话）**

```js
const info = ctx.agent.info(key); // { sessionId, preset, workspace } | null
```

| 参数 | 约束 |
|---|---|
| `text` | 1–20 000 字符 |
| `key` | 1–120 字符，可省；缺省用插件级默认会话（`state/plugins/<id>/agent-session.json`） |
| `label` | 1–40 字符，进审计；缺省 `插件 <id>` |
| `preset` | 1–60 字符，可省；缺省为桥接 preset。显式传入时由桥接 `resolvePresetName(preset, { strict: true })` 校验，未知 preset 抛 `AGENT_PRESET_UNKNOWN` |
| `timeoutMs` | 5 000–600 000，缺省 120 000 |

**实现边界**：内核只做校验、按 `key` 串行、超时与审计；会话创建、preset 解析、事件收集、工作区都在 `deps.askAgent` / `deps.agentSession` 里（`src/bridge.js` 注入）。`sessionId` 对插件是**只读诊断信息**，不是可调用句柄——插件拿不到 `agentPort`，也不允许把 sessionId 传回桥接内部。

- 同一 `key` 并发排队（内部 DSH 会话不能并行 turn），不同 `key` 可并行；排队时审计记 `queued: true`。
- 超时 → `code='AGENT_ASK_TIMEOUT'`；底层失败 → `code='AGENT_ASK_FAILED'`，message 保留脱敏后的原始错误。
- 审计事件 `agent-ask`：`{ ok, ms, chars, label, queued, preset }`。
- 插件注销时关闭其全部会话并取消排队。

**测试**（`scripts/test-plugin-kernel.mjs`）：成功、超时、同 key 串行、不同 key 并行、未知 preset、`info` 不创建会话、未申请权限时 `ctx.agent` 不存在。

### 2.2 `ctx.actions.register()`

**权限**：`action:register`。

**清单**：

```json
"actions": { "group": "memory", "label": "记忆", "ops": ["memory_recall", "memory_note"] }
```

- `group` 匹配 `/^[a-z][a-z0-9_]{1,31}$/`，`ops` 1–20 项且每项匹配 `/^[a-z][a-z0-9_]{1,39}$/`，全局唯一（同组内不重复、跨插件不重复）。
- 运行时 `ctx.actions.register({ key, label, summary, ops })` 的 `key` 必须等于清单 `group`，`ops` 名字集合必须与清单**逐项相等**（多一个、少一个都整插件 `invalid`，与注入块同一套规矩）。

**op 形状**：

```js
{
  op: 'memory_recall', label: '回忆', summary: '按一句话检索长期记忆',
  requires: ['memory'],                       // 能力位，由平台 platform.yml 声明
  params: { query: z.string().describe('想回忆什么') },  // zod，字段可省
  run: async (args) => ({ content: [{ type: 'text', text: '...' }] }),
}
```

**注册表改造**（`src/actions/registry.mjs`）：

- 新增 `registerPluginGroup(pluginId, raw)`、`unregisterPlugin(pluginId)`；`groupsOf(platformId)` 的合并顺序变为 core → platform → plugin，插件组 `order` 基数 300。
- `normalizeGroup` 增加 `source='plugin'`，与 `core` 一样使用 `handle = item.run`；`groupsOf` 之外的所有导出（`resolve`/`publicView`/`snapshot`/`reactionsOf`）不改签名。
- 注销由内核 `disposeEntry` 调用，未注销视为缺陷（`test-plugin-kernel` 断言重载后工具表不含旧 op）。

**参数校验**：`params` 必须是 zod 实例，且与 `src/actions/project.mjs` 用的是**同一份 zod**（`import { z } from 'zod'`）。`mergeShapes` 按 `_def.type` 比较类型、`requiredOf` 按 `isOptional()` 取必填——插件侧写法不满足时 `register` 直接抛错。

### 2.3 插件注入块接线

`src/bridge.js` 构造内核时 `deps` 补 `promptBlocks: corePromptBlocks`。

验收：`test-plugin-kernel.mjs` 用桩注册一个块，断言 `corePromptBlocks.renderProfileSync('wake', ctx)` 输出里包含该块文本；再断言插件卸载后不再包含。

### 2.4 钩子 `onBeforeWake`

**契约**：`async onBeforeWake({ key, reason })`，在唤醒构建提示词之前、每轮一次。

- 串行等待，超时沿用 `limits.hookTimeoutMs`；抛错只记审计 `error`，不阻断唤醒。
- 返回值忽略。**禁止**在这个钩子里做注入（注入走块 render）。
- 清单 `hooks` 数组加入 `onBeforeWake`，`KNOWN_HOOKS` 同步；未声明即忽略。

### 2.5 `config-schema.mjs` 一层嵌套

`type:'object'` 的 `properties` 值允许再次是 `{ type:'object', properties }`，深度最多两层（根 + 一层）。校验与默认值填充递归实现；`additionalProperties` 语义不变。

验收（`test-plugin-config-schema.mjs`）：嵌套默认值、嵌套类型错误、嵌套 enum、超深（三层）被拒。

### 2.6 插件页面与菜单（规范）

- `files.console` 指向包内 HTML；页面应 `link /console/js/theme-boot.js`、`/console/css/tokens.css`、`/console/css/base.css`（需要时再加 `layout.css`/`utilities.css`），组件用绝对路径 import。**页面风格与组件复用是规范，不是代码层拦截**：优先用系统组件与样式，确需自定义样式时允许自建 class 与就近的 `<style>`，但不要重定义 `--` 设计变量、也不要把卡片/表格/toast 的样式复制一份；评审按规范把握，内核不做静态检查。
- 数据只走 `/plugin-api/<id>/*`，鉴权与控制台一致：浏览器用同源 HttpOnly cookie（`api.js` 不再保存令牌），脚本用 `x-console-token` 请求头。
- shell ↔ 页面只保留 `ready` / `resize` / `refresh` 三类 `postMessage`（channel `qq-console-ext`）。
- 菜单：`ui.menus: [{ label, group: 'chat', order, icon }]`，`group ∈ {admin, chat, ext}`；目标路由 `#<插件 id>`。

## 3 `memory` 插件（内置）

**目录**：`builtin-plugins/memory/`，文件 `plugin.json`、`index.mjs`、`store.mjs`（存储与摘要）、`console/index.html`、`console/page.js`、`README.md`、`icon.svg`。

**清单**：

```json
{
  "id": "memory", "name": "本机记忆", "version": "1.0.0", "main": "index.mjs",
  "apiVersion": 2, "description": "按会话保存话题、想法、印象与规则，在唤醒时注入。",
  "permissions": ["state:store", "prompt:provide", "action:register", "console:page"],
  "hooks": ["onShutdown"],
  "prompt": { "blocks": ["memory-local"] },
  "actions": { "group": "memory", "label": "记忆", "ops": ["memory_recall", "memory_note", "memory_append", "memory_query", "memory_remove", "memory_clear"] },
  "configSchema": { "type": "object", "properties": {
    "inject": { "type": "object", "properties": {
      "maxChars": { "type": "integer", "default": 2400, "minimum": 200, "maximum": 8000 },
      "rulesMaxChars": { "type": "integer", "default": 600, "minimum": 0, "maximum": 2000 }
    } },
    "limits": { "type": "object", "properties": {
      "maxTopics": { "type": "integer", "default": 50 }, "maxThoughts": { "type": "integer", "default": 50 },
      "maxImpressions": { "type": "integer", "default": 200 }, "maxRules": { "type": "integer", "default": 20 }
    } },
    "tools": { "type": "object", "properties": {
      "recall": { "type": "boolean", "default": true }, "note": { "type": "boolean", "default": false }
    } },
    "handover": { "type": "object", "properties": { "enabled": { "type": "boolean", "default": true } } }
  } },
  "ui": { "menus": [{ "label": "记忆", "group": "chat", "order": 50 }] }
}
```

**块**：id `memory-local`、`tag: 'memory'`、`priority: 210`、`profiles: ['wake']`、`maxChars` 取 `config.inject.maxChars`，同步 render 返回 `digest(key)` + `rulesPromptBlock(rules)`，空则返回 `''`。

**数据**：`state/plugins/memory/local-memory.json`，结构沿用现有 `{ version, sessions: { <key>: { topics, thoughts, impressions, rules, traits, touchedAt } } }`。

**工具**：6 个 op 与现有同名同参；实现直接调本插件存储（不再经 HTTP）。

**HTTP（插件路由）**：`GET /plugin-api/memory/list`、`POST /plugin-api/memory/{add,update,remove,clear,ensure,drop,note,recall}`、`GET /plugin-api/memory/rules`、`POST /plugin-api/memory/rules/{add,remove}`。

**配置迁移**：`inject.maxChars`、`providers.local-digest.limits.*` → `limits.*`、`tools.*`、`handover.enabled`。

## 4 `slang` 插件（内置）

**目录**：`builtin-plugins/slang/`：`plugin.json`、`index.mjs`、`learn.mjs`（`src/slang-learner.js` 迁入并自包含）、`console/{index.html,page.css,page.js}`、`GUIDE.md`、`icon.svg`。

**清单**：`permissions: ["state:store","prompt:provide","action:register","console:page","agent:ask"]`，`hooks: ["onInbound"]`，`prompt.blocks: [{id:"slang", tag:"plugin", priority:110, timing:"on-change", profiles:["context"], maxChars:20000}]`，`actions: {key:"slang_tools", ops:[slang_query, slang_submit]}`，`ui.menus: [{label:"黑话词库", group:"chat", order:8100, icon:"◈"}]`。

**配置（`configSchema`）**：`injectMax`（1–30，默认 8）、`extractMinMessages`（默认 10）、`extractCooldownMs`（默认 300000）、`autoResearch`（默认 true）、`inferenceThresholds`（数组）、`maxEntries`（默认 2000）。

**链路**：

1. `onInbound` 取 `text`（`backfill` 直接跳过），追加到按 key 的窗口，超 `extractMinMessages` 且过冷却 → 入队（单链串行）。
2. 队首调 `ctx.agent.ask(EXTRACT_PROMPT, {key:'learn', label:'黑话提炼', timeoutMs:120000})`，解析 JSON 去重写库；候选命中 `inferenceThresholds` 时自动 `runResearch`（`buildResearchPrompt` → `parseResearchJson` 回填 meaning/usage/example/risk）。
3. 注入：块 `slang` 的 `render()` 同步返回 `buildSlangContext(entries, injectMax)`，不注入候选。
4. 提交工具限频：同一会话每小时 10 次。

**数据**：`state/plugins/slang/store.json`（`{version:1, entries:[]}`，经 `ctx.state`；状态名必须是不带点的 `store`）。

**HTTP（`/plugin-api/slang/*`，内核只做精确路径匹配，id 走 body）**：`GET /state`、`POST /entries`、`POST /entries/update`、`POST /entries/delete`、`POST /entries/clear`、`POST /entries/batch`（`action=delete|confirm|reject`）、`POST /learn/extract`、`POST /learn/research`。

## 5 `soulkit` 插件（外部）

**目录**：`plugins/soulkit/`（不入库），合并现有 `soulkit-persona` 与 `soulkit-memory`。

**清单**：`permissions: ["state:store","persona:provide","prompt:provide","http:request","console:page"]`，`hooks: ["onInbound","onAfterSend","onShutdown"]`，`files` 含 `main`/`icon`/`detail: 'GUIDE.md'`/`console: 'console/index.html'`。

**块**：id `soulkit`（与插件同名，不叫 `soulkit-memory`）、`tag: 'memory'`、`priority: 200`、`profiles: ['context']`、`maxChars: 2000`，`render` 只读缓存、返回 `记忆：<digest>`；唤醒前导段已经是注入位，不需要 `wake`。

**记忆注入**：`onInbound` 里预取 `POST /api/recall`（`{key, query}`，query 截 600 字），同一会话 15 秒内复用上一份结果；`memory.view` 与 `memory.maxChars` 决定请求参数与截断；失败保留上一份缓存、不抛。

**写回队列**：`onInbound`/`onAfterSend` 入队、按 `batchSize` 或 `flushIntervalMs` 定时 `POST /api/ingest`（`{events}`），成功即删除已发批次，`onShutdown` 强制 flush；队列落 `state/plugins/soulkit/ingest.json`（经 `ctx.state`，上限 `maxQueue`）。

**人格**：沿用现有 `/api/persona/card`（`?platform=&key=`、`If-None-Match`）与缓存策略，provider id 仍为 `soulkit`；人格卡的管理面（列表、编辑、绑定、另存为内部人格）仍由控制台「人格与角色」页与核心的 `/api/persona*`、`/api/personas*` 承担——内核有 provider 抽象，管理面属于内核能力，不随某个 provider 插件走；插件自带页面只做连通性与状态（`/plugin-api/soulkit/{ping,status}`）。

**配置**：`baseUrl`、`world`、`timeoutMs`、`memory.{view,maxChars,timeoutMs}`、`ingest.{enabled,maxQueue,batchSize,flushIntervalMs,timeoutMs}`（`view` 取 `self`/`full`；嵌套一层由内核 `configSchema` 支持）。

**钩子返回**：`activate(ctx)` 返回 `{ hooks: { onInbound, onAfterSend, onShutdown }, dispose }`——钩子必须挂在这个对象里，平铺在返回值上会被内核忽略。

## 6 核心删除清单

| 文件/位置 | 动作 |
|---|---|
| `src/memory/registry.mjs`、`local-store.mjs`、`ingest.mjs`、`defaults.mjs` | 删除 |
| `src/social/conversation-rules.js` | 保留 `validateOwnerConversationAccess`、`peekView`；删除 `CONVERSATION_RULE_LIMITS`、`normalizeRules`、`addRule`、`removeRule`、`rulesPromptBlock`、`conversationRuleResultText`、`conversationRuleNoticeText` |
| `src/bridge-extensions.js` | 删除规则相关再导出（`CONVERSATION_RULE_LIMITS`、`normalizeRules`、`addRule`、`removeRule`、`rulesPromptBlock`、`conversationRuleResultText`、`conversationRuleNoticeText`） |
| `src/bridge.js` | 删 `createMemoryRegistry/createMemoryIngest/createLocalMemory` 接线、`memoryRegistry` 全部调用、`localMemory` 全部调用（含 `touch`、`:9429` 的 `memory` 字段、`owner-peek` 的 `ownerRules/memoryText`）、`core-memory` 与 `core-slang` 两块、slang 函数群（`SLANG_FILE`…`slangBlockText` 共 14 个符号与相关状态）、8+11+2 条端点、`cfg.memory`/`cfg.slang` 归一化 |
| `src/actions/groups/{memory,slang}.mjs` + `index.mjs` 的注册项 | 删除 |
| `public/console/pages/{memory,slang}/` | 删除；`index.html` 侧栏两项删除 |
| `docs/spec/MEMORY_SUBSYSTEM.md` | 改写成「记忆由内置插件提供」（`/plugin-api/memory/*` 契约、`store.json` 形状、块与动作），不删——控制台「记忆」页与 `CONFIGURATION.md` 都指向它 |
| 权限 `memory:provide` | 从 `KNOWN_PERMISSIONS`、文档、`soulkit` 清单中移除 |

## 7 数据与配置直迁

配置：`config.json` 删 `memory`、`slang` 两段；`plugins.plugins` 增 `memory`、`slang`、`soulkit` 三项（`soulkit` 的两项旧键合并）。

数据（实施时手工执行一次，不提交脚本）：

1. `state/local-memory.json` → `state/plugins/memory/local-memory.json`
2. `state/slang.json` → `state/plugins/slang/slang.json`
3. `state/slang-session.json` → `state/plugins/slang/agent-session.json`
4. `state/memory-ingest-pending.json` → `state/plugins/soulkit/ingest-queue.json`

不保留旧文件副本；插件首启遇缺失文件按空库建。

## 8 提示词与台账

- 块 id 由 `core-memory`/`core-slang` 改为 `memory-local`/`slang`，priority 不变；`tag` 按内容归属定：`memory-local` 仍是 `memory`（它确实是记忆），`slang` 是 `plugin`（黑话表不占记忆类别）；台账（`prompt-fold.mjs` 的 `assets[name]`）按块名记账，改名后旧记录自然失效，不需要迁移。
- 需同批更新的测试：`test-prompt-golden.mjs`、`test-prompt-fold.mjs`、`test-core-prompt-blocks.mjs`、`test-prompt-assembly.mjs`、`test-prompt-registry.mjs`。
- `test-plugin-kernel.mjs` 加「插件块进入 renderProfileSync」的断言。

## 9 控制台

- 侧栏：`记忆` → `#memory`、`黑话词库` → `#slang`，位置与现有顺序一致（chat 组、50/60）。
- 页面迁移后：`/api/memory/*` → `/plugin-api/memory/*`、`/api/slang*` → `/plugin-api/slang/*`；css 与组件保持现有 import 方式，不新增样式变量。
- 插件页面上线前跑 `node scripts/test-console-static.mjs`，并人工在浏览器确认明暗两套主题。

## 10 失败与降级

| 场景 | 期望 |
|---|---|
| 插件 disabled / 加载失败 | 提示词里没有对应块，其它块与台账正常 |
| 块 render 抛错 | 内核记审计并跳过该块，不阻断唤醒 |
| `ctx.agent.ask` 超时 | 黑话本轮放弃，冷却后重试，不落半截数据 |
| 插件 HTTP 路由抛错 | 返回 500 + `{ ok:false, error }`，非插件自身的错误不外泄栈 |

## 11 验收

1. `npm run test:plugin` 全绿（含新增内核用例）。
2. `node scripts/test-audit.mjs` 全绿。
3. 零命中：`localMemory|memoryRegistry|createMemoryIngest|local-digest|core-memory|core-slang|/api/memory|/api/slang|memory:provide` 在 `src/`、`public/console/`、`docs/spec/` 中不再出现（插件目录除外）。
4. 手工：禁用 `memory` 插件后唤醒提示词无记忆段；启用后恢复；`#memory` 页面可读写；`soulkit` 插件同时开启时两个块都在。
5. `git ls-files builtin-plugins` 只含插件文件与 `.gitkeep`。

## 12 文档同步

同批修改：`PLUGIN_KERNEL.md`（权限、钩子、actions 段、页面规范）、`FOLDER_MAP.md`（插件目录）、`CONFIGURATION.md`（配置键）、`PLATFORM_DECOUPLING.md`（能力位）、`PLUGIN_SYSTEM_SPEC.md`/`PLUGIN_SYSTEM_TASKS.md`（接口变化与偏差），删除 `MEMORY_SUBSYSTEM.md`，最后跑 `npm run docs:index`。
