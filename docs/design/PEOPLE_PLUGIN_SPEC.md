# 人物库插件化：具体实施方案

> 状态：方案（待拍板），2026-12-09。本文是 `PEOPLE_PLUGIN_PLAN.md` 的可执行细化，未改代码。
> 规范依据：`PLUGIN_SYSTEM_SPEC.md`（当前代码 API 3）、`PLUGIN_EXTRACTION_SPEC.md` §2.6、`PROMPT_STRUCTURE_NODES.md`、`PLUGIN_DETAIL_PAGE.md`。

## 1. 目标与非目标

**目标**

- 人物库从核心彻底移出：数据、提示词、命令、工具、HTTP/控制台、成员事件、对账、配置全部归一个插件。
- 核心不再出现 QQ 身份、`people` 数据、`/whois`、`get_member`、`continuity` 配置。
- 用户使用方式尽量不变：命令名、工具名、注入内容、唤醒时机保持一致。
- 插件只对 QQ 生效；人物库页面作为插件页面提供。

**非目标**

- 不把 `/say <群号>`、审批、会话、审计一起迁走（它们各自另有平台耦合，另行处理）。
- 不做跨平台人物库；本期就是 QQ 人物库，插件清单声明 `platforms: ["qq"]`。
- 不保留核心与插件双写、旧 API 别名、旧配置兼容层。

## 2. 包与清单

### 2.1 目录

```text
builtin-plugins/people/
├─ plugin.json
├─ index.mjs
├─ store.mjs
├─ people.js
├─ render.mjs
├─ console/
│  ├─ index.html
│  ├─ page.js
│  ├─ page.css
│  └─ icon.svg
├─ README.md
└─ GUIDE.md
```

`people.js` 从 `src/social/people.js` 迁入，只改依赖方向（不再依赖核心的路径/配置），数据规则不变；`render.mjs` 承接 `memory-policy.js` 里的人物视图与 `<people>` 渲染；`store.mjs` 负责状态读写、备份、迁移。

### 2.2 清单

```json
{
  "id": "people",
  "name": "人物",
  "version": "1.0.0",
  "main": "index.mjs",
  "apiVersion": 3,
  "description": "跨群、跨时间记得同一个人：称呼、关系、备注与在场人物注入。仅 QQ。",
  "platforms": ["qq"],
  "permissions": [
    "state:store",
    "inbound:filter",
    "prompt:provide",
    "command:register",
    "action:register",
    "console:page",
    "member:read",
    "wake:request"
  ],
  "hooks": ["onInbound", "onPlatformEvent"],
  "prompt": {
    "blocks": [{ "id": "people", "label": "在场人物", "when": { "profiles": ["wake"] } }]
  },
  "actions": {
    "group": "get_member",
    "label": "群成员",
    "ops": ["get_active_members", "get_person", "note_person"]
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
      }
    }
  },
  "ui": { "menus": [{ "label": "人物", "group": "chat", "order": 8100, "icon": "users" }] }
}
```

说明：

- `platforms` 目前只是元数据，不 gate 激活（`src/plugins/kernel.mjs` 只用它做展示/市场）。插件在 `activate()` 里用 `ctx.platforms` 守卫，非 QQ 平台直接不注册任何东西。
- `inbound:filter` 是现有权限；`onInbound` 钩子本来就要求它。`onPlatformEvent` 也用它作为“可观察入站事件”的权限。
- `member:read`、`wake:request` 是本方案新增的宿主权限，见 §4。
- `actions.group` 沿用 `get_member`，工具名不变；核心删掉同名组后由插件接管。
- `configSchema` 只放全局策略；按会话的 `recordable`/`sharePolicy` 放插件自己的 `settings` 状态（§5.3），因为 `configSchema` 不支持动态会话 id。

## 3. 插件入口

```js
// builtin-plugins/people/index.mjs
import { createPeopleStore } from './store.mjs';
import { createPeople } from './people.js';
import { registerPeoplePrompt } from './render.mjs';
import { registerPeopleCommands } from './commands.mjs';
import { registerPeopleActions } from './actions.mjs';
import { registerPeopleRoutes } from './routes.mjs';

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
    render: ({ key, presentIds }) => registerPeoplePrompt(people, { key, presentIds }),
  });
  registerPeopleCommands(ctx, people);
  registerPeopleActions(ctx, people);
  registerPeopleRoutes(ctx, people);
}

// 钩子按现有约定导出同名函数；内核在 activate 之后调用。
export async function onInbound(payload) {
  if (!people) return;
  people.observeMessage(payload);
}

export async function onPlatformEvent(event) {
  if (!people) return;
  return people.observePlatformEvent(event);
}
```

`ctx.prompt.register`、`onInbound`、`onPlatformEvent` 的具体签名以 P1 宿主实现为准；这里只固定插件侧形态。

