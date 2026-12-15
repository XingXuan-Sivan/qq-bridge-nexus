# 命令系统

桥接侧每条命令只在一处声明：注册即可列出、可判定权限、可启用停用。命令的层级由路径表达，控制台与文本帮助都从同一份注册表渲染，不存在第二份清单。

## 1. 范围

本文规定桥接自身命令的声明方式、匹配与判定流程、控制台覆盖与页面渲染。

不属于命令系统的事：

- 执行体自己的会话命令（上下文压缩、权限模式切换这类）：由执行体解释与执行，桥接不枚举、不代理、不猜全集。
- agent 工具：那是动作面，权限在能力配置里管。
- 准入（白名单、管理员名单、审批队列）：在消息入口完成，命令系统只消费已经解析好的身份。

## 2. 分层

| 层 | 组成 | 职责 | 依赖约束 |
| --- | --- | --- | --- |
| 内核 | `src/commands/registry.mjs`、`gate.mjs`、`help.mjs` | 声明校验、路径匹配、判定与覆盖读写、唯一入口与拒绝文案、文本帮助 | 不 import 平台实现，只依赖节点结构与注入的 `actor` |
| 功能模块 | `src/commands/builtin.mjs`、`admin.mjs`、`remind.mjs` | 各条命令的实现与回执 | 业务能力全部由 `deps` 注入 |
| 平台 | `src/bridge.js`、`bridge-extensions.js`、`src/scheduler/` | 解析身份与会话类型、编排「审批 → 闸门 → 模型」、提供发送/审计/排期能力 | 可以依赖内核，反向不行 |
| 控制台 | `public/console/pages/commands/`、`components/table/` | 渲染注册表、写覆盖 | 只消费 `/api/commands` |

三条例行：内核不出现平台名词（渠道名、群号、执行体名）；功能模块不 import 组装根；页面不自己拼命令清单。

## 3. 节点

### 3.1 声明

```js
registry.register({
  path: ['person', 'name'],
  args: '<QQ> <称呼>',
  help: '设置某个 QQ 的跨会话称呼',
  permission: 'owner',
  scope: 'private',
  handler: async ({ arg, scopeKey, actor }) => {
    // 自己回话；返回值不参与渲染
  },
});
```

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `path` | `string[]` | 是 | 1–4 段，段文法 `[a-z][a-z0-9_-]{0,23}` |
| `help` | `string` | 命令必填 | 一句话说明；组节点可省略，省略时按子命令数生成 |
| `args` | `string` | 否 | 参数占位，只用于文本帮助与页面描述 |
| `permission` | `'all' \| 'admin' \| 'owner'` | 否 | 默认 `all` |
| `scope` | `'all' \| 'group' \| 'private'` | 否 | 默认 `all` |
| `capabilities` | `string[]` | 否 | 需要 `actor.can()` 全部通过，默认空 |
| `handler` | `function` | 否 | 组节点可省略；省略时该组只提供子树帮助 |

handler 固定收到 `text`、`arg`、`commandName` 三个字段；其余上下文由入口原样透传，内核不解释它们。

### 3.2 派生

| 派生项 | 规则 |
| --- | --- |
| `id` | `path.join('.')` |
| `name` | `'/' + path.join(' ')` |
| `type` | 存在更深的已注册路径 → `group`，否则 `command` |
| 组节点 | 由子路径自动产生；显式注册时只用来补 `help` 与可选的 `handler` |

组节点的权限与作用域不参与判定；它的启停参与判定，按级联方式作用于整棵子树。

### 3.3 路径约定

- 一条命令只有一个写法。要换叫法就改路径，不在别处补第二种输入形式。
- 段一律小写 ASCII，显示与匹配共用同一份路径，不做大小写变体。
- 组与命令共用命名空间：`/remind` 是组，`/remind list` 是它下面的一条命令。
- 组必须真的是前缀：注册 `person.name` 而不注册 `person`，`/person` 依然是可用入口（由组节点兜底）。

## 4. 注册

| 场景 | 行为 |
| --- | --- |
| 内置命令 | 启动时注册。路径冲突直接抛错、进程退出——配置错误要在启动时暴露，而不是等到有人发命令 |
| 插件命令 | 插件激活时注册。单条冲突只记日志并跳过该条，不影响同一插件的其它命令 |
| 注销 | 内置只注册一次；插件卸载或停用时按 `pluginId` 批量注销，插件自己不清理 |

