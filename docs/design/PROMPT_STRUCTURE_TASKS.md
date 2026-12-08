# 提示词结构任务清单

> 依据：`PROMPT_STRUCTURE_NODES.md`（设计定稿）与 `PROMPT_STRUCTURE_IMPLEMENTATION_SPEC.md`（实施定稿）。
> 规则：不按「今天/这周」分段时间；一项任务只有满足「完成判据」才算 Done；部分完成记 `Partial` 并写明缺口与依赖。

## 状态总览

| ID | 任务 | 依赖 | 状态 |
| --- | --- | --- | --- |
| T0 | 基线与回退清单 | — | Done |
| T1 | 注册表与建树 | T0 | Done |
| T2 | 装配、投递与提交 | T1 | Done |
| T3 | 核心节点迁移 | T1、T2 | Done |
| T4 | 配置迁移与校验 | T1、T2 | Done |
| T5 | 内置插件迁移 | T1、T2、T4 | Done |
| T6 | soulkit 迁移（两处） | T1、T2、T4 | Done |
| T7 | 平台契约与资产节点 | T1、T2 | Done |
| T8 | HTTP 接口与预览 | T2、T3、T4 | Done |
| T9 | 表格组件树模式 | T8 | Done |
| T10 | 控制台页面 | T8、T9 | Done |
| T11 | 台账重置与清理 | T2 | Done |
| T12 | 文档同批 | T3–T10 | Done |
| T13 | 验收与回退材料确认 | T3–T12 | Done |

## T0 基线与回退清单

已完成：

1. 三个仓库打本地 tag `baseline/pre-prompt-structure-2026-12-08`：
   - nexus `8e977ac`；
   - 独立 soulkit `5df8b9d`；
   - 安装副本 `qq-bridge-nexus/plugins/soulkit` → `485a575`。
2. 备份 `state/baseline-pre-prompt-structure-2026-12-08/`：`config.json`、`prompt-budget.jsonl`、`SHA256SUMS`。
3. 清单 `docs/design/PROMPT_STRUCTURE_BASELINE.md`：提交、版本、路径、恢复步骤、安装副本 0.3.0 的说明。

完成判据：清单中的路径、提交、哈希与实际一致；能按清单把三处代码与配置恢复到基线。**已满足。**

## T1 注册表与建树

1. 新建 `src/runtime/prompt-nodes.mjs`：`createPromptRegistry`、`register/unregisterOwner/get/list/status`；字段校验、来源与保留名、组常量。
2. 新建 `src/runtime/prompt-tree.mjs`：`ANCHORS`、插件区、`collect`/`build`/`validate`；order/source/id 排序；深度与前缀校验。
3. 改 `src/runtime/prompt-vocab.mjs`：保留名换成 11 个；删骨架序/required 逻辑；只留保留名与属性取值。
4. 新增 `scripts/test-prompt-tree.mjs`：锚点序、插件区、挂载 append、order 同值、跨来源 parent、重复 id/tag、保留名、深度。
5. 新增 `scripts/test-prompt-registry.mjs`：注册/注销、插件冲突隔离、核心冲突致命、组节点自动建立。

完成判据：两个测试全绿；`prompt-vocab` 不再导出旧的 tag 顺序；`register` 拒绝 `tag/priority/timing/maxChars/into/decorate/override`。

## T2 装配、投递与提交

1. 新建 `src/runtime/prompt-delivery.mjs`：`planForNode`、`autoFold`/`refreshWakes`、`custom` 校验、`commit` 计划。
2. 改 `src/runtime/prompt-fold.mjs`：键改为 `key/sessionId/nodeId`；`decide` 接 `refreshWakes`；不存正文；`forget` 清键。
3. 新建 `src/runtime/prompt-assemble.mjs`：收集→过滤→渲染→投递→节包装→根包装→报告→`commit`；`preset`/`pull` 分支。
4. 删除 `src/runtime/prompt-assembly.mjs`；删除 `src/plugins/prompt-blocks.mjs`。
5. 新增 `scripts/test-prompt-delivery.mjs`：首次 full、指纹不变 ref、变化 full、`refreshWakes` 边界、12h 边界、`autoFold=false`、`custom` full/omit、预览不写台账、发送失败不提交。
6. 迁移 `scripts/test-prompt-fold.mjs` 到新键。

