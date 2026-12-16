# 身份、权限与审批模型

> 状态：已实施（A1–A4，0.4.2 开发线）。偏差与待办见 `docs/_internal/IDENTITY_APPROVAL_DEVIATIONS.md`。
> 本文定义「谁在说话」「他能让执行体做什么」「越界时谁批准」三条链路的目标形态、现状缺陷与改动清单。
> 阅读顺序：§1 概念 → §2 现状与根因 → §3 目标模型 → §4 改动清单 → §5 旧口径作废 → §6 决策点 → §7 验收。
> 权限条目本身是什么、怎么生成、怎么下发，见 [PRESET_PERMISSION_MODEL.md](./PERMISSION_PRESET_MODEL.md)；本文只改它的**判定与审批**部分。
> 会话标识、准入、档案结构见 [SESSION_SUBSYSTEM.md](./SESSION_SUBSYSTEM.md) 与 [ADMISSION_MODEL.md](./SESSION_ADMISSION.md)。
> 实施规格：`docs/_internal/IDENTITY_APPROVAL_SPEC.md`；任务清单 `docs/_internal/IDENTITY_APPROVAL_TASKS.md`；偏差记录 `docs/_internal/IDENTITY_APPROVAL_DEVIATIONS.md`。

---

## 1. 三个核心概念

桥接与具体平台无关的部分只有三个抽象，其余都是平台实现：

### 1.1 发送者身份（Sender Identity）

每条进入模型的会话记录都必须带**一个**身份判据字段。除此之外不允许再有第二个表达"这个人是不是主人"的字段。

```
who = 'self' | 'owner' | 'admin' | 'member' | 'system'
```

- `self`：桥接自己发的消息（模型自己的历史发言）。
- `owner`：配置里 `owner` 命中的地址。
- `admin`：`admins` 名单命中且有能力位。
- `member`：其他参与者。
- `system`：入群、撤回、改名这类系统通知。

平台附加属性必须用**另一套词表**，不能与身份判据共用"owner"这个词。QQ 群身份落成 `groupRank = 'group-owner' | 'group-admin' | 'group-member'`。

> 这一条是整个身份链路的根：只要"owner"同时能表示"主人"和"群主"，模型就一定会把两者混起来。

### 1.2 能力边界（Capability Boundary）

一次工具调用能不能执行，由**执行体**裁决，桥接不复制这张表。

- 执行体给出的边界是"沙箱模式 + 审批策略"两个旋钮的打包，桥接只认**条目名**。
- 桥接额外只做两件执行体做不到的事：
  1. **工具面裁剪**：桥接驱动的会话根本不该出现的工具（子代理、工作流、插件管理、定时任务、会话查询……），在注册期摘除、执行期拦截。
  2. **凭据保护**：`config.json`、`~/.dsh/.credentials.yaml`、`~/.dsh/guard` 与控制台令牌这些文件，任何权限条目下都不可读。

群聊与私聊走同一条判定：会话形态不参与权限判定，桥接不在执行体给的边界之上再叠一层。

### 1.3 审批（Approval）

一次审批是一个**有状态的对象**，不是一条聊天消息（完整规格与文案：[APPROVALS.md](./PERMISSION_APPROVALS.md)）：

```
Approval = {
  id           序号（跨重启不复用）
  type         agent-operation | system-request | 扩展类型（登记在 src/admin/approval-types.mjs）
  origin       agent | platform | …
  key          会话标识（系统请求可能为空：好友申请还没有会话）
  sessionId / requestId / toolName / callId
  title / detail / reason / displayReason / args / argsKnown
  createdAt / expiresAt
  state        pending | allowed | denied | expired | cancelled | outdated
  settledBy    { by: { kind, address, name, role }, decision, source, at }
  respond      平台回执（系统请求才有）
}
```

**核心不变量**：审批由桥接持有唯一状态；应答者可以有多个（QQ 回复、控制台、执行体自己的客户端），**第一个决定生效**，其余应答者收到「已处理」；决定权只在 `canDecide(entry, key, actor)` 一处判——owner，或收到过该条通知且具备 `approve` 能力位的管理员。终态只落元数据到 `state/admin/requests.jsonl`，挂起项不落盘。

---

## 2. 现状与根因

> 本节记录统一审批链路落地前的问题与证据，均已修复；保留用于追溯设计动机。当前行为以 [APPROVALS.md](./PERMISSION_APPROVALS.md) 为准。

### 2.1 问题一：认错主人

代码里没有任何"谁是主人"的权威注入；模型只能从快照字段里推断，而快照里有三个互相打架的信号：

