# 提示词结构契约

[投递设计与隔离验证](../design/WAKE_PROMPT_AND_RULE_REFRESH.md) · [体量与回执](PROMPT_BUDGET.md) · [人格来源](PERSONA_PROVIDER.md)

## 1. 范围与术语

- **节点**（node）：提示词结构的唯一单位。注册、排序、启停、折叠、记账、控制台、台账全部按节点 `id`。
- **树**（tree）：一个根、固定顶层位次、最多三层。节点不是「块 + 标签 + 资产节」三种东西。
- **来源**（source）：`core` / `platform:<id>` / `plugin:<id>` / `preset`。只影响归属与展示，不改变拼装顺序。
- **投影**（projection）：一次装配展开的节点集合，由 `profiles`、`reasons`、`enabled` 与平台命名空间决定。
- **节**（section）：正文里是否包一层 `<tag>`。由 `section` 字段及三条规则决定，不由来源决定。

## 2. 节点模型

| 字段 | 必填 | 语义 |
| --- | --- | --- |
| `id` | 是 | 小写字母/数字/`.``-`，投影内唯一；子节点以父 `id` 为前缀。 |
| `parent` | 否 | `null` 为顶层；子节点必须同 owner；插件可挂核心锚点（append）。 |
| `order` | 否 | 同一父节点内排序，默认 100（插件子节点默认 1000）；顶层忽略。 |
| `section` | 否 | `null` 自动：顶层恒节、有子节点恒节、叶子默认内联；`true/false` 显式。 |
| `source` | 是 | 来源；由注册时 owner 推导，不接受伪造。 |
| `label` | 是 | 控制台显示名。 |
| `prepare` | 否 | `({ sessionKey, reason, trigger, role?, budgetMs, signal, report }) => any`；各档案在投递前并发取数，共用一个总预算；结果进 `ctx.prepared[id]`，超预算或抛错按本轮无数据。 |
| `render` | 否 | `(ctx) => string \| {text, attrs?}`；`preset`/`pull` 可省略。 |
| `deliver` | 否 | `custom` 时返回 `'full' \| 'ref' \| 'omit'`；非 `custom` 出现即报错。 |
| `afterDeliver` | 否 | `custom` 投递成功后提交状态；非 `custom` 出现即报错。 |
| `when` | 否 | `{ profiles?: Profile[], reasons?: string[] }`；缺省全档。 |
| `delivery` | 否 | `channel` 为 `context`、`tool`、`system` 或 `preset`，`mode` 为 `inject` 或 `pull`，`fold` 为 `auto`、`full` 或 `custom`。声明通道不授予系统权限。 |
| `required` | 否 | 契约保留节点；注册时校验。 |

节点注册只认上表字段；表外的键出现即注册失败。

### 取数阶段的 `trigger`

`trigger` 是「叫起这一轮的入站事实」的投影，字段与 `message.received` 的 `data` 同源；整个对象（含 `author`、`media` 里的元素）冻结：

| 字段 | 语义 |
| --- | --- |
| `kind` | `message`（消息）或 `reaction`（拍一拍） |
| `seq` | 记入会话流水后的序号，同一会话内递增 |
| `messageId` | 平台消息 id；没有 id 的来源为 `null` |
| `occurredAt` | 平台时间（ISO）；缺失为 `null` |
| `author` | `{ id, name }` |
| `text` | 平台归一后的正文（@ 等标记保留在正文里） |
| `directed` | 是否直接找来：私聊 / @ / 引用自己 / 关键词 |
| `quoteTargetIsSelf` | 引用的那条是不是自己 |
| `media` | `[{ kind, summary? }]`：只给类型与摘要，不给地址 |
| `forwardCount` | 合并转发的条数（有才出现） |
| `backfill` | `true` 表示补收的历史消息（有才出现） |

- 时钟类唤醒（`timeout`、`idle`、`followup` 等档位为 `clock` 的原因）没有触发消息，给 `null`；不拿上一条旧消息顶替。
- 一条入站只交给一次唤醒：消息驱动的唤醒取走后即清空，期间没有新消息的下一枪是 `null`；通常取最近一条。直接来信合批期间若另一人插话，优先保留直接触发者，其他消息仍在快照中。

## 3. 树、位次与所有权

顶层位次固定为：

```text
notice → identity → persona → safety → mechanics → style → situation
→ people → snapshot → [插件区] → resources → actions
```

