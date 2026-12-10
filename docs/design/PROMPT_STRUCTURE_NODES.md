# 提示词结构：统一节点模型

把注入块与提示词标签合并成同一套「提示词结构」：一个节点类型、一棵树、一次装配；核心、平台、插件、人格只是同一模型的不同来源。

> **状态：设计定稿（2026-12-08，第四次修订）。本文是 P0 批次的实现契约；P0 未落地前不改代码。**
> 上一稿按「功能带 + 顶层 `source`/`band` 属性 + 每叶出标签」定案；第一修订改为 **B 方案**（节点与标签分离）并锁定五项待定。
> 第二次修订按评审结论再改两处：**删除全部节点级提示词上限**（§2.6、§2.9），**顶层数字 `order` 改为固定锚点 + 插件区**（§2.3、§7）。
> 第三次修订统一**投递与折叠**：节点声明 `fold: auto | full | custom`，系统统一记账/强刷/替换；新增 `prompt.totalWarn`、`prompt.autoFold`、`prompt.refreshWakes` 三个全局配置（`personaInjectChars` 第四次补入）；控制台改成**单表树形**（§2.5、§8.1、§9）。
>
> 第四次修订（本轮）：人格注入上限从内部常量改为全局配置 `prompt.personaInjectChars`（默认 8000，1000–20000）；它不是节点级上限，链路见 §2.9、§6、§8、§9。
> 2026-12-08 增补：插件 API 升到 3，三个插件（memory / slang / soulkit）同批迁移（§7.1）；取消核心 `<memory>` 组，`people` 升顶层（§4.1）。
> 2026-12-10 P4 修订：`people` 不再由核心注册，改由 people 插件在插件区注册顶层 `people` 与 `people.presence`；核心锚点列表删除 `people`，`PROMPT_TAGS` 只剩 10 个。本文 §4/附录里 `people` 的旧位次以本次修订为准。
> 本文合并并取代四份旧口径：`docs/spec/PROMPT_STRUCTURE.md`（设计）、
> `docs/design/PROMPT_STRUCTURE_SPEC.md`（实施）、`docs/design/PROMPT_BLOCK_LAYOUT.md`（标签即目录）、
> `docs/guides/PROMPT_BLOCKS.md`（用法）。落地时按 §11 改写/归档，不在本文提前改现行 spec。

---

## 0. 一页结论

- **一个单位：节点。** 注册、排序、开关、折叠、记账、控制台全部按节点算；不存在「块 + 标签 + 资产节」三种单位。
- **节点与标签分离（B 方案）。** 节点是注册与记账的单位，`section` 决定它是否在提示词里出标签：
  顶层节点恒出标签；有子节点的节点恒出标签；其余叶子默认**内联**（只出正文，不套标签），确需按名指代时才显式 `section: true`。
  于是 P0 的正文标签只出现在顶层：**9 个出标签的框架顶层节点各一节，插件顶层节点各一节**（当前 4 个）；人格走预设通道，不出标签。标签总数不是 53 个。
- **排序分两层，都不靠人工数字。** 顶层位置由**固定锚点序列**决定；`order` 只在同一父节点内起作用。插件一律进**插件区**（`snapshot` 之后、`resources` 之前，按 `pluginId`），插件不分配、也不接受任何数字 order。
- **来源只影响归属，不影响读序。** `source` / `band` 只进 `status()`、台账与控制台，**不进正文**。
- **所有权封闭。** 一个来源只在自己的子树里组织内容：删除 `into`、`decorate`、`override`，跨来源只有「并列」与「挂到框架锚点」（append），没有「插入」。
- **预算只有全局告警。** 没有节点级上限，没有总量裁剪：节点 `render` 产多少投多少；装配后总量超过 `prompt.totalWarn` 只写告警，不删任何内容（§2.6）。
- **投递与折叠统一。** 每个节点声明 `fold: auto | full | custom`：`auto` 进系统台账（指纹不变且未到强刷窗口 → 一行引用）；`full` 永远全文；`custom` 由节点自己判定，返回 `full/ref/omit`，系统只负责执行。全局 `prompt.autoFold` 只作用于 `auto` 节点，不改变 `custom` 的策略（§2.5）。
- **缓存域不构成顺序约束**（§2.8）：ACP 是追加式会话，本轮提示词作为新的一条 user message 追加，正文内部节点顺序不影响前缀缓存。不引入 `volatile` / 稳定域字段。
- **阶段：** P0 模型落地（32 个 P0 节点、9 个出标签的顶层节点 + 插件节、正文零 diff）+ 投递统一；P1 平台节节点化、pull 目录、控制台树形页（启停 + 四个全局配置）；P2 结构 lint、批量启停、详情与边缘能力。

---

## 1. 现状：同一件事，四种叫法、五套语义

现状不是「注入块 + 标签」两套东西，而是**同一件事有四种叫法、五套语义，外加两个越界口**：

| 维度 | 现在有几个 | 具体在哪 |
| --- | --- | --- |
| 单位 | 3 个 | 块（`id`）、标签（`tag`）、平台资产节（`<platform-shape>`），彼此不通用 |
| 排序 | 2 套 | 骨架序（`PROMPT_TAGS`）+ 组内 `priority`；资产节顺序藏在 markdown 里 |
| 出现时机 | 2 套 | `profiles`（wake/context/continuity）+ `timing`（every-wake/reason/on-event/on-change），后者只对 `reason` 生效，其余靠块自己返回空串 |
| 投递 | 2 套 | `resident/ondemand`（资产书写格式）+ `blockPlan`（sticker/mechanics/style 的 full/ref） |
| 折叠 | 2 套 | 块台账（`prompt-fold`，按资产名）+ 资产 `auto/full/off` 配置 |
| 权限 | 3 条链路 | 核心块必须用系统标签、插件块禁止用系统标签、人格卡是控制台合成行（`src/bridge.js:6241-6255`） |
| 装配 | 2 条 | 注册表 `renderProfileSync` + `src/bridge.js:13996/14003/14013` 三处手工 `wakeParts.push` |
| 控制台 | 2 套词 | 页面叫「注入块」，路由文案还写「按槽位查看」（`public/console/js/router.js:29`） |

两个越界口：

1. **`into`：任何块都能插进任何系统标签**（`src/plugins/prompt-blocks.mjs:95-105` 校验 `into` 必须是已存在的系统标签或块标签）。两个内置插件已经在用：`builtin-plugins/memory/index.mjs:44`（`into:'memory'`）、`plugins/soulkit/index.mjs:288`（`into:'memory'`）。位置取决于目标是否启用、是否有内容、注册先后——同一插件的内容可能这次在 `<memory>` 里、下次不在。
2. **`decorates` / `overrides`：任何插件都能改别人的输出**（`src/plugins/manifest.mjs:134-166` 声明，`src/plugins/kernel.mjs:820/829` 注册）。目前没有插件实际使用，但能力已经开出去了。

具体后果（都已在代码里核过）：

- **属性串台**：`assembleParts` 的 attrs 是节点级，一个块返回 `mode` 会把整组盖掉；`core-actions` 的 `mode` 实际盖在整个 `<actions>` 上（`src/runtime/prompt-assembly.mjs:138-155`）。
- **标签被迫当类别用**：核心块 `tag` 直接写类别（4 个块共用 `identity`），所以没有叶子名；「标签即目录」只对插件成立，核心是例外。
- **标签词表封闭**：`PROMPT_TAGS` 11 个是内核常量，插件只能用自己名字（`src/plugins/prompt-blocks.mjs:86-94`）。
- **资产是黑盒**：`mechanics.md`/`style.md` 的节在解析后被拼成一整段塞进 `<mechanics>`，节标签在装配树里根本不存在，节不能单独开关、单独折叠、单独按原因出现。
- **折叠靠块自己**：`core-mechanics`/`core-style` 在 render 里检查 `ctx.blockPlan`（`src/bridge.js:2370-2382`），折叠知识渗进每个生产者。
- **总量裁剪是特例**：超总量时只裁「插件贡献」、从后往前（`src/plugins/prompt-blocks.mjs:432-446`）；而唤醒实际走的 `renderProfileSync` 根本不裁，只记台账。两条路径两套语义。
- **预算默认也是特例**：全局默认上限只兜底 `owner === 'core'` 且未声明的块，插件块不兜底（`src/plugins/prompt-blocks.mjs:160-171`）。
- **人格卡是影子**：真正的卡走执行体预设（`channel=preset`），注册表里没有它，控制台补一行 `synthetic:true` 假装有。
- **快照渲染两次**：`core-snapshot` 先在 `renderProfileSync` 里空跑一次，再 `renderBlockSync` 生成后手工 push，因为装配早于快照构建。
- **文档与代码漂移**：`PROMPT_BLOCK_LAYOUT.md` 写「递归合并、深度 ≤4、环检测」，代码是单层 `into`（`prompt-assembly.mjs` 按 `into || tag` 建 Map，不递归），也没有深度/环校验。

结论：不是再补一层抽象，而是**把四种叫法收成一个节点，并关掉两个越界口**。

---

## 2. 统一模型

### 2.1 节点（唯一的单位）

一个节点 = 一个生产者 + 一套策略 + （可选）一个标签。没有第二种类型；「组」只是有子节点的节点，「叶子」只是没有子节点的节点。

| 字段 | 含义 | 默认 / 约束 | 生效阶段 |
| --- | --- | --- | --- |
| `id` | 投影内唯一；**最后一段即 `tag`** | 平台节点在 `platform:<id>` 命名空间内唯一；如 `identity.role`、`mechanics.platform-shape`；不可变 | P0 |
| `parent` | 挂载点 | `null` = 顶层（位次由 §2.3 的锚点或插件区决定）；否则必须是**同一来源**的节点；插件顶层节点可挂到**核心顶层锚点**（append，见 §2.3） | P0 |
| `order` | 同一父节点内的排序，稀疏整数 | 框架节点缺省 100、插件子节点缺省 1000；同值按 `source`、`id`。**顶层位次不用它**；插件顶层节点不得声明 | P0 |
| `after` | 插件区内的相对位次（仅插件顶层） | 填另一个插件的顶层 `id`；链式解析，同值/断链按 `pluginId` 回落；成环整组回落并告警；不产生数字、不影响锚点序列 | P0 |
| `section` | 是否出标签 | 顶层与「有子节点」恒为 `true`；叶子默认 `false`；叶子可显式 `true` | P0 |
| `source` | 谁提供的（内部字段） | `core` / `platform:<id>` / `plugin:<id>` / `persona`，内核填，节点不得自报 | P0 |
| `band` | 读序分类（内部派生） | 由顶层锚点位置派生，只进 `status()` / 台账 / 控制台 | P0 |
| `label` | 控制台显示名 | 不影响提示词 | P0 |
| `render` | 产出正文 | 只返回 `string`；空串 = 本轮不出正文（节仍可被子节点撑起） | P0 |
| `sectionAttrs` | 节标签属性 | 仅节节点声明；返回对象或 `undefined` | P0 |
| `when` | `{ profiles, reasons }` | `profiles` 默认 `['wake']`；`reasons` 前缀匹配 | P0 |
| `delivery.channel` | `context` / `preset` | 默认 `context`；`preset` 不进 `bridge-context` | P0 |
| `delivery.mode` | `inject` / `pull` | 默认 `inject`；`pull` 只登记取用入口 | P1 |
| `delivery.fold` | `auto` / `full` / `custom` | 默认 `full`；`auto` 进系统台账，`custom` 调 `deliver` | P0 |
| `delivery.deliver` | 自定义投递判定 | 仅 `fold:'custom'`：`(ctx, text) => 'full' \| 'ref' \| 'omit'` | P0 |
| `delivery.afterDeliver` | 投递成功后的提交钩子 | 仅 `custom` 需要时：`(ctx, plan) => void`，如标记人格刷新已读 | P0 |
| `required` | 契约要求出现 | 缺省 `false`；只影响校验，不影响渲染 | P0 |

