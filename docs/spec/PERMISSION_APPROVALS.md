# 审批与请求：统一链路设计

> 本文是「审批 / 请求」子系统的权威设计文档。它取代 `docs/spec/PERMISSION_IDENTITY_APPROVAL.md` 第 3.3–3.4 节里的审批细节描述（那份文档仍负责身份与权限模型，审批部分以本文为准）。
>
> 本文写的是设计，落地按 §11 的顺序做、按 §10 验收。**已按 §11 全量落地**；§1 的「现状」指动工前的证据，改动后的行为以 §3 / §6 / §7 与代码为准。

## 0. 结论摘要

1. **一条链路**：审批、以及系统自身（将来还有平台、扩展）发起的请求，统一成一个「请求对象」，由同一个总线管理、同一个入口决定、同一套记录留痕。
2. **谁能决定**：不再是「谁的会话谁批」，而是「这条请求被通知给了谁」——发起会话、管理员（`caps.approve`）、所有者，按配置决定。任何被通知到的人都能在**任何会话**里决定它。
3. **未命中不是错误**：这条设计延续命令系统的口径——系统不认识的输入不该回错误，而该按正常路径处理。
4. **核心不认识平台**：核心只定义「请求」的形状、状态机和通知策略；某个平台（如 QQ 的好友/入群请求）如何产生请求、同意后要调什么平台动作，全部在平台适配层完成。

## 1. 现状（问题证据）

### 1.1 三条互不相通的链路

| 链路 | 入口 | 状态 | 能否跨会话决定 | 记录 |
| --- | --- | --- | --- | --- |
| 工具审批 | `src/admin/approvals.mjs` 总线，由 `src/bridge-extensions.js:87-96` 实例化 | 完整状态机 | 否（见 1.2） | 只有审计日志，没有列表/审批者 |
| 提问 | `src/bridge.js:17802` 的 `pending` Map | 无状态机、无留痕（仅内存） | 否 | 无 |
| 平台请求事件（QQ 好友/入群） | `src/user-side/inbound.mjs` 入站管线 | **无消费者** | — | 无 |

第三条的关键点：`onebot-v11` 连接器已经把这些事件翻译出来了（`interface-platform/src/connectors/onebot-v11/mapping.mjs:107-117`，`kind:'request'`，好友请求的 `conversation` 为 `null`），但核心的入站管线在 `admit` 阶段就要求有 conversation（`src/user-side/inbound.mjs:17970` `if (!type) return false;`），`deliver` 也只特判了 `notice`（`src/bridge.js:17987-17990`），于是 `request` 事件要么被丢、要么被当成一条消息交给 `handleIncoming`。

顺带核实了一件事：**目前不存在「自动同意好友/入群」的旧链路**，`src/user-side/adapters/qq/actions.mjs` 里没有 `set_friend_add_request` / `set_group_add_request` 的调用，`interface-platform/docs/FEATURE_MATRIX.md:150-151` 也标注该动作「仅透传」。所以本次不是「拆旧链路」，而是「把事件接到审批链路上来」。

### 1.2 现有审批链路的六个缺陷

1. **决定被锁死在发起会话**。`src/bridge.js:16754`：`if (entry.key !== key)` 直接回「⚠️ 审批 #N 不属于这个会话。」——而通知却明确扇出给了 owner 和管理员（`src/bridge.js:4102-4113` `approvalNotifyTargets`，发送在 `:17814-17820`）。于是「通知得到、却批不了」。
2. **通知没有会话标识**。`renderApprovalRequest(entry, {key, …})`（`src/bridge-extensions.js:168-181`）收了 `key` 却没用；同一个人在多个群里同时有审批时，无法区分哪条属于哪里。
3. **裸「通过」在非发起会话里静默失效**。`src/bridge.js:16746` 用 `pendingOf(key)` 找待处理项，owner 私聊里是空的 → 返回 `false` → 这句话被当成普通聊天送进模型，用户得不到任何反馈。
4. **决定之后不广播**。成功只在当前会话回执（`src/bridge.js:16772-16774`），其余收到通知的人永远不会知道它已被处理；只有执行体自己结算时才走 `notifyApprovalSettled`（`src/bridge.js:16703-16711`）。
5. **没有类型、没有对外发起入口**。总线条目只有工具字段（`toolName`/`callId`/`args`），没有 `type`，也没有「决定之后该回调谁」的约定——所以系统自身的请求根本进不来。
6. **超时借用提问的配置**。`src/bridge-extensions.js:88` 用 `cfg.questionTimeoutMs`（`src/bridge.js:1313`，默认 5 分钟）当审批超时；两者语义不同，且控制台没法单独配。

