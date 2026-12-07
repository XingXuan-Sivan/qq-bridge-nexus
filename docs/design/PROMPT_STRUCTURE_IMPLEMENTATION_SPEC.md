# 提示词结构实施规范

> 状态：实施定稿（2026-12-08）。本文件把 `PROMPT_STRUCTURE_NODES.md` 的设计落成可编码的契约；两者冲突时以本文件为准，并同步回设计文档。范围只覆盖提示词结构、投递、配置、插件接口与控制台；不改变人格 provider、记忆 provider、平台适配器的业务逻辑。
> 2026-12-08 修订：人格注入上限改为全局配置 `prompt.personaInjectChars`（默认 8000，1000–20000），不再是内部常量；见 §11.1、§11.3。

## 1. 边界与不变量

- 核心（`src/runtime/prompt-*`）不认识 QQ、Telegram、soulkit、memory；平台差异只通过平台契约的资产与 `sectionAttrs` 进入。
- 一次装配是纯函数：读注册表、读配置、读台账，产出正文与报告；**只有 `commit()` 写台账**，发送成功后调用。
- 没有节点级字数上限、没有总量裁剪、没有 `fit`、没有按排序丢弃节点。人格卡注入上限是全局配置 `prompt.personaInjectChars`（§11.3），不是节点属性。
- 结构只有一种：根 → 顶层位次（固定锚点 + 插件区）→ 子节点；最多三层。
- 节点是唯一单位：注册、排序、开关、折叠、记账、控制台、台账都用节点 `id`。
- 删除 `into`、`decorate`、`override`、`priority`、`timing`、`maxChars`、`tag` 声明；不保留别名、不保留兼容分支。

## 2. 模块与职责

| 文件 | 职责 | 动作 |
| --- | --- | --- |
| `src/runtime/prompt-nodes.mjs` | 节点注册、字段校验、组节点元数据、来源与保留名 | 新建 |
| `src/runtime/prompt-tree.mjs` | 按 profile/reason 收集节点、建树、锚点/插件区排序、结构校验 | 新建 |
| `src/runtime/prompt-assemble.mjs` | 渲染、节规则、投递计划、包装、报告、`commit` | 新建 |
| `src/runtime/prompt-delivery.mjs` | `auto/full/custom` 计划、`autoFold`/强刷窗口、台账调用 | 新建 |
| `src/runtime/prompt-fold.mjs` | 指纹台账（键=会话+节点 id），`decide/markRendered/forget` | 改：键与签名 |
| `src/runtime/prompt-markup.mjs` | 标签/属性解析与校验 | 保留 |
| `src/runtime/prompt-vocab.mjs` | 保留名、属性取值；不再承担骨架序与 `required` | 改 |
| `src/runtime/prompt-assembly.mjs` | 旧的 contributions 分组包装 | 删除 |
| `src/plugins/prompt-blocks.mjs` | 旧的块注册表/流水线/裁剪 | 删除 |
| `src/plugins/manifest.mjs` | `apiVersion` 3；`prompt.blocks` 只收 `{id,label,when}` | 改 |
| `src/plugins/kernel.mjs` | 声明/注册比对、插件卸载、错误隔离 | 改 |
| `src/plugins/host-api.mjs` | `ctx.prompt.register`、`ctx.persona` 不动 | 改 |
| `src/role-refresh.js` | 人格卡版本追踪 | 保留接口 |
| `public/console/components/table/table.js` | 新增 `tree` 模式 | 改 |
| `public/console/pages/prompt-blocks/` | 页面改为树形表 | 重写 |
| `src/bridge.js` | 注册核心节点、装配/提交、平台资产、HTTP | 改 |

## 3. 类型

### 3.1 节点定义（注册入参）

```js
/**
 * @typedef {Object} NodeDef
 * @property {string} id            全局唯一，点分：`notice.backfill`；顶层无点
 * @property {string|null} parent   父节点 id；顶层为 null
 * @property {number} [order]       同父排序；缺省 100（插件子节点 1000）；顶层忽略
 * @property {string} label         控制台显示名
 * @property {boolean} [section]    仅覆盖默认节规则
 * @property {(ctx: PromptCtx) => string} render
 * @property {(ctx: PromptCtx) => Record<string,string|number|boolean>} [sectionAttrs]
 * @property {boolean} [required]   契约要求出现；仅核心组节点
 * @property {{profiles?: Profile[], reasons?: string[]}} [when]
 * @property {DeliveryDef} [delivery]
 */
```

