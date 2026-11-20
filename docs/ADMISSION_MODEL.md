# 唤醒准入模型：发言许可（admission grant）

状态：📝 方案待批准（2026-11-20 修订：方向已定为「许可制」，未改代码）。
读者：改准入、排程、唤醒、发送、静默、调度内核的人；先读 `SESSION_SUBSYSTEM.md` §4 了解现行两根轴。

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
| 签发（回合开始前） | `issueGrant()` | 会话状态：有没有「新鲜的、直接指向它的、尚未回应的入站」 | **1 处** |
| 校验（每次出站） | `captureSendGuard()` | 手里有没有该会话的有效许可 | **1 处** |

没有许可 → 不开口，也不启动回合。判据里**不出现 reason**。

---

## 1. 现象与证据

### 1.1 复现事实

| 主动 | 被动 | 期望 | 实际 |
| --- | --- | --- | --- |
| 关 | 关 | 不回复 | ✅ 不回复 |
| 关 | 开 | 只在有人直接找它时才回 | ❌ `qq:group:1073929920`、`qq:group:825557697` 会自己开口 |
| 关 | 开 | 同上 | ✅ 私聊正常 |

### 1.2 调度日志实证（`state/bridge.log`）

```
19:24:57 [bridge] [reserved2] qq:group:825557697 积压 3 条且无人点名、安静窗口已过，补一次唤醒
19:24:57 [bridge] [reserved2] 计划唤醒 qq:group:825557697（backlog·ambient），4.0s 后发送
19:25:01 [bridge] [reserved2] 唤醒 qq:group:825557697（backlog）
19:25:07 [bridge] [reserved2] 工具统一发送 qq:group:825557697: 成功 1/1 条
```

叫醒它的是 `backlog`（积压触达），在 `WAKE_REASON_AXES` 里登记为 `passive`，
所以守门函数 `wakeAccessAxis('backlog') === 'passive'`，主动轴从未被查询。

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
| `docs/SESSION_SUBSYSTEM.md` §4.3 表（第 193 行） | 仍把 `probability` 列在 `passive`，文档已漂移 |

### 3.7 一句话总结

> 准入有 **一个键（原因字符串）、五张表、46 个调用点、零个必填契约**，而唯一真正的收敛点
> （`captureSendGuard`）用的是另一套判据（会话被动名单）。任何「修一条登记」都只是把错误搬一处。

---

## 4. 目标模型：发言许可

### 4.1 三条不变式

1. **开口需要许可**：任何一条发往会话 X 的消息，必须持有 X 的有效许可；没有就是发不出去。
2. **许可是数据**：由回合开始前**按会话状态**签发一次，随回合传递；签发与校验都不看唤醒原因。
3. **判据只看状态**：这一轮凭什么开口 = 该会话此刻有没有「新鲜的、直接指向它的、尚未回应的入站」。
   有 → 被动许可；没有 → 需要主动许可（该会话主动名单放行才签发）。

### 4.2 许可的形状

```js
// src/session/admission.mjs
grant = {
  key,            // 绑会话（用户已确认：发给别的群另算）
  axis,           // 'passive' | 'proactive'
  basis,          // 被动：命中的入站依据 {seq, kind:'at'|'quote'|'name'|'keyword'|'private'}
                  // 主动：'timer' | 'event' | 'operator' | 'self'
  issuedAt, ttl,  // 有效期，默认取现有回合租约上限
  generation,     // 会话策略/名单/档案变更即递增，老许可自动失效
}
```

会话内维护 `activeGrant = { grant, expiresAt }`。**只有这一个入口能写**。

### 4.3 签发（唯一）：回合开始前

签发点放在**唯一投递出口** `deliverPromptNow`（`src/bridge.js:14502`）里、真正把 prompt 交给
Agent 之前。理由：所有 wake/scheduled/v1/插件路径最终都经过它（`deliverPrompt` 14679 →
14701 → `deliverPromptNow`），因此它是天然的回合起点。

```
issueGrant(key):
  if (!passiveAllowed(key) && !proactiveAllowed(key)) → 拒绝 denied_both（回合不启动）
  basis = pendingDirectedBasis(key)          // 见 4.5
  if (basis) → 签发 { axis:'passive', basis }        // 被动名单已由上面判过
  else if (proactiveAllowed(key)) → 签发 { axis:'proactive', basis:'timer' }
  else → 拒绝 denied_proactive（回合不启动）
```

