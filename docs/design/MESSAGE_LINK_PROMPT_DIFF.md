# 提示词变更对照清单（MESSAGE_LINK_REWORK v0.3 配套）

> 状态：**提案，未开工**。本文逐条列出现有提示词文本在新回合契约下的处置：保留 / 改写 / 删除 / 新增。
> 所有「现状」数据来自真实渲染（`POST /api/prompt-preview`，`qq:private:2897715886` / `wake` / `bootstrap`，25 个注入块、10099 字符）与源文件实测字符数；「目标」文本是待评审的草案，不是已上线内容。
> **v0.3 增补**：平台侧两份提示词改名重划（`prompt.md` → `mechanics.md`、`behavior.md` → `style.md`，`boot` 段整段消失，新增 `lexicon.yml`），见 §12 与设计文档 §12；本文正文里出现的旧文件名按 §12 的映射表理解。

---

## 0. 口径

- **注入块**：`src/bridge.js:2378-2528` 注册的 25 个块，按 slot + priority 拼装；本轮只列 `wake` 与 `reminder` 两个 profile（`context` 只有时间与黑话两块，不受影响）。
- **文本段**：`profiles/platforms/qq/prompt.md`（resident 2410 + boot 1734 + ondemand 2123 字符）与 `behavior.md`（3372 字符）里的每个【】小节。
- 字符数按**字符**（不是字节）计。现状与目标都按同一口径，可直接相减。

### 现状总量（私聊 bootstrap，实测）

| 来源 | 字符 | 占比 |
|---|---|---|
| `core-platform-prompt`（= prompt.md 的 resident + boot） | 4146 | 41% |
| `core-behavior-prompt`（= behavior.md 全文） | 3371 | 33% |
| `core-stickers` | 800 | 8% |
| `core-pre-sleep` | 349 | 3.5% |
| `core-safety` | 377 | 3.7% |
| 其余 20 块（身份/令牌/技能/状态/唤醒/记忆/任务…） | 1056 | 10% |
| **合计** | **10099** | |

**关键发现：其中 3619 字符（36%）是在教模型「怎么操作这套机制」——怎么等、怎么收尾、用哪个工具、传什么参数**，而不是教它「怎么说话、什么时候说」。删掉这部分、换成内核保证，是本次提示词改动的全部要义。

---

## 1. 总量对照

| 项 | 现状 | 目标 | 变化 |
|---|---|---|---|
| wake 注入块数 | 25 | **26**（删 2、加 3） | +1 |
| 提示词总字符（bootstrap） | 10099 | **约 7100** | **−30%** |
| 其中「机制说明类」 | 3619 | **约 480** | **−87%** |
| 稳态唤醒（ref 模式，非 bootstrap） | 约 8500–11000 | **约 5000–6500** | −40% |
| 平台提示词文件 | 6403（三段） | 约 4700（删 boot 的协议段） | −27% |
| 行为提示词文件 | 3372 | 约 1900 | −44% |
| 工具描述总量（6 组） | 约 4200 | 约 2600 | −38% |

> 算术见 §8。目标值是设计值，落地后以 `/api/prompt-preview` 实测为准。

---

## 2. 块级对照（25 → 26）

