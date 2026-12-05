# 在场窗口 · 任务清单与偏差记录

> 规格 `docs/spec/PRESENCE_WINDOW_SPEC.md`；方案 `docs/_internal/PRESENCE_PLAN.md`；实施前基线 `docs/design/PRESENCE_WINDOW_BASELINE.md`。
> 用法：一次只做一批，做完把状态改成 `已验`；任何偏离规格的改动，先在 §3 登记再合并。门禁判据是「基线红项不增加」，基线见上。

## 0. 使用规则

1. **顺序即依赖**：B1 完成后才开始 B2；B3 依赖 B2；B4 可并行但必须在 B2 之后合入（badge 读的字段由 B2 提供）。
2. **每批一个提交**：`feat(presence): …` / `fix(presence): …` / `chore(config): …`，一批里不混无关改动。
3. **门槛必须真跑**：每批至少跑「本批新增测试 + `test-scheduling` + `test-scheduler`」，B2/B3/B8 追加 `npm run test:audit` 与 `verify:repo`。
4. **偏差先登记**：计划与实际不一致，先在 §3 写一行（含原因与影响），再决定是否合并。
5. **不留双轨**：B2 里「新窗口」与「旧 wait」必须同批删净；不允许「先留着、下批再删」。

## 1. 批次总览

| 批次 | 主题 | 依赖 | 状态 |
|---|---|---|---|
| B1 | 契约：`inboxSnapshot` → `inbox` + 诊断 | — | 已验 |
| B2 | 在场主体：动作组 + API + 调度接线 + 提示词 + 观测 + 删 wait | B1 | 已验 |
| B3 | 闸门：`turn_finish` 拦截 | B2 | 已验 |
| B4 | 控制台：会话页在场 badge + 删「模式」列 | B2 | 已验 |
| B5 | 预设机制字段：`quietMs/requestMs` 增，`waitMs/maxExchanges/checkMs` 删 | B2 | 已验 |
| B6 | 校准：发送 8/60、开话题 0.3、`wakesPerHour` 8/10/12、唤醒最小间隔 60 秒 | B5 | 已验（60 秒未做） |
| B7 | v1 补齐：`spin` 拆 `idle/proactive`、`retryAfterMs/maxProbes` | B5 | 未做（D-005） |
| B8 | 配置清理与收尾：删死配置、收窄 deferred、文档索引、全量门禁与真实回归 | B1–B7 | 部分（D-006） |

## 2. 任务

### B1 契约改名与诊断

- [x] `profiles/platforms/qq/platform.yml:9`：`inboxSnapshot` → `inbox`
- [x] `src/actions/groups/inbox_snapshot.mjs:17,40`：`requires: ['inbox']`
- [x] `src/bridge.js` 13 处守卫（8976/9027/9050/9066/9078/9165/9169/10239/10256/10381/10415/10715/14779）改 `'inbox'`
- [x] `src/platforms/activate.mjs`：`connect` 平台缺 `inbox` → error 诊断 + 启动日志一行，不阻断
- [x] 改 `scripts/test-inbox-snapshot.mjs:110`、`scripts/test-token-economy.mjs:198-204,258-261`
- [x] 新增 `scripts/test-platform-capabilities.mjs`（4 条）并登记到 `test-audit.mjs`
- [x] 文档：`docs/spec/ACTION_MODEL.md` §2.1 写明 `inbox` 为必备位、旧名只点名不兼容

**退出**：`node scripts/test-inbox-snapshot.mjs`、`test-token-economy`、`test-platform-config` 全绿；全仓 `grep inboxSnapshot` 为 0。

### B2 在场主体（已验）

- [x] 动作组 `src/actions/groups/presence.mjs`（`request`/`cancel`），登记进 `src/actions/groups/index.mjs`
- [x] `presence` 派生能力位：`actionResolved()` 读预设 `presence.requestMs`，为 0 时不派生
- [x] 窗口状态 + `POST /api/presence/request|cancel` + `/api/sessions` 的 `presence` 摘要
- [x] 入站接线：`appendSocialV2Message`/`appendSocialV2Poke` → `noticePresenceInboundV2`
- [x] agent token 白名单放行 `/api/presence/`（暂停、二代关闭、默认白名单三处）
- [x] 删 wait：`/api/inbox/snapshot` 的 wait 分支与 `waited`、`inboxWaiters`/`waitForInboxEventsV2`、`inbox_snapshot.mjs` 的 op、`test-inbox-wait.mjs` 与 audit 条目
- [x] 提示词：`turn.md` 259 字、变量 `act.presence`、`registry.mjs` 白名单、`check-prompt-texts.mjs` 映射
- [x] `scripts/test-presence.mjs` 5 条，登记进 `test-audit.mjs`