- `id` 不合法、`id` 与 `parent` 不构成前缀、`render` 非函数：注册失败。
- `tag` 不单独声明：顶层 tag=`id`，子节点 tag=`id` 的最后一段；内联节点不产出标签，tag 只用于控制台与日志。
- `source`、`owner`、`depth`、`tag` 由注册表算，节点不得自报。
- `required` 只允许核心的 `identity`、`safety`、`actions`；插件/平台声明直接拒绝。

### 3.2 投递

```js
/**
 * @typedef {Object} DeliveryDef
 * @property {'context'|'preset'} [channel]   // 默认 context；preset 只允许 persona
 * @property {'inject'|'pull'} [mode]         // P0 只接受 inject；pull 为 P1
 * @property {'full'|'auto'|'custom'} [fold]  // 默认 full
 * @property {(ctx: PromptCtx, text: string) => 'full'|'ref'|'omit'} [deliver]
 * @property {(ctx: PromptCtx, plan: DeliveryPlan) => void} [afterDeliver]
 */
```

- `fold='custom'` 必须给 `deliver`；`fold!=='custom'` 时 `deliver` 必须为空。
- `deliver` 返回 `{mode}` 或字符串；未知返回值 → 该节点 `error`，不投递，报告可见。
- `afterDeliver` 只在 `commit()` 且计划为 `full`/`ref` 时调用；抛错只记日志，不影响已发正文。

### 3.3 装配结果

```js
/**
 * @typedef {Object} AssembleResult
 * @property {string} text
 * @property {number} chars
 * @property {PromptReport} report
 * @property {() => void} commit       // 发送成功后调用；预览不调用
 */
```

`PromptReport.nodes[]`：`{ id, label, source, section, tag, depth, anchor, order, status, chars, reason }`；`status` 为 `full|ref|omit|empty|off|timing|preset|error|conflict`。`report` 另含 `totalChars`、`totalWarn`、`overWarn`、`tags`、`warnings`、`conflicts`。

## 4. 注册

```js
const registry = createPromptRegistry({ coreOwner: 'core', logger });
registry.register(def, owner);              // owner: core | platform:<id> | plugin:<id> | persona
registry.unregisterOwner(owner);            // 插件停用/平台切换
registry.get(id);
registry.list({ profile });
registry.status();                          // 控制台/预览用快照
```

- 注册表按 `id` 索引，同 id 再注册：核心/平台/人格致命；插件按插件隔离（`status=conflict`，其余插件继续）。
- `unregisterOwner` 删该来源全部节点；核心来源不可注销。
- 组节点（`notice`/`identity`/`situation`/`snapshot`/`resources`/`actions`）不单独注册生产内容：建树时按路径自动建立，标签取核心常量表 `CORE_GROUPS`；`actions` 例外，它是显式组节点（要产出 `mode`）。
- 人格 `persona` 节点由核心注册：`source='persona'`、`channel='preset'`、`render: () => ''`、`when.profiles=['wake']`。

## 5. 建树与排序

### 5.1 位次

```js
const ANCHORS = [
  'notice', 'identity', 'persona', 'safety', 'mechanics', 'style',
  'situation', 'people', 'snapshot', null /* 插件区 */, 'resources', 'actions',
];
```

- 顶层节点：核心按 id 落到锚点；平台 `mechanics`/`style`；人格 `persona`；插件顶层一律进插件区。
- 插件区不是虚拟父节点：不注册、不出标签；`null` 只表示位次，排序键是 `(pluginId, id)`。
- 插件 `parent` 指向核心锚点（`notice`/`identity`/`safety`/`situation`/`people`/`snapshot`/`resources`/`actions`）时，挂到该锚点子树，排在锚点自有子节点之后，按 `(pluginId, id)`。
- `parent` 指向平台锚点、`persona`、另一个插件或不存在：回落插件区 + `layout` 警告；插件不因此卸载。

### 5.2 排序键

- 兄弟：`order` 升序 → `source`（core → platform → plugin → persona）→ `id`。
- 顶层框架节点：锚点序，不看 `order`。
- 顶层插件节点：`(pluginId, id)`。
- 同值不丢节点；没有「上限用尽」分支。

### 5.3 校验

- `id` 与 `parent` 前缀不符、成环、深度 >3、跨来源父节点（合法挂载除外）：核心/平台致命，插件隔离。
- 顶层 tag 与保留名冲突：核心/平台/人格致命，插件隔离。
- 同一投影 tag 重复：核心/平台致命，插件隔离。
- 同一投影 id 重复：同上。
- 空树、根缺失：致命，不发送空提示词。

