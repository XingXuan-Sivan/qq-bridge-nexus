# 消息链路基线（改造前）

改造前把要对比的数固定下来。重构的每个批次都以这份基线为参照，不再凭印象判断「快了」还是「慢了」。

- **测量脚本**：`scripts/measure-message-link.mjs`（只读台账与会话归档，不打印任何消息正文）
- **窗口**：2026-11-17T00:00:00Z → 2026-11-24T06:11Z（最近 7 天）
- **复现**：`node scripts/measure-message-link.mjs --since 2026-11-17T00:00:00Z`
- **机器可读快照**：`state/message-link-baseline-7d.json`（`state/` 不入库，随时可重新生成）

## 数据来源

| 来源 | 内容 |
|---|---|
| `state/token-usage.jsonl` | 每个模型 step 一行：缓存命中/未命中、输入、输出、所属回合 |
| `state/scheduling.jsonl` | 调度事件：`backlog` / `deliver` / `piggyback` / `overflow`，含投递延迟 |
| `state/prompt-budget.jsonl` | 每次唤醒的提示词分块字符量与全量/引用模式 |
| DSH 会话归档 | 回合内工具调用序列与耗时（跨 `qq-bridge-nexus-*` 三个工作区，447 个会话、914 个回合） |

## 一、回合与模型开销

| 指标 | 基线 | 目标（SPEC 验收） |
|---|---|---|
| `turn` 数（7 天） | 898 | — |
| step / turn（p50 / p90 / max） | **5 / 15 / 84** | p50 ≤ 2（工具型），随 B3/B4 收敛 |
| 缓存命中率 | 98.11% | 不低于 95% |
| 单轮输入 miss 均值 | 56,400 token | 下降 ≥ 40% |
| 单轮输出均值 | 见快照 `token.outputPerTurn` | 下降 ≥ 20% |

## 二、投递延迟（`deliver` 事件，共 445 次）

| 指标 | 基线 | 目标 |
|---|---|---|
| p50 | **4,038 ms** | direct ≤ 600 ms |
| p90 | **37,775 ms** | ≤ 3,000 ms |
| 超 10 s | 21 次 | 0 |
| 超 60 s | 见快照 | 0 |

按原因（毫秒，p50 / p90）：

| 原因 | 次数 | p50 | p90 |
|---|---|---|---|
| `backlog` | 273 | 4,043 | 24,186 |
| `poke` | 57 | 4,026 | 4,055 |
| `probability` | 24 | 4,054 | 23,067 |
| `private` | 22 | 1,243 | 309,418 |
| `atMention` | 21 | **1,269** | 325,097 |
| `bootstrap` | 19 | 4,056 | 4,190 |
| `question` | 11 | 4,060 | 124,713 |

> `proactiveCheck`（9 次，p50 ≈ 85,000,000 ms）是时钟唤醒，延迟等于「计划到点」的间隔，不是处理耗时，不纳入目标。

## 三、消息被看见的程度

| 指标 | 基线 | 目标 |
|---|---|---|
| `overflow` 事件 | 1,480（7 天） | **0** |
| `backlog` 事件 | 2,316 | 保留（但每次唤醒必须交代条数） |
| `piggyback` 事件 | 43 | 保留 |

当前 `overflow` 意味着有 1,480 条消息**被挤出缓冲、从未展示给模型**（存储仍在），只能靠 `get_unread_messages` 事后补。

## 四、回合内的阻塞（DSH 会话归档，914 个回合、1,557 次等待）

| 指标 | 基线 | 目标 |
|---|---|---|
| `wait_for_messages` 次数 | **1,557** | 0（B3 删除该 op） |
| 等待累计时长 | **2,257 分钟**（37.6 小时 / 7 天） | 0 |
| 单次等待 p50 / p90 / p99 | **45,422 / 287,377 / 300,423 ms** | 无 |
| 最长单次等待 | 725,007 ms（12 分钟） | 无 |
| 超 60 s / 超 240 s | 627 / 197 次 | 0 |
| `wait(messages)` | 1,475 次，p50 48,008 ms，合计 2,247 分钟 | 0 |
| `wait(reply)` | 82 次，p50 18 ms，合计 11 分钟 | 0 |
| 其它工具平均耗时 | 18,598 ms | ≤ 5,000 ms |
| 工具 / 回合（p50 / max） | **4 / 83** | p50 ≤ 2，max ≤ 20 |