另外两处与「统一」直接冲突：控制台列表把审批和提问混在一张表里、类型列写死成「审批 / 提问」（`public/console/pages/sessions/page.js:613`），且没有任何审批设置、记录、审批者的接口（只有 `GET /api/pending` 与 `POST /api/requests/:id/decide`，`src/bridge.js:8734-8772`）。

## 2. 目标与非目标

**目标**

- 一个总线：工具审批、系统请求、平台请求共用条目结构、状态机、通知与记录。
- 一个判定入口：`canDecide(entry, key, actor)`，只有这一处决定「这个人能不能批这一条」。
- 可配置的通知对象与超时，控制台可改。
- 通知文案带会话标识、支持多条编号与 `all`、决定后广播。
- 控制台能看记录、看审批者、清空记录、详情截断有提示。
- 平台侧接入的示范：QQ 好友 / 入群请求。

**非目标**

- **提问（question）不进总线**。提问不是二值决定，它需要自由文本回答、且天然属于当前会话的一轮交互；把它塞进审批状态机会让「超时自动拒绝」这类语义变得荒谬。控制台的「待处理」列表仍可同时展示两者（它们对操作者都是「等我处理的东西」），但数据来源保持分开。
- 不做审批的自定义审批流（多人会签、分级审批）。第一条决定生效，这一条不变。
- 不把审批作为插件作者的公开 API 在本期暴露（扩展点的形状见 §6.4）。

## 3. 统一模型

### 3.1 请求条目

在现有条目字段基础上增加类型与回调（`src/admin/approvals.mjs` 的 `open()`）：

```js
{
  id, key,                       // 编号、发起会话
  type,                          // 'agent-operation' | 'system-request' | 扩展注册的类型
  origin,                        // 'agent' | 'platform' | 'extension'（谁发起的）
  platform, account,             // origin 为 platform 时填，用于回调平台动作
  title, detail,                 // 展示用：一句话标题 + 结构化详情（不含参数正文）
  argsKnown, args, reason,       // agent-operation 专用（沿用现有字段）
  toolName, callId,              // agent-operation 专用
  state, createdAt, expiresAt, settledAt, settledBy,
  respond,                       // system-request 专用：决定后由桥接回调它（不进持久化）
}
```

- `type` 决定展示名与超时语义，`origin` 只用于记录与回调路由。核心不认识任何具体平台名字。
- 类型登记表放在核心（`src/admin/approval-types.mjs`）：

```js
registerApprovalType({ id, label, timeout, render })
// agent-operation: label 'Agent 操作', timeout 'reject'
// system-request:  label '系统请求', timeout 'expire'（超时不动作，交给平台侧自然过期）
```

`timeout: 'reject'` 表示到点按 `denied` 结算并通知；`'expire'` 表示到点只标记 `expired`、不回调 `respond`。理由：审批超时替用户拒绝一次工具调用是合理的；替用户拒绝一个真实好友申请不是。

### 3.2 可决性（唯一判定入口）

```js
canDecide(entry, key, actor) =
  actor.role === 'owner'
  || (actor.can?.('approve') && notifyTargetsOf(entry).includes(key))
```

要点：

- 群友永远不能决定：群消息解析出的 actor 没有 `approve` 能力位（`src/admin/admins.mjs` 的 `ADMIN_CAPS` 只授予管理员），这条与现状一致，不放松。
- 管理员必须是**被通知到的那一侧**才能远程决定。没被通知的人（比如某个群里的人）即使碰巧看到编号也批不了——避免「知道编号就能批」。
- 这条判定取代现在散落在两处的判断：`src/bridge.js:16739-16745` 的角色门 + `:16754` 的 key 相等。两处合成一处，不再有第二个判据。

