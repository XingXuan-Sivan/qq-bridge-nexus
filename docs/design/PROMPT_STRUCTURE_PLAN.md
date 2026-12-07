# 提示词体系重构 · 执行计划

> 状态：✅ 已完成（2026-11-30）｜B0–B8 全部批次已实施并提交：`6e7f019`（轮一：B0+B1+B2+B2b）/ `ac082e0`（轮二：B3+B4）/ `bab1599`（B5）/ `dab359f`（B6）/ `a450852`（B7）/ 末笔（B8：门禁收口与文档）／收尾追加 T41–T43：行为指标台账与审计脚本
> **历史记录：B0–B8 的已完成批次，不再是当前提示词结构的实施依据；当前设计与实施见 [`PROMPT_STRUCTURE_NODES.md`](./PROMPT_STRUCTURE_NODES.md) 与 [`PROMPT_STRUCTURE_IMPLEMENTATION_SPEC.md`](./PROMPT_STRUCTURE_IMPLEMENTATION_SPEC.md)。**
> 设计：[`PROMPT_STRUCTURE.md`](../spec/PROMPT_STRUCTURE.md)　规格：[`PROMPT_STRUCTURE_SPEC.md`](./PROMPT_STRUCTURE_SPEC.md)

这份文件有两个用途，缺一不可：

1. **任务清单**——防止漏活。每项都有编号、依赖、涉及文件、完成判据；做完打勾，判据没验过不算完成。
2. **偏差记录**——防止走偏。计划与现实不符时，**先改这张表再改代码**；没有记录的偏差视为返工。

---

## 1. 任务清单

状态列：`☐ 未开始` / `◐ 进行中` / `☑ 完成` / `✗ 取消（须在偏差表说明）`

### 批次 B0 · 止血（不改结构，只让门禁变绿）

| ID | 任务 | 依赖 | 涉及文件 | 完成判据 | 状态 |
| --- | --- | --- | --- | --- | --- |
| T01 | `verify-adaptation.mjs` 的 `allowedProfiles` 改为从 `PROMPT_BLOCK_PROFILES` 取，删掉 `['wake','context']` 硬编码 | — | `scripts/verify-adaptation.mjs:592` | 该检查不再报 `continuity`；`--layer repo` 少一条红 | ☑ |
| T02 | 四条折叠行去掉工具参数语法（`op=get_prompt` / `op=send_sticker`），改为纯陈述；取回指令暂留一句无害表述 | — | `src/runtime/prompt-texts/notices/identity.mjs:58-73` | `check-text-ownership.mjs` 绿；`test-prompt-golden` 用 `--capture` 重建并人工核对 diff 只有这 4 行 | ☑ |
| T03 | `docs/README.md` 索引修正：两处指向不存在的 `PROMPT_LAYERS.md` 的行改为本三件套，并补「实施规格 / 执行计划」两个路由行 | — | `docs/README.md` | `grep -n "PROMPT_LAYERS" docs/README.md` 零命中；三份文档都能从索引点开 | ☑ 2026-11-30 |

> B0 是唯一一批允许「先上线、后结构」的改动：它只消除两条红灯与一处索引谎言，不引入任何新概念，`git revert` 是干净的回退点。

### 批次 B1 · 词表与解析

| ID | 任务 | 依赖 | 涉及文件 | 完成判据 | 状态 |
| --- | --- | --- | --- | --- | --- |
| T04 | 写 `prompt-vocab.mjs`：`PROMPT_TAGS`(12) / `OUTER_TAG` / `DELIVERY_TAGS` / `TAG_ATTRS` / `isPromptTag` / `isReservedTag` / `assertTagName` | — | 新 `src/runtime/prompt-vocab.mjs` | 单测：顺序即输出顺序；保留名判定覆盖 13 个 | ☑ |
| T05 | 写 `prompt-markup.mjs`：一次线性扫描 + 行号 + 12 个错误码，不抛异常 | T04 | 新 `src/runtime/prompt-markup.mjs` | `scripts/test-prompt-markup.mjs` 全绿；10KB 文本 < 5ms | ☑ |
| T06 | 写 `scripts/test-prompt-markup.mjs`：12 个错误码各一例 + 两模式差异 + 行号断言 | T05 | 新脚本 | 全绿 | ☑ |
| T07 | 写 `scripts/check-prompt-vocab.mjs`：`PROMPT_TAGS` 与 DESIGN §4.3 表格、`WAKE_PARTS` 三处一致 | T04 | 新脚本 | 全绿；故意改一处能让它红 | ☑ |

### 批次 B2 · 装配器（结构上线，顺序不变）

| ID | 任务 | 依赖 | 涉及文件 | 完成判据 | 状态 |
| --- | --- | --- | --- | --- | --- |
| T08 | 写 `prompt-assembly.mjs`：`WAKE_PARTS` / `assembleParts` / `clipToBoundary` | T04,T05 | 新 `src/runtime/prompt-assembly.mjs` | `scripts/test-prompt-assembly.mjs` 全绿 | ☑ |
| T09 | 写 `scripts/test-prompt-assembly.mjs`：同 tag 合并只包一次、空组不出标签、`missing` 记录、外层唯一、输出可被自己解析 | T08 | 新脚本 | 全绿 | ☑ |
| T10 | `prompt-blocks.mjs` 的 `render()`/`renderProfileSync()` 改为 `renderParts()`，保留 `slot` 排序语义（映射成 tag 内 priority） | T08 | `src/plugins/prompt-blocks.mjs` | `test-prompt-registry.mjs` 改写后全绿 | ☑ |
| T11 | `registerCoreBlocks()` 全部 `slot:` → `tag:`（28 个块，其中 wake 档 25 个） | T10 | `src/bridge.js:2259-2440` | `grep -n "slot:" src/bridge.js` 零命中 | ☑ |
| T12 | `deliverPromptNow` 的 7 处 `+=` 收成一次 `assembleParts`（快照 / 调度 / 黑话 / 插件 / 媒体全部 part 化） | T10,T11 | `src/bridge.js:14357-14414` | 一次真实唤醒的 `prompt-budget.jsonl` 与预览一致（±0） | ☑ |
| T13 | `withSlangContext` 不再前置拼接，改为 `{ tag: 'memory' }` 的 contributor | T12 | `src/bridge.js:3336-3346` | 黑话出现在 `<memory>` 内 | ☑ |
| T14 | 重建黄金夹具：`test-prompt-golden.mjs` 改逐块断言 + 全文快照，`--capture` 重生成 | T12 | `scripts/test-prompt-golden.mjs`、`scripts/fixtures/wake-prompt-golden.json` | 全绿；diff 只体现「加了标签、少了 `【】`」 | ☑ |
| T15 | `prepare` 期一次性把 28 个块的空正文补齐（`core-skills`/`core-stickers` 归 `<resources>`），确认每类至少一个贡献者 | T11 | `src/bridge.js` | 预览里 12 个 tag 除 `plugin` 外都非空 | ☑ |

### 批次 B2b · 顺序调整（单独一批，可单独回退）

