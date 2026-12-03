# 阶段② 任务清单与偏差记录

> 配套：方案 `PLUGIN_EXTRACTION.md`、规格 `PLUGIN_EXTRACTION_SPEC.md`。
> 每批独立提交，改完一批再开下一批；每批的「验收」全部通过才算完成。

## 0 总则

- 批次之间不并行，避免内核能力与插件互相等待。
- 每批必须同批完成：代码、测试、文档、偏差记录。
- 不写迁移脚本；数据搬家在对应批次里手工执行一次并写进提交说明。
- 完成定义（DoD）：`npm run test:plugin` 与 `node scripts/test-audit.mjs` 全绿；本批涉及的 grep 断言零命中；文档已改；`git status` 干净。

## 1 批次

### X1 内核通用能力（5 步，已完成）

1. ✅ `manifest.mjs`：`KNOWN_HOOKS` 加 `onBeforeWake`、新增 `actions` 段校验（`{key,label,ops}`）、`KNOWN_PERMISSIONS` 加 `agent:ask` 与 `action:register`。`API_VERSION` 阶段① 已是 2，本批无需改。
2. ✅ `host-api.mjs`：`ctx.agent.ask/session/info`、`ctx.actions.register`（按权限裁剪）。
3. ✅ `src/actions/registry.mjs`：plugin 来源（`registerPluginGroup`/`unregisterPlugin`/order 300），`kernel.disposeEntry` 调用注销。
4. ✅ `kernel.mjs`：`onBeforeWake` 派发与 `beforeWake` 导出；清单与注册双向一致性校验；Agent 调用按插件串行（`enqueueAgent`）、审计 `agent-ask`；`bridge.js` 的 `deps` 补 `promptBlocks`（修掉插件块无渲染出口）与 `actionRegistry`。
5. ✅ `config-schema.mjs`：一层嵌套 object；`test-plugin-kernel` 新增 8 例（共 35 例）、`test-plugin-config-schema` 新增嵌套用例（5 例）。

**验收结果**：`test-plugin-kernel` 35/35、`test-plugin-config-schema` 5/5、全量审计绿；`PLUGIN_KERNEL.md` 权限/钩子/actions/ctx/通用能力五节已改。

### X2 `memory` 插件（4 步，已完成）

1. ✅ 建 `builtin-plugins/memory/`：`store.mjs`（从 `src/memory/local-store.mjs` 迁移，规则四函数与文案内联，读写走 `ctx.state` 的 `store.json`）、`index.mjs`（注入块 `memory` + `memory_tools` 组的 6 个 op + `/plugin-api/memory/*` 路由）、`plugin.json`（4 个权限、三段 `configSchema`、`ui.menus`）、`GUIDE.md`、`icon.svg`。
2. ✅ 迁页面：`public/console/pages/memory/*` → `builtin-plugins/memory/console/{index.html,page.css,page.js}`，接口从 `/api/memory/*` 改 `/plugin-api/memory/*`；导航由插件的 `ui.menus` 生成，核心侧栏与 `router.js` 不再有 `memory` 页。
3. ✅ 删核心记忆：`src/memory/*` 四个文件、`bridge.js` 的 `memoryRegistry`/`localMemory`/`memoryIngest`/`core-memory`/`/api/memory*`/`memoryQueryV2`/owner-peek 的规则与摘要、`src/actions/groups/memory.mjs`、`cfg.memory`、权限 `memory:provide`、`conversation-rules.js`（准入与 peek 迁进新的 `src/social/owner-access.js`）、`admin` 的 `owner_group_rule`。
4. ✅ 测试：删 `test-memory-ingest`、`test-memory-tools`、`test-conversation-rules`，新增 `test-owner-peek`；`test-actions-registry`（8 组 / 核心 6 组 24 op）、`test-console-static`、`test-core-prompt-blocks`、`test-prompt-{fold,golden,assembly}`、`test-role-refresh`、`test-model-view`、`test-audit-security-mcp`、`test-audit-regressions` 同批更新。

**验收结果**：`grep` 旧口径在 `src/`、`public/console/` 零命中；`npm run test:plugin` 86 例全绿；全量审计 175/175（60.0s）；数据手工搬迁已执行（`state/local-memory.json` → `state/plugins/memory/store.json`，旧文件删除）。

### X3 `slang` 插件（4 步，已完成）

