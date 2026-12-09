# 人物库插件化：接口与实施规格

> 状态：已拍板（2026-12-09）。决议：A 方案（插件区）、插件 id `people`、P3 页面、配置走 `configSchema`、`whois.showPrivateNotes` 在插件恢复。
> 总方案见 [`PEOPLE_PLUGIN_PLAN.md`](PEOPLE_PLUGIN_PLAN.md)；本文是编码契约。

## 1. 边界

**插件拥有**

- 人物库数据、状态、迁移；
- 消息观察、成员事件、首次/重连对账；
- `<people>` 提示词；
- `/whois`、`/people`、`/review`、`/person *`、`/note *`、`/share *`；
- `get_member` 工具；
- 人物/会话覆盖的插件路由与 P3 页面；
- `whois.showPrivateNotes`。

**核心拥有**

- 平台中立的平台事件、成员名录、唤醒请求、prompt 参与者、平台列表；
- 通用命令/动作/路由/页面宿主；
- 不保留任何人物数据、命令、工具、配置、提示词节点。

**非目标**

- 不做跨平台人物库；插件只对 QQ 激活。
- 不保留旧 API/旧配置/双写/别名。
- `/say <群号>` 不在本次范围。

## 2. 宿主能力（通用）

以下接口对所有平台插件开放，字段不含 QQ 专有语义。

### 2.1 `onPlatformEvent`

- 钩子名：`onPlatformEvent`，加入 `KNOWN_HOOKS`；
- 权限：`events:observe`（新增；只读观察，不允许改写文本）；
- 触发点：统一事件归一化之后、会话活动写入之前；
- 事件类型：
  - `member.joined`
  - `member.left`
  - `member.updated`（名片/昵称/角色变化）
  - `session.connected`（某会话连接/恢复）
  - `session.disconnected`

> P0 实现状态：`member.joined/left/updated` 已由桥接的通知归一化接入；`session.connected/disconnected` 需要平台的会话连接生命周期，当前核心只有入站消息与通知，没有可复用的连接/断开事件，P0 不伪造，随 P1 的平台事件层补。

载荷：

```js
{
  type: 'member.joined',
  platform: 'qq',                    // 统一平台 id
  sessionKey: 'group:123456789',     // 会话 key
  at: 1760000000000,
  actor: { id: '10001', displayName: '星苒' },          // 可选：谁触发
  member: {
    id: '10001',
    displayName: '星苒',
    card: '群名片',                   // 可空
    role: 'member'                    // member/admin/owner，平台无角色则 member
  },
  detail: {}                          // 平台原始细节，可选
}
```

`member.joined/left/updated` 的 `member` 必填；`session.connected/disconnected` 只有 `sessionKey/platform/at`。

返回值：

```js
{ activity: { text: '[加入] 星苒（10001）', kind: 'member' } }
```

- `activity.text` 最长 500 字，核心负责去控制字符/截断后写入会话；
- 不返回则不写；
- 不允许返回 `wake`；唤醒统一走 `ctx.wake.request`（§2.3）；
- 钩子异常只记 `hook-error` 审计，不影响入站。

### 2.2 `ctx.members.list(sessionKey)`

- 权限：`member:read`（新增）；
- 仅群会话；返回：

```js
[{ id: '10001', displayName: '星苒', card: '群名片', role: 'member' }]
```

- 由适配器的 `member.list` 原语实现；核心不缓存、不落库；
- 失败返回 `[]` 并记录适配器错误，不抛给插件。

### 2.3 `ctx.wake.request({ sessionKey, reason, text })`

- 权限：`wake:request`（新增）；
- 核心校验会话存在、`reason` 非空且 ≤80 字、`text` ≤500 字；
- 按 `sessionKey + reason` 做短窗口合并（默认 30 秒），再调用调度器；
- 插件不接触 `scheduleWakeV2`；核心不判断“陌生人/回流”，只执行；
- 返回 `{ ok, coalesced }`；失败不抛，写审计。

### 2.4 prompt 上下文 `participants`

`ctx.prompt.register` 的 `render` 上下文增加：

```js
{
  key,
  profile,          // wake/context/continuity
  reason,
  participants: ['10001', '10002']   // 本轮发言者的平台用户 id
}
```

- 平台中立；没有时为 `[]`；
- 只给本轮唤醒相关的发言者，不是全会话成员；
- 其他插件可用同一字段做“只针对本轮说话者”的注入。

### 2.5 `ctx.platforms`

只读数组，当前激活的用户平台 id，如 `['qq']`；无需权限。插件用它守卫 `platforms:["qq"]`。

