# 消息调度（合批 / 预算 / 档位 / 收尾）

> **本文是消息调度内核的唯一真源**：分层归属、档位定义、参数键、收尾判据、验收指标。
> 状态：合批 / 预算 / 档位 / 收尾 / 堆积触达 / 唤醒固定成本 / 入站在途对齐已上线（N0–N5，含 N4b）。
> 本文只写符号名、不写行号；改实现不需要动这里，改**语义**必须同步这里（见 §13）。

---

## 1. 范围

### 1.1 覆盖

入站消息从「进入会话」到「触发一次模型投递」之间的全部调度语义：

- 合批窗口（多条消息何时合成一次投递）
- 投递预算（一个会话允许多频繁被叫醒）
- 档位与优先级（谁可以让路、谁不能让）
- 未读游标与收尾判据（这一轮到底处理到哪）
- 溢出与漏看记账（缓冲挤掉的消息怎么交代）

### 1.2 不覆盖

| 不属于本文 | 归属 |
| --- | --- |
| 模型、Agent 平台、权限档位 | `EXECUTION_BODY_GENERALIZATION.md` / `SESSION_SUBSYSTEM.md` |
| 准入（范围 / 许可） | `SESSION_SUBSYSTEM.md` §4 |
| 手动静默 | 许可层的 `silent` 判定，见 `SESSION_SUBSYSTEM.md` §4.3 |
| 提示词话术、人格、记忆注入 | 平台 `behavior.md` 与 `MEMORY_SUBSYSTEM.md` |
| 分条、连发间隔、长停顿 | 发送侧 `send` 段，与调度无关 |

### 1.3 四条不可破断言

| 编号 | 断言 | 实现落点 |
| --- | --- | --- |
| **A1** | 不调用发送工具永远不算失败。任何调度改造都不得引入「必须发言」路径 | 收尾判据只看「消息是否被处理」，不看「是否说话了」 |
| **A2** | 显式回执是终态，永不再补发 | `cursor` 三态里 `explicitAck` 优先级最高，先判先返回 |
| **A3** | 预算不足只允许降级，不允许丢弃 | `pacing` 打空 → `pendingAmbient` 搭车，不 `return` |
| **A4** | 档位与预算只影响「什么时候叫醒」，不改变「回不回」 | 所有唤醒只是投递 prompt；动作仍由模型自主决定 |

这四条是改造的验收前提：任何一条被破坏，方案即为错误，不接受「先上线再补」。

### 1.4 术语

| 术语 | 含义 |
| --- | --- |
| 入站 | 平台适配器把一条平台消息交给会话 |
| 投递 / 唤醒 | 向 Agent 平台投递一次 prompt，形成一次模型回合 |
| 档位（tier） | 本次投递的优先级分类，决定合批上限与预算桶 |
| 显式回执 | 模型带水位调用 `conversation_state`（`op=mark_read` 或 `op=set_wake_config`），表示「我看过这些了」 |
| 搭车（piggyback） | 预算不足时不单独叫醒，把内容并入下一次唤醒的 prompt |
| 溢出（overflow） | 消息因未读缓冲上限被挤出、模型从未被展示过 |
| 直通（pass-through） | 不挂桥接预设、由执行体自带预设的会话（`agentPreset: agent-default`）；调度上仍走同一条管道，与档位 `direct` 同名不同义 |

---

## 2. 分层

### 2.1 三层归属

| 层 | 内容 | 判据 |
| --- | --- | --- |
| **L0 平台侧** | 连接、消息段解析（@群名片、引用、媒体）、发送 | 换一个用户侧平台就要换 |
| **L1 调度内核** `src/scheduling/` | 合批、预算、档位、游标、收尾、溢出记账 | 换平台**不该**改动；换平台行为**不该**改动 |
| **L2 行为** | 平台 `behavior` 段与会话覆盖：唤醒触发、闸门参数、送达语义、语感提示词 | 换平台或换会话覆盖才改 |

