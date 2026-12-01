# 调试与运维：日志、读口与运维动作（docs/spec/OPS_SPEC.md）

> 状态：📝 设计稿（2026-11-30），未动代码。
> 本文只说「做成什么样、为什么这样」；任务拆分、依赖与判据见 [OPS_TASKS.md](../design/OPS_TASKS.md)。
> 适用对象：改 `public/console/pages/operations/`、`src/observability/`、`src/bridge.js` 的日志与运维路由、`state/` 下日志与台账布局的改动。

## 1. 现在有什么、缺什么

调试与运维页已经存在（`public/console/pages/operations/`，导航标题与说明在 `public/console/js/router.js:35`），但只有四张卡：活动日志（最近 100 条）、测试发送、后台控制端引导、桥接控制（重启 / 紧急关闭）。

活动日志的实现是「状态接口里塞一个字符串」：`GET /api/status` 返回 `activity` 字段，`public/console/js/app.js:72-73` 把它整块写进 `<pre id="activity">`。文本来自 `state/qq-activity.log`（`src/bridge.js:335` 的 `ACTIVITY_LOG`，`src/bridge.js:792` 的 `appendActivityLog = createCappedLogger(ACTIVITY_LOG, 500)`），读取在 `src/bridge.js:427`。

日志本身分三类载体，各有各的保留策略：

| 载体 | 例子 | 谁写 | 保留方式 |
| --- | --- | --- | --- |
| `state/*.log` 纯文本 | `bridge.log`（`src/bridge.js:336`）、`qq-activity.log` | 桥接进程内 | `createCappedLogger(file, maxLines)`（`src/bridge.js:1741`）按**行数**封顶：活动 500 行、桥接 2000 行 |
| `state/logs/*.log` 按天分文件 | `platform-20261130.log`、`bridge-20261130.log`、`snowluma-20261130.log`、`service-soulkit-20261130.log` | `src/launcher/managed-process*.mjs`、`src/launcher/control-center.mjs` | 每天一个新文件，无总量上限 |
| `state/*.jsonl` 台账 | `turn-log`、`turn-archive`、`prompt-budget`、`token-usage`、`tool-calls`、`scheduling`、`presence`、`outbound`、`outbox-failures`、`plugin-audit`、`dispatcher-shadow` | 各模块 | 行数封顶（2000 / 5000 / 40000 不等），`turn-archive` 按字节 8 MB |

由此带来四个具体问题：

1. **同一个问题要在三个地方手工拼**。想知道「这条消息为什么没回」，得先 `grep` `bridge.log` 找 key，再去 `turn-log.jsonl` 找 `turnId`，再去 `turn-archive.jsonl` 看回复形态，三个文件的时间格式还不一样。
2. **`activity` 字符串是第二套真相**。它只有 500 行、只能整块看、不能按会话筛，而且和 `bridge.log` 记的是同一批事件的不同侧面。
3. **`state/` 根目录成了堆放场**：约 30 个 `audit*.log`（最大 3.2 MB）、20 多张 `.png` 截图、`tmp-*.mjs` / `probe-*.mjs` 一次性脚本、5 个 0 字节的 `scheduler.json.*.tmp`、`persona-cache.json.tmp-*`、`config.json.bak2-*`。真正的运行期日志反而在 `state/logs/`。
4. **没有一处能回答「现在健康吗」**：磁盘占用、最近错误、门禁结果、连接状态分散在四个页面。

## 2. 从问题倒推

日志系统化最容易走偏成「设计一套漂亮的日志框架」。这个项目是单进程、无框架、本机自用，框架的收益远小于读口的收益。所以顺序反过来：先问「要回答什么问题」，每个问题对应一个具体读口，读口需要什么再倒推写口要怎么记。

| 用户会问的问题 | 靠什么回答 | 需要写口补什么 |
| --- | --- | --- |
| 这条消息为什么没回？ | 时间轴按 `key` 串起：入站 → 唤醒 → 决策 → 发送 → 收尾 | 每一段都带 `key` 与 `turnId` |
| 为什么这轮这么慢？ | 回合体检：`steps`、`toolCalls`、`promptChars`、起止时间 | 已有（`turn-log` / `turn-archive`） |
| 为什么报错？ | 日志文件卡 + 「现在」卡的最近错误 | 错误行统一带 `source` 与 `code` |
| 这段话为什么不像它？ | 回合体检的回复形态（分条、超长、总结腔、主持人腔） | 已有（`turn-archive`） |
| 现在健康吗？ | 「现在」卡 + 诊断包 | 磁盘占用与门禁结果可读 |