| # | 块 id | 标签 | 现状字符 | 处置 | 变化要点 |
|---|---|---|---|---|---|
| 1 | `core-backfill-notice` | 断线补收提示 | 0（按需） | **保留** | 文本不动 |
| 2 | `core-token-notice` | 令牌抄错提醒 | 0（按需） | **保留** | 文本不动 |
| 3 | `core-persona-refresh` | 人格卡已更新 | 0（按需，切卡时 3541） | **保留** | 卡正文不动；只改记账条件（按实际注入记账） |
| 4 | `core-safety` | 能力边界 | 377 | **改写 1 句** | 送达方式段里的「必须调用发送工具」→ `{{act.say}}` |
| 5 | `core-role` | 当前角色 | 42 | **保留** | 一行不变 |
| 6 | `core-identity` | 你的身份 | 162 | **保留** | 不含工具名 |
| 7 | `core-token` | 会话令牌 | 75 | **保留** | 令牌机制不变 |
| 8 | `core-initial-prompt` | 初始提示词 | 0/按需 | **保留** | 操作者原文 |
| 9 | `core-platform-prompt` | 平台提示词 | 4146 | **大改** | 删 boot 的【工具协议】整段（1734）；resident 里 4 处工具名变量化 |
| 10 | `core-behavior-prompt` | 行为提示词 | 3371 | **中改** | 删【等、回与沉睡前观察】整段（1329）；【分条与节奏】改写 |
| 11 | `core-proactivity` | 积极性 | 73 | **保留** | 纯行为要求 |
| 12 | `core-skills` | 技能清单 | 137 | **保留** | 已变量化（技能名 + 一句说明） |
| 13 | `core-stickers` | 表情包策略 | 800 | **改写** | 6 处 `send（op=…）`/`act（op=…）` 变量化，文字量不变 |
| 14 | `core-reply-rhythm` | 首回复节奏 | 207 | **删除** | 由合批 `quiet` 窗口取代 |
| 15 | `core-state` | 此刻状态 | 75 | **保留** | 格式不变 |
| 16 | `core-wake-info` | 当前唤醒条件 | 48 | **改写** | 原因词语义化（`poke`→`direct`、`backlog`→`ambient`） |
| 17 | `core-memory` | 记忆 | 0/1015 | **保留** | 记忆源不变 |
| 18 | `core-people` | 在场人物 | 0/按需 | **保留** | 不变 |
| 19 | `core-participation` | 参与度 | 74 | **保留** | 不变 |
| 20 | `core-pre-sleep` | 沉睡前强制等待 | 349 | **删除** | 由 `deferred(until:"quiet:300s")` 取代 |
| 21 | `core-wake-task` | 本次唤醒任务 | 146–211 | **改写** | 12 个分支里的收尾句统一改；删「必须等观察窗口」类句子 |
| 22 | `core-action` | 行动前与引用规则 | 339 | **改写 1 句** | 删末句「决定潜水前必须按上面的【沉睡前强制等待】先等够观察窗口」 |
| 23 | `core-owner-relay` | 管理员托付 | 按需 | **保留** | 不变 |
| 24 | `core-scheduled` | 定时任务说明 | 按需 | **保留** | 不变 |
| 25 | `core-snapshot` | 本次消息快照 | 按需 | **改写** | 新格式（结构化行 + `directed` 标记）；删 wait 引导 |
| 26 | **新增** `core-turn` | 回合约定 | 0 | **新增** | 约 260 字符，见 §5-N1 |
| 27 | **新增** `core-actions` | 可用动作 | 0 | **新增** | 注册表生成，约 420 字符，见 §5-N2 |
| 28 | **新增** `core-outbox` | 发送结果 | 0 | **新增** | 仅后台任务回执时出现，见 §5-N3 |

> 账目：25 块中删 2（#14 #20）、加 3（#26–28）、改写 8（#4 #9 #10 #13 #16 #21 #22 #25）、保留 12，合计 26。

---

## 3. 删除的文本（逐段，附原文首句）