1. ✅ 建 `builtin-plugins/slang/`：`learn.mjs`（从 `src/slang-learner.js` 迁移并自包含——内联 `truncateText` 与黑话表模板，删掉基于 `fs`/`path` 的 `loadSlang`/`saveSlang`，只保留 `crypto` 生成 id）、`index.mjs`（`onInbound` 滚动窗口、限频、块 `slang`、`slang_tools` 组的 2 个 op、`/plugin-api/slang/*` 路由、`ctx.agent.ask` 走提炼与研究）、`plugin.json`（5 个权限、六项 `configSchema`、`ui.menus`、块声明 `maxChars: 20000`）、`GUIDE.md`、`icon.svg`、`console/{index.html,page.css,page.js}`。
2. ✅ 页面与路由迁移：`public/console/pages/slang/*` 删除，页面随插件分发；控制台黑话页的全部接口改到 `/plugin-api/slang/{state,entries,entries/update,entries/delete,entries/clear,entries/batch,learn/extract,learn/research}`（内核路由只做精确路径匹配，所以 id 走 body）。
3. ✅ 删核心黑话：`src/bridge.js` 的 `./slang-learner.js` import、`SLANG_FILE`/`SLANG_SESSION_FILE`、`core-slang` 块、`slangEntries`/`slangWindows`/`slangExtractionCooldowns`/`slangSubmitTimes`/`slangResearchingIds`/`slangLearnerSessionId`/`slangTaskChain`、`saveSlangStore`/`queueSlangTask`/`ensureSlangLearnerSession`/`invalidateSlangLearnerSession`/`runSlangExtraction`/`runSlangResearch`/`maybeQueueSlangExtraction`/`publicSlangEntry`/`confirmedSlangListV2`/`slangBlockText`、全部 `/api/slang*` 与 `/api/socialV2/slang/*`、`status.slang`、`blockPlan.slang`、只读降级块里的 slang 分支、清空会话的 slang 表；`scripts/console-ui-fixture.mjs` 的黑话分支；`config.json`/`config.example.json`/`profiles/schemas/behavior.schema.json`/`profiles/platforms/qq/platform.yml` 的 `delivery.slang`；`src/session/{behavior,reset}.mjs` 与 `notices/identity.mjs` 的 `slangTableText`；`src/actions/groups/slang.mjs`。
4. ✅ 测试：删 `test-slang-guess`、`test-slang-tabs`；`test-slang-learn` 改测插件 `learn.mjs`；`test-actions-registry`（7 组 / 核心 5 组 22 op）、`test-behavior`、`test-audit-bridge`、`test-session-reset`、`test-console-static`（12 项导航）、`test-core-prompt-blocks`、`test-prompt-{fold,golden}`、`test-model-view`、`test-audit-security-mcp`、`test-platform-pages`、`test-scheduler`、`test-deploy-fixes`、`test-sticker-*`、`test-mcp-servers-stdio` 同批更新；`test-prompt-golden` 用 `--capture` 重生成夹具。

**验收结果**：`src/` 与 `public/console/` 里黑话残留零命中（`profiles/platforms/qq/platform.yml` 保留能力位 `slangQuery`/`slangSubmit`，由插件 `requires` 消费）；`npm run test:plugin` 全绿；全量审计 174/174（71.6s）；数据手工搬迁已执行（`state/slang.json` → `state/plugins/slang/store.json`，603 条，旧文件删除）。

### X4 `soulkit` 插件（3 步）

1. ✅ 合并为 `plugins/soulkit/`（安装版、不入库）：人格 provider + 记忆注入块 + 会话写回队列。清单 `permissions: ["state:store","persona:provide","prompt:provide","http:request","console:page"]`、`hooks: ["onInbound","onAfterSend","onShutdown"]`、`prompt.blocks: [{id:"soulkit", tag:"memory", priority:200, timing:"on-change", profiles:["context"], maxChars:2000}]`；配置 `{baseUrl,world,timeoutMs,memory:{view,timeoutMs,maxChars},ingest:{enabled,maxQueue,batchSize,flushIntervalMs,timeoutMs}}`。
2. ✅ 记忆注入：`onInbound` 预取 `POST /api/recall`（同会话 15 秒节流），块渲染只读缓存、失败保留上一份；写回队列落 `state/plugins/soulkit/ingest.json`，`setInterval` 按批 `POST /api/ingest`，`onShutdown` 强制 flush。
3. ✅ 文档与手工验证：`plugins/soulkit/GUIDE.md` 与自带页面（`/console-ext/soulkit/console/index.html`，只读状态，接口 `/plugin-api/soulkit/{ping,status}`）；`config.json` 的 `plugins.soulkit` 直接写成新形状（旧的两个 id 随插件一起不存在）。

**验收结果**：用内核 + 桩 fetch 手工链路验证——插件 `active`，`onInbound` 后 `renderProfileSync('context')` 注入「记忆」段、`personaWarm` 后 `personaResolve` 返回人格卡、`onShutdown` 触发 `POST /api/ingest` 且队列清空；全量审计 174/174。

### X5 文档收口（2 步）

1. ✅ 改 `PLUGIN_KERNEL.md`、`FOLDER_MAP.md`、`CONFIGURATION.md`、`PLATFORM_DECOUPLING.md`、`PERSONA_PROVIDER.md`、`EXTENSION_PLATFORM.md`、`PROMPT_STRUCTURE.md`，`MEMORY_SUBSYSTEM.md` 改写成「记忆由内置插件提供」。
2. ✅ `npm run docs:index` 生成 299 行；旧口径零命中（`memory:provide`、`core-memory`、`core-slang`、`/api/memory`、`/api/slang`、`local-digest`、`plugins.json` 在 `src`/`public`/`scripts`/`docs/spec`/`docs/guides`/`README.md` 均无命中；`docs/spec/MEMORY_SUBSYSTEM.md` 的「删除」对照表与 `scripts/fixtures/console.before.html` 的历史快照按规范豁免）。

**验收结果**：索引生成成功；零命中共 0 处。

### X6 全量验收（3 步）