同一路径只允许一个来源。内置先注册，插件撞上内置即为冲突；插件之间先注册者保留，后来者被拒绝并告警。

## 5. 匹配

`gate.route(text, ctx)` 是斜杠文本的唯一判定入口，只有它决定「执行 / 回执 / 当聊天」。

- 归一：`text.trim()` 后必须以 `/` 开头，否则直接当聊天。
- 对齐：把文本按空白切成词，从最多 4 段开始向下尝试，取**最长的已注册路径**。段必须整词相等——`/remindadd` 不命中 `/remind`。
- 参数：命中路径之后的剩余原文为 `arg`，去掉分隔空白，保留内部的空格与换行。
- 大小写：按 ASCII 小写比较，`/RESET` 等价 `/reset`。
- 命中组且组有 `handler`：把 `arg` 交给它，由它决定是执行还是回提示。
- 命中组且组无 `handler`：直接回该组的子树帮助。
- 未命中任何节点：`{ action: 'chat' }`，`/` 开头的文本继续当普通聊天下沉。

```js
// 三种出口
{ action: 'done' }              // handler 已执行（回执由 handler 自己发）
{ action: 'reply', text }       // 拒绝，或组的自动子树帮助
{ action: 'chat' }              // 未命中，交回消息管道
```

## 6. 判定

判定顺序固定，先失败先返回，不叠加：

1. **启用状态**：自身或路径上任一祖先组被关闭 → 拒绝，对外只有一种说法。
2. **作用域**：`scope` 与当前会话类型不符 → 拒绝。`all` 恒通过。
3. **权限**：`all` 恒通过；`admin` 要求 `actor.role` 为 `owner` 或 `admin`；`owner` 只认 `owner`。
4. **能力**：`capabilities` 里每一项都要 `actor.can(cap)` 通过。

关组不抹掉子项的设置：组内命令各自的开关与权限原样保留，重新开组即回到原来的状态。

身份只解析一次：消息入口按**发送者**算出 `actor = { role, can(cap) }`，命令系统只读它，不读配置里的管理员名单，也没有第二个「是不是 owner」的判据。会话类型同理，由入口给出，闸门不解析 key 的形状。

拒绝文案集中在一处，handler 不重复写：

| 拒绝原因 | 文案 |
| --- | --- |
| `disabled` | 这条命令已在控制台关闭。 |
| `scope` | 这条命令不适用于当前会话类型。 |
| `permission` | 这条命令仅管理员可用。 / 这条命令仅所有者可用。 |
| `capability` | 缺少执行这条命令所需的能力（`<cap>`）。 |

文案只说结果，不解释它为什么被关：是整组关的还是单条关的、由谁关的，都不出现在回执里。

执行契约：

- handler 负责回执；闸门只关心它是否已处理，不看返回值。
- handler 抛错：记日志，回「命令执行失败：<message>」，文本**不**落到模型。
- 判定不通过时 handler 不执行，也就没有副作用（审计、写库都不会发生）。

## 7. 覆盖

控制台改的是覆盖，不是命令源码：

```json
{ "commands": { "person.name": { "permission": "admin" }, "remind": { "enabled": false } } }
```

- 键是节点 `id`，值只写与声明不同的字段；等于默认值的字段在落盘时去掉。
- 组与命令都可覆盖 `enabled`；`permission` 只对命令生效，组没有可调的权限。
- 关组是级联关闭：组内所有命令暂时不可用，子项自己的开关原样保留，重新开组即恢复；关闭期间组内设置只读。
- 加载时未知 id 只记日志并忽略，不猜测、不迁移。
- 由子路径自动产生的组同样可以覆盖，`id` 就是组的路径，不必为了能关它去补一次显式注册。
- 写入顺序：先改内存覆盖并立即生效，再落盘；落盘失败回滚内存并返回错误，避免「界面上改了、重启后又变回去」。

### 命令回执

命令处理完成后，桥接只向原会话发送本次结果。发送前和插件处理后都复核会话地址、准入代际、时限、发送人身份与命令权限。回执不创建模型发言许可。`/role` 改变会话策略时立即退役原执行体会话，旧角色排队的消息继续受原许可约束。换卡确认可以在第一次请求中送达。

## 8. 接口

`GET /api/commands`（控制台令牌）：