| # | 位置 | 字符 | 原文首句 | 为何删 |
|---|---|---|---|---|
| D1 | 块 `core-pre-sleep` | 349 | 「【沉睡前强制等待】这是决定潜水收尾时的步骤…必须先调用 read_messages（op=wait_for_messages）(timeoutMs=300000)」 | 计时归内核：`deferred(until:"quiet:300s")` |
| D2 | 块 `core-reply-rhythm` | 207 | 「【首回复节奏】…需要确认对方是否继续补充时，用 read_messages（op=wait_for_messages）(purpose="reply", quietMs=…)，目前还差约 N 秒静默」 | 合批窗口天然完成短静默 |
| D3 | `behavior.md`【等、回与沉睡前观察】 | 1329 | 「【等到与观察】- 【首答前】…用 read_messages（op=wait_for_messages）(purpose="reply", quietMs=10000)」 | 6 条全是等待协议；拆成「内核计时」+「deferred 语义」 |
| D4 | `prompt.md` boot【QQ 工具协议】 | 1734 | 「【QQ 工具协议（对你这一档已挂载的工具成立）】1.【发送】只有「工具发送」档位才自己发消息：用 send（op=send_message）…」 | 7 条工具协议全部由工具定义 + `core-actions` 承担 |
| D5 | `core-wake-task` 各分支的收尾句 | 约 200（12 处） | 「…安静收尾（conversation_state（op=mark_read） 或 conversation_state（op=set_wake_config））」 | 回合结束自动收尾；只在 silent/deferred 才需 `turn_finish` |
| D6 | `core-reminder`（reminder profile）的等待要求 | 约 90 | 「注意：设置潜水前先用 read_messages（op=wait_for_messages）(timeoutMs=…) 完成沉睡前观察」 | 同上 |
| D7 | `core-action` 末句 | 39 | 「决定潜水前必须按上面的【沉睡前强制等待】先等够观察窗口。」 | 同上 |
| D8 | `core-snapshot` 里的 wait 引导 | 约 60 | 「回复前如需确认后续补充，用 read_messages（op=wait_for_messages）(purpose="reply") 补足短静默」 | 由合批窗口保证 |
| D9 | 工具描述 `read_messages` 的 `wait_for_messages` op 说明 | 约 600 | 「查看指定会话的未读消息…`wait_for_messages` 等待新消息（沉睡前观察）」 | 工具 op 删除 |
| D10 | 工具描述 `conversation_state` 的 `mark_read` / `set_wake_config` op 说明 | 约 900 | 「将指定会话已查看的未读消息标记为已读…」 | 并入 `turn_finish` |

**删除合计：约 5307 字符**（其中提示词块 3619、工具描述 1500）。

---

## 4. 改写的文本（旧 → 新）

### M1 送达方式段（`core-safety`，来自 `src/runtime/safety-prompt.mjs:19`）

- 旧：「你的文本输出只是思考，不会自动发送给群友：说话必须调用平台提示词里列出的发送工具，一条一个意群，多条用数组一次发出。」
- 新：「你的文本输出只是思考，不会自动发送出去：要说话用 `{{act.say}}`，一条一个意群，多条放同一个数组里由系统分条发出。」
- 差异：把「平台提示词里列出的发送工具」这种间接指路换成变量；删掉「多条用数组一次发出」（`say` 已默认支持数组）。

### M2 平台提示词 resident 的 4 处工具名

| 位置 | 旧 | 新 |
|---|---|---|
| 【操作即动作，不是 API】 | `read_messages（op=get_unread_messages）=“看群”，read_messages（op=wait_for_messages）=“等他把话说完”，send（op=send_message）=“打字发送”，conversation_state（op=mark_read）=“看完划走”` | `{{act.snapshot}}=“看群”，{{act.wait}}=“等他把话说完”，{{act.say}}=“打字发送”，不说话=“看完划走”` |
| 【群聊不是客服队列】 | 「其他可以划走（conversation_state（op=mark_read））」 | 「其他可以划走（本轮什么都不做就是划走）」 |
| 【该不该接话】段尾 | 「才 mark_read 继续潜水」 | 「才安静收尾」 |
| 【发送与汇报禁令】 | 「自动转发由系统转发，工具发送时必须自己调用发送工具」 | 「系统会按会话的送达方式处理你的发言，你只负责说」 |

### M3 `behavior.md`【分条与节奏】（480 → 约 430）

- 删：「用 send（op=send_message） 的数组或 send（op=send_burst） 分条，不为分条而分条。」
- 增：「要说几条由内容决定：一个意群一条；想说两句就给两条，系统按平台节奏分开发，间隔由它控制。」
- 保留：单条长度、不要空格断句、拆句自检、不是每条都要回、刚说过话别急着补。

### M4 `core-wake-task` 的 12 个分支（146–211 字符/次）

统一改写规则：

| 旧收尾句 | 新收尾句 |
|---|---|
| 「…安静收尾（conversation_state（op=mark_read） 或 conversation_state（op=set_wake_config））」 | 「…不想接就什么都不用做。」 |
| 「…先调用 read_messages（timeoutMs=300000） 完成沉睡前观察；没人说话可收尾」 | 「…想等一会儿再收尾，用 `{{act.defer}}`(until="quiet:300s")，时间由系统计。」 |
| 「…请调用 admin（op=get_prompt） 看推荐值、可用工具和当前状态」 | 「…需要推荐值与完整手册时用 `{{act.admin}}`。」 |