| ID | 任务 | 依赖 | 涉及文件 | 完成判据 | 状态 |
| --- | --- | --- | --- | --- | --- |
| T16 | 改 `PROMPT_TAGS` 顺序为 `notice→identity→persona→safety→mechanics→style→situation→memory→resources→snapshot→actions→plugin` | T15 | `src/runtime/prompt-vocab.mjs` | 黄金夹具按新序重建；用 3 条真实会话（群/私聊/被 @）对比新旧全文，逐段记录差异 | ☑ |
| T17 | 顺序回放评审：把新旧全文并排贴进评审记录，确认无「安全约束后移」「唤醒原因消失」 | T16 | 新增 `docs/_internal/prompt-order-review.md` | 三条会话各一段结论 | ☑ |

### 批次 B3 · 平台资产

| ID | 任务 | 依赖 | 涉及文件 | 完成判据 | 状态 |
| --- | --- | --- | --- | --- | --- |
| T18 | `mechanics.md` / `.default.md` 标签化（4 节 → 4 个标签 + 两层） | T05 | `profiles/platforms/qq/*.md` | 两份逐字节一致；`parseMarkup` 零错 | ☑ |
| T19 | `style.md` / `.default.md` 标签化（11 节 + 低频 4 节下沉 `<ondemand>`） | T18 | 同上 | 同上 | ☑ |
| T20 | `platform.yml` 加 `prompt.format: 2` 与 `prompt.contract`；`platform.schema.json` 同步 | T18 | `profiles/platforms/qq/platform.yml`、`profiles/schemas/platform.schema.json` | `test-platform-schema.mjs` 绿 | ☑ |
| T21 | `parsePlatformPrompt` 换解析器；`format` 判定；旧 `<!-- section:` 报 `legacy-format` | T18 | `src/user-side/prompt.mjs:92-107` | 单测：三种 format 各一例 | ☑ |

### 批次 B4 · 契约与校验面

| ID | 任务 | 依赖 | 涉及文件 | 完成判据 | 状态 |
| --- | --- | --- | --- | --- | --- |
| T22 | 写 `prompt-contract.mjs`：`DEFAULT_CONTRACT` / `mergeContract`（并集）/ `checkContract` | T05 | 新 `src/runtime/prompt-contract.mjs` | `scripts/test-prompt-contract.mjs` 全绿 | ☑ |
| T23 | 写口改造：语法错抛 `PlatformPromptSyntaxError`，缺 required 只回 `contract.missing` | T22 | `src/user-side/prompt.mjs:204-221`、`src/platforms/index.mjs:363-392` | HTTP 400/200 各一例；写前备份仍生效 | ☑ |
| T24 | 控制台结构条：缺什么 / 一键插骨架 / 语法错跳行 / 保存后回填 | T23 | `public/console/components/prompt-card/prompt-card.js`、`pages/platforms/*.js` | 手工走查 4 种情形 | ☑ |
| T25 | 写 `scripts/check-prompt-contract.mjs`：所有 `*.default.md` 满足自身契约 | T22,T20 | 新脚本 | 绿；故意删一节能红 | ☑ |

### 批次 B5 · 插件标准

| ID | 任务 | 依赖 | 涉及文件 | 完成判据 | 状态 |
| --- | --- | --- | --- | --- | --- |
| T26 | `prompt-blocks.mjs` 增 `decorate` / `override` / 五步流水线 / `clipToBoundary` 接入 | T08 | `src/plugins/prompt-blocks.mjs` | 单测：override 唯一、decorate 顺序确定性、disable 生效 | ☑ |
| T27 | `manifest.mjs` 增 `prompt` 段与校验（含 declaration-mismatch、未知顶层字段拒绝） | T26 | `src/plugins/manifest.mjs` | 每条校验一例失败（`scripts/test-manifest-prompt.mjs` 9 条） | ☑ |
| T28 | `kernel.mjs` / `host-api.mjs`：`ctx.prompt` 三方法、与宿主共用同一个注入块注册表、声明↔注册互验 | T27 | `src/plugins/kernel.mjs`、`src/plugins/host-api.mjs`、`src/bridge.js` | 单测覆盖（`test-plugin-kernel.mjs` 22 通过） | ☑ |
| T29 | 删 `onPromptBuild`（kernel / manifest / bridge / docs 四处同批） | T28 | `kernel.mjs`、`bridge.js`、`docs/spec/PLUGIN_KERNEL.md` | `grep -rn "onPromptBuild" src/ scripts/ docs/` 零命中 | ☑ |
| T30 | `disposeEntry` 与 `commit` 清 decorations / overrides / 配置开关 | T28 | `kernel.mjs`、`prompt-blocks.mjs` | 停用插件后块回到内核原文（`test-plugin-kernel.mjs` 用例③） | ☑ |
| T31 | 总量裁剪只裁插件（从末尾往前），内置块不参与 | T26 | `src/plugins/prompt-blocks.mjs` | 单测：超限时最后一个插件块消失、内置块不动 | ☑ |

### 批次 B6 · 折叠

| ID | 任务 | 依赖 | 涉及文件 | 完成判据 | 状态 |
| --- | --- | --- | --- | --- | --- |
| T32 | 写 `prompt-fold.mjs`（搬 `src/prompt-blocks.js`），删原文件 | T08 | 新 `src/runtime/prompt-fold.mjs` | `scripts/test-prompt-fold.mjs` 全绿 | ☑ |
| T33 | 折叠态由装配器产出 `<tag collapsed="1">和上次一样，没有变化。</tag>`；`<actions>` 统一说「怎么取回」 | T32 | `bridge.js`、`src/runtime/notices/identity.mjs`（删四个 `blockRef*`） | 折叠态全文不含 `op=`；缺 admin 工具时那句取回提示不出现 | ☑ |
| T34 | 预览三档 `forceFull` / 默认（按台账） / `full` 策略 | T33 | `bridge.js` 的 `promptPreview`、注入块页 | `promptPreview` 走 `assembleParts` 且返回 `blocks` 带 `tag` | ☑ |

### 批次 B7 · 文案统一

| ID | 任务 | 依赖 | 涉及文件 | 完成判据 | 状态 |
| --- | --- | --- | --- | --- | --- |
| T35 | `notices/*.mjs` 去全部 `【】`（45 处，含 4 处句中引用）与 `op=` 表述 | T33 | `src/runtime/prompt-texts/notices/*.mjs` | `check-text-ownership` 绿（三份 notices 的 `【` 计数为 0）；黄金夹具重建 | ☑ |
| T36 | 6 个模板统一为「短句开头 + 条件段」，`sticker.md` 去掉 `【表情包】` | T35 | `src/runtime/prompt-texts/*.md` | `check-prompt-texts.mjs` 绿（含 260/120/220 字上限）；`sticker.md` 以「收藏里有 N 个表情」开头 | ☑ |
| T37 | `check-text-ownership.mjs` 判定改「按标签切段 + 按导出函数映射」 | T35 | `scripts/check-text-ownership.mjs` | 规则表与 DESIGN §4.7 一致；对黄金夹具 4 变体 × 13 reason 的成品逐标签判过 | ☑ |

### 批次 B8 · 门禁收口

