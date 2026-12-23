# 调度体验差距与改造说明

> 面向：产品、运营、日常使用。代码级清单见同目录 `scheduling-review-2026-12-10.md`（439 行），本文只回答三件事：**界面上的每一项到底让用户感觉到什么**、**和 main 差在哪**、**先改哪几个**。
>
> 一句话结论：nexus 的调度器已经具备了「像人一样等」的全部零件——在场窗口、观察窗、稍后再说、冷场试探——但**没有一条真正被用起来**。现在的实际体验是「8 秒合批 + 5 分钟定时回来」，而 main 的体验是「它自己在等你说完」。要对齐体感，不是把阻塞式等待塞回回合里，而是让调度器替它等；这恰好是 nexus 比 main 先进的地方。
>
> **2026-12-10 已拍板**：攒批 4s→8s 接受；主动冒泡改 25 分钟 + 概率 0.3 接受；提示词改运行时两份（`turn.md`、`presence.mjs`）并同步 `docs/_internal/prompts/` 快照——该目录是本地快照、被 `.gitignore` 排除、代码 0 引用，不是运行时源（详见 §10）。

---

## 0. 先看三组数（都是本机真实日志）

| 数据 | 数值 | 说明 |
|---|---|---|
| 近 16 天回合（`state/turn-log.jsonl`） | 4939 回合 | via=presence 的回合 **0 个** |
| 其中终态 | replied 2814 / silent 1990 / deferred 67 / failed+timeout 64 | 「稍后再说」只占 1.4% |
| 近 9 小时在场采样（`state/presence.jsonl`） | 21094 条 | observing 165 + busy 56 ≈ **在场率 1%** |
| 唤醒理由 top2 | continuity 1974、backlog 1079 | 都是「定时回来看」，不是「它想说话」 |

`presence` 工具从上线到现在**一次都没被调用过**（`state/scheduling.jsonl` 里 `presence_open/armed/close` 全为 0 命中）。这意味着设计文档里写的「在场窗口」在实际聊天里不存在。

---

## 1. 两个系统的心智模型完全不同

| | main（qq-bridge-main） | nexus（qq-bridge-nexus） |
|---|---|---|
| 谁决定「再等等」 | 模型在回合内调 `qq_wait_for_messages` 同步阻塞 | 调度器持一个窗口/租约，模型回合正常结束 |
| 代价 | 回合被占住，最长 10 分钟；期间新消息只能暂存 | 回合不占，窗口到期自动唤醒 |
| 代价的另一面 | 容易「阻塞消息」（main 的已知缺陷） | 窗口不阻塞，但**没人开窗**，于是退化成定时器 |
| 模型看到的提示 | 提示词明确教「首答前 quietMs=10000 / 等下文 60–120s / 睡前 300000ms」 | 提示词只有一句 `{{act.presence}}`，**没有教任何参数** |

所以「nexus 像不像 main」不取决于两套机制是否同名，而取决于 **nexus 有没有把 main 里那四个等待场景翻译成窗口参数**。目前答案是没有。

---

## 2. 现在用户实际看到的样子（六个场景）

**A. 群里有人 @ 它**
- main：先等 10 秒确认对方说完（`purpose=reply, quietMs=10000`），再开口；如果对方还在补字，静默重算。
- nexus：攒批窗最长 8 秒（`batch.quietMs=8000`，已对齐 main 的 `batchWindowMs=8000`），窗一到就开回合，不额外等「对方说完」。

**B. 对方说「你知道…」明显没说完**
- main：`wait(messages, 60–120s)`，等下文。
- nexus：没有这个动作。它只能发完这句就退场，等 `continuity`（1974 次/16 天）下次定时回来看。中间那段对话它没看见。

**C. 它刚回了一句，对方可能在追问**
- main：`wait(messages)` 默认 30 秒、最长 10 分钟。
- nexus：预设里有 300 秒观察窗（`presence.observeMs=300000`），但**要模型先开窗**；没开窗就退场，靠定时器回来。

**D. 它想收尾睡觉**
- main：强制 `wait(timeoutMs=300000)` 观察 5 分钟，除非对方说了「晚安/拜拜」。
- nexus：`turn_finish(silent)` 时如果有 observe 窗且没满足，会被 403 拦一次（`presence_observe_pending`），但**没有窗就直接过**。所谓「沉睡前观察」在无窗时形同虚设。

