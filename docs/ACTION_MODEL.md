# 动作模型：一份声明，三个视图

> 状态：📝 设计稿（2026-11-30），未动代码。
> 范围：模型可见的「本回合可用的动作」——它从哪里来、怎么裁剪、怎么进提示词、怎么进工具 schema。
> 相关：[PROMPT_STRUCTURE.md](PROMPT_STRUCTURE.md)（提示词装配）、[PROMPT_STRUCTURE_SPEC.md](PROMPT_STRUCTURE_SPEC.md)（实现规格）、[PLATFORM_PAGES_SPEC.md](PLATFORM_PAGES_SPEC.md)（平台声明）、[DEVELOPMENT_RULES.md](DEVELOPMENT_RULES.md)（改动纪律）。

## 1. 问题

### 1.1 同一件事有三个作者

「模型能做什么」现在由三处分别表述：

| 处 | 文件 | 它认为自己是 |
|---|---|---|
| 工具实现 | `src/mcp-snowluma-safe.js` 的 `OPS` / `TOOL_GROUPS` | 真正的工具面 |
| 提示词投影 | `src/tools/actions.mjs` 的 `ACTIONS` | 提示词里的那一节 |
| 能力位 | `profiles/platforms/<id>/tools.yml` | 这个平台有哪些能力 |

三者没有共同作者，任何两处都可能漂移。补一个检查脚本只能提高「发现漂移」的概率，不能消除漂移——因为漂移的可能性来自「有两处」。

### 1.2 一部分字是重复计费

工具 schema 已经带着 op 目录：`registerToolGroups()` 把 `op` 的 `z.enum` description 写成 `· send（发文本/媒体/引用/@）— …`，组的 description 还列出「本平台支持 / 不支持」。模型每轮都收到这份 schema。

提示词里那 8 行又把同样的 op 名念了一遍。实测当前 `<actions>` 整节 **1075 字**，其中从「本回合可用的动作：」到最后一行 **820 字**。这 820 字里，组名与一句话用途是 schema 给不了的，但 op 名列表是重复的。

### 1.3 兜底组必然产生语义错位

当前 `act` 组的实际渲染（黄金夹具原文）：

```
act：拍一拍（群聊要 targetUserId） · send_poke / list_stickers / get_sticker_image / collect_sticker / sticker_note / send_sticker
```

摘要说的是「拍一拍」，后面却挂着 6 个表情操作。原因不是文案写错，是 `act` 被设计成「消息之外的动作」这个兜底容器，而兜底容器的摘要只能描述它最早的那个成员。`actionSummary` 取的是过滤后的第一个 op 的 summary（`primary.summary ?? action.summary`），于是整行的摘要被第一个 op 绑死。

表情包收发的工具其实一直都在，只是藏在一个读起来像「拍一拍」的行里。

### 1.4 能力位有两套相反的语义

同一个「flag 没在 `tools.yml` 里声明」：

- 工具注册（`src/mcp-snowluma-safe.js` 的 `opEnabled`）：`!item.flag || cfg.tools?.[item.flag] !== false` → **未声明 = 注册**
- 提示词裁剪（`src/tools/actions.mjs` 的 `allows`）：`flags[flag] === true` → **未声明 = 不列**

于是新增一个动作、忘了写 flag 时：工具出现在模型面前，提示词却不提它。两边对「这个平台有没有这个能力」的判断不一致。

现在统一为 fail-closed：工具注册也改成 `cfg.tools?.[item.flag] === true`，与 `allows` 一口径——平台没在 `tools.yml` 里声明这个能力，就不注册该 op。启动时 `auditCapabilities()` 会把每个被跳过的 op 与缺失的 flag 打到 stderr，配置文件写漏不再静默。

## 2. 目标与非目标

**目标**

1. 新增一个动作只改一处；不存在「第二处忘了改」。
2. 提示词里的动作清单不再重复工具 schema 已有的信息，字数按对端能力可调。
3. 平台特有的动作（拍一拍、表情包）有自己的组与摘要，不再塞进兜底组；核心代码里不出现任何具体平台的词。
4. 能力位只有一种语义，且缺失时在加载期报错，而不是静默消失。

**非目标**

- 不把参数、返回值、示例写进提示词——那些属于 schema。
- 不做「提示词自动生成器」：一句话用途仍然要人写，那是唯一不可替代的部分。
- 不为旧写法留兼容层。切换是一次性的。