## 6. 渲染

### 6.1 节规则

`section` 显式优先；否则：

1. 顶层节点恒为节（插件顶层也是节）；
2. 有子节点恒为节；
3. 叶子默认内联。

节输出 `<tag>` + `sectionAttrs` + 子节点正文 + `</tag>`；内联节点只输出正文。没有「单条贡献不套标签」的例外。

### 6.2 空与必填

- `render` 返回 `''`/`null`/`undefined`：该节点 `empty`，正文不出现；非必填节若所有孩子都空，整节省略。
- `required` 节点为空仍输出空节（契约要求位次存在）；报告记 `requiredEmpty` 警告。
- `persona` 的 `channel='preset'`：不渲染正文，但保留树行与统计；`enabled=false` 同时关闭人格卡注入。

### 6.3 包装

```text
<bridge-context>
{顶层节按锚点序，以换行连接}
</bridge-context>
```

- 只有一个统一包装；节与内联不再额外包装。
- 标签名、属性名、属性值走 `prompt-markup` 校验；非法标签/属性在注册期拒绝，运行期不静默改写。
- 正文中的换行、空行由节点自己负责；装配器只做 `join('\n')`，不额外插空行。

## 7. 投递

### 7.1 计划

先渲染全文，再算计划，再决定正文；渲染不因折叠跳过（`preset`/`pull` 除外）。计划：

| fold | 判定 |
| --- | --- |
| `full` | 有文本即 `full` |
| `auto` | 空 → `omit`；`autoFold=false` → `full`；否则台账 `decide` |
| `custom` | 调 `deliver(ctx, text)`；返回 `full/ref/omit` |

`ref` 的正文替换为 `和上次一样，没有变化。`；`omit` 不出现。节的正文由未 omit 的子节点组成；全空则整节省略（required 除外）。

### 7.2 台账

```js
fold.decide({ key, sessionId, nodeId, text, refreshWakes, refreshHours });
// → { mode:'omit'|'full'|'ref', fp }
fold.markRendered({ key, sessionId, plans });
fold.forget(key);   // 压缩/重置
```

- 键：`${key}\u0000${sessionId}\u0000${nodeId}`；只存 `fp`（sha256 前 16）、`at`、`wakes`，不存正文。
- `full`：无记录 / 指纹变 / `wakes >= refreshWakes` / `now - at >= refreshHours` / 记录版本不符。
- `ref`：其余；`markRendered` 对 `ref` 递增 `wakes`。
- `refreshWakes` 来自 `prompt.refreshWakes`；`refreshHours` 固定 12（内部常量，不开放配置）。
- 压缩、`/clear`、会话重建：`fold.forget(key)`；旧台账文件不迁移（键结构变了，直接重建）。

### 7.3 提交

- `assemblePrompt` 不写任何持久状态；`commit()` 在消息发送成功后调用。
- `commit()`：`fold.markRendered(...)`；每个 `custom` 节点调用 `afterDeliver`；人格刷新全文时 `roleRefresh.markSeen(...)`。
- 预览（`commit:false`）不写台账、不 markSeen；同一输入反复预览结果一致。
- 发送失败不 `commit`；下一次仍按未投递处理。

### 7.4 现有策略的落位

| 节点 | fold | 说明 |
| --- | --- | --- |
| `platform:<id>.mechanics` / `.style` | `auto` | 通道前缀 `mechanics`/`style`；空 → omit |
| `resources.stickers` | `auto` | 稳定段指纹；`ref` 只替换稳定段 |
| `resources.sticker-hint` | `full` | 实时提醒，不折叠 |
| `notice.persona-refresh` | `custom` | 版本未读 → full；否则 render 返回空 → omit；`afterDeliver` markSeen |
| `persona` | `full` | 预设通道，正文不进 `<bridge-context>` |
| 其余核心/平台/插件 | `full` | P0 不折叠 |

`autoFold=false` 只把 `auto` 改 `full`；`custom` 不受影响。

## 8. 装配

```js
assemblePrompt({
  key, sessionId, profile, reason, live,
  bootstrap, forceFull,
  platform,            // { id, assets, contract, vars }
  config,              // 已校验的 prompt 段
  now,
}) → AssembleResult
```

步骤：