**E. 它说了「我先潜了，明早见」**
- main：`wakeConfig` 是模型自己的唤醒条件，写进去就按它执行。
- nexus：`sleepUntil` 只被用来**安排一次「睡醒」唤醒**（`bridge.js:15845-15854`）；冷场试探和主动开话题走 `scheduleWakeV2('proactive')`，代码路径上**没有任何一处检查 `wakeConfig`**（2026-12-10 逐行复核：`bridge.js:12500-15850` 区间 41 处 `wakeConfig` 引用全是租约读写、展示、恢复定时器；`bridge.js:15280` 注释明写「睡眠租约不再参与」唤醒来由）。更彻底的是：任何一次成功投递都会把 `sleepUntil` 清空（`bridge.js:15535-15540`），所以潜水连「到点才醒」都保不住。也就是说：潜水只保证「到点会醒」，不保证「到点之前不被叫醒」。

**F. 群里冷场十分钟**
- main：30–90 分钟抽一次，概率 0.3，还有「刚说过话×0.5、深夜×0.3」等修饰。
- nexus（2026-12-10 晚已对齐）：安静 15 分钟后开始判定，判定间隔 30–90 分钟随机，`probability=0.3` 只掷**一次**骰。和 main 的差别只剩四个概率修饰因子（刚说过话×0.5、深夜×0.3、自己刷屏×0.3、pendingThoughts×1.4）没有移植。

---

## 3. 逐机制对照

| 机制 | main 的值 | nexus 界面上的项 | nexus 现状 | 差距对体感的影响 |
|---|---|---|---|---|
| 合批窗口 | 8 秒（`batchWindowMs`） | 攒批静默窗 / 攒批最长等待 | 4s / 8s | 回得更急，少了「等你说完」的余地 |
| 首答前静默 | 10 秒（reply 窗） | 回复前的短静默（`presence.quietMs`） | 10s，但只在**已有窗口**时生效 | 无窗 = 不生效 |
| 等下文 | 60–120 秒 | 说完话后的观察窗（`observeMs`） | 300s，但要模型开窗 | 无窗 = 直接退场 |
| 回复后观察 | 30s–10min | 同上 | 同上 | 同上 |
| 睡前观察 | 5 分钟强制 | 同上 + 403 闸门 | 无窗时闸门不触发 | 「沉睡前观察」不存在 |
| 稍后再说 | —（main 没有） | 允许「稍后再说」+ 单回合上限 | 有，但下限被钉在 **5 分钟** | 想 1 分钟后回来看 → 实际 5 分钟 |
| 潜水 | wakeConfig 自管 | 睡眠租约 | 只安排「睡醒」；唤醒路径 0 处检查它，投递还会清掉 `sleepUntil` | 说了晚安仍会被冷场试探叫醒 |
| 主动冒泡 | 30–90min，p=0.3，带修饰 | 安静多久后可主动开话题 / 概率 / 冷却 | 15min 起判，30–90min，p=0.3（单次掷骰） | 频率已对齐；修饰因子未移植 |
| 分条 | 1–3s，1/5 概率 5–10s | 分条间隔 / 长间隔概率 | 800–6000ms，长间隔概率无消费者 | 停顿感弱，更像「一口气倒完」 |
| 忙时 | 挂起 20 条，回合结束补发；15 分钟租约（缺陷） | — | queue+piggyback，20 秒租约，abort | nexus 明显更好，**不要照搬 main 的 15 分钟租约** |

---

## 4. 五个根因（按影响排序）

1. **在场窗口没人教**（影响最大）。`presence` 工具的存在、参数、使用时机，提示词里一个字都没有。模型不知道可以「声明在场」，于是永远走 `turn_finish(silent)` → 退场 → 定时器回来。
2. **潜水设置不拦主动唤醒**。`wakeConfig` 只影响睡眠定时器，不影响冷场试探/主动开话题；`bridge.js` 唤醒区间的 41 处引用没有一处是闸门，且投递成功会清空 `sleepUntil`。用户视角就是「说晚安没用」。
3. **deferred 地板 5 分钟**。「稍后再说」的表达力被压成一个固定节拍（日志里能看到 305–310 秒一次的连续回落）。
4. **主动冒泡概率曾不读**（已修）。修复前 `spin.proactive.probability` 是死配置，而且冷场计时器与节奏判定各掷一次骰（0.3²≈0.09，期望约 16.7 小时才开口一次）；现在只掷一次、判定间隔 30–90 分钟。
5. **分条/长间隔参数漂移**。`delivery.longGapProbability`、`delivery.maxMessagesPerReply` 没有消费者；`gapMs` 的上限 6000 也和 main 的 10000 不一致。