### 3.3 通知对象

`approvalNotifyTargets(entry)` 由配置驱动（替代现在的写死名单 `src/bridge.js:4102-4113`）：

```js
targets(entry) = unique(
  targets.includes('requester') && entry.type !== 'system-request' ? [entry.key] : [],
  targets.includes('owner')     ? [ownerPrivateKeyOf()] : [],
  targets.includes('admins')    ? cfg.admins.filter(a => a.caps.includes('approve')).map(privateKey) : []
)
```

`system-request` 一律不投给 `requester`：好友申请的「发起会话」是申请人自己，投过去等于让陌生人确认自己的申请。

`notifyTargetsOf(entry)` 是**按配置算出的收件人**，与「是否真的推送」无关：关掉 `notify` 只停推送，不改变谁有权决定——否则一关通知就没人能在 QQ 里批复，管理动作只能退回控制台。

同时**删除 `admins[].notify` 这个逐人开关**：它只在审批通知这一处被读（`src/bridge.js:4107` `if (admin.notify !== true) continue;`），而通知对象一旦改由全局配置表达，逐人开关就成了第二个来源。静音某个管理员 = 收回他的「审批」能力位。删除范围包括 `src/admin/admins.mjs:165,195,223` 的字段，以及控制台管理员表的「通知」列（列定义 `public/console/pages/config/access-section.js:105`、单元格 `:88`、读取 `:131`、新增默认值 `:222`）。

### 3.4 状态机

沿用现有常量与转移，不新增状态：`pending → allowed | denied | expired | cancelled | outdated`。`settledBy` 结构改为：

```js
settledBy: {
  by: { kind: 'qq' | 'console' | 'execution-body' | 'timeout' | 'system',
        address: 'qq:private:1000000002', name: 'SR_2897', role: 'owner' },
  decision, at
}
```

`by` 是「应答者」列的来源。`kind: 'timeout'` 与 `'system'` 不是人，展示为「超时」「系统」。

### 3.5 生命周期与记录

- 终态条目从内存 Map 移到**记录文件** `state/admin/requests.jsonl`（一行一条终态，只存元数据，**不存参数正文**）。启动时载入最近 `keepRecords` 条进内存（默认 200），`get(id)` 仍能找到，所以「通过 #17」对已处理条目能回「已处理」而不是「不存在」。
- 挂起条目不落盘（进程重启等于全部作废，与现状一致；重连后执行体侧本来也会重新发起）。
- 清空记录 = 清空终态记录（含内存与文件）。**挂起项不动**：它们还挂着别人的工具调用，静默丢掉等于让执行体等到超时。

## 4. 核心改动（文件级）

| 文件 | 改动 |
| --- | --- |
| `src/admin/approvals.mjs` | `open()` 接受 `type/origin/platform/account/title/detail/respond`；新增 `request()` 便捷入口（供系统请求）；`settle()` 写新的 `settledBy.by`；新增 `settleExpired` 对 `timeout:'reject'` 的类型走拒绝、对 `'expire'` 只标记；新增 `onSettle(entry, state, ctx)` 钩子（记录 + 广播 + 回调 `respond`）；新增 `history(limit)` 与 `clearHistory()`；`drain()` 同步落盘。 |
| `src/admin/approval-types.mjs`（新） | 类型登记表：`registerApprovalType`、`approvalTypeOf(id)`、内置三种类型（含 `question`）。控制台通过 `GET /api/requests/types` 拿到标签，**不在前端写死中文**。 |
| `src/admin/approval-reply.mjs` | 解析升级：`通过 #1，#3` / `拒绝 #2,#6` / `通过 all` / 单条裸词。返回 `{decision, ids: number[] | 'all'} | null`。逗号收中英文；`all` 只认英文小写（与现有词表风格一致）。 |
| `src/bridge-extensions.js` | `renderApprovalRequest(entry, { targetKey, timeoutMin, redactAll, auditKey })`：多一行 `会话：<key>`（仅当 `targetKey !== entry.key`）、文案按 §7 定稿、类型标签从登记表取。总线实例化改为 `timeoutMs` 由 `cfg.approvals.timeoutMin` 推导，并在 `onSettle` 里做广播与记录。 |
| `src/bridge.js` | ① `tryHandleApprovalReply(key, text, actor)` 改用 `canDecide`，删除 `entry.key !== key` 的拦截；多条/`all` 按 §8 处理；② 决定后广播给其余通知对象；③ 新增 `GET /api/requests?state=&limit=`（含审批者的记录查询）、`POST /api/requests/clear`、`GET /api/requests/types`（类型标签）、`GET/POST /api/requests/settings`（读写 `config.approvals`，走 `saveConfigSection`，见 `src/bridge.js:867-873`）；`GET /api/pending` 保持不变（提问 + 挂起审批的合并视图，概览页角标在用）；④ 新配置段默认值写进 `readConfig`（`src/bridge.js:1300-1345` 附近）。 |
| `src/user-side/inbound.mjs` | 系统车道：`kind === 'request'`（以及将来的 `meta`）不进会话车道，不要求 conversation；交给一个新的 `deliverSystem(event)`。会话车道行为不变。 |
| `src/bridge.js`（系统车道接收） | `deliverSystem` 里把 `request` 交给平台适配层注册的处理器（QQ 的那一个见 §5），处理器用 `ext.approvals.request(...)` 建条目。核心不认识 `request.friend` 这类字面量。 |

