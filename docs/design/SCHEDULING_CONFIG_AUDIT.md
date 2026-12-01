# 调度配置面复核：触发器去了哪、还差什么、从哪改

> 状态：📝 复核稿（2026-11-26）。定位是把 B1–B6 之后的**配置可见性**问题摊开：哪些行为还能配、在哪配、哪些确实丢了、控制台为什么只剩「节奏和表情包」。
> 目标态与机制契约以 [SCHEDULING_SPEC.md](../spec/SCHEDULING_SPEC.md) 为准；分批实施与偏差记录在 [SCHEDULING_TASKS.md](./SCHEDULING_TASKS.md)。本文只描述差距与整改，不含代码。

## 1. 一句话结论

触发器**没有删**，它们从 `behavior.wake`（13 个布尔/概率）搬到了 `scheduling.trigger.events`（14 个字段），运行时确实在读；问题是**这个新位置没有任何控制台入口**——`scheduling` 段只能手改 `platform.yml`，而平台页的「机制与风格」面板由 `behavior` 段的 `FIELD_TYPES` 自动生成，删掉 `wake` 组之后自然只剩 `pacing/delivery/sticker/deferred`。

所以用户的观感（「只有节奏和表情包」）是准确的，但归因不是「功能被砍」，而是「能力搬到了没有 UI 的地方」。真正被简化掉的是另一批东西，见 §4。

## 2. 配置现在分四处

| 位置 | 内容 | 入口 |
| --- | --- | --- |
| `profiles/platforms/<id>/platform.yml` → `scheduling` | 全部调度语义：触发面、合批、在场、预算、冷场、沉默、引导、投递、回合上限（41 项） | ❌ 只能改文件 |
| `profiles/platforms/<id>/platform.yml` → `behavior` | 会话级默认行为：`pacing`(5) / `delivery`(5) / `sticker`(9) / `deferred`(3) + `prompt` | ✅ 平台页「机制与风格」，表单由后端 spec 自动生成 |
| `config.json` → `socialV2.context` | 唤醒时注入多少消息（5 项） | ✅ 全局配置 →「消息注入」 |
| 会话档案（`state/sessions/...`） | 逐字段覆盖 `behavior`；`wakeConfig`（睡眠租约） | ⚠️ 部分：会话弹窗能改睡眠模式与配额，`behavior` 覆盖只能走 API/文件 |

补充：`GET /api/scheduling/state` 只读返回 `{ platform, preset, config, problems, effective }`，**没有对应的写端点**。

## 3. 现有 46 项调度配置（`src/scheduling/config.mjs`）

| 组 | 键 | social-v1 | social-v2（默认） |
| --- | --- | --- | --- |
| 触发 | `trigger.mode` | `everyMessage` | `mention+batch` |
| 触发 | `trigger.events.private` | true | true |
| 触发 | `trigger.events.atMention` | true | true |
| 触发 | `trigger.events.quote` | true | true |
| 触发 | `trigger.events.nameMention` | false | true |
| 触发 | `trigger.events.question` | false | true |
| 触发 | `trigger.events.keyword` | true | true |
| 触发 | `trigger.events.poke` | false | true |
| 触发 | `trigger.events.anyMessage` | true | false |
| 触发 | `trigger.events.backlog` | false | true |
| 触发 | `trigger.events.silenceEnded` | false | true |
| 触发 | `trigger.events.idle` | false | false |
| 触发 | `trigger.events.probability` | 0.1 | 0 |
| 触发 | `trigger.events.speakerIds` | `[]` | `[]` |
| 触发 | `trigger.events.keywords` | `['机器人','小助手','ai','bot']` | 同左 |
| 睡眠租约 | `wake.infinite` | true | true |
| 睡眠租约 | `wake.sleepMs` | 300000–7200000 | 300000–7200000 |
| 睡眠租约 | `wake.noActionLimit` | 3 | 3 |
| 合批 | `batch.quietMs` / `batch.maxWaitMs` | 0 / 15000 | 4000 / 8000 |
| 在场 | `presence.runMs` / `checkMs` / `maxExchanges` / `waitMs` / `observeMs` | 15–30min / 10–30s / 12 / 0 / 0 | 30min / 30s / 12 / 45s / 300s |
| 在场 | `presence.waitMs` | 0 | 45000 |
| 在场 | `presence.observeMs` | 0 | 300000 |
| 预算 | `budget.wakesPerHour.{idle,warm,hot}` | 0/0/0 | 4/8/12 |
| 冷场 | `spin.{afterMs,probability,cooldownMs}` | 6min / 0.25 / 30min | 30min / 0.2 / 90min |
| 沉默 | `pacing.skipProbability` / `pacing.cooldownMs` | 0.15 / 0 | 0 / 0 |
| 引导 | `steer.{gapMs,graceMs,maxPerTurn}` | 800 / 60000 / 0 | 800 / 60000 / 3 |
| 引导 | `interrupt.mode` | `off` | `steer` |
| 投递 | `delivery.mode` | `forward` | `tool` |
| 投递 | `delivery.allowQuote` / `noQuoteInPrivate` | false / true | true / true |
| 投递 | `delivery.gapMs` | `{1000,3000}` | `{800,6000}` |
| 投递 | `delivery.maxMessageChars` | 500 | 500 |
| 投递 | `delivery.mergeHalves` | false | false |
| 回合 | `turn.maxMs` | 60000 | 600000 |

