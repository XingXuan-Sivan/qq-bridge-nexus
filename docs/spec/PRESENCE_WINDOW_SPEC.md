# 在场窗口 · 实现规格

> 状态：规格（未实施）。方案来源 `docs/_internal/PRESENCE_PLAN.md`；任务与偏差记录 `docs/design/PRESENCE_WINDOW_TASKS.md`。
> 一句话：**把「等消息」从「模型挂住回合」改成「模型声明一次在场意图，核心持有窗口、来信时叫醒，没观察完不许静默退场」**。
> 本文只写「做成什么样」，不写「为什么」；决策理由见方案文档。

## 0. 范围

**做**
- 新核心动作组 `presence`（`request` / `cancel`），平台无关。
- 能力位契约：`inboxSnapshot` → `inbox`（收消息是平台契约必备项）。
- 在场窗口状态、`/api/presence/request|cancel`、调度接线、`turn_finish` 闸门。
- 观测事件三种；控制台会话页的在场 badge。
- 删除回合内阻塞等待的整套实现。

**不做**
- 不并行回合；不做「话没说完就催」（main 的 `END_ROUND_WAIT`，二期）。
- 不新增控制台「调度机制」页开关；总览页不新增内容。
- 不改 `runMs / wakesPerHour / steer / budget` 的语义（只删 `maxExchanges`、只抬 `wakesPerHour` 数值，见 B5/B6）。
- 不做数据迁移：窗口是内存态，不落 `state/sessions`。

## 1. 术语

| 词 | 含义 |
|---|---|
| 窗口（window） | 一次 `presence.request` 打开的状态，有 `purpose / quietMs / deadlineAt` |
| 满足（satisfied） | `now - max(lastInboundAt, requestedAt) >= quietMs`，即「安静够久」 |
| 闸门（gate） | `turn_finish(silent)` 时检查 `purpose=observe` 的窗口是否满足 |
| 段（run） | 既有调度概念，一次活跃期；`runMs` 是它的墙钟上限 |

## 2. 数据模型

挂在 social v2 的会话状态上（`getSocialV2State(key)`，`src/bridge.js:12840` 附近，与 `pendingWakeKeys` 同层）：

```js
presence: {
  id: string,            // 'pres-' + 12 位随机
  purpose: 'reply' | 'observe',
  requestedAt: number,   // ms
  quietMs: number,       // 0..600000
  windowMs: number,      // 1000..3600000
  deadlineAt: number,    // min(requestedAt + windowMs, runUntil ?? Infinity)
  lastInboundAt: number, // 最近一条入站的时间；无入站时 = requestedAt
  satisfiedAt: number,   // 首次满足的时刻；0 = 未满足
  wallClock: number,     // 实际挂钟上限（deadlineAt 被 runMs 截断时记原值，供排障）
  closedAt: number,
  closeReason: '' | 'timeout' | 'cancel' | 'replied' | 'deferred' | 'replaced',
  // 'deferred' 只出现在 reply 窗口；observe 窗口跨 deferred 保留（见 §6.3）
  renews: number         // 同一窗口被 request 覆盖的次数，上限 2
} | null
```

不变式：
1. 同一 key 同时最多一个窗口。
2. `satisfiedAt` 一旦写入，不因后续来信回退（回退只发生在 `replied` 收尾时清零）。
3. `deadlineAt <= runUntil`；无活跃段时 `runUntil` 视为 `Infinity`。
4. 窗口关闭后字段保留到下一次 `request` 覆盖（供控制台显示「刚刚结束」与排障），但 `presence` 为 `null` 时不参与任何判定（用 `closedAt` 判断）。

## 3. 能力位

### 3.1 `inbox`（平台契约必备）

`inboxSnapshot` 全部改名 `inbox`，语义定为「这个平台能收到入站消息」。影响面见方案 §3.2（24 处 / 7 文件）。

**不做兼容**：旧键 `inboxSnapshot` 出现在任何 profile 里都不认，按「未声明的能力位」处理（该 op 不可用），启动日志点名。