```json
{
  "ok": true,
  "commands": [
    {
      "id": "person",
      "path": ["person"],
      "name": "/person",
      "type": "group",
      "help": "人物档案管理",
      "enabled": true,
      "children": [
        {
          "id": "person.name",
          "path": ["person", "name"],
          "name": "/person name",
          "type": "command",
          "help": "设置某个 QQ 的跨会话称呼",
          "args": "<QQ> <称呼>",
          "permission": "owner",
          "defaultPermission": "owner",
          "capabilities": [],
          "enabled": true,
          "source": "builtin",
          "pluginId": null
        }
      ]
    }
  ],
  "stats": { "total": 42, "groups": 6, "commands": 36, "disabled": 0 }
}
```

- 返回树，结构与页面要渲染的层级一一对应，页面不再自己聚合分组。
- 组节点携带 `children`、`help` 与自身 `enabled`，不带 `permission`；`stats` 是全局汇总，`disabled` 按实际不可用计（含被组关掉的），不随筛选变化。
- 组行与命令行都带 `enabled`；子行是否被祖先组锁住，由页面沿树推出，接口不重复下发。
- 节点按 `path` 字典序排列，接口与页面用同一个顺序。
- `handler` 不出现在响应里；`source` 取 `builtin` / `plugin`。

`POST /api/commands` 接收 `{ "changes": [{ "id": "remind", "enabled": true }, { "id": "remind.list", "permission": "admin" }] }`。

- 页面在本地暂存改动，点击「保存修改」提交一次。仅提交发生变化的字段。权限可选 `all`、`admin`、`owner`，组节点只接受布尔值 `enabled`。
- 整批校验，同批开启组时可同时改子命令。一直关闭的组锁定子项（409）。未知命令返回 404，重复 ID 或非法值返回 400。
- 一次写入成功后替换运行态，返回完整命令树并记录一次 `command.update` 审计。校验或落盘失败保留原设置。

## 9. 文本帮助

帮助文案由注册表渲染，不手写第二份清单：

- `/help`：整棵树，标题是「可用命令」。
- 组节点被裸调用（如 `/remind`、`/person`、`/remind add`）：该组的子树，标题是「组名　说明」。
- 内容按调用者的权限与启停状态过滤：看不到自己用不了的命令，也看不到已经关闭的命令。

```
可用命令

/help
/perm　查看或切换本会话的权限条目
/person
  name <QQ> <称呼>　设置某个 QQ 的跨会话称呼
  level <QQ> <等级>　设置认识程度
```

一行一条：缩进表达层级，顶层带 `/`；命令行是「末段名 + 参数 + 说明」，组行只写名字与说明。顺序与接口一致。

## 10. 控制台页面

页面结构沿用控制台既有卡片与表格：

```html
<div class="page">
  <section class="card">
    <h2>命令</h2>
    <div class="meta">命令由注册表声明，按路径自动成树；每条命令可以单独调整<strong>权限</strong>与<strong>启用状态</strong>，关闭一个命令组会连它的子命令一起关闭。</div>
    <div data-command-tree></div>
  </section>
</div>
```

表格用 `dataTableHtml({ rows, tree: { expandDepth: 1 }, ... })`，工具栏（刷新 / 来源 / 权限 / 状态 / 搜索 / 统计）由组件渲染，页面不手写控件与样式。树形表的首列宽度由页面声明（`columns[0].width`，命令页取 `260px`）作为默认值，组件把它写成单元格的最小宽度：展开出更长的路径时列宽自动加长，收起后回到默认值。

| 列 | 宽度 | 组行 | 命令行 |
| --- | --- | --- | --- |
| 命令 | 260（默认） | `/person`，缩进与展开箭头由组件负责 | `/person name` |
| 类型 | 88 | 命令组 | 命令 |
| 来源 | 150 | 核心 / 插件 `<id>` | 与所属组同源 |
| 描述 | 自适应 | 组说明 | `help` |
| 权限 | 120 | —（组行没有权限下拉） | 下拉，统一保存 |
| 启用 | 84 | 开关，关闭后子命令级联锁死 | 开关，统一保存 |

- 工具条统计：`命令 42 条 · 命令组 6 个 · 已关闭 0 条`，数字来自 `stats`，按注册表实时算。
- 组行开关级联整组；旁边那枚比例只数子项自己的开关，两者分开表达，不会出现「组关了、看不出子项设置」。
- 组被关时子行灰化，开关置为只读：要改先开组，避免关了整组还逐条改里面的设置。
- 筛选与搜索由表格组件在已渲染的行上完成：来源支持一行多个来源值（组行同时属于内置与插件时，两种筛选都能命中），权限筛选中组行不参与。
- 保存后就地更新该行的控件状态，不整表重绘；重绘只发生在手动刷新，且保留展开状态。
- 不自动轮询：这是一张管理表，改动由人发起，自动重绘只会打断正在进行的操作。
- 空态两种：读到空列表与读取失败，都复用组件自带的空态区域。