1. `registry.list({ profile })` + 平台/插件已注册节点；
2. `when` 过滤（profile、reason）；未命中 → `timing`；
3. `enabled` 过滤：自身关 → `off`；祖先是组且关 → `off`（子树整段不渲染）；
4. 建树、排序、校验；冲突进 `report.conflicts`；
5. 渲染全文（`preset` 跳过正文，`pull` P1 跳过并登记目录）；
6. 投递计划与替换（§7）；
7. 包装、统计 `totalChars`/`overWarn`；
8. 返回 `text/report/commit`。

`bootstrap`/`forceFull`：强制所有可投节点 `full`（`omit`/空除外），但仍按 §7.3 提交。

## 9. 平台契约

`platforms/<id>/platform.yml`：

```yaml
prompt:
  assets:
    mechanics:
      file: mechanics.md
      fallback: |
        ...
      profiles: [wake, context]
    style:
      file: style.md
      profiles: [wake, context]
  contract:
    requires: [identity, safety, actions]
```

- P0：平台注册 `mechanics`、`style` 两个顶层节点，`source='platform:<id>'`，`fold:auto`，内容来自资产文件；缺文件用 `fallback`；两者都缺 → 该节空，不报错。
- 只投影当前平台命名空间；未激活平台不注册，故 `mechanics`/`style` 的 id 不冲突。
- `sectionAttrs` 由平台节点提供（`mechanics` 目前无属性；`style` 无）；平台不得注册其他提示词节点，不得声明 `parent`/`order`/`render`。
- P1：`platform.sections` 注册为 `mechanics`/`style` 的子节点；`resident/ondemand` 映射 `delivery.mode`；`catalog` 进 `resources`。

## 10. 插件 API v3

### 10.1 清单

```json
{
  "apiVersion": 3,
  "prompt": {
    "blocks": [
      { "id": "soulkit", "label": "soulkit 记忆", "when": { "profiles": ["context"] } }
    ]
  }
}
```

- `apiVersion` 必须等于 `3`；旧版本加载失败并给出版本提示。
- `prompt.blocks` 只允许 `id/label/when`；出现 `tag/into/priority/timing/maxChars` → 清单校验失败。
- `prompt.decorates` / `prompt.overrides` 不再存在；出现即失败。
- 清单声明的 `id` 集合必须与 `ctx.prompt.register` 注册的集合**完全一致**；多/少都失败。

### 10.2 注册

```js
export function setup(ctx) {
  ctx.prompt.register({
    id: 'soulkit',
    label: 'soulkit 记忆',
    when: { profiles: ['context'] },
    render: (c) => buildMemorySection(c),
  });
}
```

- `ctx.prompt.register` 只有 `prompt:provide` 权限可用；返回 `{ ok:true }`，失败抛错。
- 插件不能声明 `required`、`channel:'preset'`；`parent` 只能指向 `situation` / `snapshot` / `resources`，指向平台锚点、`persona`、`people`、别的插件或普通核心节点 → 拒绝。
- 插件顶层默认进插件区；`parent` 只能挂核心锚点，挂载失败回落插件区并告警，不卸载。
- 插件子节点 `order` 缺省 1000，同值按 `id`；顶层 `order` 声明直接拒绝。
- 插件停用/卸载：`unregisterOwner('plugin:<id>')`，节点与台账一起从投影消失；台账不清（重新启用后指纹还在，可继续折叠）。

### 10.3 三个插件

| 插件 | 新节点 | 迁移 |
| --- | --- | --- |
| `builtin-plugins/memory` | `memory-notes`（顶层，`when:{profiles:['context']}`） | 删 `into:'memory'`、`timing`、`priority`、`maxChars`；正文不再包 `<memory>` |
| `builtin-plugins/slang` | `slang`（顶层，`context`） | 同上；`maxChars` 无声明，正文自管 |
| `qq-bridge-soulkit`（独立仓库 + 安装副本） | `soulkit`（顶层，`context`） | 同上；`ctx.persona.register` 不动；版本 0.3.3；两处代码保持一致 |

## 11. 配置

### 11.1 目标结构

```json
"prompt": {
  "totalWarn": 20000,
  "autoFold": true,
  "refreshWakes": 30,
  "personaInjectChars": 8000,
  "nodes": {
    "persona": { "enabled": true },
    "mechanics": { "enabled": true },
    "style": { "enabled": true },
    "resources.stickers": { "enabled": true }
  }
}
```