**退出**：`test-presence` 5/5、`test-audit-bridge` 12/12。

### B3 闸门（已验）

- [x] `/api/turn/finish`：silent + observe 未满足 → 403 `presence_observe_pending`（`refusedAt` 只拦一次）
- [x] `replied` 清 `satisfiedAt`、`deferred` 关窗
- [x] 用例并入 `test-presence.mjs`（未另建 `test-turn-gate.mjs`，见 D-008）

**退出**：闸门三条断言全绿。

### B4 控制台会话页（已验）

- [x] 删「模式」列：`MODE_LABEL`、`modeCell`、列定义、搜索占位；类型由会话列已有的 `kindPill` 承载
- [x] 在场 badge：`presencePill`（在场/观察 + `m:ss`，`title` 说明），复用 `.badge`
- [x] 总览页未动
- [x] `page.css` 加 `.badge.presence`；`test-control-center` 27/27、`test-console-static` 通过

### B5 预设字段（已验）

- [x] 删 `presence.checkMs`/`maxExchanges`/`waitMs`（schema、文案、两档预设、测试断言）
- [x] `scheduler.mjs` 用 `RUN_CHECK_MS = 30_000`；`maxExchanges` 读取与 `hold_end` 分支删除
- [x] `test-v1-calibration`、`test-scheduling-engine`、`test-scheduling-config` 同步

**退出**：`test-scheduler` 7/0、`test-scheduling-engine` 30/0、`test-v1-calibration` 6/0。

### B6 校准（已验，60 秒最小间隔未做）

- [x] v2 `sendPerMinute 8` / `sendPerHour 60`
- [x] v2 `wakesPerHour {idle 8, warm 10, hot 12}`
- [x] v2 `spin.proactive` 900000 / 0.3 / 5400000
- [ ] 唤醒最小间隔 60 秒 —— 未做，见 D-004

**退出**：`test-heat` 14/14、`test-scheduler` 7/7。

### B7 v1 补齐（已完成）

- [x] `spin` 拆成 `spin.idle` 与 `spin.proactive` 两个阶段（共享计时器、各自的概率与冷却）
- [x] v1 `spin.idle`：6 分钟 / 0.25 / 冷却 30 分钟，失败后 2 分钟再探一次（`retryAfterMs 120000`、`maxProbes 1`）
- [x] v1 `spin.proactive`：30 分钟 / 0.2 / 冷却 90 分钟
- [x] v2 `spin.idle` 关闭（`afterMs 0`），`spin.proactive` 沿用 15 分钟 / 0.3 / 90 分钟
- [x] 节奏判定按阶段取概率与冷却（`src/session/pace.mjs` 的判定四）
- [x] 测试：`test-pace` 10/10、`test-v1-calibration` 6/0、`test-scheduling-config` 只剩既有 R1

**退出**：v1 冷场失败后 2 分钟重探、探满 `maxProbes` 才退回 30 分钟冷却；v2 不再兼任冷场试探。

### B8 收尾（部分，见 D-006/D-007）

- [x] 删 `trigger.mode`、`interrupt.mode`（schema、文案、值标签、两档预设、四个测试断言）
- [ ] `trigger.events.idle` 折叠进 `spin.idle.afterMs` —— 结构已就绪，留待与行为页投影一起改（见 D-006）
- [ ] `turn.deferred` 收窄 —— 需同步迁移现有档案的校验语义，未做
- [x] `CHANGELOG`、文档与索引

**退出**：全量 `test-audit` 红项不增加。

## 3. 偏差记录

| ID | 批次 | 规格条款 | 计划 | 实际 | 原因 | 影响 | 处理 | 状态 |
|---|---|---|---|---|---|---|---|---|
| D-001 | 复核期 | 方案 §3.4 来信点 | 新增 `noticeInboundV2` | 改为既有 `appendSocialV2Message` / `appendSocialV2Poke` 两个点 | 全仓没有 `noticeInboundV2`，复核时 grep 零命中 | 无：接线点更明确，少一个函数 | 方案 §3.4 与规格 §6.1 已按实况改写 | 已记录 |
| D-002 | B1 | 任务「新增 `test-platform-config.mjs` 用例」 | 在那个文件加断言 | 新建 `scripts/test-platform-capabilities.mjs` 并登记进 `test-audit.mjs` | 该文件只测配置形状（`src/config/platforms.mjs`），能力位自检属于 `src/platforms/index.mjs` | 无：测试归属更准确 | 任务表已改 | P2 |
| D-003 | B1 | 无 | 只改 `src/` | 同步改了 `scripts/audit-bridge-harness.mjs` 的导入名单 `:98` 与 VM 注入名单 `:650` | 夹具自己维护 `src/platforms/index.mjs` 的导出清单，新增导出不登记就在 `main()` 里 `ReferenceError` | 无：夹具专用接线 | 已修，`test-inbox-snapshot` / `test-token-economy` 复跑通过 | P2 |

