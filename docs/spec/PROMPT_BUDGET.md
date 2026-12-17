# 提示词注入分层（按块记账 / 投递强度 / 可观测）

> **状态**：✅ 现行（B0–B8 口径）。本文是「每轮唤醒提示词的固定成本」的唯一真源：投递强度、
> 会话内复用判据、块级上限、按块记账与控制台读口。
>
> 本文只写符号名与文件名，不写行号；改**语义**必须同步 §3 / §5 / §7。

## 1 范围

### 1.1 覆盖

一次唤醒里「内容几乎不变、却被每轮重发」的那些块：

- 平台机制说明（`profiles/platforms/<id>/mechanics.md`，只投 `resident` 层）
- 语感提示词（`profiles/platforms/<id>/style.md`，`behavior.prompt` 指向、热读）
- 这些块在会话内的复用判据（`full` / `ref` / `omit`）、失效条件
- 块级字符上限、按块台账（`state/logs/traces/prompt-budget.jsonl`）与控制台可见性

### 1.2 不覆盖

| 不属于本文 | 归属 |
| --- | --- |
| 唤醒何时发生、合批与预算 | `docs/spec/MESSAGE_PACING.md` |
| 记忆怎么采、怎么召回 | `docs/spec/MEMORY_SUBSYSTEM.md` |
| 人格卡投递（`core-persona`） | `docs/spec/PERSONA_PROVIDER.md` |
| 注入块注册表机制（tag / timing / profiles）与装配顺序 | `docs/design/PROFILE_INJECTION_CONFIG.md` §2、§7 |
| 工具面本身（分组与 `op` 词表） | `docs/spec/PERMISSION_PRESET_MODEL.md`、`GET /api/actions` |
| 计费口径与看板 | `docs/guides/TOKEN_USAGE_CONSOLE.md` |

### 1.3 术语

| 术语 | 含义 |
| --- | --- |
| 规则正文 | 机制说明与语感提示词的合称：一遍唤醒里「怎么调工具、怎么说话」的静态文本 |
| 全量投递 `full` | 本轮把正文完整拼进唤醒提示 |
| 引用投递 `ref` | 本轮只给一行「和上次一样 + 取全文的路径」（`BLOCK_REFS` 文案，约 40~60 字符） |
| 省略 `omit` | 本轮一个字符都不给（块为空，或平台关掉了这一路） |
| 规则指纹 `fp` | 规则正文的 `sha256` 前 16 位，由块台账逐块记账 |
| 上下文重建 | 新建 / 切换对端会话、`compact`、`/reset`、归档后重建 |
| 资产 `asset` | 一个「内容不变就不必重发」的长文本单元，由 `createBlockTracker` 按名字记账；现行资产名是 `mechanics` / `style` / `sticker`（插件块走同一套 tracker，名字即块 id） |
| 块 `block` | 注入块注册表里的一个可渲染单元，有 `id` / `owner` / `tag` / `timing`；台账按块逐行记 |

## 2 装配链与块目录

### 2.1 一次唤醒的流水线

1. `corePromptBlocks`（`src/plugins/prompt-blocks.mjs`）按 `profiles` / `timing` 挑出本轮要渲染的块。
2. 每块渲染出部件，得到 `{ id, owner, tag, status, chars }`；空块 `status='empty'`。装配器再把同 `tag` 的部件合并成一段（见 `docs/design/PROMPT_STRUCTURE_SPEC.md` §5）。
3. 机制说明与语感提示词另有一层投递判定（§2.3），决定本轮是全文、引用还是空。
4. 汇总成一行台账写进 `state/logs/traces/prompt-budget.jsonl`（§4）；同一份数据供控制台读口与告警使用。

### 2.2 块目录（节选）

| 块 id | label | tag | priority | 入参 |
| --- | --- | --- | --- | --- |
| `core-mechanics` | 平台提示词 | `behavior` | 145 | `ctx.mechanicsPrompt`（resident 层） |
| `core-style` | 行为提示词 | `behavior` | 148 | `ctx.stylePrompt`（`style.md`） |
| `core-turn` | 本回合怎么收尾 | `action` | 90 | `turn.md`，需要 `act.finish` |
| `core-actions` | 可用动作 | `action` | 95 | `actions.md`，需要 `act.list` |
| `core-outbox` | 怎么说话 | `behavior` | 150 | `outbox.md`，需要 `act.say` |
| `core-snapshot` | 本轮快照 | `tail` | 900 | 渲染后现拼，台账单独补一行 |