| 信号 | 产生处 | 问题 |
| --- | --- | --- |
| `botRole` | 入站消息 `src/bridge.js:14520` 写整个 actor 对象 | 类型不统一：库里既可能是对象，也可能是裸字符串 `"owner"`；`src/session/identity.mjs:27-31 roleNameOf` 两种都要认 |
| `isOwner` | `src/bridge.js:14595-14612` `recordSentMessagesV2` 无条件写 `true` | 每条自己发的消息都带；随后被 `src/model-view.js:50` **删除** |
| `groupRole` | `src/bridge.js:14522` 写入 OneBot `sender.role` | 群里真正的群主值为 `"owner"`，与"主人"同词 |

人格卡（`roles/星苒-内部.md:49` 及其 provider 副本）写的判据是：

> `isOwner 为 true 的才是「主人」。`

而这个字段已经被模型视图删掉。于是模型手上唯一还能命中"owner"字样的东西就是：自己的 `botRole:"owner"`、群主的 `groupRole:"owner"`。

运行记录里的现场（`state/session-runtime.json`，会话 `qq:group:1000000012`）：群主 `1000000013` 的 `groupRole` 是 `"owner"`，`botRole` 是 `{"role":"user"}`；他说话后 bot 回「主人你笑得也太开心了」，他反驳「我不是你主人」，bot 改口「那人家叫错了」。

次级缺陷：

- `src/bridge.js:14554-14581` `appendSocialV2Poke` 不写任何身份字段，形参 `isOwner` 解构后从未使用 —— 拍一拍唤醒时快照里没有任何身份信息。
- `src/bridge.js:14475` `appendSocialV2Message` 收了 `isOwner` 参数但从没写进消息对象 —— 死参数。
- `src/bridge-extensions.js:135-153` 人物卡的 owner 过滤用**已废弃的** `cfg.ownerQQ`，且只在私聊生效（`isPrivateKey`），群里真主人与普通群友完全同形。
- `docs/spec/SESSION_SUBSYSTEM.md:592` 写着「`roleTagOf()` 按 `botRole` 给上下文行加【主人】/【管理员】前缀」，但 `roleTagOf` 与「【主人】」在 `src/` 下零命中 —— 这个本该防错的机制从未实现。
- `src/bridge.js:2115-2121` `isOwnerAuthor` 的账号比较在本部署两侧都是空串（`owner.account === ''`、`cfg.platform.account === ''`），判定退化为「裸 id 相同 + 同平台」。一旦把平台账号填成非空（例如 `SnowLuma`），真主人的每条消息都会掉成 `role:'user'`，模型连唯一的正确信号都没了 —— 这解释了"有时对、有时错"。

**根因一句话**：模型可见的身份字段既不唯一也不正交，而人格卡引用的判据字段又已经被删除。

### 2.2 问题二：切换权限条目不生效（两层原因叠加）

**第一层：守卫读错了对象，恒定看到部署默认值。**

`artifacts/dsh/qq-agent-presets/qq-tool-restrict.mjs:281-295`：

```js
const agent = exec?.agent;
if (agent === undefined) return null;
const policy = ctx.sandboxPolicy.resolve({ session: agent.session });
```

DSH 的 `Agent` 类型只有 `{ readonly id: SessionId }`，**没有 `session`**。`agent.session` 恒为 `undefined`，`resolve({session: undefined})` 走"无会话"分支，返回部署默认的 `mode` 与部署默认的 `workspaceRoot`（`@deepseek-ai/dsh-sandbox-policy/src/index.ts:208-230`：`mode: request.mode ?? (session===undefined ? undefined : overrideOf(session)) ?? defaultMode`；`workspaceRoot: sessionWorkspaceRoot(undefined) → this.workspaceRoot`）。

后果：

- 无论会话钉了哪个条目，守卫看到的都是部署默认模式，条目切换对它完全无效；
- `workspaceRoot` 也不是会话目录，任何落在会话目录内的路径都可能被判"越界"。

> 部署默认模式的具体取值取决于 `sandbox-policy` 的 `config.mode`（schema 默认 `read-only`）。不管它是什么，都与会话钉的条目无关 —— 这就是"工作区读写时也无法正常读写"。

**第二层：`danger-full-access` 条目自带 `approval: never`，把闸门的 `ask` 直接掐死。**

DSH 的权限条目是 `{sandbox, approval}` 两个旋钮的打包（`@deepseek-ai/dsh-permission-presets/src/index.ts:57-67`）。本机部署（`~/.dsh/profiles/desktop/cordis.patch.yml:113-130`）：