**诊断**：`src/platforms/activate.mjs` 的 `activatePlatforms(cfg)` 之后，对每个被激活、且声明了 `connect` 的用户平台检查 `inbox`；缺失时：
- 打一条 error 级诊断（`console.error` / 既有诊断通道）：
  `⚠️ 平台 qq 能收消息但没声明 inbox 能力位（profiles/platforms/qq/platform.yml）`
- 启动日志同样一行（走 `log()`）。
- **不阻断启动**。

### 3.2 `presence`（预设派生位）

`presence` 不在 `platform.yml` 里手写，由调度预设派生：

- 唯一派生点：`src/bridge.js:151 actionResolved(platform = activeUserPlatform())`。
- 读该平台调度预设的 `presence.requestMs`；`> 0` 时把 `{ id: 'presence', label: '在场', defaultOff: false }` 追加进 `declared` 列表，再交给 `resolveActions`。
- 效果：v1 预设（`requestMs: 0`）→ 无该位 → `presence.request/cancel` 判 `unsupported` → 工具、提示词、控制台三处一致消失。
- 规范里必须写明：**能力位有两种来源**——平台声明（`platform.yml` 的 `actions`）与预设派生（仅 `presence` 一处）。

## 4. 动作组 `src/actions/groups/presence.mjs`

```js
// 在场：声明「接下来想在场」，由调度器持有窗口，不占住回合。
import { z } from '../schema.mjs';
import { agentApi, serializeModelData } from '../execute.mjs';

export default {
  key: 'presence',
  order: 125,
  summary: '声明接下来一段时间想在场：核心替你等，有人接话就把你叫回来。',
  ops: [
    {
      op: 'request',
      label: '在场',
      summary: '申请在场（立刻返回，不占住回合）',
      requires: ['inbox'],
      params: {
        purpose: z.enum(['reply', 'observe']).describe('reply=等对方接话；observe=收尾前观察'),
        quietMs: z.number().int().min(0).max(600000).optional()
          .describe('从最后一条来信算起，安静够久才算等到（reply 默认取平台预设）'),
        windowMs: z.number().int().min(1000).max(3600000).optional()
          .describe('窗口最长活多久（observe 默认取平台预设的 observeMs）')
      },
      run: async ({ key, token, purpose, quietMs, windowMs }) => {
        try {
          const data = await agentApi('/api/presence/request', {
            method: 'POST',
            body: JSON.stringify({ key, purpose, quietMs, windowMs }),
            headers: { 'x-agent-token': token }
          });
          return { content: [{ type: 'text', text: serializeModelData(data) }] };
        } catch (error) {
          return { content: [{ type: 'text', text: `申请在场失败：${error?.message ?? error}` }], isError: true };
        }
      }
    },
    {
      op: 'cancel',
      label: '取消在场',
      summary: '撤掉还没到期的在场窗口',
      requires: ['inbox'],
      params: {
        reason: z.string().max(200).optional().describe('为什么取消（进日志）')
      },
      run: async ({ key, token, reason }) => {
        try {
          const data = await agentApi('/api/presence/cancel', {
            method: 'POST',
            body: JSON.stringify({ key, reason }),
            headers: { 'x-agent-token': token }
          });
          return { content: [{ type: 'text', text: serializeModelData(data) }] };
        } catch (error) {
          return { content: [{ type: 'text', text: `取消在场失败：${error?.message ?? error}` }], isError: true };
        }
      }
    }
  ]
};
```

装配：`src/actions/groups/index.mjs` 的数组里插在 `inboxSnapshot` 之后、`say` 之前。
鉴权：`agentApi` 自动补 `x-console-token` 与 `x-agent-call`；`x-agent-token` 是回合令牌，由动作执行层传入，不能省。

## 5. HTTP API

两个新路由，与 `/api/inbox/snapshot` 同级注册在 `src/bridge.js` 的 console server 里。

### 5.1 `POST /api/presence/request`

请求：`{ key, purpose?, quietMs?, windowMs? }`