**没有 `maxChars` / `settings`**：节点级提示词上限整个移除；系统不定义、不兜底、不裁剪。生产者要限制自己的输出，就在 `render` 内部做（例如只列前 N 项），注册表不知道也不关心（§2.6）。
**没有 `attrs` 从 `render` 返回**：`render` 只返回字符串；标签属性只由节节点的 `sectionAttrs(ctx)` 产出，内联节点没有属性。
**没有 `tag` 字段**：`tag` 恒等于 `id` 最后一段，少一处可漂移的重复。
**没有 `kind`**：组/叶子由「有没有子节点」推出。
**没有 `priority`**：同父排序只有 `order` 一根轴。
**没有 `timing`**：`every-wake` = 每次尝试；`reason` = `reasons` 非空；`on-event`/`on-change` 本来就是生产者自己返回空串，注册表从未据此过滤（`src/plugins/prompt-blocks.mjs:33-36,154-158`）。
**没有 `ref` / `into` / `volatile`**：见 §2.3、§2.8。

**组节点不是特例。** `notice` / `identity` / `situation` / `snapshot` / `resources` 由注册表按路径自动建立，但它们和普通节点一样有 `id`、`enabled`、`section:true`、`required`（`identity`），只是没有自己的 `render`。`enabled:false` 时整棵子树不投递（有效开关 = 自身与所有祖先同时为真），子节点保留各自的值。因此控制台的组开关不需要批量改写子节点，配置里也可以直接写 `prompt.nodes.notice.enabled`。

### 2.2 `section`：节点与标签分离（B 方案）

三条规则，按顺序判定：

1. **顶层节点恒为节。** 顶层是读者的目录层，必须有一个可命名的标签。
2. **有子节点的节点恒为节。** 组要包住孩子，否则父子关系在正文里消失。
3. **其余叶子默认内联。** 只出正文，不出标签；确需按名指代时才显式 `section: true`。

内联节点的正文按 `order` 用空行连接，**不产生标签、不能带属性**；空节点整段消失，不留空行。

为什么不是「每个叶子都出标签」：

- **可读性由顶层节承担，不由标签数量承担。** 一份 3000 字的提示词，读者先看十来个顶层节名，再看节内分段，已经够用；53 个标签把「层级」变成「噪声」，还多约 150–250 token/轮。
- **寻址不需要标签。** 控制台、`status()`、台账、`admin(get_prompt, section=…)` 全部改按节点 `id`；标签只服务于模型阅读，不服务于系统检索。
- **统一不靠「都出标签」证明。** 节点仍是唯一单位（注册、开关、折叠、记账、控制台）；`section` 是节点的渲染属性，不是第二套模型。这正好回答「注入块与标签本质上是一个东西」——同一个东西的两个面：**节点是管理面，标签是阅读面**。

`section: true` 的叶子留给两种真实需求：平台资产的节（P1，如 `<platform-shape>`）、需要被模型按名引用的段。P0 一个都没有，所以**节点产出的标签数 = 顶层节数**（平台资产文本里自带的节标签不算节点产出，P0 仍原样保留）。

**标签唯一性**：顶层 `tag` 全局唯一；子节点只要求**同一父节点下**的节标签唯一（不同父下的同名标签互不影响，例如平台 `style.stickers` 与 `resources.stickers`）。内联节点不产出标签，不参与唯一性检查。

**保留名**：P0 的 10 个名字（`notice` / `identity` / `persona` / `safety` / `mechanics` / `style` / `situation` / `snapshot` / `resources` / `actions`）与根名 `bridge-context` 是保留名，只有对应 owner 能注册：核心拥有 `notice` / `identity` / `safety` / `situation` / `snapshot` / `resources` / `actions`，平台拥有 `mechanics` / `style`，人格拥有 `persona`。`people` 不再由核心保留，由 people 插件在插件区注册；插件仍不能占用上述保留名。`PROMPT_TAGS` 原来承担的骨架序与 `required` 分别交给锚点与节点 `required`，词表文件只剩「保留名 + 属性取值」两件事。

### 2.3 树、顺序与所有权

- 根是文档元素 `<bridge-context>`，**根不是可管理的节点**（固定标签、没有开关键）；外层名字本期不改。
- **顶层位次由固定锚点序列决定**，不由任何节点声明，也不接受数字：

  `notice → identity → persona → safety → mechanics → style → situation → snapshot → 插件区 → resources → actions`

  锚点是框架常量：核心节点按 `id` 落进自己的锚点（`notice.*` → `notice`，`safety` → 安全位），平台 `mechanics` / `style` 各占一格，`persona` 走预设通道但保留位次，插件顶层节点一律进**插件区**。锚点不能新增、删除或改序；要加新的顶层段，改框架代码，不在配置或插件里做。
- **`order` 只在同一父节点内生效**，稀疏整数；框架节点缺省 100、插件子节点缺省 1000，同值按 `source`、`id`。它不再是全局可耗尽的资源，也不再需要人工协调：同一父节点的一批子节点由同一个 owner 定义，数量可控。顶层节点即使写了 `order` 也被忽略（框架节点）；插件顶层不得声明（注册直接拒绝）。
- **插件区**：位于 `snapshot` 之后、`resources` 之前。区内默认按 `pluginId` 字典序；插件可用 `after: '<另一插件 id>'` 声明相对先后（链式解析，断链/同值按 `pluginId` 回落，成环保留默认序并告警）；同一插件再按节点 `id`；插件数量不设上限，永远不因「位置排不下」丢节点。
- **可选挂载（append）**：插件顶层节点可以 `parent: '<核心锚点 id>'`，挂到框架锚点的子树里（如 `parent:'situation'`）；位置在该锚点自有子节点之后，按 `pluginId`、`id` 排序。只开放内容段 `situation` / `snapshot` / `resources`；`notice` / `identity` / `safety` / `actions` 是核心契约或单义段，不开放挂载；不能挂平台锚点（`mechanics`/`style`）、`persona` 或别的插件；不能改变核心子节点之间的顺序。未解析的 `parent` → 回落插件区 + 控制台 `layout` 警告，节点保留。
- **多平台命名空间**：平台来源注册为 `platform:<id>`，一次装配只投影当前会话的那一个平台；平台内 `id` 局部唯一，标签按**投影**检查唯一性，不按全局并集。两个平台都写 `mechanics` 不冲突，因为同一时刻只出现一个；正文标签相同（都是 `<mechanics>`），因为对模型是同一个位置。
- 深度上限 3（根不计）：`mechanics.platform-shape` 是 2；插件顶层是 1，最多再带两层子节点。超过注册报错。

**排序永不成为丢弃理由**（本稿的硬约束）。以下情况才有资格拒绝一个节点，且都是**加载期**错误，不是运行时静默跳过：

- 同一 owner 内 `id` 重复，或与已注册的全局 `id` 冲突；
- 同一父节点下两个节标签相同（内联节点不参与）；
- `parent` 不存在（框架节点致命；插件挂载点无效则回落插件区并告警）、跨 owner（合法挂载除外）、成环或超深；
- 插件顶层节点声明了 `order`，或占用了保留名。

冲突处理分级：**核心注册冲突 = 启动失败**（框架自身坏了，不能带病运行）；**插件冲突 = 该插件整棵子树不加载 + 控制台红条**，其他插件与核心照常（一个坏插件不该让 agent 失声）。不存在「后注册者被跳过、其余照发」这种半投影状态——要坏就坏在加载期，且坏得可见。

**所有权封闭（本稿最核心的改动）**，五条规则：

- **R1** 每个节点有唯一 owner（`source`），内核注册时填，节点不能自报。
- **R2** 一个来源只能在自己的子树里组织节点：`parent` 为 `null` 或同 owner 的节点。跨来源挂载只有一种合法形式：插件顶层节点 append 到核心锚点（在锚点自有子节点之后，不改变核心内部顺序）；`into` 字段删除，注册直接拒绝。
- **R3** 顶层节点平权：核心、平台、插件、人格都能注册顶层节点；但**位次由锚点决定**，插件默认进插件区，平台锚点固定，不按来源或注册先后分特权。插件要贴近某个核心段，用挂载，不用数字。
- **R4** 标签唯一（按投影）：同一次装配里顶层 `tag` 不能重复；冲突在加载期判定，插件整棵子树不加载 + 控制台红条，核心冲突直接启动失败。不做运行时跳过。
- **R5** 不改别人的内容：没有 `ref`，没有跨来源 `decorate` / `override`。需要别人的内容就自己重新渲染一份；需要关掉别人的节点用配置 `enabled:false`，这是用户偏好，不是插件能力。

为什么：位置由 owner 在注册时一次性决定 ⇒ **装配阶段没有任何「谁在什么时候插进来」的变量**；位置也不依赖任何可耗尽的数字 ⇒ **插件再多也不会撞车**。当前 `into` 的问题正是位置取决于目标节点的启用/内容/注册顺序；`decorates`/`overrides` 更进一步，允许一个插件改写另一个插件的输出。关掉这两个口，同一来源的同一版本代码产出的结构就是确定的。

代价与补偿：

- 失去「插进 notice 就能靠近通知」的能力 ⇒ 用 `parent:'notice'` 挂载（append），或把节点命名得自解释；控制台按来源筛选。
- 插件区内只能声明「排在哪个插件之后」（`after`），不能指定数字，也不能插到锚点之间 ⇒ 需要精确跨插件排序时先怀疑需求本身；想贴近某个核心段就用挂载。
- 顶层节点会变多 ⇒ 控制台按来源折叠/筛选；**不引入虚拟分组**（虚拟分组会重新变成公共槽，问题原样回来）。
- 平台资产 `mechanics`/`style` 不能再由核心声明后让平台填内容 ⇒ 改由平台来源自己拥有顶层节点（§5）。

被否掉的替代方案：

| 方案 | 为什么不选 |
| --- | --- |
| 顶层全局数字 `order`（10–99 或 1–1000） | 值域有限、插件越多越容易撞车；同值只能靠「后注册者跳过」收场，等于因排序丢内容；把无穷的插件塞进有限的整数轴，早晚要人工规范 |
| 插件默认 `order=95` + 允许自选 | 同上，只是把撞车推迟；95 还会和 `actions` 附近的核心节点挤在一起 |
| `into` 保留，但只允许宿主声明的扩展点 | 扩展点本身就是公共槽；还要再设计权限、顺序、生命周期，当前没有这种需求 |
| 只读 `ref`（内容取别人的，位置自己定） | 位置仍然跨 owner，开关/折叠以谁为准说不清；写两次更诚实 |
| 保留跨来源 `decorate` / `override` | 与「不能干涉其他节点」直接冲突；目前也没有插件在用 |
| 交叉分类 `facet`（不改结构，只加分类） | 只影响控制台分组，模型看不到；需要时再加，不阻塞本模型 |

社区参考（都是「贡献 + 各自成块」而不是「互相插入」）：