各分支保留自己的「为什么叫醒你」和「这一次优先做什么」，只换结尾的动作句：

| reason | 分支首句（不变） | 新结尾 |
|---|---|---|
| `bootstrap` | 【引导唤醒】你已接入 … | 有待回应的先按快照处理；想先潜水就用 `{{act.defer}}` |
| `timeout` | 【唤醒】…有限潜水时间已到 | 看完决定接不接，不用额外收尾 |
| `replyCheck` | 【回复检查】你刚刚发送过消息… | 有人回就接，没人回也不用补一句 |
| `idle` | 【冷场主动】…可以主动冒泡 | 想开口就开口，想不到就安静 |
| `memberJoin:*` | 【唤醒】…有人加入 | 想打招呼就自然说一句 |
| `roleRefresh` | 【唤醒】…管理员更新了角色卡 | 只看不说话也正常 |
| `silenceEnded` | 【唤醒】…定时静默结束 | 过时的话题不用硬接 |
| `scheduled` | 【唤醒】…定时任务到点 | 做完就结束，不需要额外动作 |
| `ownerRelay` | 【唤醒】…管理员托付 | 按托付做，做完即结束 |
| `backlog` | 【补看积压】… | 看一眼即可，不接就不接 |
| `poke` | 【唤醒】…有人拍了一拍 | 想回就回一句或回一拍，不想就放着 |
| fallback | 【唤醒】…原因：<reason> | 同 D7 删除的末句改为「想等就用 `{{act.defer}}`」 |

### M5 `core-snapshot`（新格式，按需出现）

- 旧：`【本次消息快照】\n{JSON}\n以上消息已提供，无需重复查询；partial=true 时用 read_messages（op=get_unread_messages）(afterSeq=readThroughSeq) 继续读取。先处理当前消息；回复前如需确认后续补充，用 read_messages（op=wait_for_messages）(purpose="reply") 补足短静默…收尾只确认你已处理的 readThroughSeq（本地 seq，非 QQ messageId），传给 conversation_state（op=mark_read） 或 …set_wake_config…`
- 新：

```
【本次新事件】seq 1839–1841（3 条，都已给你，不用再查）
1839 阿离（回复你 1836）：在吗
1840 老白（@你）：这个怎么弄
1841 阿离：[图片]（已转文字：一张游戏截图）
```

- 差异：JSON → 逐行（模型不用解析结构，省 token 也更稳）；`directed` 用「@你 / 回复你」直写；不再教怎么查、怎么等、怎么记水位。

### M6 `core-reminder`（reminder profile，277 → 约 180）

- 旧：「【提醒】你还没有完成回合收尾。请调用 conversation_state（op=set_wake_config） 设置下一次唤醒条件…或者调用 conversation_state（op=mark_read） 表示你看过且决定不接…注意：设置潜水前先用 read_messages（timeoutMs=…） 完成沉睡前观察…」
- 新：「【提醒】你这一回合还没表达终态。看到了不想接：`{{act.silent}}`；想等一会儿再收尾：`{{act.defer}}`(until="quiet:300s")。已说过话的回合不用管这条。」
- 触发条件也变：只在「回合结束但没有交付过消息、也没有终态」时补一次，不再每回合都发。

### M7 `core-wake-info`（48 → 约 46）

- 旧：「【当前唤醒】潜水，无限；触发：@/叫名字/引用/提问/拍一拍/关键词/概率0.2/积压/潜水结束」
- 新：「【当前唤醒】潜水，无限；触发：直呼/引用/提问/戳/关键词/概率0.2/积压/静默结束」
- 差异：平台词（拍一拍）→ 语义词（戳），并删掉只在 QQ 有意义的括号说明。

### M8 `core-stickers`（800，文字量不变）

6 处工具名变量化：`send（op=send_sticker）` → `{{act.reaction}}`、`act（op=get_sticker_image）` → `{{act.reaction.inspect}}`、`act（op=sticker_note）` → `{{act.reaction.note}}`、`act（op=list_stickers）` → `{{act.reaction.list}}`。平台没有表情能力时整段不渲染。

### M9 `admin(get_prompt)` 的分层正文