## 3. 模型

### 3.1 动作（Action）

一个动作是模型能做的一件事，声明如下（形状沿用现在的 `ACTIONS`，把 `OPS` 的 `shape` / `run` 并进来）：

```js
{
  key: 'say',                    // 组名，也是 MCP 工具名
  order: 120,
  summary: '把要说的话发给会话：分条文本、引用、@、媒体',   // 提示词里那一行
  requires: ['say'],             // 组级能力位
  listed: true,                  // 是否出现在提示词；内部动作用 false
  ops: [
    {
      op: 'send',
      label: '发文本/媒体/引用/@',
      description: '每条 messages 单独发；点名带 mention，媒体带 media',
      requires: ['say'],
      shape: { messages: … },
      run: sendRun,
    },
  ],
}
```

约定：

- `summary` 是**给模型的判断依据**（什么时候用），不是功能罗列；
- `label` / `description` 是**给工具 schema 的**，不进提示词；
- `shape` 是 zod 形状，只有工具视图读；
- `run` 是实现，只有工具视图调。

### 3.2 组：核心组与平台组

组分两类，区别只有一个：谁声明它。

| | 核心组 | 平台组 |
|---|---|---|
| 谁声明 | `src/tools/groups/` 下的核心模块 | 平台适配器（`src/user-side/adapters/<平台>/…`） |
| 内容 | 与平台无关的事：消息快照、说话、收尾、成员、记忆、黑话、管理端 | 只有这个平台有的动作：拍一拍、表情包 |
| 注册 | 启动时由内核登记 | 适配器加载行为时登记 |
| 例子 | `inbox_snapshot` `say` `turn_finish` `get_member` `memory` `slang` `admin` | `poke` `sticker` |

核心组里**不出现任何平台名、平台动作名**。判断标准很硬：把 QQ 换成任何别的平台，核心组的文案一个字都不用改。

平台组通过同一个注册函数进入同一张表：

```js
ctx.actions.registerGroup({
  key: 'sticker',
  order: 200,
  summary: '表情包：看收藏、发表情、把看到的表情收进收藏、记一句含义',
  requires: ['listStickers'],
  ops: [ … ],
});
```

组名匹配 `/^[a-z][a-z0-9_]{1,31}$/`，不得与已有组重名；重复即加载失败（不是覆盖）。

### 3.3 能力位

**声明即事实**：`tools.yml` 里写了的 flag 就是「这个平台有」，没写的就是「没有」。两处判断统一为 `flags[flag] === true`。

加载期契约（运行期检查，不写成测试）：

- 组或 op 的 `requires` 必须全部已在当前平台的 `tools.yml` 中声明，否则该部分不注册并报错：

  ```
  动作 say.send_voice 需要能力位 sendVoice，但平台 qq 的 tools.yml 未声明它——已跳过该 op
  ```

- 组内 op 全部被裁掉时整组不出现；
- `defaultOff: true` 的 flag 仍默认关闭，语义不变。

这样「加了动作但没配能力位」的后果从「静默消失」变成「启动日志里有一条明确的错」，而且工具与提示词同时消失，不会一半一半。

### 3.4 合并与顺序

- 组按 `order` 排序，同值按 `key` 字典序；
- 提示词与工具视图共用同一份排序结果；
- `listed === false` 的组只进工具视图，不进提示词（给只由系统调用的动作）。

## 4. 三个视图

### 4.1 工具视图

`registerToolGroups()` 改为遍历同一份声明：

- 每个组一个 MCP 工具，工具名 = `key`；
- `op` 参数 = `z.enum(ops.map(op))`，description 由 `ops[].label` 与 `ops[].description` 拼；
- 组 description = `summary` + 「本平台支持 / 不支持」清单（沿用 `describeToolGroups` 的逻辑，输入改为声明而不是 `tools.yml`）；
- handler 按 `op` 找 `ops[].run`。

`OPS` 表删除，工具的 schema 与实现在声明里。

### 4.2 提示词视图

`core-actions` 块渲染三档粒度之一，档位由「本会话对端是否拿得到这份工具面」决定：

| 档位 | 内容 | 用途 |
|---|---|---|
| `full` | 组名 + 一句话 + op 名列表（单 op 组不列 op） | 对端拿不到工具面（纯文本转发的会话） |
| `groups` | 组名 + 一句话 | 对端挂了本 MCP 工具面（默认） |
| `names` | 只列组名 + 一句指引 | 工具面完整且希望极致省字时 |