## 5. 平台改动（QQ）

### 5.1 事件 → 请求

- `src/user-side/adapters/qq/index.mjs`（或同级）注册系统事件处理器：`request.friend` → 标题「好友申请」、详情「<昵称>(<QQ>) 请求加好友，验证信息：…」；`request.group` → 「入群邀请」/「加群申请」按 `sub_type` 区分，详情带群号与邀请人。
- 处理器调用 `ext.approvals.request({ type: 'system-request', origin: 'platform', platform, account, title, detail, timeout: 'expire', respond })`。
- **好友申请没有会话，绝不能把审批发给申请人**：`system-request` 不参与 `targets` 里的 `requester`（见 §3.3），`key` 只作记录与展示（平台私聊地址串）；真正收通知的是 owner 与管理员私聊。

### 5.2 决定 → 平台动作

- `respond({decision})` 里调 `actions` 新方法 `setFriendAddRequest(flag, approve, remark)` / `setGroupAddRequest(flag, subType, approve, reason)`，这两个方法属于 **QQ 适配器**，核心不可见。
- 平台调用失败 → 条目 `revert` 回 `pending` 并回执「同意失败：<原因>」，避免「记录说批了、实际没批」。
- 平台动作成功后写审计 `approval.platform_action`。

### 5.3 配置入口

QQ 侧不再单独有「自动同意好友/入群」开关；它等价于「`approvals.targets` 里配了人 + 类型 `system-request` 未被禁用」。文档里要写明这条等价关系，避免用户找不到开关。

## 6. 控制台改动

### 6.1 审批表（`public/console/pages/sessions/page.js`）

- 列改为：`编号 / 类型 / 会话 / 详情 / 状态 / 审批者 / 操作`。类型取 `approvalTypes` 的 `label`（`Agent 操作` / `系统请求`），**不再用 `tag('审批', …)` 硬编码**；提问行仍显示「提问」。
- 详情列：单元格内 `<span title="<全文>">`。项目没有独立的 tooltip 组件，现有提示一律用原生 `title`（`pages/slang/page.js:90`、`pages/plugins/page.js:168`、`pages/sessions/page.js:918`），照此即可，不新造样式。截断样式注意 `.cell-clamp` 目前只作用在 `pages/slang/page.css:21` 的 `.slang-list` 下，**不是全局类**；实现时把它提到 `components/table/table.css`（表格通用截断）再复用，而不是在审批页另写一份。
- 数据源：`GET /api/pending`（提问 + 挂起审批）与 `GET /api/requests?limit=50`（已处理记录）在前端合并：挂起在前，已处理按时间倒序。**默认展示挂起 + 最近 50 条已处理**——否则「应答者」列永远是空的。工具栏加一个筛选「只看待处理」。
- 工具栏：`dataTableHtml({ actions })` 右侧放两个按钮（`请求设置` / `清空所有记录`），与 `pages/config/access-section.js:113-114` 的写法一致。
- 空态文案保持「当前没有待处理的审批或提问。」。