结论：**先做读口（只读、零风险），再规范写口（有风险，要改运行期代码）**，最后才做运维动作与诊断包。

## 3. 页面：再加四张卡

沿用现有卡片与表格组件（`components/card/card.js`、`components/table/`、`components/toolbar/`），不新增样式类——活动日志的 `.activity-log` 已经够用。六张卡的顺序按「看 → 查 → 做」排：

| # | 卡片 | 内容 | 数据来源 | 交互 |
| --- | --- | --- | --- | --- |
| 1 | 现在 | 进程模式、连接状态、活跃会话数、最近 3 条 error、磁盘占用 | `GET /api/status`（现有）+ `GET /api/ops/diagnose`（新增） | 每 5 秒刷新；点错误行跳时间轴 |
| 2 | 时间轴 | 跨来源合并的事件流，一行一条 | `GET /api/ops/timeline` | 来源多选、会话 key、`turnId`、级别、时间窗（15m / 1h / 24h / 7d）；分页 100 条；点行开右侧抽屉看同 `turnId` 的相邻事件 |
| 3 | 回合体检 | 三张表：按叫醒原因的回不回、回复形态、提示词类别字数与折叠占比 | `GET /api/ops/turns` | 时间窗切换；点行看单回合详情（`turn-archive` 整行 + 同 `turnId` 的 `prompt-budget` 行） |
| 4 | 日志文件 | 按来源与日期看原始日志 | `GET /api/ops/logs` | 来源下拉（bridge / activity / platform / snowluma / soulkit）、日期、tail（100 / 500 / 2000）、关键字过滤、下载 |
| 5 | 诊断包 | 版本、commit、门禁结果、各类计数、TopN 错误、磁盘占用 | `GET /api/ops/diagnose` | 「导出诊断包」生成 zip |
| 6 | 运维动作 | 现有四个（测试发送 / 重启 / 紧急关闭 / 引导 AI）+ 三个新的（轮转日志 / 清理 state 根 / 重连平台） | `POST /api/ops/action` | 每个都要二次确认；破坏性动作执行前先跑一次 `dryRun` 把清单显示出来；执行后写一条 `ops.action` 事件 |

现有的活动日志卡（`section-activity`）由时间轴卡取代：`activity` 字段在页面上保留一个只读摘要，但不再作为主视图。`/api/status` 的 `activity` 字段本身**暂时不动**（它还被总览页用），改动它属于「写口规范化」批次，见 §5。

## 4. 读口 API

四个读口 + 一个动作口。全部只认控制台令牌（`x-console-token`），**不进 AI 令牌白名单**（对照 `src/bridge.js` 里 `/api/admin/shutdown` 的注释：「只接受控制台令牌，AI 令牌在白名单关卡就被 403」）。路径一律 `/api/ops/` 前缀，未启用返回 404，沿用 [HTTP_BOUNDARY.md](./HTTP_BOUNDARY.md) §2 的语义。

```
GET  /api/ops/timeline?since=1h&sources=bridge,activity,turn&key=&turnId=&level=&limit=100&cursor=
GET  /api/ops/logs?source=bridge&date=2026-11-30&tail=500&grep=&download=0
GET  /api/ops/turns?days=7&reason=&json=0
GET  /api/ops/diagnose
POST /api/ops/action   { action: 'rotate' | 'clean-state' | 'reconnect', dryRun: true }
```

**统一事件行**（时间轴与抽屉共用）：

```js
{ at: 1795972903494, source: 'turn', level: 'info', code: 'turn.settle',
  key: 'qq:group:1047096216', turnId: 'a2599ab0-…', text: 'replied 3 条 / 步数 4 / 提示词 3325 字' }
```

- `at` 毫秒时间戳；`source` 取 `bridge` / `activity` / `platform` / `session` / `inbox` / `outbox` / `scheduler` / `plugin` / `memory` / `prompt` / `console` / `turn`；`level` 取 `debug` / `info` / `warn` / `error`；`code` 是点分小写（`prompt.fold`、`inbox.hydrate`、`turn.settle`），用于过滤与统计；`key` / `turnId` 可能为 `null`。
- 合并规则见 §6。`cursor` 是上一页最后一条的 `at` + 序号，避免 offset 分页在追加写时错位。
- `text` 是给人看的摘要，**不含消息正文**。