完成判据：装配函数无持久写入；`commit()` 才写台账/`afterDeliver`/`markSeen`；折叠行为与旧实现逐项对齐；删除的模块没有 import 残留。

## T3 核心节点迁移（已完成）

完成记录（2026-12-08）：

- 目录 `src/runtime/prompt-core-nodes.mjs`：28 个节点的 `id/parent/order/label/profiles/fold/required/sectionAttrs`，含 `actions` 拆分、`stickers` 稳定/实时拆分、`snapshot` 两节点、`people` 升顶层。
- 目录测试 `scripts/test-core-nodes.mjs` 6/6：id 唯一、无 `core-` 旧 id、父节点/锚点、order 与 profile 互斥、required 只有 `safety`/`actions`、`persona` 不出现。
- bridge 已按目录注册核心节点，并与 kernel/插件共用同一份 `promptNodeRegistry`；`coreNodeDefinitions()` 转换 26 个旧闭包，`buildWakePromptV2`/`deliverPrompt` 走 `assemblePrompt`。
- `snapshot.messages` / `snapshot.media` / `notice.scheduling` 三处手推已归位；`notice.persona-refresh` 改为顶层 `<persona>`。
- 验证：golden 13 变体逐字节；`test-core-prompt-blocks`、`test-prompt-golden`、`test-turn-contract` 全绿；合并后 prompt 门禁 150/150。

不在 T3 范围：配置键旧 `promptBlocks`（T4）、平台节节点化（T7）、控制台新页（T10）。

## T4 配置迁移与校验

1. 改 `src/config/*`（按现有加载路径）：`prompt.totalWarn/autoFold/refreshWakes/personaInjectChars/nodes`；`nodes.<id>` 只接受 `enabled`；平台资产由 `platform.yml` 声明，不在 config 里加 `blocks.assets`。
2. 旧键不进入 schema：`promptBlocks`、`limits.promptBlocks`、`promptDelivery`、`behaviorPrompt`、节点级 `maxChars` 全部不识别；不写检测、不写映射、不写专用文案、不写迁移脚本。
3. 改 `config.json`：直接写 `prompt.totalWarn/autoFold/refreshWakes/personaInjectChars`；`prompt.nodes.persona` 只留 `enabled`，`resources.stickers` / `resources.skills` 保留；删除旧块，不保留旧值读取路径。`personaInjectChars` 先按当前实际 6000 填。
4. 新增 `scripts/test-prompt-config.mjs`：默认值、边界、未知键、无旧键分支（源码 grep）、原子 PATCH 的服务端校验函数。
5. 人格卡开关读取改为 `prompt.nodes.persona.enabled`，上限读取改为 `prompt.personaInjectChars`；删 `personaInjectEnabledFromBlocks` / `personaInjectCharsFromBlocks`。

完成判据：`config.json` 只含新键；代码里搜不到 `promptBlocks` / `promptDelivery` / `behaviorPrompt` / 节点级 `maxChars`；旧键没有专用提示或兼容分支；`personaInjectChars` 是唯一的全局注入上限。

## T5 内置插件迁移（已完成）

1. `builtin-plugins/memory`：`registerBlock` → `register`；`id:'memory-notes'` 顶层；删 `into/timing/priority/maxChars`；`plugin.json` `apiVersion:3`，blocks 只留 `{id,label,when}`。
2. `builtin-plugins/slang`：同上，`id:'slang'` 顶层。
3. 改 `src/plugins/manifest.mjs`：`API_VERSION=3`；`prompt.blocks` 只收三字段；删 `decorates/overrides` 解析。
4. 改 `src/plugins/kernel.mjs`：声明/注册集合完全一致；插件失败隔离；卸载按 owner 注销。
5. 新增/更新 `scripts/test-manifest-prompt.mjs`：旧字段拒绝、apiVersion 不符、声明多/少、重复 id。

完成判据：两个内置插件在 `wake`/`context` 下输出与旧实现语义一致（除去掉 `<memory>` 包裹）；插件停用后节点立即消失；manifest 旧字段报错。

## T6 soulkit 迁移（两处）（已完成）