### 6.2 请求设置弹窗

复用 `modalHtml` + `wireModal`（范式见 `pages/config/access-section.js:40-75`），表单体用 `components/form/form.js` 现成字段（`switchField` / `checkListField` / `numberField`，`bindSwitches` 绑开关），不要自写控件：

| 字段 | 类型 | 键 | 说明 |
| --- | --- | --- | --- |
| 发送审批信息 | switch | `notify` | 关闭后不推送任何审批消息（仍挂起，可在控制台处理） |
| 审批发送对象 | checklist（多选） | `targets` | `requester` 发起审批的会话 / `owner` 所有者 / `admins` 管理员（需 `approve` 能力位） |
| 审批超时 | number（分钟） | `timeoutMin` | 单位分钟，下限 1、默认 5（对应现有 `Math.max(10_000, …)` 的意图） |

保存走 `POST /api/requests/settings` → `saveConfigSection('approvals', …)`。校验：`targets` 至少一项（否则没人能批，等于把审批变成死锁——保存时直接拒并说明）。

### 6.3 记录与清空

- 「清空所有记录」按钮 → 确认弹窗（`modalHtml` 的确认形态，与本页其他确认一致）文案必须写明「只清已处理的记录，仍挂起的审批不受影响」。
- 清空后表格只剩挂起项，`GET /api/requests` 返回空数组。

### 6.4 扩展点说明（写入文档，不实装）

插件若将来要发起审批，走的是同一个 `approvals.request()`，通过 host API 暴露一个只读能力位受限的入口；本期不做，**但总线 API 的形状要现在就按「能被外部调用」设计**（参数全量、返回值是条目或错误码，不依赖桥接内部闭包）。

## 7. 通知与回执文案（定稿）

非发起会话的通知（`targetKey !== entry.key` 时多第二行）：

```
🔐 审批 #17：agent 请求使用工具「acp_status」
会话：qq:group:1234
理由：qq-bridge 审批（条目 full-ask）：工具 acp_status {}
参数：（桥接没有收到这次调用的参数，无法展示具体命令）

回复「通过 #17」或「拒绝 #17」；多条一起处理：通过 #17，#18；通过 all 全部放行。
5 分钟内不回复自动拒绝，只放行本次操作。
```

- 第二行只放**会话 key**，不写「群」「私聊」——多平台接入时这两个词分不清平台。
- `参数：` 有内容时按现有 `describeToolArgs` 渲染（`src/bridge-extensions.js`），无内容时用上面这句，去掉现有的「——如不确定请拒绝」尾巴（用户已明确文案）。
- 系统请求（好友/入群）同构，标题换成 `🔐 审批 #18：系统请求「好友申请」`，详情行换成申请信息，末行改为 `5 分钟内不回复视为忽略（不会自动拒绝）。`——与 `timeout: 'expire'` 对齐。
- 决定后的广播（发给除决定者外的其余通知对象）：

```
审批 #17：SR_2897 已通过（qq:private:1000000002）。只放行这一次操作。
审批 #18：SR_2897 已忽略（超时）。请求仍在平台侧等待处理。
```

- 会话内回执保持现状：`✅ 已通过 #17` / `❌ 已拒绝 #17`。

## 8. 回复解析规则

| 输入 | 行为 |
| --- | --- |
| `通过 #17` | 处理 17 |
| `通过 #17，#18` / `通过 #17,#18` | 依次处理两条（中英文逗号都认） |
| `通过 all` | 处理**当前 actor 有权决定**的全部挂起项 |
| `拒绝 all` | 同上，方向为拒绝 |
| `通过`（无编号） | 全局只有 1 条挂起时处理它；多于 1 条时回「当前有多条待处理，请带编号」并列出编号与所属会话 |
| `拒绝 #2` | 同上，方向为拒绝 |
| `通过 #999` | 「没有这条审批」 |

- `all` 的作用域是「`canDecide` 为真的全部条目」，不是字面上的全部——管理员不会因为一句 `all` 批到别人会话里没通知给他的条目。
- 群里的普通群友发这些词，仍然什么都不发生（`canDecide` 为假 → 返回 `false` → 当普通聊天）。