- `totalWarn`：整数 1000–100000，默认 20000；只告警。
- `autoFold`：布尔，默认 `true`。
- `refreshWakes`：整数 1–10000，默认 30。
- `personaInjectChars`：整数 1000–20000，默认 8000；人格卡注入上限，不是节点属性。
- `nodes.<id>`：只允许 `{ enabled: boolean }`；未知 id → 启动警告并忽略（插件可能尚未安装），未知键、非布尔、试图改结构属性 → 启动失败。
- 平台资产由 `platform.yml` 的 `prompt.assets` 声明，不在 `config` 里重复；`mechanics` / `style` 作为平台顶层节点，可像其他节点一样只写 `enabled`。
- `prompt` 下其他键 → 启动失败。

### 11.2 旧键

旧键不是兼容对象：新代码里没有它们的 schema、读取分支、专用报错或迁移函数。改完后 `promptBlocks`、`limits.promptBlocks`、`promptDelivery`、`behaviorPrompt`、节点级 `maxChars` 等按通用「未知键」处理（是否拒绝由既有配置校验决定），不提供旧键提示，也不写迁移脚本。

`config.json` 在同一提交里改完：`resources.stickers` / `resources.skills` 按节点 id 写 `enabled`；人格写 `persona.enabled` 与 `personaInjectChars`（当前实际值 6000）；`prompt` 顶层写 `totalWarn` / `autoFold` / `refreshWakes`。`state/prompt-block-state.json` 不读，缓存按丢弃处理。

### 11.3 人格注入

人格卡注入上限是全局配置 `prompt.personaInjectChars`（默认 8000，1000–20000），不再是内部常量；它不是节点属性，不参与 `prompt.nodes`。`persona.enabled` 是人格卡总开关；provider 仍走 `ctx.persona`。运行时把它映射到 `roleInjectMaxChars`，`/api/roles` 的 `limits.injectMaxChars` 也读这个值。

## 12. 控制台

### 12.1 接口

```text
GET   /api/prompt/tree?profile=wake
      → { profile, totalWarn, autoFold, refreshWakes, personaInjectChars, stats, nodes: [NodeDTO] }

PATCH /api/prompt/config
      { totalWarn?, autoFold?, refreshWakes?, personaInjectChars?, changes?: [{ id, enabled }] }
      → { ok:true, tree } | 422 { error, details:[{ id, reason }] }

GET   /api/prompt/preview?key=…&profile=…
      → { text, chars, report }
```

`NodeDTO`：

```js
{
  id, parent, depth, source, label, tag, section,
  profiles, reasons, anchor, order, fold, required,
  enabled, switchable, switchReason, hasChildren
}
```

- `id` 全局唯一；`parent` = 父 id 或 `null`。
- `switchable`：`depth <= 2` 且 `source` 不是 `plugin:<id>` 的内部节点；`required` 为 false；插件顶层可关。
- `switchReason`：`required` / `plugin-internal` / `too-deep`（组可关，不在此列）。
- `PATCH` 原子：先全量校验，再一次性写 `config.json`；任一失败整批不写。
- 删除 `/api/prompt-blocks` 与 `/api/prompt-preview`；页面只调新接口。

### 12.2 表格组件

`public/console/components/table/table.js` 的 `dataTableHtml` 增加 `tree` 选项，`initDataTables` 按 `data-tree` 分派；不新增第二套初始化入口。

```js
dataTableHtml({
  columns, rows, tree: {
    rowKey: 'id',
    childrenKey: 'children',
    hasChildrenKey: 'hasChildren',
    defaultExpandDepth: 0,
    indent: 18,
    lazy: false,
    load: null,
    cascadeSelect: true,
  },
  pager: false,
  // 其余 toolbar/filters/search 不变
});
```

- 行：`{ id, cells, children?, hasChildren? }`；`cells` 仍是列 HTML，第一列由组件插入箭头与缩进。
- `defaultExpandDepth=0` 全部折叠；`1` 展开顶层；`Infinity` 全部展开。
- `lazy=true` 时，`hasChildren` 且无 `children` 的行展开触发 `load(row, resolve)`；加载失败显示行内重试，不整表报错。
- `cascadeSelect` 对应 Element Plus `checkStrictly:false`：父选子、子选父、半选态；懒加载补入的子节点按父状态补齐。本页不用多选，能力保留。
- 过滤/搜索保留祖先；无命中显示空态；不提供分页与列排序。
- 样式全部进 `components/table/table.css`，页面不写 `#pbTable` 规则。

### 12.3 页面

`public/console/pages/prompt-blocks/`：