| 情况 | 响应 |
|---|---|
| 成功 | `200 { ok:true, presenceId, purpose, quietMs, windowMs, deadlineAt, quietRemainingMs, canFinishNow }` |
| 预设未开（v1，直连兜底） | `403 { ok:false, code:'preset_disabled', error:'这个平台的调度预设没有开放在场' }` |
| `purpose` 非法 | `400 { ok:false, code:'bad_purpose', error:'purpose 只能是 reply 或 observe' }` |
| 缺 `key` / 会话未授权 | `400 { ok:false, code:'bad_key' }` / `403 { ok:false, code:'unauthorized' }` |
| 覆盖次数超限 | `409 { ok:false, code:'presence_renew_exhausted', error:'这个窗口已经续过两次，先取消再申请' }` |

缺省值：`purpose` 缺省 `reply`；`quietMs` 缺省 `schedulingPolicyV2().presence.quietMs`；`windowMs` 缺省 `presence.observeMs`（observe）/ `presence.requestMs`（reply）。

覆盖规则：已有未关闭窗口时，用新参数覆盖并 `renews += 1`；`renews >= 2` 时拒绝（防模型靠反复 request 绕过 `runMs`）。覆盖时记一次 `presence_close{reason:'replaced'}` 再记 `presence_open`。

### 5.2 `POST /api/presence/cancel`

请求：`{ key, reason? }` → `200 { ok:true, closed:boolean }`；无窗口时 `closed:false`，不算错误。

### 5.3 控制台读取

不新增列表接口：在 `GET /api/sessions` 的每个 entry 上追加：

```js
presence: null | {
  purpose: 'reply' | 'observe',
  deadlineAt: number,
  quietRemainingMs: number,
  canFinishNow: boolean,
  requestedAt: number,
  windowMs: number
}
```

## 6. 调度接线（`src/bridge.js`）

### 6.1 来信

两个入站记账点 `appendSocialV2Message`（`:14432` 附近）与 `appendSocialV2Poke`（`:14479` 附近），在 `inboxLog.append(...)` 之后调用：

```js
noticePresenceInboundV2(key, at);   // 有未关闭窗口：lastInboundAt = at；跨过 quietMs 时写 satisfiedAt
```

窗口**不新开投递通道**，按回合开没开分两条：

| 来信时回合 | 走法 |
|---|---|
| 关着 | 既有 `scheduleWakeV2`，`reason` 记 `'presence'`（只改观测字段，不改投递路径） |
| 开着 | 既有 `steerDecision` / `injectMidTurnV2` 逻辑不变；窗口只更新 `lastInboundAt` |

`tier` 保持按触发条件算出的值（@/引用/私聊 = direct，其余 ambient），**不因窗口一律升 direct**。

预算：presence 唤醒照常经 `takeWakeBudgetV2` 扣对应 tier 的令牌；扣不到走既有 `retryAt` 重排。

### 6.2 到期与关窗

- 不新增 `setInterval`：由 `presenceSampleTimer`（`src/bridge.js`，60 秒一次）顺带扫「有窗口且 `now >= deadlineAt`」的会话，关窗并记 `presence_close{reason:'timeout'}`；它同时负责写 `presence.jsonl` 快照与 `satisfiedAt`。
- `runUntil` 存在时，`deadlineAt = min(requestedAt + windowMs, runUntil)`；被截断时 `wallClock` 记原值。

### 6.3 关闭点

| 触发 | closeReason |
|---|---|
| `deadlineAt` 到 | `timeout` |
| `presence.cancel` | `cancel` |
| `turn_finish(replied)` | `replied` |
| `turn_finish(deferred)` | `deferred`（仅 `purpose=reply`；`observe` 保留窗口，见 §7） |
| 再次 `request` 覆盖 | `replaced` |

## 7. 闸门（`/api/turn/finish`）

在既有处理逻辑**之前**判定（`src/bridge.js` 的 turn finish 分支）：

