# 提示词注入分层（规则层复用 / 投递强度 / 可观测）

> **本文是「每轮唤醒提示词的固定成本」的唯一真源**：规则层的投递通道与强度、会话内复用判据、
> 分块上限与总量观测、批次与验收。
> 状态：**P0–P2 已落地**（0.3.1）——台账接管平台话术与行为提示词、`prompt.md` 三层分段、`admin（op=get_prompt）` 分段取用；P3（分块上限与可观测）待做。
> 批次与门禁证据见 §8 与 `docs/_internal/PROMPT_BUDGET_LEDGER.md`。
> 本文只写符号名与文件名、不写行号；改实现不必动本文，改**语义**必须同步 §3/§4/§7。

---

## 1 范围

### 1.1 覆盖

一次唤醒里「内容几乎不变、却被每轮重发」的那些块：

- 平台话术（`profiles/platforms/<id>/prompt.md`）
- 行为提示词（`profiles/platforms/<id>/behaviors/<id>.yml` 的 `prompt` 段）
- 这些块的会话内复用判据、失效条件、字符预算、省略记账与控制台可见性

### 1.2 不覆盖

| 不属于本文 | 归属 |
| --- | --- |
| 唤醒何时发生、合批与预算 | `MESSAGE_PACING.md` |
| 记忆怎么采、怎么召回 | `MEMORY_SUBSYSTEM.md` |
| 人格卡投递（`role-refresh.js`） | `PERSONA_PROVIDER.md` |
| 注入块注册表机制（slot / timing / profiles） | `INJECTION_PROFILE_CONFIG.md` §2、§7 |
| 工具面本身（8 组、`op` 词表） | `CAPABILITY_CONTRACT.md` |
| 计费口径与看板 | `guides/TOKEN_USAGE_CONSOLE.md` |

### 1.3 术语

| 术语 | 含义 |
| --- | --- |
| 规则层 | 平台话术 + 行为提示词的合称，是「怎么调工具、怎么说话」的静态正文 |
| 全量投递 `full` | 本轮把规则正文完整拼进唤醒提示 |
| 引用投递 `ref` | 本轮只给一行「和上次一样 + 取全文的路径」，约 40~60 字符 |
| 省略 `omit` | 本轮一个字符都不给（靠对端会话历史里已有的那份） |
| 规则指纹 `fp` | 规则正文字符串的 `sha256` 前 16 位，沿用 `src/prompt-blocks.js` 的 `blockFingerprint` |
| 上下文重建 | 新建/切换对端会话、`compact`、`/reset`、归档后重建 |
| 资产（asset） | 一个「内容不变就不必重发」的长文本单元，由 `createBlockTracker` 按名字记账。现有 `sticker` / `slang`，本文新增 `platform` / `behavior` |
| 投递通道（channel） | Agent 平台能力档声明的注入方式：`none` / `prefix` / `system` / `tool`。是**事实**，不是策略 |
| 投递强度（delivery） | 本文的决策结果：`full` / `ref` / `omit`。由通道 + `decide()` 共同决定（§4.2） |

---

## 2 改造前基线（2026-11-18 取证）

### 2.1 装配链

```
deliverPromptNow
  └─ buildWakePromptV2(key, reason, blockPlan)
       └─ corePromptBlocks.renderProfileSync('wake', wakePromptCtx(key, reason, blockPlan))
            ├─ core-platform-prompt  ← ctx.platformPrompt  = platformPromptTextFor(key)
            ├─ core-behavior-prompt  ← ctx.behaviorPrompt  = behaviorPromptFor(key)
            └─ 其余块（skills / sticker / situation / action / tail）
  └─ withSlangContext(...) 在整段前面再拼 context 档案（当前时间 + 黑话表）
```

两段规则都在 `wakePromptCtx()` 里**每轮现算**，字符数只取决于规则文件本身。

### 2.2 两段规则的实际体积

| 来源 | 字符 | 行数 | 每轮都发？ | 去重机制 |
| --- | --- | --- | --- | --- |
| `profiles/platforms/qq/prompt.md` | **6,370** | 67 | 是 | **无** |
| `behaviors/social-v2.yml` 的 `prompt` | **3,371** | 61 | 是 | **无** |
| 合计 | **9,741** | | | |

同一份 `prompt.md` 与 `prompt.default.md` 逐字一致，没有本地漂移。

`prompt.md` 内部分布（实测）：

| 段 | 字符 | 占比 |
| --- | --- | --- |
| 【QQ 工具协议】16 条 | 3,543 | 55.6% |
| 【QQ 场景规则】 | 1,008 | 15.8% |
| 【认人：只认 QQ 号】 | 548 | 8.6% |
| 【操作即动作，不是 API】 | 230 | 3.6% |
| 【模式切换只能由管理员确认】 | 203 | 3.2% |
| 【学习群友策略】 | 204 | 3.2% |
| 【发送与汇报禁令】 | 202 | 3.2% |
| 【群聊不是客服队列】 | 297 | 4.7% |
| 【不要当群管家/主持人】 | 127 | 2.0% |

行为提示词内部分布：`等、回与沉睡前观察` 1,330、`分条与节奏` 481、`反 AI 味` 373、`主动开话题` 307、`该说/不该说` 279、`保持主体性` 260、`漏看/迟到/离场` 183、`记忆卫生` 151。

### 2.3 改造前为什么每轮全量：三个开关都在默认值

| 开关 | 现状 | 后果 |
| --- | --- | --- |
| 能力档 `runtime.prompt` | `profiles/agent-platforms/dsh/capabilities/chat-v2.yml` **没有 `runtime` 段** → 取 `CAPABILITY_RUNTIME_DEFAULTS.prompt = 'none'` | `platformPromptTextFor()` 走「每轮返回全文」分支 |
| 行为提示词注入模式 | `config.json` **没有 `behaviorPrompt` 键** → `behaviorPromptInjection()` 回落 `'full'` | `core-behavior-prompt` 每轮整段 |
| 唤醒提示总预算 | `config.json` **没有 `limits.promptBlocks.total`** → `renderProfileSync` 收到 `maxTotalChars = 0` | 注册表注释原话：「总预算落地前不设栅栏」，任何块都不会因总量被裁 |