```yaml
read-only:          { sandbox: read-only,          approval: ask  }
workspace-write:    { sandbox: workspace-write,    approval: ask  }
danger-full-access: { sandbox: danger-full-access, approval: never }
full-ask:        { sandbox: danger-full-access, approval: ask, name: QQ 桥接 L3（完全访问 + 每次审批） }
```

`approval: never` 在**派发 waterfall 之前**由服务强制返回 `rejected`（`docs/subsystems/approval.md`）。而 `qq-approval-gate.mjs` 的 `policyOf('danger-full-access')` 是"除只读与 MCP 外全都要审批"——于是每一次 `ask` 都在到达桥接之前被拒绝，工具调用收到 `the user rejected tool X` 而 QQ 侧从未收到审批请求。

结论：**"完全权限"配合闸门在当前条目表下必然什么都干不了**；真正与之配套的是 `full-ask`，但桥接侧没有任何地方引用它。

补充：本机 `config.json:6` 的 `agentPreset` 是字符串 `"qq-chat"`，不符合三态口径（`inherit | injected | agent-default`），被静默归一成 `injected` —— 这类"不合法的配置值被静默纠正"应当改为启动期报错。

### 2.3 问题三：控制台审批页只能看不能管

> **现状（2026-11-29）**：本节是提出时的抽样结论。控制台现在既能决定也能作答——
> `POST /api/requests/:id/decide`、`POST /api/requests/:id/answer`，列表列是
> 编号 / 类型 / 会话 / 详情 / 状态 / 应答者 / 操作；旧 `/api/approvals*` 已删除。
> 设置、记录与清空见 `docs/spec/PERMISSION_APPROVALS.md` §6。

- 所有审批决定只有一条路径：`src/bridge.js:15829 tryHandleApprovalReply(key, text, actor)`，签名是「会话 key + 人话 + actor」，**HTTP 层零引用**。
- 当时控制台没有任何审批决定端点（全仓库不存在 `POST /api/pending`、`/api/admin/approve`、`/api/requests/*`）；现已由 `POST /api/requests/:id/decide` 与 `POST /api/requests/:id/answer` 补齐。
- `GET /api/pending`（`src/bridge.js:8212-8229`）已经返回了 `approvalId`、`argsKnown`、`expiresAt`，但前端 `public/console/pages/sessions/page.js:397-437` 只渲染「会话 / 类型 / 详情」三列，没有按钮、没有表单、连编号都不显示；页面说明（`:1153`）原文：「「审批 / 提问」只读，批准或回答都要去对应会话里回复。」
- `src/admin/approvals.js` 没有 `decide()`；`resolveReply` 的入参是「会话 key + 人话」，天然无法表达「第 7 号，批准」。
- 控制台单 token 一律按 owner 处理（`docs/spec/SESSION_SUBSYSTEM.md:420`），但 HTTP 层没有任何「请求 → actor」的构造；`actorForKey`（`src/bridge.js:4034-4040`）只接受会话 key。

### 2.4 问题四：审批状态与执行体客户端不同步

DSH 的 `approval/request` 是 **waterfall**，允许多个应答者，"先 claim 者作数"。任何一个应答者给出结果后，网关会向其余所有收到过该请求的客户端推送取消帧：

- 帧类型：`RemoteEventCancellationFrame{ type: 'cancel', eventId }`，注释原文「Cancellation of a pending waterfall previously delivered under the same id.」（`@deepseek-ai/dsh-api-gateway/src/stream-protocol.ts:67-71`）。
- 触发点：`finishRemoteEvent()` 在 `settleRemoteEvent`（有人给出 `{kind:'result'}`）与 `cancelRemoteEvent`（拒绝/中止）**之前**执行，并向每个收到过该请求的 client 入队 `{type:'cancel', eventId}`（`@deepseek-ai/dsh-api-gateway/src/index.ts:740-762`）。

而桥接的 `$events` 泵只处理 `ready` / `waterfall` / `emit`，取消帧被显式丢弃：

```js
// src/agent-side/adapters/dsh/client.mjs:861,863
// 其他 emit/waterfall 事件当前桥接不需要，保持忽略
// emit/cancel 帧忽略
```

于是：用户在 agent 应用里点了同意 → 网关 settle → 桥接收到 `cancel` 却丢掉 → 挂起表里的 #n 一直留到 `timeoutMs` → `onApprovalTimeout`（`src/bridge.js:4586`）给执行体回 `rejected` 并给 QQ 发「⏰ 审批 #n … 超时未回复，已自动拒绝」——而工具其实已经执行完毕。

`scripts/probe-020-protocol.mjs:11-12` 的采样清单只列了 `ready` / `waterfall` 帧形状，从未采样过 `cancel`，所以这层语义一直没被验证。

---

## 3. 目标模型