1. ✅ `npm run test:plugin` 全绿；`node scripts/test-audit.mjs` **174/174（75.0s）**。
2. ⏳ 运行时：用内核直连（临时脚本，不入库）加载 `builtin-plugins/` 与 `plugins/`——`memory`/`slang` 为内置（`builtin:true`）、`soulkit` 为安装版，三者全部 `active`；共享提示词注册表里 3 个块（`memory` maxChars 2400、`slang`、`soulkit`）；`personaProviders()` 返回 `['soulkit']`；`slang` 有 `onInbound`，`soulkit` 有 `onInbound/onAfterSend/onShutdown`。控制台两页与明暗主题的目检需要重启桥接后由人工完成（本次未重启用户进程）。
3. ✅ 提交并汇报破坏性变更。

**验收结果**：测试全绿；内核加载链路通过；进程内目检待用户重启后确认。

## 2 偏差记录

> 记录「规格没写、但实施时必须决定」的事项；每条都要么进规格、要么进方案，不允许留在口头。

| # | 事项 | 结论 | 状态 |
|---|---|---|---|
| D-1 | 插件页面形态（Q4） | 沿用 iframe + 三条约定；不实现 DSH 式模块插槽、不做 AstrBot 式请求代理 | 已定，进规格 §2.6 |
| D-2 | 插件注入块此前无渲染出口 | 判定为内核缺陷，X1 修（`deps.promptBlocks`） | 已定 |
| D-3 | `conversation-rules.js` 归属 | 准入校验与 peek 留核心；规则存储/文案进 `memory` 插件，入口 `/plugin-api/memory/rules` | 已定，进规格 §6 |
| D-4 | `memory-policy.js` 是否算记忆概念 | 不算，留核心（人物档案可见性） | 已定，进规格 §1 |
| D-5 | `owner-peek` 失去规则与记忆摘要 | 接受；只读视图只留消息，文档写死 | 已定 |
| D-6 | 两套记忆可同时开启 | 接受，不强制互斥；提示词出现两段 | 已定 |
| D-7 | 插件测试放哪 | 放 `scripts/`，import `../builtin-plugins/...`；不随插件分发 | 已定 |
| D-8 | 提示词金样与台账变化 | 块 id 改名导致金样失效，同批更新；台账按名记账，旧记录自然失效 | 已定 |
| D-9 | `apiVersion` 是否升 | 必须是 2：`actions` 段与 `onBeforeWake` 都是 2 的内容，不认 1（阶段① 已把 `API_VERSION` 定在 2，本批只补字段，不需要再改版本号） | 已定（用户确认） |
| D-10 | 插件是否需要会话 id 与 preset | 需要：`ctx.agent` 提供 `ask` / `session` / `info` 三层，`sessionId` 只读、preset 可显式指定但由桥接严格校验 | 已定（用户确认） |
| D-11 | 插件页面样式是否代码层禁止 | 不禁止：复用系统组件与样式是**规范**，允许插件自建 class/样式，只要求不重定义设计变量、不复制既有组件样式 | 已定（用户确认） |
| D-12 | 清单 `actions` 段的组名字段 | 统一用 `key`（与 `src/actions/registry.mjs` 的 `normalizeGroup` 一致），不叫 `group`，避免与「组」的 UI 概念混淆 | 已定，进规格 §2.2 |
| D-13 | 插件没传 `deps.actionRegistry` 时动作注册失效 | 内核自己兜底：`deps.actionRegistry ?? { registerPluginGroup, unregisterPlugin }`，`registerPluginActions` 仍要求恰好一个组 | 已定，进规格 §2.4 |
| D-14 | 桥接侧 `askAgent`/`agentSession` 真实实现 | X1 只完成内核面与桩测试；桥接的 Agent 实现随 X4（soulkit 写回、黑话提炼）落地，X4 之前声明 `agent:ask` 的插件在运行期拿不到可用的 `ctx.agent` | 已定，X4 收口 |
| D-15 | 内核与清单的动作一致性校验失败处理 | 整个插件判 `invalid`（与提示词块同一规矩），不是只丢动作 | 已定 |
| D-16 | 记忆插件的数据落法 | 单个 `state/plugins/memory/store.json`（经 `ctx.state`），桶形状沿用旧 `topics/thoughts/impressions/rules` | 已定，进 `MEMORY_SUBSYSTEM.md` §3 |
| D-17 | 记忆工具名 | 组名 `memory_tools`、6 个 op 名沿用旧工具名，模型侧的调用方式不变 | 已定 |
| D-18 | 记忆页保留哪些控件 | 只保留会话选择、四类条目、增删改清、会话管理；provider 选择 / 预热 / ingest 面板随概念一起删除 | 已定 |
| D-19 | `admin` 的 `owner_group_rule` | 删除；长期规则由记忆插件的控制台页维护，AI 侧不再有改规则的入口 | 已定 |
| D-20 | 旧数据文件 | `state/local-memory.json` 一次性搬到 `state/plugins/memory/store.json` 后删除；不写迁移脚本、不留只读兼容 | 已执行 |
| D-21 | 记忆相关测试 | 删 `test-memory-ingest` / `test-memory-tools` / `test-conversation-rules`，新增 `test-owner-peek`；提示词金样同批重生成 | 已定 |
| D-22 | 插件控制台路由没有 `:id` 动态段 | 内核按精确路径匹配，插件只能用固定路径 + body 传 id（黑话条目的增删改都这样）；不改内核路由匹配 | 已定 |
| D-23 | `memory` / `slang` 能力位留在 `platform.yml` | 能力位是平台声明，插件 `actions.ops[].requires` 消费；`test-audit-security-mcp` 的死声明检查已把 `builtin-plugins/*/plugin.json` 算作消费方 | 已定 |
| D-24 | 黑话插件的存储文件名 | `ctx.state` 只接受 `^[a-z0-9][a-z0-9-]{0,40}# 阶段② 任务清单与偏差记录

> 配套：方案 `PLUGIN_EXTRACTION.md`、规格 `PLUGIN_EXTRACTION_SPEC.md`。
> 每批独立提交，改完一批再开下一批；每批的「验收」全部通过才算完成。

## 0 总则

- 批次之间不并行，避免内核能力与插件互相等待。
- 每批必须同批完成：代码、测试、文档、偏差记录。
- 不写迁移脚本；数据搬家在对应批次里手工执行一次并写进提交说明。
- 完成定义（DoD）：`npm run test:plugin` 与 `node scripts/test-audit.mjs` 全绿；本批涉及的 grep 断言零命中；文档已改；`git status` 干净。

## 1 批次

### X1 内核通用能力（5 步，已完成）

1. ✅ `manifest.mjs`：`KNOWN_HOOKS` 加 `onBeforeWake`、新增 `actions` 段校验（`{key,label,ops}`）、`KNOWN_PERMISSIONS` 加 `agent:ask` 与 `action:register`。`API_VERSION` 阶段① 已是 2，本批无需改。
2. ✅ `host-api.mjs`：`ctx.agent.ask/session/info`、`ctx.actions.register`（按权限裁剪）。
3. ✅ `src/actions/registry.mjs`：plugin 来源（`registerPluginGroup`/`unregisterPlugin`/order 300），`kernel.disposeEntry` 调用注销。
4. ✅ `kernel.mjs`：`onBeforeWake` 派发与 `beforeWake` 导出；清单与注册双向一致性校验；Agent 调用按插件串行（`enqueueAgent`）、审计 `agent-ask`；`bridge.js` 的 `deps` 补 `promptBlocks`（修掉插件块无渲染出口）与 `actionRegistry`。
5. ✅ `config-schema.mjs`：一层嵌套 object；`test-plugin-kernel` 新增 8 例（共 35 例）、`test-plugin-config-schema` 新增嵌套用例（5 例）。

**验收结果**：`test-plugin-kernel` 35/35、`test-plugin-config-schema` 5/5、全量审计绿；`PLUGIN_KERNEL.md` 权限/钩子/actions/ctx/通用能力五节已改。

### X2 `memory` 插件（4 步，已完成）

1. ✅ 建 `builtin-plugins/memory/`：`store.mjs`（从 `src/memory/local-store.mjs` 迁移，规则四函数与文案内联，读写走 `ctx.state` 的 `store.json`）、`index.mjs`（注入块 `memory` + `memory_tools` 组的 6 个 op + `/plugin-api/memory/*` 路由）、`plugin.json`（4 个权限、三段 `configSchema`、`ui.menus`）、`GUIDE.md`、`icon.svg`。
2. ✅ 迁页面：`public/console/pages/memory/*` → `builtin-plugins/memory/console/{index.html,page.css,page.js}`，接口从 `/api/memory/*` 改 `/plugin-api/memory/*`；导航由插件的 `ui.menus` 生成，核心侧栏与 `router.js` 不再有 `memory` 页。
3. ✅ 删核心记忆：`src/memory/*` 四个文件、`bridge.js` 的 `memoryRegistry`/`localMemory`/`memoryIngest`/`core-memory`/`/api/memory*`/`memoryQueryV2`/owner-peek 的规则与摘要、`src/actions/groups/memory.mjs`、`cfg.memory`、权限 `memory:provide`、`conversation-rules.js`（准入与 peek 迁进新的 `src/social/owner-access.js`）、`admin` 的 `owner_group_rule`。
4. ✅ 测试：删 `test-memory-ingest`、`test-memory-tools`、`test-conversation-rules`，新增 `test-owner-peek`；`test-actions-registry`（8 组 / 核心 6 组 24 op）、`test-console-static`、`test-core-prompt-blocks`、`test-prompt-{fold,golden,assembly}`、`test-role-refresh`、`test-model-view`、`test-audit-security-mcp`、`test-audit-regressions` 同批更新。

**验收结果**：`grep` 旧口径在 `src/`、`public/console/` 零命中；`npm run test:plugin` 86 例全绿；全量审计 175/175（60.0s）；数据手工搬迁已执行（`state/local-memory.json` → `state/plugins/memory/store.json`，旧文件删除）。

### X3 `slang` 插件（4 步，已完成）

1. ✅ 建 `builtin-plugins/slang/`：`learn.mjs`（从 `src/slang-learner.js` 迁移并自包含——内联 `truncateText` 与黑话表模板，删掉基于 `fs`/`path` 的 `loadSlang`/`saveSlang`，只保留 `crypto` 生成 id）、`index.mjs`（`onInbound` 滚动窗口、限频、块 `slang`、`slang_tools` 组的 2 个 op、`/plugin-api/slang/*` 路由、`ctx.agent.ask` 走提炼与研究）、`plugin.json`（5 个权限、六项 `configSchema`、`ui.menus`、块声明 `maxChars: 20000`）、`GUIDE.md`、`icon.svg`、`console/{index.html,page.css,page.js}`。
2. ✅ 页面与路由迁移：`public/console/pages/slang/*` 删除，页面随插件分发；控制台黑话页的全部接口改到 `/plugin-api/slang/{state,entries,entries/update,entries/delete,entries/clear,entries/batch,learn/extract,learn/research}`（内核路由只做精确路径匹配，所以 id 走 body）。
3. ✅ 删核心黑话：`src/bridge.js` 的 `./slang-learner.js` import、`SLANG_FILE`/`SLANG_SESSION_FILE`、`core-slang` 块、`slangEntries`/`slangWindows`/`slangExtractionCooldowns`/`slangSubmitTimes`/`slangResearchingIds`/`slangLearnerSessionId`/`slangTaskChain`、`saveSlangStore`/`queueSlangTask`/`ensureSlangLearnerSession`/`invalidateSlangLearnerSession`/`runSlangExtraction`/`runSlangResearch`/`maybeQueueSlangExtraction`/`publicSlangEntry`/`confirmedSlangListV2`/`slangBlockText`、全部 `/api/slang*` 与 `/api/socialV2/slang/*`、`status.slang`、`blockPlan.slang`、只读降级块里的 slang 分支、清空会话的 slang 表；`scripts/console-ui-fixture.mjs` 的黑话分支；`config.json`/`config.example.json`/`profiles/schemas/behavior.schema.json`/`profiles/platforms/qq/platform.yml` 的 `delivery.slang`；`src/session/{behavior,reset}.mjs` 与 `notices/identity.mjs` 的 `slangTableText`；`src/actions/groups/slang.mjs`。
4. ✅ 测试：删 `test-slang-guess`、`test-slang-tabs`；`test-slang-learn` 改测插件 `learn.mjs`；`test-actions-registry`（7 组 / 核心 5 组 22 op）、`test-behavior`、`test-audit-bridge`、`test-session-reset`、`test-console-static`（12 项导航）、`test-core-prompt-blocks`、`test-prompt-{fold,golden}`、`test-model-view`、`test-audit-security-mcp`、`test-platform-pages`、`test-scheduler`、`test-deploy-fixes`、`test-sticker-*`、`test-mcp-servers-stdio` 同批更新；`test-prompt-golden` 用 `--capture` 重生成夹具。

**验收结果**：`src/` 与 `public/console/` 里黑话残留零命中（`profiles/platforms/qq/platform.yml` 保留能力位 `slangQuery`/`slangSubmit`，由插件 `requires` 消费）；`npm run test:plugin` 全绿；全量审计 174/174（71.6s）；数据手工搬迁已执行（`state/slang.json` → `state/plugins/slang/store.json`，603 条，旧文件删除）。

### X4 `soulkit` 插件（3 步）

1. 合并 `plugins/soulkit-persona` 与 `plugins/soulkit-memory` 为 `plugins/soulkit/`：人格 provider + 记忆块 + 写回队列（钩子驱动）。
2. 配置与数据：`plugins.soulkit.config` 按规格 §5；队列落 `state/plugins/soulkit/ingest-queue.json`。
3. 文档与手工验证：README 按插件页面规范重写（含 `theme-boot` 与组件 import）；两插件同时开启时两段记忆并存的行为写清楚。

**验收**：人格与记忆注入等价；队列重启不丢；全量审计绿。

### X5 文档收口（2 步）

1. 改 `PLUGIN_KERNEL.md`（剩余部分）、`FOLDER_MAP.md`、`CONFIGURATION.md`、`PLATFORM_DECOUPLING.md`、`PLUGIN_SYSTEM_{SPEC,TASKS}.md`，把 `MEMORY_SUBSYSTEM.md` 改写成「记忆由内置插件提供」。
2. 跑 `npm run docs:index`；全仓 grep 旧口径（`memory:provide`、`core-memory`、`/api/memory`、`/api/slang`、`local-digest`、`plugins.json`）零命中。

**验收**：文档索引生成成功；旧口径零命中。

### X6 全量验收（3 步）

1. `npm run test:plugin` + `node scripts/test-audit.mjs`。
2. 重启桥接：禁用/启用 `memory`、`slang` 各一次；`soulkit` 同时开启；控制台两页在明暗两套主题下目检。
3. 提交并汇报：列出破坏性变更（端点、权限、配置键、数据路径）。

**验收**：测试全绿；手册清单全部勾掉；`git status` 干净。

## 2 偏差记录

> 记录「规格没写、但实施时必须决定」的事项；每条都要么进规格、要么进方案，不允许留在口头。

| # | 事项 | 结论 | 状态 |
|---|---|---|---|
| D-1 | 插件页面形态（Q4） | 沿用 iframe + 三条约定；不实现 DSH 式模块插槽、不做 AstrBot 式请求代理 | 已定，进规格 §2.6 |
| D-2 | 插件注入块此前无渲染出口 | 判定为内核缺陷，X1 修（`deps.promptBlocks`） | 已定 |
| D-3 | `conversation-rules.js` 归属 | 准入校验与 peek 留核心；规则存储/文案进 `memory` 插件，入口 `/plugin-api/memory/rules` | 已定，进规格 §6 |
| D-4 | `memory-policy.js` 是否算记忆概念 | 不算，留核心（人物档案可见性） | 已定，进规格 §1 |
| D-5 | `owner-peek` 失去规则与记忆摘要 | 接受；只读视图只留消息，文档写死 | 已定 |
| D-6 | 两套记忆可同时开启 | 接受，不强制互斥；提示词出现两段 | 已定 |
| D-7 | 插件测试放哪 | 放 `scripts/`，import `../builtin-plugins/...`；不随插件分发 | 已定 |
| D-8 | 提示词金样与台账变化 | 块 id 改名导致金样失效，同批更新；台账按名记账，旧记录自然失效 | 已定 |
| D-9 | `apiVersion` 是否升 | 必须是 2：`actions` 段与 `onBeforeWake` 都是 2 的内容，不认 1（阶段① 已把 `API_VERSION` 定在 2，本批只补字段，不需要再改版本号） | 已定（用户确认） |
| D-10 | 插件是否需要会话 id 与 preset | 需要：`ctx.agent` 提供 `ask` / `session` / `info` 三层，`sessionId` 只读、preset 可显式指定但由桥接严格校验 | 已定（用户确认） |
| D-11 | 插件页面样式是否代码层禁止 | 不禁止：复用系统组件与样式是**规范**，允许插件自建 class/样式，只要求不重定义设计变量、不复制既有组件样式 | 已定（用户确认） |
| D-12 | 清单 `actions` 段的组名字段 | 统一用 `key`（与 `src/actions/registry.mjs` 的 `normalizeGroup` 一致），不叫 `group`，避免与「组」的 UI 概念混淆 | 已定，进规格 §2.2 |
| D-13 | 插件没传 `deps.actionRegistry` 时动作注册失效 | 内核自己兜底：`deps.actionRegistry ?? { registerPluginGroup, unregisterPlugin }`，`registerPluginActions` 仍要求恰好一个组 | 已定，进规格 §2.4 |
| D-14 | 桥接侧 `askAgent`/`agentSession` 真实实现 | X1 只完成内核面与桩测试；桥接的 Agent 实现随 X4（soulkit 写回、黑话提炼）落地，X4 之前声明 `agent:ask` 的插件在运行期拿不到可用的 `ctx.agent` | 已定，X4 收口 |
| D-15 | 内核与清单的动作一致性校验失败处理 | 整个插件判 `invalid`（与提示词块同一规矩），不是只丢动作 | 已定 |
| D-16 | 记忆插件的数据落法 | 单个 `state/plugins/memory/store.json`（经 `ctx.state`），桶形状沿用旧 `topics/thoughts/impressions/rules` | 已定，进 `MEMORY_SUBSYSTEM.md` §3 |
| D-17 | 记忆工具名 | 组名 `memory_tools`、6 个 op 名沿用旧工具名，模型侧的调用方式不变 | 已定 |
| D-18 | 记忆页保留哪些控件 | 只保留会话选择、四类条目、增删改清、会话管理；provider 选择 / 预热 / ingest 面板随概念一起删除 | 已定 |
| D-19 | `admin` 的 `owner_group_rule` | 删除；长期规则由记忆插件的控制台页维护，AI 侧不再有改规则的入口 | 已定 |
| D-20 | 旧数据文件 | `state/local-memory.json` 一次性搬到 `state/plugins/memory/store.json` 后删除；不写迁移脚本、不留只读兼容 | 已执行 |
| D-21 | 记忆相关测试 | 删 `test-memory-ingest` / `test-memory-tools` / `test-conversation-rules`，新增 `test-owner-peek`；提示词金样同批重生成 | 已定 |
| D-22 | 插件控制台路由的路径形态 | 内核只做精确路径匹配，没有 `:id` 动态段；黑话插件的词条 id 一律放 body，路径固定为 `/plugin-api/slang/entries/{update,delete,batch}` | 已定 |
| D-23 | 平台能力位是否随功能一起删 | 保留：`profiles/platforms/qq/platform.yml` 的 `memory`/`slangQuery`/`slangSubmit` 是平台声明（这个平台有没有这个能力），由插件动作组的 `requires` 消费；`test-audit-security-mcp` 的死声明检查把 `builtin-plugins/*/plugin.json` 的 `requires` 算作消费方 | 已定 |
| D-24 | 插件状态文件名 | `ctx.state` 的名字必须匹配 `/^[a-z0-9][a-z0-9-]{0,40}$/`，带点的 `store.json` 非法；插件统一用 `'store'`（内核补 `.json`） | 已定 |
| D-25 | 插件块的 `maxChars` 必填 | 清单 `prompt.blocks[]` 的 `maxChars` 是必填项（1–20000），两个内置插件都写 20000，避免上层配置调大后被块级上限掐住 | 已定 |
| D-26 | 提示词金样 | `core-slang` 删除后唤醒文本变化，`test-prompt-golden` 同批 `--capture` 重生成 | 已定 |
| D-27 | soulkit 记忆块 id | 用 `soulkit`（与插件同名），不叫规格里拟的 `soulkit-memory`；块只声明 `profiles: ["context"]`（唤醒前导段），不需要 `wake` | 已定 |
| D-28 | 插件钩子的返回形状 | `activate` 必须返回 `{ hooks: {...}, dispose? }`；直接把钩子平铺在返回值上会被内核忽略（实施中踩过一次，已在插件里改正） | 已定 |
| D-29 | soulkit 插件是否入仓 | 不入库：`plugins/` 被 `.gitignore` 忽略，soulkit 是外部安装插件；仓库里没有依赖它的测试，验证靠内核 + 桩 fetch 的手工链路 | 已定 |
| D-30 | soulkit 写回默认值 | `ingest.enabled` 兼容旧运行态取 `true`（此前 `memory.ingest.enabled` 为 true），其余取默认；关闭时一行都不发 | 已定 |
| D-31 | 控制台预览夹具的残留 | `scripts/console-ui-fixture.mjs` 删除全部记忆/黑话路由与种子，`console-ui-contracts.json` 与 `console-ui-suite.mjs` 同批删用例；`scripts/fixtures/console.before.html` 是规范声明保留的历史快照，不动 | 已执行 |
| D-32 | 页面草稿保持用例的去处 | 黑话页删除后，该用例没有等价页面可测（调度页的编辑器在弹窗里），直接删除而不是换成别的页面凑数 | 已定 |
| D-33 | 运行时验收方式 | 不重启用户进程，改用内核直连脚本验证 `builtin-plugins/` + `plugins/` 的加载、块注册、人格 provider 与钩子；控制台目检留给用户重启后确认 | 已定 |
| D-34 | 人格管理面归属 | 人格卡管理仍留在核心（控制台「人格与角色」页 + `/api/persona*`/`/api/personas*`）：内核有 provider 抽象，管理面是内核能力；soulkit 插件页面只做连通性与状态 | 已定，规格 §5 已同步 |
| D-35 | 插件页外观 | 我第一版把两个插件页重新设计成卡片 + 说明文字，用户要求「页面保持原样、不要多此一举地重新设计」；已把旧页面的 DOM、组件调用与样式原样搬进插件包，只改 import 前缀与接口前缀 | 已改，召回旧页面源码（`6e335b0^`）重做 |
| D-36 | `#ext/<id>` 外壳 | 原 `pages/ext/page.html` 套了 `card` + 插件 id/名称 + 「插件详情」按钮 + 空态文案，用户判定「非常难看且突兀」；已删到只剩一个 `iframe.ext-frame`，高度按内容区实测撑满（最小 320px），无插件时整块隐藏、不显示任何文字 | 已改，`HTTP_BOUNDARY.md` 与 `PLUGIN_KERNEL.md` 同批写明「只有 iframe」 |
| D-37 | 主题同步 | iframe 内的 `theme-boot.js` 只在加载时读一次 `localStorage`，切主题后不跟随；改为父页面 `apply()` 把 `data-theme` 写进 iframe 文档（同源，try/catch 兜未加载），`ext/page.js` 也做一次首帧同步 | 已改 |
| D-38 | 侧栏图标 | `ui.menus[].icon` 原来只收字形，插件没法带图标文件；内核放宽为「字形（≤4 码元）或包内 `.svg` 相对路径（≤32 KiB）」，控制台按后缀渲染 `<img class="nav-icon nav-icon-img">`；记忆/黑话恢复历史字形 `◍`/`▤` | 已改，`PLUGIN_KERNEL.md` §2 同批 |
| D-39 | 插件页高度 | 第一版给 iframe 固定 `height:calc(100vh - 120px)` 并在页内滚动，用户明确「插件自定义页内高度默认不应该是固定的（除非插件页面自己固定高度）」 | 改为 iframe 高度等于插件页文档的实际高度：`public/console/js/plugin-frame.js` 在 load 后读 `contentDocument.scrollHeight`，用 `ResizeObserver` 跟随内容变化，`MIN_HEIGHT=320` 兜底；滚动交给内容区，页内不再出现第二条滚动条 | 已改 |
| D-40 | 插件页宽度 | 插件页的卡片只有内容区一半宽。根因是宿主 `index.html` 把各页 section 放在 `.grid`（两列）里，`#section-ext` 是 `display:contents`，插件页的一级元素直接成了两列网格项；插件作者不该知道这套栅格 | `layout.css` 增 `#section-ext > * { grid-column:1/-1 }`，由宿主保证插件页一级元素占满整行 | 已改，见 `PLUGIN_KERNEL.md` §8 |
| D-41 | 插件页间距与首行网格 | 卡片之间没有 22px 间隙、第一张卡被压到 76px。根因是 `body.console-embed` 只把 `body` 改回 `block`，既丢了 `.grid` 的 `gap`，又留下了外壳的 `grid-template-rows: var(--topbar-h) minmax(0,1fr)` | 改成单栏网格：`grid-template-columns:minmax(0,1fr)`、`grid-template-rows:none`、`gap:22px`、`align-content:start`；留白仍由宿主 `main` 提供，插件页首张卡与系统页首张卡同一条线 | 已改 |
| D-42 | 插件页高度跟随 | `ResizeObserver` 只在尺寸变化时回调，插件页「先挂空壳、再由自己的脚本填内容」时会停在 320px 并把内容裁掉 | `plugin-frame.js` 再加 `MutationObserver`（盯 `body` 子树）与 `0/120/400/1200ms` 四次补测，滚回内容区、页内不再截断 | 已改 |
| D-43 | 插件页路由 | 原方案把每个插件塞进共用页 `#ext/<id>`，面包屑与标题都是「插件页面」，切换动画也套不到插件内容；用户要求「每个插件页单独作为侧栏页面注册」 | 新增 `router.registerConsolePage(id, meta, hydrate)`：插件页有自己的 hash `#<插件 id>`、自己的 section（挂进 `#mainContent > .grid`）、标题取 `name`、说明取 `description`、面包屑取菜单分组，和内置页同一套路由/标题区/切换动画；删除共用 `pages/ext/` 与 `#section-ext` | 已改，`test-console-static.mjs` 的「仅运行时页面」约定同步去掉 |
| D-44 | 弹窗挂载 | 插件页在 iframe 里，遮罩 `position:fixed` 只盖住 iframe；用户指出「弹窗背景不该只占满 iframe，挂载位置本身就不对」 | 照系统约定处理：遮罩仍写在插件页 HTML，`modal.js` 的 `openModal()` 打开时把节点搬到控制台 `document.body`（同源），关闭时搬回原文档；Esc 在父/子文档两边监听，样式沿用控制台的 `modal.css`/`form.css` | 已改 |
| D-45 | 黑话页介绍卡 | 页首那张「群聊黑话 / 网络用语库」说明卡与标题区重复 | 删除该卡与 `#slangCards` 挂载点，状态位 `#slangMsg` 移到词库卡标题行 | 已改 |
| D-46 | 插件详情页布局 | 详情页原本是一张大卡（页头、标签条、正文都在卡里），「界面」标签还把插件页包在 `detailSectionHtml` 里 | 拆成两张卡（页头+标签条 / 标签正文）；「界面」标签下第二张卡整体让位，插件页直接铺在内容区、不套卡片 | 已改 |