## 9. 配置形状

```json
{
  "approvals": {
    "notify": true,
    "targets": ["requester", "owner", "admins"],
    "timeoutMin": 5,
    "keepRecords": 200
  }
}
```

- 缺省即上面这份（`src/bridge.js` 的 `readConfig` 补默认）。
- `admins[]` 没有 `notify` 字段；管理命令只看注册表权限档，审批回复只看 `canDecide`，没有全局通道开关。

## 10. 测试与验收

**单测**

- `scripts/test-approval-bus.mjs`：类型化超时（`reject` vs `expire`）、`settledBy.by` 形状、记录载入/清空、`respond` 只在允许/拒绝时回调。
- `scripts/test-approval-reply.mjs`（新）：§8 表格逐行。
- `scripts/test-approval-copy.mjs`（新）：发起会话 / 非发起会话 / 系统请求三种渲染。

**集成**（`scripts/test-integration-v030.mjs`）

- owner 私聊批群里发起的审批：成功，群里那条通知收到「已通过」广播。
- 管理员（`config.admins` + `approve`）在私聊批一个通知到他的审批：成功；批一条没通知他的：被拒。
- 群友在群里发「通过 #N」：无动作、不进审批。
- QQ 好友申请事件 → 审批出现 → 回复「通过 #N」→ 适配器收到 `set_friend_add_request(approve=true)`。
- 超时：`agent-operation` 到点变 `denied`；`system-request` 到点变 `expired` 且 `respond` 未被调用。

**控制台**

- 设置弹窗保存后 `/api/requests/settings` 读回一致；关掉 `notify` 后不再收到消息推送。
- 记录列表出现「审批者」；清空后只剩挂起项。
- 扩展 `scripts/test-console-approvals.mjs`：设置读写的校验（`targets` 为空被拒）、记录查询带审批者、清空只清终态、清空后挂起项仍可决定。

## 11. 落地顺序

1. 总线：`type/origin/title/detail/respond`、`onSettle`、`settledBy.by`、记录持久化、类型登记表。
2. 解析器：多编号与 `all`；`canDecide` 收口（此时跨会话审批已可用）。
3. 文案与广播：`renderApprovalRequest` 重写、决定后广播、回执。
4. 配置与 API：`approvals` 段、四个接口、`admins[].notify` 删除。
5. 控制台：列 / 工具栏 / 设置弹窗 / 记录与清空。
6. 平台：入站系统车道 → QQ 请求处理器 → `set_*_add_request` 动作。
7. 文档：改 `docs/guides/ADMIN_CHANNEL.md`、`docs/spec/PERMISSION_IDENTITY_APPROVAL.md`（审批节改指向本文）、`docs/guides/SECURITY_BASELINE.md:75`（控制台令牌可改审批设置/清空记录）、`docs/spec/SESSION_SUBSYSTEM.md:458`、`docs/guides/CONFIGURATION.md`、`docs/guides/TESTING.md:33`、`RULES.md` 权限表、`docs/guides/DSH_DEPLOYMENT.md` 人工验证步骤。

## 12. 风险与取舍

- **记录落盘与隐私**：只存元数据（编号、会话、工具名、标题、决定、应答者、时间），不存参数正文；与 `approvals.previewMaxChars` 的脱敏策略一致。
- **`all` 的爆炸半径**：限定在 `canDecide` 为真的集合内，且回执逐条列出被处理的编号。
- **系统请求超时只忽略不拒绝**：QQ 侧请求本身有有效期，忽略不等于拒绝；文档要向用户说清这个差别。
- **控制台单人操作**：并发决定由总线 `decide` 的 CAS 语义保证，第二条会拿到 `already-settled`（现状已有）。

## 13. 落地前的决定

- **删除 `admins[].notify`**（管理员表里的「通知」列）。通知对象只由 `approvals.targets` 决定；静音某个管理员 = 收回他的「审批」能力位。影响 `src/admin/admins.mjs:165,195,223`、`public/console/pages/config/access-section.js:88,105,131,222`、`config.example.json`。
- **审批表默认展示「挂起 + 最近 50 条已处理」**（§6.1）。

两项均已定，按 §11 的顺序动工。