记忆段不在核心：由内置插件 `memory` 注册块 `memory`（tag `memory`、priority 210），上限来自插件配置 `inject.maxChars`（默认 2400），见 `MEMORY_SUBSYSTEM.md`。

`core-turn` / `core-actions` / `core-outbox` 的正文来自 `src/runtime/prompt-texts/`，变量（`{{act.*}}` / `{{tool.*}}` / `{{cap.*}}`）未提供时渲染直接抛错；变量清单在 `registry.mjs` 的 `KNOWN_VARIABLES`。完整块表见 `docs/design/PROFILE_INJECTION_CONFIG.md`。

### 2.3 三值投递

台账的 `decide()` 只回答一件事：**这次要不要完整给**（`{ full, fp, empty }`）。三值是它与指纹的比较结果：

| 资产 | 谁决定 | 全量条件 | 不变时 |
| --- | --- | --- | --- |
| `mechanics` | `promptDeliveryPolicy().platform` | 首轮 / 指纹变了 / 距上次够 `refreshWakes` 次或 `refreshHours` 小时 / `platform: 'full'` | `ref`（`BLOCK_REFS.mechanics`） |
| `style` | `behaviorPrompt.injection` | 同上；`injection: 'full'` 恒全量、`'off'` 恒 `omit` | `ref`（`BLOCK_REFS.style`） |
| `sticker` | 同一套 tracker | 同上 | `ref` |

首轮前缀不给空串：首轮那份全文只是普通会话历史，平台压缩会把它整段换掉，空投等于「规则看起来在、其实已经没了」。`forceFull` 只给引导唤醒用，照常带回指纹，下一轮即可退回引用。

### 2.4 内容分层

`mechanics.md` 与 `style.md` 都用 `<resident>` / `<ondemand>` 分两层，层内再用语义标签分节（`<platform-shape>`、`<pacing>` 之类）：

- `resident` 每轮进唤醒提示（场景、认人、内容形态、平台限制这类每次都成立的事实）。
- `ondemand` 不主动投，留在磁盘上，模型用 `admin（op=get_prompt）(section=ondemand)` 现取；`section=full` 按 `resident → ondemand` 拼回全文。

分层的写口在 `writePlatformAsset`：语法坏了直接拒绝（未闭合、重名、未知标签、顺序颠倒、层外有正文），
缺 `prompt.contract` 里 `required` 声明的标签**只提醒不阻断**，与结构问题分开回报（`contract.missing` / `problems`），
`check-profiles` 与 `check-prompt-contract` 两条命令判失败。`platform.yml` 缺 `prompt.format: 2` 的平台读不出来。
只声明 `conversationTypes` 的空平台没有这两段，机制块为空、不注入。

## 3 不变式

| 编号 | 断言 | 实现落点 |
| --- | --- | --- |
| **B1** | 规则可以少给，但不能「给不到」：任何 `omit` / `ref` 都必须留一条可执行的全量获取路径 | `ref` 文案里写明 `section=full` / `section=ondemand`；`admin（op=get_prompt）` 是唯一取全文的入口 |
| **B2** | 省略只在「同一对端会话 + 资产指纹未变」同时成立时允许 | `createBlockTracker.decide()` 的两个比较项（`sessionId` 与 `fp`） |
| **B3** | 上下文重建（换会话 / `compact` / `/reset`）必须让省略立即失效 | 换会话由 `sessionId` 比较自动失效；压缩的两条来源（桥接请求回执、适配器 `compaction` 事件）与 `reset` 都走同一个出口 `clearPromptLedgers(key)` |
| **B4** | 预算只允许裁「可省内容」，不裁本轮状态与安全约束 | 不引入总硬裁：列举类块用 `maxChars`，总量只告警（§5.2） |
| **B5** | 省 token 不得改变「回不回」的判据 | 规则层只影响「怎么说话」，不参与 `docs/spec/MESSAGE_PACING.md` 的准入与节奏 |

