# 唤醒准入模型：发言许可（admission grant）

状态：**✅ 已实现**（`src/session/admission.mjs`；`openTurn()` / `checkSend()` 已接进 `src/bridge.js` 的回合前与出站处）。本文记「为什么这么设计」与实施细节。
读者：改准入、排程、唤醒、发送、静默、调度内核的人；现行口径的简版见 `SESSION_SUBSYSTEM.md` §4。
范围：本文只负责**准入**（能不能开始一轮、这条能不能发出去）；会话模型整体（身份、行为、节奏、管道）见 `docs/design/SESSION_UNIFICATION.md`，两处冲突时以本文的准入部分为准。

> **本方案的核心主张**：准入不再按「唤醒原因」分类，而是**按会话状态签发一次「发言许可」，
> 发送端只认许可**。新增唤醒机制或新增发送通道都**不需要**再更新任何准入判断——
> 没有许可就是发不出去（失败关闭），且必然留日志。

---

## 0. 结论

「关掉主动后群里仍会自己开口」不是某一条原因登记错了，而是**准入的判据选错了**：

> 现行准入把「唤醒原因的字符串」当成分类键，而原因字符串描述的是**触发源**（谁的消息、哪个定时器），
> 不是**这一轮该不该开口**。凡是能被解释成「别人发过消息」的路径都会被登记成 `passive`，
> 于是关掉主动也拦不住。

近两周三次修复，每次只把出问题的那**一条**原因从 `passive` 挪到 `proactive`，判据没动；
五天后的新路径（`backlog`）按同一套错误判据登记，问题一模一样复发。

**根治的办法不是改判据的取值，而是取消这个分类键。** 改成：

| 环节 | 谁决定 | 依据 | 数量 |
| --- | --- | --- | --- |
| 签发（回合开始前） | `openTurn()` | 这个会话允许哪一档：主动名单放行 → **主动档**（判定保持现状）；只开被动 → **直接档**（只认确定性信号） | **1 处** |
| 校验（每次出站） | `captureSendGuard()` → `sendAllowed()` → `checkSend()` | 手里有没有该会话的有效许可、要发到哪个会话 | **1 处** |

没有许可 → 不开口，也不启动回合（已按此实现）。判据里**不出现 reason**：分档由**会话的主动名单**决定，
不由「唤醒原因字符串」决定。

两档的界限（2026-11-20 用户口径）：

| 会话状态 | 允许的开口方式 |
| --- | --- |
| 主动放行 | **判定保持现状**：概率、积压、静默结束、成员变动、被问到的启发式……全部照旧可以用来开一轮 |
| 只开被动 | **只认确定性指向**：私聊、直接 @、引用它、配置关键词；启发式（觉得像在问它）、昵称子串、积压、静默结束、概率一律不算 |

别家怎么做、与本方案是否一致，见 §12（调研旁证，不改结论）。

---

## 1. 现象与证据

> 以下是 0.4.2 之前的现场记录：日志行首的模式前缀、`WAKE_REASON_AXES` 与 `wakeAccessAxis()`
> 都已随旧准入轴删除，保留原文只为复盘；现行准入见 §4。

### 1.1 复现事实

| 主动 | 被动 | 期望 | 实际 |
| --- | --- | --- | --- |
| 关 | 关 | 不回复 | ✅ 不回复 |
| 关 | 开 | 只在有人直接找它时才回 | ❌ `qq:group:1073929920`、`qq:group:825557697` 会自己开口 |
| 关 | 开 | 同上 | ✅ 私聊正常 |

### 1.2 调度日志实证（`state/bridge.log`）

```
19:24:57 [bridge] qq:group:825557697 积压 3 条且无人点名、安静窗口已过，补一次唤醒
19:24:57 [bridge] 计划唤醒 qq:group:825557697（backlog·ambient），4.0s 后发送
19:25:01 [bridge] 唤醒 qq:group:825557697（backlog）
19:25:07 [bridge] 工具统一发送 qq:group:825557697: 成功 1/1 条
```

叫醒它的是 `backlog`（积压触达）。旧模型里这条原因被 `WAKE_REASON_AXES` 登记成 `passive`，
守门函数 `wakeAccessAxis('backlog') === 'passive'` 于是放行，主动轴从未被查询——分类表本身就是漏点。
现行模型里没有这张表：`backlog` 在范围层走被动轴（§4），只开被动的会话不会因积压开回合。

同一份日志证明主动轴本身是生效的，排除「概率触发」：

```
16:28:19 … 跳过计划唤醒 qq:group:1073929920（probability）：会话未授权主动行为
19:37:41 … 跳过计划唤醒 qq:group:685579953（probability）：会话未授权主动行为
```

第二类漏洞同样有实证：`question` 由启发式 `isDirectedAtAi`（`src/bridge.js:14190-14204`，正则含
`菜/强/弱/比.*强/怎么不说话/人呢`）判定，会把闲聊判成「在问它」。AI 自己在台账里记了：