**核心中立原则**：L1 里不出现「礼貌」「拟人」「该不该回」这类判断，只出现「投递一次的成本与顺序」。
判断某个改动该放哪一层，只问一句：**换一个平台或换一份行为取值，这段逻辑要不要跟着改？**

### 2.2 单管道里的位置

一条管道：入站标注 → 缓冲 → 触发 → 签发 → 节奏 → 渲染 → 回合 → 出站。L1 在每一环都参与，不按模式分叉：

| 环节 | L1 做什么 |
| --- | --- |
| 触发之后 | 档位、合批窗口、预算桶决定「什么时候投递」 |
| 签发之后 | `paceVerdict()` 决定「现在说合不合适」，只把 speak 降成 hold |
| 回合结束 | 游标、收尾判据、溢出记账 |

平台与会话只改参数取值，不改流程分支。

### 2.3 参数归属

参数分两条链，互不覆盖：

| 参数组 | 解析链 | 作用域 |
| --- | --- | --- |
| 调度（合批窗口、预算桶、backlog 阈值） | `DEFAULT_POLICY`（`src/scheduling/policy.mjs`）→ `config.wake` 段 | 全局 |
| 唤醒触发（@、名字、关键词、概率、被动/主动开关） | 会话覆盖 → 平台 `platform.yml` 的 `behavior.wake` → 内核 `DEFAULT_BEHAVIOR` | 每会话 |
| 节奏闸门（冷却、在场窗口、跳过概率、试探间隔） | 同上链的 `behavior.pacing` / `behavior.suppress` | 每会话 |

- 会话态只存运行期状态（预算桶剩余、`pace` 段的 `lastSpokeAt` / `presenceUntilAt` / `probedAt`），不存参数
- 调度参数没有平台层或会话层覆盖：要按平台改手感就得改全局 `config.wake`
- 行为取值改完下一轮生效（平台 `behavior` 段与 `behavior.md` 都是热读）；不需要重置档案，也没有「保存时铺满全量」这层快照

---

## 3. 缺陷与目标

### 3.1 缺陷清单

| 编号 | 缺陷 | 表现 |
| --- | --- | --- |
| **D1** | 固定合批窗口对私聊、@、群闲聊一视同仁 | 点名类消息白等一个窗口 |
| **D2** | 固定计数预算，且不论原因 | 低价值唤醒用掉额度后，点名类被推到 45~60 秒后；实测一个运行窗口 90 次唤醒里有 88 次撞限频 |
| **D3** | 暂存队列每个 turn-end 只消费一条 | 连发多条时其余滞留到下一次回合结束；实测同窗口 暂存 148 / 补发 32 / 误跳 49 |
| **D4** | 未命中触发条件时没有任何唤醒源 | 普通群消息可能长时间无人看；再发一条命中条件才被顺手处理 |

D1~D2 造成「响应慢」，D3~D4 造成「消息被略过 / 回复中被吞」。

### 3.2 目标指标

| 指标 | 目标 |
| --- | --- |
| `direct` 入站 → 投递 P90 | < 3s |
| `budgetDenied(direct)` | 0 |
| `directMissed` | 0 |
| 「暂存 : 补发 : 误跳」 | 暂存 ≈ 补发；误跳仅来自 `explicitAck` |
| `ambient` 每小时唤醒次数 | 不高于现状基线（token 不涨） |

---

## 4. L1 内核

三个纯函数模块 + 一个策略解析器。全部不认平台、不认会话，输入输出都是普通对象，便于单测与等价性回归。

### 4.1 `batching.mjs` — 动态合批（含硬上限）

```
gap    = now - lastIncomingAt          // 距上一条入站
delay  = min(maxWait - (now - firstAt), max(base, round(0.8 * gap)))
delay <= 0  → 立即投递
```