执行体一侧是支持 `prefix` 的：`profiles/agent-platforms/dsh/adapters/runtime.mjs` 声明
`RUNTIME_PROMPT = ['prefix', 'tool']`（没有 `system`，所以写 `system` 会被降级成 `prefix` 并记一次审计）。
也就是说**能力到位、只是没打开**。

### 2.4 账本实测

数据源 `state/token-usage.jsonl`（最近 60 个 turn，同一会话，deepseek-flash，空闲时段价）：

| 指标 | 中位数 | 均值 |
| --- | --- | --- |
| 每轮 step=1 的 `cacheMiss` | **7,982** token | — |
| 每轮累计 `cacheMiss` | 15,604 token | 19,862 token |
| 每轮累计 `cacheHit` | **664,576** token | 909,493 token |
| 每轮步数 | 5 | — |
| 每轮输出 | 1,185 token | 2,281 token |

按空闲时段价（cacheMiss 1 / cacheHit 0.02 / 输出 4 元每百万）折算：单轮约 **¥0.047**（均值口径；
中位数口径约 ¥0.034），60 轮合计约 **¥2.83**；成本里 `cacheHit` 占约 40%、`cacheMiss` 约 42%、输出约 18%。

### 2.5 四条结论

1. **首步新增 token 的约四分之三是这两段规则。** 9,741 字符按中文 0.6 token/字符折算 ≈ 5,800 token，
   对 step=1 的 7,982 占 ~73%（折算口径，不是分词器实测）。
2. **重复注入的代价不是 1×，而是被后续每一步重读。** 静态正文一旦留在会话历史里，就成为 `cacheHit` 基数的一部分：
   30 轮后同一段规则在上下文里有 30 份副本，账面约 17 万 token，每一步都要重读一遍。
   这解释了 `cacheHit` 中位数 66 万、单轮五步的现实。
3. **它会加速压缩，而压缩又要重投一次规则。** `agent-platform.yml` 的 `modelCatalog.compact.approxTokens = 800000`
   （窗口 100 万 × 80%）。规则副本把上下文更快推到阈值，`compactSession` 之后规则必须重投，形成「注入 → 膨胀 → 压缩 → 重投」。
4. **能省的只有「内容没变」的那部分。** 消息快照、状态、记忆、参与度每轮不同，必须照发；
   可省的是 9,741 字符里的绝大部分。
5. **量级校准（防止把收益说大）**：稳态（第 30 轮附近）规则层约占单轮成本 **40%** ——
   每轮新增 3,800 token 的 `cacheMiss`（≈17%）+ 历史里 30 份副本被逐步重读（≈23%，`cacheHit` 单价只有 1/50 但基数大）。
   P0+P1 后两项同时消失，预期单轮成本降 **30%~40%**，同时上下文长度减半、压缩来得更晚。

### 2.6 取证中顺带发现的两个缺陷

| 编号 | 缺陷 | 证据 | 影响 |
| --- | --- | --- | --- |
| **F1** | `profiles/platforms/qq/behaviors/.defaults/social-v2.yml` 残留旧工具名 `qq_wait_for_messages`（2 处），同文件另 2 处已改成 `read_messages（op=wait_for_messages）` | `grep qq_wait_for_messages` 命中 2 行；`.defaults` 是重置来源 | 「重置行为档案」会把旧工具名写回 live；`check-profiles` 只核「出厂副本与生效文件成对 + 字段白名单」，不核正文，门禁抓不到 |
| **F2** | 同一个事实存了两份：`state.profiles[].promptInjected`（`{sessionId, at}`）与 `state/prompt-block-state.json`（`{sessionId, blocks[].{fp, at, wakes}}`）。`compactSession()` 与 `reset.mjs` 只清后者（`promptBlocks.forget`），前者从不被清 | 两处调用点符号搜索 + 两份状态文件的形状 | 一旦启用 `prefix`，压缩/重置后平台话术永久丢失（`promptInjected` 仍记「已投递」）。**这不是「漏了一处清理」，而是两套并行的状态机；删掉 `promptInjected` 后此缺陷在结构上不存在** |

F1 与本文主题同源（都是「规则文本正确性」），随 P0 一并修；F2 的处置是**删除重复的那套状态**（T0.4），而不是补第三处清理。

### 2.7 落地后实测（0.3.1）

| 项 | 字符 | 说明 |
| --- | --- | --- |
| `prompt.md` 原文 | 6,613 | 含分层注释；控制台编辑的就是这份 |
| resident | 2,620 | 每轮唤醒里的硬规则与场景（场景规则、认人、操作即动作、群聊不是客服队列、不当群管家、模式切换、发送与汇报禁令） |
| boot | 1,734 | 工具协议 1–7 条 + 一句「低频说明见 `section=ondemand`」 |
| ondemand | 2,123 | 工具协议 9 条低频 op（等特定的人 / 黑话 / 看图 / 引用与点名 / 合并转发 / 拍一拍 / 表情包 / 偷图 / 语音）+【学习群友策略】 |
| 投递正文（resident + boot） | **4,356** | `platformPromptFor()` 拼进唤醒提示的那份 |
| `full`（三层按序拼回） | 6,481 | `section=full` 取到的那份 |

行为提示词正文未动（3,371 字符），改的只是投递方式。唤醒提示的金标夹具已同步重捕：
52 条唤醒条目里的平台话术段等量缩短，4 条 reminder 不变，ondemand 层不出现在唤醒提示里。

---

## 3 不变式