| ID | 任务 | 依赖 | 涉及文件 | 完成判据 | 状态 |
| --- | --- | --- | --- | --- | --- |
| T38 | 写 `scripts/check-system-baseline.mjs`：`render.yml` 的 `persona.header` 不得含按会话变化的词 | — | 新脚本 + `verify-adaptation.mjs` 一行 | 绿；故意加「群聊」能红 | ☑ |
| T39 | `verify-adaptation.mjs` / `test-prompt-registry.mjs` / `audit-bridge-harness.mjs` 全量对齐新结构 | T14,T29 | 三个脚本 | `--layer repo` 114 通过 0 红 | ☑ |
| T40 | 文档同批：`PROMPT_BUDGET.md`（装配链）、`PLUGIN_KERNEL.md`（钩子与 API）、`INJECTION_PROFILE_CONFIG.md`（并入/退役）、`PLATFORM_PAGES_SPEC.md`（契约项）、`README.md` 索引 | T39 | 5 份文档 | 索引三件套可点开；`PROMPT_LAYERS` 零命中 | ☑ |
| T41 | 新增 `src/observability/turn-archive.mjs`：一回合一行，只记指标（提示词各类别字数/折叠/截断、回复分条数与字数分布、总结腔与主持人腔命中） | — | 新模块 + `scripts/test-turn-archive.mjs` | 10 条单测绿；行里不含任何正文 | ☑ |
| T42 | 接线：唤醒时留块报告、`say` 时暂存本轮文字，回合收尾算成指标后丢弃原文 | T41 | `src/bridge.js`、`scripts/audit-bridge-harness.mjs` | `node --check`、导入自检、`test-audit` 全绿 | ☑ |
| T43 | 新增 `scripts/audit-prompt-behavior.mjs`：按叫醒原因、回复形态、提示词类别出三张表 | T41 | 新脚本 | 文本与 `--json` 两种输出可用；无数据时不报错 | ☑ |

---

## 2. 执行轮次

用户要求 1–3 轮内完成。按依赖切三刀，每刀结束都必须 **门禁全绿 + 可运行**：

| 轮 | 任务 | 改动面 | 结束时状态 |
| --- | --- | --- | --- |
| **一** | T01–T17（B0+B1+B2+B2b） | 3 个新模块、`bridge.js` 装配段、2 个测试脚本、词表顺序 | 结构上线、顺序同批调完、黄金夹具已重建；功能等价（DEV-026） |
| **二** | T16–T25（B2b+B3+B4） | 词表顺序、2 份平台资产、2 个写口、控制台 2 处 | 顺序调完并通过回放评审；编辑面能拦语法错 |
| **三** | T26–T40（B5+B6+B7+B8） | 插件内核、折叠、文案、门禁 | 全量收口；旧符号零残留 |
| **四** | T41–T43（收尾） | 行为指标台账与审计脚本 | 回合指标可算、口径可复核 |

轮次之间不做兼容：轮二开始前，轮一留下的 `slot` 相关代码必须已删净，否则宁可把轮一延后半天。

---

## 3. 偏差记录

**规则**：动代码前先看这张表；发现与计划不符，先在此登记，再改代码。处置只能选三种：`已修`（改计划使其成立）、`已接受`（承认代价，写进 DESIGN）、`已回退`（撤销改动）。