| D-47 | 插件页底部空白 | iframe 高度取 `scrollHeight`：插件页内容比视口短时 `scrollHeight` 等于视口（body 是单栏网格），量出来的高度永远偏大，底部多一段空白；内容再变少也不会自动缩回 | 改成量「内容底边」：沿 `body` 取最后一个可见块的下沿（跳过 fixed/hidden、穿进 `display:contents`），再加 `padding-bottom`；补 `fonts.ready` 与 2.4s/4s 两次补测 | 已改，实测切到「已确认」标签后 iframe 从 3219px 收到 1134px，卡片底边 1126px |

| D-48 | 插件图标在暗色主题下看不清 | 插件图标用 `currentColor` 画，但控制台原来用 `<img src="data:...svg">` 显示——`<img>` 里的 `currentColor` 退化成黑色，暗色主题下糊进背景（用户截图确认）。中途试过 mask 剪影，但图标是「底色块 + 图形」的 app 图标，mask 会把它压成纯色方块 | 新增 `public/console/js/icons.js`：`data-icon-src` 占位由它内联成 svg（data URL 自己 base64 解码，因为 CSP 是 `connect-src` 受限），颜色随所在容器；png/jpg/webp 退回 `<img>` 原色显示。`tile` / `icon-block` / 侧栏插件图标三处统一走这条路 | 已改，实测暗色主题图标为 `rgb(243,246,251)`、浅色主题为深色 |