查看当前生效值：`GET /api/scheduling/state`（返回解析后的 `config` 与翻译后的 `effective`，`problems` 列出被夹取的越界项）；预设定义在 `src/scheduling/config.mjs` 的 `SCHEDULING_PRESET_VALUES`。

## 4. 旧键 → 现在的位置

### 4.1 搬走但能力没丢

| 旧键（`behavior.wake.*`，13 个） | 新键 |
| --- | --- |
| `private` | `trigger.events.private` |
| `at` | `trigger.events.atMention` |
| `quote` | `trigger.events.quote` |
| `name` | `trigger.events.nameMention` |
| `question` | `trigger.events.question` |
| `keyword`（布尔） | `trigger.events.keyword` |
| `keyword`（关键词表） | `trigger.events.keywords` |
| `speakerIds` | `trigger.events.speakerIds` |
| `poke` | `trigger.events.poke` |
| `anyMessage` | `trigger.events.anyMessage` |
| `backlog` | `trigger.events.backlog` |
| `silenceEnded` | `trigger.events.silenceEnded` |
| `idle` | `trigger.events.idle` |
| `probability` | `trigger.events.probability` |

### 4.2 换了形态

| 旧键 | 新键 | 语义变化 |
| --- | --- | --- |
| `behavior.suppress.skipProbability` | `pacing.skipProbability` | 不变 |
| `behavior.suppress.cooldownMs` | `pacing.cooldownMs` | 不变 |
| `behavior.send.allowQuote`（布尔） | `delivery.allowQuote` + `noQuoteInPrivate` | 拆成两个开关：是否允许引用；私聊是否也带（默认不） |
| `behavior.send.gapBaseMs` / `gapPerCharMs` / `maxGapMs` / `burstIntervalMs` | `delivery.gapMs {min,max}` | 由「基数 + 每字增量」改为区间 + 字数权重 + 随机 |
| `behavior.send.maxMessageChars` | `delivery.maxMessageChars` | 不变 |
| `socialV2.wake.sleepMinMs` / `sleepMaxMs` / `recommendedSleepMinMs` / `recommendedSleepMaxMs` | `wake.sleepMs {min,max}` | 「推荐值」概念取消，只剩上下限 |
| `socialV2.wake.batchWindowMs`（8000） | `batch.{quietMs,maxWaitMs}` | 拆成两个边界 |
| `socialV2.wake.maxWakePerMinute` / `maxWakePerHour` | `budget.wakesPerHour.{idle,warm,hot}` | 改为按热度三档 |
| `socialV2.wake.preSleepWaitMs`（300000） | `presence.observeMs` | 由「回合内阻塞等待」改为「注入式观察窗」，不再占住回合 |
| `socialV2.proactive.*` | `spin.{afterMs,probability,cooldownMs}` | 冷场主动开口，语义收敛为一条 |
| `socialV2.context.*` | `config.json` → `socialV2.context` + 全局「消息注入」页 | 不变（5 项有 UI，`recentLimit`/`unreadLimit` 未暴露） |

### 4.3 真删了、没有对应物