| 编号 | 断言 | 实现落点 |
| --- | --- | --- |
| **B1** | 规则可以少给，但不能「给不到」：任何 `omit` / `ref` 都必须留一条可执行的全量获取路径（`admin（op=get_prompt）`） | `ref` 文案里写明 `section=full` / `section=behavior`；`tool` 通道天然满足 |
| **B2** | 省略只在「同一对端会话 + 资产指纹未变」同时成立时允许 | `createBlockTracker.decide()` 的两个比较项（`sessionId` 与 `fp`） |
| **B3** | 上下文重建（换会话 / `compact` / `/reset`）必须让省略立即失效 | 换会话由 `sessionId` 比较自动失效；压缩的两条来源（桥接请求回执、适配器 `compaction` 事件）与 `reset` 都调同一个出口 `clearPromptLedgers(key)` |
| **B4** | 预算只允许裁「可省内容」，不裁本轮状态与安全约束 | 不引入总硬裁：列举类块用 `maxChars`，总量只告警（§4.7） |
| **B5** | 省 token 不得改变「回不回」的判据 | 规则层只影响「怎么说话」，不参与 `MESSAGE_PACING.md` 的 A1–A4 |

B1–B5 是验收前提：任何一条被破坏，方案即为错误，不接受「先上线再补」。

---

## 4 设计

### 4.1 一个判定器，四个资产名

仓库里已有 `createBlockTracker`（`src/prompt-blocks.js`），判定式就是「会话换了 / 指纹变了 / 距上次够 30 次唤醒 / 够 12 小时 → 完整给」，
现服务 `sticker` 与 `slang`，`deliverPromptNow` 用 `blockPlan = { sticker, slang }` 收决策、用 `promptBlocks.delivered()` 记账。
**本方案不新造机制，把 `platform` 与 `behavior` 注册成第三、第四个资产名。**

| 资产 | 全量文本 | 现状 | 目标 |
| --- | --- | --- | --- |
| `sticker` | `stickerBlockTextV2()` | 已有 | 不动 |
| `slang` | `slangBlockText()` | 已有 | 不动 |
| `platform` | 平台话术全文（QQ 6,370） | 每轮全量 | 按 §4.2 |
| `behavior` | 行为提示词全文（social-v2 3,371） | 每轮全量 | 按 §4.2 |

**不扩展任何新状态字段，而是删掉 `promptInjected`。** 它的 `{sessionId, at}` 与 tracker 的 `{sessionId, blocks[].{fp, at, wakes}}`
是同一件事的两份拷贝：F2（压缩后漏清）正是「两套拷贝只有一套被清」的必然结果 —— 删掉一套，缺陷不再存在，
也不需要补第三处清标记。

为什么不能只靠「保存时清标记」：`prompt.md` 与行为档案都在磁盘上可直接编辑，写口只是其中一条路径；
指纹比较对两条路径统一生效，清标记只对写口生效。

### 4.2 三值投递 = tracker 状态 + 调用侧一行

`tracker.decide()` 只回答一个问题：**这次要不要完整给**（`{ full, fp, empty }`）。
三值投递是它与「通道」的组合，不是 tracker 的第三种状态：

| 通道（Agent 平台声明） | `full` 时 | 不变时 | 说明 |
| --- | --- | --- | --- |
| `none`（DSH 缺省） | 全量 | `ref` 一行 | 每轮都可投，靠 tracker 降到一行 |
| `prefix` | 全量 | `ref` 一行 | 首轮已进历史，但历史会被平台压缩换掉；引用行是「规则还在」的唯一凭据 |
| `tool` | 空串 | 空串 | 对端自己拉，桥接不投、不记账 |
| `system`（ACP） | 全量 | **全量** | 系统字段由对端按轮携带，不进 tracker |

`prefix` 不变时**不给空串**：4,000 字换来的只是「首轮在历史里」这一个假设，而压缩会把它换成摘要。
空投省下的 65 字远不够模型因为「不知道有规则」多走一步的代价（一步 = 8–13 万 token 输入）。

`omit` 只留给「确实不该投」的通道（`tool` / `system`）与空内容；`delivered()` 在不 `full` 时 `wakes += 1`，
到 30 次或 12 小时自动重投 —— 那是**平台没有压缩通知时的兜底**，不是主路径。

调用侧只多一个函数：

```
function platformPromptDecide(key, sessionId) {
  const channel = promptChannelOf(key).channel;          // none / prefix / system / tool
  const text = platformPromptFor(key);                   // resident + boot
  if (!text || channel === 'tool') return { delivery: 'omit', track: false, … };
  if (channel === 'system' || promptDeliveryPolicy().platform === 'full') {
    return { delivery: 'full', track: false, … };        // 每轮全量，不进台账
  }
  const d = promptBlocks.decide(key, sessionId, 'platform', text);
  return { ...d, delivery: d.full ? 'full' : 'ref', channel };
}
```

`bootstrap` 唤醒沿用现有写法 `blockPlan = null`（四个块照旧完整给、不记账、不计数）。

`BLOCK_REFS` 新增两条，句式与既有两条一致：

```
platform: '【平台规则】和上次一样，没有变化（完整内容用 admin（op=get_prompt）(section=full) 查，低频操作手册在 section=ondemand）。',
behavior: '【行为规则】和上次一样，没有变化（完整内容用 admin（op=get_prompt）(section=behavior) 查）。',
```

- 只记指纹不记正文，与 `state/prompt-block-state.json` 同一纪律、同一原子写。
- **`delivered()` 必须改成批量**：现在每个资产一次 `save()`，资产从 2 变 4 后每轮写盘翻倍。
  改成 `delivered(key, sessionId, plans)` 收一张 map、只 `save()` 一次（T0.1）。
- `none` 通道不变时给 `ref` 而不是空串：新增能力档忘了写 `runtime` 时也自动拿到优化，不会退化回每轮全量。
- `prefix` 通道同理给 `ref`：它约束的是「不重复全文」，不是「不发任何东西」。

### 4.3 平台话术接入（改动面）

1. `platformPromptTextFor()` 改三行（§4.2）；`channel` 仍取 `promptChannelOf(key)`。
2. `chat-v2.yml` 增 `runtime: { prompt: prefix }`；控制台能力档编辑器本来就在偏离缺省时写这段，界面可改。
3. **删除** `promptInjectedFor()` / `markPromptInjected()` / `state.profiles[key].promptInjected`，
   以及 `src/session/directory.mjs` 的归一化分支与 `deliverPromptNow` 里 `markPromptInjected` 的调用。
   存量会话的旧字段随白名单收紧自然丢弃，**不需要迁移脚本、不需要清**。
