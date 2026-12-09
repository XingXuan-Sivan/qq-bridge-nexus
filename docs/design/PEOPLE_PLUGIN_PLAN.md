# 人物库从核心剥离：方案

> 状态：已拍板（2026-12-09）。具体接口、包结构、命令/工具/路由、页面与验收见 [`PEOPLE_PLUGIN_SPEC.md`](PEOPLE_PLUGIN_SPEC.md)。
> 决议：提示词 A 方案（删核心 `people` 锚点，插件落插件区）；插件 id `people`；人物页 P3；配置项全部走插件 `configSchema` 自动表单，不另做“设置页”。

## 1. 结论

人物库要从核心**整块**移出，做成只对 QQ 生效的内置插件 `people`。但这不是纯插件搬家：插件宿主目前缺一组**通用的平台观察与唤醒能力**，必须先补。

- 插件拥有：人物数据、`<people>` 注入、`/whois` 等命令、`get_member` 工具、人物 HTTP/页面、成员事件与对账。
- 核心拥有：平台中立的入站事件分发、会话成员名录、唤醒执行、通用命令/动作/页面宿主。
- 核心不再知道：QQ 号、`QQ_RE`、`people.json`、`/whois`、`get_member`、`continuity` 配置。

补宿主接口时按“任何平台插件都能用”设计，不能为 people 造专用口子：

| 能力 | 通用接口 | 其他插件的可能用途 |
| --- | --- | --- |
| 平台事件 | `onPlatformEvent`（`member.joined/left/updated`、`session.connected/disconnected`） | 审核、欢迎、 moderation、CRM |
| 成员名录 | `ctx.members.list(sessionKey)` | 白名单、角色同步、群管 |
| 本轮参与者 | prompt 上下文 `participants` | 任何“只针对本轮说话者”的提示词 |
| 唤醒请求 | `ctx.wake.request({ sessionKey, reason, text })` | 提醒、外部事件触发 |
| 平台范围 | `ctx.platforms` | 任何只对某平台生效的插件 |
| 入站发送者 | `onInbound` 增加 `sender` 字段 | 任何需要名片/昵称的插件 |

这些接口都不含 QQ 字段；QQ 只存在于 people 插件内部。

## 2. 为什么不能只删 `/whois`

`/whois` 只是入口。它背后的 `src/social/people.js`（650 行）以 QQ 号为唯一主键，作用域是 `group:<群号>` / `private:<QQ号>`；同一份数据还被六条链路使用：

| 链路 | 位置 |
| --- | --- |
| 提示词 | `core-people` / `peopleText` |
| 消息观察 | `ext.observeMessage` |
| 入群/退群/改名 | `handleMemberNotice` → `processMemberEvent` |
| 成员对账 | `reconcileConversationMembers` |
| AI 工具 | `get_member` 三个 op |
| 控制台/HTTP | `/api/people*`、`/api/socialV2/person*`、跨群 presence |

只删命令，等于把平台假设留在核心更深处。

## 3. 现状

- 当前 `config.json` 的 `continuity.enabled=false`，所以实际运行中 `observeMessage` 直接 return、`peopleBlockFor` 为空、人物 API 403；`state/social/people.json` 不存在。**从未真正生成过 `<people>`**，迁移后必须重新验证链路，不能拿旧行为当基线。
- 控制台没有人物页；`/whois` 只在私聊斜杠命令里存在，`/help` 之外不可发现。
- `src/social/people.js`、`memory-policy.js`、`conversation-events.js`、`conversation-config.js` 四个文件都与人物库耦合；`bridge-extensions.js` 是门面。
- 配置面 `continuity.*` 包括 `enabled / sharePolicy / inject.* / reconcileOnConnect / joinEvents / leaveEvents / conversations.*`，全部是人物语义。
- 数据 `state/social/people.json` 是 QQ 主键，不能留在核心状态目录。

## 4. 边界

### 4.1 插件负责