`resident` / `boot` / `ondemand` 三层就是 `prompt.md` 的三段，改文件即同步；`full` / `behavior` 两层自动跟随。**不需要额外改代码**，但要在 `admin` 的描述里去掉「先 wait 五分钟」的暗示（现状 `resident` 里第 6 条就是它，已随 D4 删除）。

---

## 5. 新增的文本

### N1 `core-turn`（约 260 字符，每个 wake 都注入）

```
【这一回合怎么走】
- 上面已经是这次要看的全部新内容，直接判断说不说，不用再查一遍。
- 想说：用 {{act.say}} 一次说完（几条就放几条），系统按平台节奏分条发。
- 不想说：什么都不用做，回合结束时系统自己记下你看过这些消息。
- 要等：用 {{act.defer}}(until="quiet:300s") 或 (onEvent="directed") 说明条件，时间由系统计；不要在本回合里等着。
```

### N2 `core-actions`（约 420 字符，由工具注册表生成）

```
【可用动作】（本平台 · 本权限档）
{{act.say}}(messages[], replyTo?, mention?, media?)
{{act.snapshot}}(since?, limit?)          补看消息，本回合最多 2 次
{{act.defer}}(until, onEvent?, readThroughSeq?)
{{act.silent}}(readThroughSeq?)
{{act.reaction}}(kind, target?)           当前支持：sticker / poke
{{act.memory}}(op, …)  {{act.admin}}(op, …)  {{act.member}}(op, …)
参数与取值见各工具定义；没有列出的动作在本平台不可用。
```

生成规则：按能力位 × 权限档 × 会话状态过滤；参数名来自 zod schema；未挂载的动作**整行不出现**（避免模型去调一个必然失败的工具）。

### N3 `core-outbox`（按需，仅后台任务回执）

```
【发送结果】媒体 2/3 已发出；第 3 个（报告.pdf，18MB）上传失败：文件超过平台 10MB 限制。要不要换个方式跟对方说？
```

### N4 `core-snapshot` 的头部约定（见 M5）

`【本次新事件】seq a–b（N 条，都已给你，不用再查）` —— 这一行替代原来「无需重复查询」的长句。

### N5 `behavior.md` 新增一句（放在【像真人一样漏看/迟到/离场】开头）

「什么时候看到、什么时候开口，系统已经在管；你只需要决定说什么。」

---

## 6. 变量化对照表

| 旧写法（提示词里出现的字面量） | 变量 | 渲染示例（QQ） | 平台不支持时 |
|---|---|---|---|
| `send（op=send_message）` / `send_burst` | `{{act.say}}` | `say` | 整句不渲染 |
| `read_messages（op=get_unread_messages）` | `{{act.snapshot}}` | `inbox_snapshot` | 不渲染 |
| `read_messages（op=wait_for_messages）` | `{{act.wait}}`（仅过渡期，最终删除） | — | 不渲染 |
| `conversation_state（op=mark_read）` | `{{act.silent}}` | `turn_finish(terminal="silent")` | — |
| `conversation_state（op=set_wake_config）` | `{{act.defer}}` | `turn_finish(terminal="deferred", …)` | — |
| `act（op=send_poke）` | `{{act.reaction}}`（kind=poke） | `react(kind="poke")` | 该 kind 不列 |
| `send（op=send_sticker）` | `{{act.reaction}}`（kind=sticker） | `react(kind="sticker")` | 该 kind 不列 |
| `media_send` | `{{act.say.media}}` | `say(media=[…])` | 不渲染 |
| `admin（op=get_prompt）` | `{{act.admin}}` | `admin(op="get_prompt")` | 不渲染 |
| `mcp__web-search-safe__web_search` / `web_fetch` | `{{tool.web_search}}` / `{{tool.web_fetch}}` | `mcp__web-search-safe__web_search` | 不渲染 |

规则：模板里只能出现 `{{...}}`，渲染期一次性替换；未定义变量 → 启动失败（fail-fast），绝不给模型渲染出 `undefined`。

---

## 7. 工具描述（模型可见的第二份提示词）

工具定义本身进上下文，现状 6 组约 4200 字符。