- 有新消息就续期，但**永不超过 `maxWait`**（AstrBot `tg_adapter` 的 debounce + max_wait 范式）
- 单条消息只等 `base`，不陪跑满 `maxWait`
- `maxWait` 不得大于基线值：动态化只允许变快，不允许变慢
- 状态拆两处：批次态 `pendingWakeBatch = { firstAt, lastAt, tier }` + 提升后的原因 `pendingWakeReason`；原因取批次内最高优先级者
- `adaptiveDebounce=false` 时退化为 `delay = maxWait`，用于等价性回归与排障

### 4.2 `pacing.mjs` — 双桶预算

```
tokens = min(capacity, stored + (now - lastRefillAt) / refillMs)
tokens >= 1 → 扣 1，放行
tokens <  1 → direct：照常投递并记 directOverflow（宁多发一次，不漏）
              ambient：转 pendingAmbient 搭车，不单独叫醒
```

- **桶计的是投递次数，不是消息条数**：合批窗口内十句话合成一次投递，只消耗 1
- `direct` 与 `ambient` 物理隔离，`ambient` 打空永远不影响 `direct`
- `direct` 桶是「异常熔断」而不是「限流」：`budgetDenied(direct)=0` 是正常运行的前提，一旦出现就告警（真人不会一分钟叫 3 次以上）
- `tokens` 必须保留小数（`stored` 落盘），否则回填会取整成 0 而永不恢复
- 桶状态落在会话档案 `profiles/<key>.json` 的 `wake.pacing`，重启不清零（否则重启即可绕过预算）
- 落盘必须保留并列键：`profile.wake = { ...profile.wake, config, pacing }`。整段覆写会把桶一起清掉，结果是每次落盘都回到满桶、预算形同虚设
- 桶状态不暴露给模型，也不作为 `conversation_state` 的 `op=set_wake_config` 入参；只在 `/api/socialV2/states` 读侧给控制台看剩余额度

### 4.3 `cursor.mjs` — 游标与三态收尾判据

```
explicitAck  lastReadThroughSeq >= seq                     → 终态，不补发（A2）
unreadStill  unread.some(m => m.seq >= seq)                → 必须补发
overflowed   seq 已被挤出且从未展示                         → 记溢出，随下次唤醒告知
```

- 判定顺序必须是 `explicitAck → unreadStill → overflowed`，先判终态
- **turn-end 一次性消费整个 `pendingWakeReasons`**，合并成一条唤醒（原因取最高优先级，附「期间另有 N 次」），不再逐条 shift
- 溢出不再静默跨过：记 `{ count, fromSeq, toSeq, at }`，下一次唤醒的 prompt 里明确写出「有 N 条消息因缓冲上限未被展示」
- 水位仍然推进（否则 `throughSeq` 会被上限校验拒绝而死锁），但推进必须伴随一条溢出记录，不允许无声

### 4.4 策略解析

| 项 | 策略 |
| --- | --- |
| 全部会话 | 同一条：两档 + 双桶 + 游标 + 溢出记账 + 堆积触达 |
| 平台 / 会话差异 | 只体现在行为取值（唤醒触发与闸门参数），不切换调度方式 |

策略解析结果是一个普通对象，`bridge.js` 只负责把事件喂给内核、把内核结论执行掉，不再内嵌节奏常量。

---

## 5. 档位

### 5.1 两档定义

| 档 | 包含的唤醒原因 | 理由 |
| --- | --- | --- |
| `direct` | `private`、`atMention`、`ownerRelay`、`speaker` | 明确冲 bot 来的，被其他唤醒挤掉即为事故 |
| `ambient` | `nameMention`、`question`、`keyword`、`poke`、`memberJoin`、`anyMessage`、`probability`、`backlog` | 有价值但不该抢道 |

`poke` 归 `ambient`：群里大量拍一拍是群友互拍，与 bot 无关，不该占用 `direct` 额度。

### 5.2 不设第三档