4. 失效只有一个出口 `clearPromptLedgers(key)`（同时清平台话术与行为两本台账），三处调用：
   `noteCompaction(key, 'request')` —— `compactSession()` 成功回执；`noteAgentCompactionEvent()` —— 适配器翻出的
   `compaction` 事件（平台自己压的，与桥接请求压的走同一个出口，各清一半会让台账与历史对不上）；
   `forgetRoleSeen` —— `src/session/reset.mjs`。**「话术保存后清标记」取消** —— 指纹比较已覆盖写口与手改两条路径。
5. `delivered()` 记账位置不变（`accepted.ok` 之后），保证「没送达就不记账」。

与原方案的对比：原方案新增 3 个字段、3 处失效入口、1 处归一化白名单；现在**净减少一个状态字段与两处调用**，行为等价。

### 4.4 行为提示词：`ref` 而不是 `omit`

行为提示词是**软约束**（语气、节奏、主动性）。整段消失后，长会话回退成客服腔的概率明显高于协议类规则，
所以 `none` 通道不变时给 `ref` 一行；`prefix` 通道下未进历史的部分同样给 `ref`。
机制与平台话术完全相同（`decide(key, sid, 'behavior', text)`）—— **P1 只是注册第二个资产名，不再写第二套判定。**

接入时三个改动点：

- 拆 `behaviorPromptFull()` / `behaviorPromptDecide()` / `behaviorPromptTextFor()`；`wakePromptCtx` 把 plan 交给 `core-behavior-prompt`。
- `behaviorPrompt.injection` 取值 `full | auto | off`，缺省 `auto`（走台账）；`summary` 分支与 `summaryChars` 已删除（见 §4.5）。
- `off` 时不进台账：不记账、不计数。

### 4.5 删除 `behaviorPrompt.injection = 'summary'`

`behaviorPromptFor()` 的 `summary` 模式曾是「按 `summaryChars`（默认 600）截断 + 尾部提示」。
截断点与内容结构冲突：1,330 字符的【等、回与沉睡前观察】是操作流程，截在 600 字会得到「前半段规则 + 半句话」，
比不给更危险（模型照着残句执行）。

**处置：删除 `summary` 分支与 `summaryChars` 配置，不保留。** 配置迁移把 `summary` 映射为 `auto` 并记一条日志；
控制台下拉只留 `full / auto / off`。保留一个已知有害的分支，只会让后来者再踩一次。

### 4.6 内容分层（P2）：把「每轮要用」和「偶尔要用」拆开

即便有 `omit`，`full` 那次仍是 6,370；而每次 `compact`、每次 12h 刷新都要再付一遍。
所以对 `prompt.md` 做**段级分层**，用文件内的 HTML 注释标记切分（注释消费后对模型不可见）：

```markdown
<!-- section: resident -->
【QQ 场景规则】…、【认人：只认 QQ 号】…、【操作即动作，不是 API】…
【群聊不是客服队列】…、【不要当群管家/主持人】…、【模式切换只能由管理员确认】…
【发送与汇报禁令（违反即严重违规）】…
<!-- /section -->

<!-- section: boot -->
【QQ 工具协议】第 1–7 条（发送 / 令牌与 get_prompt / 先读消息 / 已读水位 / 唤醒与自主权 / 等待与收尾 / 轻量记忆）
末尾一句：低频操作的完整说明先取 section=ondemand
<!-- /section -->

<!-- section: ondemand -->
【QQ 工具协议 · 按需部分】9 条（等特定的人 / 黑话 / 看图 / 引用与点名 / 合并转发 / 拍一拍 / 表情包 / 偷图 / 语音）
【学习群友策略】
<!-- /section -->
```

| 层 | 内容 | 实测字符 | 投递 |
| --- | --- | --- | --- |
| resident | 场景规则、认人、操作即动作、群聊不是客服队列、不当群管家、**模式切换**、发送与汇报禁令 | 2,620 | 会话级 `full` 一次 + 不变时一行 `ref` |
| boot | 工具协议高频 7 条 | 1,734 | 与 resident 同一次投递，30 唤醒/12h 或压缩后重投 |
| ondemand | 低频 op 9 条 + 学习群友策略 | 2,123 | **不主动投**；`admin（op=get_prompt）(section=ondemand)` 取 |

- 分层判据只有一条：**每轮都可能用到的原语才进 resident/boot**。低频 op 的代价是「用错名字」，
  而这些 op 本身要求先看图/先确认，模型在看懂语境后现查手册是可接受的多一步。
- 安全不变量必须留在 resident（对照 `RULES.md` 的硬校验清单：模式切换只能由管理员确认、发送禁令、认人只认 QQ 号）。
- `prompt.md` 仍是唯一真源：控制台编辑的是全文（含分层注释），写口在**解析结果**上校验「三层齐全且每层非空」，
  结构不合法直接拒绝；读侧遇到坏结构只降级（整份当 resident 投递）并记一次日志，`check-profiles` 把这类文件判失败。
  `renderPlatformText()` 按层渲染，`GET /api/platform/prompts/:id?section=` 回渲染后的那一层。
- `admin` 组新增可选参数 `section`。它不进 `artifacts/`（产物只由能力档与 `render.yml` 生成，`npm run verify:artifacts` 无变化）；
  平台话术每次唤醒现读，改完当轮唤醒即生效，不需要重启。

### 4.7 预算：只观测，不硬裁

`limits.promptBlocks.total` 一旦启用，`renderProfileSync` 的语义是「按 slot + priority 顺序遍历，累计超预算就跳过该块」，
越靠后越先被牺牲，而尾部恰好是 `core-snapshot`（本轮消息快照）、`core-wake-task`、`core-action`、`core-pre-sleep` ——
裁掉快照等于这一轮什么都看不见，与 B4 直接冲突。

所以**不引入 `budget: 'protected'` 这个新概念**：`priority` 已经表达顺序，再加一个二值字段是同一件事的第二次表达。