| D-49 | 图标实现分散在 tile / icon-block / 侧栏三处 | 同一套「图标位」被三份代码各写一遍，尺寸与兜底规则互不一致（36/32/18px、68%/62%/100%），插件卡图标因此比其他卡片小一圈 | 新建 `public/console/components/icon/{icon.js,icon.css}`：来源四种（glyph / svg / src / font class）、尺寸四档（xs 18 / sm 24 / md 32 / lg 36）、`chip` 决定外框；svg 内联、位图 `<img>`、兜底字形弱化一档。tile、详情页头、侧栏三处改为调用它，删除 `components/icon-block/` 与 `js/icons.js`，`tile-icon` 样式一并移除 | 已改，实测插件卡与平台卡图标同为 36×36、svg 在暗色 `rgb(243,246,251)` / 浅色 `rgb(41,48,68)` |

| D-50 | 侧栏两套元素 | 系统项写在 `index.html`，插件项由 `renderPluginNav` 追加，两套 `<button>` 结构（图标字号、选中态颜色、aria 属性）稍有出入就露馅；用户指出「不要重复造轮子/多此一举」并要求插件项排在系统项之后 | 侧栏只留一份数据源 `public/console/js/nav.js`：`NAV_GROUPS` + `BUILTIN_NAV`（12 项带 `order`）+ 唯一 `navItemHtml`，`index.html` 只剩空 `nav#mainNav`，首屏与插件增删都由 `renderNav` 整块重绘；插件项 `order` 落同一条轴、缺省排同组系统项之后 | 已改，`test-console-static` / `test-scheduler` / `test-voice` 改为读这份数据源 |

| D-51 | 插件页重复标题 | 插件页有自己的标题，外壳又按 `name`/`description` 注入一套标题与说明，页首出现两套文案（用户截图指出多余） | `#<插件 id>` 页面只放撑满内容区的 iframe，不再注入标题区与说明；面包屑仍取菜单分组，`page-heading` 由插件自己做主 | 已改，D-43 里「标题取 `name`、说明取 `description`」随之作废 |

## 3 未决问题

- 暂无。阶段② 的开口问题（`conversation-rules` 的剩余使用者、黑话研究结果是否进 `skills`）已随 X2/X3 收口：前者随文件删除消失，后者维持「只进词库」。