```
16:44:27 补发繁忙期间积压的唤醒：question（合并 20 次机会）
16:56:44 AI 内部输出：这轮唤醒是"提问"误判旧消息触发的，群里其实没有新问题
```

### 1.3 配置现状（`state/sessions/defaults.json`）

| 轴 | 模式 | 名单 |
| --- | --- | --- |
| `passive` | `deny` | `qq:group:1054824508`（黑名单，只拒这一个） |
| `proactive` | `allow` | `qq:private:2897715886`、`qq:group:903621673`、`qq:private:3982565578`、`qq:group:1124197819`（白名单，只允许这四个） |

涉事两群正是「被动允许、主动拒绝」。会话档案里的 `wake.config.probability: 0.05` 由 AI 自己通过
`conversation_state(op=set_wake_config)` 写入，与本问题无关——那条路径已被正确拦下。

---

## 2. 为什么「改了多次还会复发」

| 提交 | 日期 | 动作 | 结果 |
| --- | --- | --- | --- |
| `85918af` | 2026-11-11（D20） | 主动准入收口到投递闸门，新增 `WAKE_REASON_AXES`，写死 `silenceEnded: 'passive'` | 引入分类**表**，同时埋下第一条错判 |
| `92ff493` | 2026-11-11（D23） | `probability` 从 `passive` 改到 `proactive`，台账写明「此前登记为 passive，导致关掉主动后仍可能自己开口」 | **只挪了一条**，判据未动 |
| `f8b5f91` | 2026-11-16（0.2.1） | 新增 `backlog: 'passive'`，注释理由「触发源仍是别人发来的消息，只是没有直接指向 bot」 | 五天前同一个病原地复发 |

`f8b5f91` 的注释是最关键的证据：登记者不是随手写错，而是按一条**成文的错误判据**做的决定——
「触发源是别人的消息，所以算被动」。这条判据与 `backlog` 的实际行为（没人等它回答，是 bridge
自己的定时器决定要不要说一句）无关。只要这条判据还在，第三、第四个 `backlog` 必然出现。

---

## 3. 根因

本节与 §1 记录的是 0.4.2 之前的代码位置与日志；其中提到的分类表、两轴守门函数与内联数组均已删除，
现在用来解释「为什么会反复复发」，不是现行代码地图。现行位置见 §6。

### 3.1 根因 A：分类键选错——按「触发源」而不是「谁决定开口」

| 原因 | 触发源 | 谁决定开口 | 现登记 | 应为 |
| --- | --- | --- | --- | --- |
| `backlog` | 别人发过消息（已处理） | bridge 定时器决定「要不要冒个泡」 | passive ❌ | 主动 |
| `silenceEnded` | 静默期间攒的消息 | 静默结束定时器决定补一次 | passive ❌ | 主动 |
| `probability` | 随机数 | bot 自己 | proactive ✅（D23 修过） | 主动 |
| `memberJoin`/`memberLeave` | 群系统事件 | bot 要不要反应 | proactive ✅ | 主动 |

`backlog` 与 `silenceEnded` 是同一个错误的两份拷贝。

### 3.2 根因 B：一个字符串被五张表 + 三处内联数组分别解读

| 表 | 位置 | 用途 |
| --- | --- | --- |
| `WAKE_REASON_AXES` | `src/session/access.mjs:133-161` | 准入轴 |
| `wakeAccessAxis()` | `src/session/access.mjs:167-171` | 取冒号前基名，未登记按 `proactive` |
| `DIRECT_WAKE_REASONS` / `CLOCK_WAKE_REASONS` | `src/scheduling/policy.mjs:10`、`:17` | 投递档位 `tierOf` |
| `WAKE_PRIORITY` | `src/bridge.js:16333-16350` | 合批优先级（`backlog: 5`；`probability` 未登记 = 0） |
| `TIMER_WAKE_REASONS` / `isTimerWakeReason` | `src/bridge.js:16361-16364` | 繁忙暂存后是否补发 |
| `manualSilenceStageForReason` | `src/manual-silence.mjs:152-157` | 手动静默停在哪一环 |
| 内联数组 ×3 | `src/bridge.js:16102`、`16117`、`16383` | 直接类原因硬编码 |

新增原因要同步 5+3 处，漏一处**不报错**，只会安静走兜底分支。

### 3.3 根因 C：准入判断散成 46 处，且两根轴不在同一层

- 被动轴在投递函数 `deliverPromptNow`（`src/bridge.js:14502`，第 14503 行）与入站（`17022`、`17072`）。
- 主动轴在**每个调用方**：`sendWakePromptV2Impl`(16129)、`scheduleWakeV2`(16373)、`flushQueue`(5390)、
  `setupSleepTimerV2Impl`(16533-16535)、`scheduleReplyCheckV2`(16261)、
  `scheduleProactiveCheckV2Impl`(16605/16618)、`/api/socialV2/wake`(9501)……