- `state/plugins/people/people.json` 与 `settings.json`；
- 消息观察、成员事件处理、首次/重连对账；
- `<people>` 提示词节点（A 方案，插件区）；
- `/whois`、`/people`、`/review`、`/person *`、`/note *`、`/share *`；
- `get_member` 工具组；
- 人物/会话覆盖的 HTTP 与 P3 页面；
- `/whois` 的 `whois.showPrivateNotes`。

### 4.2 核心负责

- 统一事件：消息、`member.*`、`session.connected/disconnected`；
- `ctx.members.list(sessionKey)` 的适配器实现；
- `ctx.wake.request` 的校验、合并、调度；
- prompt 上下文 `participants`；
- 通用命令/动作/路由/页面宿主；
- 不保留任何人物数据、命令、工具、配置、提示词节点。

### 4.3 不做

- 不做跨平台人物库；插件 `platforms:["qq"]`，非 QQ 直接不激活。
- 不保留核心/插件双写、旧 API 别名、旧配置兼容层。
- 不把 `/say <群号>` 混入本次；它也是 QQ 语义，但属于另一条线。

## 5. 宿主能力（通用）

### 5.1 `onPlatformEvent`

新增钩子，平台插件可声明；权限 `events:observe`（只读，不参与改写）。事件类型：

```text
member.joined / member.left / member.updated
session.connected / session.disconnected
```

载荷统一为平台、会话、成员、时间，不含 QQ 专有字段：

```js
{
  type: 'member.joined',
  platform: 'qq',
  sessionKey: 'group:123456789',
  at: 1760000000000,
  actor: { id: '10001', displayName: '星苒' },
  member: { id: '10001', displayName: '星苒', card: '群名片', role: 'member' },
  detail: {}
}
```

返回值只允许 `{ activity?: { text, kind? } }`；`activity` 由核心写入会话活动，长度上限 500 字。

### 5.2 `ctx.members.list(sessionKey)`

权限 `member:read`；仅群会话；返回 `[{ id, displayName, card, role }]`。由适配器 `member.list` 实现，核心不缓存。任何需要成员名录的插件都可申请。

### 5.3 `ctx.wake.request({ sessionKey, reason, text })`

权限 `wake:request`；核心校验会话存在、reason 长度、text 上限，按会话合并去重后调用调度器。插件不直接接触调度器。成员事件的对账/回流判断在插件里完成，核心只执行。

### 5.4 prompt 上下文 `participants`

`ctx.prompt.register` 的 `render` 上下文增加 `participants: string[]`（本轮发言者的平台用户 id）。这是通用字段，不叫 `presentIds`、不带 QQ 语义；没有时为 `[]`。

### 5.5 `ctx.platforms`

只读数组，当前激活的用户平台 id。插件用它做 `platforms:["qq"]` 守卫；内核不需要为单个插件加分支。

### 5.6 `onInbound` 发送者字段

现有载荷补：

```js
sender: { id, displayName, card, nickname }
```

没有的字段为 `null`；不改变现有 `userId/text/at/backfill`。

## 6. 目标架构

```text
builtin-plugins/people/
├─ plugin.json
├─ index.mjs
├─ store.mjs
├─ people.js
├─ render.mjs
├─ commands.mjs
├─ actions.mjs
├─ routes.mjs
└─ console/            # P3
```

插件清单声明 `platforms:["qq"]`、权限、两个钩子、一个 prompt block、一个 action group；P3 再加菜单与页面。`activate` 里 `if (!ctx.platforms.includes('qq')) return;`。

核心删除清单：

- `src/social/people.js`、`memory-policy.js` 的人物部分、`conversation-events.js`、`conversation-config.js`；
- `bridge-extensions` 的 `createPeopleRegistry`、`peopleBlockFor`、`personViewFor`、`whoisText`、`reviewText`、`statusText` 人物行；
- `commands/admin.mjs` 的人物命令；
- `actions/groups/get_member.mjs`；
- `bridge.js` 的 `core-people`、观察、成员事件、对账、人物路由、`cross_group_query` 的 presence、`cfg.continuity`；
- `config.example.json` 的 `continuity`；
- 文档与测试同步。

删除后 `grep -R "QQ_RE\|normalizeQQ\|social/people\|core-people\|get_member" src` 零命中（测试/文档除外）。