拒绝即**不投递**（用户已确认「未授权会话不应启动回合」是硬指标），仅记日志 + 台账。
这样 `backlog` / `silenceEnded` / `probability` **不需要任何登记**：没有 directed 依据就拿不到
被动许可，主动名单不放行就不签发——bug 在结构上不可能再出现。

### 4.4 校验（唯一）：`captureSendGuard`

把 `captureSendGuard`（`src/bridge.js:12962`）的判据换成许可校验，保留原有的策略/会话漂移检查：

```
check(key, target = key):
  g = activeGrant(key)
  if (!g || expired(g) || g.generation !== generation()) → 拒绝 no_grant
  if (target !== key)：
      // 跨会话发言：目标会话另算（用户已确认）
      if (!proactiveAllowed(target)) → 拒绝 denied_target
  return ok
```

- 被动许可只允许发回它自己的会话；要往别的群发，需要目标会话的主动名单放行（与现有
  `10139` 的跨会话判定语义一致）。
- 主动许可不再单独作用：签发时已判过主动名单；校验时若名单被热更，`generation` 变化会让许可失效
  → 拒绝并重新走签发。
- 语音、图片、文件、合并转发、拍一拍、插件出站都在这 9 个出口上，因此**新增发送通道只要走出口就自动受控**。

### 4.5 `directed` 的依据（决定性判据）

`pendingDirectedBasis(key)` = 该会话当前未回应队列里**最早的一条**满足以下条件的入站：

| 依据 | 说明 | 现状 |
| --- | --- | --- |
| 私聊 | 一对一，必然指向它 | 有 |
| `@` 它 | 明确指向 | 有 |
| 引用它的消息 | 明确指向（`quoteTargetIsSelf`） | 有 |
| 叫它名字 | 登录昵称子串匹配 | 有，但宽（见 §11 待确认） |
| 命中配置关键词 | 用户显式配置「听到就醒」 | 有 |
| `anyMessage` 显式开启 | 用户显式要求「任何消息都醒」 | 有 |
| ~~`question` 启发式~~ | 宽正则，已证明误判 | **建议不再单独构成依据**，见 §11 |

「尚未回应」= `seq > lastAck`（沿用 `MESSAGE_PACING.md` 的游标口径），不新造状态。

### 4.6 过期、续期与重签

| 场景 | 处理 |
| --- | --- |
| 回合超时/租约过期 | 许可作废；迟到输出被 `no_grant` 拒绝（与现有 `TURN_BUSY_LEASE_MS` 对齐） |
| 二次补刀、繁忙暂存补投（`flushQueue` 5394） | **重新签发**，不继承旧许可；重新签发时若 directed 依据仍未被回应，仍判被动 |
| 名单/档案变更 | `generation` 递增 → 老许可全失效（现有 `rescheduleProactiveChecksAfterAccessChange` 改名/改为重算即可） |
| 控制台「测试发送」 | 由运维通道签发 `basis:'operator'` 的短期许可，并写审计 |

### 4.7 拒绝必须可见

统一格式落 `state/bridge.log` 与台账：

```
[admission] qq:group:825557697 拒绝 code=denied_proactive basis=none reason=backlog
[admission] qq:group:825557697 放行 axis=passive basis=at seq=12345 reason=atMention
```

控制台「会话详情 → 准入」加一列「最近 10 次签发结果（放行/拒绝、代码、依据、时间）」。
这是防止下一次「静默绕过」的唯一可观测手段。

---

## 5. 为什么这能终止复发

| 未来变化 | 旧结构（现状 / origin 方案） | 许可制 |
| --- | --- | --- |
| 新增一个唤醒原因（如「群相册更新」） | 必须在 5 张表 + 3 处内联数组里登记准入轴，漏了照旧绕过；`origin` 方案要求调用方记得传值 | **什么都不用做**：没有 directed 依据 → 拿不到被动许可；主动名单不放行 → 回合都不启动 |
| 新增一条发送通道（如「发红包」「发位置」） | 要自己记得判 `passiveAllowed`，漏了就是旁路 | 只要走 `captureSendGuard` 出口就自动受控；不走出口由静态用例兜住 |
| 新增一个「回合」入口 | 要在那里重复一遍准入 | 必须走 `deliverPromptNow` 才拿得到许可；绕开它 → 没有许可 → 发不出去 |
| 改了某个原因的归类 | 改表，可能改错，没人发现 | 原因不再参与准入，归类只影响档位/优先级 |