- `src` 内 `passiveAllowed(` / `proactiveAllowed(` 共 **46 处**调用（bridge.js：5385、5390、5726、8812、
  8924、9501、9631、9754、9866、10139、10248、10319、11134、11751、11781、11875、12966、13089、
  13187、13425、14503、14725、14746、15787、15815、16122、16129、16261、16369、16373、16533、
  16535、16586、16605、16618、16757、16855、17022、17072、17321、17562、17569、18197）。

### 3.4 根因 D：发送端早有统一闸门，但判据停在被动轴

这一点必须说清，因为它决定了「只禁发送端」为什么不够：

- `captureSendGuard(key)`（`src/bridge.js:12962`）已经是「临发前再校验」的统一守卫，被 9 个底层
  出口取用（3019 语音、3162/3238/3312 图片/文件、12157 `sendToQQ`、12389 `sendBurstToQQ`、
  12923 `sendMessagesV2`、13003 插件出站、9899）。
- 它现在只校验 `passiveAllowed(key)` + 策略/会话漂移（12966-12968）。
- 所以在「被动允许、主动拒绝」的群里，**发送端一律放行**——闸门在，判据错。

### 3.5 根因 E：拒绝是静默的

46 处里多数是 `if (...) return;` 不记日志。`16:28:19` 那条「跳过计划唤醒（probability）：会话
未授权主动行为」说明**只有写了日志的那一处**才可观测；`backlog` 从未被拦，也就永远没有拒绝日志，
问题只能靠用户「觉得它又自己说话了」才发现。

### 3.6 旁证：代码之外的固化

| 位置 | 固化方式 |
| --- | --- |
| `scripts/test-session-proactive.mjs` 用例④ | 只断言 `probability` 归 proactive，不断言 `backlog`/`silenceEnded` |
| 同文件用例⑤ | 正则扫 reason 字面量，只断言「必须在表里登记」——保登记、不保语义 |
| 同文件用例⑥⑦ | 静态切片断言闸门代码片段存在 |
| `scripts/test-scheduling.mjs:169` | 断言 `tierOf('backlog')==='ambient'`（档位，与准入无关） |
| `docs/spec/SESSION_SUBSYSTEM.md` §4.3 表（第 193 行） | 仍把 `probability` 列在 `passive`，文档已漂移（已修：0.4.2 起该节改为范围 / 许可 / 节奏，不再有分类表） |

### 3.7 一句话总结

> 准入有 **一个键（原因字符串）、五张表、46 个调用点、零个必填契约**，而唯一真正的收敛点
> （`captureSendGuard`）用的是另一套判据（会话被动名单）。任何「修一条登记」都只是把错误搬一处。

---

## 4. 模型与实现

### 4.1 三条不变式

1. **开口需要许可**：任何一条发往会话 X 的消息，必须持有 X 的有效许可；没有就是发不出去。
2. **许可是数据**：由回合开始前**按会话状态**签发一次，随回合传递；签发与校验都不看唤醒原因。
3. **判据只看状态**：主动名单放行 → 主动档（判定保持现状）；只开被动 → 直接档，且必须存在「未回应的、确定性指向它的入站」（私聊 / @ / 引用 / 关键词）；两者都不成立 → 拒绝，回合不启动。

### 4.2 许可的形状

```js
// src/session/admission.mjs
grant = {
  id,          // 本轮标识；同一会话开新回合后旧许可自动作废
  key,         // 绑会话
  axis,        // 'active' 主动档 / 'directed' 直接档 / 'operator' 操作者通道
  basis,       // 仅 directed：{seq, kind:'private'|'at'|'quote'|'keyword'}
  issuedAt, ttl,
  generation,  // 名单/档案变更即递增，老许可全部失效
}
```

不存会话档案、不落盘：许可只在内存里活一轮。三个常量：

| 常量 | 值 | 作用 |
| --- | --- | --- |
| `GRANT_TTL_MS` | 20 分钟 | 兜住回合挂死（工具阻塞、模型无响应）时的残留许可 |
| `BASIS_TTL_MS` | 30 分钟 | 几小时前没人理的 @ 不该在积压唤醒时被当成「现在在找它」 |
| `DIRECT_KINDS` | `private`/`at`/`quote`/`keyword` | 唯一构成「直接依据」的四类 |

### 4.3 签发（唯一）：`openTurn`

签发点在**唯一投递出口** `deliverPromptNow`（`src/bridge.js`，约 14500 行）里、真正把 prompt 交给 Agent 之前。
所有 wake/scheduled/v1/插件路径最终都经过它（`deliverPrompt` → `processPromptQueue` → `deliverPromptNow`），
因此它是天然的回合起点。