### 3.1 身份投影（核心）

**唯一判据字段** `who`，由核心定义枚举，平台适配器负责映射：

```
核心：SENDER_ROLES = ['self','owner','admin','member','system']
      senderRole(model) → 决定上下文行如何标注与提示词如何引用
QQ 适配器：OneBot 事件 → who + groupRank
```

模型视图（`src/model-view.js`）的输出规则：

| 消息来源 | 模型看到的字段 |
| --- | --- |
| 自己发的 | `who: 'self'` |
| owner | `who: 'owner'` |
| 管理员 | `who: 'admin'`（可带 `caps`） |
| 普通群友/陌生人 | `who: 'member'` |
| 系统通知 | `who: 'system'` |
| 群聊消息（附加） | `groupRank: 'group-owner'|'group-admin'|'group-member'` |

不再存在 `botRole`、`isOwner`、`isSelf`、`ownerLabel`、`groupRole`。

私聊与群聊用同一套字段：私聊也带 `who`（`self`/`owner`/`admin`/`system`），群聊额外带 `groupRank`。不因会话类型省略字段，避免模型面对两种形状。

**渲染规则**：上下文行按 `who` 加前缀（`【主人】`/`【管理员】`），这一段必须真正实现。

**判据句只出现一次**，放在常驻身份块（`src/bridge.js:14936-14949` 的 `selfIdentityTextV2()`）里，作为独立的一行：

```
消息里的 who 标系统身份，owner 是主人；groupRank 是群内角色，两者独立；
```

原文「消息里的 botRole 是桥接身份、groupRole 是群身份，两者独立」从快照脚注里删除，不再替换——一句话只在一处，条数设为 0 时判据也仍在。其余提示词不新增、不改动；人格卡里的同类判据句由用户在外部的记忆系统里自行维护，不属本批范围。

**注入条数的边界（`wakeMessageLimit` 允许 0）**

- `0` 表示「不从会话里注入消息正文」，模型只能自己调动作 `inbox_snapshot`（传 `since`）取；此时**整块脚注被替换**为一行状态：

  ```
  未读 3 条本次未内联；partial=true 时用 inbox_snapshot(since=812) 读取。收尾时把已处理到的 readThroughSeq 交给 turn_finish。
  ```

  替换而非截断：原文的「以上消息已提供，无需重复查询」在零注入时是错的，不能留。
- `wakeRecentLimit` 已允许 `0`；两者同时为 0 时同上，不出现 `messages`/`recent` 数组。
- `inlineWakeMessages=false` 与条数 0 的区别：前者整块不出现（工具仍可用），后者保留这一行状态，模型才知道从哪个 `seq` 接着读。
- 这条状态行不与别处重复：`since` 只在动作 schema（`src/actions/groups/inbox_snapshot.mjs`）里作为参数说明出现，提示词里讲"接着读"的只有本块。同类先例是 `src/bridge.js:12791` 的 `【调度说明】`（消息被缓冲上限挤出时给一行状态）。
- 消息条数、字符预算和注入开关由调度核心读取当前平台的 `scheduling.messageInjection`。平台适配器负责解析消息段。设置入口为「平台配置 → 调度机制 → 消息注入」。

### 3.2 执行期判定（核心 + DSH 适配器）

守卫与闸门的分工重新划清：

| 判定 | 归属 | 依据 |
| --- | --- | --- |
| 会话的沙箱边界在哪 | 执行体 | 会话钉的条目的 `sandbox` |
| 文件/命令能不能执行 | 执行体 | 沙箱模式 |
| 需不需要人工批准 | 执行体 | 条目的 `approval` + 沙箱越界 |
| 桥接专属工具该不该出现 | 桥接（核心规则，平台无关） | 工具能力分组 |
| 受保护凭据能不能读 | 桥接（核心规则，平台无关） | 凭据文件清单 |

守卫只保留"桥接专属"的两件事，**不再从沙箱模式反推工具表**：

- 注册期 `ctx.tools.restrict()` 摘除桥接专属工具；
- 执行期 `ctx.tools.guard()` 只拦：桥接专属工具残留调用、受保护凭据文件。

守卫不依赖会话，也不需要沙箱策略：没有「拿不到会话就 fail-closed」这一档，因为它的判定里没有会话这一项。

DSH 适配器侧的唯一实现要求：**必须先取到真实 `Session` 再解析策略**（这条约束属于闸门与桥接内核，不属于守卫）。

```js
const session = exec.agent === undefined ? undefined : ctx.sessions.get(exec.agent.id);
if (session === undefined) return DENY_UNAVAILABLE;
const policy = ctx.sandboxPolicy.resolve({ session });
```