## 4. 宿主接口（核心新增）

这四件事是剥离的前提；没有它们，插件只能做只读人物卡。

### 4.1 `onPlatformEvent`

在 `KNOWN_HOOKS` 增加 `onPlatformEvent`；在 `src/user-side/event.mjs` 的统一事件之后触发，保持平台中立。

载荷：

```js
{
  type: 'member.join' | 'member.leave' | 'member.card' | 'platform.connect' | 'platform.disconnect',
  platform: 'qq',                    // 统一平台 id
  key: 'group:123456789',            // 会话 key
  groupId: '123456789',              // 群聊才有
  userId: '10001',                   // 成员事件才有
  at: 1760000000000,
  member: { id: '10001', name: '星苒', card: '群名片', role: 'member' },
  detail: {}                         // 平台原始细节，可选
}
```

返回值（只对成员事件）：

```js
{
  text: '[加入] 星苒（10001）',       // 可选：核心写入会话的通用活动行
  wake: { reason: 'member.join:stranger', text: '…' } // 可选：核心调度唤醒
}
```

约束：

- `text` 最长 500 字，核心负责转义/截断；不返回则不写。
- `wake.reason` 最长 80 字；核心只接受已知 reason 前缀（`member.join` / `member.leave`），并做同一会话的合并/去重；插件不能直接调用调度器。
- 钩子异常只记 `hook-error` 审计，不影响核心入站。
- `platform.connect` 不返回 wake，只用于对账。

### 4.2 `ctx.members.list(key)`

- 权限：`member:read`（新增）。
- 仅群会话；返回 `[{ id, name, card, role }]`，已去重、去掉机器人。
- 由适配器的 `member.list` 原语实现；核心不缓存、不落库。
- 失败返回 `[]` 并记录适配器错误，不抛到插件。

### 4.3 `ctx.wake.request(...)` 或 hook 返回 wake

本方案优先 **hook 返回 `wake`**（§4.1），因为它把“为什么唤醒”与事件绑定，核心不需要暴露任意时刻可调用的调度口。

如果 P1 发现成员事件有异步补判（例如对账后才发现回流），再补：

```js
ctx.wake.request({ key, reason, text })
```

权限 `wake:request`，核心做同样的合并/去重。

### 4.4 提示词上下文补 `presentIds`

`ctx.prompt.register` 的 `render` 回调增加 `presentIds`（本轮发言者平台 id 数组）与 `profile`、`reason`。核心本来就在 `bridge.js` 里算 `presentIds`，只是没往插件 render 传。

插件据此只渲染本轮在场者；没有 `presentIds` 时退化为空，不注入。

### 4.5 `ctx.platforms`

只读数组，当前激活的用户平台 id（如 `['qq']`）。用于插件自守卫；不需要权限。

## 5. 数据与配置

### 5.1 数据位置

```text
state/plugins/people/people.json      # ctx.state 'people'
state/plugins/people/people-backup.json
state/plugins/people/settings.json    # ctx.state 'settings'
```

`ctx.state.write` 是原子 rename，但没有 fsync/多代备份；`store.mjs` 在每次写 `people` 前把上一版写到 `people-backup`，启动时主文件坏则回落备份并告警。

### 5.2 数据结构

沿用 `people.json` 的 `version / people / conversations / legacyReview`；`person` 的 `qq` 字段保留（这是 QQ 插件的数据，不是核心模型）。迁移时不做字段重命名，减少数据风险。

### 5.3 按会话设置

`settings.json`：

```json
{
  "version": 1,
  "conversations": {
    "123456789": { "recordable": false, "sharePolicy": "none" }
  }
}
```

从 `config.continuity.conversations`（旧键 `groups`）一次性迁入；`conversation-config.js` 的读取逻辑迁到插件 `store`。控制台页面可编辑；核心不再有 `continuity`。

### 5.4 插件配置

全局策略在 `plugins.people.config`（§2.2）；按会话覆盖在 `settings.json`。两层职责：

- 配置页/控制台改的是“默认策略”；
- 人物页改的是“这个群的覆盖”。

### 5.5 迁移步骤

1. 插件首次 `activate()` 检查 `state/plugins/people/people.json`；
2. 不存在且 `state/social/people.json` 存在 → 读取、校验 `version`、写入新位置、旧文件改名为 `people.json.bak-<时间>`；
3. 从 `config.continuity`（若还存在）读全局策略与会话覆盖，写 `settings.json`；
4. 记录人数/会话数/备注数，写审计 `people-migrated`；
5. 失败：不启用插件、核心不接管（P3 已删核心），启动日志给出明确修复步骤。

**硬切**：P3 之后 `state/social/people.json` 不再被读；`config.continuity` 从示例与文档删除；旧键出现只警告“已移除”，不做映射。

