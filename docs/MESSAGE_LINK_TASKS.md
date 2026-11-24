# 消息链路重构：任务清单与偏差记录

> 配套：[MESSAGE_LINK_REWORK.md](MESSAGE_LINK_REWORK.md)（设计 v0.3）、[MESSAGE_LINK_PROMPT_DIFF.md](MESSAGE_LINK_PROMPT_DIFF.md)（提示词逐条对照）、[MESSAGE_LINK_SPEC.md](MESSAGE_LINK_SPEC.md)（实现基线）。
> 本文只管两件事：**这一批做什么、什么算做完**；**实施时偏离了 spec 的每一处，都要先登记再合并**。

## 0. 使用规则

1. **一次只开一批**（除标注 ∥ 的并行项）。上一批的「退出门槛」没过，不开下一批。
2. **顺序即依赖**：批次号连续的依赖是设计好的，不要跳批。
3. **退出门槛必须跑命令**：写「已验证」不算，贴命令与输出摘要。
4. **偏差先登记后合并**：ID 形如 `DEV-B3-02`；`P0` 影响不变量、`P1` 影响指标、`P2` 仅实现细节。未登记的偏差在 review 时按缺陷处理。
5. 每批收尾补一行「批次小结」：日期、实际改的文件、门槛结果、遗留偏差 ID。

## 1. 批次总览

| 批次 | 主题 | 规模 | 依赖 | 退出门槛（摘要） |
|---|---|---|---|---|
| **B0** | 观测与台账（不改行为） | 小 | — | 四类台账新字段落盘；线上行为零变化 |
| **B1** | Inbox 内核（影子双写） | 中 | B0 | 影子期新旧两路「该不该唤醒」一致率 ≥ 99.5%，且旧路仍是唯一执行者 |
| **B2** | Dispatcher 切换 | 大 | B1 | 新 Dispatcher 接管唤醒；延迟 p90 达标；`overflow` 计数为 0 |
| **B3** | Turn 契约与删除等待 | 大 | B2 | `wait_for_messages` 调用 0；纯聊天回合 step p50 ≤ 2；终态缺失率 < 0.5% |
| **B4** | 工具面三件套 + 提示词模板化 | 大 | B3 | 模型侧只剩 5 个组；模板无 `op=`；prompt ≤ 4k 字符 |
| **B5** | 平台侧重划（改名 / lexicon / 三闸） | 中 | B4 | 平台侧 9775 → ≈3200；三道闸全绿；旧名 grep 为 0 |
| **B6** | Outbox 分链与媒介后台化 | 中 | B2 | 单会话慢发送不影响其它会话；媒体发送回合墙钟 < 5s |
| **B7** | 收尾：迁移、删除、文档、回放 | 小 | B3–B6 | 旧符号 grep 为 0；迁移脚本幂等；全量回放三项硬指标达标 |

## 2. 分批任务

### B0 · 观测与台账（不改行为）

**目标**：先能看见，再动手。本批只加字段与文件，不加任何分支。

- [x] 基线：`scripts/measure-message-link.mjs` + `docs/MESSAGE_LINK_BASELINE.md`（7 天窗口，改动前的数已固定）。
- [ ] `state/turn-log.jsonl`：每次投递写一行 `{turnId,key,reason,tier,startedAt,endedAt,terminal,via,steps,toolCalls,snapshotChars,outboxMs}`（`via: explicit|turn/end|timeout`）。
- [ ] `scheduling.jsonl` 的 `deliver` 行补 `queuedBecause: busy|budget|batch|none`、`queueMs`、`batchSize`。
- [ ] `prompt-budget.jsonl` 改为按块记账：`{at,key,reason,profile,blocks:[{id,status,chars}],total}`，**旧字段同批删除**（不留兼容层），读它的脚本与文档一改到底。
- [ ] `token-usage.jsonl` 每行补 `turnId`（与 `turn-log` 对齐）。
- [ ] 采样脚本 `scripts/stat-turnlog.mjs`：输出 step/墙钟/终态分布/延迟分位（供 §11 验收复用）。

**交付物**：上述字段 + 一个统计脚本。**不改**任何唤醒/发送路径。
**退出**：连续 24h 有数据；`npm run verify:repo` 107 项通过；抽样对比改动前后 wake 次数与人读感无差异。