```
openTurn({key, st, snapshot, readThrough, operator, silent, blocked}):
  blocked（普通 agent 会话不是主人/管理员私聊） → denied_behavior
  silent（静默模式）                          → denied_silent
  operator（调用方显式声明）                   → axis:'operator'
  两个名单都拒绝                               → denied_both
  主动名单放行                                 → axis:'active'（判定保持现状）
  有未回应的直接依据                           → axis:'directed'，basis = 最早那条
  否则                                        → denied_directed，回合不启动
```

拒绝即**不投递**（「未授权会话不应启动回合」是硬指标），只记日志：

```
[admission] 拒绝本轮 qq:group:825557697 code=denied_directed reason=backlog
[admission] 签发 qq:group:825557697 axis=directed basis=at seq=12345 reason=atMention
```

因此 `backlog` / `silenceEnded` / `probability` / 将来任何新机制**都不需要登记**：主动名单不放行就拿不到主动档，
没有确定性指向就拿不到直接档，两条都不成立就不签发——bug 在结构上不可能再出现。

### 4.4 校验（唯一）：`captureSendGuard` → `sendAllowed` → `checkSend`

```
checkSend(grant, target):
  会话标识解析不出平台段            → denied_invalid_key（写法问题，不是权限问题）
  没有许可                          → no_grant
  grant.generation 变化             → superseded（名单热更）
  不是当前这一轮                     → superseded（同一会话开了新回合）
  超过 TTL                          → expired
  target !== grant.key              → denied_target
```

- `checkSend` 只读许可本身，**不调用 `resolveAccess`**：名单在签发那一刻已经算过，热更由 `generation` 覆盖。
- 跨会话发送需要主动档 / 操作者通道：agent 的出站工具带的是本会话 agentToken，结构上发不到别的会话；
  真正跨会话只有操作者通道（`/say`、定时任务、owner 托付）。
- 语音、图片、文件、合并转发、拍一拍、插件出站都在这 9 个下层出口上，因此**新增发送通道只要走出口就自动受控**。
- 只读端点（看合并转发、读授权、取图片、请求唤醒）不发送内容，只查范围 `canEverRun`。

### 4.5 直接依据（决定性判据）

`pendingDirectedBasis(st, readThrough)` = 该会话未回应区间里**最早的一条**带确定性指向的入站。
指向在**入站时**标注一次（`classifyDirect`，写进消息对象的 `direct` 字段），因为只有那里同时握有原文、
引用关系、@ 列表与会话配置；准入层只读这个标注，不再重新解析文本。

| `direct` | 直接档是否认 | 说明 |
| --- | --- | --- |
| `private` | ✅ | 一对一，天然指向它 |
| `at` | ✅ | 直接 @ 它（`selfMentionedV2`） |
| `quote` | ✅ | 引用它的消息（`quoteTargetIsSelf`），等价于 @ 它 |
| `keyword` | ✅ | 命中该会话显式配置的关键词（`matchKeywordTrigger`） |
| —— | ❌ 归主动档 | `question` 启发式（`isDirectedAtAi` 宽正则，已实证误判） |
| —— | ❌ 归主动档 | `nameMention` 登录昵称子串（关键词表已覆盖昵称变体） |
| —— | ❌ 归主动档 | `anyMessage` 广谱开启（想让某群「什么都说」，正确做法是加进主动名单） |
| —— | ❌ 归主动档 | `backlog` / `silenceEnded` / `probability` / 成员变动 / 定时器 |

「尚未回应」= `readThroughSeqV2` 算出的已处理水位之后的区间，不新造状态。

### 4.6 操作者通道

定时任务、控制台手动唤醒、`/say`、owner 托付、桥自己的系统回执（命令被拒的提示等）不是 AI 发言，
由调用方显式声明（`{operator: true}` 或 `{silent: true}`）。它们不参与两档判定，但：

- 目标必须在范围内（`canEverRun`），否则不发；`sendSystemNotice` 与 `sayToGroup` 都先查这一步。
- `scheduleWakeV2` 把 operator 存在 `st.pendingWakeOperator`，合批（reason 会被升级替换）后仍能带到投递。
- 操作者通道**不覆盖**正在进行的回合：已有未过期许可时直接复用（`reused: true`），
  否则「回合内的系统回执」会把 AI 手上的许可顶成 `superseded`。
- **owner 私聊在范围层永久豁免**：`canEverRun()` 对「配置里的 owner 解析出的私聊」恒为真。
  它是运维通道，不是受众：配置写坏、名单写错、平台文件读坏时，owner 必须还能收到「为什么没回」。
  豁免只发生在**范围**这一层——发什么仍受其余规则约束（系统回执走操作者通道，AI 自由发言仍要许可），
  且目标只能是配置里的 owner，不接受外部指定的会话。每次豁免发送记一行
  `[admission] 范围豁免 owner 私聊 reason=system_notice`。

### 4.7 过期、续期与重签