三档会导致「每个原语各三套参数 + 界面多一列」，而 `nameMention`/`question` 这类介于中间的信号，用「批次内取最高优先级原因」已经足够表达。收益不抵维护成本。

### 5.3 定时器类例外

`timeout`、`replyCheck`、`idle`、`scheduled`、`admin`、`silenceEnded`、`roleRefresh`、`bootstrap` 属于**时钟**而非**机会**：

- 不消耗预算、不受桶限制
- 仍经合批与防重入
- 理由：`timeout` 被预算拦住会让会话停在「潜水已到期 + 没有任何定时器」的静默态，是比省一次唤醒严重得多的事故

### 5.4 与范围、许可、节奏闸门正交

四个概念各答一句，互不推导：范围答「这个会话允不允许被叫醒」，许可答「这一轮有没有出站凭证」，档位答「多快、占多少预算」，节奏闸门答「现在说合不合适」。

| 概念 | 真源 | 取值 | 不满足时 |
| --- | --- | --- | --- |
| 范围 | `state/sessions/defaults.json` 两轴两态，见 `SESSION_SUBSYSTEM.md` §4.1 | `allow` / `deny` | 丢弃，不投递 |
| 许可 | `src/session/admission.mjs` 的 `openTurn()` / `checkSend()`，见 `SESSION_SUBSYSTEM.md` §4.3 | grant 或拒绝码 | 丢弃或拒发 |
| 档位 | 本文 §5.1 | `direct` / `ambient`；时钟类走 §5.3 | 降级或搭车，不丢弃（A3） |
| 节奏闸门 | `src/session/pace.mjs` 的 `paceVerdict()` | `speak` 或五种 hold（`cooldown` / `presence` / `skip` / `idle` / `probe`） | 推迟到 `retryAt`，不丢弃 |

- 闸门只降不升：`paceVerdict()` 只会把 speak 降成 hold，不读名单、不签发许可；档位只影响「什么时候叫醒」，两者都不能让该拒的放行
- 顺序固定：范围 → 许可 → 节奏 → 投递；预算宽裕不能补偿范围拒绝，许可拒绝也不能靠改闸门参数绕过
- 唤醒原因在本文只用于判档位与闸门条件（`backlog` / `idle` / `silenceEnded` 等），不再有第二处原因登记表
- 任何 hold 都要给出 `retryAt` 或下一次唤醒源，否则会话可能停在「闸门按住 + 没有定时器」的静默态

---

## 6. 参数（唯一真源）

### 6.1 键名规则

| 形式 | 形态 | 示例 |
| --- | --- | --- |
| 落盘键 | `config.wake.<name>`（`config.json` 里现存的 `socialV2.wake` 段），**两段** | `config.wake.directMaxWaitMs` |
| 代码入口 | `resolveSchedulingPolicy(config.wake)`（`src/scheduling/policy.mjs`） | — |
| 允许的层级 | 最多两段；深层结构只在 `src/scheduling/` 内部规整，不落盘 |

调度参数没有表单：控制台不提供这些键的编辑，改 `config.json` 后重启桥接。平台行为段里的 `wake` / `pacing` / `suppress` / `delivery` 是另一条链（§2.3），不要混写。

### 6.2 参数表