- **列举类块本就该有上限**，且已有先例：`core-skills` 的 `maxChars: 1200`、`slang` 的 `injectMax: 8`、`sticker` 走 tracker。
  P3 只给 `core-memory` / `core-people` / `core-participation` 各补一个上限常数（写进块定义，不新增字段）。
- **总量只观测**：`state/prompt-budget.jsonl` 记 `total`，超 20,000 时打一条告警日志，**不裁、不改文本**。
  量级依据：常规轮约 15,000~19,000 字符（规则 9,741 + 快照上限 6,000）；P0/P1 后规则层降到几十字符，
  总量自然落到 8,000 以下。
- 确实需要硬闸门时再单开一批，且先回答「怎么裁才不违反 B4」—— 不在本方案里预置一个注定误伤的开关。

### 4.8 可观测

| 面 | 内容 |
| --- | --- |
| `state/prompt-block-state.json` | 资产从 2 个变 4 个（`sticker` / `slang` / `platform` / `behavior`），形状不变 |
| `state/prompt-budget.jsonl`（新增，一行一唤醒） | `{at, key, reason, sessionId, chars:{platform, behavior, snapshot, memory, total}, mode:{platform, behavior}}`，`mode` 取值为 `full` / `ref` / `omit` |
| `GET /api/prompt-blocks` | 块状态增加 `ref` / `omit`；`stats.budget` 给出窗口统计：`{windowHours, samples, avgChars, maxChars, overThreshold, platform:{full,ref,omit,fullRate}, behavior:{…}}`；`lastWake` 是最近一次唤醒的台账行（与 `prompt-budget.jsonl` 同形） |
| 控制台「注入块」页 | 顶部汇总行显示告警阈值与近 24h 体量、平台/行为 `full` 率；表格「本轮实际」列给出最近一次唤醒的字数与投递方式标签 |
| 审计 | 新增事件 `prompt_delivery_changed`（与 `passthrough_degraded` 同一审计流），只在 `full` ↔ `ref`/`omit` 切换时记一次，避免刷屏 |

### 4.9 外部依据（为什么按这套做）

- **Progressive disclosure / JIT context**（Anthropic 技能加载、MCP resources 的通行做法）：
  窗口里放「轻量标识符」，正文按需取。`ref` 就是 reference/handle，`admin（op=get_prompt）` 就是 JIT fetch。
  它同时解决两个问题：省 token，以及避免「上下文里堆太多规则导致遵守率下降」（context rot / lost in the middle）。
- **DeepSeek 前缀缓存**：按 cache prefix unit 精确匹配，`A+B` 之后再发 `A+C` 只有公共前缀 `A` 命中。
  重复的静态正文不会「免费」，它进了历史就要被每一步重读。
- **Manus《Context Engineering for AI Agents》**：KV-cache 命中率是第一指标；前缀保持稳定；append-only；
  mask don't remove（不要中途改工具定义）；recitation（复述目标）比重复整段规则便宜。

**为什么不一律用 `ref`**：按 `pricing` 的单价，miss 是 1 元/M、hit 是 0.02 元/M（50 倍）。
内容进了历史就是一次 `full` + 之后每步 `hit`；而 `ref` 每轮都是一次新的 `miss`。
高频原语若每次都要靠工具拉取，一次多余工具调用（多一个 step，带 output）比常驻更贵。
所以按「每轮都可能用到」分层（§4.6），而不是一律省略。

### 4.10 可演进性推演

| 假设改动 | 需动的地方 | 不动的地方 |
| --- | --- | --- |
| 新增第三个用户平台（微信/B 站） | `profiles/platforms/<id>/` 的 `prompt.md` + 该平台工具面 + `tools.yml` | 内核全部；tracker 按 `key` 分区，文件形状不变 |
| 新增第二个 Agent 平台（ACP，声明 `system`） | 该平台能力档的 `runtime.prompt: system` | 内核：`system` 通道走 §4.2 表里的「每轮全量」档 |
| 换一份行为档案（social-v3） | 档案的 `prompt` 正文 | 内核：`behavior` 资产名不变，指纹变了自动重投 |
| 新增第五个长文本资产（角色卡/群规则） | 注册一个资产名 + 一条 `BLOCK_REFS` | 判定逻辑一行不改；`delivered()` 已批量写 |

---

## 5 配置与 schema 变更

| 键 / 字段 | 层 | 改造前 | 落地值 | 写口 |
| --- | --- | --- | --- | --- |
| `runtime.prompt` | 能力档 `dsh/capabilities/chat-v2.yml` | 缺省（`none`） | `prefix`（ACP 档声明 `system`） | 控制台能力档编辑器 |
| `promptDelivery.platform` | `config.json` | 无（视作 `auto`） | `auto` / `full`，缺省 `auto` | 控制台注入块页 |
| `promptDelivery.refreshWakes` / `refreshHours` | `config.json` | 常量 30 / 12 | 同默认，可调（透传给 `createBlockTracker`） | 控制台注入块页 |
| `behaviorPrompt.injection` | `config.json` | 缺省（`full`） | `full` / `auto` / `off`，缺省 `auto`；`summary` 与 `summaryChars` 已不存在 | 控制台注入块页 |
| `limits.promptBlocks.total` | `config.json` | 未设（0 = 不限） | `20000`，**只告警不裁**（已落地） | 控制台注入块页 |
| `state/prompt-block-state.json` | `state/` | `{key:{sessionId, blocks:{sticker,slang}}}` | 资产名增 `platform` / `behavior`，形状不变 | `createBlockTracker` |
| `profile.promptInjected` | `state/sessions/<…>.json` | `{sessionId, at}` | **已删除**（台账承担，白名单收紧后旧值自然丢弃） | — |
| `prompt.md` 段注释 | `profiles/platforms/<id>/prompt.md` | 无 | 三层必填；缺标记即降级投递并让 `check-profiles` 判失败 | 控制台平台话术页 / `PUT /api/platform/prompts/:id` |
| `admin（op=get_prompt）` 的 `section` | 工具面 | 无 | `full` / `resident` / `boot` / `ondemand` / `behavior`（可选；缺省回状态与各层体量） | `src/mcp-snowluma-safe.js` + `GET /api/socialV2/prompt?section=` |