### 3.3 审批总线（核心）

```
                    ┌──────────────┐
  执行体 approval ──▶│  审批表       │◀── 控制台 decide
                    │ (唯一状态源)  │◀── QQ「通过 #n」
                    └──────┬───────┘
                           │ settle(entry, via, actor)
                  ┌────────┼─────────┬──────────────┐
                  ▼        ▼         ▼              ▼
             QQ 通知   控制台刷新  执行体回执   审计
```

- **入口**：执行体请求（`approval/requested`）、超时、外部撤回（`cancel` 帧）。
- **决定入口**：QQ 文本（`通过 #7`）、控制台按钮（`POST /api/requests/:id/decide`）。
- **出口**：`settle()` 一次性收尾，写审计，通知其余观察者。
- **撤回**：收到 `cancel` 帧时把对应 `requestId` 的挂起项标为 `withdrawn`，**不再回执 `rejected`**，也不触发超时通知。
- **重连**：DSH 会把 pending 请求补投给新连上的 owner 客户端；桥接收到重复 `requestId` 时按现有去重逻辑返回同一编号。
- **通知不合并**：每条审批单独发一条 QQ 消息，同一会话有多条 pending 时按编号逐条列出，不做摘要合并。
- **控制台不二次确认**：点按钮即决定，结果以 toast 反馈。

### 3.4 条目选择与审批通道（D1 已定）

**决定（§6 D1-b）**：「完全访问」就是「不再有任何审批」，桥接不拦、但要写明；「完全访问 + 每次审批」由另一个条目承担。

实现上不维护任何名单，而是让**闸门读条目声明的审批策略**：

- 桥接内核（进程外）经远程接口只能拿到 `{value, name, description}`，读不到 `approval`（`dsh-permission-presets/src/index.ts:291-298` 的 `catalog()` 只返回 `optionOf`）。
- 但**闸门插件运行在 DSH 宿主内**，可以注入 `permissionPresets` 并调用公开方法 `current(session): string` 与 `resolve(name): PresetSpec`（`src/index.ts:343-345`、`:369-375`），由此拿到 `spec.approval`。
- 闸门规则：
  - `spec.approval === 'ask'` → 按现有策略发起审批；
  - `spec.approval === 'never'` → **不发起审批**（沙箱即边界；完全访问下本来就没有边界）；
  - `current()` 返回 `custom`、或取不到 `session` → fail-closed 拒绝。

由此两个条目的语义各自成立，用户显式选择：

| 条目 | 沙箱 | 审批 | 桥接行为 |
| --- | --- | --- | --- |
| `workspace-write` | 工作区 | ask | 越界才问 |
| `full-ask` | 完全访问 | ask | 每次都要问 |
| `danger-full-access` | 完全访问 | never | 不问，直接执行 |

**单一询问者规则（一次操作至多一次审批）**：执行体在沙箱边界上本来就会发起审批，因此闸门只在"执行体没有边界"的情况下代问：

| 条目 | 谁来问 |
| --- | --- |
| `approval: ask` + 有边界（`read-only` / `workspace-write`） | 执行体（越界时） |
| `approval: ask` + 无边界（`danger-full-access`） | 闸门（每次，因为执行体永远不会越界） |
| `approval: never` | 没有人问 |

否则同一次工具调用会先被闸门问一次、再被沙箱问一次，违反"一次操作至多一次审批"。工具参数自带 `sandbox_permissions`（升权重试）时同样归执行体，闸门只做放行判定。


> 这推翻了原先「`danger-full-access` 下没有边界，所以闸门自己要求审批」的设计前提：该前提在执行体的 `never` 策略前根本不成立。取而代之的是显式语义 —— **选了无审批条目就等于放弃审批**，控制台与 `/perm` 必须在选项上写清楚。

---

## 4. 改动清单

### 4.1 核心（与平台无关）

| # | 文件 | 改动 |
| --- | --- | --- |
| C1 | `src/admin/approvals.js` | 增加 `decide(id, { decision, actor, via })`；`resolveReply(key, text)` 降级为"把 QQ 文本解析成 `{id, decision}`"的语法糖；增加 `withdraw(requestId, reason)`、`settle` 回调 `onSettled(entry, {via, actor})`；导出状态机 `pending/allowed/denied/expired/withdrawn` |
| C2 | `src/admin/approvals.js` | 删除"只能由 QQ 消息消费"的安全边界注释，改为"每个应答者都由自己的鉴权入口构造 actor，模型没有任何决定工具" |
| C3 | 审批表调用方 | `src/bridge.js:15829` 与 `:16939-16954` 改为走 `decide()`；超时走 `decide(id,{decision:'denied', via:'timeout'})`，`withdrawn` 状态跳过超时 |
| C4 | 新增 `src/admin/identity.mjs` | `who` 枚举、`senderRole()`、`groupRank` 映射与渲染前缀，核心不依赖 QQ |
| C5 | 工具能力分组 | 从"按沙箱模式判定"改为"按桥接专属工具集判定"，判定表独立成纯函数并单测 |
| C6 | HTTP 决定端点 | `POST /api/requests/:id/decide`（控制台 token = owner actor），见 D2 |
| C7 | 审计 | 新增 `approval.withdrawn`、`approval.decided` 的 `via` 字段（`qq|console|agent-client|timeout`） |