| 终态 | 窗口 | 处置 |
|---|---|---|
| `silent` | `purpose=observe` 且未满足 | **拒绝**：`403 { ok:false, code:'presence_observe_pending', quietRemainingMs, hint }`，`hint = '还在观察窗里：再等 N 秒，或先取消在场再收尾'` |
| `silent` | 已满足 / 无窗口 | 放行；满足则关窗（`replied` 除外，见下） |
| `silent` | `purpose=reply` | 放行，关窗（`reason:'timeout'` 之外记 `silent`→用 `timeout` 不合适，统一记 `reason:'cancel'`？见下注） |
| `replied` | 任意 | 放行；若窗口是 `observe`，清 `satisfiedAt`（重新观察），不关窗 |
| `deferred` | `purpose=reply` | 放行，关窗 `reason:'deferred'` |
| `deferred` | `purpose=observe` | 放行，**不关窗**：「观察完再退场」与「稍后再说」不矛盾，回来时人还在场；到期由 `presenceSampleTimer` 按 `timeout` 收 |

注：`silent` 且窗口 `purpose=reply` 时按 `cancel` 关窗并记 `presence_close{reason:'cancel'}`，`hint` 不出现——reply 窗口本来就不拦退场。

只拦一次：同一窗口内第一次拒绝时写 `refusedAt`；第二次 `turn_finish(silent)` 即使仍未满足也放行（记 `presence_close{reason:'timeout'}`），避免模型被永久卡死。

## 8. 提示词

`src/runtime/prompt-texts/turn.md` 第 9 行整句替换（全文只有 9 行，不要动其余行）：

```
说完想听就用 {{act.presence}}（purpose=reply）：有人接话就把你叫回来。
要退场就先 purpose=observe 观察 {{presence.observeMs}}：没观察完就收尾会被拦下一次。
```

变量表 `src/bridge.js`：删 `'act.wait'`，加 `'act.presence': opName('presence', 'request')`；保留 `'presence.observeMs'`。
`src/runtime/prompt-texts/registry.mjs` 的变量白名单同步（删 `act.wait`、加 `act.presence`）。
金标夹具 `scripts/fixtures/wake-prompt-golden.json` 重录。

## 9. 预设与配置

### 9.1 `src/scheduling/config.mjs`

| 字段 | v1 | v2 | 说明 |
|---|---|---|---|
| `presence.requestMs` | `0` | `300000` | `0` = 关放在场（派生位不出现） |
| `presence.quietMs` | `0` | `10000` | 回复前短静默 |
| `presence.observeMs` | `0` | `300000` | 既有字段，复用为 observe 窗口默认值 |
| `presence.runMs` | 15–30min | 30min | 保留：窗口硬上界 |
| `presence.waitMs` | 删 | 删 | 被 `quietMs` + `requestMs` 取代 |
| `presence.checkMs` | 删 | 删 | 硬编码 30000（B5） |
| `presence.maxExchanges` | 删 | 删 | 段内上限只留 `runMs`（B5） |

### 9.2 控制台文案（`config.mjs` 的字段描述）

- 删「说完一句后等回复」。
- 加「回复前的短静默（秒）」「在场窗口上限（秒）」「收尾前观察（秒）」。

## 10. 控制台：会话页

### 10.1 删除「模式」列

`public/console/pages/sessions/page.js`：

| 位置 | 动作 |
|---|---|
| `:5` 注释里的「平台/模式/人格/未读」 | 删「模式」 |
| `:30-36` `MODE_LABEL` | 删除常量 |
| `:57-60` `modeCell(entry)` | 删除函数 |
| `:313` `modeCell(entry),` | 从行数据里删除 |
| `:327` `{ label: '模式', width: '110px' }` | 删除列定义 |
| `:337` 搜索占位符「搜索会话、模式或人格…」 | 改为「搜索会话或人格…」 |

不得改动 `:140-263` 的名单模式（`access.passive/proactive` 的 allow/deny），那是另一个「模式」。

### 10.2 在场 badge

- 位置：会话行标题右侧（原「模式」列腾出的空间），不新开一列。
- 形态：`在场 4:12`（剩余时间，mm:ss 或 h:mm:ss）；`title` 提示：`reply · 安静还需 6s · 窗口至 12:34`。
- 状态：无窗口不渲染；`canFinishNow` 为真时 badge 用成功色（可收尾），否则中性色。
- 刷新：随 `/api/sessions` 的既有轮询刷新，不新增定时器。
- 「运行总览」页不动。