选择依据不是平台名，而是**能力事实**：执行体是否加载了本连接层的 MCP 服务。这个事实在 `agentRuntime` 的声明里已经存在，提示词按它取档；配置项可以显式覆盖。

`groups` 与 `names` 档都保留尾句「op 与参数见工具 schema」——这句话解释了为什么清单里没有 op，避免模型以为只有这些。

### 4.3 控制台视图

控制台「动作」页（`public/console/pages/actions/`）读 `GET /api/actions`，按组列出：来源（核心 / 平台）、能力位与缺哪个 flag、是否进提示词、当前档位下占的字数、组内每个 op 是否被裁。数据由 `describeActions({ flags }, actionGroupsOf(platformId), mode)` 生成，与提示词里的清单、MCP 工具面同源，页面不维护第二份动作表。

这一页只读：能力位是平台声明（`profiles/platforms/<id>/tools.yml`）里的开关，控制台不改写平台文件；要关一组就改那份文件再重载。被裁掉的组也照样列出并标出缺的 flag——「声明了却没出现」不该只能翻日志。


## 5. 提示词对比

「改前」为黄金夹具的真实渲染（`default.atMention` 的 `<actions>` 节）。

### 5.1 改前（实测 1075 字，其中动作清单 820 字）

```
本回合可用的动作：
inbox_snapshot：读 since 之后的入站事件与已读水位 · snapshot / wait
say：发文本/媒体/引用/@，返回发送句柄
turn_finish：交代去向（说了/不说/稍后说）
get_member：最近活跃成员 · get_active_members / get_person / note_person
act：拍一拍（群聊要 targetUserId） · send_poke / list_stickers / get_sticker_image / collect_sticker / sticker_note / send_sticker
memory：按一句话检索长期记忆 · memory_recall / memory_note / memory_append / memory_query / memory_remove / memory_clear
slang：查已确认的黑话 · slang_query / slang_submit
admin：读当前规则正文 · get_prompt / report_feedback / get_self_image / cross_group_query / schedule_create / schedule_list / schedule_update / schedule_delete

参数以工具的 schema 为准，不要靠记忆猜。
```

问题在这一节里能直接看到：`say` 只说「发文本/媒体/引用/@」，没说这是**说话的唯一出口**；`memory` 的摘要写的是它第一个 op；`act` 的摘要与它的 op 列表对不上。

### 5.2 改后 `full`（对端拿不到工具面时）

```
本回合可用的动作：
inbox_snapshot：读本回合的消息快照，也可以在回合里等一会儿 · snapshot / wait
say：把要说的话发给会话：分条文本、引用、@、媒体
turn_finish：给本回合一个终态，并声明读到哪一条
get_member：查看群成员活跃度与群友档案 · get_active_members / get_person / note_person
poke：拍一拍对方（群聊要 targetUserId）
sticker：表情包：看收藏、发表情、把看到的表情收进收藏、记一句含义 · list / image / collect / note / remark / send
memory：本机轻量记忆：写入、查询、召回、删除 · recall / note / append / query / remove / clear
slang：查群黑话，或提交新候选 · query / submit
admin：管理端动作：读规则正文、反馈、跨群、定时任务 · get_prompt / report_feedback / get_self_image / cross_group_query / schedule_create / schedule_list / schedule_update / schedule_delete

参数以工具的 schema 为准，不要靠记忆猜。
```

### 5.3 改后 `groups`（默认）

```
本回合可用的动作：
inbox_snapshot：读本回合的消息快照，也可以在回合里等一会儿
say：把要说的话发给会话：分条文本、引用、@、媒体
turn_finish：给本回合一个终态，并声明读到哪一条
get_member：查看群成员活跃度与群友档案
poke：拍一拍对方（群聊要 targetUserId）
sticker：表情包：看收藏、发表情、把看到的表情收进收藏、记一句含义
memory：本机轻量记忆：写入、查询、召回、删除
slang：查群黑话，或提交新候选
admin：管理端动作：读规则正文、反馈、跨群、定时任务

op 与参数见工具 schema；同一个工具里用 op 选具体动作。
```

### 5.4 改后 `names`

```
本回合可用的动作：inbox_snapshot / say / turn_finish / get_member / poke / sticker / memory / slang / admin
op 与参数见工具 schema。
```

### 5.5 字数账