**日志文件口**返回 `{ lines: string[], total, truncated }`；`download=1` 时按 `text/plain` 返回附件（`Content-Disposition: attachment`），文件名带来源与日期。可读文件白名单由后端固定枚举（`bridge.log`、`qq-activity.log`、`state/logs/{platform,bridge,snowluma,service-soulkit}-YYYYMMDD.log`），**不接受任意路径**——这条与静态资源守卫同源，避免再开一个文件读口。

**动作口**必须带 `dryRun`：`dryRun: true` 只返回将会发生什么（要删哪些文件、要断开哪些连接），前端先把清单显示出来，用户点「确定」再发 `dryRun: false`。执行结果统一 `{ ok, done: [...], skipped: [...] }`，并写一条 `ops.action` 事件进时间轴。

## 5. 写口：一行日志长什么样

现在的 `createCappedLogger(file, maxLines)` 有两个问题：按行数封顶对体积不可预测（`presence.jsonl` 已经 9.9 MB，两个文件 19.9 MB），且五个调用点的阈值各不相同（500 / 2000 / 5000 / 40000）没有任何依据。

改成按字节轮转的统一写法：

```js
// src/observability/logger.mjs
export function createRollingLogger({ file, maxBytes = 8 * 1024 * 1024, keep = 3, now = Date.now });
export function redact(text);                    // 抹令牌、手机号、绝对路径里的用户名
logger.emit({ level, source, code, message, fields });   // 人读行 +（warn/error 时）结构化行
```

一行人读日志的形状：

```
2026-11-30T17:59:04.512+08:00 warn  prompt.fold  style 折叠（12h 内没变） wakes=3 fp=8f3a1c…
```

四段固定：ISO 时间、级别、`code`、消息；`k=v` 追加在末尾，值里有空格用双引号。`code` 同时写进结构化行，于是「按 `code` 统计 TopN 错误」不需要解析文本。

结构化行写 `state/events.jsonl`，默认**只写 `warn` 与 `error`**，以及显式标记的关键事件（`turn.settle`、`ops.action`、`plugin.load`）。理由是体积：按当前每天约 800 回合估算，全量结构化会到 20 MB/天，只写关键事件约 1–3 MB/天。

`redact()` 处理四类：32 位以上十六进制串（会话令牌）、`sk-` 开头的密钥、11 位手机号、`C:\Users\<名字>` 里的用户名。**不写进日志的内容**：消息正文、令牌明文、人格卡全文、图片二进制。已有 `scripts/check-ops-redaction.mjs`（批次 D 新建）在门禁里守这条。

迁移方式遵循 [DEVELOPMENT_RULES.md](./DEVELOPMENT_RULES.md)：不做兼容层。`bridge.log` 与 `qq-activity.log` 一次性移到 `state/logs/` 并改名（`bridge-YYYYMMDD.log`、`activity-YYYYMMDD.log`），旧路径直接不存在；读口只认新路径。

## 6. 三个来源怎么合并成一条时间轴

| 来源 | 原始形态 | 归一化 |
| --- | --- | --- |
| `state/logs/*-YYYYMMDD.log` | launcher 写的原始行（无级别） | 整行当 `text`，`level` 按首词猜（`error`/`warn`/`WARN`/`失败` → 对应级别），`code` 置 `raw` |
| `state/logs/bridge-*.log` | `localClock() [bridge] 正文`（`src/bridge.js:1843`） | 去前缀；`code` 从正文首个英文标识符提取，取不到置 `raw` |
| `state/*.jsonl` 台账 | 每行一个 JSON | 按台账类型映射：`turn-log` → `turn.settle`（`key`/`turnId` 现成）、`prompt-budget` → `prompt.wake`、`outbox-failures` → `outbox.fail`（`error` 级）、`plugin-audit` → `plugin.audit`、`tool-calls` → `tool.call`（`debug` 级，默认不显示） |

`key` 与 `turnId` 是串联的锚：`turn-log.jsonl` 两者都有，`turn-archive.jsonl` 两者都有，`prompt-budget.jsonl` 只有 `key`，`bridge.log` 两者都没有但正文里常出现 `key`——用正则捞，捞不到留 `null`。**抓不到就不硬凑**：时间轴允许某一列是空的，比拼错更强。

## 7. 运维动作