- 顶层顺序由锚点序列决定；`order` 只在同一父节点内生效。插件不分配顶层数字，统一进 `snapshot` 与 `resources` 之间的插件区，按 `pluginId` 排序；`after` 只能指向锚点或另一插件，未解析回落插件区并告警。
- 核心注册 `persona`、`mechanics`、`style` 三个独立节点。平台声明机制和行为原文。插件顶层进插件区，挂接在宿主节点下时保留自身来源和投递约束。
- 跨来源只能「并列」或「挂到锚点」，没有插进其他来源子树的语义。
- `tag` 由路径决定：顶层节点 = `id`；子节点取祖先中 `section:true` 的最后一个；同层同名同 owner 才合并。节点 `id` 投影内唯一，跨来源重复直接报错。
- 约束：深度 ≤ 3；`parent` 必须存在且同 owner（合法挂载除外）；成环/超深/重复 `id`/重复顶层 `tag` 由建树报错。
- 当前核心节点均可按配置启停。`safety`（能力边界）和 `actions`（动作）默认开启，可独立关闭。开关只决定提示词正文，实际工具权限、会话令牌、操作授权和回执仍由执行链路核验。
- 动作下的 `actions.turn`（回合）、`actions.list`（动作清单）和 `actions.outbox`（待发）各有开关。关闭动作组会暂停全部子项，重新开启后恢复各自设置。子项均无正文时省略整个 `<actions>` 节。

## 4. 回合与过滤

- `profiles`：`wake`（唤醒）、`context`（上下文前导）、`continuity`（续接）。一个节点可声明多个。
- `reasons`：只在 `reasons` 命中时出现；与 `profiles` 是「且」。
- 未知 `profile` 回落 `wake`（控制台预览同规则）；生产侧不传未知档位。
- `delivery.mode='pull'` 的节点不直接渲染，由目录取用；`section:'preset'` 的节点只作占位/开关，不进正文。

## 5. 装配

`buildPromptTree` 选取本次档案的节点，取数后调用 `assemblePrompt({ tree, history, config, key, sessionId, ctx, fold, bootstrap, forceFull })`。装配器按树序渲染，计算投递计划并包装标签。返回 `text`、`system`、`report` 和 `commit()`，其中 `report.nodes` 是本轮明细。宿主受理成功才提交，预览不调用 `commit()`。

正文分隔由装配器统一补 `\n\n`；节点不拼空行。空节点整段消失，不留空行。没有节点级长度上限、没有总量裁剪、没有按排序丢弃节点。

## 6. 投递与折叠

[核心目录](../../src/runtime/prompt-core-nodes.mjs)定义节点和系统段的候选范围。[投递计划](../../src/runtime/prompt-delivery.mjs)与[装配器](../../src/runtime/prompt-assemble.mjs)一次生成消息、系统快照和报告。节点自身与子项分别决定位置，父节折叠不吞掉子项。子项不随父节提升到系统层。

