# 在场窗口 · 实施前基线

> 记录开始实施时的仓库状态与观测数据。实施期间的门禁判据是「红项不增加」，不是「全绿」——基线里已经有两项既有失败，必须原样保留在记录中。

## 1. 环境与版本

| 项 | 值 |
|---|---|
| 采集时间 | 2026-12-06 05:45（Asia/Shanghai） |
| 仓库 | `qq-bridge-nexus` |
| HEAD | `fa7ffc6 fix(console): 日志正文独立成块，制表符按终端 8 列展开` |
| 工作树 | 仅文档改动：`docs/README.md`（索引）、`docs/spec/PRESENCE_WINDOW_SPEC.md`、`docs/design/PRESENCE_WINDOW_TASKS.md`（新增） |
| Node | v22.23.2 |

## 2. 门禁基线

| 门禁 | 结果 | 说明 |
|---|---|---|
| `node scripts/test-audit.mjs` | **174/175**（77.3s，jobs=4） | 唯一失败 `test-outbox-say.mjs` |
| `node scripts/verify-adaptation.mjs --layer repo` | 114 通过 / 0 失败 / 0 跳过 | 上一轮改造后复跑 |
| `node scripts/test-scheduler.mjs` | 7/0 | |
| `node scripts/test-scheduling-engine.mjs` | 31/0 | |
| `node scripts/test-heat.mjs` | 14/0 | |
| `node scripts/test-control-center.mjs` | 27/0 | |
| `node scripts/test-inbox-snapshot.mjs` | 通过 | B1 会改到的目标文件 |
| `node scripts/test-token-economy.mjs` | 通过 | B1 会改到的断言文件 |
| `node scripts/test-platform-config.mjs` | 通过 | B1 会新增用例 |
| `node scripts/test-scheduling-config.mjs` | **1 项失败** | `FAIL R1：声明了 send 工具的平台默认落到 social-v2`（实际 `social-v1`） |

## 3. 既有红项（实施期间必须保持「不增加」）

| 编号 | 失败项 | 现象 | 已确认与本次改动无关 |
|---|---|---|---|
| R-1 | `scripts/test-outbox-say.mjs` | `FAIL replyTo 与 mention 只挂在第一条上`，8/9 | 已用干净 `HEAD` 副本复跑，同样 8/9；已修复（4db49f8：引用优先契约） |
| R-2 | `scripts/test-scheduling-config.mjs` | `R1：声明了 send 工具的平台默认落到 social-v2` | 该脚本只读 `src/scheduling/config.mjs` 与 `src/platforms/index.mjs`，不涉及在场改动；基线即红 |

## 4. 观测基线

| 指标 | 值 | 采样范围 |
|---|---|---|
| `state/tool-calls.jsonl` 覆盖 | 12-03 19:35 → 12-05 19:37 | 两份文件合计，2000 行滚动 |
| `mcp__qq__inbox_snapshot` 调用 | 51 次 | 同上 |
| 其中 `op=wait` | **10 次**（12-04 1 次、12-05 9 次） | 按会话：私聊 `qq:private:1000000002` 6 次、群 `qq:group:100000006` 4 次 |
| `state/scheduling.jsonl` 含 `presence` 的行 | 0 | 当前无任何在场事件 |
| `state/turn-log.jsonl` | 3860 行 | 11-24 起 |
| 会话页「模式」列 | 存在 | `public/console/pages/sessions/page.js:327` 列定义、`:57-60` 渲染、`:30-36` 标签表 |
| 会话页在场 badge | 不存在 | 无任何在场相关字段 |

## 5. 实施后的判据

1. 全量 audit 仍为 **174/175**，且失败项仍是 `test-outbox-say`（不得出现新的失败脚本）。
2. `verify:repo` 仍为 **0 失败**。
3. 第 2 节里通过的单测实施后仍全绿；`test-scheduling-config` 的 R1 若在本轮修好，需要单独记一笔「红项减少」，不得悄悄消失。
4. `op=wait` 的调用量归零（工具与分支都已删除），`state/scheduling.jsonl` 里出现 `presence_request` / `presence_close` 事件。
5. 真实回归按 `PRESENCE_WINDOW_SPEC.md` §14 的六场景对照执行。

## 6. 复现命令

```bash
node scripts/test-audit.mjs
node scripts/verify-adaptation.mjs --layer repo
node scripts/test-scheduler.mjs
node scripts/test-scheduling-engine.mjs
node scripts/test-heat.mjs
node scripts/test-control-center.mjs
node scripts/test-inbox-snapshot.mjs
node scripts/test-token-economy.mjs
node scripts/test-platform-config.mjs
node scripts/test-scheduling-config.mjs
```