| 档位 | 动作清单 | 相对改前 820 字 |
|---|---|---|
| 改前 | 820 字 | — |
| `full` | 约 860 字 | +40（拆出 `poke` 一行，op 名缩短） |
| `groups` | 约 300 字 | **-520 字** |
| `names` | 约 110 字 | **-710 字** |

`groups` 档每轮省 520 字（粗算 300–500 token，视分词）。唤醒越频繁收益越大；对端拿不到工具面时退回 `full`，不牺牲可用性。

## 6. 表情包与拍一拍：两个平台组

### 6.1 声明形态

QQ 适配器在 `src/user-side/adapters/qq/action-groups.mjs` 里声明两个组。`op` 名沿用平台自己的叫法，与 MCP 的 `op` 枚举是同一串。声明里每个 op 一次写全：提示词摘要、工具目录文案、参数表、怎么调、结果怎么呈现、失败前缀。

```js
export const actionGroups = [
  {
    key: 'poke', label: '拍一拍', order: 200,
    summary: '戳一下、提醒、回应别人的拍一拍。',
    requires: ['sendPoke'],
    ops: [
      {
        op: 'send_poke',
        label: '拍一拍',
        summary: '拍一拍（群聊要 targetUserId）',
        requires: ['sendPoke'],
        description: '发送 QQ 拍一拍（群聊/私聊）…别频繁，真人不会一直戳人。',
        params: [
          { name: 'key', type: 'key', required: true },
          { name: 'token', type: 'token', required: true },
          { name: 'targetUserId', type: 'string|number', required: false, describe: '要拍的群友 QQ 号（群聊必填；私聊可选，默认拍当前私聊对象）' },
        ],
        call: (args) => ({
          path: '/api/socialV2/send-poke',
          body: { key: args.key, targetUserId: args.targetUserId != null ? String(args.targetUserId) : '' },
        }),
        failure: '拍一拍失败',
      },
    ],
  },
  {
    key: 'sticker', label: '表情包', order: 210,
    summary: '表情包：看收藏、看图像、收藏、加备注、发出去。',
    requires: ['listStickers'],
    ops: [
      { op: 'list_stickers',      label: '查看收藏',   summary: '看收藏的表情，可按备注/说明/别名搜', requires: ['listStickers'],      params: [...], call: (args) => stickerCall('list_stickers', {...}, args.key, args.token) },
      { op: 'get_sticker_image',  label: '查看表情图', summary: '把某个表情的图直接看一眼',            requires: ['getStickerImage'],   params: [...], call: (args) => stickerCall('get_sticker_image', {...}, args.key, args.token, 180000), render: (data) => ({ content: [/* 文本 + 图片 */] }) },
      { op: 'collect_sticker',    label: '收藏表情',   summary: '把刚看到的表情收进收藏，可顺手记含义', requires: ['collectSticker'],    params: [...], call: (args) => stickerCall('collect_sticker', {...}, args.key, args.token) },
      { op: 'sticker_note',       label: '记表情含义', summary: '记一句这张表情什么意思',              requires: ['stickerNote'],       params: [...], call: (args) => stickerCall('sticker_note', {...}, args.key, args.token) },
      { op: 'set_sticker_remark', label: '设置备注',   summary: '改账号侧的备注',                      requires: ['setStickerRemark'],  params: [...], call: (args) => stickerCall('set_sticker_remark', {...}, args.key, args.token) },
      { op: 'send_sticker',       label: '发表情',     summary: '按 id 或按一句想表达的意思发出去',     requires: ['sendSticker'],       params: [...], call: (args) => stickerCall('send_sticker', {...}, args.key, args.token), render: (data) => (data?.miss === true ? { content: [{ type: 'text', text: data.text }] } : null) },
    ],
  },
];
```

组级 `requires` 取「整组存在的最小条件」；组内每个 op 各自再声明，裁剪仍按 op 生效——某一项能力没有时，只是那一行 op 消失，组还在。

四个字段各管一段，缺一个都在加载期报错：

| 字段 | 作用 | 谁读 |
|---|---|---|
| `params` | 纯数据的参数表（`type` 只有 `string` / `number` / `boolean` / `string|number` / `string[]`，外加 `key`、`token` 两个哨兵） | MCP 建 zod 形状与 `required` |
| `call(args)` | 返回 `{ path, body, timeoutMs? }`，说明这个 op 打到哪个端点、带什么体 | MCP 发请求 |
| `render(data, args)` | 个别 op 需要把结果翻成工具内容（看图要回图片、发图未命中要把候选原样回给模型），返回 `null` 表示交给默认序列化 | MCP 呈现结果 |
| `failure` | 失败文案前缀 | MCP 拼错误 |