| 场景 | 处理 |
| --- | --- |
| 回合正常结束 | **不立刻作废**：等出站静默 5 秒（`releaseTurnWhenIdle`）后作废。收尾的自动转发、分条发送每次成功都会把计时器推后 |
| 投递没能开始（受理失败/异常） | 不会再有回合结束事件，当场 `releaseTurn` |
| 回合超时/租约过期 | 许可作废；迟到输出被 `expired`/`superseded` 拒绝 |
| 繁忙暂存补投、DSH 断线补投（`flushQueue`） | **重新签发**，不继承旧许可；补投前不再自查 |
| 名单/档案变更 | `rescheduleWakeTimersAfterAccessChange()` → `bumpGeneration()`：在途许可全失效（本轮剩余出站一律拒绝），下一回合重新签发 |
| 控制台「测试发送」 | 操作者通道 + 审计（人工操作） |

### 4.8 拒绝必须可见

统一格式落 `state/bridge.log`：

```
[admission] 拒绝本轮 qq:group:825557697 code=denied_directed reason=backlog
[admission] 签发 qq:group:825557697 axis=active reason=probability
[admission] 拒绝发送 qq:group:825557697 code=no_grant
```

这是防止下一次「静默绕过」的唯一可观测手段。

## 5. 为什么这能终止复发

| 未来变化 | 旧结构（现状 / origin 方案） | 许可制 |
| --- | --- | --- |
| 新增一个唤醒原因（如「群相册更新」） | 必须在 5 张表 + 3 处内联数组里登记准入轴，漏了照旧绕过；`origin` 方案要求调用方记得传值 | **什么都不用做**：主动名单不放行 → 拿不到主动档；没有确定性指向 → 拿不到直接档 |
| 新增一条发送通道（如「发红包」「发位置」） | 要自己记得判 `passiveAllowed`，漏了就是旁路 | 只要走 `captureSendGuard` 出口就自动受控；不走出口由静态用例兜住 |
| 新增一个「回合」入口 | 要在那里重复一遍准入 | 必须走 `deliverPromptNow` 才拿得到许可；绕开它 → 没有许可 → 发不出去 |
| 改了某个原因的归类 | 改表，可能改错，没人发现 | 原因不再参与准入，归类只影响档位/优先级 |
| 想让某个群「什么消息都回」 | 在会话里开 `anyMessage`（只开被动时会被拒，容易反复困惑） | 把它加进主动名单——这是唯一的表达方式 |
| 改了主动名单 | 各处判据各自生效，长回合里行为不一致 | 老许可按 `generation` 失效，下一回合按新快照签发——算「谁能说话」的地方仍然只有一个 |

一句话：**从「每个入口都要记得判一次」变成「不持有许可就出不去」**。

---

## 6. 落地后的路径

| 位置 | 处理 |
| --- | --- |
| `deliverPromptNow` | `openTurn` 签发；拒绝即 `return {ok:false, error:code}`（回合不启动） |
| `processPromptQueue` 的 `finally` | `releaseTurnWhenDrained(key)`：回合结束不立刻作废，等这个会话的出站队列排空（`outbox.whenIdle`）再 `releaseTurn(key, grantId)`——分条是后台投递的，早撤许可会让第 2 条起被判 `no_grant` |
| `captureSendGuard` | `sendAllowed(key)` → `checkSend` + 会话/模式漂移检查 |
| `sendWakePromptV2Impl` | 两轴闸门**已删**（签发点已裁决）；只留手动静默、定时静默、档位与预算 |
| `scheduleWakeV2` | 两轴闸门**已删**；只做粗筛与合批，operator 标记随定时器传递 |
| `flushQueue` | 两轴闸门**已删**（注释说明补投与首次投递同一判定） |
| `rescheduleWakeTimersAfterAccessChange` | 首行 `bumpGeneration()`，其余照旧重排 |
| 排程侧（回复检查、主动检查、潜水定时器、一代随机触发） | 统一用 `canStartUnprompted(key, state)` 粗筛，不构成授权 |
| 入站过滤、建会话、补收目标、成员事件、内置命令 acl | `canEverRun(key, state)` |
| MCP / HTTP 发送入口（10 处） | `sendAllowed(key)`；跨会话用 `sendAllowed(key, targetKey)` |
| 只读端点（forward-message、authorize/read、images/message、wake） | `canEverRun(key, state)` |
| `/api/access` 与会话详情 PATCH | `rescheduleWakeTimersAfterAccessChange()` → `bumpGeneration()` |
| `WAKE_REASON_AXES` / `wakeAccessAxis` | **已删除**（`src/session/access.mjs`）；reason 只留档位与合批优先级 |
| `passiveAllowed` / `proactiveAllowed` / `profileAccessAllowed` / `schedulerTargetAllowed` | **已删除**（`grep` 无结果） |

---

## 7. 实施批次

顺序不可颠倒：**先签发、后校验**（反过来会让所有出站都没有许可，全站停发）。G6 是另一层（「现在合不合适开口」），由 `docs/design/SESSION_UNIFICATION.md` §6 的 `pace` 承接。

下表是落地时的实施顺序记录（每批完成即上线，G6 未做）。