| 编号 | 日期 | 批次 | 原计划 | 实际 / 发现 | 原因 | 影响 | 处置 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| DEV-001 | 2026-11-30 | 设计复核 | 装配层 12 类 | `core-skills`（技能清单）与 `core-stickers`（表情包）无类别可归 | 12 类只覆盖了「身份/人设/安全/机制/风格/局势/记忆/消息/动作」，漏了「我手上有什么」 | 分类表、顺序表、`WAKE_PARTS`、计数口径全部连带改 | 已修：新增第 13 类 `<resources>`，`slot` 时代的名字本来就是 `resources`（DESIGN D16） |
| DEV-002 | 2026-11-30 | 设计复核 | 属性每标签 0~1 个 | `collapsed` 与 `truncated` 会同时出现在同一标签上（折叠且超长） | 两个状态正交，不是互斥 | SPEC §4.1 文法 | 已修：改为 0~2 个 |
| DEV-003 | 2026-11-30 | 设计复核 | 表情包折叠行 `<stickers collapsed="1">` | `<stickers>` 是资产内层语义标签，不是装配类别，装配器不认识它 | 草稿把语义层与装配层混用 | 折叠态无法被解析 | 已修：改为 `<resources collapsed="1">` |
| DEV-004 | 2026-11-30 | 设计复核 | `<plugin id="…">` | 属性已定为只表达状态（`collapsed`/`truncated`），`id` 无位置可放 | 早期草稿想让来源进正文 | 文法与实现不一致 | 已修：删 `id`，来源只进台账与控制台 |
| DEV-005 | 2026-11-30 | 设计复核 | 判定方式写作 `identity.blockRefSticker` | 实际导出是 `notices/identity.mjs` 的 `blockRefSticker`，无 `identity.` 命名空间 | 简写 | 实现时找不到符号 | 已修：按文件:函数写全 |
| DEV-006 | 2026-11-30 | 设计复核 | `override` 也接受 `{ tag }` | 覆盖整类会吞掉其他插件刚注册的内容且不报错 | 草稿把「目标」抽象成一个概念，忽略了三个动作语义不同 | 插件互相踩踏 | 已修：`override` 只接受 `{ block }`（DESIGN D15） |
| DEV-007 | 2026-11-30 | 设计复核 | DESIGN 写 `override({ render })`，SPEC 初稿写 `override({ transform })` | 两文档签名不一致 | 起草顺序不同 | 实现者会二选一，各写一半 | 已修：统一为 `render(ctx)`；`decorate` 保留 `transform(text, ctx)`，并在 SPEC 写明为什么不共用 |
| DEV-008 | 2026-11-30 | 设计复核 | 「内置 12 个类别」 | 12 里含 `plugin` 兜底类，句子读起来像「12 个内置 + 1 个兜底」 | 表述含混 | 数错类别 | 已修：统一为「12 个装配类别（`PROMPT_TAGS`），其中 `plugin` 是兜底」 |
| DEV-009 | 2026-11-30 | B0 | 索引里 `PROMPT_LAYERS.md` 有行、无文件 | 该文档从未写成，索引两处指向空气 | 设计稿阶段改名 | 读者点开即 404 | 已修：索引改指本三件套；`PROMPT_LAYERS` 作为概念名一并废弃（DESIGN §12 记勘误） |
| DEV-010 | 2026-11-30 | 设计复核 | DESIGN §4.5 把 `mechanics` / `situation` 标 `required: true`，SPEC §5.1 只标 3 类 | 两文档对 `required` 口径不一致 | DESIGN 起草时把「内容重要」误当成「必须存在」；`mechanics` 被 `omit` 是策略不是缺失 | 按 DESIGN 实现会让「机制说明被省略」每轮报 `missing`，告警变成噪音 | 已修：统一为 `identity`/`safety`/`actions` 三类，并在 DESIGN 写明其余七类为空的原因 |
| DEV-011 | 2026-11-30 | 设计复核 | 内置块 `22 个` | 实为 **28 个** `registerCoreBlock`（`bridge.js:2267-2434`，函数体到 `:2440`），wake 档 25 个 | 早期清点只数了 wake 档里「有独立 render」的块，漏掉 context 档 3 个与两个 on-event 块 | 分类映射与 B2 工作量估算都少算 | 已修：DESIGN §1/§2.1/§2.3/§2.6、PLAN T11/T15 全部改为 28（wake 25） |
| DEV-012 | 2026-11-30 | 设计复核 | `【】` 标题 `43 处` | 实为 **45 处**（core 16 + identity 16 + social 13，其中 4 处是句中引用不是行首标题） | 手工数「行首」与「全部」混在一起 | token 估算与 B7 工作量 | 已修：统一为 45 处并注明含 4 处句中引用 |
| DEV-013 | 2026-11-30 | 设计复核 | §2.8 写「插件块 `priority` 不生效」 | `render():186` 第一行就按 `priority` 排序，**插件块也生效**；被忽略的是 `slot`/`profiles`/`timing` | 把「插件块不走 `renderProfileSync`」误推成「所有维度都不生效」 | 审计结论里多一条假债，会让 B5 白做一遍 | 已修：该行改为「都生效，问题在语义与 `list()` 抢用」 |
| DEV-014 | 2026-11-30 | 设计复核 | §2.8 写 `perBlockDefault`「与文件头注释矛盾」 | `:15-16` 的「对任意 owner 生效」说的是 `setOverrides`；`perBlockDefault` 自己的注释 `:55` 本就写明只兜内置块 | 隔了 75 行把两句话当同一件事 | 无功能影响，但会在评审时被当成真矛盾追问 | 已修：改为「只兜 core，注释本身也这么说，两句话被并读才像矛盾」 |
| DEV-015 | 2026-11-30 | 设计复核 | 行号 `14361` / `14423` / `:13` / `3336-3346` | 实为 `14360` / `14425` / `:48`（`maxTotalChars` 构造参数）/ `3336-3347` | 手写行号未回验 | 实施时按错行号找会多花时间，但不会写错逻辑 | 已修：逐条改正 |
| DEV-016 | 2026-11-30 | 一致性复核 | B2「7 处拼接改成 **11** 个部件」 | `WAKE_PARTS` 有 **12** 项（DEV-001 补的 `resources` 没回填到 B2） | 补第 13 类时只改了 §4.3/§4.4/§4.5，漏了 §8 | 按 11 实现会少一个部件，`resources` 永不投递 | 已修：B2 改为 12 个部件 + 1 个外层，§9.1 token 表同步注明「该夹具 `resources` 为空，落地 11 个」 |
| DEV-017 | 2026-11-30 | 一致性复核 | §8 称「B2 与 B3 之间有硬依赖（装配器要读 B3 的标签）」 | 装配器只消费块返回的部件，不读平台资产；该依赖与 §4.1「绝不解析装配后的成品」直接冲突 | 起草时把「都要用标签」当成「互相依赖」 | 若照此排期，会把 B3 前移并迫使装配器解析成品，等于自毁原则 3 | 已修：依赖改为只有 B0 和 B3→B1 两条，并写明 B2/B3 无依赖 |
| DEV-018 | 2026-11-30 | 一致性复核 | 验收 #7/#8 与 §7.8 用 `decorate({ block })` / `decorate({ tag })` 简写 | §7.2 定义的是 `{ target: { block } }` | 起草 §10/§11 时凭记忆写简写 | 实现者按验收写会调不通，且两处签名互相矛盾 | 已修：设计与规格统一为 `{ target: … }`，验收用例同步 |
| DEV-019 | 2026-11-30 | 一致性复核 | 验收 #3 要求 `prompt-budget.jsonl` **每条**都带 `turnId` | 存量 2018 条只有 `sessionId`+时间，且 `DEVELOPMENT_RULES.md` §3 禁止迁移/回填 | 写验收时按目标态写，忘了存量数据 | 验收永远过不了，或倒逼出被规则禁止的回填脚本 | 已修：改为「B2 起新写入的每条」，旧段不迁移，统计口径按新段样本 |
| DEV-020 | 2026-11-30 | 一致性复核 | B2 删 `slot`，但 `prompt-budget.jsonl` 的 `blocks[]` 仍以 `slot` 为字段；§2.9 又把「插件忽略 slot」列为 B5 的债 | 删字段与台账、下游统计没同批；B5 的债在 B2 删完后就无对象 | 改 schema 时只想了注册表，没想到记账与审计口径 | 台账留旧字段违反规则 2/3；B5 会去修一个已不存在的东西 | 已修：B2 同批把 `blocks[].slot` 换成 `tag`，`INJECTION_PROFILE_CONFIG.md` 进 B2 门禁；§2.9 该行的归属批次改为 B2 + B5 各半 |
| DEV-021 | 2026-11-30 | 一致性复核 | 读口坏结构「标 `format:'unknown'` 并报警」仍继续装配 | 与原则 7「读到旧格式直接报错，不降级」冲突 | 把「控制台要能打开坏了文件」与「运行时能否用」混为一个决定 | 一个坏掉的 `mechanics.md` 会静默投递残缺文本 | 已修：读口坏结构/旧 `format` 直接读取失败、不产出可装配文本；只有缺 required 仍可装配 |
| DEV-022 | 2026-11-30 | 一致性复核 | §7.5「所有权判定在**装配后**按标签执行」 | 与 §4.1「绝不解析装配后的成品」冲突 | 两节分头起草 | 实现会多一条对成品的解析路径，正是要消灭的旁路 | 已修：改为「装配前的部件上按标签执行」，并给出落地方式 |
| DEV-023 | 2026-11-30 | 一致性复核 | §7.8 用 `decorate({ tag: 'bridge-context' })` 承接 `onPromptBuild` | `<bridge-context>` 是装配器创建的外层，没有块可挂，`decorate` 无对象 | 想把「首尾插入」原样保留，就找了个最近的名字 | 实现时要么给外层造假块，要么这条能力直接落空 | 已修：外层**不可装饰**；需要末尾补话的插件注册 `tag:'plugin'` 的块；「首尾随便插」被有意收掉 |
| DEV-024 | 2026-11-30 | 一致性复核 | §7.4 manifest 示例与字段清单没有 `tagPolicy`，但 §4.7 依赖它 | SPEC 早已定义（`deny / allow-tool-syntax / allow-brackets`），DESIGN 漏写；两处形态还不一致（对象 vs 字符串） | DESIGN 与 SPEC 分头起草 | B5 无法实现归属例外，`<plugin>` 的 `【】` 无判定依据 | 已修：DESIGN 补 `tagPolicy: "deny"`，与 SPEC 字符串枚举统一；B5 字段清单改为五个 |
| DEV-025 | 2026-11-30 | 一致性复核 | §7.4 用顶层 `templates: [...]`，SPEC 用块内 `template: x.md` | 两处结构不同，且顶层数组答不出「这个模板属于哪个块」 | 同上 | 实现者只能二选一，另一处文档立刻失效 | 已修：统一为块内 `template`（`render` 只供变量），删除顶层 `templates` |
| DEV-026 | 2026-11-30 | B2 | B2 只包装不改顺序，B2b 单独改顺序 | 按 `tag` 分组**必然**改顺序：旧 `head` 里的 notice / persona / context 块被分到三个类别，位置随之变化 | 「类别即位置」与「顺序不变」互斥，设计阶段没算出这条冲突 | 轮一实际包含 B2b；顺序变化无法用夹具前后对照单点验证 | 已接受：B2 与 B2b 合并为一批上线（PLAN §2 轮一改为 T01–T17）；顺序观测改为上线前后 `state/prompt-budget.jsonl` 的分段字数对照；回退仍是单次 `git revert` |
| DEV-027 | 2026-11-30 | B2 | T10 把 `render()`/`renderProfileSync()` 改名为 `renderParts()` | 保留原名，只改返回值（不再返回 `text`） | 调用点全在 `bridge.js`，改名会连带改测试与 `audit-bridge-harness.mjs` 的注入表，收益为零 | 名字与计划不同，旧口径照样非法（取 `.text` 得 `undefined`，立刻炸） | 已修：SPEC §5.4 按实际签名更新；计划 T10 描述与实现一致 |
| DEV-028 | 2026-11-30 | B1 | T07 单建 `scripts/check-prompt-vocab.mjs` | 词表一致性断言并入 `scripts/test-prompt-vocab.mjs` | 词表只有 12 个字符串，独立门禁脚本是纯开销 | 少一个脚本 | 已修：T07 记为合并到 T06 的测试文件 |
| DEV-029 | 2026-11-30 | B2b | T17 新增 `docs/_internal/prompt-order-review.md` 做顺序回放评审 | 不新增该文档，改用黄金夹具全文 + 台账分段字数对照 | `docs/_internal` 是历史快照区，不该承载会持续更新的评审记录 | 评审痕迹落在夹具与台账里 | 已修：T17 判据改为「夹具全文 diff 逐段核对 + 台账对照」，记录写进本表 |
| DEV-030 | 2026-11-30 | B1 | SPEC §4.4 列 12 个错误码 | 实现多出 `delivery-nested`（投递层不能写进另一层里） | `<section>` 时代允许任意摆放，`<resident>` 里再套 `<ondemand>` 会产出语义矛盾的投递 | 多一个错误码 | 已修：回填 SPEC §4.4 |
| DEV-031 | 2026-11-30 | B1 | SPEC §4.2 规则 1：`<` 后非 `/` 或字母 → `bad-tag-name` | 实际当成普通文本、不进 `errors` | 正文随手打的 `1 < 2`、`<3` 会让整份资产存不进去；装配器出完成品还要用同一定析器复验，误报会让复验当场炸 | 语法错的发现面略窄 | 已修：SPEC §4.2 规则 1 改为「只看后一个字符，其余当文本」；真正的错由 `bad-tag-name`（名字非法）与 `unclosed` 拦住 |
| DEV-032 | 2026-11-30 | B2 | SPEC §5.3：切不干净 → `status: 'empty'` | 实际记 `budget` | `empty` 表示「块自己没内容」，`budget` 表示「因限额没投」，控制台要分开显示 | 状态码语义更准 | 已修：SPEC §5.3 与 `prompt-blocks.mjs` 的 `fit()` 一致 |
| DEV-033 | 2026-11-30 | B2 | 全量 `node --test` 应全绿 | 1199 通过 / 10 失败 / 2 跳过，全部为环境性红：`test-slang-guess`、`test-dsh-auth-hint`、`test-platform-adapters` 依赖 LF 源码（本机 `core.autocrlf=true` 把工作区转成 CRLF），`test-console-ui`、`test-dsh-auth`、`test-dsh-session-retire`、`test-onebot-connection`、`test-setup-dsh-idempotent` 依赖外部端口或已构建产物 | 用 `git worktree add … 12260cc` 建纯净基线复跑，同批测试在基线上同样红；把基线的 `bridge.js`、`audit-bridge-harness.mjs` 转成 CRLF 后，三个 LF 敏感的测试立刻复现同样的红 | 本机无法用全量套件判定改动是否引入回归 | 已接受：不修测试、不改换行策略（那是仓库级决定）；以「提示词相关 10 个测试文件 79 通过」+「`verify-adaptation --layer repo` 113 通过 0 红」作为轮一判据；CI 按 LF 检出应全绿（后续 DEV-075 已把三处 LF 敏感测试改为读入时归一换行） |
| DEV-034 | 2026-11-30 | B2/B5 | `kernel.promptBlocks()` 返回成品文本 | 改为返回 `parts`（交给装配器） | 内核注册表与 bridge 注册表必须同一套契约，否则插件块永远拼在最末（§2.9 债 #13） | `scripts/test-plugin-kernel.mjs` 三处断言同步改（`:402`/`:418`/`:432`） | 已修：连带把截断用例文本补上句末标点（`'AAA。AA'` → `'AAA。'`），因为硬 `slice` 换成了段落边界截断 |
| DEV-035 | 2026-11-30 | B2 | `onPromptBuild` 在 T29 一次性删除 | 过渡期先把它返回的前后缀包成 `tag:'plugin'` 的部件，再二次装配一遍 | 删钩子牵动 kernel / manifest / bridge / docs 四处，放在轮三才安全；但过渡期也必须受装配器约束，不能回到裸拼接 | 过渡期多一次 `assembleParts` 调用（纯字符串操作，无副作用） | 已修：T29 删除时一并去掉这次二次装配；`bridge.js` 里已注明 |

