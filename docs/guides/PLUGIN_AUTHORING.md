# 插件开发指南

本文面向插件作者：从一个空目录写出能装、能跑、能发布的插件，并说明每条规则卡在哪。契约以 [`docs/spec/PLUGIN_KERNEL.md`](../spec/PLUGIN_KERNEL.md) 为准，本文只讲怎么用它；提示词节点的字段与语义见 [`docs/spec/PROMPT_STRUCTURE.md`](../spec/PROMPT_STRUCTURE.md)，命令见 [`docs/spec/COMMAND_REGISTRY.md`](../spec/COMMAND_REGISTRY.md)，市场索引见 [`docs/spec/PLUGIN_MARKET.md`](../spec/PLUGIN_MARKET.md)。

> 先记住一句：插件是跑在桥接进程里的普通 ESM 模块，只能通过 `ctx` 触碰桥接。它没有沙箱、不能安装 npm 依赖，只该装你信得过的代码。

## 1 十分钟：一个能跑的插件

目标：`/sign` 记下这个会话的一句话签名，唤醒时把它注入提示词，并统计今天群里说了几句。它同时用到 `state:store`、`command:register`、`prompt:provide`、`events:observe` 四项权限，这四项覆盖了大多数插件需要的骨架。

目录（一个插件必须自包含，不读目录外的文件）：

```
plugins/daily-note/
├── plugin.json
├── index.mjs
└── icon.svg
```

`plugin.json`：

```json
{
  "id": "daily-note",
  "name": "每日签名",
  "version": "0.1.0",
  "apiVersion": 4,
  "description": "记住每个会话最近一次签名，并在唤醒时注入一句。",
  "tags": ["note", "demo"],
  "files": { "main": "index.mjs", "icon": "icon.svg" },
  "permissions": ["state:store", "command:register", "prompt:provide", "events:observe"],
  "hooks": ["onEvent"],
  "events": ["message.received"],
  "prompt": {
    "blocks": [{ "id": "daily-note", "label": "每日签名", "when": { "profiles": ["wake"] } }]
  }
}
```

`index.mjs`：

```js
const STATE = 'signs';

export function activate(ctx) {
  // 签名是运行数据，落 state/plugins/daily-note/signs.json；读不到就当空表。
  let signs = ctx.state.read(STATE) ?? {};
  let today = {}; // 每个会话今天说了几句：进程内计数，重载后从零开始。

  function save() {
    ctx.state.write(STATE, signs);
  }

  ctx.prompt.register({
    id: 'daily-note',
    label: '每日签名',
    when: { profiles: ['wake'] },
    render: ({ sessionKey }) => {
      const sign = signs[sessionKey];
      const count = today[sessionKey] ?? 0;
      if (!sign && !count) return ''; // 返回空串：整段消失，不留空壳。
      const line = sign ? `这个会话最近的签名：${sign.text}（${sign.at}）` : '这个会话还没有签名。';
      return `${line}\n今天这个会话有 ${count} 条消息。`;
    },
  });

  ctx.commands.register({
    path: ['sign'],
    help: '记下这个会话的一句话签名',
    args: '[一句话]',
    // 插件命令默认只给所有者；要在群里开放必须显式写 all。
    permission: 'all',
    scope: 'all',
    handler: ({ key, arg }) => {
      const text = String(arg ?? '').trim().slice(0, 80);
      if (!text) return { text: signs[key] ? `上次签名：${signs[key].text}` : '用法：/sign 今天的一句话' };
      signs[key] = { text, at: new Date().toISOString() };
      save();
      return { text: `已记下：${text}` };
    },
  });

  return {
    hooks: {
      // 观测不阻塞生产链：这里只做内存计数，慢一点也不会拖住消息。
      onEvent: (event) => {
        if (event.type !== 'message.received') return;
        if (event.data.source === 'history') return; // 补收的老消息不算「今天」。
        today[event.sessionKey] = (today[event.sessionKey] ?? 0) + 1;
      },
    },
    dispose: () => {
      today = {};
    },
  };
}
```

`icon.svg` 按 `currentColor` 画，深浅主题才都看得见：

```html
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
  <path d="M4 19V6a2 2 0 0 1 2-2h9l5 5v10a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2Z" />
  <path d="M8 12h8M8 16h5" />
</svg>
```

装上并验证：