| 键 | 核心默认 | QQ 现状 | 语义 |
| --- | --- | --- | --- |
| `wake.adaptiveDebounce` | `true` | 默认 | 动态合批开关；`false` = 固定 `maxWait` |
| `wake.directBaseMs` | `1200` | 默认 | `direct` 单条消息的最短等待 |
| `wake.directMaxWaitMs` | `3000` | 默认 | `direct` 的合批硬上限 |
| `wake.ambientBaseMs` | `4000` | 默认 | `ambient` 单条消息的最短等待 |
| `wake.ambientMaxWaitMs` | `8000` | 默认 | `ambient` 的合批硬上限（取现状窗口，不允许更长） |
| `wake.directBudgetCapacity` | `3` | 默认 | `direct` 桶容量（突发） |
| `wake.directRefillMs` | `20000` | 默认 | 每回填 1 个 `direct` token 的间隔（= 3/分） |
| `wake.ambientBudgetCapacity` | `6` | 默认 | `ambient` 桶容量（突发） |
| `wake.ambientRefillMs` | `300000` | 默认 | 每回填 1 个 `ambient` token 的间隔（= 12/时） |
| `wake.backlogEnabled` | `true` | 默认 | 堆积触达开关 |
| `wake.backlogWakeAfter` | `3` | 默认 | 连续多少条未触发过唤醒才触达 |
| `wake.backlogQuietMs` | `60000` | 默认 | 最后一条入站后静默多久才触达 |

`ambient` 的 `refillMs=300000` 刻意与基线长期速率对齐：买到的只是**突发容忍度**，长期唤醒量不变，token 不涨。

「QQ 现状」一列全部取核心默认：平台 `behavior` 段里没有这些键，QQ 平台也不覆写调度参数。

### 6.3 删除的键与路径（不保留双读）

| 删除项 | 出现位置 | 处理 | 批次 / 状态 |
| --- | --- | --- | --- |
| `batchWindowMs`（会话态） | `defaultWakeConfigV2`、`scheduleWakeV2`、`/api/socialV2/wake-config` 的入参白名单 | 字段删除；旧档案里的残留键读到即丢弃 | N2 已完成 |
| `config.batchWindowMs` | MCP 工具 `conversation_state`（`op=set_wake_config`）的 schema | 从工具 schema 删除，模型不再能改自己的调度窗口 | N2 已完成 |
| `wake_batchWindowMs` | 旧行为档案字段表（已随 0.4.2 删除） | 删除 | N2 已完成 |
| `maxWakePerMinute` / `maxWakePerHour` | `defaultSocialV2.wake`、限频分支、字段表、QQ 档案 | 删除，由双桶替代 | N1 已完成 |
| `wakeTimes`（会话态数组） | 会话状态、落盘、`/api/socialV2/states` 间接暴露 | 删除，由 `wake.pacing` 桶状态承载 | N1 已完成 |
| 兼容双读 | — | **不实现**：旧键读到即丢弃，不做新旧并行 | — |

---

## 7. 收尾与沉默

### 7.1 沉默出口清单（必须原样保留）

| 出口 | 生效条件 |
| --- | --- |
| 本轮不调发送工具 | 所有会话 |
| `conversation_state`（`op=mark_read`，带水位） | 所有会话；`delivery.forwardFinal=false` 时是主要出口 |
| `conversation_state`（`op=set_wake_config`，可带水位） | 所有会话 |
| `[SILENT]` 标记 | 不识别（0.4.2 起当普通文本） |
| 手动静默（full / sendOnly，按环节） | 所有会话 |
| 定时静默（`stopWakes` / `directWakes` / `recordMessages`） | 所有会话 |
| 概率门槛与无行动门槛 | 所有会话；取值在 `behavior.suppress` |

任何新增唤醒路径都必须先通过这七条的检查：**唤醒 ≠ 要求回复**。

### 7.2 显式回执是唯一强信号

`[SILENT]` 不再被识别，输出它就是一段普通文本；「不调发送工具」是**没有动作**而不是一个状态。调度层因此分不清「看过决定不回」与「根本没看到」。

本文确立：**带水位的显式回执 = 看过并决定不回，是终态（A2）；没有回执 = 尚未处理，必须补。**
这一步让"可以不回"从「副作用」变成「被尊重、被记录的终态」，而不会把沉默扭成条条都回。

### 7.3 合并唤醒

turn-end 把所有暂存原因合并成**一条**唤醒：

- 原因取批次内最高优先级（便于模型理解「为什么被叫」）
- 附「期间另有 N 次唤醒机会被合并」计数
- 只消耗对应档位的 1 个 token