## 6. 提示词

采用 **方案 A**：核心删除 `people` 锚点，插件以顶层节点 `people` 落在插件区（`snapshot` 之后、`resources` 之前）。

- 插件节点：`id: 'people'`、`section: true`、`when: { profiles: ['wake'] }`；渲染返回 `<people>` 内部文本，空则 `''`。
- 位次变化：`situation → snapshot → people → resources`；用新 fixture 固定，旧 golden 不再作为“人物段位次不变”的依据。
- 内容与现状一致：只列本轮在场者；`sharePolicy` 过滤；最多 `inject.maxPeople`；总字数 `inject.maxChars`；不写入任何群聊原文。
- 若最终选 B（保留 `people` 占位锚点），则核心保留一个无内容的 `people` 锚点并开放 attach；本文按 A 写实现与测试。

## 7. 命令与工具

### 7.1 命令

插件通过 `ctx.commands.register` 注册，路径/权限/帮助与现状一致：

| 路径 | 权限 | 说明 |
| --- | --- | --- |
| `['whois']` | admin | `<QQ>`，输出人物卡 |
| `['people']` | admin | 列表/搜索 |
| `['review']` | admin | 待审列表 |
| `['person','name']` | admin | 改名 |
| `['person','level']` | admin | 认识程度 |
| `['person','prefer']` | admin | 偏好称呼 |
| `['person','alias']` | admin | 别名 |
| `['person','forget']` | owner | 删除人物 |
| `['note','add']` | admin | 加备注 |
| `['note','del']` | admin | 删备注 |
| `['share','approve']` | owner | 通过共享 |
| `['share','reject']` | owner | 拒绝共享 |

插件命令默认 `owner`（`src/commands/registry.mjs` 的 `defaultPermissionFor`），所以每一条必须显式写 `permission`，否则会把 admin 命令收窄成 owner。`help/args` 保留原文案。

### 7.2 工具

`ctx.actions.register` 注册动作组 `get_member`，三个 op 与现状同名同参：

- `get_active_members`：读 `ctx.members.list` + 人物库，不绕核心 HTTP；
- `get_person`：按 QQ 号取人物卡；
- `note_person`：写备注，`share` 走审核。

权限/能力与现状一致；插件动作默认 `owner`，需在 `ops` 里显式声明 `permission`/`capabilities`（以 action 注册规范为准）。

### 7.3 路由

```text
GET    /plugin-api/people/list?query=&limit=&offset=
GET    /plugin-api/people/person/:id
PATCH  /plugin-api/people/person/:id
POST   /plugin-api/people/person/:id/note
DELETE /plugin-api/people/person/:id/note/:noteId
POST   /plugin-api/people/person/:id/note/:noteId/review
GET    /plugin-api/people/settings
PATCH  /plugin-api/people/settings
GET    /plugin-api/people/stats
```

旧核心路由 `/api/people*`、`/api/socialV2/person*`、`/api/socialV2/cross-group`（presence）删除，不做别名。

## 8. 控制台页面

### 8.1 壳

`console/index.html` 只做标准壳：`theme-boot.js`、`tokens.css`、`base.css`、组件 CSS；`<div class="page" data-page="people"><div id="peopleCards" class="stack-page"></div></div>`；不写业务 DOM、不引入外部字体/主题。

### 8.2 页面结构

全部由 `page.js` 用组件拼：

1. **概览卡**：`tile-grid` 四个指标——总人数、有备注人数、会话数、待审共享；数据来自 `/stats`。
2. **人物卡**：工具栏（`search-box` 或输入框 + 新建/刷新）+ `dataTableHtml`：
   - 列：人物（名称 + `<code>QQ</code>`）、称呼、认识程度、会话、备注、最近出现、操作；
   - `rowKey` 用 QQ；无分页或按 `limit` 分页；行操作「查看/编辑」。
3. **详情/编辑弹窗**：`openModal` + `renderFields`：称呼、认识程度、别名、偏好、备注列表、共享审核按钮；字段校验走 `page.js`，错误用 `message-box`。
4. **设置卡**：全局注入开关/上限、共享策略、入群/退群唤醒；按会话覆盖用 `dataTableHtml`（会话、可记录、共享策略、操作），保存走 PATCH `/settings`。

### 8.3 约束

- 只复用 `cardHtml`、`dataTableHtml`、`renderFields`、`openModal`、`message-box`、`showConsoleToast`、`api`；不手写卡片/表格/开关/弹窗结构。
- 不写内联 `style`、不新增全局 CSS 变量、不复制组件样式；`page.css` 只允许布局（grid/宽度/间距）且用现有间距 token。
- 数据只走 `/plugin-api/people/*`；不读 `/api/socialV2/*`。
- 空态、加载态、错误态与既有页一致；不出现“没有数据就整张卡消失”。