- **MCP**：每个 server 的 prompt 以 `mcp__<server>__<prompt>` 命名空间暴露，client 不会把一个 server 的 prompt 拼进另一个 server 的 prompt（[Devin 文档](https://docs.devin.ai/cli/extensibility/mcp/overview)、[agix-mcp](https://docs.rs/agix-mcp/latest/src/mcp/prompts.rs.html)）。
- **VS Code**：扩展只能往宿主**声明好的**贡献点（views、menus、commands）里加，不能改别的扩展的视图内容（[Views 指南](https://code.visualstudio.com/api/ux-guidelines/views.md)）。
- **Agent Skills**：每个技能自带正文，主提示词只列名字+描述，需要时现取——正是本文 `pull` 节点的形态。
- **反面例子**：WordPress 的 hooks/filters、任意 DOM 注入——能力最大，顺序与冲突最不可控，社区长期靠约定而不是机制兜底。

共同点：**要么各自成块、由装配器并列；要么宿主显式声明扩展点。没有「谁都能往别人节点里写」的成熟先例。**

### 2.4 何时出现：`when`

```
when: {
  profiles: ['wake'],      // 这个节点属于哪些回合投影
  reasons: []              // 非空 = 只在唤醒原因匹配时出现（前缀匹配）
}
```

- **`profiles` 不是三种提示词，是三种回合投影**。唤醒回合 = `wake` + `context` 两组节点一次装配（现在 `contextParts` 追加在末尾、`now` 靠 `priority=100` 回到 `situation` 组里，本质上就是同一次装配）。续接回合 = `continuity`。
- **`timing` 字段取消**（见 §2.1）。`reason` 的能力完整保留：`reasons: ['memberJoin']` 匹配 `memberJoin:member_start` 这类前缀。
- 「同一个块不同注入时机」在这里就是 `profiles: ['wake','continuity']`，显式写出来；现在它藏在 `core-stickers` 的 `profiles` 里，控制台只显示「类别」，看不出来。

### 2.5 投递与折叠：系统执行，节点声明

```
delivery: {
  channel: 'context' | 'preset',                      // 进 bridge-context，还是走执行体预设
  mode:    'inject'  | 'pull',                        // 正文进提示词，还是只给取用入口（P1）
  fold:    'auto' | 'full' | 'custom',                // 系统台账 / 永远全文 / 节点自判
  deliver: (ctx, text) => 'full' | 'ref' | 'omit',    // 仅 custom
  afterDeliver: (ctx, plan) => void                   // 可选：投递成功后提交状态
}
```

- **三态由系统执行，节点只声明意图。** `full` 原样投；`ref` 由系统替换成全局引用文案（`FOLD_TEXT`）；`omit` 不投。节点不再自己拼引用、不再自己判断「这次要不要省略」；`render` 仍然只返回全文，返回空串等价于没有内容。
- **`auto`：系统台账。** 键是节点 `id`（不再用资产名），指纹是全文 sha256 前 16 位；以下任一成立即 `full`，否则 `ref`：首次、指纹变化、距上次全文达到 `refreshWakes` 次唤醒、距上次全文超过 12 小时、台账因压缩/重置失效。`forceFull`（bootstrap、管理端强刷）只把 `auto` 提到 `full`。台账只存指纹，不存正文。
- **`full`：永不折叠。** 默认值。核心的身份、安全、情境、快照、动作等节点保持这个策略，避免把「每轮都必须读」的内容换成引用。
- **`custom`：节点自判，系统执行。** 节点在 `deliver(ctx, text)` 返回三态；系统只做替换/省略，不替它记账。需要「投递成功后再提交状态」的，用可选的 `afterDeliver`（例如人格刷新通知：需要刷新才 `full`，否则 `omit`，投递成功后 `markSeen`）。
- **全局配置只有三个**（§8.1）：`prompt.totalWarn`（总量告警）、`prompt.autoFold`（自动折叠总开关）、`prompt.refreshWakes`（强刷窗口，默认 30）。`autoFold=false` 只把 `auto` 强制成全量，**不改变 `custom` 节点**——人格的「只在版本变化时给全文」不会被总开关破坏；`refreshHours` 保留为内部常量 12 小时，不暴露成配置。
- **现有策略的落位**：`mechanics` / `style` 平台顶层节点用 `auto`；表情包拆成两个节点，稳定部分 `resources.stickers` 用 `auto`、实时提醒 `resources.sticker-hint` 用 `full`；人格刷新 `notice.persona-refresh` 用 `custom`；人格卡 `persona` 走预设通道、`full`；其余核心节点 `full`。插件默认 `full`，可显式声明 `auto` 或 `custom`。
- **折叠不再是 P2。** 台账已经存在（`src/runtime/prompt-fold.mjs`），P0 只是把「谁来决定」从生产者收敛到 `delivery.fold`，并把台账键从资产名换成节点 `id`。这是阶段边界：P0 验收必须证明折叠行为与今天一致（§10.1），而不是等 P2 再迁。
- `mode='pull'`（P1）：正文不进提示词，只登记一条取用入口（节点 `id` + 一句 `hint`）。`<resources><catalog>` 由装配器自动汇总所有 pull 节点；取用入口统一为 `admin(get_prompt, section=<节点 id>)`，`RULE_SECTIONS` 从写死的 `ondemand/full/style` 改成从 pull 节点动态生成。`resident/ondemand` 降为平台资产源文件的书写格式，解析时映射成 `delivery.mode`，装配后不可见。
- **不做每节点阈值 / 每节点刷新窗口**：刷新是全局节奏，节点只选策略。真需要不同节奏时，先怀疑是不是该拆节点或换 `custom`，不要加第二套配置。

### 2.6 预算：只有全局告警

- **没有节点级提示词上限。** 节点 `render` 输出多少就投多少；空串 = 不投。系统不提供统一默认、不按来源兜底、不做 `fit()` 截断，也不存在「切不出干净边界就整节点省略」。每节各自限长被证伪：子节点合计大于父节点、多处限制叠加后互相矛盾，维护成本远高于收益，且失败方式是「整段消失」，最难排查。
- **生产者负责自己的输出。** 要限长就在 `render` 里做（只列前 N 条、只给摘要），系统不知道也不干预；这是内容策略，不是注册表策略。
- **全局只有一个数**：`prompt.totalWarn`（默认 20000 字符）。装配完成后比较总量，超过时写一条告警日志 + 控制台标黄 + 台账 `total` 标红，**不裁任何内容**。这是「总量」唯一的用途。
- **删掉两条特例**：`limits.promptBlocks.perBlockDefault`（系统统一默认）与 `src/plugins/prompt-blocks.mjs:160-171` 的「只给核心块兜底」分支；以及 `render()` 里「超总量只裁插件」的裁剪（`:432-446`）。`limits.promptBlocks.total` 的值迁到 `prompt.totalWarn`，旧键同批删除。
- **记账只记事实**：台账记录每个节点本轮的实际字数与累计值，供控制台看「谁在涨」，不触发任何行为。`status` 不再有 `truncated` / `skipped` 两个状态。
- （P2 可选）`prompt.overflow: 'warn' | 'fail'`：默认 `warn`；需要「超了就不发」的部署可切 `fail`，整次装配失败并报错，不做部分裁剪。P0 只实现 `warn`。
- `required` 只用于契约校验（缺了记告警/控制台黄条），不参与裁剪。P0 的 required 集合是三个顶层节：`identity`、`safety`、`actions`；缺一个不阻断投递，但要能在控制台与启动日志里看到。

### 2.7 包装与属性

- **只有节节点产出标签和属性**：`<tag attrs>正文</tag>`；内联节点只交正文。节只要自身正文非空或任一子节点有正文就产出；全空则整节省略，不留空行。`sectionAttrs` 不单独构成产出条件（`actions` 靠 `turn` / `list` / `outbox` 撑起，属性再挂上）。
- 删掉「单贡献不包内层」的特判（现在是 `item.tag === node.name` 时跳过包裹，`prompt-assembly.mjs`）。这个特判正是核心块把 `tag` 当类别用的原因，也是 attrs 串台的温床。
- **属性没有上浮通道**：`<actions mode>` 的 `mode` 由 `actions` 节声明 `sectionAttrs: (ctx) => ({ mode: ctx.promptVars?.['act.mode'] ?? 'full' })` 产出；`actions.list` 只交清单正文。删除旧模型里「块返回 `{text, attrs}`、属性盖住整组」的做法。
- **正文不带 `source` / `band` 属性**（推翻上一稿）。这两个值只进 `status()`、台账、控制台与日志；正文里多一对属性既费 token，又与现行 spec「属性只表达状态、不表达来源」冲突。控制台看到的来源与正文一致由同一个内部字段保证，不靠正文自证。
- **量化理由**：按设计评审时的 24 叶模型，每个叶子多一对 `source`/`band` 约 8–10 token，合计约 110 token/轮；标签若从 16 增到 53，再约 150–250 token/轮。两者都换不回可寻址性或可读性。
- 输出代价：核心与平台部分无。P0 的正文标签数、每段正文与现状逐字节一致（§10.1 的验收）；插件归位是唯一已知差异（§7）。

### 2.8 缓存边界：调查结论

**先调查，再决定**（用户要求）。调查对象与结论：

1. **投递路径**：`src/agent-side/adapters/acp/port.mjs:5` 明写 ACP v1 的 `session/prompt` 阻塞到回合结束；会话由 `session/new` 建立，后续唤醒都是往同一会话**追加一条 user message**。桥接侧每次调用 `agentPort.prompt()` 只发本条提示词，不重发历史。
2. **前缀缓存机制**（DeepSeek context caching、Anthropic automatic caching、OpenAI automatic prompt caching 同一规则）：命中要求**请求前缀逐 token 相同**。
3. **推论**：追加式会话里，本轮提示词是会话的**新尾部**；上一条提示词的缓存命中覆盖到「上一条消息结尾」，本轮新增的整段（含 `<notice>` 与 `<style>`）都是新 token。**正文内部谁先谁后，不改变任何缓存命中**；把易变节点放最前还是最后，都不影响本轮与后续轮的前缀。
4. **唯一会影响缓存的变更**是「把整段对话改成每轮无状态全量重发」或「把稳定段拆到独立的 system 请求」——那才会让「稳定内容前置」变成收益。当前不是这种投递模型。

**决定**：

- 不引入 `volatile` 字段，不做「稳定域/易变域」排序，不把缓存写进 `order` 规则。没有行为就不加字段。
- 把上述结论写进 spec 的「装配不变式」：**正文顺序只服务阅读，不服务缓存**；若将来改成无状态全量投递或独立 system 段，再单独设计稳定域（届时的前置条件：同一段文本跨轮逐字节相同、且位于请求前缀）。
- 这条结论同时解释了为什么「`notice` 放最前」不是问题：它本来就在新尾部，缓存管不到它。

### 2.9 属性分权：谁定义、谁可改

原则：**开发者定义结构与行为，用户只调开关；系统不代管内容长度。**

| 属性 | 定义者 | 界面 | 理由 |
| --- | --- | --- | --- |
| `id` / `parent` / `order` / `section` | 开发者 | 只读 | 结构；用户改 = 换一棵树 |
| `source` / `band`（内部） | 内核（按注册来源与锚点填） | 只读 | 来源与读序分类；节点不可自报 |
| `when`（档案/原因） | 开发者 | 只读 | 决定「这轮出不出现」，用户改会让行为不可预测 |
| `delivery` | 开发者 | 只读 | 上下文/执行体/折叠是架构事实 |
| `required` | 开发者 | 只读 | 契约 |
| `enabled` | 用户 | 可改（`required` 节点锁定；插件内部只读） | 用户偏好 / 止损开关；组节点关闭 = 整段闸门 |
| `totalWarn` / `autoFold` / `refreshWakes` / `personaInjectChars` | 用户 | 可改（全局） | 总量告警、折叠节奏与人格卡注入上限；不是节点属性 |
| 运行时（`chars` / `status` / `lastError`） | 系统 | 只读 | 观测 |

三条硬规则：

1. **没有「节点级用户可调上限」这一层。** 节点输出多长是内容问题，由开发者/生产者在 `render` 里决定；要止损就关节点（`enabled:false`），或者接受全局告警。唯一的全局例外是 `prompt.personaInjectChars`：人格卡由树外的 provider/role 文件提供，不属于任何节点的 `render` 输出，所以保留一个人格注入上限；它不是节点属性，也不给其他节点开口子。
2. **折叠节奏是全局的。** 用户只调 `autoFold` 与 `refreshWakes`；`auto/full/custom` 由开发者声明，用户不能把某个节点单独改成「每 5 次唤醒刷新一次」。
3. **配置层只接受用户属性。** `prompt.nodes.<id>` 只允许 `{enabled}`；`required` 节点写 `enabled:false` → 报错（页面同样锁定），组节点与普通节点一视同仁；`prompt` 顶层只允许 `totalWarn` / `autoFold` / `refreshWakes` / `personaInjectChars` / `nodes`。出现 `order`/`when`/`parent`/`maxChars` 等键 → 启动报错并指出「该属性由开发者定义」或「该能力已移除」，而不是静默忽略。这样「界面只读」不只是 UI 约束，而是数据契约：手改配置文件也改不了结构、长度或折叠策略。

界面表现（按既有 UI 口径）：

- 只读项**不渲染成灰色控件**，而是「定义摘要」一行：`来源：插件 soulkit · 回合：唤醒 · 位次：插件区（snapshot 之后） · 投递：自动折叠`。
- 可编辑项只有节点开关和四个全局字段。没有「恢复默认」按钮，因为默认只有一个：开发者定义。
- 树形表的行内副标题承担「由开发者定义」；「你可调整」只有开关，不再设独立详情面板（§9）。

---

## 3. 装配算法

一次装配（异步）做八件事：

1. **定投影**：会话 key → 平台、人格 provider、已加载插件；档案集合（唤醒回合 = `{wake, context}`，续接 = `{continuity}`）。
2. **取树**：核心骨架 + 当前平台命名空间（`platform:<id>`）+ 全局插件节点 + 人格节点 + 配置覆盖（`enabled`）。
3. **`when` 过滤**：档案不在集合 → 本轮不出；`reasons` 不匹配 → 本轮不出。
4. **结构校验**：父存在且同 owner（合法 append 除外）、无环、深度 ≤3、`id` 与同父 `tag` 在投影内唯一、插件顶层未声明 `order`；冲突在加载期已经处理，装配阶段只剩断言。
5. **渲染全文**：顶层按锚点序列（`notice → identity → persona → safety → mechanics → style → situation → snapshot → 插件区 → resources → actions`），同父按 `order`、同值按 `source`/`id`；`pull` 节点跳过正文、登记目录项；`channel=preset` 节点跳过渲染、交给执行体通道，但保留在注册树与控制台里并照常统计。
6. **投递决策**：空串 → `omit`；`fold=full` → `full`；`fold=auto` → 系统台账（`autoFold=false` 时强制 `full`，否则按指纹/`refreshWakes`/12 小时判定）；`fold=custom` → 调节点的 `deliver(ctx, text)`。`ref` 由系统替换成 `FOLD_TEXT`，不让生产者拼引用；`omit` 直接不投。
7. **包装 + 输出**：按 `section` 递归拼 `<tag …>`，内联节点只拼正文；根为 `<bridge-context>`；同时产出 `report`（`full/ref/omit/pull/preset/off/timing/error/conflict` + 字数 + 总量）。
8. **记账**：投递成功后才提交——系统对 `auto` 节点 `markRendered`，`custom` 节点调 `afterDeliver`；随后比较 `totalWarn`，超了写告警。异常时什么已读都不提交。

装配是纯函数式的：同样的树 + ctx + 台账 → 同样的文本；不读写全局单例（除台账）。控制台预览和真实投递走同一个入口。

---

## 4. 节点目录

### 4.1 核心：26 个块 → 27 个节点

核心来源只注册自己的节点；`mechanics`/`style` 不再由核心声明（它们是平台自己的东西，见 §5）。两处节点拆分：`core-actions` 拆成 `actions`（节，只产出 `mode`）与 `actions.list`（清单正文）；`core-stickers` 拆成稳定部分 `resources.stickers`（`fold:auto`）与实时提醒 `resources.sticker-hint`（`fold:full`），这样折叠只作用于稳定段，实时提醒不被陪绑。`core-persona` 是纯配置块、不产节点（人格由 preset 注册 `persona`）；`notice.scheduling`、`snapshot.messages`、`snapshot.media` 三处手推部件也在这里归位。**`<memory>` 组取消**：`people` 由 people 插件在插件区注册，核心不再注册人物节点；插件记忆行各自进插件区；不再保留只剩一个孩子的记忆容器。结果就是下表 27 个 P0 核心节点（另有一行 P1 的 `catalog`）。

| 现 id | 现 tag | 现 priority | 新路径 | 新 tag | 备注 |
| --- | --- | --- | --- | --- | --- |
| `core-backfill-notice` | notice | 10 | `notice.backfill` | `backfill` | 内联 |
| `core-token-notice` | notice | 20 | `notice.token-notice` | `token-notice` | 内联；与 `identity.session-token` 区分 |
| `core-persona-refresh` | persona | 30 | `notice.persona-refresh` | `persona-refresh` | 内联；人格卡更新的提示，不是卡本身；`fold:custom` |
| `core-continuity` | notice | 10 | `notice.continuity` | `continuity` | 仅 continuity 档案 |
| `core-owner-relay` | notice | 100 | `notice.relay` | `relay` | 内联 |
| `core-scheduled` | notice | 110 | `notice.scheduled` | `scheduled` | 内联 |
| （手推） | notice | 500 | `notice.scheduling` | `scheduling` | 内联；从 `src/bridge.js:14003` 归位 |
| `core-role` | identity | 100 | `identity.role` | `role` | 内联 |
| `core-identity` | identity | 110 | `identity.who` | `who` | 内联；「你的身份」 |
| `core-token` | identity | 120 | `identity.session-token` | `session-token` | 内联 |
| `core-initial-prompt` | identity | 130 | `identity.initial-prompt` | `initial-prompt` | 仅 bootstrap |
| `core-safety` | safety | 95 | `safety` | `safety` | 顶层叶；`required` |
| `core-proactivity` | situation | 150 | `situation.proactivity` | `proactivity` | 内联 |
| `core-state` | situation | 190 | `situation.state` | `state` | 内联 |
| `core-wake-info` | situation | 200 | `situation.wake` | `wake` | 内联 |
| `core-participation` | situation | 230 | `situation.participation` | `participation` | 内联 |
| `core-sticker-nudge` | situation | 240 | `situation.sticker-nudge` | `sticker-nudge` | 内联；wake+continuity |
| `core-skills` | resources | 160 | `resources.skills` | `skills` | 内联 |
| `core-stickers`（稳定） | resources | 170 | `resources.stickers` | `stickers` | 内联；wake+continuity；`fold:auto` |
| `core-stickers`（实时） | resources | 171 | `resources.sticker-hint` | `sticker-hint` | 内联；wake+continuity；`fold:full` |
| （新增 P1） | — | — | `resources.catalog` | `catalog` | pull 目录 |
| （手推） | snapshot | 900 | `snapshot.messages` | `messages` | 内联；装配前构建 |
| （手推） | snapshot | 1000 | `snapshot.media` | `media` | 内联；异步渲染 |
| `core-turn` | actions | 90 | `actions.turn` | `turn` | 内联 |
| `core-actions` | actions | 95 | `actions` | `actions` | 顶层节；`sectionAttrs` 产出 `mode`；自身正文为空 |
| （拆自 `core-actions`） | actions | 95 | `actions.list` | `list` | 内联；动作清单正文 |
| `core-outbox` | actions | 150 | `actions.outbox` | `outbox` | 内联 |
| `core-now` | situation | 100 | `situation.now` | `now` | 内联；仅 context 档案 |

顶层**位次**（不是数字）：`notice → identity → persona → safety → mechanics（平台）→ style（平台）→ situation → snapshot → 插件区 → resources → actions`。

表内 `现 priority` 只做新旧对照；目标 `order` 与旧值一致（事件类节点保持 10/20/30/100/110 的稀疏序列），不重新编号。

`actions` 是唯一显式注册的组节点（它需要 `sectionAttrs` 产出 `mode`）；`notice` / `identity` / `situation` / `snapshot` / `resources` 五个组由注册表按路径自动建立，不单独注册。`memory` 组取消后，`people` 由 people 插件注册为插件区顶层节点，插件记忆行也都是顶层节点，不再有「记忆容器」这一层。

`snapshot` 放在 `situation` 之后、插件区之前：情境是本轮判断，快照是本轮材料；插件区在材料之后、能力之前；能力带只留 `resources` / `actions`。这个位次是锚点常量，不接受节点自选。

拆节点后直接解决的四个老问题：每个节点能单独开关；`attrs` 不再串台；稳定段可以自动折叠、实时提醒保持全文，不再「要么整块折叠、要么整块全文」；开关粒度与语义一致（关「表情包」不再连带关提醒）。

### 4.2 手推部件归位

| 现在 | 位置 | 归位方式 |
| --- | --- | --- |
| 消息快照 | `src/bridge.js:13990-13996` | 装配前构建 `wakeSnapshot`，`snapshot.messages` 直接渲染；删掉 `renderBlockSync` |
| 调度交代 | `src/bridge.js:14001-14004` | `notice.scheduling` 节点 |
| 媒体行 | `src/bridge.js:14008-14014` | `snapshot.media` 节点，异步 render，装配器等它 |

归位后 `wakeParts.push` 只剩一处，就是装配器自己。这也是「一次装配」的验收标志之一。

### 4.3 顶层锚点

锚点是框架常量，不进正文、不进配置；`band` 由锚点派生，用于控制台分组、lint 与 `status()`：

| 位次 | 锚点 | 放什么 | 为什么在这 |
| --- | --- | --- | --- |
| 1 | `notice` | 回填、令牌提醒、人格刷新、转达、定时、调度交代 | 先知道「这轮发生了什么」，再读规则 |
| 2 | `identity` | 身份、角色、会话令牌、初始指令 | 先知道「我是谁」 |
| 3 | `persona` | 人格卡（预设通道，不出标签） | 人格紧接身份；顺序只影响控制台树 |
| 4 | `safety` | 边界 | 规则先于情境 |
| 5 | `mechanics` | 平台机制说明（平台资产） | 平台习惯，按平台投影 |
| 6 | `style` | 平台语感（平台资产） | 同上 |
| 7 | `situation` | 积极性、状态、唤醒、表情提醒、时间 | 本轮才成立的事实 |
| 8 | `snapshot` | 消息快照、媒体 | 本轮材料 |
| 9 | 插件区 | 插件顶层节点（人物、记忆、工具） | 材料之后、能力之前；按 `pluginId`，不设上限 |
| 10 | `resources` | 技能、表情资源、pull 目录 | 最后读「这轮有什么可用」 |
| 11 | `actions` | 动作清单、回合、发件箱 | 以「能做什么」收尾 |

锚点表就是读序本身：**事件 → 指令 → 平台 → 情境 → 材料 → 能力**。一条硬规则：顶层位置只由锚点决定，任何节点（包括框架自己）都不通过数字插队；插件要么进插件区，要么挂到锚点内部（append），没有第三种。

**为什么不做来源容器**（`<bridge>` / `<platform>` / `<plugins>`）：真实会话里 `<bridge>` 会占 44%、`<platform>` 占 56%，`<plugins>` 为 0——所谓「三段」实际只切成「平台 / 非平台」两段，顶层混轴没有解决；动作清单会被埋到 44% 处；`<plugins>` 更是跨来源父节点，正好违反 R2。分段留在锚点顺序里，不另套壳。

---

## 5. 平台：资产与节的归属

先回答「凭什么平台能注册节点」：平台和插件在模型里都是**来源**，来源只负责自己那棵子树。`mechanics`/`style` 是平台自己的内容，所以顶层节点由平台声明，核心不感知。

### 5.1 P0：顶层归平台，节仍在正文里

`profiles/platforms/<id>/platform.yml` 新增静态声明（纯数据，不引入平台代码）：

```yaml
prompt:
  assets:
    mechanics: { file: mechanics.md, fallback: mechanics.default.md, profiles: [wake] }
    style:     { file: style.md,     fallback: style.default.md,     profiles: [wake] }
  contract:            # 仍按「资产 → 节名」声明，校验平台自己的文件
    mechanics: { required: [platform-shape, identity-rule, content-shapes], recommended: [rare-shapes] }
    style:     { recommended: [anti-ai, agency, when-to-speak, no-host, openers, pacing, quoting, stickers, presence, memory-hygiene, learn-from-group] }
```

- 资产键（`mechanics` / `style`）就是**锚点名**，位次由 §4.3 固定（5、6），平台不能改；`profiles` 由平台声明。原来写在 `contract.style.maxChars` 的 8000 与 `assets.style.order` 一并删除：上限能力没了，位次也不归平台管。`behavior.prompt: style.md` 挪进 `prompt.assets.style.file`——它是提示词资产，不是行为开关；行为面板仍编辑同一个文件。
- **P0 的装载器仍是「整段」**：平台声明两个顶层节点，`render` 返回资产文件渲染后的整段文本（含节标签，与现在逐字节一致）；节不是注册节点，不能单独开关。核心不再注册 `core-mechanics` / `core-style`，`source` 从 P0 起就是 `platform:<id>`，避免 P1 再翻一次归属。两个平台顶层节点 `fold:'auto'`：台账键就是 `mechanics` / `style`，与旧的资产名相同，缓存可以延续；`autoFold=false` 时它们转全文，和其他 `auto` 节点一致。
- 这不算 D3 的「节节点化」：P0 变的只是顶层节点的归属（谁声明 `mechanics`/`style`），节的正文、标签、顺序都不动；节在 P1 才成为可单独管理的节点。
- **多平台命名空间**：平台来源注册为 `platform:<id>`，一次装配只投影当前会话的那一个平台；`id` 在其命名空间内唯一，配置覆盖按路径跨平台共用。两个平台可以都定义 `mechanics`/`style`，因为同一时刻只出现一个；正文标签相同，对模型就是同一个位置。

### 5.2 P1：节升级为节点（静态声明，不扫文件）

- `platform.yml` 增 `prompt.sections`（或 `assets.<name>.sections`），**显式列出**要注册的节名、顺序、`section`（默认 `true`）、`mode`（`inject`/`pull`）；装载器按声明静态注册子节点，**不扫目录、不做 watcher**。
- 节的正文从同一个资产文件按解析结果取；`<resident>` → `inject`、`<ondemand>` → `pull`；变量渲染沿用 `prompt-compose`。契约仍按「资产 → 节」校验，错误能指到文件与节名；缺 `required` 节 → 平台页/控制台报错、装配继续（该节缺失可见，不静默）。
- **为什么不是核心包装 `<platform>`**：那是跨来源父节点（核心建、平台填），正好违反 R2；为平台开一次例外，就等于承认「平台是二等来源」。
- **为什么不是运行时扫描**：扫描把「文件里有什么」变成「这次装了什么」，顺序、开关都不可复现；静态声明让平台结构可评审、可 diff。
- 迁移面：`bridge.js:3909` 的 `platformPromptFor`、`:7220` 的 `checkContract`、`RULE_SECTIONS` 被节点化装载与 pull 目录取代；`mechanics.default.md` / `style.default.md` 继续作 fallback 种子。

---

## 6. 人格：注册表里的 preset 域

- `persona` 节点：`source='persona'`、`delivery.channel='preset'`、`delivery.fold='full'`、`when={profiles:['wake']}`、`enabled` 沿用现在 `promptBlocks['core-persona']` 的值（当前未写即默认开）。节点没有 `maxChars`；人格卡长度由全局 `prompt.personaInjectChars`（默认 8000，1000–20000）截断，该配置不是节点属性。
- 装配时从 `bridge-context` 里剔除，交给执行体通道；树里照常显示、统计、开关。`render` 返回卡文本只为统计，**任何路径都不得把它的正文拼进 `bridge-context`**（用一条测试锁死）。
- 隔离域：`persona` 的 `id` 是保留名，插件/平台不得注册同名节点；人格配置仍走 `identities/`，节点只承载「开关」。
- **provider 路径不受影响**：soulkit 等插件仍用 `ctx.persona.register({ contract:'persona-provider/1' })`（`src/plugins/host-api.mjs:89-90`）提供人格卡，nexus 仍走 `externalPersonaProvider`（`src/bridge.js:638`）与 `roleInjectEnabled`（`:489-509`）。`persona` 节点的 `enabled` 继续充当人格卡注入总开关（沿用今天 `promptBlocks['core-persona'].enabled` 的语义）；`render` 若取到 provider 文本只用于统计，正文仍不得进 `bridge-context`。provider 注册不是节点注册，插件不需要、也不得注册 `persona` 节点。

---

## 7. 插件：同一套注册表，没有兜底组，也不许插入

```
ctx.prompt.register({
  id: 'memory-notes',              // 自己起名，投影内唯一；或在自己的顶层下用点分
  parent: null,                    // null = 顶层，自动进插件区
  render: () => notesText(),
  when: { profiles: ['wake'] },
});
```

要贴近某个核心段，用挂载（append），不用数字：

```
ctx.prompt.register({
  id: 'weather',
  parent: 'situation',             // 挂到核心锚点：在 situation 自有子节点之后
  render: () => weatherText(),
});
```

投递策略用同一套 `delivery`，默认 `full`：

```
ctx.prompt.register({
  id: 'digest',
  delivery: { fold: 'auto' },      // 进系统台账：内容不变就折叠，30 次唤醒强刷
  render: () => digestText(),
});

ctx.prompt.register({
  id: 'inbox',
  delivery: {
    fold: 'custom',
    deliver: (ctx, text) => inboxHasNew(ctx) ? 'full' : 'omit',
    afterDeliver: (ctx, plan) => markInboxSeen(ctx, plan),
  },
  render: () => inboxText(),
});
```

- **插件默认 `full`。** 只有显式声明 `auto` 或 `custom` 才参与折叠；`auto` 的台账键是节点 `id`，指纹、强刷窗口、`autoFold` 全部沿用全局规则，插件不能自带阈值。`custom` 只返回三态，引用替换与省略由系统执行；插件需要提交已读时用 `afterDeliver`。
- **投递策略也是注册期校验的一部分**：`fold` 越界、`custom` 缺 `deliver`、非 `custom` 却带 `deliver`/`afterDeliver` → 该插件整棵子树不加载并报错（插件错误隔离，不影响核心与其他插件）。

- **插件顶层节点一律进插件区**（`snapshot` 之后、`resources` 之前），按 `pluginId` 字典序；插件不声明、也不接受 `order`。区内可用 `after` 声明排在另一插件之后；断链/成环回落 `pluginId` 序并告警。不设数量上限，永不因「位置排不下」丢节点。
- **可选挂载**：`parent` 只能指向内容锚点 `situation` / `snapshot` / `resources`；挂载发生在锚点自有子节点之后，按 `pluginId`、`id` 排序。不能挂 `notice`/`identity`/`safety`/`actions`、平台锚点（`mechanics`/`style`）、`persona` 或别的插件；不能改核心子节点之间的顺序。未解析的 `parent` → 回落插件区 + `layout` 警告。
- 插件可以注册顶层节点，也可以在**自己的**节点下建子树；子节点的 `order` 缺省 1000，同值按 `id`，不需要人工协调。
- 约束与核心完全一样：`id` 唯一、父存在且同 owner（合法挂载除外）、深度 ≤3、`source` 由内核填。`tag` 由 `id` 末段派生；顶层 `tag` 不得与保留名冲突，也不得与已投影的顶层标签重复。
- 卸载插件 = 摘掉它注册的整棵子树 + 配置里这些 `id` 的行（`enabled` 行随节点消失，允许残留，启动时忽略并清理）。
- 冲突处理：重复 `id` 或顶层 `tag` 冲突在**加载期**判定，**该插件整棵子树不加载**，控制台红条给出双方 `source` 与 `id`，其他插件与核心照常；核心注册冲突 = 启动失败。没有「后注册者跳过、其余照发」的运行时半投影。
- 三个已注册提示词块的插件都要迁移：`builtin-plugins/memory/index.mjs:38` 的 `memory` / `into:'memory'` 改成顶层 `memory-notes`；`builtin-plugins/slang/index.mjs:184` 的 `slang` 改成顶层 `slang`；`plugins/soulkit/index.mjs:288` 的 `soulkit` 改成顶层 `soulkit`。`<memory>` 组同时取消，`<people>` 升为顶层；因此插件记忆行不再挂在 `<memory>` 内，全部进插件区，按 `pluginId` 排序（`memory` 在 `soulkit` 前）。这会改变含插件时的正文，属于已拍板的预期差异（§10.1 验收按段核对，不再要求逐字节相同）。
- **删除 `decorates` / `overrides`**（已拍板）：两者都在改别人正文；`disable` 还与用户开关语义打架（界面显示开启、实际被插件关掉）。删了缺什么：要加内容就注册自己的顶层节点；要关某节点由用户关，或生产者按配置自己返回空。将来真需要「用户级补丁」按用户节点另设计，不恢复成插件通道。
### 7.1 插件提示词 API 迁移（破坏性）

**这是换单位，不是给旧接口加别名。** 所有注册过提示词块的插件都要改，`plugin.json.apiVersion` 从 2 升到 3；kernel 遇到 2 直接拒绝加载并报「插件 API 版本过旧，请升级插件」，不静默降级。

| 旧 | 新 |
| --- | --- |
| `ctx.prompt.registerBlock({ ... })` | `ctx.prompt.register({ ... })` |
| `tag` / `into` | 删；顶层节点自己就是一个标签，挂载用 `parent` |
| `priority` | 删；顶层进插件区按 `pluginId`，子树用 `order` |
| `timing` | 删；`on-event` / `on-change` 本来就是块自己按上下文返回空，不参与过滤 |
| `maxChars` | 删；节点输出多少投多少，要限制由插件在 `render` 里自己截断 |
| `profiles` | 并入 `when.profiles` |
| `label` | 保留 |

manifest 同批改：

- `plugin.json.prompt.blocks` 只允许 `{ id, label, when }`；`when` 与节点声明同 schema，只认 `profiles` / `reasons`。`tag` / `into` / `priority` / `timing` / `maxChars` 出现即报错——现在 `manifest.mjs:122` 把 `maxChars` 当必填，必须先改掉。
- `plugin.json.prompt` 顶层只允许 `blocks`；`decorates` / `overrides` 删除。
- `manifest.mjs` 的 `API_VERSION` 从 2 升到 3；`kernel.mjs:692-714` 的「manifest 声明 id = 实际注册 id」比对保留，字段改新 schema。
- `host-api.mjs` 的 `ctx.prompt` 只保留 `register` / `unregister` / `status`；`registerBlock` 删除，不设兼容包装。

三个已知的迁移对象（缺一个都会加载失败）：

| 插件 | 现状 | 迁移 |
| --- | --- | --- |
| `builtin-plugins/memory` | `id:'memory'`、`tag:'memory-notes'`、`into:'memory'`、`timing:'on-change'`、`priority:210`、`maxChars:inject().maxChars`（`index.mjs:38-48`） | `id:'memory-notes'`、顶层、`when:{profiles:['context']}`、删 `into/timing/priority/maxChars`，截断留在插件内；`plugin.json` 同步 |
| `builtin-plugins/slang` | `id:'slang'`、`timing:'on-change'`、`priority:110`、`profiles:['context']`（`index.mjs:184-191`，无 `into`） | 顶层 `slang`、`when:{profiles:['context']}`、删旧字段；`plugin.json` 同步 |
| `plugins/soulkit` | `id:'soulkit'`、`into:'memory'`、`timing:'on-change'`、`priority:200`、`maxChars:2000`（独立仓库 `index.mjs:292`；安装副本 `index.mjs:284`） | 顶层 `soulkit`、`when:{profiles:['context']}`、删旧字段；`ctx.persona.register(...)` **不动**；独立仓库发 0.3.3，安装副本同步升级 |

soulkit 有两个落点：独立仓库 `qq-bridge-soulkit`（0.3.2）与 nexus 实际加载的 `plugins/soulkit`（0.3.0，被 `.gitignore` 忽略）。两处都要改、都要纳入验收；只改独立仓库，运行中的副本仍是旧 API。三个 `plugin.json` 的 `apiVersion` 都升到 3，`prompt.blocks` 里的 `tag` / `into` / `priority` / `timing` / `maxChars` 全部删除；soulkit 两个落点的 `plugin.json` 都要同步。

- 影响面：`src/plugins/prompt-blocks.mjs` 的 `validateDecorate`/`validateOverride`、`applyPipeline` 的 decorate/override 分支、`src/plugins/manifest.mjs:134-166`、`src/plugins/kernel.mjs:820/829`、`docs/spec/PLUGIN_KERNEL.md:74,87`、`docs/design/PLUGIN_SYSTEM_SPEC.md:61,96,132,191`、`scripts/test-manifest-prompt.mjs`。全仓库目前没有插件使用 `decorates` / `overrides`。

---

## 8. 配置与数据迁移

### 8.1 配置面

```json
"prompt": {
  "totalWarn": 20000,
  "autoFold": true,
  "refreshWakes": 30,
  "personaInjectChars": 8000,
  "nodes": {
    "resources.stickers": { "enabled": false }
  }
}
```

- `prompt.nodes.<id>` 只接受 `{enabled}`；`order`/`when`/`parent`/`maxChars` 等键 → 启动报错（指出该属性由开发者定义，或该能力已移除）。`required` 节点写 `enabled:false` → 同样报错；组节点（`notice` 等）允许写 `enabled`。
- 未知节点 `id` → 启动警告并忽略（插件可能暂时未加载），不阻断启动；结构性键的错误才是致命的。
- `prompt.totalWarn`（整数，默认 20000）：装配后总量的唯一阈值；`limits.promptBlocks.*` 删除。
- `prompt.autoFold`（布尔，默认 `true`）：自动折叠总开关。`false` 只把 `auto` 节点强制全文，`custom` 节点照自己的判定（人格刷新不会被强制成每轮全文）。
- `prompt.refreshWakes`（整数 1–10000，默认 30）：距上次全文达到这么多次唤醒后，下一次强制全文；`autoFold=false` 时无意义。12 小时的兜底窗口是内部常量，不配置。
- `prompt.personaInjectChars`（整数 1000–20000，默认 8000）：人格卡注入上限。provider 卡在树外，这是唯一保留的全局长度配置；它不是节点属性，不参与 `prompt.nodes`。
- `behaviorPrompt.injection` 与 `promptDelivery.*` 整组删除：平台投递固定为 `auto`，逐资产 `full/auto/off` 并入 `autoFold` + 节点 `enabled`。

### 8.2 同一批的数据迁移（旧键不存在）

按 `docs/spec/DEVELOPMENT_RULES.md` §3：数据与代码同批改。旧键不进入新代码的 schema，不做检测、不写迁移脚本、不提供「旧键 → 新键」提示；改完之后旧键就是非法配置，按通用未知键处理。

- `config.json`：在同一个提交里直接改成新结构（`prompt.*` 与 `prompt.nodes.*`）；`promptBlocks`、`limits.promptBlocks`、`promptDelivery`、`behaviorPrompt`、节点级 `maxChars` 不再被读取，也不出现在代码、文档示例或报错文案里。
- 人格上限：`personaInjectChars` 取当前实际值（`config.json` 现为 6000）；不保留旧键读取路径。
- 折叠台账：新文件 `state/prompt-structure.json`；旧 `state/prompt-block-state.json` 不读、不迁移，按缓存丢弃。
- 按块台账 `state/prompt-budget.jsonl`：P0 起新记录用节点 `id`；旧行不参与当前统计，也不做格式转换。
- `profiles/platforms/<id>/platform.yml`：同批改成 `prompt.assets`（P0）与 `prompt.sections`（P1）；旧的 `assets.*.order` / `assets.*.maxChars` 不识别。

### 8.3 命名与符号

- 功能名：**提示词结构**（prompt structure）。「注入块 / 块 / 槽位」退役；「注入」只保留为 `delivery.mode=inject` 的技术描述。
- 模块：`src/plugins/prompt-blocks.mjs` → `src/plugins/prompt-nodes.mjs`（注册表）；新增 `src/runtime/prompt-tree.mjs`（建树/校验）、`src/runtime/prompt-assemble.mjs`（装配与包装）；`src/runtime/prompt-assembly.mjs` 的拍平装配退役。
- API：`ctx.prompt.register` 取代 `ctx.prompt.registerBlock`；`renderProfileSync` / `renderBlockSync` → 一个 `assemble()`；`decorate` / `override` 删除。
- 文案：控制台「注入块」→「提示词结构」；「槽位」一词全仓库消失；日志 `[plugins] 注入块` → `[prompt] 节点`。

---

## 9. 控制台

### 9.1 目标

**一张树形表 + 预览**，全局字段与表格同卡；不设左树右详情，也不单设概览卡。页面只回答两件事：这轮会投什么、哪些能关。

### 9.2 形态（P1，可启停）

- **单页单表**，六列：节点 / 启用 / 来源 / 类型 / 回合 / 投递。删除类别、上限、本轮实际、状态、最近、分页与列排序。
- **节点列**是树列：名称 + `id` 副标题 + `节 / 内联 / 预设` 徽标；子节点缩进。插件顶层行带「插件区」徽标与左边线，不建虚拟父节点。
- **启用列**直接用项目自带的 `field-switch`（§9.4），不新写开关样式。
- **来源列**：核心 / 平台 qq / 插件 memory / 人格；**回合列**每个 `profile` 一个标签（`唤醒`、`续接`、`上下文`），不合并成「唤醒+连续」。
- **结构与投递列**：位次（顶层锚点名 / 插件区 / 父内 `order`）+ 投递徽标（`自动折叠` / `全量` / `自定义`）。折叠节奏是全局的，行内只显示策略，不提供每节点阈值。
- **开关范围**：深度 ≤2 且非插件内部。插件顶层可关，插件内部只读（标「由插件管理」，懒加载展开）；必填节点锁定（`required` 锁徽标 + 提示「契约要求出现」）；组/节关闭 = 闸门，子树保留自己的开关值但控件禁用并标「上级已关」。
- **深层节点**只读；本页数据量小可以一次取全，组件仍保留 `lazy` 能力（给未来插件内部或平台节）。
- **默认全部折叠**：只显示顶层行，子节点按需展开；工具栏「展开全部 / 折叠全部」。搜索与筛选保留命中项的祖先，没命中的分支隐藏；无结果显示空态。
- **保存**：节点开关与四个全局字段一起 dirty，顶部「保存」一次提交；成功后用返回的树重绘并显示保存时间；失败显示字段级错误，不部分应用。
- **计数**：表格工具条只报 `共 N 个节点`；可启停、已关闭、插件数看表内的开关与来源标签，不再单开概览卡。最近一轮字数/告警放预览卡，不进表格行。
- **预览**：保留文本预览 + 本轮明细平表；不切页签、不另开栏。
- **折叠与预算卡**：总量告警阈值（number）、自动折叠（switch）、强刷窗口（number，`autoFold=false` 时禁用并说明「关闭自动折叠后不使用」）、人格注入上限（number，1000–20000）。
- **不设详情面板**：开发者定义的信息进副标题与 `title`；用户可调的只有节点开关和四个全局字段。

### 9.3 接口

```
GET  /api/prompt/tree?profile=wake
     → { profile, totalWarn, autoFold, refreshWakes, personaInjectChars, stats, nodes: [...] }

PATCH /api/prompt/config
     { totalWarn?, autoFold?, refreshWakes?, personaInjectChars?, changes?: [{ id, enabled }] }
     → { ok: true, tree: {...} } | 422 { error, details: [{ id, reason }] }

GET  /api/prompt/preview?key=…&profile=…
     → { text, report, chars }
```

- 节点字段：`id / parent / depth / source / label / tag / section / profiles / reasons / anchor / order / fold / required / enabled / switchable / switchReason / hasChildren`；不含本轮统计。
- `switchable` 由后端按「深度 + 来源 + required」计算，页面不硬编码策略；策略调整只改后端。
- `PATCH` 原子校验：未知 `id`、`required` 节点、插件内部节点、越界数值 → 422，整批不写；成功后返回新树。
- `/api/prompt-blocks` 删除，不保留旧路由（未发布，不留兼容层）。P1 开放单节点 `enabled` 与四个全局字段；多选批量启停、结构 lint 在 P2。

### 9.4 组件

- 表格组件增加 `tree` 模式，不另写一套初始化：`dataTableHtml({ ..., tree: {...}, pager:false })`，`initDataTables` 按 `data-tree` 分派。
- 选项：`rowKey='id'`、`childrenKey='children'`、`hasChildrenKey='hasChildren'`、`defaultExpandDepth=0`（全部折叠；页面工具栏给「展开全部」）、`indent=18`、`lazy`、`load(row, resolve)`、`cascadeSelect`（默认 `true`，对应 Element Plus `checkStrictly:false`）。
- 行数据用 `{ id, cells, children?, hasChildren? }`；树列由组件插入缩进与展开箭头，其余单元格仍由页面给 HTML。
- 无分页、无列排序；筛选/搜索保留祖先；懒加载子节点到达后按父节点选择状态补齐（本页不用多选，组件能力保留）。
- 样式进 `components/table/table.css`（`.data-table--tree`、`.tree-toggle`、`.tree-zone`），页面不新增 `#pbTable` 硬编码规则。

---

## 10. 分期与验收

批次粗、验收硬；每批独立可回滚，跨批不并行。每批都按 `DEVELOPMENT_RULES`「代码与文档同批」。

### 10.1 P0 模型与投递（输出结构基本不变）

范围：

- 节点注册表（`prompt-nodes.mjs`）+ 建树/校验（`prompt-tree.mjs`）+ 一次装配（`prompt-assemble.mjs`），所有权封闭；
- P0：33 个 P0 节点（核心 27，含显式注册的 `actions` 节；另有人格 1、平台 2、插件 3）+ 5 个自动组节点 = 38 个树行，加根 39；P1 再加 `catalog` 与平台节节点，行数另算。`notice.scheduling` 与 `snapshot.messages` / `snapshot.media` 三处手推已计入核心；
- 顶层锚点序列 + 插件区；`section` 三规则；`when` 合并（删 `timing`）；
- 删节点级上限与总量裁剪（`fit`/`perBlockDefault`/`total` 裁剪），只留 `totalWarn` 告警；
- **统一投递**：`fold: auto|full|custom`；`auto` 走系统台账（键改为节点 `id`）；`custom` 提供 `deliver` / `afterDeliver`；全局 `autoFold` 与 `refreshWakes`；表情包拆 `resources.stickers`（auto）/ `resources.sticker-hint`（full）；人格刷新改 `custom`；
- 删 `into`/`decorate`/`override`；
- `config.json` 同批改键；旧键（含 `promptDelivery`、`limits.promptBlocks`）启动报错；按块台账改节点 `id`；
- 人格从合成行改为 `persona` 节点（preset 通道，正文不出现）；
- 平台 `mechanics`/`style` 顶层归 `platform:<id>`（节仍在正文里，`fold:auto`）；
- 内置与外部插件改为顶层：`memory-notes` / `slang` / `soulkit`（插件区）；`memory` 组取消，`people` 由 people 插件注册到插件区。

不做：平台节节点化（P1）、pull 目录与 `delivery.mode`（P1）、控制台树形页（P1）、结构 lint 与批量启停（P2）。

验收：

- `node scripts/test-prompt-*.mjs` 全绿；`test-core-prompt-blocks.mjs`、`test-platform-prompt.mjs`、`test-manifest-prompt.mjs`、`test-agent-token-guard.mjs` 全绿；
- `node scripts/verify.mjs` 与 `node scripts/verify-adaptation.mjs` 全绿；
- **原有 golden 仍逐字节相同**：`scripts/fixtures/wake-prompt-golden.json`（2,880 字）不含 `<memory>` / `<people>` 与插件内容，P0 后正文不变。`people` 由插件注册到插件区的输出另建 fixture（有在场人物 + 三个插件启用），逐段核对，差异只允许「`<memory>` 包裹消失、`people` 进插件区、插件行按 `pluginId` 排序」。表情包拆分在稳定段/实时段都为空时不产生正文差异，非空时按段核对；
- **折叠行为与今天一致**：`mechanics` / `style` / `resources.stickers` 在指纹不变、未到强刷窗口时出引用；正文变化、达到 `refreshWakes`、超过 12 小时或台账失效时出全文；`autoFold=false` 只把这些 `auto` 节点转全文，`notice.persona-refresh` 仍按版本判定（未变化时 `omit`，不被强制成每轮全文）；`prompt.refreshWakes` 改小后下一次即生效；
- **表情包拆分不改变正文**：稳定段与实时提醒仍按原顺序、原空行连接；关 `resources.stickers` 不影响 `sticker-hint`，关 `sticker-hint` 不影响稳定段；
- 新 fixture 覆盖三处归位：有快照 + 媒体 + 调度交代的会话，逐段人工比对，差异只允许「节点顺序按锚点/`order` 归位」；
- 顶层顺序与 §4.3 锚点表一致；插件区在 `snapshot` 与 `resources` 之间且按 `pluginId`；
- 装配代码里没有「系统标签优先」分支，也没有任何 `maxChars` / `fit` / 总量裁剪路径；
- `prompt.personaInjectChars` 生效：设为 1000 时卡片截到 1000 字、设为 20000 时完整；`/api/roles` 的 `limits.injectMaxChars` 与配置一致；`persona.enabled=false` 仍完全不注入；
- `/api/prompt/preview` 与真机投递字节相同（P1 页面验收前先保证预览接口本身不另算一套）；
- 跨来源 `parent` 注册被拒且错误可读；`parent` 指向核心锚点的 append 顺序正确；插件顶层声明 `order` 被拒；`after` 断链/成环回落 `pluginId` 序并在控制台告警；
- 配置写 `order` / `maxChars` 被拒；旧 `promptBlocks` / `promptDelivery` / `limits.promptBlocks` 启动报错；`autoFold` 非布尔、`refreshWakes` 越界被拒；
- 插件冲突（重复 id / 顶层 tag）只让该插件不加载，其余节点照发；核心冲突启动失败；
- 真实会话 token 增量 ≤ +1%（P0 只多三个插件顶层标签与一个 `sticker-hint` 节点，且仅在内容出现时产生；`people` 少一层 `<memory>` 包裹，净字数略降）。

### 10.2 P1 来源归一与控制台

范围：平台节静态声明并注册为子节点；`resident/ondemand` → `delivery`；contract 按节点校验；`resources.catalog` + pull 目录；**控制台树形页（启停 + 四个全局字段）**；旧 `/api/prompt-blocks` 页面下线。

验收：

- 平台切到无资产/资产不全时，契约错误可读、不静默丢节；
- pull 目录能让模型取到 `rare-shapes` 等低频节（真机走一次 `admin get_prompt`）；
- 折叠行为与 P0 一致（台账键已是节点 `id`，不再有第二次迁移）；
- 控制台 1440/1180/760 三档截图核对：五列、树缩进、插件区标识、默认全部折叠、展开全部可用；1440 下列不溢出；
- 开关：第二级可关、插件顶层可关、插件内部与第三级只读、`required` 锁定；关组后子树控件禁用但保留自身值；重新打开后子项恢复原值；
- 四个全局字段可改、`autoFold=false` 时强刷窗口禁用；保存一次 PATCH 原子生效，非法值/不可关节点返回 422 且界面显示具体行；
- 搜索与筛选保留祖先、无结果空态正常；无分页、无「本轮实际/状态/最近」列；
- 同一会话正文与 P0 相比只多平台节标签（逐字节比对）。

### 10.3 P2 编辑体验与 lint

范围：结构 lint（必填缺失、同名、深度、插件冲突余留）；控制台多选批量启停（级联选择）；可选 `prompt.overflow`；可选详情抽屉/取用入口展示。

验收：

- lint 在控制台与启动日志各有一处可见结果；
- 批量启停原子生效，失败整批不写；
- 缓存结论不变：没有新的稳定域字段，没有按缓存重排；
- 不新增节点级预算、折叠阈值或结构编辑能力。

---

## 11. 文档去向

| 现在 | 处置 |
| --- | --- |
| `docs/spec/PROMPT_STRUCTURE.md` | P0 同批按本文重写（唯一现行契约），吸收 `PROMPT_BUDGET.md` 的预算/折叠两节 |
| `docs/spec/PROMPT_BUDGET.md` | 并入新 spec 后归档 |
| `docs/design/PROMPT_STRUCTURE_SPEC.md` / `_PLAN.md` | 进 `docs/archive/`（过程稿） |
| `docs/design/PROMPT_BLOCK_LAYOUT.md` | 进 `docs/archive/`（被本文取代） |
| `docs/guides/PROMPT_BLOCKS.md` | 重写为 `docs/guides/PROMPT_STRUCTURE.md`（怎么用、怎么加节点） |
| `docs/spec/PLUGIN_KERNEL.md` / `docs/design/PLUGIN_SYSTEM_SPEC.md` | 删 `decorates`/`overrides` 声明与 `ctx.prompt.decorate/override` 接口 |
| `docs/design/PROFILE_INJECTION_CONFIG.md` | 已在档案区，保持 |
| `docs/README.md` | P0 同批跑 `node scripts/docs-index.mjs`（不手写索引） |

本文在 P0 实施前是设计契约；P0 落地时它的内容进 spec，本文归档。原因：仓库规则要求 spec 与实现同批，设计稿不能长期与代码并存。

---

## 12. 不做清单（防止滑向过度设计）

- 不做节点级提示词上限、不做按节点裁剪、不做「切不出边界就整节省略」——本次已经删掉，不要以「可控」为名加回来（§2.6）。
- 不做顶层全局数字 `order`、不做插件默认 `order`、不做「同值后注册者跳过」——排序不是可耗尽资源，也永远不是丢弃理由（§2.3）。
- 不做跨节点插入（`into`）、只读引用（`ref`）、跨来源装饰/覆盖（`decorate`/`override`）。
- 不做来源分段容器（`<bridge>` / `<platform>` / `<plugins>`）：分段是锚点顺序，不是嵌套。
- 不做宿主声明的扩展点（`accepts` / slot），除非出现「多个插件必须共同填一个区域」的真实需求。
- 不做提示词版本库 / label / 灰度发布（单实例，没有发布态问题）。
- 不做通用模板引擎 / 条件表达式语言（`when` 两个字段够用）。
- 不做任意深度、不做 DAG 多挂载。
- 不做控制台 AST 编辑 / 节点代码编辑（插件走代码，用户只调开关）。
- 不做按节点的折叠阈值、不做独立的 pull 权限（全局阈值 + 节点 `enabled` 够用）。
- 不做节点级 `autoFold`、不做每节点强刷窗口、不做按节点配置投递节奏——`totalWarn` / `autoFold` / `refreshWakes` / `personaInjectChars` 四个全局字段 + 代码里的 `fold` 策略够用（§2.5、§2.9）。
- 不做缓存驱动的排序/稳定域（§2.8 已证不成立）。
- 不兼容旧 `/api/prompt-blocks`、旧 `promptBlocks` 键、旧 `resident/ondemand` 装配结构（未发布，直接换）。

---

## 13. 决策记录

### 13.1 已定（2026-12-07 十八条，本稿沿用）

| # | 决定 | 本文落点 |
| --- | --- | --- |
| 1 | 统一单位；树形，不拍平 | §2.1–§2.3 |
| 2 | 系统类别与插件是同一模型的具体实现，不搞特例；插件可注册顶层节点 | §2.3、§7 |
| 3 | 核心块拆出叶子名，行为才一致 | §4.1 |
| 4 | 平台资产的节升级为节点 | §5.2（P1） |
| 5 | 改名「提示词结构」 | §8.3 |
| 6 | 树形，单表；节点行内启停，不设详情面板 | §9 |
| 7 | 移除跨节点插入：一个来源只能管自己的节点 | §2.3 |
| 8 | 属性分权：结构/行为由开发者定义、界面只读 | §2.9 |
| 9 | ~~上限可升可降、可重置~~ | **废止，见 §13.2**（§2.6、§2.9） |
| 10 | 顶层包装统一：节节点 `<tag>正文</tag>`，组输出子节点 | §2.2、§2.7 |
| 11 | 分段用功能带，不按来源分段 | §4.3 |
| 12 | ~~顶层排序只看 `order`~~；`PROMPT_TAGS` 降为保留名 | **推翻 `order` 部分，见 §13.2 / D7**（§2.3） |
| 13 | ~~插件顶层默认 `order=95`~~ | **废止，见 §13.2**（§7） |
| 14 | `snapshot` 归情境带（82） | **修正为锚点，见 §4.3** |
| 15 | ~~顶层节点渲染 `source` 属性~~ | **推翻，见 §13.2** |
| 16 | 外层保留 `<bridge-context>`，不改名 | §2.3 |
| 17 | ~~带是可见的只读属性~~ | **推翻，见 §13.2** |
| 18 | 插件跨带按节点算 | **修正为插件区，见 §7** |

### 13.2 后续修订

| 上一稿 | 本稿 | 为什么 |
| --- | --- | --- |
| 每个叶子都出标签（53 个） | 只有节出标签（P0 为 10 个框架顶层节点 + 插件节） | 可读性由顶层节承担；标签数换不回可寻址性，寻址改按 `id`（§2.2） |
| 顶层渲染 `source` / `band` 属性 | 只进 `status()`/台账/控制台 | 与「属性只表达状态」冲突；每轮多约 110 token（§2.7） |
| 平台资产节在 P0 节点化 | P0 只让平台拥有顶层节点，节在 P1 静态声明 | P0 范围可控且正文零 diff；P1 再做节（§5） |
| `volatile` 字段 + 缓存边界待议 | 不引入 | 追加式会话下顺序不影响前缀缓存（§2.8） |
| 节点级 `maxChars` + 用户可调 + 超限省略 | **全部删除**，只留全局 `totalWarn` 告警 | 每节限长维护成本高、边界互相矛盾，失败方式是整段消失；长度归生产者（§2.6、§2.9） |
| 顶层数字 `order`（10–99） | **固定锚点序列** | 有限值域装不下无限插件；撞车只能丢内容（§2.3、§4.3） |
| 插件默认 `order=95`，可自选 | **插件区，按 `pluginId`，不声明 order** | 同上；插件永远有位置，不需要人工规范数值（§7） |
| 折叠下沉到 P2、按块资产名记台账 | **P0 统一投递模型**：`auto/full/custom` + 系统台账（键=节点 `id`）+ `autoFold`/`refreshWakes`；人格仍走 `role-refresh` 自定义判定 | 折叠是平台职责，应与其他投递同层；表情包拆稳定/实时才能只折稳定段（§2.5、§4.1） |
| `<memory>` 组包裹 `people` 与插件记忆 | **取消 memory 组**：`people` 由插件注册到插件区，插件记忆行进插件区 | 容器只剩一个孩子时没有结构收益；移除后 people 与插件并列，少一层嵌套、少一个标签（§4.1、§7） |

### 13.3 待拍板项（2026-12-08 已按推荐拍板）

| # | 问题 | 结论 |
| --- | --- | --- |
| D1 | 节点是否都出标签 | **B：`section` 决定**（顶层/组恒出，叶子默认内联） |
| D2 | `source`/`band` 是否进正文 | **不进**，只进状态与控制台 |
| D3 | 平台节何时节点化 | **P0 不做，P1 静态声明**（不扫文件、不做 watcher） |
| D4 | 人格卡位置 | **注册表内 `channel=preset` 单列**，不进正文树 |
| D5 | 全局总量阈值与节点超限 | **只保留 `totalWarn` 告警；`autoFold`/`refreshWakes` 全局；没有节点上限、没有裁剪；每节点折叠策略由代码声明** |
| D6 | 配置迁移 | **同批改数据；旧键启动报错**（不写迁移脚本、不留双读） |
| D7 | 顶层顺序怎么分配 | **固定锚点序列**；`order` 只在同父内，顶层禁用 |
| D8 | 插件位置怎么定 | **插件区（snapshot 后、resources 前），按 `pluginId`**；区内可用 `after` 声明相对先后；可选挂载核心锚点（append），不声明数字 |
| D9 | 多平台同名节点 | **`platform:<id>` 命名空间**，一次只投影一个平台；标签按投影唯一 |
| D10 | 投递与折叠谁负责 | **系统统一记账/替换/强刷**；节点声明 `auto / full / custom`；人格走 `custom`，关 `autoFold` 也不强制成全文（§2.5） |
| D11 | 控制台形态 | **单表树形，五列；开关到第二级；四个全局字段；不设详情面板、分页、多选**（§9） |

### 13.4 内容细节（不阻塞实施）

1. `identity.who` 的叶子名：`who`（`self` 会与「自我」语义混淆；`identity` 与父节点重名）。
2. `actions.list` 的名字：`list`（与工具名 `act.list` 对应）；`mode` 属性由父节 `actions` 承载，叶子保持内联。
3. `persona` 的位次在 `identity` 之后、`safety` 之前（预设通道，不出标签，顺序只影响控制台树）；如果将来人格卡改为注入正文，再按「先身份后人格」复核。

---

## 附录 A：完整节点树（P0 目标，注册即真）

这棵树是 P0 后代码里**应该存在的全部节点**，不是示意。缩进即父子；`·` 后只写偏离默认的标记（回合=唤醒、`channel=context`、`mode=inject`、`fold=auto|custom`）。`[节]` = 出标签；未标注 = 内联。位次由顶层锚点决定，不进正文；插件区不是节点，不产生标签。

树里 5 个自动组节点（`notice` / `identity` / `situation` / `snapshot` / `resources`）由注册表按路径自动建立；`actions` 是显式注册的组节点，计入核心 27。P0 一共 33 个 P0 节点（核心 27 + 人格 1 + 平台 2 + 插件 3），加 5 个自动组 = 38 行，再加根 39；下图把 P1 才注册的 `catalog` 也画了出来。

```
<bridge-context>                          根（固定标签，不可关）
├─ <notice>                     [节]       核心 · 1
│  ├─ continuity               内联        续接 · 10
│  ├─ backfill                 内联        20
│  ├─ token-notice             内联        30
│  ├─ persona-refresh          内联        40 · fold:custom
│  ├─ relay                    内联        100
│  ├─ scheduled                内联        110
│  └─ scheduling               内联        500
├─ <identity>                   [节]       核心 · 2
│  ├─ role                     内联        100
│  ├─ who                      内联        110
│  ├─ session-token            内联        120
│  └─ initial-prompt           内联        仅 bootstrap · 130
├─ persona                     [预设]     人格 · 3 · 不进正文 · fold:full
├─ <safety>                     [节]       核心 · 4 · required
├─ <mechanics>                  [节]       平台 qq · 5 · 节标签在正文内（P0 注册；节 P1 节点化）· fold:auto
├─ <style>                      [节]       平台 qq · 6 · 同上 · fold:auto
├─ <situation>                  [节]       核心 · 7
│  ├─ now                      内联        仅 context · 100
│  ├─ proactivity              内联        150
│  ├─ state                    内联        190
│  ├─ wake                     内联        200
│  ├─ participation            内联        230
│  └─ sticker-nudge            内联        唤醒+续接 · 240
├─ <snapshot>                   [节]       核心 · 8
│  ├─ messages                 内联        900
│  └─ media                    内联        1000
├─ ┈ 插件区 ┈                              9 · 按 pluginId，无上限
│  ├─ <people>                  [节]       插件 people
│  ├─ <memory-notes>            [节]       插件 memory
│  ├─ <slang>                   [节]       插件 slang
│  └─ <soulkit>                 [节]       插件 soulkit
├─ <resources>                  [节]       核心 · 10
│  ├─ skills                   内联        160
│  ├─ stickers                 内联        唤醒+续接 · 170 · fold:auto
│  ├─ sticker-hint             内联        唤醒+续接 · 171 · fold:full
│  └─ catalog                  内联        P1 · pull 目录 · 180
└─ <actions>                    [节]       核心 · 11 · 属性 mode
   ├─ turn                     内联        90
   ├─ list                     内联        95
   └─ outbox                   内联        150
```

读这棵树要带上的四条（编号 `1–11` 是顶层位次，不是 `order` 值；节点后的数字才是同父 `order`）：

1. **11 个顶层位次** = 10 个框架节点（`notice` → `actions`，含 `persona`）+ 插件区；其中 9 个框架节点出标签（`persona` 走执行体预设、不出标签），插件区节点各出标签（当前 4 个）。
2. **`core-persona-refresh` 归 `notice`**：它是「人格卡更新了」的通知，不是卡本身；顶层 `persona` 只代表卡。
3. **`<people>` 是插件区顶层节点**，不是核心节点，也没有 `<memory>` 组；插件要贴近某段内容，只能进插件区（snapshot 之后）或挂到 `situation` / `snapshot` / `resources`（append）。
4. **P1 的树会多一层**：`mechanics`/`style` 下出现 `platform-shape` 等节节点（`section:true`），`resources` 下出现 `catalog`；P0 这些位置还是正文/未产出（`catalog` 节点 P1 才注册）。

---

## 附录 B：真实会话的渲染树（P0 验收基线）

样本是仓库的逐字节基线 `scripts/fixtures/wake-prompt-golden.json`（会话 `qq:group:1000000007`，原因 `bootstrap`，2,880 字）。同一段正文（正文省略为 `…`）在 P0 模型下的树：

```
<bridge-context>
  <identity>                        位次 2 · 节
    …
  </identity>
  <safety>…</safety>                位次 4 · 节
  <mechanics>                       位次 5 · 平台节（节标签是资产文本自带的）
    <platform-shape>…</platform-shape>
    <identity-rule>…</identity-rule>
    <content-shapes>…</content-shapes>
  </mechanics>
  <style>                           位次 6 · 平台节
    <anti-ai>…</anti-ai>
    <agency>…</agency>
    <when-to-speak>…</when-to-speak>
    <no-host>…</no-host>
    <openers>…</openers>
    <pacing>…</pacing>
    <quoting>…</quoting>
  </style>
  <situation>                       位次 7 · 节；孩子内联
    …
  </situation>
  <actions mode="groups">           位次 12 · 节；mode 由本节点产出
    …
  </actions>
</bridge-context>
```

**与今天逐字节一致**：`identity` / `situation` / `actions` 今天的正文由多个块拼成，块之间本来就以空行连接；P0 只是把「块」换成「内联子节点」，连接方式不变。`<mechanics>` / `<style>` 的节本来就是资产文本里的标签，P0 不动。`<actions mode="groups">` 的 `mode` 改由 `actions` 节的 `sectionAttrs` 产出（`actions.list` 只交正文），值不变。

这个会话里**没有出现**的节点（不是漏写，是条件不满足）：

| 未出现 | 原因 |
| --- | --- |
| `<notice>` 的全部孩子 | 无回填、无令牌通知、无转达/定时；`continuity` 属续接回合 |
| `persona` | 预设通道没有注入人格卡 |
| `<people>` / `<memory-notes>` / `<slang>` / `<soulkit>` | 无在场人物；插件未启用或无内容 |
| `<resources>` | 无技能、无表情资源 |
| `<snapshot>` | 空会话、无媒体 |
| `situation.now` | 这条抓取的正文没有时间行；节点属于 `context` 投影，是否出现取决于装配路径 |

续接回合的投影另算（`notice.continuity` + `situation.sticker-nudge` + `resources.stickers` 三个节点，各归自己的顶层组），不在本附录展开。

---

## 附录 C：术语

| 术语 | 含义 |
| --- | --- |
| 节点 | 注册、排序、开关、折叠、记账的单位；有 `id`、可选标签、一个 `render`；没有长度上限 |
| 节（section） | 在正文里出标签的节点；顶层与组恒为节，叶子默认不是 |
| 内联（inline） | 不出标签、只交正文的叶子；正文按 `order` 与兄弟用空行连接 |
| 锚点（anchor） | 顶层固定位次（`notice`…`actions`）；框架常量，不接受配置或节点声明 |
| 插件区（plugin zone） | `snapshot` 与 `resources` 之间的区域，插件顶层节点按 `pluginId` 排列，无数量上限 |
| 挂载（attach） | 插件顶层节点以 `parent` 指向核心锚点，append 在其子节点之后；不是插入 |
| 来源（source） | `core` / `platform:<id>` / `plugin:<id>` / `persona`；只影响归属与控制台，不影响读序 |
| 命名空间 | `platform:<id>` / `plugin:<id>`；平台内 `id` 局部唯一，按投影检查标签唯一性 |
| 带（band） | 锚点派生的读序分类（事件/指令/平台/情境/材料/能力）；内部字段，不进正文 |
| 投影（projection） | 一次装配的可见范围：一个平台、一组回合档案、已加载插件；标签唯一性按投影检查 |
| 预设通道（preset） | 内容走执行体自身的预设注入，不进 `bridge-context`；目前只有人格 |
| 折叠（fold） | 同一节点多次投递时用一行引用替代全文；由 `delivery.fold` 声明 `auto/full/custom`，系统统一记账、强刷与替换（P0） |
| 自动折叠（autoFold） | 全局开关；关闭后 `auto` 节点一律全文，`custom` 节点仍按自身判定 |
| 强刷窗口（refreshWakes） | 自上次全文投递起累计的唤醒次数；达到后下一次强制全文（默认 30） |
| 投递（delivery） | 节点正文的 `full` / `ref` / `omit` 决策；系统执行，节点可声明策略或自定义钩子 |

---

*本文写到「可以照着做」的粒度为止；函数签名、控制台组件拆分等实现细节在 P0 批次的 spec 与任务里落，不在设计稿提前锁死。*