## 11. 插件命令

插件与内置共用同一套声明，没有第二套 `ctx.commands` 形状：

```js
ctx.commands.register({ path: ['greet'], help: '打个招呼', handler });
```

- `id` 为 `<pluginId>:<path.join('.')>`；`source: 'plugin'`、`pluginId` 由内核代填。
- `permission` 默认 `owner`：对群里开放必须显式写成 `all`，避免插件悄悄对所有人开放。
- `scope` 默认 `all`，与内置命令一致。
- 注册发生在插件提交（activate 成功）之后：激活失败、清单不合法都不会留下半截命令。
- 冲突、注销、重载规则见 §4；插件不能覆盖内置命令的路径，也不能覆盖别的插件的路径。

## 12. 代码位置

| 文件 | 职责 | 依赖 |
| --- | --- | --- |
| `src/commands/registry.mjs` | 声明校验、路径派生、匹配、判定、覆盖读写、注销 | 纯内存 |
| `src/commands/gate.mjs` | 唯一判定入口：执行 / 回执 / 当聊天的三条出口与拒绝文案 | 注册表（不读配置、不判平台开关） |
| `src/commands/help.mjs` | 文本帮助：整树与子树，按调用者权限过滤 | 只读注册表 |
| `src/commands/builtin.mjs` | 会话内基础命令：`/reset` `/role` `/silent` `/active` `/perm` | `deps` 注入 send/session/acl/role/log |
| `src/commands/admin.mjs` | 管理命令：`/status` `/approvals` `/audit` `/whois` `/people` `/review` `/person …` `/note …` `/share …` `/say` `/panic` | `deps` 注入 people/audit/approvals/say/log |
| `src/commands/remind.mjs` | 定时任务命令：`/remind …`，排期文法也在这里 | `deps` 注入 scheduler |
| `src/commands/payload.mjs` | `GET /api/commands` 的响应组装与统计 | 只读注册表 |
| `public/console/pages/commands/page.{html,js}` | 表格渲染与覆盖保存 | 表格组件 + `api` |

组装根只做三件事：建注册表、拼 `deps`、注册内置与功能模块。命令实现不持有状态以外的引用。

## 13. 测试

| 层次 | 覆盖点 |
| --- | --- |
| 单元 | 路径匹配（最长前缀、整词边界、大小写、组兜底）、判定顺序（启停 → 作用域 → 权限 → 能力）、覆盖（默认值裁剪、未知 id、落盘失败回滚、组关闭时拒绝子节点写入）、帮助渲染与权限过滤、payload 结构 |
| 端到端 | 每条命令在「owner 私聊 / 管理员私聊 / 陌生私聊 / 群」四种场景下的期望结果；群里发私聊专属命令必须被拒且不落到模型；被关闭的命令不执行但同组其它命令照常；组关闭后整组不可用、子项设置不动、开组即恢复 |
| 控制台 | 页面使用 `dataTableHtml` + 树形行；树形 payload 快照；页面不出现 `groupedTableHtml` |

回归脚本沿用 `scripts/test-command-registry.mjs`、`scripts/test-command-gate.mjs`、`scripts/test-plugin-kernel.mjs`、`scripts/test-console-static.mjs`，并接入 `test:audit` / `test:plugin` / `test:console-ui` 门禁。

## 14. 演进

- **加一条命令**：在对应模块 `register({ path, help, permission, scope, handler })`。列表、帮助、接口、页面自动跟上，没有需要同步修改的地方。
- **加一个组**：注册更深的路径即可；需要组说明或组兜底行为时，再单独注册组节点。
- **插件注册命令**：同一个 schema，见 §11。
- **新增判定维度**：在 §6 的判定链末尾追加，并同步扩展 payload 与页面列——判定只在注册表里实现一次。
- **调整文案**：只改 gate 与 help 两处，handler 里不出现权限类回执。

文档随实现同步：本文件定义契约，`docs/README.md` 的索引、`RULES.md` 的权限分级与操作手册、`docs/spec/PLUGIN_KERNEL.md` 的 `ctx.commands` 段、`CHANGELOG.md` 的对应条目都在同一批改动里更新。