### 7.4 溢出交代

未读缓冲上限保持 `context.unreadLimit=30` 不变（提高上限会挤占内联注入预算 `wakeMaxChars`，属于另一条预算线）。溢出改用告知：

- 记录 `{ count, fromSeq, toSeq, at }`
- 下一次唤醒的 prompt 明确写出「有 N 条消息因缓冲上限未被展示」
- 溢出事件进入审计，而不是从日志里消失

### 7.5 入站在途对齐

**问题**：一条消息从「收到」到「记进未读」之间隔着几次等待（引用原文最远等 `REPLY_INGEST_WAIT_MS`，群名片解析也是一次往返）。§7.2 / §7.3 的两个判活点都读未读缓冲 —— 它们若落在这段窗口里，读到的是一个「还不存在这条消息」的世界：prompt 里没有它，补偿也判成「没有未读」。

**做法**：给入站登记在途标记（按会话，进程内），两个判活点在读未读**之前**先对齐：

| 判活点 | 对齐方式 |
| --- | --- |
| 唤醒投递（`deliverPromptNow` 的唤醒分支） | `await` 在途入站全部落地后再拼 prompt |
| 回合结束补偿（`replayPendingWakeReasonsV2`） | 三态判定前顺延一轮，落地后重跑；只顺延一次，避免洪峰下无限后推 |

**边界**：

- 等待上限取 `REPLY_INGEST_WAIT_MS`（入站自己允许卡住的最大值），超时照常往下走 —— 宁可少带一条，不能把唤醒卡在网关手上。
- 只对齐同一个会话；别的会话的入站不拖慢这一枪。
- 它只影响时序，不改变「回不回」：不进未读、不叫醒的路径（命令、审批回答、插件丢弃）照原样返回。

---

## 8. 堆积触达

**原语在 L1，开关与阈值在 L2。**

L1 只提供能力：当「距上次成功唤醒后新增入站 ≥ `backlogWakeAfter` 条」且「最后一条入站后静默 ≥ `backlogQuietMs`」时，产生一次 `backlog` 原因的 `ambient` 唤醒。

- 该唤醒受 `ambient` 桶约束，不占用 `direct` 额度
- prompt 里写明来由：`wakeTaskTextFor` 的 `backlog` 分支给出【补看积压】段（「无人点名，只是消息积压到阈值」「看一眼即可，不必接话」），不让它看起来像一次被点名
- 默认值：QQ 平台 `behavior.wake.backlog: true`，阈值取核心默认 3 条 / 60s；平台或会话把 `wake.backlog` 关掉即不触达
- 范围层走被动轴（`defaults.passive`），被动轴关掉的会话不会被它叫醒（§5.4）；闸门上按 `reason='backlog'` 参与在场窗口与跳过概率
- 它只解决 D4 的「没有唤醒源」，不强制任何回复动作（A1/A4）
- 它与 `probability` 共用同一个 `ambient` 桶：热闹群里额度本来就被概率唤醒吃满，它基本加不进来；安静群里它填的是闲置额度（上限仍是回填速率 12 次/小时）

---

## 9. 界面与文档同步

### 9.1 界面

| 改动 | 现状落点 | 状态 |
| --- | --- | --- |
| 参数声明 | `profiles/platforms/qq/platform.yml` 的 `behavior` 段（`wake` / `pacing` / `suppress` / `delivery`） | 现行 |
| 编辑入口 | 平台详情「行为与提示词」：`GET/PUT /api/platforms/:id/behavior`、`POST /api/platforms/:id/behavior/restore`（还原只还原语感提示词） | 现行 |
| MCP | `conversation_state`（`op=set_wake_config`）的 schema 不含调度窗口，模型改不了自己的合批窗口 | 已完成 |
| 会话页 | 不再展示行为（入口在平台页）；额度只读行从 `/api/socialV2/states` 读 | 现行 |

