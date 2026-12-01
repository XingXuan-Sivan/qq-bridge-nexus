# 在场模型 · 任务清单与偏差记录

> 设计稿 `docs/spec/PRESENCE_MODEL.md` · 实现规格 `docs/spec/PRESENCE_SPEC.md`。
> 用法：一次只做一批，做完就把状态改成 `已验`；任何偏离规格的改动都先登记到 §3 再合并。

## 0. 使用规则

1. **顺序即依赖**：P0 全部完成后才开始 P1（P1 与 P0 叠在一起会让观感归因变难）。
2. **每批一个提交**：提交信息用 `feat(presence): …` / `test(presence): …`，一批里不混无关改动。
3. **门槛必须真跑**：`npm run test:audit` 与 `npm run verify:repo` 全部通过才算完成，不接受「看起来没问题」。
4. **偏差先登记**：计划与实际不一致时，先在 §3 写一行，再决定是否合并。
5. **不留双轨**：同一件事不允许出现「新老两套并存」，改完就删旧的判断分支。

## 1. 批次总览

| 批次 | 主题 | 依赖 | 状态 |
|---|---|---|---|
| P0-1 | 热度原语与策略 | — | 已完成 |
| P0-2 | 快照窗口与后 N 条全文 | — | 待做 |
| P0-3 | 投递口接入热度 | P0-1 | 已完成 |
| P0-4 | 提示词三条 | — | 已完成 |
| P0-5 | 观测与验收 | P0-1..P0-4 | 进行中（等 24h 数据） |
| P1-1 | 热会话注入 ambient | P0-3 | 已完成 |
| P1-2 | 表情随机注入 + 意图点单 | — | 已完成 |
| P1-3 | 引用开关与节奏 | P0-4 | 已完成 |
| P1-4 | 文档收尾与门禁 | P1-1..P1-3 | 已完成 |

## 2. 任务

### P0-1 热度原语与策略

- [x] 新建 `src/scheduling/heat.mjs`：`HEAT_TIERS`、`heatOf(st, {policy, now})`（规格 §2.1）
- [x] `src/scheduling/policy.mjs`：`DEFAULT_POLICY.heat`、`resolveSchedulingPolicy()` 收口已知键（`effectivePolicy` 放在 heat.mjs，见偏差 D-001）
- [x] `src/scheduling/dispatcher.mjs`：返回值增加 `heat`，不改判定顺序（§2.3）
- [x] 新建 `scripts/test-heat.mjs`：三档、窗口边界、去重、`spokeRecently`、`effectivePolicy` 覆盖表（§7）

**退出**：`node scripts/test-heat.mjs` 全绿；`npm run test:audit` 不回归。

### P0-2 快照窗口与后 N 条全文

- [x] `src/bridge.js`：`wakeInjectSettings()` 的 `wakeMessageLimit` 兜底 12→20；`WAKE_INJECT_BOUNDS` 增 `fullTextMessages:[0,20]`（§2.6）
- [x] `buildWakeSnapshotV2`：`tryAdd(field, msg, brief)` 三参；`unread` 的最后 `fullTextMessages` 条走 `compactModelMessage`，更早走 `brief`；`recent` 一律摘要；`packet.brief` 语义改为「含摘要行」
- [x] `scripts/test-inbox-snapshot.mjs`（有则改、无则建）：20 条窗口、后 6 条全文、`wakeMaxChars` 截断优先级（未读 > 最近 > 摘要）

**退出**：快照测试全绿；真实唤醒里 `prompt-budget.jsonl` 的 `core-wake-snapshot` 字数上升 ≤ 900。

### P0-3 投递口接入热度

- [x] `src/bridge.js`（约 `:16440`）：同一处算 `heat` 与 `effectivePolicy`，`planDispatch` 与 `paceVerdict` 共用（§2.5）
- [x] `src/session/pace.mjs`：`paceVerdict` 增 `cooldownFloorMs`，冷却取 `max`（§2.4）
- [x] `noteSchedulingEvent('deliver', {..., heat: tier})`；`scripts/watch-message-link.mjs` 解析该字段
- [x] `scripts/test-dispatcher.mjs`（改）：热档 20s/2s/4s；令牌桶换参数后仍按上限放行（令牌桶覆盖在 `test-heat.mjs`）

**退出**：`test-dispatch` 全绿；`node scripts/watch-message-link.mjs --hours 2` 能打印 `heat` 分布。

