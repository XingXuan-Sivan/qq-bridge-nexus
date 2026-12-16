# 提示词结构契约（v3）

> 状态：**现行契约**（2026-12-08 起）。设计决策见 `docs/design/PROMPT_STRUCTURE_NODES.md`；可编码的字段/签名见 `docs/design/PROMPT_STRUCTURE_IMPLEMENTATION_SPEC.md`。两处与本文件冲突时，以本文件为准并同批修正。
>
> 本文取代 2026-11 的旧实现稿 `docs/design/PROMPT_STRUCTURE_SPEC.md` 与旧方案 `PROMPT_STRUCTURE.md` 的设计部分；旧稿只作历史参考。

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
| `delivery` | 否 | `{ channel?: 'auto'\|'system'\|'tool'\|'inject', mode?: 'full'\|'pull', fold?: 'auto'\|'full'\|'custom' }`。 |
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
- 节点必有归属：核心顶层节点即锚点；平台拥有自己的 `mechanics`/`style`；人格为 `preset`；插件顶层进插件区，或挂核心锚点 append（不能挂平台锚点/人格/其他插件）。
- 跨来源只能「并列」或「挂到锚点」，没有插进其他来源子树的语义。
- `tag` 由路径决定：顶层节点 = `id`；子节点取祖先中 `section:true` 的最后一个；同层同名同 owner 才合并。节点 `id` 投影内唯一，跨来源重复直接报错。
- 约束：深度 ≤ 3；`parent` 必须存在且同 owner（合法挂载除外）；成环/超深/重复 `id`/重复顶层 `tag` 由建树报错。
- `required` 集合：`identity`、`safety`、`actions`；缺失在装配报告里记 `contract.missing`，不静默。

## 4. 回合与过滤

- `profiles`：`wake`（唤醒）、`context`（上下文前导）、`continuity`（续接）。一个节点可声明多个。
- `reasons`：只在 `reasons` 命中时出现；与 `profiles` 是「且」。
- 未知 `profile` 回落 `wake`（控制台预览同规则）；生产侧不传未知档位。
- `delivery.mode='pull'` 的节点不直接渲染，由目录取用；`section:'preset'` 的节点只作占位/开关，不进正文。

## 5. 装配

`buildPromptTree` 选取本次档案的节点，取数后调用 `assemblePrompt({ tree, history, config, key, sessionId, ctx, fold, bootstrap, forceFull })`。装配器按树序渲染，计算投递计划并包装标签。返回 `text`、`report` 和 `commit()`，其中 `report.nodes` 是本轮明细。宿主受理成功才提交，预览不调用 `commit()`。

正文分隔由装配器统一补 `\n\n`；节点不拼空行。空节点整段消失，不留空行。没有节点级长度上限、没有总量裁剪、没有按排序丢弃节点。

## 6. 投递与折叠

普通唤醒选择 `wake` 和 `context`，段内新回合与在途追加共用 `continuity`。插件一次注册即可声明多个档案，取数阶段可以读取同一份角色和触发消息投影。计时器唤醒没有触发消息。`report` 可报告取数结果。

增量投递先核对会话、执行体上下文、人格版本、权限及节点渲染器。插件资料和自动折叠的叶节点与上次成功交付的正文相同时，报告标记 `unchanged`，字数为零。当前消息、必需节点和自定义投递逻辑保留。压缩和会话退役会清除增量记录。`empty` 表示无内容，排障时应与 `unchanged` 分开。其余节点接着执行以下折叠规则。

- `fold` 三态：
  - `full`：每轮全文，不记账；
  - `auto`：系统台账按 `(key, sessionId, nodeId)` 记指纹与次数；指纹不变且未到强刷窗口 → `ref`；
  - `custom`：节点 `deliver` 自判 `full/ref/omit`，系统只执行；`afterDeliver` 在投递成功后提交。
- 强刷窗口：`prompt.refreshWakes` 次唤醒，或内部 12 小时兜底，或台账失效（压缩/清空）→ 下一次 `full`。
- `autoFold=false` 只把 `auto` 节点强制为 `full`，`custom` 节点照旧（人格刷新不会被强制成每轮全文）。
- 台账只存指纹，不存正文；旧 `prompt-block-state.json` 不迁移，启动时删除重建为 `prompt-structure.json`。

### 长对话中的身份与规则恢复

当前人格已投递后，按执行体受理的独立投递计数。第 5、10、15 次简短提醒角色名，第 20 次或最近单步输入相对基准增加至少 12,000 token 时，补充人格全文和启用的行为、平台规则。全文受理后重新计数。预览、失败重试和同轮分条均不增加次数。关闭人格注入时不发人格提醒。

执行体确认上下文压缩完成后，下一次投递即使是续谈，也会尝试恢复上述核心内容。压缩时保留已读角色卡的指纹。若角色和正文未变，用「你仍然是……」提示延续身份。未设置角色时只说明当前状态。若角色或正文确有变化，优先通知换卡、修改或清除。恢复标记随会话保存，预览不消耗，读卡或成功投递后清除。

节点开关和投递通道继续生效。续谈不会为此补发完整消息快照，也不会扩大插件参与的档案范围。旧上下文的迟到回执不能覆盖新台账。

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
| `refreshWakes` | 1–10000 | 30 | 距上次全文的唤醒次数。 |
| `personaInjectChars` | 1000–20000 | 8000 | 人格卡注入总量上限；人格卡由树外 provider 提供，不是节点属性。 |
| `nodes.<id>.enabled` | boolean | true | 唯一节点配置；`required` 节点、`persona` 之外不接受其他键。 |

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
GET   /api/prompt/preview?key=…&profile=… → { text, blocks, chars }
```

- 节点 DTO 含 `id/parent/depth/source/label/tag/section/profiles/reasons/anchor/order/fold/required/enabled/switchable/switchReason/hasChildren`，不含本轮统计。
- `switchable` 由后端按「深度 ≤2 且非插件内部且非 required」计算；前端不硬编码。
- `PATCH` 原子：任一 `id` 未知、不可关、数值越界 → 422，整批不写；成功返回新树。
- 旧 `/api/prompt-blocks`、`/api/prompt-preview` 已删除，不保留兼容路由。

## 10. 不变量与验收

- 正文零 diff：核心与平台在同一输入下与 P0 前逐字节一致（golden 13 变体）；插件/people 差异另有 fixture 逐段核对。
- 标签：顶层 10 个框架节点出标签，插件顶层各一节；标签数不预设为 53。
- 没有节点级上限、没有 `fit`/总量裁剪、没有因排序丢节点。
- 人格 provider（`ctx.persona`）与提示词结构解耦：`persona.enabled` 只控注入开关，`personaInjectChars` 只控长度。