1. 把目录放到 `plugins/daily-note/`（`plugins/` 不入库，卸载会进 `state/_trash/`）。
2. 在 `config.json` 里把 `plugins.watch` 打开（开发时），或在控制台插件页点「重载」。
3. 控制台插件页确认状态是 `active`；私聊发 `/sign 今天也要好好写代码`，再发一句普通消息触发唤醒，看控制台提示词预览里是否出现 `<daily-note>`。

## 2 清单是硬契约

清单校验失败，插件是 `invalid`：其它插件照常跑，控制台显示原因，而且**不会自动重试**（改完要手动重载）。

必须写对的几项：

| 字段 | 规则 |
| --- | --- |
| `id` | `^[a-z][a-z0-9-]{1,39}$`，**必须等于目录名** |
| `name` / `description` | 非空；`name` ≤60 字，`description` ≤200 字 |
| `version` | 严格 `x.y.z`，不接受预发布后缀 |
| `apiVersion` | 只能是 `4` |
| `files.main` | 包内 `.mjs`/`.js`，必须存在；入口必须导出 `activate(ctx)` |
| `files.icon` | `.svg/.png/.jpg/.jpeg/.webp`，≤32 KiB |
| `files.detail` | `.md/.markdown`，≤256 KiB，控制台详情页展示它 |
| `platforms` | 只是声明，内核不据此停用；要守卫范围就在 `activate` 里看 `ctx.platforms` |
| `coreVersion` | 版本区间（如 `>=0.5.0,<1.0.0`），不写表示所有版本 |

声明与注册必须对得上，否则 `activate` 直接失败：

| 清单里写了 | 代码里必须 | 还要申请的权限 |
| --- | --- | --- |
| `hooks: ["onEvent"]` | 返回 `hooks.onEvent` | `events:observe` |
| `events: [...]` | 同上，两者互为条件 | `events:observe` |
| `hooks: ["onInboundFilter"]` | 返回 `hooks.onInboundFilter` | `inbound:filter` |
| `hooks: ["onOutboundTransform"]` | 返回 `hooks.onOutboundTransform` | `outbound:transform` |
| `prompt.blocks` | `ctx.prompt.register` 注册**同名同数量**的节点 | `prompt:provide` |
| `actions` | `ctx.actions.register` 注册同一个组与同一批 op | `action:register` |
| `files.console` / `ui.menus` | 提供页面文件；`ui.menus` 还要求 `files.console` | `console:page` |

`permissions` 只认契约里的 18 个字符串，没有别名表。没申请的权限，`ctx` 上**根本不存在**对应属性——越权是 `TypeError`，不是静默失败，这样你在开发时就能发现。

## 3 activate、钩子与生命周期

```js
export function activate(ctx) {
  // 注册命令 / 节点 / 路由 / 工具都在这里做。
  return { hooks: { onEvent, onShutdown }, dispose };
}
```

- `activate` 可以 `async`；抛错即 `failed`，原因记日志与审计。
- 返回对象只认 `hooks` 与 `dispose`，其它字段忽略。
- 钩子必须同时在清单 `hooks` 里声明；未声明的钩子会被忽略并记一条日志。
- `dispose` 上限 2 秒：收尾要快，长活留给下一次启动。
- `reload` 先建新实例、成功才拆旧实例，所以重载失败时旧版本仍在服务。
- 状态只有 `active` / `disabled` / `invalid` / `failed` / `conflict` 五种；`invalid` 与 `failed` 不会自愈。

四个钩子：

| 钩子 | 触发点 | 能做什么 |
| --- | --- | --- |
| `onEvent(event)` | 有订阅的事件到达 | 只读；封套已深冻结 |
| `onInboundFilter({ event, text })` | 消息交给 Agent 之前 | 返回 `{ drop: true }` 丢弃，或 `{ text }` 改正文（≤4000 字） |
| `onOutboundTransform({ sessionKey, address, segments, part, origin })` | 所有出站消息降级之前 | 返回段数组或 `{ segments }`；返回 `false` 或 `{ drop: true }` 丢弃这条 |
| `onShutdown()` | 内核关机 | 收尾，2 秒上限 |

- `onInboundFilter` / `onOutboundTransform` 按**插件 id 字典序**链式执行，后一个看到前一个的结果；重载不改变位置。
- 每次执行上限 `plugins.limits.hookTimeoutMs`（默认 2000 ms）：超时记 `timeout`、抛错记 `error`，然后**继续主链**，入站保留上一步文本，出站保留上一步段。
- 返回形状不认识就忽略。改造失败绝不能让消息发不出去。
- 钩子不能往提示词里加内容——那件事只能走 `prompt` 节点，因为节点能被单独关掉、单独限额、随卸载撤销，钩子做不到。