B1–B5 是验收前提：任何一条被破坏，方案即为错误，不接受「先上线再补」。

## 4 台账（按块记账）

### 4.1 行格式

`state/logs/traces/prompt-budget.jsonl` 一行一次唤醒：

```json
{"at":"2026-11-24T12:00:00.000Z","k":"wake","key":"qq:group:123","reason":"private","sessionId":"…",
 "total":9876,"blocks":[{"id":"core-mechanics","owner":"core","tag":"mechanics","status":"injected","mode":"ref","chars":88}]}
```

| 字段 | 含义 |
| --- | --- |
| `at` / `k` | 写入时间与记录类型，唤醒固定为 `wake` |
| `key` / `reason` / `sessionId` | 会话、唤醒原因、对端会话 id（省略判据的一半） |
| `total` | 本轮唤醒提示词总字符数（各块 `chars` 之和，快照块补行后计入） |
| `blocks[]` | 本轮每个块的 `{id, owner, tag, status, mode, chars}` |

`normalizeRow` 会丢掉缺 `at` / `key` / 非空 `blocks` 的行，读到坏行只记日志，不让统计塌掉。

### 4.2 `status` 与 `mode` 不是一回事

| 字段 | 取值 | 谁写 |
| --- | --- | --- |
| `status` | `injected` / `truncated` / `empty` / `skipped` | 块注册表：这一块渲染成了什么 |
| `mode` | `full` / `ref` / `omit` | 投递判定：这一轮给的是全文、引用还是空 |

映射规则：`chars === 0` 或 `status === 'empty'` → `mode = 'omit'`；`core-mechanics` / `core-style` 由本轮 `blockPlan` 的 `mode` 决定 `full` 或 `ref`；其余块恒 `full`。`truncated` 是块级上限砍过之后的状态，`chars` 记砍后长度。

### 4.3 落盘与轮转

| 项 | 值 |
| --- | --- |
| 文件 | `state/logs/traces/prompt-budget.jsonl`（`createPromptBudgetLog`） |
| 单文件上限 | `PROMPT_BUDGET_MAX_BYTES` = 4 MB，超限轮转到 `prompt-budget.jsonl.1` |
| 统计窗口 | `windowMs` 默认 24 小时 |
| 写失败 | 只记日志，不影响投递 |

`core-snapshot` 是渲染后现拼的块，注册表的 `blocks` 里没有它，台账会补一行（`tag: 'snapshot'`），避免它的体量从 `total` 里凭空消失。折叠摘要与媒体行也记在这一行上。

## 5 统计与告警口径

### 5.1 `stats()` 输出

`promptBudget.stats({ threshold })` 返回：

| 字段 | 含义 |
| --- | --- |
| `windowHours` / `samples` | 窗口小时数与样本数 |
| `avgChars` / `maxChars` | 窗口内 `total` 的均值与峰值 |
| `overThreshold` | `total > threshold` 的次数 |
| `blocks[]` | 每块 `{id, owner, tag, samples, avgChars, maxChars, full, ref, omit, fullRate}` |

`fullRate = full / samples`，是判断「复用有没有生效」的唯一口径。

### 5.2 告警阈值

| 项 | 值 / 来源 |
| --- | --- |
| 总量告警阈值 | `config.limits.promptBlocks.total`（默认 `PROMPT_TOTAL_WARN_CHARS` = 20000）；`0` = 不告警 |
| 超阈值行为 | 写一条 warn 日志，`overThreshold` 计数 +1；**不裁内容** |
| 块级上限 | `config.limits.promptBlocks.perBlockDefault` 兜底，`config.promptBlocks[id].maxChars` 单独覆盖；`0` 或空 = 不限 |
| 人格卡上限 | 同一份 `promptBlocks['core-persona'].maxChars`，夹到 1000~20000 |

`total` 只观测不硬裁：把总量砍掉会连带砍掉状态与安全约束，违反 B4。

### 5.3 读数的三个常见判据