### B1 · Inbox 内核（影子双写）

**目标**：事件有独立真源，但**还没有人用它做决定**。

- [ ] 新增 `src/inbox/index.mjs`（接口见 SPEC §4.1）：`append/listSince/digest/cursor/advanceTo/stats`。
- [ ] 落盘 `state/inbox/<key>.jsonl`（append-only、按天切、按字节限容、digest 折叠）。
- [ ] 入站路径**双写**：现有落库之后追加一条 Inbox 事件（seq 与现有未读缓冲同源，保证可对账）。
- [ ] 对账脚本 `scripts/inbox-parity.mjs`：比对新旧两条路的「未读集合 / 是否该唤醒」，输出差异。
- [ ] 平台适配层需要新增的唯一判定：`directed`（@ / 回复 bot / 私聊 / 点名）——只在本层算，核心不认平台编码。
- [ ] 单元测试 `scripts/test-inbox.mjs`：seq 单调、重启不回退、digest 保底、字节上限。

**退出**：影子期 ≥ 24h，`inbox-parity` 一致率 ≥ 99.5%（差异逐条解释并登记）。

### B2 · Dispatcher 切换

**目标**：唤醒由 Dispatcher 统一决定；`overflow` 不再丢唤醒。

- [ ] 新增 `src/scheduling/dispatcher.mjs`：`plan()` 纯函数（输入 Inbox 尾部 + 游标 + 预算 + 行为，输出 `{action, tier, dueAt, reason, batch, queuedBecause}`）。
- [ ] 两级合批窗：`quiet` 与非 `maxWait`（参数来自 `policy`，新增 `quietAdaptive`）；窗口内追加并重置 quiet。
- [ ] 超容量改 digest 唤醒：`cursor.mjs` 的 `overflowed` 语义改为「本轮未逐条展示但已唤醒」，删除「让模型补读」分支。
- [ ] 快照分级：direct 全文 / ambient 一行摘要 + 未读数 + 展开入口。
- [ ] 唤醒原因语义化：`direct|ambient|resume|followup|probe`（平台内部原因映射为这五种，出核心后不复现平台词）。
- [ ] 19 条「延后 / 暂存 / 丢弃」分支收敛为「排队 + deferred」两态：只保留「插件显式 drop」与「补收太旧」两种真丢弃，且都要写台账（清单见 SPEC 附录 A.6）。
- [ ] `replyCheck` 语义改为 `followup`（自己刚说过话回来看看），保留定时器与参数来源（`pacing`）。
- [ ] 更新 `test-scheduling.mjs` / `test-silence-schedule.mjs` / `test-session-proactive.mjs` 里依赖 `pendingWakeBatch`、`pendingWakeReasons` 的断言。
- [ ] 拆掉旧的唤醒决策分支（旧合批/预算/`pendingWakeReasons` 直接唤醒路径），**不保留开关**。
- [ ] 测试 `test-dispatcher.mjs`（决策表逐条）+ 更新 `test-session-lifecycle.mjs` 里受影响的断言。

**退出**：延迟 direct p90 ≤ 5s / ambient p90 ≤ 60s；`overflow` 24h 计数 0；wake 次数不高于 B1 基线。

### B3 · Turn 契约与删除等待

**目标**：回合内不存在「挂着等消息」。这是用户第一诉求的正面解决。

- [ ] 新增 `src/turn/index.mjs`：`open/finish/settle/sweep`，三级收敛（显式 `turn_finish` → `turn/end` → 45s 无活动 / 总上限 300s）。
- [ ] `deferred` 内核计时：`until: "quiet:300s"`、`onEvent: any|directed`、到点唤 `resume`；管理员指令与被 @ 不受抑制。
- [ ] 删除 `POST /api/socialV2/wait`、`activeWaits` 租约、429 分支。
- [ ] 删除 `preSleepWait*` 状态、`preSleepWaitBlockedV2` 硬闸、`EXPLICIT_END_RE`、`preSleepText` / `replyText` 生成逻辑。
- [ ] 删除 `read_messages(op=wait_for_messages)` 与 `conversation_state(op=mark_read|set_wake_config)` 的模型入口（HTTP 端点在 B4 一起下掉，工具描述先删）。
- [ ] 迁移：`state/session-runtime.json` 的 `preSleepWait*` 字段一次性删除（迁移脚本 B7 统一跑，B3 只停止读写）。
- [ ] 测试 `test-turn-contract.mjs`：三种终态收敛、`turn/end` 丢失兜底、deferred 取消。