---

## 5. 改造方案（按「用户能感知的效果」组织）

### 5.1 让「等」重新可用：教模型开在场窗口

只改提示词和工具说明，**不改调度逻辑**。把 main 的四个等待场景翻译成窗口参数：

| 场景 | 模型应做的事 | 参数 | 用户感知 |
|---|---|---|---|
| 被点名/被 @，想确认对方说完 | `presence(request, purpose=reply, quietMs=10000, windowMs=300000)` | 10s 静默重算 | 不再抢话 |
| 对方明显没说完（「你知道」「然后」） | `presence(request, purpose=observe, quietMs=10000, windowMs=120000)` 后 `turn_finish(silent)` | 2 分钟内有人接话就回来 | 接得上话 |
| 自己刚说完，等追问 | `presence(request, purpose=observe, windowMs=60000)`（睡前用 300000） | 1–5 分钟观察 | 不急着走 |
| 决定潜水 | `presence(request, purpose=observe, windowMs=300000)` + 睡眠租约 | 5 分钟观察窗 | 睡前真的「再听一会儿」 |

配套（2026-12-10 定稿）：

- `src/runtime/prompt-texts/turn.md` 第 10 行改成一句能落地的白话音：`想听就用 {{act.presence}}：reply 等对方说完，observe 退场前再听一段；回合照常收尾。`
- `src/actions/groups/presence.mjs` 的 request summary 改成：`申请在场（立刻返回，不占住回合）：reply 等对方接话，observe 收尾前再听一段。`
- `docs/_internal/prompts/` 里三份快照（`platform-qq.yml`、`qq-chat-v2.persona.md`、`qq-chat-v2.agent.cordis.yml`）的「等、回与沉睡前观察」整段替换为 5 条（首答前 / 等下文 / 热闹时 / 回复后 / 收尾），并删掉 `qq_wait_for_messages`、`preSleepWaitRemainingMs`、`mark_read` 这些 nexus 里已不存在的调用。**注意**：该目录是本地快照（`.gitignore:61` 排除、`git log` 为空、代码 0 引用），不是运行时来源；同步它只是防止以后有人照着旧文本重新生成。

> 为什么这不会变成 main 的阻塞：窗口由调度器持有，模型照常 `turn_finish` 结束回合；到点由 `scheduleWakeV2` 叫醒。窗口到期前有人说话，`notifyInbound` 会把静默重算并照常投递。

### 5.2 让「稍后再说」可信

- `DEFERRED_MIN_MS = 30_000`（现在未定义，靠 `lease.min=300000` 短路才没炸）。
- 上限从 10 分钟放宽到与租约一致，并**与 `wake.sleepMs` 解耦**：`turn.deferred` 只管「本回合稍后」，`wake.sleepMs` 管「潜水租约」，现在两者共用 `lease.min/max`，改一个会牵动另一个。
- 效果：模型可以说「1 分钟后我回来看」，而不是被统一抬到 5 分钟。

### 5.3 让「潜水」真的安静

- 现状是 **0 个闸门**，不是「闸门写错了」：`bridge.js` 唤醒区间 41 处 `wakeConfig` 全是租约读写，`deliver` 还会把 `sleepUntil` 清空（`15535-15540`）。所以闸门只能加在**排期入口**，不能指望投递侧。
- `spin` 两阶段（idle/proactive）在 `scheduleWakeV2` 之前检查 `st.wakeConfig`：`infinite=true` 或 `sleepUntil > now` 时**不排**主动唤醒；消息触发的 direct/atMention 不受影响（和 main 一致：被点名仍会醒）。
- `openTurn` 侧加同样的判断做兜底（防止已排队的唤醒在设置潜水后仍开回合）。
- 效果：说了「晚安」之后，群里没人叫它就真的不会自己冒出来。

### 5.4 冒泡与分条对齐 main

- `spin.proactive.probability` 真正参与决策：判定只掷一次（`paceVerdict`），未命中由冷场计时器按抖动间隔重排。
- `afterMs` 保持 900000（安静 15 分钟起判），`cooldownMs` 均值 3600000、实际 30–90 分钟随机；main 的四个概率修饰因子（刚说过话、深夜、自己刷屏、pendingThoughts）暂未移植。
- 分条：`delivery.gapMs` 收到 1000–3000，`longGapProbability=0.2` 接上（1/5 概率 5–10 秒），`maxMessagesPerReply=8` 接到实际发送循环。