- 五列：节点 / 启用 / 来源 / 回合 / 结构·投递；行内开关用 `inlineSwitch`（`components/form/form.js`），初始值由 `data-on` 决定。
- 默认全折叠；工具栏「展开全部 / 折叠全部」、搜索、来源/回合筛选、保存。
- 组/节行开关 = 闸门：关闭后子树控件 `disabled` 且加 `is-gated` 类；子树自身值保留。
- `required` 行开关 `disabled` + 锁徽标；插件内部与深度 >2 行只读。
- 标题区四个字段：总量告警阈值、自动折叠、强刷窗口、人格注入上限（1000–20000）；`autoFold=false` 时强刷窗口禁用。
- 保存：收集所有 `[data-node-enabled]`（含被闸门禁用但值有变化的），与初始值比较；一次 PATCH；成功后重绘并显示时间；422 显示字段级错误。
- 预览：保留文本预览 + 本轮明细平表；不显示每节点状态列，明细只在预览卡。
- 无分页、无「本轮实际/状态/最近」列。

## 13. 测试与验收

### 13.1 单元/契约

新增 `scripts/test-prompt-tree.mjs`：

- 锚点序、插件区、挂载 append、order 同值、深度、跨来源 parent、重复 id/tag、保留名。

新增 `scripts/test-prompt-delivery.mjs`：

- `auto` 首次 full、指纹不变 ref、变化 full、`refreshWakes` 边界、12h 边界、`autoFold=false`、`custom` full/omit、commit 前后状态、预览不写台账。

新增 `scripts/test-prompt-config.mjs`：

- 默认值、边界（含 `personaInjectChars` 1000/20000）、未知键、旧键不识别（无专用文案）、原子 PATCH（HTTP 层可 mock）。

新增 `scripts/test-prompt-console.mjs`：

- `treeTableHtml` 输出：缩进、`data-depth`、`hasChildren`、空 children、转义；`switchable` 规则；过滤保留祖先（纯函数部分）。

### 13.2 集成

- `scripts/test-core-prompt-blocks.mjs`、`test-platform-prompt.mjs`、`test-manifest-prompt.mjs`、`test-agent-token-guard.mjs` 全绿。
- `scripts/test-prompt-registry.mjs` 覆盖注册/注销/冲突隔离；`test-prompt-fold.mjs` 覆盖台账文件格式与压缩失效。
- `node scripts/verify.mjs`、`node scripts/verify-adaptation.mjs` 全绿。

### 13.3 真机

- golden（`wake-prompt-golden.json`，13 变体）逐字节相同；它不含 `<memory>`/`<people>`，取消 memory 组不影响。
- 新 fixture `wake-prompt-people-plugins.json`：有 `people` + memory/slang/soulkit 内容；断言 `<people>` 位次 8、插件区在 snapshot 后、无 `<memory>` 包裹。
- 折叠：mechanics/style/stickers 的 full→ref→full 与 30 次/12h 行为；`autoFold=false` 只改 auto；persona refresh 不被强制全文。
- 控制台 1440/1180/760 截图；开关、闸门、必填锁、插件内部只读、保存 422、预览与真机一致。

## 14. 迁移顺序

1. 配置：`config.json` 在同一提交改成新结构（`prompt.totalWarn/autoFold/refreshWakes/personaInjectChars` 与 `prompt.nodes.*`）；旧键不识别、不检测、不提示。`personaInjectChars` 取当前实际 6000。
2. 台账：新文件 `state/prompt-structure.json`（节点 `id` 键）；旧 `state/prompt-block-state.json` 不读、不迁移，直接按缓存丢弃。
3. 插件：先改 `builtin-plugins/memory`、`builtin-plugins/slang`，再改独立 `qq-bridge-soulkit` 与安装副本；三者 `apiVersion:3`。
4. 文档：P0 同批重写 `docs/spec/PROMPT_STRUCTURE.md`，归档旧 `PROMPT_STRUCTURE_SPEC.md`、`PROMPT_BLOCK_LAYOUT.md` 与 `docs/guides/PROMPT_BLOCKS.md`；更新 `docs/README.md` 索引（先确认他人改动）。
5. 回退：`git checkout baseline/pre-prompt-structure-2026-12-08`（三个仓库），恢复备份配置与 `prompt-block-state.json`；删除新的 `prompt-structure.json`。

## 15. 任务映射

任务清单见 `PROMPT_STRUCTURE_TASKS.md`；偏差记录见 `PROMPT_STRUCTURE_DEVIATIONS.md`。任何实现与本文的偏离必须先记偏差并获批，再改代码。