**退出**：工具台账里 `wait_for_messages` 调用 0；回合墙钟 p50 ≤ 25s；`terminal` 缺失率 < 0.5%；无「会话繁忙」排队超过 2 次/天。

### B4 · 工具面三件套 + 提示词模板化

**目标**：模型侧只剩 `inbox_snapshot` / `say` / `turn_finish` 三个新入口 + 既有能力组。

- [ ] `src/tools/` 引入 `ACTIONS` 注册表：`{key, aliases, params, summary, requires: [capability], maxBlockMs}`。
- [ ] 新增三个组：`inbox_snapshot({since?,limit?})`、`say({messages[],replyTo?,mention?,media?,reactions?})`、`turn_finish({terminal,readThroughSeq,until?,onEvent?})`；删除旧组内的对应 op。
- [ ] 新 HTTP 端点：`/api/inbox/snapshot`、`/api/outbox/say`、`/api/turn/finish`（沿用 `x-agent-token` 鉴权与 403/429 语义，但不再有「同会话已有一个等待中」这类租约）。
- [ ] `src/runtime/prompt-texts/{turn,actions,outbox}.md` + `registry.mjs`；渲染 fail-fast（未定义变量直接启动失败）。
- [ ] 动作清单由注册表生成（按平台能力位裁剪），删掉手写的 `wakeTaskTextFor` 12 分支话术，改为「原因数据 + 平台话术（缺省中性句）」。
- [ ] 提示词块表重构（新增 `core-turn`/`core-actions`/`core-outbox`，删 `core-pre-sleep`/`core-reply-rhythm`，快照块换新头）。
- [ ] 更新 `test-prompt-registry.mjs` / `test-core-prompt-blocks.mjs` / `test-prompt-blocks.mjs` 的断言。

**退出**：模型可见工具组为 8 组（`inbox_snapshot` / `say` / `turn_finish` / `get_member` / `act` / `memory` / `slang` / `admin`），旧 `send` / `read_messages` / `conversation_state` 组消失；`grep -r "op=" src/runtime/prompt-texts` 为 0；稳态 prompt ≤ 4k；action 清单渲染无 `undefined`。

### B5 · 平台侧重划（改名 / lexicon / 三闸）

**目标**：核心不再说平台的话，平台不再教怎么用工具。

- [ ] `prompt.md` → `mechanics.md`（只剩 `resident` + `ondemand`，`boot` 段整段删除）；`prompt.default.md` 同步。
- [ ] `behavior.md` → `style.md`（删【等、回与沉睡前观察】整段）；`behavior.default.md` 同步。
- [ ] 新增 `lexicon.yml`（`endPhrases` 等），接上原本由 `EXPLICIT_END_RE` 承担的「结束语」判定。
- [ ] `platform.yml`：`prompt: {active: mechanics.md, default: mechanics.default.md}`、`behavior.prompt: style.md`、`behavior.deferred: {enabled, minQuietMs, maxQuietMs}`；删 `behavior.wait`。
- [ ] 代码侧改文件名常量：`src/user-side/prompt.mjs`、`src/platforms/index.mjs`（`promptFileOf` 默认值）、`src/runtime/prompt-compose.mjs`、控制台两个页面与 6 个脚本（清单见 SPEC 附录 B）。
- [ ] 三道闸进 `verify:repo`：归属 lint、空平台测试 `scripts/test-neutral-platform.mjs`、出厂副本一致性。
- [ ] 控制台「行为与提示词」页：字段组由 `wait` 改 `deferred`，文案去掉「三层 / boot」，复用现有表单与卡片组件，不新增样式。
- [ ] 重烤基准夹具 `scripts/fixtures/wake-prompt-golden.json`（块 id 与段名都变），并让 `test-prompt-golden.mjs` 覆盖全部 reason 分支。

**退出**：平台侧总字符 ≈3200（±10%）；三闸绿；`grep -r "prompt\.md\|behavior\.md" src public scripts profiles` 为 0（文档与 CHANGELOG 除外）。

### B6 · Outbox 分链与媒介后台化

**目标**：一条慢发送不再拖住所有人。