### 5.5 可观测

- 补 `presence_wake` 台账事件（规格 `PRESENCE_WINDOW_SPEC.md` §9 已承诺，实现里只有 `presence_armed`）。
- `scheduling.jsonl` 的 open 事件补 `window: {purpose, quietMs, windowMs}`，这样「这次为什么等/为什么急」可归因。

---

## 6. 界面项 ↔ 代码键 ↔ 建议值（按控制台顺序）

| 分组 | 界面项 | 代码键 | 现在 | 建议 | 改完的体感 |
|---|---|---|---|---|---|
| 触发面 | 任何消息都算 | `trigger.events.anyMessage` | 二代 false | 不动 | 二代只在被叫到时醒 |
| 攒批 | 攒批静默窗 | `batch.quietMs` | 8000 | 8000（已对齐） | 回得没那么急 |
| 攒批 | 攒批最长等待 | `batch.maxWaitMs` | 8000 | 8000 | 不动 |
| 在场 | 在场时长 | `presence.runMs` | 30min | 不动 | — |
| 在场 | 说完话后的观察窗 | `presence.observeMs` | 300s | 300s（睡前/默认），模型可按场景传 60–120s | 回复后真的再听一会儿 |
| 在场 | 回复前的短静默 | `presence.quietMs` | 10s | 10s | 不抢话 |
| 在场 | 在场窗口上限 | `presence.requestMs` | 300000（5 分钟；工具硬上限 1h） | 不动 | — |
| 额度 | 唤醒每小时 | `budget.wakesPerHour` | 12 | 12 | 与 main 一致 |
| 冷场 | 安静多久后可试探 | `spin.idle.afterMs` | 二代 0（关） | 0 | 二代不试探 |
| 冷场 | 试探概率 | `spin.idle.probability` | 0.25（一代） | 接上（现在是死键，全仓 0 读者） | 一代不再「到点必探」 |
| 冷场 | 最多追加几次 | `spin.idle.maxProbes` | 1 | 1 | 不动 |
| 节奏 | 安静多久后可主动开话题 | `spin.proactive.afterMs` | 15min | 保持 15min | 对齐 main 的起判阈值 |
| 节奏 | 开话题概率 | `spin.proactive.probability` | 0.3（已接上） | 保持 0.3 | 单次掷骰，不再平方 |
| 节奏 | 开话题判定间隔 | `spin.proactive.cooldownMs` | 90min | 60min 均值（实际 30–90） | 对齐 main 的判定区间 |
| 节奏 | 回复前等待 | `pacing.replyDelayMs` | 1.2–3s | 不动 | 打字感已有 |
| 中途插入 | 消息中途插入上限 | `steer.maxPerTurn` | 3 | 3（删死参数 `graceMs`） | 它跑回合时最多被打断 3 次，之后排队 |
| 发送 | 分条间隔 | `delivery.gapMs` | 800–6000 | 1000–3000（长间隔另算） | 更像一条条打出来 |
| 发送 | 长间隔概率 | `delivery.longGapProbability` | 0.2（未读） | 接上，5–10s | 有停顿 |
| 发送 | 一次最多几条 | `delivery.maxMessagesPerReply` | 8（未读） | 接上 | 不会一口气倒 12 条 |
| 回合 | 允许「稍后再说」 | `turn.deferred.enabled` | 开 | 保持 | — |
| 回合 | 单回合上限 | `turn.maxMs` | 10min | 不动 | — |

> 「未读/死键」指代码里没有消费者，改界面不会改变行为——这正是「配置项看起来很多，改完没感觉」的原因。

---

## 7. 分批上线（每批可独立回滚）