### 2.6 `onInbound` 发送者字段

保留现有字段，增加：

```js
sender: {
  id: '10001',
  displayName: '星苒',
  card: '群名片',
  nickname: '星苒'
}
```

缺省为 `null`；不改变 `text/userId/at/backfill` 与 `inbound:filter` 语义。

## 3. 包与清单

### 3.1 目录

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
├─ console/              # P3
│  ├─ index.html
│  ├─ page.js
│  ├─ page.css
│  └─ icon.svg
├─ README.md
└─ GUIDE.md
```

`people.js` 从 `src/social/people.js` 迁入；`render.mjs` 承接人物视图；`store.mjs` 管状态、备份、迁移。

### 3.2 清单

```json
{
  "id": "people",
  "name": "人物",
  "version": "1.0.0",
  "apiVersion": 3,
  "description": "跨群、跨时间记得同一个人：称呼、关系、备注与在场人物注入。仅 QQ。",
  "tags": ["people", "builtin", "qq"],
  "files": {
    "main": "index.mjs",
    "icon": "icon.svg",
    "detail": "GUIDE.md"
  },
  "platforms": ["qq"],
  "permissions": [
    "state:store",
    "inbound:filter",
    "events:observe",
    "member:read",
    "wake:request",
    "prompt:provide",
    "command:register",
    "action:register"
  ],
  "hooks": ["onInbound", "onPlatformEvent"],
  "prompt": {
    "blocks": [{ "id": "people", "label": "在场人物", "when": { "profiles": ["wake"] } }]
  },
  "actions": {
    "key": "get_member",
    "label": "群成员",
    "ops": [
      { "op": "get_active_members", "label": "最近活跃成员", "description": "最近在会话里出现的成员。" },
      { "op": "get_person", "label": "看人物档案", "description": "按平台用户 id 取称呼、关系与备注。" },
      { "op": "note_person", "label": "记一笔", "description": "给某个人物加一条备注。" }
    ]
  },
  "configSchema": {
    "type": "object",
    "properties": {
      "inject": {
        "type": "object",
        "properties": {
          "enabled": { "type": "boolean", "default": true },
          "maxPeople": { "type": "integer", "default": 8, "minimum": 1, "maximum": 30 },
          "maxChars": { "type": "integer", "default": 1500, "minimum": 200, "maximum": 6000 }
        }
      },
      "sharePolicy": { "type": "string", "default": "identity" },
      "reconcileOnConnect": { "type": "boolean", "default": true },
      "joinEvents": {
        "type": "object",
        "properties": {
          "wake": { "type": "boolean", "default": true },
          "wakeOn": { "type": "array", "default": ["stranger", "knownElsewhere", "returning"] }
        }
      },
      "leaveEvents": {
        "type": "object",
        "properties": { "wake": { "type": "boolean", "default": false } }
      },
      "whois": {
        "type": "object",
        "properties": {
          "showPrivateNotes": { "type": "boolean", "default": false }
        }
      }
    }
  }
}
```

说明：

- 这个清单是 P1/P2 的形态：不写 `files.console`、`console:page`、`ui.menus`。P3 加页面时再一起加回；否则清单会因「有菜单但没有页面」校验失败。
- `platforms` 不 gate 激活；插件在 `activate()` 用 `ctx.platforms` 守卫。
- `events:observe` 只给 `onPlatformEvent`；`onInbound` 仍要 `inbound:filter`。
- `member:read`、`wake:request` 为通用能力。
- `configSchema` 是全局策略的唯一入口；配置页由系统自动渲染，不做自定义设置页。

## 4. 插件入口

```js
// builtin-plugins/people/index.mjs
import { createPeopleStore } from './store.mjs';
import { createPeople } from './people.js';
import { registerPrompt } from './render.mjs';
import { registerCommands } from './commands.mjs';
import { registerActions } from './actions.mjs';
import { registerRoutes } from './routes.mjs';

let people = null;

export async function activate(ctx) {
  if (!ctx.platforms.includes('qq')) return;
  const store = createPeopleStore(ctx);
  await store.migrateFromCore();
  people = createPeople(store);

  ctx.prompt.register({
    id: 'people',
    label: '在场人物',
    when: { profiles: ['wake'] },
    render: ({ key, participants }) => registerPrompt(people, { key, participants }),
  });
  registerCommands(ctx, people);
  registerActions(ctx, people);
  registerRoutes(ctx, people);
}

export async function onInbound(payload) {
  if (people) people.observeMessage(payload);
}