| 旧键 | 原默认 | 影响 | 建议 |
| --- | --- | --- | --- |
| `behavior.send.burstEnabled` / `burstMaxMessages` / `burstIntervalMs` | true / 8 / 1000–3000 | 连发条数与间隔只剩 `delivery.gapMs`，没有「一次最多几条」 | 加回 `delivery.burst.*` |
| `behavior.send.longGapProbability` / `longGapMinMs` / `longGapMaxMs` | 0.2 / 5000 / 10000 | 失去「偶尔故意隔久一点」的手感 | 加回 `delivery.longGap.*` |
| `behavior.suppress.idleSkipProbability` | 1（内核兜底 0） | 「冷场时看过不说话」与「主动开口」是两个方向，现在只剩后者（`spin.probability`） | 加回 `pacing.idleSkipProbability` |
| v1 `social.mustReplyKeywords`（14 个） | deepseek / 小鲸鱼 / … | 点名必回不再有硬名单，只能靠 @ 或准入 | 加回 `trigger.forceReply.keywords` |
| v1 `social.activeDuration*` / `activeCheck*` / `idleRetryWaitMs` | 900–1800s / 10–30s / 120s | v1 的「活跃期到点退场」状态机整体不存在，`social-v1` 只是参数近似 | 不加回（机制已由状态机取代），需要在文档里写明近似关系 |
| v2 `socialV2.wake.recommended*`（触发面/概率/关键词） | 见原 bridge `:801-923` | 触发面改为平台级后没有「按会话推荐」 | 不加回，若要 per-session 见 §6.C5 |
| v2 `socialV2.wait.defaultQuietMs` / `minQuietAfterNewMs` | 8000 / 10000 | 「等消息」的静默判定被 `presence.waitMs` 上限取代 | P1 可选：`presence.quietMs` |
| v2 `socialV2.wake.maxWakeConfigReminders` | 2 | 模型忘了排下一次醒来时的催收 | 不加回（由 `finished` 与预算兜底） |
| **`qq_set_wake_config` 工具** | 存在 | 模型可给单个会话改「听什么」；nexus 里整个工具不存在，只剩 `turn_finish(deferred)` 排时间 | 若需要，见 §6.C5 的会话级覆盖 |

## 5. 控制台表单是自动的还是写死的

- **行为面板：自动生成**。前端 `public/console/pages/platforms/behavior-panel.js` 从 `GET /api/platforms/<id>/behavior` 取 spec，后端 spec 来自 `behaviorFieldSpecs()`（`src/bridge.js:7273`），字段定义在 `src/session/behavior.mjs` 的 `FIELD_TYPES`/`FIELD_LABELS`。删掉 `wake`/`send`/`suppress` 三组后，表单自然只剩四组——这是「只剩节奏和表情包」的直接原因。
- **调度段：没有面板**。`scheduling` 只在 `platform.yml` 手写；会话详情里的 `triggerSummary` 是只读摘要；`/api/scheduling/state` 只读。
- **消息注入：单独页面**。全局配置 →「拓展功能」→「消息注入」，5 个字段写 `POST /api/config/message-inject`，上下界在 `WAKE_INJECT_BOUNDS`（`src/bridge.js:2021-2028`）。
- **会话弹窗**：睡眠模式下拉、准入名单、配额、`triggerSummary`（只读）。

结论：表单机制本身是好的（一份 schema 生成前端），缺的是**给 `scheduling` 也接上这套机制**。

## 6. 整改清单

### C1 调度面板（P0）

- 后端：`schedulingFieldSpecs()`（`config.mjs` 已有雏形）按组输出标题、说明、类型、范围、当前值；新增 `GET/POST /api/platforms/<id>/scheduling`，写入走同一条 `resolveSchedulingConfig` 严格校验（未知键报错、越界夹取并返回 `problems`）。
- 前端：平台详情页新增「调度」面板，复用 `behavior-panel.js` 的渲染与开关绑定，不新写组件。
- 验收：`node scripts/test-platform-scheduling-api.mjs`（新增）覆盖读、写、未知键、越界、preset 切换；`test-console` 增加一条面板冒烟。
- 影响：`src/bridge.js`（两个端点）、`src/scheduling/config.mjs`（specs）、`public/console/pages/platforms/*`、`scripts/*`。

### C2 触发面可编辑（P0，随 C1 一起）

- `trigger.events.*` 14 项全部出现在面板里，`keywords` 与 `speakerIds` 用多行文本/列表控件。
- 验收：改 `trigger.events.backlog=false` 后，`/api/scheduling/state` 的 `config` 立即反映；`scheduling.jsonl` 不再出现 `backlog` 唤醒。

### C3 加回手感项（P0/P1）

| 新键 | 类型 | 默认（两档） | 落点 |
| --- | --- | --- | --- |
| `delivery.burst.enabled` | boolean | false | `outbox.planOutboundMessages` 的一次发送条数上限 |
| `delivery.burst.maxMessages` | count 1–20 | 8 | 同上 |
| `delivery.burst.intervalMs` | range | `{1000,3000}` | 同一次发送内相邻两条的间隔 |
| `delivery.longGap.probability` | probability | 0 | 相邻条之间插入长间隔的概率 |
| `delivery.longGap.ms` | range | `{5000,10000}` | 长间隔区间 |
| `pacing.idleSkipProbability` | probability | v1 0.15 / v2 1 | 冷场时「看过不说」的概率，独立于 `spin.probability` |
| `trigger.forceReply.keywords` | stringArray | `[]` | 命中即开回合，不参与概率与预算 |