回滚字段是 `promptDelivery.platform = 'full'` 与 `behaviorPrompt.injection = 'full'`，**没有 `enabled` 开关**：功能开关会制造第二条代码路径，策略值不会。

---

## 6 兼容、迁移与回滚

- **存量会话**：`promptInjected` 随白名单收紧自动丢弃；tracker 里没有 `platform` / `behavior` 记录 → 第一次唤醒各 `full` 一次，之后按新判据走。**不需要迁移脚本。**
- **存量配置**：`behaviorPrompt.injection: 'summary'` 迁移为 `auto` 并记一条日志；`promptDelivery` 缺省不写进 `config.json`（缺省即 `auto`）。
- **存量行为档案**：不受影响（优化不改档案内容）。F1 修完后，已重置过的档案仍带着旧工具名，需人工核对一次正文。
- **出厂副本**：`.defaults/<id>.yml` 只放文案，本次不改结构。
- **回滚**：`promptDelivery.platform = 'full'` 与 `behaviorPrompt.injection = 'full'` 两行即回到「每轮全量」（写进 `config.json`，下一次唤醒生效），单一代码路径。
  能力档 `runtime.prompt` 改回 `none` 只是让平台话术从 `omit` 变 `ref`，不是完全回滚。
  分层标记是常态，没有「关掉分层」的开关：没有标记的文件整份当 resident 投递。
- **门禁夹具**：`scripts/fixtures/wake-prompt-golden.json` 是「重构不得改文本」的逐字节基线。
  本次是**故意改文本**，已用 `node scripts/test-prompt-golden.mjs --capture` 重捕：diff 只有 52 条唤醒条目里的平台话术段等量缩短、4 条 reminder 不变；
  脱敏同时改为整行锚定，不再把规则正文里提到【会话令牌】的那句话一起吃掉。

---

## 7 验收口径

| 指标 | 采集 | 目标 |
| --- | --- | --- |
| 每轮 step=1 `cacheMiss` 中位数 | `state/token-usage.jsonl` 按 `sid+turn` 聚合 | 7,982 → **≤3,000** |
| 常规轮规则层字符 | `state/prompt-budget.jsonl` 的 `chars.platform + chars.behavior` | 9,741 → **≤100**（`omit` + `ref`，`full` 那轮除外） |
| 规则层 `full` 频率 | 同上，按 `sessionId` 统计 `mode=full` 占比 | **≤1/30 唤醒**（刷新窗口正常工作时） |
| 首轮/重投字符 | 同上（`mode=full` 的那一轮） | 6,481 → **4,356**（resident + boot） |
| 30 轮后上下文里规则副本数 | `prompt-budget.jsonl` 累计 `full` 次数 | 1（不再是 30） |
| 旧工具名残留 | 唤醒提示全文 `grep -c 'qq_[a-z_]\+'` | 0 |
| 被 @/点名必回率 | `state/scheduling.jsonl` | 不低于改造前 30 天均值 |
| 平均回合步数 | `token-usage.jsonl` | 不变（省的是读的量，不是做的量） |
| 总量告警 | `prompt-budget.jsonl` 里 `total > 20000` 的行数 | 0（只告警不裁） |

门禁（每批必跑）：`npm run test:audit`、`node scripts/test-prompt-golden.mjs`（重捕后）、
`node scripts/test-core-prompt-blocks.mjs`、`node scripts/test-prompt-layers.mjs`、`node scripts/test-prompt-budget.mjs`、`node scripts/check-profiles.mjs`、
`npm run verify:repo`、`npm run test:console-ui`。

---

## 8 批次计划

### 8.0 分层归属

判据沿用 `MESSAGE_PACING.md` §2.1：**换一个用户平台、换一个 Agent 平台、或换一份行为档案，这段逻辑要不要跟着改？**

| 层 | 判据 | 本次落点 |
| --- | --- | --- |
| **L1 内核** `src/` | 三种替换都不用改 | `createBlockTracker` 的 `platform`/`behavior` 两个资产名与批量 `delivered()`、`platformPromptTextFor()` 三行判定、`BLOCK_REFS`、`promptDelivery` 解析、`state/prompt-budget.jsonl`、`/api/prompt-blocks`、平台话术的**分层解析**（`readPlatformPrompt` / `renderPlatformText` 与段注释约定） |
| **L0 用户侧平台** `profiles/platforms/<id>/` + 该平台工具面 | 换用户平台必改 | `prompt.md` 的段划分与段内文字、`admin（op=get_prompt）` 的 `section` 透传（住在 QQ 的 MCP server 里）、`.defaults/<档案>.yml` 的出厂文案 |
| **A Agent 平台** `profiles/agent-platforms/<id>/` | 换 Agent 平台必改 | `chat-v2.yml` 的 `runtime.prompt: prefix`（ACP 声明的是 `system`，在那边应写 `system`，降级链才用得上） |
| **L2 行为档案** `profiles/platforms/<id>/behaviors/<id>.yml` | 换档案必改 | `social-v2` 的 `prompt` 文案；P1 只改投递方式，不动一个字 |

三条容易混层的点：

1. **`promptDelivery.*` 与 `behaviorPrompt.injection` 是全局 `config.json` 键**，不按平台也不按档案区分：默认值一变，所有用户平台、所有档案同时变。
   若日后要「QQ 用 `auto`、别的平台用 `full`」，得把策略下沉到行为档案字段（列入 §10，暂不做）。
2. **B1 的「拿得到」由每个平台自己的工具面兑现**，内核只保证 `/api/prompt/platform/:id?section=` 存在。
   接第二个用户平台时，若它的工具面没等价入口，该平台的 `ref`/`omit` 就不满足 B1，要先在那边补入口。
3. **门禁断言不能硬编码平台前缀**：旧工具名检查要拿该平台 `tools.yml` 声明的名字求差（QQ 当前表现为 `qq_*`），
   否则第二个平台接进来要么永远绿、要么直接红。