## 4 事件：观察而不打扰

事件类型是闭集（7 个）：`message.received`、`message.delivery`、`member.joined`、`member.left`、`member.updated`、`connection.opened`、`connection.closed`。没有通配。

封套形如：

```json
{
  "version": 1,
  "type": "message.received",
  "eventId": "evt-1a2b3c4d5e6f7788",
  "sessionKey": "qq:private:123",
  "address": { "platform": "qq", "account": "", "conversation": { "type": "private", "id": "123" } },
  "observedAt": "2026-12-12T03:04:05.000Z",
  "data": {}
}
```

用法要点：

- `eventId` 前缀就是答案：`evt-` 能从平台事实推出稳定身份（实时、补收、重启后同一条消息 id 相同），`obs-` 只是本次观测序号。
- `data.source` 区分 `live` 与 `history`。补收的历史消息也会发事件，做「今天说了几句」这类统计时要排掉它。
- 事件封套是深冻结的共享对象，只读；要存就存自己的结构。
- 每个插件一条有界队列、按到达顺序串行处理；积压超过 `plugins.limits.observeQueue`（默认 256）时丢**最旧**的一条并记 `observe-dropped`。
- 重载/停用后旧实例队列里的事件按代际丢弃；生产链不等待 `onEvent`，插件慢或抛错只影响它自己。

### 读取或持续消费对话

查看某个已获授权会话的最近消息时，声明 `conversations:read` 并调用 `ctx.conversations.read(key, { limit: 20 })`。需要实时消费和稍后重试时，订阅同一份记录。以下例子只演示提交和读取，`allows` 和 `enqueue` 分别由插件实现业务授权和入队。

```js
const stop = ctx.conversations.subscribe(record => {
  if (allows(record.sessionKey, record.role)) enqueue(record.sessionKey, record.id)
})

function readPending(key, id) {
  const record = ctx.conversations.read(key, { id, changes: true }).messages[0]
  if (record && allows(key, record.role)) return record
}

return { dispose: stop }
```