| 批次 | 内容 | 结果 |
| --- | --- | --- |
| G0 | `src/session/admission.mjs` + `scripts/test-admission.mjs`（零行为变化） | 完成，10/10 |
| G1 | 入站标注 `direct`；`selfMentionedV2`/`classifyDirect`/`matchKeywordTrigger` 收口 | 完成，基线全绿 |
| G2 | `deliverPromptNow` 内 `openTurn` 预演（只记日志） | 完成，行为不变 |
| G3 | `captureSendGuard` → `checkSend`；签发转正式（拒绝即不开回合） | 完成 |
| G4 | 删除 46 处散判与两张闸门表、内联数组；测试改造 | 完成 |
| G5 | 文档同步、CHANGELOG、真实场景复核 | 完成 |
| G6 | 抑制层（静默时段/日上限/概率冷却） | **不做**，需要时另立方案 |

## 8. 验收清单

结构项由测试守护（`scripts/test-admission.mjs`、`scripts/test-session-proactive.mjs`、`scripts/test-audit-bridge.mjs`）；
行为项需要真机跑一段时间后对照日志。

结构（已由测试守护）：

- [x] `grep -r "WAKE_REASON_AXES\|wakeAccessAxis" src/` 无结果
- [x] `grep -r "passiveAllowed\|proactiveAllowed\|profileAccessAllowed\|schedulerTargetAllowed" src/` 无结果
- [x] `openTurn(` 只在 `deliverPromptNow` 内出现；`checkSend(` 只经 `sendAllowed` 调用
- [x] `checkSend()` 内部不出现 `resolveAccess`（只读许可本身）
- [x] 名单热更（`bumpGeneration`）后，在途许可的出站全部被拒（`test-audit-bridge` 的队列用例）
- [x] 主动名单为空时，`backlog`/`probability`/`silenceEnded`/`roleRefresh`/`memberJoin` 都不开回合（`test-session-proactive` ⑦）
- [x] 同一会话塞一条 `direct:'at'` 的未回应入站后，`atMention` 能开回合（同上）
- [x] 操作者通道（`{operator:true}`）不受两档限制，但目标必须在范围内
- [x] 只读端点用 `canEverRun`，不要求许可（`test-quote-forward`）

行为（真机验证，`state/bridge.log`）：

- [ ] 「主动关、被动开」的两个群：无人点名的消息只产生 `[admission] 拒绝本轮 … code=denied_directed`，
      **没有任何 `工具统一发送`**；没有新的 AI 内部输出（回合未启动）
- [ ] 同群有人 @ / 引用 / 说关键词 / 私聊：`[admission] 签发 … axis=directed basis=at|quote|keyword|private`，随后正常发送
- [ ] 同群里「看着像在问它」的闲聊：唤不出它，日志为 `denied_directed`
- [ ] 主动放行的会话：概率、积压、静默结束、成员变动造成的唤醒与发送与改造前一致
- [ ] 两轴都关：任何路径都不启动回合、不发送，每次拒绝都有日志
- [ ] 定时任务发往未授权会话：任务标记「跳过」并通知创建者

回归命令：

```bash
node scripts/test-admission.mjs
node scripts/test-session-proactive.mjs
node scripts/test-session-access.mjs
node scripts/test-manual-silence.mjs
node scripts/test-scheduling.mjs
node scripts/test-qq-inbound.mjs
node scripts/test-audit-bridge.mjs
node scripts/test-integration-v030.mjs
```

## 9. 明确不做的事

- **不**在发送端「再补一层判断」：发送端只认许可，不重算语义；否则就是双链路。
- **不**引入每会话三态（继承/允许/拒绝）：全局名单 + 许可已经能表达全部语义。
- **不**用许可限制条数：许可只回答「能不能开口」，说几句由行为层预算负责。
- **不**保留 `WAKE_REASON_AXES` 兼容别名、不为未知原因保留 `passive` 兜底。
- **不**在准入层做「现在合不合适开口」的抑制（静默时段、日上限、对方刚说完就先别插嘴、概率冷却）：
  那是行为层的 G6，与许可正交；混进来会让「有没有许可」重新变成多选题。
- **不**在生产留「只记日志不拦截」的灰度开关；对照验证放在 G0 的只读诊断脚本里。
- **不**动 `state/sessions/defaults.json` 的现有名单（那是用户配置）。

## 10. 风险与回滚