| 工具组 | 现状 | 目标 | 说明 |
|---|---|---|---|
| `send` | send_message / reply / send_group_message / send_burst / send_sticker / send_voice… 多 op 描述 | **`say`**：一个 op，`messages[]` + `replyTo` + `mention` + `media` | 合并 4 个发送 op，描述删掉一半 |
| `read_messages` | get_unread / recent / wait / detail / images / forward 六个 op，其中 `wait_for_messages` 说明约 600 字符 | **`inbox_snapshot`**：`since` / `limit` / `detail` | 删 wait op |
| `conversation_state` | status / social_state / mark_read / set_wake_config 四个 op | **`turn_finish`**：`terminal` / `readThroughSeq` / `until` / `onEvent` | 删 mark_read、set_wake_config；状态查询并入 `admin` |
| `act` | poke / sticker / note / collect… | **`react`** + 平台扩展 | 不改变数量，只改描述措辞 |
| `memory` / `admin` / `get_member` / `slang` | 不变 | 不变 | 与回合契约无关 |
| `media_*`（4 个） | inspect / read / save / send | 前 3 个保留；`media_send` 并入 `say(media)` | 上传后台化后不再需要独立发送工具 |

> 净变化：工具组 6 → 5，op 总数 约 26 → 约 14，描述字符 约 4200 → 约 2600。

---

## 8. 预算核对（算术）

**删除**：

```
core-pre-sleep            349
core-reply-rhythm         207
behavior【等、回与沉睡前观察】 1329
platform boot【工具协议】   1734
wake-task 收尾句（12 处）    200
core-reminder 等待要求        90
core-action 末句              39
snapshot wait 引导            60
                            ----
                            4008（提示词块）
```

**新增**：

```
core-turn                 260
core-actions              420
core-outbox                 0（按需）
snapshot 新头部              30
                            ----
                            710
```

**净变化**：`10099 − 4008 + 710 ≈ 6801`，加上行为文件【分条与节奏】改写带来的 ±0、平台 resident 变量化的 ±0，**目标约 6800，即 −33%**（§1 写 7100 是留了 300 的浮动）。

**占比变化**：「机制说明类」从 3619 → 约 480（`core-turn` + `core-actions` 里那句「不要在本回合里等着」），**从 36% 降到 7%**。

---

## 9. 明确不动的部分

| 内容 | 为什么不动 |
|---|---|
| 人格卡正文（`core-persona-refresh` 的卡文本） | 与回合契约无关；只改「按实际注入记账」 |
| 技能清单、表情包标签、记忆、在场人物、参与度 | 行为/资料类，不含机制说明 |
| 管理员托付、定时任务说明 | 内容由操作者产生 |
| 当前时间、黑话表（context profile） | 与回合无关 |
| 身份段、令牌段、当前角色 | 不含工具名 |
| 能力边界的权限说明（除送达方式那句） | 权限语义不变 |
| 所有「说话风格 / 主体性 / 反 AI 味 / 该不该说」段 | 拟人目标不变 |

---

## 10. 怎么验这份改动

1. **快照对比**：改前把 `POST /api/prompt-preview` 的 5 种组合（私聊/群聊 × bootstrap/atMention/backlog）各存一份到 `tmp/prompt-before/`，改后同样存 `tmp/prompt-after/`，逐块 diff。预计：无新增「工具名 + 括号参数」的散文；`wait` 相关词 0 处；`conversation_state` 0 处。
2. **自动断言**（进 CI）：
   - `profiles/**` 与 `src/**` 的提示词字面量里不出现 `op=`、`timeoutMs=`、`throughSeq=`（模板变量除外）；
   - 每个 `{{...}}` 都能在注册表找到定义；
   - 渲染结果长度落在预算内（wake ≤ 8000，reminder ≤ 600）。
3. **人工过一遍**（只读模型视角）：新提示词里还能不能感觉到「你在教我怎么用工具」？目标是读起来像「你在告诉我是谁、现在发生了什么、我有哪些动作」，而不是操作手册。
4. **回归**：`test-prompt-registry`、`test-core-prompt-blocks`、`test-prompt-blocks` 三个脚本必须同步改断言（它们现在校验的就是被删掉的那些块与文本）。

---

## 11. 遗留问题（需要你定的两点）