实际投递前核对去向并处理撤回、过期和授权取消。需要补读时见[对话游标契约](../spec/PLUGIN_KERNEL.md#读取对话记录)。仅观察成员、连接等瞬时事件使用 `events:observe`。

## 5 提示词节点：取数与渲染分开

节点的两种时机：

- `prepare({ sessionKey, reason, trigger, budgetMs, signal })`：唤醒开始时与其它节点**并发**跑。慢活（查库、走网络）放这里。
- `render(ctx)`：装配时**同步**跑，只读 `ctx.prepared[node.id]` 与装配上下文（`sessionKey`、`participants` 等），返回字符串。

```js
ctx.prompt.register({
  id: 'weather',
  label: '天气',
  when: { profiles: ['wake'] },
  async prepare({ signal, budgetMs }) {
    const res = await ctx.http.request('https://example.com/weather.json', {
      json: true,
      timeoutMs: Math.min(5000, budgetMs),
      signal,
    });
    return res.ok ? res.json : null; // 拿不到就返回 null，这一轮少一段而已
  },
  render: ({ prepared }) => {
    const data = prepared?.weather;
    return data ? `今天 ${data.city}：${data.text}` : '';
  },
});
```

规则与边界：

- `trigger` 是「这一轮被什么叫起来的」：消息驱动时给一条投影（`{ kind, seq, messageId, occurredAt, author: { id, name }, text, directed, quoteTargetIsSelf, media }`，与 `message.received` 的 `data` 同源、整份冻结），时钟类唤醒（`timeout`/`idle`/`followup`）给 `null`。一条入站只交给一次唤醒，没新消息的下一轮不会重放上一条。
- `signal` 会在会话被重置或退役时取消：收到就把自己手里的请求停掉，别再拿结果去做后续动作。

- `prepare` 共用一次唤醒的总预算 `plugins.limits.prepareBudgetMs`（默认 700 ms），超出、抛错或被取消的节点这一轮没有数据；**这是正常降级，不是错误**。
- `when.profiles` 取 `wake`（唤醒）/ `context`（上下文前导）/ `continuity`（续接）的非空子集，默认 `wake`；`when.reasons` 与它是「且」。
- 插件**顶层节点不能声明 `order`**——顶层位次由插件区决定，插件之间按 `id` 排序。
- 不能占用保留名（`notice`、`identity`、`persona`、`safety`、`mechanics`、`style`、`situation`、`snapshot`、`resources`、`actions` 等）。自己的主节点用插件名或业务名词，子节点用 `parent` 或 `a.b` 写法挂在下面，最多三层。
- 清单 `prompt.blocks` 与 `ctx.prompt.register` 必须一一对应，少注册、多注册都让 `activate` 失败。
- `render` 返回空串，整段消失，不留空行、不留空壳。
- 默认每轮全文（`delivery.fold: 'full'`）；想省 token 可以在节点上声明 `delivery: { fold: 'auto' }` 让系统按指纹折叠。
- 插件节点在控制台可见、可被单独关闭；这是它比钩子更值得用的原因。

## 6 命令

```js
ctx.commands.register({
  path: ['person', 'note'], // 最多 4 段，每段 ^[a-z][a-z0-9_-]{0,23}$
  help: '给某人记一笔', // 必填，出现在 /help 与控制台
  args: '<用户 id> <内容>',
  permission: 'admin', // all | admin | owner；插件默认 owner
  scope: 'all', // all | private | group
  handler: ({ key, kind, arg, text, commandName }) => ({ text: '已记下' }),
});
```

- 插件命令默认 `permission: 'owner'`：要放进群里必须显式写 `all`，不要指望默认值替你开放权限。
- 插件命令的 `ctx` 闭包就是插件自己的 `ctx`；handler 参数里给的是入口上下文：`key`（会话 key）、`kind`（`private`/`group`）、`arg`（路径之后的剩余文本）、`text`（整条原文）、`commandName`（如 `/person note`）、`actor`（含 `role`）。
- 返回值：`{ text }` 会作为回复发出去；返回 `false` 表示「不处理」，这条消息继续下沉给模型；什么都不返回等于「已处理但不回复」。
- 命令路径与内置命令冲突时，插件这条注册被跳过（内置永远优先），日志里会写原因。
- 子命令会自动补齐父组，`/person` 不需要另外注册。

## 7 改入站、改出站、主动发消息

**改入站**（`inbound:filter`）：只影响交给 Agent 的那一步。

```js
onInboundFilter: ({ text }) => (text.includes('禁词') ? { drop: true } : { text: text.replace(/\s+/g, ' ') })
```

**改出站**（`outbound:transform`）：所有出站消息降级之前，一次处理一个分片。

```js
onOutboundTransform: ({ segments, part }) => {
  if (part.index !== part.total) return segments; // 只改最后一片
  return [...segments, { type: 'text', data: { text: '（本消息由插件追加）' } }];
}
```

返回值可以是段数组或 `{ segments }`；要丢弃这条消息返回 `false` 或 `{ drop: true }`。插件改造后的文本仍会过一遍安全检查，别指望用改造绕过敏感词过滤。

**主动发消息**（`message:send`）：

```js
const messageId = await ctx.message.send('qq:group:456', '提醒：今天还没有写日报', { timeoutMs: 10000 });
```

- `payload` 只接受字符串、单个段或段数组；能力降级、段校验、出站改造由内核做完再发。
- 会话 key 必须是宿主认识的会话，否则抛错；返回 `messageId` 或 `null`。
- 回执里的 `origin` 由宿主固定为 `plugin`、分片位置也由宿主给——这两项是下游插件要信的事实，插件不能自报。

## 8 状态、网络、名录

**状态**（`state:store`）：`ctx.state.read(name)` / `ctx.state.write(name, value)`。

- `name` 匹配 `^[a-z0-9][a-z0-9-]{0,40}$`，落 `state/plugins/<id>/<name>.json`。
- 写入先落临时文件再原子改名，不会读到半截文件；读不到返回 `null`（不是抛错）。
- 只放运行数据；插件目录与代码不放状态。

**网络**（`http:request`）：永远返回同一个结果对象，不必在「拿到了响应」与「抛了异常」之间分两条路。

```
{ ok, status, headers: { etag, location }, body, json, error: { code, message } | null }
```

- 只有 2xx 且未解析失败时 `ok` 为真；传输层失败 `status` 是 `0`。
- `error.code` 闭集：`blocked_url` / `network` / `timeout` / `aborted` / `redirect` / `too_large` / `invalid_json`。按 code 分支，不要匹配文案。
- `timeoutMs` 200–30000（默认 5000）；`maxBytes` 1 KiB–2 MiB（默认 256 KiB），边读边限。
- `redirect` 默认 `manual`（不跟跳转，3xx 与 `location` 原样返回）；`follow` 时每一跳都重新过地址校验，最多 3 跳。
- 链路本地与云元数据地址被拒；环回地址允许（本机服务）。

**名录**（`member:read`）：`ctx.members.list(sessionKey)` 只认群会话，返回 `[{ id, displayName, card, role }]`；读不到就是空数组，错误留在桥接日志。

**唤醒**（`wake:request`）：`ctx.wake.request({ sessionKey, reason, text })` → `{ ok, coalesced, error? }`。`reason` ≤80 字、`text` ≤500 字；同一会话同一个 `reason` 30 秒内合并成一次。

## 9 Agent 工具与 Agent 调用

**工具**（`action:register`）：声明在清单 `actions` 段，实现在 `ctx.actions.register`，两边必须一模一样——组名、op 名、数量。

```json
"actions": {
  "key": "note_tools",
  "label": "签名",
  "ops": [{ "op": "note_read", "label": "读签名", "description": "读这个会话的签名。", "requires": [] }]
}
```

```js
const z = ctx.actions.schema;

ctx.actions.register({
  key: 'note_tools',
  label: '签名',
  summary: '读写会话签名。',
  ops: [
    {
      op: 'note_read',
      label: '读签名',
      requires: [],
      params: { limit: z.number().int().positive().optional() },
      run: async ({ limit = 120 }, { sessionKey }) => ({
        content: [{ type: 'text', text: (signs[sessionKey]?.text ?? '还没有签名。').slice(0, limit) }],
      }),
    },
  ],
});
```

- 一个插件最多一个组；`key` 全局唯一，冲突只拒绝该组（写 `action-denied` 审计），插件其余部分照常跑。
- API v4 的 `ctx.actions.schema` 提供宿主 Zod。参数必须能投影成 JSON Schema。每个 op 独立严格校验，保留字段 `op/key/token/sessionKey/callId/signal` 不得在 params 里声明。返回非空文本块数组 `{ content: [{ type: 'text', text }], isError?: boolean }`。
- `ctx.actions.trustedInvocation` 表示宿主提供独立的执行上下文。`run(args, { sessionKey, callId, signal })` 的第二个参数只读。用 sessionKey 定位会话，用 callId 去重，向异步调用透传 signal。取消不保证撤销已提交的写入。
- DSH 注入预设通过 `nexus__<组名>` 注册原生工具，15 秒刷新目录。桥接只允许本机已认证执行体访问 `/api/actions/plugins`，执行时复核活跃会话、在途工具名和调用 ID。独立 stdio MCP 不传执行身份，不提供插件工具。其他执行体适配器须提供等价的可信调用来源。
- `requires` 引用平台 `platform.yml` 声明的能力位：平台没声明，这个工具在该平台上就不可用。
- 声明的工具与核心工具一样进提示词、`/api/actions` 快照与控制台。

**Agent 调用**（`agent:ask`）：不需要自建会话，桥接按插件串行调度。

| API | 说明 |
| --- | --- |
| `ctx.agent.ask(text, { key, label, timeoutMs, preset })` | 一次性问答，返回 `{ text }`；文本 ≤12000 字，超时 1000–300000 ms（默认 120000） |
| `ctx.agent.session({ key, label, preset })` | 多轮会话，返回 `{ sessionId, preset, workspace, prompt(text), close() }` |
| `ctx.agent.info(key)` | 只读查询绑定与能力。专用会话看 `conversation/conversationMaxInput/conversationReason`，受限任务看 `task/maxInput/reason` |
| `ctx.agent.ask(text, {mode:'conversation',key,channel,label,title,operation,attempt,timeoutMs,signal})` | 在专用可见会话内请求一轮，按分区复用历史，最多 65536 个 UTF-16 码元 |
| `ctx.agent.ask(text, {mode:'task',key,label,title,operation,attempt,timeoutMs,signal})` | 请求一次隔离执行。只在 `task === true` 时使用 |
| `ctx.agent.info(key, {operation,attempt})` | 只读核对同一尝试，未登记返回 `null`，成功返回原候选和计量引用 |

专用会话适合允许在应用保留历史的插件处理。插件决定何时发问，用 `label` 命名插件工作区、`title` 命名会话。按来源和授权范围生成 64 位小写十六进制的 `channel` 摘要。授权范围变化时换分区。请勿在显示名或标识中写入私密材料。

```js
const key = 'extract';
const info = await ctx.agent.info(key);
if (!info.conversation) throw Error(info.conversationReason);
if (text.length > info.conversationMaxInput) throw Error('输入过长');
const answer = await ctx.agent.ask(text, {
  mode: 'conversation', key, channel, label: '资料整理', title: '摘要提取',
  operation, attempt, signal, timeoutMs: 120000,
});
```

成功时取得 `answer.text`、`executionRef`、`usageRef`、`model`、`sessionRef` 与 `workspaceRef`。内部事件不转发到聊天。专用会话可能使用预设中的工具和上下文，要求强隔离时只能使用受限任务。两者均由宿主选择平台、模型和预设，不接受指定会话。每次调用写 `agent-ask` 审计。失败后先用原操作号与尝试号查询，`unknown` 可能已计费，`expired` 表示回执不可取。不要自动重发、降级或更换供应商。详见[内核契约](../spec/PLUGIN_KERNEL.md)。

## 10 自带页面

只有「配置表单装不下」时才需要页面：表格、批量操作、时间线。表单能表达的就用 `configSchema`。

- 清单里同时要有 `files.console`、`ui.menus` 和 `console:page` 权限；`ui.menus` 每项 `{ label ≤12 字, group: admin|chat|ext, order: 0–9999, icon }`，最多 4 条。`icon` 是 ≤4 码元的字形（缺省 `◈`）或包内 `.svg` 相对路径。
- 页面挂在 iframe 里（`/console-ext/<id>/<files.console>`），**整块归插件**：宿主不套卡片、不加标题、不提供布局。想沿用系统布局，自己给根加 `.page`、堆叠区加 `.stack-page`；不想用就完全自己写。
- 页面 `body` 带 `console-embed` 类，只做外壳复位；`data-theme` 由父页面同步，明暗切换即时生效，不要自己写死配色。
- 弹窗遮罩写在插件页 HTML 里，`openModal()` 会搬进控制台文档铺满整窗，样式直接用控制台已加载的 `modal.css` / `form.css`。
- 接口用 `ctx.console.route({ method, path, handler })` 挂到 `/plugin-api/<id><path>`；`handler({ query, body, headers })` 返回 `{ json }` / `{ text }` / `{ status }`，响应体上限 256 KiB。列表接口要么分页要么瘦身，别把整库一次吐出去。
- 图标按 `currentColor` 画（`stroke`/`fill` 用 `currentColor`）：控制台内联渲染 svg，固定深色图标在暗色主题下会糊进背景。

## 11 调试

| 手段 | 怎么用 |
| --- | --- |
| 文件监听 | `config.json` 里 `plugins.watch: true`：只重载变更的那个插件，500 ms 内的连发合并成一次；只监听 `plugins/`，改 `builtin-plugins/` 仍需重启 |
| 手动重载 | 控制台插件页「重载」（`POST /api/plugins/:id/reload`），或启用/停用 |
| 日志 | `ctx.log(msg)` 带 `[plugin:<id>]` 前缀，进桥接日志 |
| 审计 | `state/logs/audit/plugins/audit.jsonl`：`activate`、`error`、`timeout`、`inbound-denied`、`outbound-denied`、`observe-dropped`、`prepare-error`、`prepare-timeout`、`action-denied`、`agent-ask` 等闭集事件；5 MB 轮转、保留 3 份 |
| 提示词预览 | 控制台提示词页选 `wake` 档，看你的节点渲染成什么、字符数多少、是否被关掉 |
| 契约回归 | `npm run test:plugin`：清单与提示词声明、内核装配与钩子、事件契约、契约 IO、市场、配置表单等 |
| 状态核对 | 控制台插件页详情给出 `hooks`/`events`/`commands`/`blocks`/`actions`，与实际注册对不上就是清单写错了 |

排查顺序建议：先看状态是不是 `active`（`invalid` 会直接告诉你原因），再看钩子/节点是否真的注册上（详情页），最后才怀疑业务逻辑。`invalid` 与 `failed` 不会自动重试，改完必须重载。

## 12 发布

1. 打包：zip 的**根目录**里直接有 `plugin.json`（不要多套一层文件夹）。整个目录自包含：清单、入口、图标、`GUIDE.md`、页面都在里面。
2. 版本：严格 `x.y.z`，每次发布都要往上抬；`coreVersion` 写清支持的桥接区间，别让旧桥接装上跑不起来。
3. 说明：把 `GUIDE.md` 写进 `files.detail`，控制台详情页直接展示它——这是用户看到的第一份文档。
4. 安装渠道：
   - 控制台「安装」支持 zip 直链、`owner/repo`、仓库地址、`tree/<ref>/<子目录>` 四种写法（见 `PLUGIN_MARKET.md` §4）。
   - 自己维护市场源：往 `market/sources.json` 加 `{ name, repo, ref?, directory? }`，跑 `npm run market:index` 生成 `market/index.json`；索引条目的 `name` 必须等于 `plugin.json` 的 `id`，`icon` 只收 `data:image/...`。
5. 审核自己一遍：插件是进程内代码，装的人等于把权限交给你；清单里的 `permissions` 只申请真的用到的项。

## 13 常见坑

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 状态 `invalid`：「插件提示词声明与实际注册不一致」 | 清单 `prompt.blocks` 与 `ctx.prompt.register` 的 id/数量对不上 | 两边逐项对齐，父节点也要各自注册 |
| 节点注册报「插件顶层节点不得声明 order」 | 顶层位次由插件区决定 | 去掉顶层 `order`，子节点才用 |
| 节点注册报「不能占用保留名」 | 用了 `situation`、`snapshot`、`actions` 等框架名 | 换成自己的业务名，需要挂载就用 `parent` 指向锚点 |
| 钩子没生效，日志说「未在清单声明的钩子」 | 代码返回了钩子但清单没写 | `hooks` 里补上，并申请对应权限 |
| `events` 写了但启动失败 | 缺 `onEvent` 或 `events:observe` | 三者必须同时具备 |
| 用到 `ctx.state` 报 `TypeError` | 没申请 `state:store` | 权限补上；未申请的属性根本不存在 |
| `prepare` 里的数据时有时无 | 总预算 700 ms 用满，或抛错/被取消 | 降级要能接受；把慢活挪出 `prepare` 或减少请求；`trigger` 只描述触发消息，不拿它当整段会话历史 |
| `ctx.message.send` 抛「未知会话」 | key 不是宿主认识的会话 | 用 `event.sessionKey` 或命令 handler 的 `key` |
| 改了代码没变化 | ESM import 缓存 + 没重载 | 开 `plugins.watch`，或手动重载 |
| 控制台页面被裁掉一截 / 出现双滚动条 | 页面自己写了固定高度或内层滚动容器 | 页面高度由内容决定，滚动交给内容区 |
| 出站改造后消息没发出去 | 返回形状不认识，或被安全检查拦下 | 返回段数组或 `{ segments }`；改造后仍要过敏感词检查 |
| 群友用不了插件命令 | 插件命令默认 `owner` | 显式写 `permission: 'all'` 或 `'admin'` |

## 14 提交前自检

- [ ] `id` 与目录名一致，`version` 是 `x.y.z`，`apiVersion` 是 4
- [ ] `files.main` 导出了 `activate(ctx)`；`files` 里每个路径都真实存在
- [ ] 每个用到的 `ctx` 能力都在 `permissions` 里，且没有多申请
- [ ] 清单 `hooks`/`events`/`prompt.blocks`/`actions` 与运行时注册一一对应
- [ ] 钩子都做了超时与异常兜底，失败时让消息继续走
- [ ] `prepare` 尊重 `budgetMs` 与 `signal`；`render` 是同步纯函数、空数据返回空串
- [ ] 命令显式声明 `permission` 与 `scope`，返回 `{ text }` 而不是自己发消息
- [ ] 状态文件名合法，写入的是可序列化的结构
- [ ] 页面（如果有）不自建布局外壳、图标用 `currentColor`、接口做了分页或瘦身
- [ ] 控制台里状态 `active`，`/help` 能看到命令，提示词预览能看到节点
- [ ] 跑过 `npm run test:plugin`，并确认没有把内部对象或凭据写进日志与状态

## 媒体组件

需要在插件清单的权限中声明 `media:provide`。在激活函数中通过 `ctx.media` 注册实现。注册在激活成功后生效，注册失败会撤销同批改动。停用或重载时，宿主撤销实现并中止在途调用。请把 `signal` 传给网络请求、文件操作和子进程。

下面的增强器复用现有文本抽取结果，为非空文本加上文件名。

```js
ctx.media.transformer({
  id: 'caption',
  kinds: ['file'],
  strategy: 'textify',
  priority: 10,
  produces: 'text',
  async run({ name, next, signal }) {
    const result = await next?.()
    signal.throwIfAborted()
    if (!result?.text) return result ?? { error: '没有可用的正文' }
    return { ...result, text: [name, result.text].filter(Boolean).join('\n') }
  }
})
```

- `kind` 声明媒体类型和显示名。插件内使用短 ID，宿主加上插件 ID 前缀。例如插件 `notes` 的 `caption` 在控制台显示为 `notes.caption`。
- `locator` 只定位原处可读的文件，`resolver` 负责在需要时取得字节。平台专属实现声明 `platform` 并校验自己的路径和来源。仅返回获准使用的路径。
- `transformer` 接收 `materialized.bytes` 或在声明 `fileInput: true` 后接收可用的 `materialized.path`。返回 `text` 或 `images`。图片项包含 `bytes` 和 `mime`，时间点可放入 `atMs`。可复用 `textify`、`extract`、`transcribe` 等策略，也可声明形如 `notes.summary` 的自定义策略。
- Agent 通过 `media.process` 提交工作区文件或直链时，宿主先完成取件和类型判断，仍按相同的优先级、配置和 `next()` 链调用 `transformer`。来源地址不会传给处理器。临时输入的 `artifact.id` 只标记本次调用。声明 `fileInput: true` 的组件也要支持字节输入，且不得修改原件。
- `transformer` 可实现 `inspect({ artifact, materialized, name, config, signal })`。对 Agent 主动提供的文件，宿主调用所选处理器的探测函数，仅返回 `durationMs`、`width`、`height`、`codec`、`hasAudio`、`hasSubtitles` 中可用的属性。可向调用者公开的错误写入 `error`，部分成功时在 `run` 的 `warnings` 中说明缺失内容。不要包含命令行、凭据或本机路径。
- `processor` 注册命名操作。声明 `id`、`operation`、`kinds`、可选优先级和 `run({ bytes, kind, maxBytes, signal, next })`。返回非空 Buffer 字段 `bytes` 和操作约定的元数据。仅处理调用方提供的字节，按操作、类型和优先级选择。处理器可用 `next()` 依次增强同一操作。
- `renderer` 指定 `agent`、`kinds` 和支持的 `modalities`。只在目标协议有相应输入能力时返回原生内容块。
- `generator` 声明可生成的 `kinds`，从 `run({ text, signal })` 返回 `{ kind, name, mime, bytes }`，其中 `bytes` 是非空 Buffer。管理员在「媒体处理」授权后，Agent 才能调用。发送仍需要单独通过 `say`。

生成器或转换器的 `run` 可通过 `process(operation, input)` 调用已注册的字节处理器。默认上限为 64 MiB 和 30 秒，父任务取消时一并中止。调用不会授予文件读取、消息发送或聊天工具权限。

```js
const thumbnail = await process('image.thumbnail', { kind: 'video', bytes });
```

内置插件提供 `image.thumbnail`（图片或视频转 JPEG）、`video.preview`（前 30 秒 MP4）、`audio.wav`（音频或视频的前 5 分钟单声道 WAV）、`video.subtitles`（前 5 分钟的首个文本字幕轨）和 `audio.prepare`（语音校验和音量处理，接收 `name`、`maxSeconds` 并返回 `duration` 秒数）。这些操作供插件调用。视频抽帧仍使用 `extract` 策略，选定时间从 `selection.atMs` 或 `selection.startMs`、`selection.endMs` 读取。

同策略的处理器按优先级从高到低选择。省略 `next()` 可直接替换处理过程。主动调用会执行下一项，同一调用期间重复请求只计算一次。管理员指定实现列表时，请把增强器和需要的下游实现一起列入。

`available()` 可以同步或异步返回可用状态。请保持轻量，不发送消息，不读取实际会话内容。组件能接触原件，应仅安装可信来源的插件，避免把文件、含签名的链接或密钥写进日志。完整流程见[媒体收发与原件引用](../spec/MEDIA_IO_MODEL.md)。