| 动作 | 做什么 | 风险 | 留痕 |
| --- | --- | --- | --- |
| 测试发送 | 现有：往指定会话发一条测试消息 | 低 | 已写 `outbound.jsonl` |
| 重启桥接 | 现有：`POST /api/restart` | 中 | `bridge.log` |
| 紧急关闭 | 现有：回到 L0 群友模式 | 高（不可撤销） | `plugin-audit.jsonl` + `bridge.log` |
| 引导 AI | 现有：往指定会话投递一条后台提醒 | 低 | `scheduling.jsonl` |
| 轮转日志 | 把当前日志切片归档，空文件重开 | 低 | `ops.action` |
| 清理 state 根 | 按白名单删历史产物 | 中（误删风险） | `ops.action` + 清单 |
| 重连平台 | 断开并重建用户平台连接 | 中（会话可能中断） | `platform` 级事件 |

「清理 state 根」的白名单只含：`audit*.log`、根目录 `*.png`、`tmp-*.mjs`、`probe-*.mjs`、`*.tmp`（且长度为 0）、`config.json.bak*`。`state/logs/`、`state/inbox/`、`state/sessions/`、`state/media/` 与所有 `*.jsonl` 台账**不在清理范围**——它们是数据，不是垃圾。

## 8. 代价与影响

- **磁盘**：结构化行控制在 1–3 MB/天；轮转从「行数」改「8 MB × 3 份」，`presence.jsonl` 由 19.9 MB 降到 16 MB 上限。
- **性能**：`emit` 每次多一次大小检查。用「每 200 条或每 60 秒检查一次」降频，单次开销可忽略。
- **代码面**：`createCappedLogger` 五处调用点全部替换（`src/bridge.js` 的 activity / bridge / scheduling / outbound / presence / tool-calls），一处漏改就会有两个轮转实现并存，所以批次 B 的门禁要 `grep -n "createCappedLogger" src/` 为 0。
- **页面**：多四张卡，复用现有组件；不新增 CSS 类，不新增页面。
- **风险一（隐私）**：诊断包会把配置摘要带出去，必须脱敏 + 二次确认，且 `check-ops-redaction.mjs` 在门禁里跑。
- **风险二（两套真相）**：`/api/status.activity` 与时间轴并存期间，两个地方的数字可能不一致。处置：批次 A 完成后，`/api/status.activity` 改为「时间轴最近一条」的摘要（同一个函数算），彻底消除第二套口径。
- **风险三（范围蔓延）**：日志「系统化」很容易膨胀成「告警、采样、远程上报、日志搜索语法」。这些都不在本方案内，见 §11。

## 9. 验收口径

1. 时间轴能按一个 `turnId` 串起至少 5 类事件（入站、唤醒、工具、发送、收尾），且同一 `key` 的相邻回合能连续翻页。
2. 日志文件卡能读 `bridge` / `activity` / `platform` 三种来源，能按关键字过滤，能下载；传入白名单外的路径返回 404 且不回显路径。
3. 回合体检页的数字与 `node scripts/audit-prompt-behavior.mjs --json` 的输出逐项相同（同一份数据、同一个聚合函数）。
4. `GET /api/ops/diagnose` 返回版本、commit、四道门禁结果、各类计数、磁盘占用，全程 < 200 ms。
5. 诊断包解开后，`grep` 不含会话令牌、手机号、`C:\Users\<名字>`；不含任何消息正文。
6. `scripts/ops-clean-state.mjs --dry-run` 列出待删清单，`--apply` 后仅白名单文件消失，`state/logs/` 与 `*.jsonl` 数量不变。
7. `grep -n "createCappedLogger" src/` 结果为 0，六个调用点全部走 `createRollingLogger`。
8. `scripts/test-agent-token-guard.mjs` 增加断言：`/api/ops/` 全部不在 AI 令牌白名单内。

## 10. 不做什么

- 不引入日志库（pino / winston）：单进程、无框架，一个 60 行的轮转器足够，引库只会多一层转译。
- 不做远程上报与告警推送：本机自用，先把「看得见」做好；将来要接通知，接口留在 `emit` 里即可。
- 不做采样与热更新日志级别：日志量本来就小，采样会让「为什么没回」缺证据。
- 不改 [HTTP_BOUNDARY.md](./HTTP_BOUNDARY.md) 的三条规则：新读口在它之下，不另开一条路径穿越的口子。
- 不把 `state/*.jsonl` 台账改成日志：它们是数据（回合、预算、花费），日志是过程；两者混在一起会让「清日志」变成「删数据」。