### 4.2 DSH 平台适配器

| # | 文件 | 改动 |
| --- | --- | --- |
| D1 | `artifacts/dsh/qq-agent-presets/qq-tool-restrict.mjs` | 注入 `sessions`，`ctx.sessions.get(exec.agent.id)` → `resolve({session})`；取不到即拒绝 |
| D2 | 同上 | 删除"按 `policy.mode` 反推工具表"的逻辑，只保留桥接专属拦截 |
| D3 | `src/agent-side/adapters/dsh/client.mjs` | 处理 `{type:'cancel', eventId}` → 发 `approval/withdrawn` 帧；删除"emit/cancel 帧忽略"注释 |
| D4 | `src/agent-side/adapters/dsh/events-plane.mjs` | 处理 `approval/withdrawn`：调 `approvals.withdraw(requestId)`，不再保留挂起项 |
| D5 | `src/agent-side/adapters/dsh/port.mjs` | `respondPermission` 找不到挂起项时不再当错误抛出（已由别处决定属正常路径），返回 `{ok:false, reason:'already-settled'}` |
| D6 | `artifacts/dsh/qq-agent-presets/qq-approval-gate.mjs` | 注入 `permissionPresets`，用 `current(session)` + `resolve(name).approval` 决定是否发起审批：`ask` 才问，`never` 不问，`custom`/取不到会话 fail-closed；删除"危险条目下自行加闸"的固定策略 |
| D7 | `scripts/probe-020-protocol.mjs` | 采样 `cancel` 帧形状，纳入回归 |

### 4.3 QQ 平台适配器

| # | 文件 | 改动 |
| --- | --- | --- |
| Q1 | `src/user-side/adapters/qq/inbound.mjs` | 入站消息映射出 `who`（核心枚举）+ `groupRank` |
| Q2 | `src/bridge.js:14520,14522` | 不再写 `botRole` / `groupRole` |
| Q3 | `src/bridge.js:14595-14612` `recordSentMessagesV2` | 自己的消息写 `who:'self'`，不写 `isOwner` |
| Q4 | `src/bridge.js:14554-14581` `appendSocialV2Poke` | 补身份字段，使用传入的 sender |
| Q5 | `src/bridge.js:14475` | 删除 `appendSocialV2Message` 的死参数 `isOwner` |
| Q6 | `src/bridge-extensions.js:135-153` | 人物卡的 owner 过滤改用结构化 `cfg.owner`，并且群聊也标注 |
| Q7 | `src/model-view.js:45-60` `compactModelMessage` | 输出 `who` / `groupRank`，删除 `botRole`/`isOwner`/`isOwner`→`botRole` 的转换 |

### 4.4 控制台

| # | 文件 | 改动 |
| --- | --- | --- |
| U1 | `public/console/pages/sessions/page.js:397-437` | 待处理列表加操作列：编号、工具、参数摘要、到期倒计时、「批准」「拒绝」按钮、批量处理 |
| U2 | 同上 `:1153` | 页面说明改为"可在本页直接处理，也可在会话里回复「通过 #n」" |
| U3 | `src/bridge.js:8211-8229` | `GET /api/pending` 补 `state`、`createdAt`、`decidedBy`；`argsKnown` 在真值时返回摘要而不只是布尔 |
| U4 | `src/launcher/control-center.mjs:700` | 空态文案删除"审批只能由 owner 在 QQ 里回复" |
| U5 | 新增 | `POST /api/requests/:id/decide`，与 QQ 回复共用 `decide()` |

### 4.5 文档与脚本