| 风险 | 影响 | 处置 |
| --- | --- | --- |
| 校验先于签发上线 → 全部出站无许可 | **全站停发** | 批次顺序强制：先签发后校验；本次实施也按 G2（预演签发）→ G3（正式校验）落地 |
| 许可 TTL 短于实际回合时长 | 半路输出被拒 | TTL 取现有 `TURN_BUSY_LEASE_MS` 上限；超时即视为回合死亡（与现状一致） |
| 被动依据「新鲜度」判定与游标不一致 | 该回的没回 / 不该回的回了 | 复用 `MESSAGE_PACING.md` 的 `seq > lastAck` 口径，不新造状态 |
| 长回合中途名单热更 | 输出被拒 | `generation` 失效 → 拒绝并记日志；不自动重签（避免「静默换判据」） |
| 跨会话发送只靠 agentToken 隔离 | 若将来给 agent 开跨会话工具，需要主动档许可 | 现在 `checkSend` 直接要求 `target === grant.key`；跨会话一律走操作者通道 |
| 插件只传 `wakeReason` | 不再影响准入，插件照常触发，但能否开口取决于依据 | 插件文档同步；这是一次性不兼容，不留兼容层 |

回滚：G0–G4 每批独立提交；G3 的删表单独提交。G2 出问题可只回退 G2（此时 G1 已生效，
签发照常进行，只是校验退回旧判据）。

## 11. 定下来的取舍

**已定（2026-11-20 用户口径）**

1. 方向：许可制——回合前签发一次、出站处校验一次，不再按唤醒原因分类。
2. 未授权会话**不启动回合**（省 token 是硬指标，不是「跑了但不说」）。
3. 许可**绑会话**；往别的会话发言另算。
4. 分档口径：**主动放行时判定保持现状**；**只开被动时只允许直接 @ 与关键词**，
   启发式（觉得像在问它）一律视为主动侧行为。
5. **校验只读许可**：`checkSend` 不回头查名单；名单热更靠 `generation` 失效（采纳自 §12.4 第 2 条）。
   跨会话快照（设计稿里的 `activeTargets`）没有实现：agent 结构上只能发回本会话，跨会话是操作者通道的事（D-001）。
6. **抑制层不进准入**：静默时段 / 日上限 / 对方刚说完先别插嘴 / 概率冷却单列为 G6，
   另行批准（采纳自 §12.4 第 3 条）。
7. **操作者通道由调用方声明**（`{operator:true}` / `{silent:true}`），不再从 reason 字符串反推——否则又回到按原因分类。
8. **范围与发言分开**：`canEverRun` 只读被动名单（哪些会话归桥接管）；`canStartUnprompted` 只读主动名单（值不值得排下一次）。
9. **普通 agent 会话只能在主人/管理员私聊开口**：与名单正交，`openTurn` 用 `blocked` 单列 `denied_behavior`。

**实现时定下的取舍**

1. **「引用它」与「私聊」是否等同直接 @**：本文按「是」落地——引用是 @ 的等价指向，私聊天然一对一。
   若你认为引用太宽，可只留 `at` 与 `keyword`。
2. **昵称子串（`nameMention`）归主动档**：理由是你的关键词表里已有小鲸鱼 / DeepSeek / DS / 大肥鱼
   等昵称变体，等于「叫名字」已被关键词覆盖，故名字子串匹配不进直接档。
3. **静默期间被 @ 的消息，静默结束时是否补回**：按「未回应队列」判定会**自然补回**（静默期消息未 ack）。
   若你希望不补，需要在静默期把它们标记为已处理——这是一条显式取舍，不是默认行为。
4. **只开被动的会话里 `wake.config.anyMessage` 是否算数**：本文按**不算**处理——想让它「什么消息都回」，
   正确做法是把该群加进主动名单，而不是在会话里开广谱触发器。

---

## 12. 参考：别家怎么处理「这条消息该不该回」

2026-11-20 调研（AstrBot 与 SurfCore 源码，只取与准入相关的部分）。

### 12.1 AstrBot：指向性写进事件，许可交给有序流水线

`AstrBot/astrbot/core/pipeline/stage_order.py:3-13` 是一条显式的准入链：

```
WakingCheckStage → WhitelistCheckStage → SessionStatusCheckStage
→ RateLimitStage → ContentSafetyCheckStage → PreProcess → Process → ResultDecorate → Respond
```

每层只做一件事，不通过就 `event.stop_event()`，后面全部不执行。

- **WakingCheckStage**（`AstrBot/astrbot/core/pipeline/waking_check/stage.py:19-242`）：只回答「这条消息有没有指向机器人」——
  被 `At` 自己、被 `Reply` 引用（`sender_id == self_id`）、`wake_prefix` 前缀、私聊、或某个插件 handler 的 filter 通过。
  结论写进两个事件字段 `event.is_wake` / `event.is_at_or_wake_command`（`platform/astr_message_event.py:53-56`）。
- 之后整条链路**只读这个标记**：`content_safety_check/stage.py:46`、`preprocess_stage/stage.py:117`、
  `process_stage/stage.py:58`、`process_stage/method/star_request.py:68`、`star/filter/command.py:192`。
  没有任何地方重新解析一遍「这条算不算在叫我」。
- **WhitelistCheckStage**（`whitelist_check/stage.py:11-71`）：总开关 → 空名单不检查 → 平台/管理员豁免 →
  不在名单就 `stop_event()`，并打一条**告诉人往哪里加 ID** 的日志。