一句话：**从「每个入口都要记得判一次」变成「不持有许可就出不去」**。

---

## 6. 现有路径映射

| 位置 | 现在做什么 | 之后 |
| --- | --- | --- |
| `deliverPromptNow` 14502-14503 | 只判被动轴 | 改为 `issueGrant()`，拒绝即不投递 |
| `sendWakePromptV2Impl` 16122/16129 | 判被动 + `wakeAccessAxis` 判主动 | **删除**两行（签发点已判） |
| `scheduleWakeV2` 16369/16373 | 同上 | **删除**（排程不再预判；到点由签发点裁决） |
| `flushQueue` 5385/5390 | 补投前再判两轴 | 删除；补投走 `deliverPrompt` → 重新签发 |
| `setupSleepTimerV2Impl` 16533-16535 | 判两轴再排定时器 | 删除预判；到点被拒则清定时器并记日志 |
| `scheduleReplyCheckV2` 16261 / `scheduleProactiveCheckV2Impl` 16605,16618 | 判主动轴 | 删除预判；同上 |
| `/api/socialV2/wake` 9501 | 判被动 + 按原因判主动 | 只保留「人工触发」语义，走签发 |
| 工具发送 handler（8812、8924、9631、9754、9866、10248、10319、11134、11751、11781、11875、16757、16855、17562、17569、18197 等） | 各自 `passiveAllowed` + 友好文案 | 保留「预检给文案」，但调同一函数取结论；最终裁决在出口 |
| `12966` 发送守卫 | `passiveAllowed` + 漂移 | 许可校验 + 漂移 |
| `WAKE_REASON_AXES` / `wakeAccessAxis` | 准入轴表 | **删除**；reason 只留档位/优先级/静默环节 |
| 三处内联数组 16102/16117/16383 | 直接类原因硬编码 | 合并进 `WAKE_REASONS` 元数据表 |

---

## 7. 落地批次

顺序不可颠倒：**先签发、后校验**。反过来的话，所有出站都会因为没有许可而被拒（全站停发）。

| 批次 | 内容 | 验证 | 可独立发布 |
| --- | --- | --- | --- |
| G0 | 新增 `src/session/admission.mjs`：`pendingDirectedBasis()`、`issueGrant()`、`checkGrant()`、`bumpGeneration()`；**不接线**。同时新增只读诊断 `scripts/diag-admission.mjs`：用当前状态算出「本该签发什么」，与线上实际发送对照 | 单测：依据判定穷举、许可过期/世代失效、跨会话目标判定；诊断脚本对历史会话跑一遍，结论与 `bridge.log` 里的实际行为一致 | 是（零行为变化） |
| G1 | `deliverPromptNow` 内接线 `issueGrant()`，拒绝即不投递 + 记日志（此前的被动判断并入） | 两轴都关的会话不再有任何回合；两轴都开的会话行为不变；`test-session-proactive`/`test-session-access` 全绿 | 是 |
| G2 | `captureSendGuard` 换成许可校验；工具 handler 的散判改为调同一函数取文案 | 语音/图片/文件/插件出站/跨群发送逐条回归；「未授权群里它想了但没说」的日志出现 | 是 |
| G3 | 删除 `WAKE_REASON_AXES`、`wakeAccessAxis`、21 处唤醒端预判、三处内联数组；三张调度表合并为 `WAKE_REASONS` 元数据表 | `grep` 确认无残留；新增「假原因」用例证明准入不受 reason 影响 | 是 |
| G4 | 控制台：会话详情「最近签发结果」；文档同步（重写 `SESSION_SUBSYSTEM.md` §4，`MESSAGE_PACING.md` §5 改成「新增原因只登记元数据」） | 控制台离线用例 + 真实页面 | 是 |
| G5 | 真实 QQ 验证（见 §8） | 用户可见行为核对 | — |

## 8. 验收清单

功能（可复核）：

- [ ] 「主动关、被动开」的两个群：无人点名的消息只产生 `[admission] … code=denied_proactive basis=none`，
      **10 分钟内没有任何 `工具统一发送`**；不产生新的 AI 内部输出（回合未启动）