| D-004 | B6 | 任务「唤醒最小间隔 60 秒」 | `scheduler.mjs` 的 `fireOpening` 前判两次 `turn_start` 间隔，< 60s 按 `retryAt` 重排 | 未实现 | 参考实现的每分钟 1 次限的是**主动唤醒**，nexus 的 `fireOpening` 同时承载 direct/continuity 等被动路径，一刀切 60 秒会把「被点到的消息立刻回」重新堵回去 | 同会话在密集 direct 下可能 2 秒内开两段（仅此场景） | 由 `budget.wakesPerHour` 与热度节拍承担；真实回归时观察两段并发是否造成重复回复 | P1 |
| D-005 | B7 | 任务「v1 冷场后半段」 | 拆 `spin.idle/proactive` + `retryAfterMs/maxProbes` | 已完成（单笔提交） | 原计划与 presence 同批，拆分后需独立回归，故单独实施 | 无 | 见 B7 | 已解决 |
| D-006 | B8 | 任务「折叠 idle / 收窄 deferred」 | 删 `trigger.events.idle`，`turn.deferred` 只留 `enabled` | 未做 | 前者依赖 B7 的 `spin.idle` 结构；后者改 `platform.yml` 校验语义，需同步迁移现有档案 | 两处冗余仍在，均为「有消费点」的配置，不是死配置 | 随 B7 一起做 | P2 |
| D-007 | B8 | 无 | 不改 `scripts/console-ui-contracts.json` | 该基线快照仍含 `trigger.mode`/`interrupt.mode` | 它是 `console-ui-suite.mjs` 的浏览器基线，仓库内无 Playwright 时整份跳过；手改快照等于伪造基线 | 有浏览器环境跑 UI 契约时会报字段消失 | 下次在有浏览器环境时重录 | P2 |
| D-008 | B3 | 任务「新增 `scripts/test-turn-gate.mjs`」 | 独立文件 | 并入 `test-presence.mjs` | 闸门判定与窗口状态强耦合，拆开要重复搭夹具 | 无 | 任务表已改 | P2 |
分级：`P0` 影响正确性（必须修）· `P1` 影响体验（当批修）· `P2` 可延后（登记即可，不得口头带过）。

## 4. 进度

| 批次 | 状态 | 提交 | 备注 |
|---|---|---|---|
| B1 | 已验 | `feat(presence): 能力位改名 inbox` | 纯改名；夹具两处名单需同步登记 |
| B2 | 已验 | 见本批提交 | 与删 wait 同批 |
| B3 | 已验 | 同上 | 只影响 v2 |
| B4 | 已验 | 同上 | 纯前端 |
| B5 | 已验 | 同上 | 字段增删 |
| B6 | 已验（部分） | 同批 | 60 秒间隔未做（D-004） |
| B7 | 未做 | — | 见 D-005 |
| B8 | 部分 | 同批 | 死配置已删，折叠/收窄见 D-006 |

## 5. 跨批风险

| 风险 | 触发条件 | 预案 |
|---|---|---|
| 闸门把模型卡死 | 模型反复 `silent` 但不动 | 只拦一次 + `cancel` 逃生；`presence_observe_pending` > 3 次/小时视为异常 |
| 窗口内预算打空、来信没叫醒 | `wakesPerHour` 低档 + 密集来信 | 走既有 `retryAt` 重排，窗口未到期前重试；B6 抬档后观察 |
| 旧 profile 带 `inboxSnapshot`/旧键 | 用户目录里残留 | 启动诊断点名，不写兼容；CHANGELOG 记破坏性变更 |
| 控制台 badge 读不到新字段 | 先合 B4 后合 B2 | 强制顺序 B2 → B4；badge 用可选链，缺字段不渲染 |
| B6 数值与 B2 机制混在一起归因不清 | 两批一起实测 | 分开提交、分开跑对照；B6 只动数值 |
| v1 被 B7 改动误伤 | `spin` 拆分改了共享计时器 | B7 必须带「v2 行为不变」的对照用例 |