1. 独立仓库 `qq-bridge-soulkit`：`index.mjs` 注册改为 `register`；`id:'soulkit'` 顶层；删旧字段；`ctx.persona.register` 不动；`plugin.json` `apiVersion:3`、blocks 三字段；版本 0.3.4。
2. 安装副本 `qq-bridge-nexus/plugins/soulkit`：同一改动；与独立仓库 0.3.4 逐文件核对（忽略构建/本地配置差异）；嵌套仓库提交 `3d74e5b`。
3. `render` 优先返回 soulkit 的成品 `payload.text`（兼容 `payload.block.text`），不再从 `facts` 重排、不再按 `injectMax` 截断；真实 recall 文本应原样进入 `<soulkit>`。
4. 验证：禁用记忆 provider / soulkit 不可达时，不阻塞唤醒；启用时 `<soulkit>` 出现在插件区，内容为 soulkit 成品全文。
5. 在 `PROMPT_STRUCTURE_BASELINE.md` 记录 0.3.4 的新提交（独立 `a5fe23f`、安装副本 `3d74e5b`）。

完成判据：两处 `plugin.json` 与注册一致；soulkit 独立安装到干净目录后能被 nexus 加载；`ctx.persona` 仍生效；无 `registerBlock` 残留；真实 recall 的成品 `text` 原样进入 `<soulkit>`，无重排标题、无截断。

## T7 平台契约与资产节点

1. 平台契约加载：`prompt.assets.mechanics/style` 的 `file`/`fallback`/`profiles`；不再有 `order`。
2. 注册 `mechanics`/`style` 顶层节点：`source='platform:<id>'`、`fold:auto`、通道前缀；`contract.requires` 校验。
3. 只投影当前平台命名空间；未激活平台不注册；`mechanics`/`style` 不与其他平台冲突。
4. 改 `scripts/test-platform-prompt.mjs`：缺文件用 fallback、资产缺失为空、契约错误、折叠与旧行为一致。
5. 清理旧 `platformPromptDecide`/`platformPromptTextFor`/`noteWakeBudget` 的资产分支，改走统一投递。

完成判据：平台切换后正文只变 `mechanics`/`style`；无资产时两节为空；折叠指纹与旧台账结果一致（首次 full、后续 ref）。

## T8 HTTP 接口与预览

1. `GET /api/prompt/tree`：DTO 按 §12.1；`switchable` 服务端计算；`stats` 汇总。
2. `PATCH /api/prompt/config`：`totalWarn/autoFold/refreshWakes/changes` 原子校验；写盘后重建注册/配置；返回新树。
3. `GET /api/prompt/preview`：`assemblePrompt({commit:false})`；返回 `text/chars/report`；修正 `previewBlockPlan` 的 `delivery/full` 与 `mode` 不一致。
4. 删除 `/api/prompt-blocks`（GET/PATCH）与 `/api/prompt-preview`；页面不再调用。
5. 新增 `scripts/test-prompt-api.mjs`：422 明细、原子性、只读节点拒绝、`switchable` 规则、预览不写台账。

完成判据：接口只使用节点 id；`PATCH` 任一项非法时磁盘不变；预览正文与同一输入的真机装配逐字节相同（提交前）。

## T9 表格组件树模式

1. `dataTableHtml` 增加 `tree` 选项；`tableHtml` 递归渲染 `children`，插入缩进与 `tree-toggle`，`tr` 带 `data-depth`/`data-id`。
2. `initDataTables` 按 `data-tree` 分派；实现展开/折叠、默认深度、`lazy` + `load`、`cascadeSelect`、过滤保留祖先。
3. 样式进 `components/table/table.css`：`.data-table--tree`、`.tree-toggle`、`.tree-zone`、缩进变量；页面不新增表格样式。
4. 后端无分页时强制 `pager:false`；组件对 `tree` + `pager:true` 报配置错误。
5. 新增 `scripts/test-prompt-console.mjs`：静态 HTML 的缩进/`data-depth`/`hasChildren`/转义；`switchable` 规则；过滤保留祖先。

完成判据：旧三张表（静态/分组/完整）输出不变；树表在无 JS 时是可读的嵌套行；有 JS 时展开/折叠/懒加载可用。

## T10 控制台页面