### P0-4 提示词三条

- [x] `profiles/platforms/qq/style.md`：【分条与节奏】换成固定一句（删条数与字数）；新增【引用节奏】一段
- [x] `profiles/platforms/qq/mechanics.md:23`：删劝导句，留平台事实
- [x] `src/runtime/prompt-texts/notices/social.mjs:86`：删 `[SILENT]` 整行
- [x] 重生成金标 `scripts/fixtures/wake-prompt-golden.json`（52 个变体字段同步）
- [x] `npm run verify:repo`（含副本逐字一致与 section 断言）

**退出**：`test-prompt-golden` 与 `check-profiles` 全绿。

### P0-5 观测与验收

- [x] `scripts/watch-message-link.mjs` 增三列/三判据：`heat` 分布、`wakes_per_hour`（排除 direct）、`overflow_per_day ≤ 165`（另加 `quote_ratio`）
- [ ] 跑 24 小时后写一份对照（V2 / P0 前后）：唤醒间隔、条数 p50、发言回合占比、挤出数、每回合新输入
- [ ] 更新 `docs/spec/PRESENCE_MODEL.md` 的 §8 实测列

**退出**：对照表落文档；四条验收至少两条达标、其余有明确归因。

### P1-1 热会话注入 ambient

- [x] `src/bridge.js`（`:16471`）：`injectAmbient = heat.tier === 'hot' && policy.heat.injectAmbient` 并入注入条件（§2.5；口径抽成 `shouldInjectAmbient`，见偏差 D-003）
- [x] 注入口径与开关的用例进 `scripts/test-heat.mjs`（热/温/冷、开关关掉、无热度信息）

**退出**：`scheduling.jsonl` 出现 `inject` 行且 `ok:true` 占比 ≥ 90%。

### P1-2 表情：随机注入 + 意图点单

- [x] `src/sticker-lib.js`：`buildStickerContext(entries, {max, rng})` 随机抽（有备注优先、删用量标注）；新增 `resolveStickerIntent`（四级打分 + 软权重抽签）；别名写入上限 5（§2.7）
- [x] `src/user-side/adapters/qq/sticker/behavior.mjs` `resolve`：`findSticker ?? resolveStickerIntent`，未命中返回 `null`、由运行时记 `miss`（§2.8）
- [x] `profiles/platforms/qq/platform.yml` + 内核默认值：`sticker.injectList:false`、收藏闸门 4/分 20/时（表情字段本来就没有 schema 枚举，见偏差 D-004）
- [x] `style.md` 加表情节奏与收藏各一句（§3.2）
- [x] `scripts/test-stickers.mjs`（改）：随机注入、四级打分、别名上限、未命中文案

**退出**：表情测试全绿；24 小时内出现 ≥1 次表情且单张占比 ≤50%；收藏 ≥2 张/天。

### P1-3 引用开关与节奏

- [x] `profiles/platforms/qq/platform.yml` + 内核默认值：`send.allowQuote: true`
- [x] `src/bridge.js` `say`：`allowQuote===false` 时删 `replyTo`（`mention` 不动），落 `state/outbound.jsonl`（§2.9/2.10）
- [x] `style.md`：【引用节奏】已在 P0-4 落地，本批只补开关语义到 `mechanics.md`（一行事实）
- [x] 引用开关用例进 `scripts/test-outbox-say.mjs`（关掉 → 无 reply 段 + `dropped`；打开 → 带引用 + `kept`；见偏差 D-005）
- [x] `scripts/watch-message-link.mjs`：`quote_ratio` 判据 ≤40%

**退出**：`quote_ratio` 可算；开关切换后下一轮生效。

### P1-4 文档收尾

- [x] `docs/spec/PRESENCE_MODEL.md` §7 成本表补「实测」列；§10 批次状态改为已实施
- [x] `docs/README.md` 索引补 `PRESENCE_SPEC.md` / `PRESENCE_TASKS.md`（已在前一批随文档落表）
- [x] `docs/spec/MESSAGE_PACING.md`：窗口表与 ambient 令牌桶表按热度拆档（idle/warm/hot），`effectivePolicy()` 作为唯一口径

**退出**：`npm run verify:repo` 全绿（文档检查含在内）。

## 3. 偏差记录