字段表与表单由 `src/session/behavior.mjs` 的 `behaviorFieldSpecs`（扁平值）与 `behaviorToFlat` / `behaviorPatchFromFlat` 提供，页面只搬扁平值、不解析字段路径；0.4.2 起不再有 `profiles/behavior-engines/*` 与行为档案目录。

### 9.2 文档

| 文档 | 同步内容 |
| --- | --- |
| 本文 | 参数、档位、批次状态的唯一真源 |
| `SESSION_SUBSYSTEM.md` | §4 已改为范围 / 许可 / 节奏三层；会话详情页的参数说明指向平台「行为与提示词」，不再指向「二代仿真」页 |
| `PROFILES_MODEL.md` | 参数归属：节奏参数不落会话态 |
| `docs/README.md` | 索引状态随批次推进更新 |
| `CHANGELOG.md` | 按批次记录，不逐条复制本文 |

---

## 10. 批次

| 批次 | 内容 | 手感变化 | 关键门禁 | 状态 |
| --- | --- | --- | --- | --- |
| **N0** | 建 `src/scheduling/` 三模块 + 策略解析；`bridge.js` 改为经内核调度；参数从内核默认 + QQ 档案解析 | 无（等价搬迁） | 等价性回归逐项一致；既有门禁全绿 | 已完成 |
| **N1** | 双桶预算替代固定计数；定时器类脱离预算；`ambient` 打空转搭车 | 有 | `budgetDenied(direct)=0` | 已完成 |
| **N2** | 动态合批替代固定窗口；删会话态窗口字段与 MCP 入口 | 有 | `direct` P90 < 3s | 已完成 |
| **N3** | 三态收尾判据 + 全量消费 + 溢出交代 | 有 | 暂存≈补发；误跳仅来自 `explicitAck` | 已完成 |
| **N4** | 人格/记忆预热并行；入站解析并行；堆积触达原语 | 有 | 唤醒固定成本 ≤ 400ms | 已完成 |
| **N4b** | 入站在途对齐：唤醒与回合结束补偿先等正在解析的入站记账落地 | 无（只影响时序） | 「引用解析中到达的消息不被跨过」用例通过 | 已完成（见 §7.5） |
| **N5** | v1 接入（零行为变化）+ 界面 + 文档 + 复核 §6.3 已全部删除 | v1 无 | `check-profiles`、控制台门禁 | 已完成 |

每批独立提交、独立验收；**删除清单在对应批次内完成，不跨版本遗留**。

---

## 11. 验收

### 11.1 等价性门禁（N0 必须项）

`scripts/test-scheduling.mjs` 两层断言：

- 内核纯函数逐项：`batchDelayMs`（含硬上限与 `adaptiveDebounce=false` 退化）、`tighterTier`、`takeToken`/`refundToken`、`normalizePacingState`、`pacingSnapshot`、`classifyPendingWake`、`noteOverflow`/`clearAcknowledgedOverflow`、`resolveSchedulingPolicy`/`tierOf`/`batchLimits`
- 桥接接线：无人点名堆积到阈值才出 `backlog`、投递后计数归零、积压唤醒的 prompt 带【补看积压】且写明可以不接、溢出交代进 prompt、窗口内 @ 把原因升为 `atMention` 且档位转 `direct`、在途入站未落地时唤醒不投递（§7.5）

退化等价由 `adaptiveDebounce=false` 的用例保证：此时 `delay` 必须精确等于该档 `maxWaitMs`，与固定窗口的旧手感逐毫秒一致。它是后续各步的地基：既有门禁（`scripts/test-audit.mjs`）整体不得回归。

### 11.2 指标

| 指标 | 采集点 |
| --- | --- |
| `wakeLatencyP90(tier)` | 入站时间 → 投递时间 |
| `budgetDenied(tier)` | 桶不足次数 |
| `directOverflow` | `direct` 桶打空仍投递的次数（应为 0，非 0 即告警） |
| `directMissed` | `direct` 档消息最终未进入任何回合的数量 |
| `overflowCount` | 被挤出且从未展示的消息数 |
| `piggybackCount` | 搭车投递次数 |