- [ ] 同群有人 @ / 引用 / 叫名字 / 说关键词：`[admission] … 放行 axis=passive basis=…`，随后正常发送
- [ ] 私聊行为不变
- [ ] 两轴都关：任何路径都不启动回合、不发送，且每次拒绝都有日志（不再有静默 `return`）
- [ ] 被动回合里往别的群发：目标群未授权主动时被拒（`denied_target`），日志可见
- [ ] 定时任务发往未授权会话：任务标记「跳过（主动未授权）」并通知创建者（不回归）
- [ ] `17866` 的「提醒设置唤醒条件」回合在主动关闭的会话里不再投递（`code=denied_proactive`）

结构：

- [ ] `grep -r "WAKE_REASON_AXES\|wakeAccessAxis" src/` 无结果
- [ ] `issueGrant(` 只在 `deliverPromptNow` 内出现；`checkGrant(` 只在 `captureSendGuard` 与预检取文案处出现
- [ ] `passiveAllowed(` / `proactiveAllowed(` 调用点从 46 降到 ≤6（签发、校验、枚举、控制台展示）
- [ ] 静态用例：`captureSendGuard` 之外没有直接调 onebot 发送的出口；`deliverPromptNow` 之外没有回合入口
- [ ] 新增假原因用例：不登记任何表，准入行为不变

回归命令：

```bash
node scripts/test-admission.mjs
node scripts/test-session-proactive.mjs
node scripts/test-session-access.mjs
node scripts/test-manual-silence.mjs
node scripts/test-scheduling.mjs
node scripts/test-qq-inbound.mjs
```

## 9. 明确不做的事

- **不**在发送端「再补一层判断」：发送端只认许可，不重算语义；否则就是双链路。
- **不**引入每会话三态（继承/允许/拒绝）：全局名单 + 许可已经能表达全部语义。
- **不**用许可限制条数：许可只回答「能不能开口」，说几句由行为层预算负责。
- **不**保留 `WAKE_REASON_AXES` 兼容别名、不为未知原因保留 `passive` 兜底。
- **不**在生产留「只记日志不拦截」的灰度开关；对照验证放在 G0 的只读诊断脚本里。
- **不**动 `state/sessions/defaults.json` 的现有名单（那是用户配置）。

## 10. 风险与回滚

| 风险 | 影响 | 处置 |
| --- | --- | --- |
| G2 早于 G1 → 全部出站无许可 | **全站停发** | 批次顺序强制：先签发后校验；CI 里加断言（`issueGrant` 未接线时 `checkGrant` 不得启用） |
| 许可 TTL 短于实际回合时长 | 半路输出被拒 | TTL 取现有 `TURN_BUSY_LEASE_MS` 上限；超时即视为回合死亡（与现状一致） |
| 被动依据「新鲜度」判定与游标不一致 | 该回的没回 / 不该回的回了 | 复用 `MESSAGE_PACING.md` 的 `seq > lastAck` 口径，不新造状态 |
| 长回合中途名单热更 | 输出被拒 | `generation` 失效 → 拒绝并记日志；不自动重签（避免「静默换判据」） |
| 插件只传 `wakeReason` | 不再影响准入，插件照常触发，但能否开口取决于依据 | 插件文档同步；这是一次性不兼容，不留兼容层 |

回滚：G0–G4 每批独立提交；G3 的删表单独提交。G2 出问题可只回退 G2（此时 G1 已生效，
签发照常进行，只是校验退回旧判据）。

## 11. 待你确认（不影响开工顺序，G1 前定即可）

1. **`question` 是否还构成被动依据**：建议不再单独构成（只认 @/引用/名字/关键词/私聊/`anyMessage`），
   把 `isDirectedAtAi` 降级为回合内「要不要回」的参考分。日志已证明它会误判。
2. **静默期间被 @ 的消息**：静默结束后的补唤醒按本方案属「无新鲜 directed 依据」→ 不补。
   若你希望补回，就要让补唤醒携带那些消息的依据（等于放宽「新鲜」的定义）。默认按不补。
3. **`silenceEnded` 的语义**：若「静默结束」也要能主动开口（例如每日早上主动说一句），
   那它需要的是主动许可 + 一条自己的依据（如 `basis:'operator'` 的定时策略），而不是现在的 `passive` 登记。