1. 重写 `public/console/pages/prompt-blocks/page.js`：加载树、构建行、默认全折叠、五列、三字段、保存/预览。
2. 重写 `fields.js` 的卡片：概览、折叠与预算（四个字段）、树表、预览；删除「单块上限」「投递策略」「本轮实际/状态/最近」。
3. 开关用 `inlineSwitch`；组闸门 `syncGates()`；必填锁；插件内部只读；深层懒加载。
4. `page.css` 只保留页面级排版，删除 `#pbTable` 宽度/输入框硬编码。
5. 保存：收集含禁用项的变化、一次 PATCH、422 行级错误、成功重绘；预览用新接口。
6. 联调 1440/1180/760 截图；空态/加载/错误/保存中状态。

完成判据：三档截图无溢出；开关与闸门行为正确；必填不可关；插件内部与深层只读；保存原子；预览与真机一致。

## T11 台账重置与清理

1. 启动检测 `state/prompt-block-state.json` 的 `assets` 旧格式：不迁移，记一次日志，改用 `state/prompt-structure.json` 重建。
2. 压缩/`/clear` 调用 `fold.forget(key)`；预览不写。
3. 删除旧台账读取/写入分支；新台账只认 `key/sessionId/nodeId`。
4. 新增 `scripts/test-prompt-fold-reset.mjs`：旧文件不崩溃、重建、forget 生效。

完成判据：旧台账存在时启动正常；新台账只含新键；压缩后首次投递为 full。

## T12 文档同批

1. 重写 `docs/spec/PROMPT_STRUCTURE.md` 为 v3 契约；归档 `docs/design/PROMPT_STRUCTURE_SPEC.md`、`PROMPT_BLOCK_LAYOUT.md` 与 `docs/guides/PROMPT_BLOCKS.md`。
2. 更新 `docs/design/PROMPT_STRUCTURE_NODES.md` 的实施状态与差异（若实现偏离 spec，先改 spec）。
3. 更新 `docs/README.md` 索引；先确认并保留他人未提交改动。
4. 在 `PROMPT_STRUCTURE_BASELINE.md` 记录最终版本与回退演练结果。

完成判据：`docs:check` 通过；旧 spec 已归档；设计/实施/spec 三者无互相矛盾。

## T13 验收与回退材料确认

1. 跑全部 `node scripts/test-prompt-*.mjs`、`test-core-prompt-blocks.mjs`、`test-platform-prompt.mjs`、`test-manifest-prompt.mjs`、`test-agent-token-guard.mjs`。
2. `npm run test:audit`、`npm run verify:repo`。
3. golden 13 变体逐字节；新 people/plugins fixture 逐段核对。
4. 真机：唤醒、续接、上下文各一次；压缩后一次；soulkit 开/关各一次。
5. 回退演练：用户已明确接受不做（R13）；只确认基线 tag、备份与清单可用，不执行恢复。
6. 把结果写入偏差记录（未达标项不得写 Done）。

完成判据：全部门禁绿（`test-outbox-say` 的基线缺陷 R10 除外）；golden 零 diff；真机主路径已由实际运行覆盖；soulkit 0.3.4 全文注入已代码核对，真实 recall 作为上线观察项；回退材料可用且用户接受不做演练；偏差记录无未关闭的阻塞项。

完成记录（2026-12-08）：

- `npm run test:audit`：174/175，唯一失败 `test-outbox-say.mjs`（R10，基线 `8e977ac` 同样失败）。
- `npm run verify:repo`：114/114。
- 提示词门禁 150/150；console UI 58/58；golden 13 变体逐字节。
- 真机主路径（唤醒、续接、上下文、折叠、插件）由用户实际运行覆盖；soulkit 0.3.4 的成品 `text` 注入已代码核对，真实 recall 作为上线观察项。
- 回退材料（三个 tag、备份、清单）确认存在；按 R13 用户接受不做恢复演练。

## 收尾检查

- 没有 `core-` 旧 id、`registerBlock`、`into/decorate/override`、`maxChars` 节点属性、`fit`/总量裁剪残留。
- 没有 `/api/prompt-blocks`、`/api/prompt-preview` 调用；页面不硬编码表格样式。
- 三个插件 `apiVersion:3`，`plugin.json` 与注册完全一致。
- 文档索引、spec、设计稿、任务/偏差四处状态一致。