每批独立可提交、独立可回滚。P0 不再需要拆两个提交：原来那两步是「先修 F2、再开 `prefix`」，
而 F2 在 T0.4 里随 `promptInjected` 一起消失，不存在「先修一个待删字段」的中间态。

**提交切分**：P0 一个提交（机制 + 平台话术 + F1）；P1 一个提交；
P2 必须一个提交（工具 `section` 参数与控制台分段可见性，不能拆）；P3 一个提交；P4 一个提交（定版）。每批合入前跑 §7 门禁并把输出写进台账。

### P0 · 机制 + 平台话术（一个提交）

| 任务 | 内容 | 触及 |
| --- | --- | --- |
| T0.1 | `delivered()` 改批量（收一张 map、一次 `save()`）；`createBlockTracker` 接受运行时的 `refreshEvery` / `refreshMs` | `src/prompt-blocks.js`、`src/bridge.js` |
| T0.2 | `BLOCK_REFS` 增 `platform` / `behavior` 两条 | `src/prompt-blocks.js` |
| T0.3 | `platformPromptTextFor()` 按 §4.2 改三行；`blockPlan` 增 `platform`；`promptDelivery.*` 解析与透传 | `src/bridge.js` |
| T0.4 | 删除 `promptInjectedFor` / `markPromptInjected` / `state.profiles[].promptInjected` 与 `directory.mjs` 归一化分支 | `src/bridge.js`、`src/session/directory.mjs` |
| T0.5 | `chat-v2.yml` 增 `runtime: { prompt: prefix }` | 能力档 |
| T0.6 | 修 F1：`.defaults/social-v2.yml` 两处 `qq_wait_for_messages` → `read_messages（op=wait_for_messages）`，保持 `>-` 折叠语义 | 出厂副本 |
| T0.7 | `check-profiles` 增两条断言：① 出厂副本正文不得出现该平台 `tools.yml` 未声明的旧工具名；② `tools.yml` 声明的每个工具名必须在平台话术里至少出现一次（防「工具加了、手册没写」） | `scripts/check-profiles.mjs` |
| T0.8 | 测试：同会话第二次唤醒 `platform` 为空；换会话 / 改文件 / `compact` / `reset` → 回 `full`；`promptDelivery.platform='full'` → 每轮全量；4 个资产只写一次盘 | `scripts/test-prompt-layers.mjs`、`test-prompt-golden.mjs`（重捕） |

预期：常规轮 −6,370 字符（约 −3,800 token），叠加每 30 唤醒一次的重投后摊薄约 −6,150；step=1 `cacheMiss` 降到 4,200 左右。

### P1 · 行为提示词接入（只注册资产，不写判定）

| 任务 | 内容 | 触及 |
| --- | --- | --- |
| T1.1 | `behaviorPromptFull()` / `behaviorPromptRef()`；`wakePromptCtx` 增 `behaviorMode`，`core-behavior-prompt` 按 mode 渲染 | `src/bridge.js` |
| T1.2 | `blockPlan` 增 `behavior`；`injection` 取值改 `full`/`auto`/`off`，删 `summary` 与 `summaryChars` | `src/bridge.js` |
| T1.3 | 存量配置迁移 `summary → auto` + 一条日志 | `src/bridge.js` |
| T1.4 | 测试：未变 → 一行；改档案 → 下次全量；`bootstrap` 必全量；`off` 不记账 | `test-prompt-layers.mjs` |

预期（P0+P1 合计）：常规轮规则层 9,741 → 约 100 字符，`cacheMiss` 中位数 7,982 → 2,500 左右。

### P2 · `prompt.md` 段级分层 + `get_prompt` 分段

| 任务 | 内容 | 触及 |
| --- | --- | --- |
| T2.1 | `prompt.md` 加段注释并按 §4.6 重组（不改语义，只挪位置与精简重复表述） | `profiles/platforms/qq/prompt.md`、`prompt.default.md` |
| T2.2 | `readPlatformPrompt()` / `renderPlatformText()` 按层渲染；未标注释或结构坏的文件降级为单层 `resident`（宁可多花 token，也不能让规则“看着在、其实没投”） | `src/user-side/prompt.mjs` |
| T2.3 | `GET /api/socialV2/prompt?section=`、`GET /api/platform/prompts/:id?section=`、`admin（op=get_prompt）` 增可选 `section` | `src/bridge.js`、`src/mcp-snowluma-safe.js` |
| T2.4 | `artifacts/` 只由能力档与 `render.yml` 生成，不含工具 schema：`npm run verify:artifacts` 确认无变化；`section` 写进 `qq_get_prompt` 的入参描述（模型直接看到） | `profiles/`、`src/mcp-snowluma-safe.js` |
| T2.5 | 写口校验改为「解析后的三层齐全且每层非空」；控制台话术页显示各层体量与每轮投递量 | `src/user-side/prompt.mjs`、`public/console/` |
| T2.6 | 真机验证：只给 resident+boot 时，模型仍能正确调用 8 组工具；低频 op 需要时会去查手册 | 部署验证 |

预期：`full` 那次 6,481 → 投递 4,356；压缩后重投成本同比例下降。

### P3 · 分块上限与可观测（不引入总硬裁）—— 已落地

| 任务 | 内容 | 触及 |
| --- | --- | --- |
| T3.1 | `core-memory` / `core-people` / `core-participation` 各补一个 `maxChars` 常数（2400 / 1600 / 600） | `src/bridge.js` |
| T3.2 | `state/prompt-budget.jsonl` 落盘（一行一唤醒，字段见 §4.8）+ `src/prompt-budget.mjs`（窗口统计、4MB 轮转） | `src/bridge.js`、`src/prompt-budget.mjs` |
| T3.3 | `/api/prompt-blocks` 读口增 `delivery` / `lastWake` / `stats.budget`，写口同路径 `PATCH`（块开关、单块上限、告警阈值、投递策略） | `src/bridge.js` |
| T3.4 | 控制台注入块页：「本轮实际」列（含投递方式标签）+ 汇总统计 + 投递策略卡片 | `public/console/` |
| T3.5 | `limits.promptBlocks.total = 20000`，只告警不裁；`renderProfileSync` 不再有总量裁剪分支 | `config.example.json`、`src/plugins/prompt-blocks.mjs` |
| T3.6 | 测试：台账窗口统计/轮转/坏行隔离（`test-prompt-budget.mjs`）；注册表两条渲染路径的总量语义（`test-prompt-registry.mjs`）；端到端一行一唤醒 + 读口统计（`test-prompt-blocks.mjs`）；控制台回填与保存载荷（`test-console-ui.mjs`） | `scripts/` |