## 11. 观测

`state/scheduling.jsonl` 新增三种（字段必填，缺一个都算实现不完整）：

```json
{"at":"…","kind":"presence_open","key":"qq:private:1","purpose":"reply","quietMs":10000,"windowMs":300000,"renews":0}
{"at":"…","kind":"presence_wake","key":"…","reason":"presence","tier":"direct","waitedMs":1234}
{"at":"…","kind":"presence_close","key":"…","reason":"timeout|cancel|replied|deferred|replaced","openedMs":45000,"quietRemainingMs":0}
```

`presence_wake` 在被叫醒、真正投递时记（与既有 `deliver` 同一处），`waitedMs = now - requestedAt`。

## 12. 删除清单

同批删除，不允许留下任何一条：

- `src/actions/groups/inbox_snapshot.mjs` 的 `op: 'wait'` 整个对象，以及文件头「两个用法」的注释。
- `src/bridge.js`：`/api/inbox/snapshot` 的 `op==='wait'` 分支、`waitForInboxEventsV2`、`inboxWaiters`、`notifyInboxWaitersV2` 及两个调用点、`turns.touch` 的 15 秒保活那段。
- `src/runtime/prompt-texts/turn.md:9` 的 `{{act.wait}}`。
- 全仓不得再有 `act.wait`、`op: 'wait'`、`waitForInboxEventsV2`、`inboxWaiters`（源码契约测试守）。

## 13. 测试矩阵

| 层 | 脚本 | 覆盖 |
|---|---|---|
| 单测 | `scripts/test-presence.mjs`（新） | 申请即返回；覆盖 2 次后拒绝；到期关窗；cancel；`deadlineAt` 被 `runUntil` 截断；`quietRemainingMs` 计算 |
| 单测 | `scripts/test-turn-gate.mjs`（新） | silent+未满足拒绝一次；第二次放行；replied 清 `satisfiedAt`；deferred 放行；无窗口行为不变 |
| 单测 | `scripts/test-scheduler.mjs`（改） | 两次唤醒最小间隔 60 秒（B6） |
| 夹具 | `scripts/test-audit-bridge.mjs`（改） | 申请后注入入站 → `turn_start` 的 `reason==='presence'`；未观察完 `silent` → 403 + 码；cancel 后可收尾 |
| 夹具 | `scripts/test-inbox-snapshot.mjs`、`test-token-economy.mjs`（改） | `inbox` 能力位改名 |
| 契约 | 源码扫描 | 旧符号零命中；`turn.md` 含 `{{act.presence}}` |
| 前端 | `scripts/test-control-center.mjs` | 会话页不再有「模式」列；badge 渲染字段存在 |
| 回归 | `npm run test:audit` / `verify:repo` | 目标 174/175（既有 `test-outbox-say` 红不计）+ 0 失败 |

## 14. 验收

| 要求 | 判据 |
|---|---|
| 不再阻塞 | 同一会话任意时刻至多一个在途回合 |
| 不吞直接消息 | 定向消息 100% 至少一次 `reason ∈ {atMention, quote, private}` 的 `turn_start`，间隔 ≤ `batch.maxWaitMs` |
| 闸门可解释 | `presence_observe_pending` ≤ 3 次/小时，每次带 `quietRemainingMs` 与 `hint` |
| 可观测 | `presence_open` / `presence_wake` / `presence_close` 三件套出现 |
| 可回退 | 八批逐笔 `git revert` 后回到 `fa7ffc6` |

## 15. 回退

每批一个提交；窗口是内存态，回退不涉及数据清理。B2 若上线后需要紧急关闭，把 v2 预设的 `presence.requestMs` 改 0（派生位消失、工具关闭），再把 `turn_finish` 闸门按住 `presence` 为空即放行的既有分支——不需要改代码。

## 16. 偏差记录

实现过程中任何与本文不一致的地方，先登记到 `docs/design/PRESENCE_WINDOW_TASKS.md` §3，再合并。