| # | 文件 | 改动 |
| --- | --- | --- |
| X1 | `docs/spec/EXTENSION_PLATFORM.md:274-285` | 把 `resolve({session: agent.session})` 的契约描述改成实际契约（先取 `Session`） |
| X2 | `docs/spec/PERMISSION_PRESET_MODEL.md` | §守卫/闸门按新分工重写；补"审批条目必须带审批通道"的不变量 |
| X3 | `docs/spec/SESSION_SUBSYSTEM.md:592` | `roleTagOf()` 描述与实际一致（要么实现要么删） |
| X4 | `docs/guides/DSH_DEPLOYMENT.md:259` | `ownerQQ` 描述改结构化 `owner` |
| X5 | `docs/guides/ADMIN_CHANNEL.md:74` | 审批回复口径补控制台路径 |
| X6 | `docs/guides/SECURITY_BASELINE.md:75` | 控制台令牌确实拥有审批权（端点落地后） |
| X7 | `README.md:37,117`、`README.en.md:27,117` | 删除 `L1~L3` / `TOTP` / `/mode` 口径（当前模型已无此概念） |
| X8 | `scripts/check-profiles.mjs` | 删除已不存在的"行为引擎/行为类型/行为档案"断言（0.4.2 删除 `src/behaviors/` 后必挂） |
| X9 | `scripts/test-agent-preset-patches.mjs`、`scripts/test-audit-setup-guards.mjs`、`scripts/verify-adaptation.mjs` | 假 ctx 必须给真实的 `Agent` 形状（`{id}`）与能返回 `Session` 的 `sessions`；新增"传 `agent.session` 即失败"的契约断言 |

---

## 5. 旧口径作废（不留兼容层）

以下东西在实施后**不再合法**，不保留别名、不保留迁移脚本、不保留旧字段的读写路径：

1. 模型视图里的 `botRole`、`isOwner`、`isSelf`、`ownerLabel`、`groupRole` —— 一律只认 `who` / `groupRank`。
2. 仓库内提示词里对 `isOwner` 的引用 —— 改为 `who`；人格卡在仓库外、由用户自行维护，不在本批范围。
3. `appendSocialV2Message` 的 `isOwner` 形参、`appendSocialV2Poke` 的 `isOwner` 形参。
4. `cfg.ownerQQ` 派生字段与其消费点（人物卡过滤等）—— 只认结构化 `cfg.owner`。
5. 守卫按 `sandboxPolicy.resolve({ session: agent.session })` 取策略的写法。
6. `client.mjs` 丢弃 `cancel` 帧的分支。
7. `resolveReply` 作为唯一决定入口的写法。
8. README 里的 `L1~L3` / `/mode` / `TOTP` / `confirm code` 描述。
9. 控制台"审批只读"的所有文案与文档表述。

`config.json` 里不合法的值（例如 `agentPreset: "qq-chat"`）**不静默纠正**：启动期报错并指出合法取值。

---

## 6. 决策点

### D1 「完全权限」与审批通道如何共存（**必选**）

背景：DSH 条目自带审批策略；`danger-full-access` 是 `never`，桥接的 `ask` 到不了，工具被直接拒绝。桥接远程接口读不到条目的 `approval` 值。

- **D1-a 禁用无审批通道的条目**：桥接在 DSH 平台声明里列出"可用条目"（`read-only`、`workspace-write`、`full-ask`），控制台与 `/perm` 只提供这些；`danger-full-access` 显示为"桥接不可用：该条目关闭了审批"。用户要"完全访问 + 每次审批"就选 `full-ask`。
  - 代价：多一份声明；DSH 新增条目时需同步声明。
  - 好处：不变量直白可测，"桥接驱动的会话永远有审批通道"成立。
- **D1-b 允许并明确语义**：`danger-full-access` 可选，但桥接闸门在该条目下**不 ask**（直接放行），界面明确写"完全访问 = 不再有任何审批"。
  - 代价：QQ 驱动的 agent 可以无任何人工介入执行任意命令；这是安全边界的实质放弃。
- **D1-c 桥接自持审批**：闸门在 `tools/pre-execute` 内部完成 QQ 往返并直接返回 allow/deny，不再依赖执行体的审批策略。
  - 代价：审批不再出现在 agent 应用里（与问题四的诉求相反）；与 DSH 原生审批双轨并存，语义重复。

推荐 **D1-a**，并把 `full-ask` 在控制台标注为"完全访问 + 每次审批"。

> **已定：D1-b**。但落地方式比原先设想的更彻底——不需要名单：闸门在 DSH 宿主内可以读到条目声明的审批策略（`permissionPresets.current()` + `resolve()`），于是"要不要发起审批"直接由条目自己声明，见 §3.4。选择 `danger-full-access` 即等于显式放弃审批，控制台与 `/perm` 必须在选项文案里写明这一点。

### D2 控制台决定端点的权限

- **D2-a（推荐）**：仅控制台 token 可调用，一律按 owner 构造 actor；agent token 明确 403（与 `src/bridge.js:6026-6043` 的既有白名单一致）。
- **D2-b**：允许管理员 token 调用，受 `approve` 能力位约束。