## 7. 提示词：A 方案

- 核心删除 `people` 锚点；插件注册顶层 `people` 节点，落在插件区（`snapshot` 后、`resources` 前）。
- 顺序：`situation → snapshot → people → resources`。
- 内容不变：只列本轮 `participants` 中的人物；`sharePolicy` 过滤；最多 8 人、1500 字；空则省略。
- 用新 golden 固定顺序；不再以旧 golden 的 `people` 位次为准。

## 8. 配置与界面边界

### 8.1 配置走自动表单

插件 `configSchema` 声明，系统自动渲染，不另做设置页：

- `inject.enabled / maxPeople / maxChars`
- `sharePolicy`
- `reconcileOnConnect`
- `joinEvents.wake / wakeOn`
- `leaveEvents.wake`
- `whois.showPrivateNotes`（恢复原语义）

### 8.2 自定义页只做数据

P3 页面只放：

- 概览（人数/备注/会话/待审）；
- 人物表（搜索、列表）；
- 人物详情（称呼、程度、别名、备注、共享审核）；
- 按会话覆盖（`recordable`/`sharePolicy` 动态表）。

不重复配置项，不手写卡片/表格/弹窗，全部复用 `cardHtml`、`dataTableHtml`、`renderFields`、`openModal`。

## 9. 阶段

- **P0 宿主**：§5 六个接口 + 契约测试；核心行为不变。已实现并提交 `714dba7`；`onPlatformEvent` 的成员事件与 `session.connected/disconnected` 均已接，后者由平台 `onStatus` 归一，不含会话。
- **P1 插件骨架**：包/清单/状态/迁移/命令/工具；默认关闭。已落 `builtin-plugins/people`（清单、状态、提示词节点、`/people` `/whois` `/note add` `/person *`、`get_member`）；默认关闭由插件配置 `enabled` 控制。路由/页面留 P3。
- **P2 切流量（已完成）**：数据迁移脚本、插件启用、核心删除人物接线；命令/工具/注入对等。迁移工具 `scripts/migrate-people-to-plugin.mjs`（`--dry-run` / `--enable`，写前备份）；本机旧库不存在，未迁真实数据。
- **P3 页面（已完成）**：概览、人物表、详情、备注、待审共享与会话覆盖，复用控制台组件；契约测试 `scripts/test-people-console.mjs` 3 条。
- **P4 清尾（已完成）**：核心 `people` 锚点删除，people 插件在插件区注册顶层 `people`/`people.presence`；`src/` 对 `people`/`whois`/`get_member`/`getActiveMembers`/`人物库` 零命中；全量审计除三项基线失败外全绿。`session.connected/disconnected` 已补；真实平台 E2E 仍缺环境。

## 10. 数据迁移

1. 插件 `activate()` 发现 `state/plugins/people/people.json` 不存在、`state/social/people.json` 存在；
2. 读入、校验 `version`、写入插件 state、旧文件改名 `people.json.bak-<时间>`；
3. `config.continuity` 的全局策略与会话覆盖写入 `settings.json`；
4. 记人数/会话/备注，审计 `people-migrated`；
5. 失败不启用插件，不让核心接管（P4 已删），日志给出修复步骤。

硬切：P4 后旧文件不再读，旧配置键不再映射。

## 11. 测试

- 插件单测：观察/对账/备注/共享/删除/渲染；
- 宿主契约：`onPlatformEvent`、`members.list`、`wake.request`、`participants`、`platforms`、发送者字段；
- E2E：陌生人/已知他群/回流/退群/改名/重启/插件停用/非 QQ；
- 提示词：新 golden，空 `<people>` 不出现；
- 核心中立：grep 零命中；
- 页面：P3 UI 用例。

## 12. 已定与未定

**已定**：A 方案；插件 id `people`；P3 页面；配置走 `configSchema`；`showPrivateNotes` 在插件配置里恢复。

**未定**：备份保留一代是否够；`wake.request` 的合并窗口实现先取会话 + reason 的 30 秒，P0 评审再定是否调整。这两项实现时按默认值先做。
