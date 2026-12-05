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
| B2 | 在场主体：动作组 + API + 调度接线 + 提示词 + 观测 + 删 wait | B1 | 待做 |
| B3 | 闸门：`turn_finish` 拦截 | B2 | 待做 |
| B4 | 控制台：会话页在场 badge + 删「模式」列 | B2 | 待做 |
| B5 | 预设机制字段：`quietMs/requestMs` 增，`waitMs/maxExchanges/checkMs` 删 | B2 | 待做 |
| B6 | 校准：发送 8/60、开话题 0.3、`wakesPerHour` 8/10/12、唤醒最小间隔 60 秒 | B5 | 待做 |
| B7 | v1 补齐：`spin` 拆 `idle/proactive`、`retryAfterMs/maxProbes` | B5 | 待做 |
| B8 | 配置清理与收尾：删死配置、收窄 deferred、文档索引、全量门禁与真实回归 | B1–B7 | 待做 |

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

### B2 在场主体（含删 wait）

- [ ] `src/scheduling/config.mjs`：加 `presence.quietMs`（v1 `0`、v2 `10000`）与 `presence.requestMs`（v1 `0`、v2 `300000`）
- [ ] `src/bridge.js:151 actionResolved`：按 `presence.requestMs > 0` 追加 `{id:'presence',label:'在场',defaultOff:false}` 到 `declared`
- [ ] 新建 `src/actions/groups/presence.mjs`（规格 §4 全文）
- [ ] `src/actions/groups/index.mjs`：`presence` 插在 `inboxSnapshot` 之后
- [ ] `src/bridge.js`：`noticePresenceInboundV2`、窗口状态、`/api/presence/request`、`/api/presence/cancel`（规格 §2/§5/§6）
- [ ] 两个入站点接 `noticePresenceInboundV2`（`:14432`、`:14479`）
- [ ] 唤醒理由接 `'presence'`；到期扫描挂既有 tick
- [ ] `/api/sessions` 每条追加 `presence` 摘要字段
- [ ] `turn.md:9` 换新句；`bridge.js` 变量表与 `registry.mjs` 白名单同步
- [ ] 重录 `scripts/fixtures/wake-prompt-golden.json`
- [ ] **删除**：`op:'wait'`、wait 分支、`waitForInboxEventsV2`、`inboxWaiters`、`notifyInboxWaitersV2` 及两个调用点
- [ ] 新增 `scripts/test-presence.mjs`（规格 §13 第一行）
- [ ] 观测三事件 + `state/scheduling.jsonl` 落盘验证

**退出**：`test-presence` 全绿；夹具里申请后注入入站，`turn_start.reason === 'presence'`；全仓 `grep -E "act\.wait|op: 'wait'|waitForInboxEventsV2|inboxWaiters"` 为 0。

### B3 收尾闸门

- [ ] `/api/turn/finish` 前置判定（规格 §7 表）
- [ ] 拒绝体含 `code/quietRemainingMs/hint`；第二次放行
- [ ] `replied` 清 `satisfiedAt`；`deferred` 关窗
- [ ] 新增 `scripts/test-turn-gate.mjs`
- [ ] `scripts/test-audit-bridge.mjs` 增「未观察完 silent → 403」「cancel 后可收尾」

**退出**：`test-turn-gate` 全绿；夹具两条新用例通过。

### B4 控制台会话页

- [ ] `public/console/pages/sessions/page.js`：删「模式」列（规格 §10.1 六个位置）
- [ ] 会话行加在场 badge（规格 §10.2：位置、文案、title、状态色）
- [ ] 总览页不动（不新增任何内容）
- [ ] `scripts/test-control-center.mjs`：断言无「模式」列、badge 字段被渲染

**退出**：`test-control-center` 全绿；刷新页面能看到 badge、看不到「模式」列。

### B5 预设字段清理

- [ ] `src/scheduling/config.mjs` schema：删 `presence.waitMs`、`presence.maxExchanges`、`presence.checkMs`（`quietMs/requestMs` 已由 B2 加入）
- [ ] 两档预设里的 `waitMs/maxExchanges/checkMs` 值一并删除
- [ ] `scheduler.mjs` 里 `presence.checkMs` 的读取改硬编码 30000；`maxExchanges` 读取全删
- [ ] 控制台字段文案改「回复前的短静默」「在场窗口上限」「收尾前观察」
- [ ] `scripts/test-scheduling-config.mjs` 断言同步
- [ ] `CONFIGURATION.md` 与 `MESSAGE_PACING.md` 相关字段同步

**退出**：`test-scheduling-config` 全绿；`grep -E "waitMs|maxExchanges|presence\.checkMs"` 仅剩文案/迁移说明。

### B6 校准

- [ ] `sendPerMinute 8`、`sendPerHour 60`（v2）
- [ ] `spin.probability 0.3`（v2，B7 拆分后落到 `spin.proactive`）
- [ ] `wakesPerHour {idle 8, warm 10, hot 12}`（v2）
- [ ] 唤醒最小间隔 60 秒：`scheduler.mjs` 的 `fireOpening` 前判两次 `turn_start` 间隔，被挡按 `retryAt` 重排（写死 60s，不加字段）
- [ ] `scripts/test-scheduler.mjs` 增「间隔 < 60s 第二次被推迟」
- [ ] `test-heat.mjs` 的档位断言同步

