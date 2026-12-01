# 调试与运维改造任务清单（docs/design/OPS_TASKS.md）

> 状态：📝 待办（2026-11-30），未开工。设计见 [OPS_SPEC.md](../spec/OPS_SPEC.md)。
> 本文件是可复核的待办：每条任务有依赖、涉及文件、完成判据、状态。开工后状态只允许 `☐ 待做 → 🚧 进行中 → ☑ 已完成`，不做「部分完成」这种写法；偏离设计的处置登记在末尾偏差表。

## 批次与顺序

| 批次 | 主题 | 任务 | 为什么排这个顺序 |
| --- | --- | --- | --- |
| **A** | 读口最小可用 | T01–T06 | 只读、零风险，先让「为什么没回」能查 |
| **B** | 写口规范化 | T07–T12 | 要改运行期代码，风险高于 A；A 的读口先能兜住回退 |
| **C** | 运维动作与诊断 | T13–T16 | 依赖 B 的 `ops.action` 事件与诊断读口 |
| **D** | 收口 | T17–T18 | 门禁与文档，最后一批 |

## A 读口最小可用

| ID | 任务 | 涉及文件 | 完成判据 | 依赖 | 状态 |
| --- | --- | --- | --- | --- | --- |
| T01 | 事件归一模块：把三种来源读成统一事件行 | `src/observability/ops-events.mjs`（新）、`scripts/test-ops-events.mjs`（新） | 给定一段 `bridge.log`、一份 `turn-log.jsonl` 切片，输出的行字段与 `OPS_SPEC` §4 一致；`key` 抓不到时为 `null` 而不是空串 | — | ☐ |
| T02 | 时间轴读口 | `src/bridge.js`（`/api/ops/timeline`）、`scripts/test-ops-api.mjs`（新） | 支持 `since/sources/key/turnId/level/limit/cursor`；`cursor` 翻页不重复不丢行；非法参数 400 带字段名 | T01 | ☐ |
| T03 | 日志文件读口 | `src/bridge.js`（`/api/ops/logs`）、`src/observability/ops-logs.mjs`（新） | 三种来源可读、`grep` 生效、`download=1` 返回附件；白名单外路径 404 且 body 不回显路径 | — | ☐ |
| T04 | 回合聚合读口（把审计脚本的逻辑抽出来） | `src/observability/turn-report.mjs`（新）、`scripts/audit-prompt-behavior.mjs`（改为调用它）、`src/bridge.js`（`/api/ops/turns`） | 页面与脚本对同一份数据输出逐项相同；`--json` 与 HTTP 的 JSON 结构一致 | — | ☐ |
| T05 | 页面：时间轴卡 + 日志文件卡 | `public/console/pages/operations/page.js`、`fields.js`、`page.css` | 两张卡在用真实数据时能翻页、能过滤、能下载；窄屏 760px 不横向溢出 | T02, T03 | ☐ |
| T06 | 页面：回合体检卡 + 单回合抽屉 | 同上 | 三张表数字与脚本一致；点行看到 `turn-archive` 整行与同 `turnId` 的预算行 | T04 | ☐ |

## B 写口规范化