### P4 · 定版 0.3.1 与文档收口 —— 已落地

| 任务 | 内容 | 触及 |
| --- | --- | --- |
| T4.1 | 版本号全部落点一致：`package.json` / `package-lock.json` / `interface-platform/package.json` / `artifacts/dsh/qq-agent-presets/package.json` / 四个 MCP server 的 `serverInfo.version`；`verify:repo` 的版本身份检查覆盖上述全部落点 | `scripts/verify-adaptation.mjs` |
| T4.2 | 文档同步：本文 §2.7 / §5 / §7 / §8、`docs/README.md` 索引状态、`INJECTION_PROFILE_CONFIG.md` §2（按实现重写）、`guides/CONFIGURATION.md`（新配置段与状态文件）、`guides/TESTING.md`（脚本清单）、`release/PUBLISHING.md`（门禁数） | 文档 |
| T4.3 | 全量门禁：`test:audit` 133/133、`test-console-ui` 56/56、`verify:repo` 107、`verify:artifacts`、`check-profiles`、`privacy-scan`；发布说明 `docs/release/RELEASE_NOTES_v0.3.1.md` | `docs/release/` |

### P5 · 缓存友好与压缩策略（未排期）

- 复核 `compact` 的 `thresholdTokens` / `idleDelayMs`：每次压缩 = 一次全量重投 + 一轮 miss，压缩别太勤也别太迟。
- 保持工具定义稳定：不在运行期按会话增删 `tools/list`（Manus 的 mask don't remove）。
- 确认易变内容只在消息尾部：`withSlangContext` 的【当前时间】属于「新追加的一条消息」，本身不破坏前缀命中；
  **不要**把它挪进 system prompt。
- 记忆按唤醒原因分级（direct 全给 / ambient 只给 `activeTopic` 顶层），需先有 `MEMORY_SUBSYSTEM.md` 的 provider 预算支持，暂不排期。

---

## 9 风险与对策

| 风险 | 触发条件 | 对策 |
| --- | --- | --- |
| 规则「看起来在、其实丢了」 | 早先那次 `full` 被平台压缩掉，历史里只剩摘要 | 压缩发生即清台账：桥接请求压缩的回执与适配器 `compaction` 事件走同一出口 `clearPromptLedgers`，下次唤醒重新完整注入；`prefix` / `none` 不变时给 `ref` 行而不是空串；平台不产出压缩通知时退回 30 唤醒 / 12h 兜底重投；拿全文靠 `admin（op=get_prompt）` |
| 行为漂移（客服腔、复述、总结） | 行为提示词只留一行 | 用 `ref` 而非 `omit`；观察到漂移就把 `promptDelivery.refreshWakes` 调小（配置项，不改代码） |
| 指纹比对失效 | 状态文件 `normalize` 丢字段 | tracker 的 `normalize` 已有 `fp` 正则校验；T0.8 加一条「4 个资产只写一次盘且读回一致」的单测 |
| 首轮变长 | 多记了 `ref` 一行 | 可接受（+50 字符换后续每轮 −9,700） |
| 金标夹具断层 | 重捕时混进无关改动 | 重捕 diff 人工审阅并写台账；`--capture` 只在专门提交里跑 |
| 低频 op 忘记手册 | 分层后模型不查 | 首轮 `boot` 段保留一句「低频 op 见 admin（op=get_prompt）(section=ondemand)」；真机验证 T2.6 覆盖 |
| 压缩策略改动引发回退 | P5 调 `compact` 参数 | P5 单列一批，可单独回滚；不在 P0–P4 里顺手改 |

---

## 10 未排期备选

- **规则 recitation**：每 N 轮用一句「当前目标：像群友一样聊天，别当客服」替代整段复述，成本约 30 字符。
- **跨会话共享规则**：同一 DSH 会话服务多个 QQ 群时，规则只投一次（当前架构是一会话一映射，暂不需要）。
- **工具手册结构化**：把 `ondemand` 层从散文改成「op → 一句话 + 必填参数」，让模型取用时更省 token。
- **按原因给记忆**：ambient 唤醒只给 `activeTopic`，direct 唤醒才给全量摘要（需 provider 支持分级预算）。

---

## 11 变更记录

| 日期 | 变化 |
| --- | --- |
| 2026-11-18 | 初稿：现状取证（字符 / 账本 / 三开关）、B1–B5、三层投递、P0–P4 批次与验收 |
| 2026-11-18 | v2 结构性修订：改为复用 `createBlockTracker`（删 `promptInjected` 整套状态与 3 处失效入口，F2 随之消失）；`system` 通道单列；删 `promptBudget.enabled` 与 `budget: protected`；删 `injection=summary`；新增 §4.10 可演进性推演；P0 合并为单提交；路由改 `/api/prompt/platform/:id` |
| 2026-11-18 | 落地回写：P0–P2 已实施（台账接管 `platform`/`behavior`、三层分段、`section` 取用）；§2.7 补实测，§5 改为落地值，路由名改为 `/api/platform/prompts/:id`；P4 改为定版，缓存策略顺延为 P5 |
| 2026-11-18 | 0.3.1 定版：P3 落地（`state/prompt-budget.jsonl`、分块上限、总量告警阈值、控制台统计与本轮实投列）；P4 收口（版本落点、文档同步、全量门禁、`RELEASE_NOTES_v0.3.1.md`） |