- 某块 `fullRate` 长期贴着 1：指纹每轮都在变（正文被别的进程改写、时间戳抖动），复用没生效。
- 某块 `fullRate` 长期低于 1/30：`refreshWakes` 偏大，规则可能已经过期还在用引用。
- `overThreshold` 持续增长但 `maxChars` 没涨：块数变多了（新块没有 `maxChars`），先查 §2.2 的块表。

## 6 控制台读口

| 入口 | 方法 | 返回 / 作用 |
| --- | --- | --- |
| `/api/prompt-blocks` | `GET` | `{ profiles, tags, limits{total,perBlockDefault,roleInjectMaxChars}, delivery{platform,refreshWakes,refreshHours,behaviorInjection}, lastWake, budget, blocks[] }`；`blocks` 末尾补一个 `core-persona` 虚拟块，让控制台用同一张表管它 |
| `/api/prompt-blocks` | `PATCH` | `promptBlocks{id:{enabled,maxChars}}`、`limits`、`delivery{platform,refreshWakes,refreshHours,behaviorInjection}`；写盘后立刻作用到截断点 |
| `/api/platform/prompts/:id` | `GET` | 机制说明正文；带 `?section=resident|ondemand|full` 只看单层（控制台预览用） |
| `/api/platforms/:id/behavior` | `GET/PUT` | `behavior` 段 + `style.md` 正文；还原走 `/behavior/restore` |

`lastWake` 是最近一行的原样回放（排障时先看它）；`budget` 是 §5.1 的统计，`threshold` 取当前生效的告警阈值。

投递状态发生翻转（`mode` 从 `full` 变成 `ref`/`omit`，或反过来）时写审计事件 `prompt_delivery_changed`，字段 `{key, asset, from, to, reason}`。

## 7 验收口径

| 指标 | 口径 | 目标 |
| --- | --- | --- |
| 唤醒总量 | `stats().maxChars` / `avgChars` | P90 在阈值内，`overThreshold` = 0 |
| 机制说明复用 | `blocks['core-mechanics'].fullRate` | ≤ 1/30 唤醒（首轮与正文变更除外） |
| 语感提示词复用 | `blocks['core-style'].fullRate` | 同上；`injection: 'off'` 时恒 0 |
| 引用成本 | `ref` 行字符数 | 40~60，且带 `section=` 取回路径 |
| 旧块 id | `core-platform-prompt` / `core-behavior-prompt` 出现次数 | 0 |
| 空平台 | 只声明 `conversationTypes` 时的提示词 | 无平台词、体积在上限内 |
| 回不回 | 被 @ 必回率 | 不下降（B5） |

门禁：`npm run test:prompt-blocks`、`test:prompt-budget`、`test:core-prompt-blocks`、`test:prompt-golden`
（缺省值金样），以及 `node scripts/verify-adaptation.mjs --layer repo`（文本归属 / 出厂副本 / 空平台三道闸）。

## 8 维护约定

| 要改的东西 | 改哪里 | 必须一起改 |
| --- | --- | --- |
| 新增注入块 | `src/plugins/prompt-blocks.mjs` 注册表 | 本文 §2.2、控制台夹具 `scripts/console-ui-fixture.mjs`、`test-core-prompt-blocks` |
| 改投递强度 | `platformPromptDecide` / `stylePromptDecide` 的调用点 | 本文 §2.3、`test-prompt-blocks` |
| 改台账字段 | `src/prompt-budget.mjs` | 本文 §4、`scripts/measure-message-link.mjs`（按 `blocks[]` 读） |
| 改告警阈值 | `config.limits.promptBlocks.total` | 本文 §5.2、`test-prompt-budget` |
| 改机制说明分层 | `src/user-side/prompt.mjs`（`PROMPT_SECTIONS`） | 本文 §2.4、`test-neutral-platform`、`check-profiles` |

## 9 相关文档

- `docs/design/PROFILE_INJECTION_CONFIG.md`：块注册表机制（tag / timing / profiles）、类别顺序与装配器。
- `docs/spec/PROFILES_MODEL.md`：`mechanics.md` / `style.md` 的归属、出厂副本与三道闸。
- `docs/spec/MESSAGE_PACING.md`：唤醒时机与预算；本文只算「一次唤醒里发什么」。
- `docs/guides/TOKEN_USAGE_CONSOLE.md`：token 账本与看板口径。