- [ ] `src/outbox/index.mjs`：每会话逻辑链 + 每平台物理链；替换全局 `sendChain`。
- [ ] `say({media})` 立即返回 `handle`，后台上传/发送；结果事件回注（成功/失败/重试），失败时模型可决定是否解释。
- [ ] 内容驱动分条：换行=一条；超长按句读切；条间「字数×速率 + 抖动」（QQ 30ms/字）；`typing` 能力位。
- [ ] 拆句检测升级为自动合并（现有 `splitWarn` 保留为台账）。
- [ ] 删除 `/api/media/send` 的同步等待路径与 MCP 的 30s 超时假设。

**退出**：媒体发送回合墙钟 < 5s；单会话慢发送对他会话延迟影响 < 200ms；出站失败率不升。

### B7 · 收尾：迁移、删除、文档、回放

- [ ] 迁移脚本 `scripts/migrate-*.mjs`：删 `session-runtime.json` 的 `preSleepWait*`/`wakeOverflow`/`pendingAmbient`、删 `behavior.wait`、按需重写 `platform.yml`；幂等。
- [ ] 删除清单收尾（SPEC §9 全表逐条勾）：旧符号、旧路由、旧工具、旧文件名、旧测试断言。
- [ ] 文档同步：`MESSAGE_PACING.md`（重写参数手册）、`PROFILES_MODEL.md`（文件名与 `deferred`）、`PROMPT_BUDGET.md`（按块记账）、`SESSION_UNIFICATION.md`、`FOLDER_MAP.md`、`docs/README.md` 索引、本三件套。
- [ ] 全量回放：同一批真实事件 → 体积/延迟/step/未展示消息四项对比表。

**退出**：`npm run verify:repo` 全绿；旧符号 grep 0；回放三项硬指标达标；README 索引已收录本文与 SPEC。

## 3. 偏差记录

**格式**：一行一条，`ID | 批次 | 设计条款 | 计划做法 | 实际做法 | 原因 | 影响 | 处理 | 状态`。

| ID | 批次 | 设计条款 | 计划做法 | 实际做法 | 原因 | 影响 | 处理 | 状态 |
|---|---|---|---|---|---|---|---|---|
| — | — | — | — | — | — | — | — | — |

规则：

- 开工前发现 spec 本身不可实现 → 先记 `DEV-xx` 并停下讨论，**不要**边改边写。
- 只影响实现细节（命名、文件切分）且不改变不变量与指标 → `P2`，可自行决定，事后补记。
- 触及不变量（SPEC §2）或 §11 指标 → `P0/P1`，必须停下，等确认后再继续。
- 每条偏差都要写「影响」：不写「无」，写「验收项 X 改为 Y」或「指标 Z 预计下降 N%」。

## 4. 进度表

| 批次 | 状态 | 开始 | 完成 | 门槛结果 | 遗留偏差 |
|---|---|---|---|---|---|
| B0 | 进行中（基线已完成） | 2026-11-24 | | 基线数已入库，字段待落盘 | |
| B1 | 未开始 | | | | |
| B2 | 未开始 | | | | |
| B3 | 未开始 | | | | |
| B4 | 未开始 | | | | |
| B5 | 未开始 | | | | |
| B6 | 未开始 | | | | |
| B7 | 未开始 | | | | |

## 5. 风险跟踪（跨批次）

| 风险 | 影响批次 | 观测手段 | 预案 |
|---|---|---|---|
| `turn/end` 事件丢失 | B3 | `turn-log` 的 `via=timeout` 占比 | > 5% 时把无活动超时从 45s 降到 25s，并查 DSH 事件流 |
| 模型不调 `turn_finish` | B3/B4 | `terminal=unknown` 率 | > 2% 时在快照动作清单里把 `turn_finish` 提到首行 |
| 平台侧压到 3200 后行为退化 | B5 | 平均回复字数、主动开话题率、分条数 | 回落 > 15% 时从 `style.md` 恢复具体段落，而不是加回机制说明 |
| 影子期与线上不一致 | B1/B2 | `inbox-parity` 差异清单 | 差异按「平台判定 / 合批时机 / 游标」三类归因，不放过任一未解释项 |
| 控制台改名漏改 | B5 | 页面 e2e 快照 + grep | 用 `test-console-static` 断言页面不出现旧文件名 |