**退出**：`test-scheduler`、`test-heat` 全绿；`state/scheduling.jsonl` 里同会话两次 `turn_start` 间隔 ≥ 60s。

### B7 v1 补齐

- [ ] `spin` 拆成 `spin.idle` / `spin.proactive`（`config.mjs` schema + 文案 + 两档预设）
- [ ] v1：`idle {afterMs 360000, probability 0.25, cooldownMs 1800000}`、`proactive {afterMs 1800000, probability 0.2, cooldownMs 5400000}`
- [ ] v2：`idle 关`（afterMs 0）、`proactive {afterMs 900000, probability 0.3, cooldownMs 5400000}`
- [ ] 新增 `retryAfterMs`（v1 120000，v2 0）与 `maxProbes`（v1 1，v2 0=不限）
- [ ] 冷场计时器按「失败 → probes < maxProbes 用 retryAfterMs，否则 cooldownMs」重排
- [ ] `scripts/test-scheduling-config.mjs`、`test-scheduling.mjs` 补用例

**退出**：v1 冷场后 2 分钟有一次重探（日志可见两次 `spin` 且间隔 ≈120s）；v2 行为不变。

### B8 配置清理与收尾

- [ ] 删 `trigger.mode`、`interrupt.mode`（schema/文案/值标签/两档预设/两个测试断言）
- [ ] 折叠 `trigger.events.idle` → `spin.idle.afterMs: 0`
- [ ] 收窄 `turn.deferred`：只留 `enabled`，时长校验改用 `wake.sleepMs.min/max`
- [ ] `CHANGELOG.md`：0.5.0 记「破坏性变更」与新增能力
- [ ] `docs/spec/*`、`CONFIGURATION.md`、`CONTROL_CENTER.md` 同步；`node scripts/gen-docs-index.mjs` 重建索引
- [ ] `node scripts/test-audit.mjs` 与 `node scripts/verify-adaptation.mjs --layer repo`
- [ ] 真实回归：重启桥接，main v2 与 nexus v2 同脚本六场景对照（规格 §14）

**退出**：`Audit suite 174/175`（仅既有 `test-outbox-say` 红）+ `verify:repo 0 失败`；真实回归表落档。

## 3. 偏差记录

| ID | 批次 | 规格条款 | 计划 | 实际 | 原因 | 影响 | 处理 | 状态 |
|---|---|---|---|---|---|---|---|---|
| D-001 | 复核期 | 方案 §3.4 来信点 | 新增 `noticeInboundV2` | 改为既有 `appendSocialV2Message` / `appendSocialV2Poke` 两个点 | 全仓没有 `noticeInboundV2`，复核时 grep 零命中 | 无：接线点更明确，少一个函数 | 方案 §3.4 与规格 §6.1 已按实况改写 | 已记录 |
| D-002 | B1 | 任务「新增 `test-platform-config.mjs` 用例」 | 在那个文件加断言 | 新建 `scripts/test-platform-capabilities.mjs` 并登记进 `test-audit.mjs` | 该文件只测配置形状（`src/config/platforms.mjs`），能力位自检属于 `src/platforms/index.mjs` | 无：测试归属更准确 | 任务表已改 | P2 |
| D-003 | B1 | 无 | 只改 `src/` | 同步改了 `scripts/audit-bridge-harness.mjs` 的导入名单 `:98` 与 VM 注入名单 `:650` | 夹具自己维护 `src/platforms/index.mjs` 的导出清单，新增导出不登记就在 `main()` 里 `ReferenceError` | 无：夹具专用接线 | 已修，`test-inbox-snapshot` / `test-token-economy` 复跑通过 | P2 |

分级：`P0` 影响正确性（必须修）· `P1` 影响体验（当批修）· `P2` 可延后（登记即可，不得口头带过）。

## 4. 进度

| 批次 | 状态 | 提交 | 备注 |
|---|---|---|---|
| B1 | 已验 | `feat(presence): 能力位改名 inbox` | 纯改名；夹具两处名单需同步登记 |
| B2 | 待做 | — | 与删 wait 同批 |
| B3 | 待做 | — | 只影响 v2 |
| B4 | 待做 | — | 纯前端 |
| B5 | 待做 | — | 字段增删 |
| B6 | 待做 | — | 数值，需分开实测 |
| B7 | 待做 | — | 只影响 v1 与长静默 |
| B8 | 待做 | — | 破坏性变更 |

## 5. 跨批风险

| 风险 | 触发条件 | 预案 |
|---|---|---|
| 闸门把模型卡死 | 模型反复 `silent` 但不动 | 只拦一次 + `cancel` 逃生；`presence_observe_pending` > 3 次/小时视为异常 |
| 窗口内预算打空、来信没叫醒 | `wakesPerHour` 低档 + 密集来信 | 走既有 `retryAt` 重排，窗口未到期前重试；B6 抬档后观察 |
| 旧 profile 带 `inboxSnapshot`/旧键 | 用户目录里残留 | 启动诊断点名，不写兼容；CHANGELOG 记破坏性变更 |
| 控制台 badge 读不到新字段 | 先合 B4 后合 B2 | 强制顺序 B2 → B4；badge 用可选链，缺字段不渲染 |
| B6 数值与 B2 机制混在一起归因不清 | 两批一起实测 | 分开提交、分开跑对照；B6 只动数值 |
| v1 被 B7 改动误伤 | `spin` 拆分改了共享计时器 | B7 必须带「v2 行为不变」的对照用例 |