没有 `dispatch`：`call` 已经写明请求打到哪，再声明一次「由谁执行」就是第二份真相。

`/api/socialV2/act` 的体里必须同时有 `key`、`token`、`group`、`op`：入口用 `key` 定位会话、用 `token` 校验 agent，缺一个就是 400。`stickerCall(op, args, key, token, timeoutMs?)` 的中间两个参数就是这两个，不能只把 `group`/`op` 拼进去。

文案分工：`description` 只说「什么时候用、为什么、有什么行为约束」，不重复字段细节；字段是什么、取值范围、默认值、从哪取，只写在 `params[].describe`。这两处各说一遍，模型看到的是两段近义文字，改一处忘一处就会出现自相矛盾的说明。

组级 `summary` 又比 `description` 更短，只用于提示词里的动作清单（`key：summary`），不要往里塞用法。

### 6.2 提示词里长什么样

`groups` 档下就是两行：

```
poke：戳一下、提醒、回应别人的拍一拍。
sticker：表情包：看收藏、看图像、收藏、加备注、发出去。
```

模型从工具 schema 的 `op` 枚举里看到 `send_poke` 与 `list_stickers / get_sticker_image / collect_sticker / sticker_note / set_sticker_remark / send_sticker` 及各自说明。收（`get_sticker_image` / `collect_sticker` / `sticker_note` / `set_sticker_remark`）与发（`list_stickers` / `send_sticker`）在同一条摘要里都说了，这就是「收发都在可用动作里」的落点。

### 6.3 为什么不由核心内置

`sticker` 与 `poke` 都是 QQ 的概念。核心内置它们，换一个没有「拍一拍」的平台时，核心要么说谎（提示词里有、平台没有），要么在核心代码里写平台判断——两种都会让核心不再中立。

现在它们由适配器声明：平台不声明就没有，声明了核心只管排序与裁剪。核心侧新增的任何组都要能通过一条检查：**把平台换成任意一个别的平台目录，核心代码零改动**。

## 7. 删除清单（一次切换，不留存量）

切换完成后，下面这些概念与符号不再存在：

| 概念 / 符号 | 位置 | 处置 |
|---|---|---|
| `act` 兜底组 | `src/tools/actions.mjs`、提示词、文档 | 删除；拍一拍与表情各自成组 |
| `OPS` / `TOOL_GROUPS` 两张表 | `src/mcp-snowluma-safe.js`、`src/tools/catalog.mjs` | 删除；由声明生成 |
| `ACTIONS` 手写的 `params` / `returns` | `src/tools/actions.mjs` | 由 `ops[].shape` 取代 |
| `opEnabled` 的「未声明即启用」 | `src/mcp-snowluma-safe.js` | 删除；统一 `=== true` |
| `stickerActOps()` / `actOps` 通道 | `src/user-side/behavior.mjs`、平台适配器 | 删除；并入 `actionGroups` |
| `actOpsOf()` | `src/tools/actions.mjs` | 删除；能力位裁剪统一在一处 |
| 「act op」这个概念 | 代码、文档、测试 | 删除；用「平台组的 op」 |

旧内容不做别名、不做转发、不做「已废弃」注释。

## 8. 任务