| ID | 批次 | 规格条款 | 计划 | 实际 | 原因 | 影响 | 处理 | 状态 |
|---|---|---|---|---|---|---|---|---|
| D-001 | P0-1 | §2.2 `effectivePolicy` 与解析同文件 | 写在 `policy.mjs` | 写在 `heat.mjs` | `policy.mjs` 是「声明 → 策略对象」的纯解析，不该知道热度；反向依赖会让策略层带上业务语义 | 无：调用方只 import 名字，签名一致 | 规格 §2.2 与任务勾选项已按实况改写 | 已记录（P2） |
| D-002 | P0-5 | §2.5 只有 direct/ambient 两桶 | clock 全部不耗预算 | clock 中 followup/idle/silenceEnded/probe 按 ambient 桶计 | 实测 2 小时 41 次非 direct 投递里 17 次是 clock，不纳入则「≤12 次/时」形同虚设 | 无：仍是同一个桶，只是记账口径扩大 | MESSAGE_PACING §6.3 与 SPEC §2.2 已改 | 已记录（P1） |
| D-005 | P1-3 | §2.11 新建 `test-outbound-quote.mjs` | 单独脚本 | 并进 `test-outbox-say.mjs` | 该文件已有完整 HTTP + 夹具网关脚手架，另开一份会把同一套 `post`/`waitFor` 再抄一遍 | 无：用例数与断言不变 | TASKS 该行已按实况改写 | 已记录（P2） |
| D-004 | P1-2 | §3.1 同步 `platform.schema.json` | 在 schema 里加三键 | 只改 `platform.yml` 与内核默认值 | `behavior.schema.json` 没有枚举 sticker/send 段，`platform.schema.json` 的 behavior 也是开放对象，补键无处可补 | 无：`normalizeBehavior` 仍按白名单收敛 | SPEC §3.1 的 schema 半句已删 | 已记录（P2） |

分级：`P0` 影响正确性（必须修）· `P1` 影响体验（当批修）· `P2` 可延后（登记即可，不得口头带过）。

## 4. 进度

| 批次 | 状态 | 提交 | 备注 |
|---|---|---|---|
| P0-1 | 已完成 | 见 git log | 热度原语 + 策略覆盖 + 调度返回 `heat`；投递口已按热度算预算（P0-3 首项顺带落地） |
| P0-2 | 已完成 | 详见 §2 P0-2 | 窗口 20 + 末尾 6 条全文，控制台与端点同步 |
| P0-3 | 已完成 | 详见 §2 P0-3 | 投递口按热度算预算与冷却下限；台账记 `heat`；自检脚本打印热度分布 |
| P0-4 | 已完成 | 详见 §2 P0-4 | 分条固定一句、引用节奏迁到语感层、删 `[SILENT]` 行、金标与出厂副本同步 |
| P0-5 | 进行中 | `cfd0a25`、`a34eef8` | 投递按桶限流（clock 抢话也计入）、自检三列三判据已上线；剩 24h 前后对照与 §8 实测列 |
| P1-1 | 已完成 | `4902894` | 热会话回合内注入 ambient（`shouldInjectAmbient`） |
| P1-2 | 已完成 | 见本批提交 | 清单默认不注入、打开时随机抽 8；按意思点名 + 别名 |
| P1-3 | 已完成 | 见本批提交 | 一个总开关 + 语感层节奏；台账 `outbound.jsonl`；自检算引用率 |
| P1-4 | 已完成 | 见本批提交 | 成本实测列、批次状态、节奏文档去掉「固定节拍」旧口径 |

## 5. 跨批风险

| 风险 | 触发条件 | 预案 |
|---|---|---|
| 唤醒上限与热度互相抵消 | hot 档桶参数写错，实际唤醒仍 20+/时 | 上线后看 `wakes_per_hour`；不对就把 `maxWakesPerHour.hot` 降到 10 |
| 快照变长触发预算截断 | 20 条 + 6 条全文超 `wakeMaxChars` 6000 | 优先截更早的摘要行；仍超则把 `fullTextMessages` 降到 4 |
| 注入把回合拖长 | 热群连续注入 | 已有 3s 间隔 + 5 条上限 + 300s 回合上限；超了就关 `injectAmbient` |
| 意图解析误配 | 打分过松 | 阈值 0.34 可调；先看 `state/stickers.json` 的 `aliases` 是否越写越乱 |
| 引用开关被误关 | 用户在控制台把 `allowQuote` 关掉后忘记开 | 关闭时 `state/outbound.jsonl` 全 `dropped`，自检脚本可发现 |