- 普通唤醒选择 `wake` 和 `context`。独立续谈选择 `continuity`，同时重新判断三项核心正文。回合内追加只选声明了 `continuity` 的节点，不推进独立投递次数。
- 只对非直通、绑定有效、支持请求隔离的执行体考虑系统段。候选为 `mechanics`、`style` 和 `persona`。逐项检查开关、可见性、来源、权限与正文。会话覆盖的行为文本和未经确认的人格修订使用消息。执行体接口见[预设与权限](PERMISSION_PRESET_MODEL.md#请求级系统正文)。
- 插件与可复用的动态内容在增量回合按执行会话、角色修订、权限、渲染器和正文去重。相同内容记为 `unchanged`。自定义投递由 `deliver` 返回 `full/ref/omit`，成功后只执行一次 `afterDeliver`。
- 平台消息规则按原文指纹判断。首次、内容变化、恢复和到期时给全文。普通唤醒未变化时给短引用，独立续谈未变化时省略。已提供全文后，每次受理的独立投递推进窗口，满 `refreshWakes` 后下一次刷新。12 小时或单步输入较基准增长至少 12,000 token 也会触发刷新。关闭自动折叠只强制普通唤醒给全文。
- 人格消息在首发、变化和恢复时带统一前言与有效正文。此后第 5、10、15 次只发前言，第 20 次或单步输入增长至少 12,000 token 时发整卡，并一同刷新启用的平台消息规则。平台节点单独到期不会触发发卡。人格在系统层时省略消息里的角色行与周期提醒。
- 会话重建、确认压缩后重新核实规则。系统版本不能作为消息已读指纹。预览、拒绝受理、在途追加、迟到的旧修订回执均不能刷新当前人格。节点结果与用量定义见[体量契约](PROMPT_BUDGET.md)。

## 7. 全局配置

```json
"prompt": {
  "totalWarn": 20000,
  "autoFold": true,
  "refreshWakes": 30,
  "personaInjectChars": 8000,
  "nodes": {
    "persona": { "enabled": true },
    "resources.stickers": { "enabled": true }
  }
}
```

| 键 | 范围 | 默认 | 语义 |
| --- | --- | --- | --- |
| `totalWarn` | 1000–100000 | 20000 | 装配后总量只告警，不裁剪。 |
| `autoFold` | boolean | true | 自动折叠总开关。 |
| `refreshWakes` | 1–10000 | 30 | 距上次全文的独立投递次数。 |
| `personaInjectChars` | 1000–20000 | 8000 | 两种投递位置共用的人格正文上限。 |
| `nodes.<id>.enabled` | boolean | true | 仅可修改可切换节点的启用状态。 |

平台资产由 `platform.yml` 的 `prompt.assets` 声明，不在 `config` 重复；`mechanics`/`style` 作为平台顶层节点，只写 `enabled`。

## 8. 插件 API 4

- `plugin.json` `apiVersion: 4`；`prompt.blocks` 只允许 `{ id, label, when }`。
- `ctx.prompt.register(definition)` 注册节点；清单声明与运行时注册按 id 完全一致，少注册/多注册都报错。
- 节点可取数也可以只渲染：声明了 `prepare` 的节点，`render` 只读 `ctx.prepared[id]`（同步纯函数），取数在每次投递前由宿主并发完成，总预算为 `plugins.limits.prepareBudgetMs`。`trigger` 的字段见 §2；`signal` 在会话被重置或退役时取消。
- `owner` 由宿主机按插件 id 填 `plugin:<id>`；插件不能伪造 `source`。
- 冲突（重复 `id`、顶层 `tag`、非法 `parent`）只让该插件整棵子树不加载，核心与其他插件不受影响；核心冲突启动失败。
- 需要调整别人的内容，只能在自己的子树里注册，或挂锚点 append。

## 9. 控制面

```text
GET   /api/prompt/tree?profile=wake    → { profile, totalWarn, autoFold, refreshWakes, personaInjectChars, stats, nodes }
PATCH /api/prompt/config               → { totalWarn?, autoFold?, refreshWakes?, personaInjectChars?, changes?: [{ id, enabled }] }
GET   /api/prompt/preview?key=…&profile=… → { text, system, blocks, chars, key, profile, reason }
```

- `profiles` 为声明档案，`paths` 为回合筛选范围，`channels` 为可用位置，`deliveries` 按路径汇总近期结果。预览通过 `system` 与 `text` 分开返回预计系统段和脱敏消息，不执行取数，不确认送达。
- `switchable` 由后端按「深度 ≤2 且非插件内部且非 required」计算；前端不硬编码。
- `PATCH` 的每个开关只接受字符串 `id` 和布尔值 `enabled`。出现未知字段、未知节点、不可切换的节点或越界数值时，整批拒绝。写入 `config.json` 成功后才更新运行配置并返回新树，保存失败时继续使用原设置。
- 树中的 `enabled` 是节点自身的选择，`effectiveEnabled` 同时考虑上级开关。插件页展示生效状态。预览按已保存配置生成，关闭的节点和子项显示 `off`，正文为零字。保存后重新预览即可检查下一轮内容。

## 10. 不变量与验收

- `node --test scripts/test-prompt-switches.mjs` 用隔离的临时实例检查开关、重新加载、失败回滚、预览、模拟执行体接收的消息以及控制台权限。
- `scripts/test-prompt-golden.mjs` 对时间与令牌归一化，再逐字核对 39 份输入的输出。
- 标签：顶层 10 个框架节点出标签，插件顶层各一节；标签数不预设为 53。
- 没有节点级上限、没有 `fit`/总量裁剪、没有因排序丢节点。
- `prompt.nodes.persona.enabled` 控制人格注入，关掉它不改变会话分配或无关节点。