1. **`core-turn` 是否每个唤醒都注入**：它 260 字符，稳态每回合都占。替代方案是只在首轮与会话重置后注入（成本更低，但模型可能忘）。我倾向「每回合都注入」——它是新契约的唯一入口，省这点钱不值得。
2. **`{{act.wait}}` 过渡期**：如果 P2 一次性删干净，就没有过渡期；如果允许一个版本的影子期，`{{act.wait}}` 可以保留给「等特定的人」场景（`triggers.speakerIds` 仍需一个等待语义）。需要你确认「等特定的人」在新契约下怎么表达：并入 `deferred(onEvent="speaker:xxx")`，还是保留一个独立的「守候」语义。

---

## 12. 平台侧重划对这份清单的影响（v0.3 增补）

设计文档 §12 定了「文本按归属分层」，并决定**改名、不留旧名**。本文正文写于 v0.2，仍用旧名；按下表读：

| 本文里的写法 | v0.3 的实际文件 | 说明 |
|---|---|---|
| `profiles/platforms/qq/prompt.md` | `mechanics.md` | 只剩 `resident` + `ondemand` 两段 |
| `prompt.md` 的 `boot` 段 | **不存在** | 整段删除（本文 D4 已列 1734 字符），协议事实进核心 `core-actions` + 工具描述 |
| `profiles/platforms/qq/behavior.md` | `style.md` | 只留语感与策略 |
| `behavior.md` 的【等、回与沉睡前观察】 | **不存在** | 整段删除（本文 D5 已列 1329 字符） |
| （新增） | `profiles/platforms/qq/lexicon.yml` | `endPhrases` 等词表；**不是提示词**，不进渲染 |
| `platform.yml` 的 `prompt.active` / `behavior.prompt` | 分别指向 `mechanics.md` / `style.md` | P2 同批改；旧名不做兼容读取 |

**受影响的条目**：

1. **§3 删除清单**：平台侧除 D4（`boot` 整段）、D5（等待段）外，`ondemand` 里的 9 条 op 用法（1918 字符）也一并删——它们和 `boot` 是同一份操作手册的按需部分。删除后 `mechanics.md` 的 `ondemand` 只剩【学习群友策略】这类策略句（已移到 `style.md`），实际 `ondemand` 只留「内容形态」相关的事实补充。
2. **§4 M2（resident 的 4 处工具名）**：不只改写成变量，还要把「搜索工具怎么用」整段移出平台侧——`prompt.md:10` 那张萌娘百科 REST URL 属于搜索工具的站点适配，进核心工具描述。
3. **§4 M3（分条与节奏）**：机制句（「一条一个意思」）进核心 `outbox.md`；风格句（「别一次倒三段」）进 `style.md`。
4. **§5 N5（`behavior.md` 新增一句）**：落到 `style.md` 的【像真人一样漏看/迟到/离场】开头。
5. **§9「明确不动的部分」**：其中「所有说话风格 / 主体性 / 反 AI 味 / 该不该说段」**仍然不动内容**，但**位置变了**（在 `style.md` 里）。

**体积重算（平台侧）**：9775 → 约 3200 字符。

| 去向 | 字符 |
|---|---|
| `mechanics.md`（场景事实约 500 + 认人事实约 350 + 内容形态约 450） | ≈ 1300 |
| `style.md`（反 AI 味、主体性、该说/不该说、主动开话题、分条风格、漏看迟到、记忆卫生、群聊策略） | ≈ 1900 |
| 删除（`boot` 1734 + `ondemand` 工具用法 1918 + 等待段 1329 + 散落工具句约 1120） | ≈ 6100 |
| 移入核心（操作即动作 229、发送禁令 194、分条机制句约 50） | ≈ 470 |

**验证方法补两条**（接 §10）：

- 平台侧 lint：`profiles/platforms/**/*.{md,yml}` 不得出现 `op=`、`（op=`、`timeoutMs`、`throughSeq`；
- 空平台测试：只有一个 `platform.yml` 的最小平台能渲染出中性提示词（无工具名、无平台词、< 4000 字符），见设计文档 §12.6 闸 2。

**与 §11 两个遗留问题的关系**：第 1 个（`core-turn` 是否每回合注入）不受影响；第 2 个（`{{act.wait}}` 与「等特定的人」）在新契约下更倾向并入 `deferred(onEvent="speaker:xxx")`——因为「等某个人」本质是「事件驱动的延后」，不是「在回合里挂着」。