- 默认取「与现状等值」：`burst.enabled=false`、`longGap.probability=0`、`idleSkip` 维持现有冷场行为、`forceReply` 空表。加回字段不等于改行为。
- 验收：`test-outbox.mjs` 补 burst/longGap 用例；`test-pace.mjs` 补 idleSkip 与 spin 的正交性；`test-scheduling-config.mjs` 补字段校验。

### C4 潜水 / 活跃（P1）

- 现状：`mode=active` → `infinite:true, sleepUntil:null`；`mode=diving` → 保留 `infinite`。两者唯一差别是「是否取消模型自己设的有限睡眠」，**不再控制听什么**。
- 建议二选一：
  - A（推荐）：下拉改名为「睡眠租约」两个选项——「跟随模型（默认）」/「取消定时醒来」，说明文案写清「只管会不会按时间醒，不管听什么」。
  - B：删掉下拉，只保留只读摘要；睡眠租约由模型 `deferred` 与 `wake.sleepMs` 决定。
- 验收：`test-console.mjs` 的详情断言随文案更新；`test-scheduling-engine` 已有睡眠租约用例覆盖行为。

### C5 会话级覆盖（P1，需要方向决策）

先分清三层，别把它们混成一件：

| 层 | 管什么 | 粒度 | 现在怎么改 |
| --- | --- | --- | --- |
| 准入 `passive` / `proactive` | 允不允许在这个会话说话 / 允不允许主动开口 | 会话级、二值 | ✅ 控制台准入名单 |
| 触发面 `trigger.events.*` | 哪些事件算「叫我」（@ / 引用 / 关键词 / 积压 / 沉默 / 冷场 / 概率） | 平台级、逐项 | ❌ 只能改 `platform.yml`（C1 会补面板） |
| 会话级覆盖（本节） | 单个会话对触发面的白名单覆盖 | 会话级、逐项 | ❌ 不存在 |

- **「这个群别主动插话」现在就能做**：会话准入把 `proactive` 设为 deny、`passive` 保持 allow，`openTurn()`（`src/session/admission.mjs:176-182`）就只放行「有人直接点过你」（@ / 引用 / 关键词）的回合。这条链路是通的，不需要新功能。
- **准入做不到的**：「积压可以、冷场试探不要」这种逐项取舍——`proactive` 只有 allow/deny 两档，deny 会把 backlog、silenceEnded、idle、冷场试探一起关掉。
- **因此本节的覆盖只补这一档缺口**：会话档案新增 `scheduling.overrides.trigger.events`，白名单键才可覆盖，解析顺序「平台预设 → 平台覆盖 → 会话覆盖」，仍走同一 schema 与严格校验。
- 代价：配置面从「平台级」变成「平台级 + 会话级」，需要额外的合并、校验、回放与文档口径；**建议等真实群出现「要 A 不要 B」的具体案例再做**，先用准入的 `proactive=deny` 覆盖大多数需求。

### C6 全局注入补两项（P1，可选）

- `recentLimit`（100）与 `unreadLimit`（30）目前只在代码默认值里，控制台不可改。
- 若加，放进「消息注入」页，保持 `WAKE_INJECT_BOUNDS` 一处校验。

## 7. 待决策点

1. C3 的字段命名与分组是否采用上表（`delivery.burst.*` / `delivery.longGap.*` / `pacing.idleSkipProbability` / `trigger.forceReply.keywords`）。
2. C4 选 A（改名）还是 B（删除下拉）。
3. C5 是否要做会话级覆盖；做的话，白名单只放触发面，还是也放投递开关。（现阶段可用准入 `proactive=deny` 替代，不做也不影响「别主动插话」）
4. C1 的写入端点是否要支持「恢复预设默认」（清空某键回落到 preset）。

## 8. 不在本文范围

- 真实群 24h 观测（在场覆盖率、连续参与率、引用比例、`queueMs` p90）与「60s 工具中 steer 能否送达」实验——需要线上群，已记在 [SCHEDULING_TASKS.md](./SCHEDULING_TASKS.md) 的待办里。
- `social-v1` 只是对一代参数的近似，不承诺复刻一代状态机（活跃期/退场话）；这条要写进 §4.3 的说明，避免被当成回归。