### D3 身份词表

- 字段名英文枚举（`who`），渲染前缀中文（`【主人】`）。备选：直接用中文字面量。推荐前者：与既有快照字段风格一致，且便于多语言复用。

### D4 群聊是否显式标注 owner

- **D4-a（推荐）**：标注（`who:'owner'`）。当前群里真主人与普通群友完全同形，是误判的放大器。
- **D4-b**：不标注，群里一律 `member`。更保守，但模型仍会靠语气猜。

### D4 的落地结构（已定）

判据只出现在**一处**提示词里，风格留在角色卡，平台事实留在适配器：

| 层 | 归属 | 载体 |
| --- | --- | --- |
| 判据 | 桥接（每次唤醒随快照现算） | `src/bridge.js:14969` 的快照脚注一句 |
| 风格 | 角色卡（用户资产，外部维护） | 外部记忆系统里的卡 |
| 平台事实 | QQ 适配器 | OneBot `sender.role` → `groupRank` |

落地动作：

1. **判据句落到常驻身份块**（唯一提示词改动）：`selfIdentityTextV2()` 增一行新判据句，快照脚注里的 `botRole/groupRole` 子句删除（不替换），见 §3.1。篇幅与原句相当，不逐字段解释。
2. **上下文行按 `who` 标注**（`【主人】`/`【管理员】`），让判据不只靠一句话。
3. **群聊照常标注 `who: 'owner'`**，并让 `core-people`（`src/bridge-extensions.js:135-153`）在群聊里也标注；它现在用废弃的 `cfg.ownerQQ` 且只在私聊生效。
4. **清理已删机制的提示词段**：`profiles/platforms/qq/prompt.md:35-37`（及 `prompt.default.md` 同位置）还在讲「模式切换 / 提升权限 / 关掉审批 / 确认码」，这套机制已不存在，必须删掉。
5. **角色卡不在本批范围**：卡里的同类判据句由用户在外部的记忆系统自行维护，本仓库不改。

已知副作用：群里标出 `who:owner` 之后，模型可能对主人在群里明显区别对待（更顺从、更主动回应）。这是产品取舍，不是 bug。

### D5 审批通知的默认去向

**已定为 D5-a**：`notifyTargetsOf(entry)`（`src/bridge.js`，取代早先写死的名单）按 `config.approvals.targets` 算收件人（发起会话 / 所有者 / 具「审批」能力位的管理员），QQ 通知与控制台并列入口，不额外推送。收到通知的人在自己会话里就能决定；`admins[].notify` 逐人开关已删除，静音某人 = 收回其「审批」能力位。详见 [APPROVALS.md](./PERMISSION_APPROVALS.md) §3.2–§3.3。

### D6 归档目录口径

`docs/archive/` 里的旧设计稿（如 `docs/archive/models/RESOURCE_MODEL.md:32` 的 L1/L2/L3 映射）是否一并清理？建议保留 archive 作为历史追溯、但在 `docs/README.md` 标注"不作为规范"，其余现行文档全部改净。

---

## 7. 验收

1. **身份**：群主说话、bot 自己说话、陌生人私聊三种场景下，模型快照里 `who` 分别正确；`grep -r "isOwner\|botRole\|groupRole" src/` 只应命中注释或零。
2. **权限**：会话钉 `workspace-write` 后，写会话目录内文件成功、写目录外文件触发审批；钉 `danger-full-access` 后同样一次写入**直接执行且 QQ 侧收不到任何审批请求**；钉 `full-ask` 后每次执行都收到审批请求；三种情况下 `readPermission()` 回读一致。
3. **控制台**：发起一次审批 → 控制台直接批准 → QQ 侧收到"已由控制台批准" → 工具执行；未超时的挂起项在批准后立即消失。
4. **同步**：在 agent 应用里同意 → 桥接挂起项在数秒内变为 `withdrawn`/已决定，不再回 `rejected`，QQ 不发"已自动拒绝"。
5. **fail-closed**：`ctx.sessions.get()` 返回 `undefined` 时，守卫拒绝而不是放行。
6. **注入边界**：`wakeMessageLimit=0` 时快照块只剩一行状态（未读条数 + `since`），无 JSON、无消息正文；`inlineWakeMessages=false` 时整块不出现；两种情况下判据句仍在身份块里。
7. **回归**：`npm run test:console-ui`、`npm run test:agents`、`npm run verify:artifacts`、`npm run verify:adaptation`、`npm run test:hardening` 全绿；`scripts/check-profiles.mjs` 不再因 `src/behaviors/` 缺失而崩溃。