| 编号 | 任务 | 依赖 | 完成判据 |
|---|---|---|---|
| T01 | 抽 `src/tools/impl/*`：把 `OPS` 的 `shape` / `run` 按组搬进独立文件 | — | 纯搬运，工具面行为不变，全量测试绿 |
| T02 | `ACTIONS` 的 op 项增 `label` / `description` / `shape` / `run`，删 `params` / `returns` | T01 | 声明自足，无遗留字段 |
| T03 | 组注册表：核心组 + 平台组，重名即失败 | T02 | 重复注册返回错误码，单测覆盖 |
| T04 | 工具视图改为遍历声明生成 | T02 | `scripts/test-mcp-act-ops.mjs` 改为比对「声明 vs 实际注册」，两侧一致 |
| T05 | 能力位统一 `=== true` + 加载期校验 | T03 | 手工删一个 flag，启动日志出现明确报错，该 op 两处同时消失 |
| T06 | 提示词视图三档粒度 + 按执行体取档 | T04 | 三档各有一份快照断言，字数符合 §5.5 |
| T07 | QQ 适配器声明 `poke` / `sticker`，删除 `stickerActOps` | T03 | 提示词出现两行；工具面出现 `poke` / `sticker`；`act` 消失 |
| T08 | 删除 `act`、`OPS`、`TOOL_GROUPS`、`opEnabled` 旧语义、`actOpsOf` | T04 T05 T07 | 全仓搜不到这些符号 |
| T09 | 控制台动作页（独立一批） | T06 | 列出组、来源、字数、开关；开关即时生效 |
| T10 | 文档同批：`PLUGIN_KERNEL.md`、`PLATFORM_PAGES_SPEC.md`、`PROMPT_BUDGET.md`、`README.md` 索引 | 各批 | 文档里不再出现 §7 的符号 |
| T11 | 门禁：核心中立（`src/tools` 不含平台词）、声明与注册一致 | T08 | 两条检查进 `verify-adaptation --layer repo` |
| T12 | 黄金夹具重建 + 三档快照 | T06 | `test-prompt-golden` 绿，三档字数与文档一致 |

执行顺序：T01 → T02 → T03 →（T04、T05 并行）→ T06 → T07 → T08 → T09 → T10 → T11 → T12。T01–T08 属于同一次切换，中间不留可运行的半成品；每批单独提交，回退靠 `git revert`。

## 9. 代价与风险

- **这是一次跨文件重构**，不是加字段：`src/mcp-snowluma-safe.js`（1206 行，注册与实现混在一起）会被拆开，`src/tools/actions.mjs` 从「提示词投影」变成「唯一声明」。工作量集中在 T01–T04，约七成。
- **能力位改成 fail-closed 会立刻暴露存量问题**：如果现在有动作声明了 `tools.yml` 里没有的 flag，改完启动就会报错。T05 之前必须先做一次只读核对，把差异列出来，决定补声明还是删动作。这一步不做，改动会当场失败。
- **`groups` 档把 op 名从提示词里移走**：模型只能从 schema 得知 op。若某个执行体会截断工具描述，低频 op 可能不被发现。缓解：`groups` 档保留尾句指引；控制台可预览三档字数。
- **拆组会改工具名**（`act` 消失，`poke` / `sticker` 出现）：仓库内没有持久化引用，但用户自己的 agent 配置可能写了 `act`，需要在发布说明里点明。
- **收益依赖使用频率**：每轮省 520 字，唤醒越频繁越明显；对端拿不到工具面时退回 `full`，收益为零但不会更差。

## 10. 验收

1. 新增一个动作只改一处声明，工具与提示词同时出现。
2. 删掉 `tools.yml` 的一个 flag，对应 op 在工具与提示词里同时消失，启动日志有一条明确报错。
3. `groups` 档的提示词里不再出现与工具 schema 重复的 op 列表。
4. QQ 的提示词里 `poke` 与 `sticker` 各自成行，摘要与 op 一致；`act` 不再出现。
5. 核心代码里搜不到任何平台名与平台动作名（`scripts/test-neutral-platform.mjs` 覆盖面扩到 `src/tools/`）。
6. 三档粒度的字数与 §5.5 一致，`full` 档仍能让无工具面的对端知道全部 op。
7. 全量测试与仓库门禁全绿，黄金夹具已重建。

## 11. 与既有文档的关系

- 本文件接管「动作注册表」在 `PLUGIN_KERNEL.md` §5.4 与 `PLATFORM_PAGES_SPEC.md` 里的描述；实施完成后，那两处只保留指向本文件的链接与对外契约（哪些组归核心、平台怎么声明）。
- 提示词侧的装配规则以 [PROMPT_STRUCTURE.md](PROMPT_STRUCTURE.md) 为准；本文件只决定 `<actions>` 这一节的内容与粒度。
- 实施完成后，本文档作为决策记录保留；正式规范里不再出现 §7 的旧符号。

## 12. 实施记录（2026-11-30）

本轮只做「先让平台动作能被声明，并让三个视图都从声明长出来」，没有一次把 §7 的删除清单全部走完。已经落地的部分：