指标写入 `state/scheduling.jsonl`（`noteSchedulingEvent`，封顶 5000 行），供控制台与回归比对：`deliver` / `directOverflow` / `piggyback` / `overflow` / `backlog`。

### 11.3 反向指标（防止过度唤醒）

- `ambient` 每小时唤醒次数不得高于基线
- 单会话每小时总投递次数不得高于基线
- `direct` 与 `ambient` 的 token 消耗分别统计，涨幅超过基线 20% 视为不通过

### 11.4 同批必须改的测试与夹具

| 文件 | 原因 | 状态 |
| --- | --- | --- |
| `scripts/test-audit-regressions.mjs` | 直接构造 `wakeTimes` 占满窗口 | 已重写：R3 改 ambient 桶打空转 `pendingAmbient`，新增 R3b（direct 打空照常投递） |
| `scripts/test-token-economy.mjs` | 直接设置 `wakeTimes` 与 `maxWakePerMinute` | 已重写：用 `ambientBudgetCapacity`/`ambientRefillMs` |
| `scripts/test-quote-forward.mjs` | 用 `batchWindowMs: 60000` 制造窗口 | 已改为 `adaptiveDebounce: false` + `ambientMaxWaitMs: 60000` |
| `scripts/test-v2-initial-prompt.mjs` | 用 `behavior.v2.wake.batchWindowMs` | 已同步 |
| `scripts/test-session-proactive.mjs` | 曾扫描唤醒原因与 `WAKE_REASON_AXES` 的登记 | 已随准入轴删除退役；原因到档位的登记只剩本文 §5.1 |
| `scripts/audit-bridge-harness.mjs` | 需要注入新内核符号；引用解析需要一个能拖慢的 `get_msg` 桩 | 已按命名空间整包注入 `src/scheduling/`；`FakeBot.getMessage` 支持 `fetchDelay.get_msg` |
| `scripts/test-scheduling.mjs` | 内核与接线缺单测 | 已新增并登记进 `test-audit` |

---

## 12. 风险与边界

| 风险 | 处置 |
| --- | --- |
| N0 写成"结构调整但顺手改了行为" | 等价性门禁必须通过后才进 N1 |
| `ambient` 桶回填过慢导致活跃群长期只能搭车 | 搭车仍会看（A3），但需实测手感；回填速率是唯一可直接调的旋钮 |
| 溢出告知把 prompt 撑大 | 只给条数与 seq 范围，不给正文；正文仍受 `wakeMaxChars` 约束 |
| 堆积触达把"可以不回"变成"条条都回" | 它只是多一次「看一眼」的投递；`explicitAck` 仍是终态（A2） |
| 双桶让「热闹群」唤醒变多 | `ambient` 长期速率与基线对齐，只买突发 |

---

## 13. 维护约定

| 你改了什么 | 必须同步本文哪一节 |
| --- | --- |
| 新增/删除/改名参数键 | §6.2 参数表 + `platform.yml` 的 `behavior` 段（`src/session/behavior.mjs` 的 `DEFAULT_BEHAVIOR` 同批改） |
| 新增唤醒原因 | §5.1 档位（不再有准入轴登记） |
| 调整档位归属（某原因换档） | §5.1 |
| 新增沉默出口 | §7.1，并复核 A1–A4 |
| 新增调度原语 | §4，并补等价性回归用例 |
| 新增用户侧平台 | 无需改本文；只需写平台档案（`platform.yml` 的 `behavior` 段只写差异，`conversationTypes` 声明类型名） |
| 推进批次 | §10 状态 + `CHANGELOG.md` |

本文不写行号、不写函数签名细节：那些由实现与单测承载。