> 1,557 次等待 / 914 个回合 ≈ **每个回合平均等 1.7 次**；等待占总墙钟的比例与「回合被占住」的抱怨完全对应。

## 五、提示词体积（`prompt-budget.jsonl`）

| 指标 | 基线 | 目标 |
|---|---|---|
| 每次唤醒字符 p50 | **5,340** | ≤ 4,000 |
| 全量模式（`platform:full`） | 82 次 | 仅 `bootstrap` / `roleRefresh` |
| 引用模式（`platform:ref`） | 619 次 | 保留（继续记账） |
| 省略模式（`platform:omit`） | 82 次 | 保留 |

分块记账（`chars.blocks`）与调度归因（`queuedBecause` / `queueMs` / `batchSize`）**当前都不存在**，脚本已把这两项标成 `absent`，B0 上线后应变为 `present`，用来验证埋点真的生效。

## 已知口径限制

1. `deliver` 的延迟是从「入站」到「投递」的合计，台账没有排队归因字段，无法区分「等合批」和「排在忙会话后面」——这正是 B0 要补的。
2. `proactiveCheck` 的延迟是计划间隔，无意义。
3. 会话归档只覆盖 `qq-bridge-nexus-*` 三个工作区；测得的 914 个回合与 token 台账的 898 个回合基本对齐，可认为覆盖完整。
4. `overflow` 计数按事件条数；每条事件的 `count` 是当时未读数，不可相加。

## B0 之后的口径变化（基线数不受影响）

本节的数都取自 B0 之前的代码，**不要**用 B0 之后的文件名去重算这张表；那一份改用新增字段重跑。

| 台账 | B0 之前 | B0 之后 |
|---|---|---|
| `prompt-budget.jsonl` | `chars:{platform,behavior,snapshot,memory,total}` + `mode:{platform,behavior}` | `total` + `blocks:[{id,owner,slot,status,mode,chars}]`（含合成块 `core-snapshot`），旧字段已删除 |
| `scheduling.jsonl` | `deliver` 只有 `latencyMs` | 追加 `queuedBecause` / `queueMs` / `batchSize` |
| `token-usage.jsonl` | `turn` 行无回合内标识 | 追加 `turnId`（与 `state/turn-log.jsonl` 同一 id） |
| `state/turn-log.jsonl` | 不存在 | 每回合一行，见 SPEC §3.3 |

复跑同一张表用 `node scripts/measure-message-link.mjs --since <ISO>`；脚本对缺失字段会标 `absent`，所以「B0 之后仍然 absent」等于埋点没生效。

## 改造后回放（2026-11-25 01:11 取，近 3 小时）

同一套脚本在新内核上重跑，同时修正一处**口径错误**：`latencyMs` 是从「最后一条来信」算到「投递」的距离，对 `clock` 档（`resume` / `followup` / 定时）它天然包含模型自己约的那段等待，混在一起看会把 p90 抬到无意义的量级。响应性只看 `tier=direct`。

| 指标 | 基线（改造前 7 天） | 现在 | 说明 |
|---|---|---|---|
| 回合内等待 | 1,557 次 / 2,257 分钟 | **0** | `wait_for_messages` 与全部 `preSleepWait*` 已删除 |
| 回合终态 | 不存在台账 | `replied 97 / deferred 16 / silent 22 / timeout 2`（137 回合） | `via: explicit 135 / lease 2`，98.5% 是模型自己交代去向 |
| 未展示消息（`overflow`） | 1,480 事件 / 7 天（≈8.8/h） | **1 / 3h**（≈0.33/h） | digest 折叠已接管 |
| `deliver` 延迟（全部档位） | p50 4,038ms / p90 37,775ms | p50 4,047ms / p90 95,556ms | p90 被 `clock` 档拉高，见上口径说明 |
| `deliver` 延迟（`direct`） | 未分档（历史无 `tier` 字段） | **p50 1,240ms / p90 15,167ms**（n=191） | 这是「有人直接找你」的真实响应 |
| 排队归因 | 无字段 | `busy 58 / batch 60 / none 98 / ambient-budget 15` | B0 新增字段已生效 |
| 丢弃留痕 | 无台账 | `drop 0`（3h 内无丢弃），`queue 2` | 两态记账已上线 |

`direct` p90 15s 高于 SPEC 里 5s 的目标，原因是**回合在跑时新消息要排在它后面**（`busy` 分支 58 次）：不抢占进行中的回合是刻意设计，靠缩短回合本身（B3 已把回合内长等待清零）来收窄这个尾巴，而不是靠打断。