| 落地项 | 位置 |
|---|---|
| 平台动作组注册表（核心中立，op 声明携带参数与调用） | `src/user-side/action-groups.mjs` |
| QQ 的两个组声明 | `src/user-side/adapters/qq/action-groups.mjs` |
| MCP 按组注册工具（核心组与平台组共用 `registerGroupTool`，不再有实现表） | `src/mcp-snowluma-safe.js` |
| 能力位 fail-closed：`tools.yml` 没声明的 flag 一律视为「没有」，工具与提示词同时消失 | `src/mcp-snowluma-safe.js` 的 `opEnabled` 与 `src/tools/actions.mjs` 的 `allows` |
| 加载期体检：声明了 `requires` 却没配能力位的动作逐条报到 stderr | `src/tools/actions.mjs` 的 `capabilityIssues`、`src/mcp-snowluma-safe.js` 的 `auditCapabilities` |
| 动作入口收 `group`、按声明校验 op 与能力位 | `src/bridge.js` 的 `POST /api/socialV2/act` |
| 提示词动作清单由组生成、`cap.reactions` 改看 `poke` 组 | `src/tools/actions.mjs`、`src/bridge.js` |
| 三档粒度：`<actions mode="full|groups|names">`，档位由对端工具面决定 | `src/tools/actions.mjs`、`src/runtime/prompt-assembly.mjs`、`src/bridge.js` |
| 控制台工具面/会话工具卡含平台组 | `src/tools/catalog.mjs`、`src/session/tools.mjs` |
| 控制台「动作」页：`GET /api/actions` + 只读表格（来源 / 能力位 / 缺哪个 flag / 进提示词 / 档位字数 / 每个 op 是否被裁） | `src/tools/actions.mjs` 的 `describeActions`、`src/bridge.js`、`public/console/pages/actions/` |

与上文设计稿不一致、以本表为准的四点：

1. **op 名不缩写**：`send_poke`、`list_stickers`、`send_sticker`……沿用平台原名。§6 已按此订正。缩短只会让声明、声明里的 `call`、桥接分派同时改一遍，没有收益。
2. **`dispatch` 已删除**：`call` 写明请求打到哪个端点，再声明一次「由谁执行」就是第二份真相。平台声明了就出现在工具面，没有第二道开关。
3. **三档粒度的第三档叫 `names`，不叫 `off`**：`off` 等于「整节不出现」，而 `names` 仍有诊断价值——模型知道有哪些工具名，只是不知道 op 与参数，它会去读工具 schema。判定依据不是平台名，而是 `profiles/agent-platforms/<id>/agent-platform.yml` 的 `toolSurface`（`mcp` = 对端加载了本服务的工具面），配置 `socialV2.actions.mode` 可显式覆盖。
4. **动作页只读，不提供「关掉一组」的开关**：能力位是平台声明（`tools.yml`）里的开关，控制台代写平台文件会造出第二个写入方；页面负责把「哪组被裁、缺哪个 flag」摆出来，改还是改文件。§4.3 已按此订正。

三档的落地细节：

- 档位写进标签属性：`<actions mode="groups">`。属性只表达状态，档位不参与校验，也不是契约字段。
- `groups` 档一行一组，`names` 档一行列出组名，`full` 档保留 op 名；三档都保留一句「op 在哪看」，尾句随档变化（`act.hint`）。
- 属性由块渲染结果带出（`render` 返回 `{ text, attrs }`），装配器按 `TAG_ATTR_VALUES` 白名单渲染，别的类别写了 `mode` 也不会出现。

实测（黄金夹具 `default.atMention`）：动作清单从 820 字降到 **214 字**，`<actions>` 整节从 1075 字降到 **693 字**，唤醒提示词全文从 3325 字降到 **2943 字**。

本轮验证：全量测试 1238 项 / 1231 通过 / 0 失败 / 7 跳过（跳过项都是缺外部环境；默认并发下 `test-audit.mjs` 与 `test-control-center.mjs` 偶有重进程抖动，单跑均绿，`--test-concurrency=4` 下全绿），`node scripts/verify-adaptation.mjs --layer repo` 116 通过 / 0 失败，黄金夹具已按新动作清单重建；动作页另有 5 条单测（`scripts/test-actions-page.mjs`）。

后续（按依赖排序）：①控制台改能力位仍要手改 `tools.yml`，若要做成可编辑，写入方必须只有平台声明这一处（页面走平台的保存接口，而不是自己拼文件）；②`requires` 与 `tools.yml` 的 flag 名仍是两处手写，可让平台保存接口顺带校验声明里用到的 flag 都存在。