| 批次 | 内容 | 为什么先做 | 验收指标 | 风险 |
|---|---|---|---|---|
| **P0** | 5.1 提示词（运行时两份 + 快照三份）+ 工具说明；5.2 deferred 上下限；5.5 补 `presence_wake`；`steer` 文案改名（`插话`→`中途插入`、`单回合最多插几次`→`消息中途插入上限`） | 不加逻辑、不改行为，只让已有能力可见；立刻拿到 main 的四个等待场景 | `via=presence` 回合 >0；deferred 中位 30s–5min；无 500 | 模型可能滥用窗口 → 用 `requestMs`/续期上限 2 次兜底 |
| **P1** | 5.3 潜水闸门；5.4 概率接上 | 修「说晚安没用」和「到点必冒泡」两个最伤信任的行为 | 潜水期内 proactive 唤醒 = 0；proactive 触发率降到 main 量级 | 闸门写错会永久静音 → 保留消息触发路径 + 单测 |
| **P2** | 5.4 分条对齐；死键清理（`longGapProbability`/`maxMessagesPerReply`/`interrupt`/`shouldInjectAmbient`） | 体感细节；顺手去掉「界面有、代码无」的假旋钮 | 分条间隔分布接近 1–3s + 20% 长间隔 | 低 |

---

## 8. 明确不做的事

- **不把 `qq_wait_for_messages` 加回来**。main 的阻塞等待是它「容易阻塞消息」的根因（改造前 7 天 1557 次、累计 2257 分钟阻塞）。nexus 的窗口就是它的非阻塞替代。
- **不照搬 main 的 15 分钟忙租约**。nexus 的 20 秒租约 + `stale_busy` abort 更健康；只需关注 `stale_busy` 94 次/天的成本，而不是加长租约。
- **不为了「合规」重写调度器**。现有单定时器 + 状态机是正确的骨架，问题集中在「没被使用的旋钮」和「没接上的闸门」。

---

## 9. 已拍板（2026-12-10）

| # | 事项 | 决定 | 依据 |
|---|---|---|---|
| 1 | 合批窗口 | `batch.quietMs` 4000 → 8000，`maxWaitMs` 保持 8000 | 对齐 main 的 `batchWindowMs=8000`；接受首答慢 4 秒 |
| 2 | 主动冒泡 | `afterMs` 保持 900000；`probability` 接上 0.3 且只掷一次（删掉调度器里的重复掷骰）；`cooldownMs` 5400000 → 3600000 均值，实际 0.5–1.5 倍随机 | 对齐 main 的 15 分钟起判、30–90 分钟判定、p=0.3；用户 2026-12-10 明确「实际频率应当和 main 的一致」 |
| 3 | 提示词 | 改 `turn.md` + `presence.mjs`（运行时真源），同步 `docs/_internal/prompts/` 四份本地快照（3 份整段 + `agent-chat.agent.cordis.yml` 的 allow 名单） | 快照不入库、代码 0 引用；同步只为防止旧文本被再次抄用 |
| 4 | 界面命名 | 分组「插话」→「中途插入」；字段「单回合最多插几次」→「消息中途插入上限」；提示「它正在跑回合时，新消息最多插进去几条；超出就等回合结束。」 | 「插话」会被读成主动插话，实际是被动接收；详见 §6 |
| 5 | `steer` 死参数 | 删除 `steer.graceMs`（`steer.mjs:31-32` 要求 `turn.endsAt>0`，`bridge.js` 从不传）；`maxPerTurn=3` 保留 | main 全文 0 处 `steer`/`maxPerTurn`，该限制是 nexus 独有且合理 |
| 6 | 快照里其它失效调用 | `qq_mark_read` → `qq_inbox_snapshot`；`agent-chat.agent.cordis.yml:40` 的 `qq_wait_for_messages` → `qq_presence` | 这些工具在 nexus 里不存在，留着会误导 |

---

## 10. 复核记录（2026-12-10）

| 断言 | 复核方式 | 结果 |
|---|---|---|
| `presence` 从未被调用 | `state/scheduling.jsonl` 搜 `presence_open/armed/close` | **0** 命中 |
| `via=presence` 回合为 0 | `state/turn-log.jsonl` 搜 `"via":"presence"` | **0**；`terminal=deferred` 67 |
| 在场率约 1% | `state/presence.jsonl` 21094 条采样 | idle 19986 / suspended 706 / delaying 181 / observing 165 / busy 56（在场 = 221 ≈ 1.0%） |
| 主动概率曾是死键 | 排除 `config.mjs` 后全仓搜 `spin.proactive.probability` | 修复前 **0** 读者；2026-12-10 晚已由 `paceVerdict` 读取 |
| `DEFERRED_MIN_MS` 未定义 | 全仓搜 `DEFERRED_MIN_MS` | 仅 1 处引用（`bridge.js:9317`），无定义 |
| 分条两个参数无消费者 | 全仓搜 `longGapProbability`、`maxMessagesPerReply` | 各 **0** 读者 |
| 潜水不拦主动唤醒 | `bridge.js:12500-15850` 逐行看 41 处 `wakeConfig` | 全是租约读写/展示/恢复定时器；`15280` 注释「睡眠租约不再参与」；`15535-15540` 投递清空 `sleepUntil` |
| 「在场窗口上限」的代码键 | 对照 `config.mjs` schema 与标签 | 是 `presence.requestMs`（不是 `windowMs`），默认 300000，工具硬上限 3600000 |
| 快照目录的时效性 | `.gitignore:61`、`git log`、`build-release.mjs:27`、全仓引用 | 本地快照：未提交、不进发布包、0 引用 |
| main 无「中途插入」限制 | `qq-bridge-main/src/bridge.js` 搜 `maxPerTurn` 与 `steer` | **0** 命中 |