export async function onPlatformEvent(event) {
  if (!people) return;
  return people.observePlatformEvent(event);
}
```

钩子按现有插件约定导出同名函数，内核在 `activate` 后调用；具体注册 API 以 P0 实现为准。

## 5. 数据

### 5.1 位置

```text
state/plugins/people/people.json
state/plugins/people/people-backup.json
state/plugins/people/settings.json
```

`ctx.state.write` 原子 rename，无 fsync/多代备份；`store` 每次写 `people` 前把上一版写 `people-backup`，启动时主文件坏则回落备份并告警。

### 5.2 结构

`people.json` 沿用 `version / people / conversations / legacyReview`；`person.qq` 保留（插件内部数据）。不重命名字段，降低迁移风险。

`settings.json`：

```json
{
  "version": 1,
  "conversations": {
    "123456789": { "recordable": false, "sharePolicy": "none" }
  }
}
```

从 `config.continuity.conversations`（旧键 `groups`）一次性迁入；`conversation-config.js` 的读取逻辑进插件。控制台 P3 提供编辑；核心不再有 `continuity`。

### 5.3 迁移

1. 插件首次 `activate()` 检查 `state/plugins/people/people.json`；
2. 不存在且 `state/social/people.json` 存在 → 读取、校验 `version`、写入新位置、旧文件改名 `people.json.bak-<时间>`；
3. `config.continuity` 存在则迁移全局策略与会话覆盖到 `settings.json`；
4. 记录人数/会话数/备注数，审计 `people-migrated`；
5. 失败不启用插件，日志给出修复步骤；P4 后核心不接管。

**硬切**：P4 后旧文件不读，旧配置键不映射；`config.example.json` 删除 `continuity`。

## 6. 提示词

A 方案：核心删除 `people` 锚点，插件顶层节点落插件区。

- 节点：`id:'people'`、`section:true`、`when:{profiles:['wake']}`；
- 顺序：`situation → snapshot → people → resources`；
- `render` 只取 `participants` 中的人物，按 `sharePolicy` 过滤，最多 `inject.maxPeople`、总字数 `inject.maxChars`；
- 空则返回 `''`，不生成空 `<people>`；
- 不写入群聊原文，只写人物视图；
- 新 golden 固定，不再以旧 golden 位次为准。

## 7. 命令、工具、路由

### 7.1 命令

| 路径 | 权限 | 说明 |
| --- | --- | --- |
| `['whois']` | admin | `<QQ>`，`whois.showPrivateNotes` 决定是否带私密备注 |
| `['people']` | admin | 列表/搜索 |
| `['review']` | admin | 待审共享 |
| `['person','name']` | admin | 改名 |
| `['person','level']` | admin | 认识程度 |
| `['person','prefer']` | admin | 偏好称呼 |
| `['person','alias']` | admin | 别名 |
| `['person','forget']` | owner | 删除 |
| `['note','add']` | admin | 加备注 |
| `['note','del']` | admin | 删备注 |
| `['share','approve']` | owner | 通过共享 |
| `['share','reject']` | owner | 拒绝共享 |

插件命令默认 `owner`，每条必须显式写 `permission`，否则会收窄。

### 7.2 工具

`ctx.actions.register` 注册 `get_member`，三个 op 同名同参：

- `get_active_members`：`ctx.members.list` + 人物库；
- `get_person`：按 QQ 号取人物卡；
- `note_person`：写备注，共享走审核。

不再绕核心 HTTP；插件动作的 `permission/capabilities` 按 action 注册规范声明。

### 7.3 路由

```text
GET    /plugin-api/people/list
GET    /plugin-api/people/person/:id
PATCH  /plugin-api/people/person/:id
POST   /plugin-api/people/person/:id/note
DELETE /plugin-api/people/person/:id/note/:noteId
POST   /plugin-api/people/person/:id/note/:noteId/review
GET    /plugin-api/people/settings
PATCH  /plugin-api/people/settings
GET    /plugin-api/people/stats
```

旧核心 `/api/people*`、`/api/socialV2/person*`、`/api/socialV2/cross-group` presence 删除，不做别名。

## 8. 控制台

### 8.1 配置

全局配置全部走 `configSchema` 自动表单：注入开关/人数/字数、共享策略、连接对账、入群/退群唤醒、`whois.showPrivateNotes`。**不建“设置页”**，也不在自定义页重复这些字段。

### 8.2 自定义页（P3）

只做数据：

1. 概览卡：总人数、有备注人数、会话数、待审共享；
2. 人物表：搜索、人物（名称 + QQ）、称呼、认识程度、会话、备注数、最近出现、操作；
3. 详情/编辑弹窗：称呼、程度、别名、偏好、备注增删、共享审核；
4. 按会话覆盖：`recordable`/`sharePolicy` 动态表（`configSchema` 不支持动态会话 id，只能页面/命令）。

### 8.3 规范

- 复用 `cardHtml`、`dataTableHtml`、`renderFields`、`openModal`、`message-box`、`showConsoleToast`、`api`；
- 不手写卡片/表格/开关/弹窗结构，不写内联 `style`，不新增/重定义设计变量；
- `page.css` 只做布局，用现有间距 token；
- 数据只走 `/plugin-api/people/*`；
- 空态/加载/错误态与既有页一致。

### 8.4 测试

- 静态：`test-console-page-css`、`test-console-form-fields` 同类检查；
- UI：打开、搜索、编辑保存、备注、设置保存、空态；fixture 提供 `/plugin-api/people/*`。

## 9. 核心删除

| 位置 | 删除 |
| --- | --- |
| `src/social/people.js` | 整个文件 |
| `src/social/memory-policy.js` | 人物视图/渲染部分 |
| `src/social/conversation-events.js` | 整个文件 |
| `src/social/conversation-config.js` | 整个文件 |
| `src/bridge-extensions.js` | `createPeopleRegistry`、`peopleBlockFor`、`personViewFor`、`whoisText`、`reviewText`、`statusText` 人物行 |
| `src/commands/admin.mjs` | 人物命令 |
| `src/actions/groups/get_member.mjs` | 整个动作组 |
| `src/actions/groups/admin.mjs` | `cross_group_query` 的 presence 依赖（迁插件） |
| `src/bridge.js` | `core-people`、`observeMessage`、`handleMemberNotice`、`reconcileConversationMembers`、人物路由、`cfg.continuity` |
| `prompt-core-defs/map` | `core-people` 定义/映射 |
| `config.example.json` | `continuity` |
| 文档 | `CONTINUITY.md`、`CONFIGURATION.md`、`COMMANDS.md`、`PROMPT_STRUCTURE_NODES.md` 人物段 |

验收：`grep -R "QQ_RE\|normalizeQQ\|social/people\|core-people\|get_member" src` 零命中（测试/文档除外）。

## 10. 测试矩阵

### 10.1 插件单测

- 观察/对账/备注/共享/删除/去重/统计；
- `store` 迁移、主文件损坏回落、设置读写；
- `render` 只取 `participants`、sharePolicy、maxPeople/maxChars、空态；
- 命令/工具/路由行为对齐旧版（含 `whois.showPrivateNotes` 开/关）。

### 10.2 宿主契约

- `onPlatformEvent` 五类事件、载荷、activity 返回；
- `ctx.members.list` 权限/空/失败；
- `ctx.wake.request` 校验/合并/失败；
- prompt `participants` 有无；
- `ctx.platforms` 非 QQ 不注册；
- `onInbound` sender 字段。

### 10.3 E2E

| 场景 | 期望 |
| --- | --- |
| 陌生人入群 | activity 写入、唤醒、人物卡出现 |
| 已知他群 | `knownElsewhere` 唤醒，不带内容 |
| 回流 | `returning` 唤醒 |
| 退群 | 默认不唤醒，关系更新 |
| 改名 | 下次发言/对账更新，旧名进历史 |
| 重启 | 数据/设置恢复，不重复迁移 |
| 插件停用 | 无人物注入/命令/工具/页面 |
| 非 QQ | 插件不激活 |

### 10.4 提示词

- 新 golden：有/无/陌生人/超 maxPeople/超 maxChars；
- 顺序 A；
- 无空 `<people>`。

## 11. 阶段

1. **P0 宿主**：`onPlatformEvent`、`ctx.members.list`、`ctx.wake.request`、`participants`、`ctx.platforms`、`onInbound.sender`；权限 `events:observe`/`member:read`/`wake:request`；契约测试。
2. **P1 插件骨架**：包/清单/状态/迁移/命令/工具/路由；默认关闭。
3. **P2 切流量**：数据迁移、启用插件、核心删除人物接线；对等验证。
4. **P3 页面**：人物/会话覆盖页；UI 测试。
5. **P4 清尾**：删核心文件/配置/文档/旧测试；grep 零命中。

P2 前可回滚核心；P2 后按发布回滚处理。

## 12. 未决

- 备份保留一代是否够；不够则扩 `ctx.state` 或插件自管多代文件。
- `wake.request` 合并窗口默认 30 秒，P0 评审确认。