### 8.4 页面测试

- `test-console-page-css` / `test-console-form-fields` 同类静态检查；
- `console-ui-suite` 增加人物页用例：打开、搜索、编辑保存、备注、设置保存、空态；
- fixture 提供 `/plugin-api/people/*` 最小数据，不依赖真实 QQ。

## 9. 核心删除清单

| 位置 | 删除内容 |
| --- | --- |
| `src/social/people.js` | 整个文件（迁入插件） |
| `src/social/memory-policy.js` | 人物视图/渲染部分（保留非人物部分，若仍有） |
| `src/social/conversation-events.js` | 整个文件（成员事件归插件/平台） |
| `src/social/conversation-config.js` | 整个文件（归插件） |
| `src/bridge-extensions.js` | `createPeopleRegistry`、`peopleBlockFor`、`personViewFor`、`whoisText`、`reviewText`、`statusText` 人物行 |
| `src/commands/admin.mjs` | 人物命令与 `whoisText`/`reviewText` 依赖 |
| `src/actions/groups/get_member.mjs` | 整个动作组（插件接管） |
| `src/bridge.js` | `core-people` 注册、`observeMessage`、`handleMemberNotice`、`reconcileConversationMembers`、`/api/people*`、`/api/socialV2/person*`、`/api/socialV2/cross-group` presence、`cfg.continuity` |
| `src/runtime/prompt-core-defs.mjs` / `prompt-core-map.mjs` | `core-people` 定义/映射 |
| `src/actions/groups/admin.mjs` | `cross_group_query`（依赖人物 presence，迁插件） |
| `config.example.json` | `continuity` 段 |
| 文档 | `CONTINUITY.md`、`CONFIGURATION.md`、`COMMANDS.md`、`PROMPT_STRUCTURE_NODES.md` 中人物相关内容同步 |

删除后 `grep -R "QQ_RE\|normalizeQQ\|social/people\|core-people\|get_member" src` 必须零命中（测试/文档除外）。

## 10. 测试与验收

### 10.1 插件单测

- `people.js`：观察/对账/备注/共享/删除/去重/统计，与旧测试同数据；
- `store.mjs`：迁移、主文件损坏回落备份、原子写、会话设置；
- `render.mjs`：只取在场者、sharePolicy、maxPeople/maxChars、空态；
- 命令/工具/路由：与旧行为逐项对齐。

### 10.2 宿主契约测试

- `onPlatformEvent` 四类事件载荷与返回值；
- `ctx.members.list` 权限与失败态；
- `presentIds` 传入/缺省；
- 插件在非 QQ 平台不注册任何命令/菜单；
- 钩子异常隔离。

### 10.3 E2E 矩阵

| 场景 | 期望 |
| --- | --- |
| 陌生人入群 | 事件写入、默认唤醒、人物卡出现 |
| 已知他群入群 | `knownElsewhere` 唤醒，提示“在别处见过”，不带内容 |
| 回流 | `returning` 唤醒 |
| 退群 | 默认不唤醒，状态更新 |
| 改名 | 下次发言/对账更新，旧名进历史 |
| 重启 | 数据/设置恢复，不重复迁移 |
| 插件停用 | 核心无人物注入、无命令/工具、无页面 |
| 非 QQ 平台 | 插件不激活 |

### 10.4 提示词

- 新 golden：有人们/无人们/只有陌生人/超 maxPeople/超 maxChars；
- 顺序固定为 A 方案的 `situation → snapshot → people → resources`；
- 无空 `<people>`。

## 11. 实施顺序

1. **P0 宿主**：`onPlatformEvent`、`ctx.members.list`、`ctx.platforms`、prompt `presentIds`、权限 `member:read`/`wake:request`；契约测试。
2. **P1 插件骨架**：包/清单/状态/迁移、`onInbound` 观察、prompt、命令、工具、路由；默认关闭，核心仍运行。
3. **P2 切流量**：数据迁移、启用插件、核心删除人物接线；保持命令/工具名；跑 E2E。
4. **P3 页面**：人物页/设置页；UI 套件。
5. **P4 清尾**：删核心文件/配置/文档/测试；`grep` 零命中；更新提示词文档与 fixture。

每一步独立提交；P2 之前可回滚到核心，P2 之后按发布回滚处理。

## 12. 待拍板

1. 提示词 A（删核心 `people` 锚点，插件区，推荐）还是 B（保留占位锚点）？
2. 插件 id `people`（推荐）还是 `people-qq`？
3. 人物页放 P2 还是 P3？（建议 P3，先保证命令/工具/注入，再做页面）
4. 备份保留一代（`people-backup`）是否够？如果要三代，需要扩 `ctx.state` 或插件自管文件。