**复核中修正的三处**：① 原文把「在场窗口上限」写成 `presence.windowMs`，实际是 `presence.requestMs`；② 原文一句「全文 `wakeConfig` 引用 12 处」不够准确，实际唤醒区间就有 41 处、且投递会清 `sleepUntil`，已改写为逐行结论；③ 「提示词种子」不是运行时源，已按快照定性。其余结论未变。

---

## 11. 积压消费：窗口滞后与时间感（2026-12-10 补）

### 11.1 现象（真实时间线）

`qq:group:100000006`，2026-12-10 19:32Z 起连续来消息。19:37:30 的 backlog 唤醒给的是 1216–1235（20 条上限，最旧优先），而「我奶奶很会做披萨饼」在 1240（19:37:24 到）；这一轮 19:38:17 就以 `readThroughSeq=1235` 收尾。19:42:30 再次唤醒，19:43:21 才回披萨那句——滞后 6 分钟，此时群里已经在说「妈妈抱抱我」。

### 11.2 与 main 的差异

| 维度 | main（reserved2） | nexus（改造前） |
|---|---|---|
| 内联条数 | `wakeMessageLimit` 12，可调 1–100 | 20，可调 0–100 |
| 窗口取向 | `slice(0, maxUnread)` 最旧优先 + `partial` 续读 | 同左，但没教续读位置 |
| 时间感 | `newestAgo` + 三档（<10 分钟实时 / <120 分钟降语气 / 超过当旧账不回） | **无** |
| 续读文案 | `afterSeq=readThroughSeq` 续读 + 收尾只确认处理过的水位 | 「先处理当前消息」，没有水位口径 |
| 缓冲上限 | `unreadLimit` 30 | 仅配置文件，UI 不可见；`wakeMessageLimit` 上限 100 大于缓冲 |

### 11.3 已落地（P1–P4）

- **P1 时间感**：快照带 `timeSense`——现在几点、最新一条多久以前、按 `staleChatMinutes` / `staleSilentMinutes` 三档给建议；超过沉默档加「旧账」警告。
- **P2 续读**：`partial` 文案改为「用 act.snapshot(since=readThroughSeq) 续读；先处理当前消息，收尾只确认处理过的 readThroughSeq」。
- **P3 窗口**：取**最新** `maxUnread` 条；更早的未读折成一行摘要随快照给出，保证水位继续推进。
- **P4 配置**：「消息注入」新增未读缓冲上限与两档时间感；保存时校验 `wakeMessageLimit ≤ unreadLimit`、`staleSilentMinutes ≥ staleChatMinutes`。
- `wakeMessageLimit` 默认保持 20（main 为 12）：nexus 没有 in-turn wait 兜底，条数多一点更稳。

### 11.4 验证

`test-message-inject` 3/3（新增两条跨字段校验）、`test-token-economy` 29/29（窗口取向改写的断言）、`test-inbox-snapshot` 5/5、`test-console-ui` 60/60。

---

## 附录：与代码层文档的对应

| 本文结论 | 代码层条目 |
|---|---|
| presence 0 使用 | `scheduling-review-2026-12-10.md` §3 S1 |
| deferred 地板 5 分钟 + 未定义常量 | §3 S2 |
| 潜水不拦主动唤醒 | §3 附录 S27（`bridge.js:15280`、`15535-15540`） |
| spin 概率不读 | §3 S21 |
| 分条长间隔无消费者 | §3 S25 附近 |
| `steer` 死参数 `graceMs` | §3 附录 S26 |
| 快照目录定性 | §3 附录 S28 |
| 合批/观察窗参数 | §5 附录配置表 |