| ID | 任务 | 涉及文件 | 完成判据 | 依赖 | 状态 |
| --- | --- | --- | --- | --- | --- |
| T07 | 轮转与脱敏模块 | `src/observability/logger.mjs`（新）、`scripts/test-ops-logger.mjs`（新） | `maxBytes` 到了就切片、`keep` 份后删最旧；`redact()` 四类样例全部抹掉；`emit` 输出四段格式 | — | ☐ |
| T08 | 替换六处 `createCappedLogger` | `src/bridge.js`（activity / bridge / scheduling / outbound / presence / tool-calls） | `grep -n "createCappedLogger" src/` 为 0；`presence.jsonl` 上限变 8 MB × 2 | T07 | ☐ |
| T09 | 日志迁到 `state/logs/` 并改名 | `scripts/ops-migrate-logs.mjs`（新，跑一次后删）、`src/bridge.js` 路径常量 | `state/bridge.log`、`state/qq-activity.log` 不存在；读口读得到新文件；无兼容分支 | T08 | ☐ |
| T10 | 结构化行 `state/events.jsonl` | `src/observability/logger.mjs`、`src/bridge.js` 关键事件点 | 只写 `warn`/`error` 与 `turn.settle`/`ops.action`/`plugin.load`；一天体积 < 3 MB | T07 | ☐ |
| T11 | `/api/status.activity` 改由时间轴函数生成 | `src/bridge.js` | 两处数字一致（同一函数算）；`qq-activity.log` 的直读代码删除 | T01, T09 | ☐ |
| T12 | 关掉 `state/` 根的历史产物 | `scripts/ops-clean-state.mjs`（新） | `--dry-run` 出清单；`--apply` 后 `state/logs/` 与 `*.jsonl` 数量不变 | — | ☐ |

## C 运维动作与诊断

| ID | 任务 | 涉及文件 | 完成判据 | 依赖 | 状态 |
| --- | --- | --- | --- | --- | --- |
| T13 | 诊断读口 | `src/bridge.js`（`/api/ops/diagnose`）、`scripts/ops-diagnose.mjs`（新，命令行同款） | 返回版本 / commit / 四道门禁 / 计数 / 磁盘；< 200 ms | — | ☐ |
| T14 | 动作口（含 `dryRun`） | `src/bridge.js`（`/api/ops/action`）、`src/observability/ops-actions.mjs`（新） | 三个动作都有 dryRun；执行后写 `ops.action` 事件；二次确认在前端 | T10, T12, T13 | ☐ |
| T15 | 页面：现在卡 + 运维动作卡 | `public/console/pages/operations/` | 最近 3 条错误可点跳时间轴；动作执行前显示 dryRun 清单 | T05, T14 | ☐ |
| T16 | 诊断包导出 | `src/observability/ops-bundle.mjs`（新）、`src/bridge.js` | zip 含最近 2 天日志 + 台账 tail 2000 + 脱敏配置摘要 + 门禁结果 | T13 | ☐ |

## D 收口

| ID | 任务 | 涉及文件 | 完成判据 | 依赖 | 状态 |
| --- | --- | --- | --- | --- | --- |
| T17 | 脱敏门禁 | `scripts/check-ops-redaction.mjs`（新）、`scripts/verify-adaptation.mjs` | 门禁扫 `state/events.jsonl` 与诊断包样例，命中令牌/手机号/用户名即红 | T16 | ☐ |
| T18 | 文档与索引 | `docs/spec/OPS_SPEC.md`、`docs/design/OPS_TASKS.md`、`docs/spec/CONSOLE.md`、`docs/README.md` | 页面说明与实现一致；索引登记；状态行更新 | T01–T17 | ☐ |

## 执行轮次

| 轮 | 任务 | 交付后能做什么 |
| --- | --- | --- |
| 轮一 | T01–T06 | 打开调试与运维页，能按 `turnId` 串事件、能看原始日志、能看回合体检 |
| 轮二 | T07–T12 | 日志按字节轮转、脱敏、`state/` 根干净、`activity` 不再两套 |
| 轮三 | T13–T18 | 能导出诊断包、能一键轮转/清理/重连，门禁守住脱敏 |

每轮收尾都跑这三条，结果写进提交说明：

```
node scripts/verify-adaptation.mjs --layer repo
node --test --test-concurrency=4 "scripts/test-*.mjs"
node scripts/check-ops-redaction.mjs        # 批次 D 起
```

## 偏差记录

开工后逐条登记；不写「以后再说」这类无判据的处置。

| 编号 | 日期 | 批次 | 原计划 | 实际做法 | 原因 | 影响 | 处置 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| — | — | — | — | — | — | — | — |