| DEV-036 | 2026-11-30 | B4 | 契约在 `platform.yml` 里写成扁平 `{ required, recommended }` | 实际按 kind 分开：`{ mechanics: {…}, style: {…} }`，`mergeContract` 返回按 kind 的对象 | 机制说明与语感提示词是两份文件，扁平结构只能表达其中一份的底线，另一份要么被误用要么丢掉 | 调用方必须自己取那一份；`checkContract` 不猜 kind | 已修：SPEC §6 与代码一致 |
| DEV-037 | 2026-11-30 | B4 | `sections` 返回 `{ resident: { text, chars, tags } }` | 实际返回准原文字符串 + 独立的 `tags` 映射 | 控制台要贴全文，正文必须是原文（含层内标签）；把 `tags` 塞进每个层对象会让「取正文」变成解构套娃 | 控制台 `promptSections.tags` / `sectionChars` 两处分别读 | 已修：SPEC §8.1 与代码一致 |
| DEV-038 | 2026-11-30 | B4 | `renderPlatformText` 只做占位符替换 | 改为**先解析后替换**：用 `TAG_TOKEN_RE` 切块，只对非标签块替换 | 用户可能在文案里写 `{platform}`，先替换会拼出 `<qq>` 这种伪标签、破坏结构 | 解析器多一次线性扫描（同一份文本） | 已修：SPEC §8.4 已写，代码与之一致 |
| DEV-039 | 2026-11-30 | B4 | 语感提示词由 `writePlatformBehavior` 直接写盘 | 抽出 `writePlatformStyle`，`writePlatformBehavior` 调它 | 两份文件必须走同一套语法校验与备份；否则语感提示词仍然可以写坏而没人拦 | `src/platforms/index.mjs` 少一条写盘路径 | 已修：写口只剩 `writePlatformAsset` 一条 |
| DEV-040 | 2026-11-30 | B4 | `prompt.format` 只由 schema 校验 | 解析器自己判：缺 `prompt.format` 或不是 `2` 直接抛错，读不出来 | schema 只在 `check-profiles` 里跑，运行期与写口都不经过它；靠 schema 拦等于没拦 | 写坏 `platform.yml` 会让该平台的机制说明读不出、整块不投 | 已修：`readPlatformPromptSpec` 里硬判，错误文案写明「请写 format: 2」 |
| DEV-041 | 2026-11-30 | B4 | 控制台只加结构条 | 另加两条出口：机制说明 `GET /api/platform/prompts/<id>?skeleton=1`、语感提示词 `GET /api/platforms/<id>/behavior/skeleton` | 「缺了什么」必须配「一键补上」，否则用户看着 ⚠ 无从下手 | 两个只读接口，无写入副作用 | 已修：`platformPromptSkeleton` 是唯一生成处，两个接口共用 |
| DEV-042 | 2026-11-30 | B4 | 平台编辑接口回 `requiresRestart: true` | 删除该字段 | 提示词文件每次唤醒都从磁盘读，改完下一轮就生效；回一个假的「需重启」会让用户以为要重启服务 | 前端不再显示「需重启」，与实际一致 | 已修：读写口都不再回该字段 |
| DEV-043 | 2026-11-30 | B3 | `check-profiles.mjs` 白名单只有 `prompt/delivery/sticker` | 实际平台还合法使用 `behavior.platform`（`src/session/behavior.mjs` 的 `PLATFORM_GROUP`） | 这个白名单一直漏了该组，改动前 `check-profiles` 就是红的；用 `git stash` 单独回退 `platform.yml` 复现确认过 | 若不修，B3 的资产改动会被一条无关的旧红挡住 | 已修：白名单改为 `['prompt', 'delivery', 'sticker', PLATFORM_GROUP]` |
| DEV-044 | 2026-11-30 | B3/B4 | 平台资产里保留 `【】` 标题作为过渡 | 直接删干净，文案逐条搬进语义标签 | 设计与本计划都写明「标签取代 `【】`、不并存」；并存会让程序读到两个来源 | `check-prompt-contract.mjs` 把「正文出现 `【`」判为失败 | 已修：两份资产与出厂副本、控制台样例、夹具全部同步 |
| DEV-045 | 2026-11-30 | B4 | 结构条复用 `.alert` / `.alert-warn` 卡片 | 实际用 `<p class="meta" role="status">` 单行，红字靠既有 `.meta.err` | 结构条是一行诊断（几个 ✓/⚠ + 字数），不是需要标题与正文的告警块；页面原来的 `promptSectionsNote` 也是 `.meta`，沿用同款才对得上 | 提示不在视觉上抢眼，但保存失败的那一行是红的 | 已修：SPEC §12.2 与实现一致 |
| DEV-046 | 2026-11-30 | B4 | 「语法错跳到该行」靠 `textarea.setSelectionRange` | 给 `mountCodeEditor` 两条实现各加 `gotoLine(line)`，`prompt-card` 从错误文案里取 `第 N 行` 后调用 | 编辑器默认是 CodeMirror，`textarea` 只是降级实现；只改 textarea 等于主路径上没这个能力 | `code-editor.js` 多一个方法（fallback 与 CM 各一份），`prompt-card` 多一次正则 | 已修：SPEC §12.2 已写明用 `editor.gotoLine(N)` |
| DEV-047 | 2026-11-30 | B5 | T28 写「kernel 增 `promptParts()` 转发装饰与覆盖」 | 没有这个函数：装饰与覆盖在 `commit` 阶段登记进注册表，渲染时由注册表统一施加 | 内核与宿主共用同一个注册表实例（`deps.promptBlocks`），再加一层转发只是把同一份状态抄两遍 | 插件停用后的清理必须同时清内核与注册表两处（已由 `disposeEntry` 覆盖） | 已修：PLAN 的 T28 描述改成「共用注册表 + 互验」，SPEC §10 与实现一致 |
| DEV-048 | 2026-11-30 | B5 | `owner` 由调用方传入，`normalizeOwner` 接受任意非空字符串 | `owner` 改由注册表按 `pluginId` 强制填写，`register` 收到 `owner` 直接判非法 | 旧实现里插件可以写 `owner: 'core'` 从而享受内置块的兜底与预算豁免，是个真漏洞 | 无（内置块调用点已同批改成不传 `owner`） | 已修：`prompt-blocks.mjs` 的 `validate` 明确报错，`bridge.js` 的 `registerCoreBlock` 不再写 `owner` |
| DEV-049 | 2026-11-30 | B5 | manifest 的修饰 / 覆盖写成扁平的 `{ block, tag }` | 实际是嵌套 `target: { block }` 或 `target: { tag }`；覆盖只认 `{ block }`，且只能 `disable: true` | 两种目标二选一是硬约束，嵌套写法让「写错就报错」这件事在 JSON 里可判 | 声明文件的写法比原设计多一层嵌套 | 已修：SPEC §10.1 与 `test-manifest-prompt.mjs` 都用嵌套形状 |
| DEV-050 | 2026-11-30 | B5 | 块模板「每次渲染读文件」 | 加载时读一次，把 `render` 换成返回该正文的函数 | 每次渲染读盘会让一轮唤醒里的磁盘 IO 数量随插件数增长，而模板本来就不该在运行时变 | 改模板要重载插件才生效 | 已修：`kernel.mjs` 的 `registerPromptBlock` 写明「模板优先，读不到就算没注册成功」 |
| DEV-051 | 2026-11-30 | B5 | manifest 只校验已知字段，未知字段静默丢弃 | 增加未知顶层字段白名单校验，写了不认识的键直接拒绝加载 | 静默丢弃会让插件作者以为声明生效了（旧实现里 `prompt` 段就是这样被吃掉的） | 内置两个插件的 plugin.json 只有白名单内的键，无需改动 | 已修：`manifest.mjs` 的白名单与 `test-manifest-prompt.mjs` 用例 |
| DEV-052 | 2026-11-30 | B5 | 总预算超限时「整块跳过」对所有块生效 | `render()` 只裁插件块（从末尾往前），内置块不参与；`renderProfileSync()` 不裁总量 | 唤醒路径本来就只有单块上限，总量阈值只在插件追加段有意义；让内置块被插件挤掉是本末倒置 | 插件把总预算撑满时，只有插件自己的块会被省略 | 已修：`test-prompt-registry.mjs` 的「超总预算只省略插件块，内核块照常全给」 |
| DEV-053 | 2026-11-30 | B5 | 插件块与内置块「分账」，各有各的预算 | 共用同一个注册表、同一套类别顺序、同一个总预算；`/api/plugins` 与「注入块」页读同一份状态 | 分账必然导致两套排序规则与两套上限，插件块永远排在最后、永远进不了 identity 这类开头 | 插件块现在可能出现在任何类别的位置 | 已修：`bridge.js` 把 `corePromptBlocks` 传给内核，删掉 `plugins.promptBlocks()` 的二次追加 |
| DEV-054 | 2026-11-30 | B5 | 测试只要求「P4 用例扩充」 | 实际是 3 条：P4 改用例、声明互验 2 条；另新增 `scripts/test-manifest-prompt.mjs` 9 条、改写 `test-prompt-registry.mjs` 2 条 | 声明段是新契约面，必须逐条失败用例，否则「装之前就能看出会动哪些块」无从验证 | 无 | 已修：三份测试文件同批落地 |
| DEV-055 | 2026-11-30 | B6 | plan 用 `{ delivery: 'full'\|'ref'\|'omit', full, empty, track, fp }` | 收成 `{ mode: 'full'\|'ref'\|'omit', fp, channel? }` | `full`/`delivery`/`empty`/`track` 四个字段里有两个是另外两个的派生，读的人要自己推 | 所有调用点同批改（`platformPromptDecide`/`platformPromptTextFor`/`stylePromptDecide`/`stylePromptTextFor`/`planFor`/`noteWakeBudget`） | 已修：SPEC §7 与 `test-passthrough-plan.mjs` 同口径 |
| DEV-056 | 2026-11-30 | B6 | 折叠态由「引用行文本」表达 | 折叠态是块的 `render` 返回 `{ text: FOLD_TEXT, collapsed: true }`，经 `readRender` 归一后由装配器写成 `collapsed="1"` | 文本拼出来的折叠态没有任何机器可读标记，控制台与门禁都分不清「折叠」与「这节就一句话」 | 块渲染函数现在可以返回字符串或对象两种形状 | 已修：`prompt-blocks.mjs` 的 `readRender` 与两处 `parts.push({ collapsed })` |
| DEV-057 | 2026-11-30 | B6 | 四个资产各有各的折叠行文案 | 折叠文案统一成 `FOLD_TEXT`，取回指令只在 `<actions>` 出现一次 | 四条折叠行里三条重复说「怎么取回」，且硬编码了 `admin（op=get_prompt）`，平台没有 admin 工具时就在教模型调不存在的东西 | 模型要取回时得多看一步 `<actions>` | 已修：删 `notices/identity.mjs` 的 `blockRefSlang/Mechanics/Style/Sticker`，`core-actions` 的 render 补一句 |
| DEV-058 | 2026-11-30 | B6 | 折叠行落回原标签位置 | 贴纸折叠态落 `<resources>`、黑话落 `<memory>`，标签随类别走 | 折叠是状态不是身份：块属于哪一类是固定的，是否折叠是每轮变的 | 无 | 已修：`core-slang` 的 `tag` 早就是 `memory`，本轮只改渲染 |
| DEV-059 | 2026-11-30 | B6 | `markRendered` 按 plan 原样记账 | 空指纹（`fp: ''`，即策略设成全量、这段不归台账管）直接跳过 | `injection: 'full'` 时 plan 的 `fp` 是空串，写进台账会把「上次给的指纹」抹成空，下一轮误判为内容变了 | 无 | 已修：`prompt-fold.mjs` 的 `markRendered` 首行判 `!plan.fp` |
| DEV-060 | 2026-11-30 | B6 | 台账字段 `blocks` | 改名 `assets`，值仍是 `{ fp, at, wakes }` | 「块」在 B1 之后专指注入块，资产是另一层概念，同名会让台账读者以为是块清单 | 台账是内部状态文件，无迁移 | 已修：`prompt-fold.mjs` 的读写两侧 |
| DEV-061 | 2026-11-30 | B6 | 测试用 `!includes(FOLD_TEXT)` 判断「关掉后不再出现」 | 改成断言 `/<style[\s>]/` 不出现 | `FOLD_TEXT` 四个资产共用，别的资产折叠时也会出现同一句话，按文本判断必然误判 | 无 | 已修：`test-prompt-fold.mjs` 用例③ |
| DEV-062 | 2026-11-30 | B7 | 「6 个模板统一为短句开头 + 条件段」要重写 6 份 | 只改 `sticker.md` 的首句：另外 5 份本来就是「短句开头 + 条件段」 | 逐份对照后只有 `sticker.md` 用 `【表情包】` 当标题，其余没有可统一的东西，重写只会白改 | 无 | 已修：`sticker.md` 开头改「收藏里有 {{sticker.total}} 个表情，想用就按下面的说明挑一张。」 |
| DEV-063 | 2026-11-30 | B7 | 通知文案「去【】」等于换容器 | 短标签改成「标签：正文」，长句标题直接去掉方括号，「【本次消息快照】」两个变体去前缀，「【送达方式：X】」保留冒号结构 | 短标签需要可扫读，长句标题本身就是一句话；两种形态混用会让模型分不清哪句是标题 | 无 | 已修：三份 notices 的 `【` 计数为 0 |
| DEV-064 | 2026-11-30 | B7 | 角色清除文案写成 `管理员清除了当前角色：从现在起…` | 改成逗号 `管理员清除了当前角色，从现在起…` | `当前角色：` 是 `core-role` 的行首标记，测试用「不含该标记」判断这一轮没有角色，文案里出现同样字串会误判 | 无 | 已修：`test-role-per-key.mjs` 的负向断言恢复通过 |
| DEV-065 | 2026-11-30 | B7 | T37 只“改目录规则” | 实现成 `scanAssembledOwnership()`：读黄金夹具的成品，按 `TAG_RULES` 逐标签判（`notice`/`actions` 允许工具语法与【，`mechanics`/`style`/`persona` 两者都禁，`memory` 因含他人原话全放开） | 目录规则只能判「这个文件该写什么」，判不了「成品里这一节是谁的口吻」；夹具是唯一稳定的真实样本 | 门禁依赖夹具，改夹具要同步看运行结果 | 已修：实测 <identity>×52 <safety>×52 <mechanics>×52 <style>×52 <situation>×52 <memory>×39 <actions>×52 |
| DEV-066 | 2026-11-30 | B7 | 夹具可直接解析 | 解析前把 `<TOKEN>` / `<PERM>` / `<HINT>` / `<TIME>` 占位符换成 `…` | `normalize()` 抹出来的占位符全大写，会被当成非法标签名判红 | 无 | 已修：`check-text-ownership.mjs` 的 `replace(/<(TIME\|TOKEN\|PERM\|HINT)>/g, '…')` |
| DEV-067 | 2026-11-30 | B7 | 控制台夹具沿用旧文案 | `console-ui-fixture.mjs` 的预览正文与块正文同步成新文案 | 夹具是给人看的示例，留着旧文案会让人以为线上还是那套 | 无 | 已修：四处字串 |
| DEV-068 | 2026-11-30 | B7 | 改文案只改代码 | 同一批改的是「产出文案 + 断言文案 + 夹具文案」三处 | 只改一处必然全红；文案是契约面，不是内部实现细节 | 后续每次改文案都要三处同批 | 已修：本轮共改 12 个测试文件的断言 |
| DEV-069 | 2026-11-30 | B8 | PLAN 只写了「写一个检查脚本」 | 写成可复用函数 `scanSystemBaseline({root})` + 独立 CLI，并接进 `verify-adaptation.mjs` 多一行检查 | 单独一个脚本没人跑等于没有闸；接进既有闸才真的会红 | 无 | 已修：`--layer repo` 114 通过 |
| DEV-070 | 2026-11-30 | B8 | 禁则只写中文词 | 中英两套：`this session is a group` / `read-only` / `full access` 也禁 | `persona.header` 是英文写的，只查中文等于没查 | 无 | 已修 |
| DEV-071 | 2026-11-30 | B8 | 拟按 YAML 解析读 header | 按缩进块读到退格为止的手写解析 | 不给一个门禁脚本引入 YAML 解析依赖；缩进块已足够稳 | 无 | 已修 |
| DEV-072 | 2026-11-30 | B8 | `INJECTION_PROFILE_CONFIG.md` 保留 §2 讲注入块 | §2 整段退役，改成指路 DESIGN/SPEC/PLAN + 代码位置 | 两处讲同一件事必然漂移；旧口径留着会被当现行规范读 | 无 | 已修 |
| DEV-073 | 2026-11-30 | B8 | 未定 `<memory>` 的归属规则 | 成品校验里 `<memory>` 同时放开工具语法与【 | 那一段是别人的原话与记忆摘录，强行清掉会改语义 | 无 | 已修：`check-text-ownership.mjs` 的 `TAG_RULES` |
| DEV-074 | 2026-11-30 | B4 返修 | `renderPlatformText` 用 `split(正则)` 只替换文本节点 | 改成 `exec` 循环、标签原样拼回 | `split` 会把标签一起丢掉，平台机制的 `<platform-shape>` 等语义标签在成品里整段消失（`<style>` 走另一条路径所以没暴露），等于平台资产的分块白写 | 无 | 已修：夹具已重建，`<mechanics>` 内三个语义标签回来 |
| DEV-075 | 2026-11-30 | 收尾 | 全量套件里三处测试依赖 LF 源码 | 改为读入源码时 `replace(/\r\n/g, '\n')` 后再按逻辑行匹配 | 本机 `core.autocrlf=true` 让工作区是 CRLF，`indexOf('…\n…')` 与 `/\n\s+/` 必然落空；这三处红与代码无关，却每次都要人工判定 | 测试写法 | 已修：`test-slang-guess`、`test-dsh-auth-hint`、`test-platform-adapters` 全量下由 4 红转绿，全量从 1210 通过 / 10 失败变为 **1215 通过 / 5 失败 / 2 跳过** |
| DEV-076 | 2026-11-30 | 收尾 | 五个活体测试缺环境时记成失败 | 拆成「入口探测 + `*-suite.mjs` 正文」：入口在 `node --test` 下用 `test(name, { skip: 原因 }, …)` 标跳过，环境在才动态 import 正文 | 这五个要真浏览器 / 真 DSH / 真网关 / 已构建产物，默认环境下必然红，把「本机没开服务」和「代码坏了」混在同一个 ❌ 里，全量套件就失去判据 | 测试结构 | 已修：新增 `scripts/test-env.mjs`（`skipUnlessPort` / `skipUnlessOneBot` / `skipUnlessPlaywright` / `skipUnlessFiles`），五个正文原样搬到 `scripts/*-suite.mjs`（`test-` 前缀目录不匹配，不会被跑两遍）；全量 **1223 项 / 1216 通过 / 0 失败 / 7 跳过**；`test-audit` 175/175、`verify-adaptation --layer repo` 114 通过 |
| DEV-077 | 2026-11-30 | B8 | 不在计划内 | `src/bridge.js:82` 的折叠常量导入被写成 `FOLD_FOLD_REFRESH_EVERY_WAKES` / `FOLD_FOLD_REFRESH_EVERY_MS`，进程链接阶段直接 `SyntaxError` 并崩溃重启 | 批量改名的补丁脚本把前缀重复应用了一次；`node --check` 只查语法、不查具名导入是否存在，测试与夹具又都绕过真实 import，所以全量绿也照样带病上线 | 新增 `scripts/check-imports.mjs`（扫 `src/**/*.mjs` 的 `import { … } from './x.mjs'`，逐个 `import()` 目标模块核对导出名），接进 `verify-adaptation --layer repo`（114 → 115 通过），并加 `npm run verify:imports`；导入修正为 `FOLD_` 单前缀 |
| DEV-078 | 2026-11-30 | 收尾 | 计划里「行为审计」要先埋点、且推迟到 MESSAGE_LINK 之后 | 按「常驻指标埋点 + 按需审计脚本」落地：`state/turn-archive.jsonl` 只存可数指标，正文在内存里算完即弃 | 仓库原有 `turn-log.jsonl`/`prompt-budget.jsonl` 都不收回复正文（`outbound.jsonl` 只有 `quote`），没有分条数与字数就无从判断「改了提示词有没有用」；存原文又会把群友与 AI 的内容落到磁盘 | 新增第四本账 | 已实现：模块 + 接线 + 审计脚本 + 10 条单测；`docs/spec/FOLDER_MAP.md`、`docs/spec/MESSAGE_PACING.md` 同步登记 |
| DEV-079 | 2026-11-30 | 收尾 | 计划里没有这一项 | `scripts/audit-bridge-harness.mjs` 的依赖注入表第二次漏了新导入 `createTurnArchive`，六条 bridge 用例同时红 | 该夹具会剥掉 `src/bridge.js` 的 import 再按名单注入，任何新增导入都必须补进表里；错法与 B4 的 `checkContract` 一模一样 | 夹具维护 | 已补 import 与注入表一行；`node --check`、导入自检、`test-audit` 转绿。教训：以后改 `bridge.js` 的 import，同一批就要改夹具 |
| DEV-080 | 2026-11-30 | 收尾 | 指标口径未定义 | 把口径常量放在两处并写明：`SUMMARY_WORDS`/`HOST_WORDS`/`CHARS_LIST_LIMIT` 在模块里（运行期计数用），`LONG_REPLY_CHARS=80` 在审计脚本里（判据用） | 运行期只计数、脚本才判定，是为了让「多少字算长」这类阈值不必重启进程就能改，同时保证写的与算的同一套 | 口径分层 | 已写在脚本尾注：分条数、单条最长、空格断句、腔调词命中的定义；口径变了要连历史数据一起重新理解 |
| DEV-081 | 2026-11-30 | 收尾 | 标签之间不空行只改了装配层 | 内层标签的空行来自资产文件本身：新增 `normalizeTagSpacing()`（`src/runtime/prompt-markup.mjs`），装配器在合并时统一去掉「纯标签行」旁边的空行，同时清掉 `mechanics.md` / `style.md` 及两份出厂副本里 4 + 11 个空行；正文段落之间的空行保留 | 同一份约定要在四个地方各写一遍就会不一致，交给一个函数；资产文件清一遍是为了让人读到的与模型读到的相同 | 成品 `default.atMention` 从 3325 字降到 3311 字；`scripts/test-platform-prompt.mjs` 的长度下限从 900 调到 850（它只防整篇被清空） | 不为排版偏好加断言：约定写进 `PROMPT_STRUCTURE_SPEC.md` 的「排版约定」，测试只保留内容与契约检查 |
| DEV-082 | 2026-11-30 | 收尾 | `<actions>` 只有一种形态，动作清单每轮都把 op 名重复讲一遍 | 标签属性扩到第三个 `mode`（`full` / `groups` / `names`），值域进 `TAG_ATTR_VALUES`；块的 `render` 可返回 `{ text, attrs }`，`readRender` 归一后由装配器渲染属性；档位由 `agent-platform.yml` 的 `toolSurface` 决定（`mcp` → `groups`），`socialV2.actions.mode` 可覆盖；模板尾句改成 `{{act.hint}}` 随档变化 | 属性从「只表达状态」变成「也表达粒度」，仍不进契约、不参与校验；黄金夹具里动作清单 820 → 214 字，全文 3325 → 2943 字 |
> 设计阶段记录 DEV-001…DEV-025，实现期从 DEV-026 起逐条追加；当前已登记到 DEV-082。

---

## 4. 验收

每轮结束跑 `PROMPT_STRUCTURE_SPEC.md` §13.3 的全部命令，另加：

```bash
grep -rn "slot:" src/            # 必须零命中（B2 之后）
grep -rn "section: " src/        # 必须零命中（B3 之后）
grep -rn "onPromptBuild" . --exclude-dir=node_modules   # 必须零命中（B5 之后）
grep -n "PROMPT_LAYERS" docs/README.md   # 必须零命中（B0 之后；只查索引，设计稿里作为勘误记录保留不算）
```

三条 `grep` 是「旧概念是否真的消失」的唯一客观判据。技术债的定义就是「代码里还留着没人用的旧路」，所以这三条比任何测试都重要。