- **SessionStatusCheckStage / RateLimitStage**：会话语义（启用/关闭）与频率（每窗口 N 条，`stall` 阻塞或
  `discard` 丢弃）各占一层，互不掺杂。
- **主动回复**只有一个函数：`builtin_stars/astrbot/group_chat_context.py:112-130` `need_active_reply()`，
  六行判完，调用点也只有一处（`builtin_stars/astrbot/main.py:214`）：

  ```python
  if not cfg["enable_active_reply"]: return False
  if event.get_message_type() != MessageType.GROUP_MESSAGE: return False
  if event.is_at_or_wake_command: return False      # 已经被叫到 → 绝不走主动
  if cfg["ar_whitelist"] and umo/group not in it: return False
  return random.random() < cfg["ar_possibility"]
  ```

  拿 `True` 就 `event.request_llm(...)` 直接开一轮。**配置里没有「唤醒原因」这个概念，更没有原因分类表。**

对照到本方案：

| AstrBot | 本文（许可制） |
| --- | --- |
| 入站算一次的 `event.is_at_or_wake_command` | 入站标注一次的 `directKind`（§4.5） |
| 没有「原因 → 轴」分类 | 删除 `WAKE_REASON_AXES`（§6） |
| 主动回复与「被叫到」用同一标记互斥 | 没有许可就不许开一轮（§4.3） |
| 白名单 / 会话启用 / 限流各占一层 | 签发看会话状态，校验只看许可 |
| 拒绝即 `stop_event()` | 拒绝即不投递 |

**同构之处正是本方案的主线**：指向性在入站算一次并写进状态，许可按会话签发，下游只读标记。
差别是 AstrBot 的标记是布尔（叫醒 / 没叫醒），我们的带 `axis`/`basis`——因为需要「主动档」这种
比「被叫醒」更宽的许可。

### 12.2 AstrBot 的两条教训（不学）

1. **插件 filter 能把 `is_wake` 置真**（`waking_check/stage.py:215-216`）却不会置 `is_at_or_wake_command`，
   两个标记各说各话。本文只留一个 `basis` 字段写清依据，不设第二套并行标记。
2. **主动开口没有任何抑制**：`possibility_reply` 对每条群消息独立掷骰，没有「刚说过话就先别插嘴」、
   没有日上限、没有静默时段。热闹群里这是最容易被投诉的形态。我们的 `probability: 0.05` 有同样风险，
   但那是行为层的事，不该由准入层解决（见 12.3）。

### 12.3 SurfCore 的 purpose-engine：许可之外的第二层

`surfcore-main/src/purpose-engine.js`（2284 行，零 import 纯逻辑）是同一作者上一代项目里「她该不该这时候
主动找主人」的实现。核心是单点闸门 `evaluatePurposeTick()`（第 321-345 行），返回结构固定：

```js
{ action: 'run' | 'wait', reason: 'quiet' | 'daily-max' | 'busy' | 'owner-active' | …, nextFireAt }
```

- 判据全来自 `env`（`enabled / modeOk / dshReady / paused / ownerAllowed / busy / friendOk /
  budgetBlocked / ownerIdleMs`），注释写明「都是便宜的状态，不读大文件」。
- 每个拒绝都带 `nextFireAt`（「什么时候再来看」），不是拒完就丢。
- 抑制条件成规模：静默时段 `23:30-08:30`、日上限 `dailyMax: 4`、最小/最大间隔、`ownerIdleMs < 30min`
  时「主人正在说话，先不打扰」、预算不足推 30 分钟。
- `markPurposeDelivered()` 的注释：「投递出去就先占今日次数（不管最后她有没有发消息，模型回合已经
  花钱了）」——与本方案「未授权会话不启动回合」是同一个算账口径。

它补上了本方案**故意不管**的一半：许可是「能不能开口」，这里是「现在合不合适开口」。两者正交，
不该混进一个判据。

### 12.4 据此对本文的三条建议

1. **无需改动**：§4.5 的 `directKind` 与 AstrBot 的 `is_at_or_wake_command` 是同一件事
   （入站算一次、下游只读）。这条可以从「设计选择」升级为「与同类框架一致」，减少评审争议。
2. **已采纳（后半条已落）**：AstrBot 全程只读事件标记，purpose-engine 也只读 `env`——校验时不该回查名单。
   实现里 `checkSend()` 只读许可本身、不调用 `resolveAccess`（§4.4）。设计稿还提出把「主动放行的会话集合」
   快照进许可（`activeTargets`），这一条**没有实现**：agent 的出站工具带的是本会话 agentToken，结构上发不到
   别的会话，跨会话本来只走操作者通道（D-001）。
3. **已采纳（2026-11-20）**：静默时段、日上限、`owner-active`、概率冷却属于「有许可也可以选择不说」，
   与本方案正交。写进路线是为了避免以后又争论「准入该不该管这个」。→ **已列为 §7 的 G6、§9 的「不做」**。