# 提示词体系 · 实施规格（SPEC）

> 状态：📐 实施规格（2026-11-30），未动代码。
> **历史稿（2026-12-08）：已被 [`PROMPT_STRUCTURE_NODES.md`](./PROMPT_STRUCTURE_NODES.md) 与 [`PROMPT_STRUCTURE_IMPLEMENTATION_SPEC.md`](./PROMPT_STRUCTURE_IMPLEMENTATION_SPEC.md) 取代，不再作为实现依据；P0 落地时移入 `docs/archive/`。**
> 上游：[`PROMPT_STRUCTURE.md`](../spec/PROMPT_STRUCTURE.md)（设计与理由）。
> 执行计划：[`PROMPT_STRUCTURE_PLAN.md`](./PROMPT_STRUCTURE_PLAN.md)（任务清单与偏差记录）。

本文只回答一个问题：**照这份规格写代码，能不能一次写对。** 凡是「怎么做」有第二种合理写法的地方，这里给一种并写明为什么不用另一种。

---

## 0. 三条口径

1. **DESIGN 讲为什么，SPEC 讲怎么做。** 两者冲突时以 SPEC 为准，并回写 DESIGN——不允许代码与 DESIGN 各自演化。
2. **实现与 SPEC 不符就是偏差**，必须当天记进 `PROMPT_STRUCTURE_PLAN.md` 的偏差表，写清原计划、实际做法、原因、影响。没有记录的偏差视为返工。
3. **不留兼容层、不并存两套。** 下列符号在本轮结束时必须**在仓库里消失**，不是标记废弃：

   | 消亡符号 | 位置 |
   | --- | --- |
   | `PROMPT_BLOCK_SLOTS` / `slot` 字段 / `slot` 排序 | `src/plugins/prompt-blocks.mjs`、`src/bridge.js` 全部块定义 |
   | `<!-- section: … -->` 分节语法 | `src/user-side/prompt.mjs` 解析、`profiles/platforms/**/*.md` |
   | `【…】` 作为分节 | 全部资产文件（程序不读，界面不再当标题） |
   | `onPromptBuild` 钩子 | `src/plugins/kernel.mjs`、`manifest.mjs`、`docs/spec/PLUGIN_KERNEL.md` |
   | `BLOCK_REFS` 四条折叠行 | `src/prompt-blocks.js` |
   | `render()` / `renderProfileSync()` / `promptAdditions()` / `promptBlocks()` | `src/plugins/prompt-blocks.mjs`、`src/plugins/kernel.mjs`、`src/bridge.js` |

---

## 1. 词汇（全篇只用这七个词）

| 词 | 定义 | 反例（不要混用） |
| --- | --- | --- |
| **tag** | 一对标签，`<name>…</name>`，name ∈ 装配层 13 类或资产内层语义名 | 「标记」「分节」 |
| **part** | 装配器的一个输入单元：`{ tag, text, contributors }` | 「块」「片段」 |
| **contributor** | 往同一个 tag 里写内容的一方，`{ id, owner, priority }` | 「来源」 |
| **asset** | 用户/平台可编辑的 `.md` 文件（`mechanics.md` / `style.md`） | 「模板」 |
| **contract** | 某个 asset 必须包含哪些 tag 的声明 | 「规范」「格式」 |
| **mode** | 一次渲染里某 asset 的投递状态：`full` / `ref` / `omit` | `delivery`、`inject` |
| **folded** | mode 为 `ref` 时在正文里的表现：`<style collapsed="1">` | 「省略」「折叠摘要」 |

`block` 一词只保留在**插件 API 名**里（`registerBlock`），指的是「一份可以独立渲染的提示词单元」；它和 `part` 的关系是：block 渲染出 text，text 进 part。

---

## 2. 模块地图

### 2.1 新增

| 文件 | 职责 | 行数量级 |
| --- | --- | --- |
| `src/runtime/prompt-vocab.mjs` | 三套词表与合法性判定，**唯一真源** | ~80 |
| `src/runtime/prompt-markup.mjs` | 标签解析器（无状态、纯函数） | ~220 |
| `src/runtime/prompt-assembly.mjs` | `WAKE_PARTS` + `assembleParts()` + 段落边界截断 | ~180 |
| `src/runtime/prompt-contract.mjs` | `DEFAULT_CONTRACT` + `checkContract()` + `mergeContract()` | ~90 |
| `src/runtime/prompt-fold.mjs` | 折叠台账与 `decide()`（搬自 `src/prompt-blocks.js`） | ~120 |

### 2.2 改写

| 文件 | 改什么 |
| --- | --- |
| `src/plugins/prompt-blocks.mjs` | 从「渲染器」变成「贡献者注册表」：只剩 `registerBlock` / `decorate` / `override` / `renderParts`；删 `slot`/`render`/`renderProfileSync`/`settings` |
| `src/user-side/prompt.mjs` | `parsePlatformPrompt` 换解析器；`read/writePlatformPrompt` 带 contract；`PROMPT_SECTIONS` 保留（分层概念不变，只是语法变了） |
| `src/platforms/index.mjs` | `writePlatformBehavior` 增校验；`readPlatformBehavior` 返回 contract |
| `src/runtime/prompt-texts/notices/*.mjs` | 文案去 `【】`、去 `op=`（B7） |
| `src/bridge.js` | 7 处 `+=` 拼接收成 1 次 `assembleParts`；`registerCoreBlocks` 全部改 `tag`；删 `slot` |
| `src/plugins/kernel.mjs` | 删 `promptAdditions`；`promptBlocks()` → `promptParts()` |
| `src/plugins/manifest.mjs` | 增 `prompt` 段校验 |
| `src/plugins/host-api.mjs` | `ctx.prompt` 三个方法 |

### 2.3 删除

- `src/prompt-blocks.js`（内容搬入 `prompt-fold.mjs`）
- `src/plugins/kernel.mjs` 的 `promptAdditions()` 与 `KNOWN_HOOKS` 里的 `onPromptBuild`
- `src/plugins/prompt-blocks.mjs` 的 `PROMPT_BLOCK_SLOTS`、`PROMPT_BLOCK_TIMINGS`、`normalizeOwner`、`begin()` 计数

### 2.4 依赖方向（禁止反向）

```
prompt-vocab  ←  prompt-markup  ←  prompt-contract
     ↑                ↑
     └──── prompt-assembly ──→ prompt-fold
                    ↑
              bridge.js / plugins/prompt-blocks
```

`prompt-vocab` 不 import 任何东西；`prompt-markup` 只 import vocab；`prompt-assembly` import vocab + markup + fold。**`bridge.js` 不得再自己拼字符串。**

---

## 3. `src/runtime/prompt-vocab.mjs`

```js
export const PROMPT_TAGS = Object.freeze([
  'notice', 'identity', 'persona', 'safety', 'mechanics', 'style',
  'situation', 'memory', 'resources', 'snapshot', 'actions', 'plugin',
]);
export const OUTER_TAG = 'bridge-context';
export const DELIVERY_TAGS = Object.freeze(['resident', 'ondemand']);
export const TAG_ATTRS = Object.freeze(['collapsed', 'truncated', 'mode']);
export const TAG_ATTR_VALUES = Object.freeze({
  collapsed: ['1'],
  truncated: ['1'],
  mode: ['full', 'groups', 'names'],   // 只有 <actions> 用：清单给到多细
});
export const TAG_NAME_RE = /^[a-z][a-z0-9-]{1,39}$/;

export function isPromptTag(name)        // name ∈ PROMPT_TAGS
export function isReservedTag(name)      // name ∈ PROMPT_TAGS ∪ [OUTER_TAG] ∪ DELIVERY_TAGS
export function assertTagName(name)      // 非法抛 TypeError(`非法标签名：${name}`)
```

约定：

- **顺序即装配顺序**，数组顺序就是输出顺序。改顺序只改这个数组，别处不写死顺序。
- `OUTER_TAG` 是外层包裹，**不在** `PROMPT_TAGS` 里，装配器单独处理。
- 资产内层语义标签（`<platform-shape>`、`<anti-ai>` …）**不在**任何常量里——它们由 asset 作者自由决定，只要求匹配 `TAG_NAME_RE` 且不是保留名。
- 新增一个类别 = 改这个数组 + 改 DESIGN §4.3 表格 + 加契约默认值。三处同批，否则 `check-prompt-vocab` 红。

---

## 4. `src/runtime/prompt-markup.mjs`

### 4.1 签名

```js
/**
 * @param {string} text
 * @param {{ kind: 'asset' | 'assembly' }} opts
 * @returns {{ ok: boolean, nodes: Node[], errors: MarkupError[] }}
 */
export function parseMarkup(text, { kind } = {})
```

```ts
type Node = { tag: string, attrs: Record<string,string>, children: Node[], text: string, line: number }
type MarkupError = { code: string, message: string, line: number, tag?: string }
```

`nodes` 是**扁平顶层数组**；`text` 字段是该节点内部**原文**（未 strip）；`children` 只用于内层同名之外的分组，解析层不强制语义。

### 4.2 扫描规则（一次线性扫描，禁止正则递归）

1. 遇 `<` 时只看后一个字符：`/` 开头为闭标签，`[A-Za-z]` 开头为开标签，**其余一律当普通文本、不报错**。理由：正文里随手打的 `1 < 2`、`<3`、`＜`不该让整份资产存不进去；真正的语法错（标签名写坏、没闭合）由 `bad-tag-name` / `unclosed` 拦住。
1b. 开标签但标签名不匹配 `TAG_NAME_RE` → `bad-tag-name`，并**当作普通文本继续**（不吞掉后面内容）。
2. 开标签读到 `>` 为止；`/>` 视为自闭合（等价于空内容），但**本体系不使用自闭合**，出现即记 `self-closing`（warning 级，`ok` 仍为 true）。
3. 属性文法：`名称 = "值"`，名 ∈ `TAG_ATTRS`，值 ∈ `TAG_ATTR_VALUES[名]`；其它一律 `bad-attr` / `bad-attr-value`。
4. 闭标签必须与栈顶同名；不同名 → `unexpected-close`（报期望名与实际名）；EOF 仍有栈 → 每个残留记 `unclosed`。
5. 同名嵌套（`<style>` 里再有 `<style>`）→ `nested-same-tag`。不同名嵌套允许。
6. `kind: 'asset'` 时额外规则：`<resident>` / `<ondemand>` 只允许出现在顶层，且各最多一次，`<ondemand>` 必须在 `<resident>` 之后；违反记 `delivery-order` / `delivery-duplicate`。
7. `kind: 'assembly'` 时额外规则：顶层必须是 `OUTER_TAG` 且唯一，其直接子节点必须是 `PROMPT_TAGS` 成员；违反记 `outer-missing` / `unknown-tag`。

### 4.3 行号

预扫描一次建行首偏移数组，`line = upperBound(offsets, index)`。**错误必须带行号**——表单要能跳到那一行。

### 4.4 错误码全集

| code | message（中文，直接给用户看） |
| --- | --- |
| `bad-tag-name` | `第 {line} 行：标签名只能是小写字母开头的 {a-z0-9-}，长度 2–40` |
| `unknown-tag` | `第 {line} 行：<{tag}> 不是合法的装配类别` |
| `reserved-tag` | `第 {line} 行：<{tag}> 是保留标签，资产文件里不能用` |
| `unclosed` | `第 {line} 行：<{tag}> 没有闭合` |
| `unexpected-close` | `第 {line} 行：</{tag}> 对不上，这里应该是 </{expected}>` |
| `nested-same-tag` | `第 {line} 行：<{tag}> 不能嵌套自己` |
| `bad-attr` | `第 {line} 行：属性 {name} 不合法，只允许 {TAG_ATTRS.join('/')}` |
| `bad-attr-value` | `第 {line} 行：{name}="{value}" 不合法，只允许 "1"` |
| `delivery-order` | `第 {line} 行：<ondemand> 必须写在 <resident> 之后` |
| `delivery-duplicate` | `第 {line} 行：<{tag}> 只能出现一次` |
| `delivery-nested` | `第 {line} 行：<{tag}> 不能写在另一个投递层里面，两层必须是顶层` |
| `outer-missing` | `装配结果缺少 <bridge-context> 外层` |
| `self-closing` | `第 {line} 行：<{tag}/> 不支持自闭合，请写成 <{tag}></{tag}>` |

`parseMarkup` 不抛异常，全部进 `errors`；调用方按 `errors.some(e => e.code !== 'self-closing')` 判 `ok`。

### 4.5 为什么不用现成库

- 需求只有「标签 + 属性 + 行号」，`node-html-parser` 之类会接受 `<!-- -->`、实体、隐式闭合，反而破坏「语法错必须拦住」。
- 一次线性扫描 ~200 行，无依赖，跑得比任何 DOM 库快一个量级，且行号语义可控。

**排版约定（不是校验项）**：标签占整行时，标签与标签之间不留空行；装配器合并部件时用 `normalizeTagSpacing()` 统一去掉这类空行，所以资产里写不写都不影响成品。正文段落之间的空行保留——那是内容的层次。这里刻意不设断言：排版偏好固化成测试只会增加噪声，偏离它的代价也只是多几行空白。

---

## 5. `src/runtime/prompt-assembly.mjs`

### 5.1 `WAKE_PARTS`

```js
export const WAKE_PARTS = Object.freeze(PROMPT_TAGS.map((tag) => ({
  tag,
  required: tag === 'safety' || tag === 'identity' || tag === 'actions',
})));
```

- 顺序由 `PROMPT_TAGS` 决定，**这里不写死**。
- `required` 只影响 `missing` 记录，**不阻断投递**（DESIGN §5.3：内容残缺 ≠ 故障）。

### 5.2 `assembleParts`

```js
/**
 * @param {Part[]} parts
 * @returns {{ text: string, parts: OutPart[], missing: string[] }}
 */
export function assembleParts(parts = [])

type Part    = { tag, text, contributors?: Contributor[], collapsed?: boolean, truncated?: boolean,
                 attrs?: Record<string,string>, priority?: number }
type Contributor = { id, owner, priority?: number }
type OutPart = { tag, chars: number, status: 'full'|'collapsed'|'truncated'|'empty'|'merged',
                 contributors: string[] }
```

算法（必须按这个顺序）：

1. **分组**：按 `tag` 归档，`plugin` 例外——`plugin` 按 `contributors[0].id` 再分组，因为不同插件的内容不能混成一段（保留各自边界）。
2. **组内排序**：按 `part.priority ?? 100` 升序，并列按 `contributors[0].id` 字典序。
3. **组内合并**：`texts.filter(Boolean).map(trim).join('\n\n')`；单条时 `status='full'`，多条时 `status='merged'`。
4. **生成片段**：`<tag>…</tag>`；`collapsed` → `<tag collapsed="1">…</tag>`；`truncated` 同理；`part.attrs` 里通过 `TAG_ATTR_VALUES` 白名单的键按 `TAG_ATTRS` 顺序补上（当前只有 `mode`）。顺序固定：`collapsed` → `truncated` → `mode`。
5. **空组**：合并结果为空 → 整组丢弃，不输出空标签；若 `WAKE_PARTS` 里该 tag `required` → 记入 `missing`。
6. **拼接**：按 `WAKE_PARTS` 顺序 `join('\n\n')`。
7. **包外层**：结果非空则 `<bridge-context>\n…\n</bridge-context>`；为空返回 `{ text: '', parts: [], missing }`（不输出空外层）。
8. **自检**：拼完用 `parseMarkup(text, { kind: 'assembly' })` 复验一次，`!ok` 直接抛 `AssemblyError(errors)`——装配器自己产出非法结构属于 bug，必须当场炸，不能投出去。
9. **不计数、不写台账**：审计由调用方 `bridge.js` 交给 `prompt-budget.mjs`（职责分离，预览才不会污染统计）。

`attrs` 的来源：块的 `render` 可以返回 `{ text, attrs }`（`prompt-blocks.mjs` 的 `readRender` 归一），`attrs` 透传到部件；装配器只认 `TAG_ATTR_VALUES` 里的键与值，别的键静默丢弃（属性是展示用的，写错不该污染成品）。当前只有 `core-actions` 用它声明清单档位。

### 5.3 `clipToBoundary`

```js
export function clipToBoundary(text, maxChars) // → string | null
```

- `maxChars` 为 `null` / `0` → 原样返回。
- 长度 ≤ `maxChars` → 原样返回。
- 依次尝试在 `\n\n` → `\n` → `[。！？；.!?;]` 的最后一次出现处切；切口必须 ≥ `ceil(maxChars * 0.5)`，否则视为切不干净 → 返回 `null`（调用方整段省略并记 `status: 'budget'`）。
- **绝不硬 `slice`**——这正是现有 `prompt-blocks.mjs:215` 的债。

### 5.4 调用方拿到的只有部件

注册表的三条路径都不再产出成品正文，成品出口唯一：

| 路径 | 返回 |
| --- | --- |
| `renderProfileSync(profile, ctx)` | `{ profile, parts, blocks, chars }` |
| `renderBlockSync(id, ctx)` | `{ id, pluginId, owner, tag, status, text, chars }` |
| `render(ctx)` | `{ parts, blocks, chars }` |

`bridge.js` 把各部分 `push` 进一个数组，最后 `assembleParts(parts).text`。任何一处再写 `text + '\n\n' + more` 都属于回退，门禁里 `scripts/check-prompt-assembly.mjs` 会扫出来。

---

## 6. `src/runtime/prompt-contract.mjs`

```js
export const PROMPT_CONTRACT_KINDS = Object.freeze(['mechanics', 'style']);

export const DEFAULT_CONTRACT = Object.freeze({
  mechanics: Object.freeze({
    required: Object.freeze(['platform-shape', 'identity-rule', 'content-shapes']),
    recommended: Object.freeze(['rare-shapes']),
  }),
  style: Object.freeze({ required: Object.freeze([]), recommended: Object.freeze([]) }),
});

export function mergeContract(declared = {})   // → { mechanics: { required, recommended, maxChars? }, style: { … } }
export function checkContract(text, contract)  // contract 是按 kind 的那一份；→ { ok, tags, missing, unknown, malformed }
export function contractSkeleton(contract)     // → "<tag>\n\n</tag>…"，控制台「插入骨架」用
```

- **契约始终按 kind 分开**：`platform.yml` 的 `prompt.contract` 是 `{ mechanics: {…}, style: {…} }`，调用方自己取那一份，`checkContract` 不猜 kind。
- `mergeContract` 对每个 kind 单独合并：`required`/`recommended` 取并集、`recommended` 去掉已经 `required` 的、`maxChars` 只收正整数。
- `missing` = `contract.required` 里不存在的标签。
- `unknown` = 文本里出现、但既不在 required 也不在 recommended 的标签（**不是错**，只用来做「这个标签没人认」的提示）。
- `malformed` = 解析器返回的 `errors`（已剥掉 `self-closing`）。
- `ok = missing.length === 0 && malformed.length === 0`。
- **required 取并集而非覆盖**：平台可以加底线，不能减底线。这是「各平台通用」这一要求的实现。

---

## 7. `src/runtime/prompt-fold.mjs`

搬自 `src/prompt-blocks.js` 的台账部分，接口按装配器收窄：

```js
export const FOLD_REFRESH_EVERY_WAKES = 30;
export const FOLD_REFRESH_EVERY_MS = 12 * 3600_000;
export const FOLD_TEXT = '和上次一样，没有变化。';

export function assetFingerprint(text) // sha256(text).slice(0,16)
export function createFoldLedger({ file, refresh, now, onError })
// → { decide(key, sessionId, name, text) → { mode: 'omit' | 'full' | 'ref', fp },
//     markRendered(key, sessionId, plans), forget(key), get(key) }
```

- `decide` 只看台账，**不产出任何文本**，返回 `{ mode, fp }`：`omit`（没内容）/ `full`（给全文）/ `ref`（给折叠态）。文本由块的 `render` 返回 `{ text: FOLD_TEXT, collapsed: true }`，经 `readRender` 归一后由装配器写成 `<tag collapsed="1">`。
- `markRendered` 一次收一张 `{ 名字: { mode, fp } }`，只落盘一次；`full` 记指纹并清零计数，`ref` 计数 +1，`omit` 与**空指纹**（策略设成全量、或这段不归台账管）跳过。
- 台账文件仍是 `state/prompt-block-state.json`，结构 `{ key: { sessionId, assets: { 名字: { fp, at, wakes } } } }`；只存指纹不存内容，原子写、`0600`。
- 四个受管资产：`mechanics` / `style` / `sticker` / `slang`。贴纸折叠态落在 `<resources>`，黑话落在 `<memory>`，都不再有独立折叠行。
- 取回指令（「完整内容用 `{{tool.admin_prompt}}` 查」）**不在折叠行里**，统一由 `<actions>` 在出现折叠时补一句；`FOLD_TEXT` 不含 `op=` 与 `section=`。

---

## 8. 平台资产与写口

### 8.1 `parsePlatformPrompt` 重写

```js
export function parsePlatformPrompt(raw) // → { format, sections: { resident, ondemand }, tags: { resident: [], ondemand: [] }, segmented, problems }
export function readPlatformPromptSpec({ root, id }) // → { format, contract: { mechanics, style } }
```

- `format`：`raw` 里含 `<resident>` 或 `<ondemand>` → `2`；含 `<!-- section:` → `1`；都没有 → `0`。
- `format === 1` → `problems` 加 `{ code: 'legacy-format', message: '第 N 行：<!-- section: --> 已停用，请改用 <resident> / <ondemand>' }`；`format === 0` → `{ code: 'missing-layers' }`。两种情况**都拒绝保存**，读口也直接失败（DESIGN 原则：旧格式非法、不降级）。
- `sections` 是**准原文**：用解析器的 `innerSource` 切，保留层内标签（不剥标签、不降级成纯文本）；`tags` 单独给出每层的语义标签名，供控制台画结构条。
- `problems` 只放**语法**问题（来自 `parseMarkup`）；`missing-required` 这类语义缺失走 `checkContract` 的 `missing`，两条通道分开——语法错阻断，缺标签只提醒。

### 8.2 写口

| 函数 | 语法错 | 缺 required | 返回值 |
| --- | --- | --- | --- |
| `writePlatformAsset({ root, id, file, kind, text })` | 抛 `PlatformPromptSyntaxError` | 不拦 | `{ saved: true, chars, contract: { missing, unknown } }` |
| `writePlatformPrompt({ root, id, text })` | 同上 | 不拦 | 同上（机制说明的薄封装） |
| `writePlatformStyle({ root, id, text, file })` | 同上 | 不拦 | 同上（语感提示词，由 `writePlatformBehavior` 调用） |
| `platformPromptSkeleton({ root, id, kind })` | 不适用 | 不适用 | `"<tag>\n\n</tag>…"`（按该 kind 的契约生成） |

```js
export class PlatformPromptSyntaxError extends Error {
  constructor(message, { line = 0, code = '' } = {}) // message 里已含「第 N 行」
}
```

- HTTP 层把 `PlatformPromptSyntaxError` 映射为 **400**，body `{ error: message, line, code }`；缺 required 走 **200** + `contract.missing`（DESIGN §5.3）。
- 空文本仍合法（清空 = 这一层不投递），但响应带 `contract.missing` 全部 required，界面据此提示「这一层现在是空的」。

### 8.3 `platform.yml`

```yaml
prompt:
  format: 2                      # 必填，只接受 2；读到别的值 readPlatformPrompt 抛错
  active: mechanics.md
  default: mechanics.default.md
  contract:                      # 可选；缺省用 DEFAULT_CONTRACT
    mechanics: { required: [...], recommended: [...] }
    style: { required: [], recommended: [], maxChars: 8000 }
```

`profiles/schemas/platform.schema.json` 同批加 `prompt.format`（integer, const 2）与 `prompt.contract`（object，键为 kind）。**schema 与实际解析必须一致**——加 `scripts/test-platform-schema.mjs` 用一份样例 yml 跑一遍。

写口备份文件名形如 `state/platform-backups/<id>/<stamp>-<file>`，同一时刻改两份文件不会互相覆盖。

### 8.4 `renderPlatformText(text, vars)`

保留签名，但**先解析后替换**：`{{…}}`/`{platform}` 替换只作用在文本节点上，不碰标签名与属性值。理由：用户可能在文案里写 `{platform}`，若先替换可能拼出 `<qq>` 这种伪标签。

实现要点：用带 `exec` 的循环把标签原样拼回，**不能**用 `String.split(正则)`——那会把所有标签连同分隔位置一起丢掉（平台机制的 `<platform-shape>` 曾经就这样整段消失）。语义标签必须原样进 `<mechanics>` / `<style>`，否则「按标签分块」在模型眼里只剩最外层一层。

---

## 9. `notices/*.mjs` 标签化（B7）

- 所有导出函数**只返回标签内部的内容，不带标签**；标签由装配器按 `part.tag` 包。
- 删掉全部 `【…】` 行首标题（45 处，含 4 处句中引用），改为短句开头或不加。
- 删掉全部 `【】`：短标签写「标签：正文」，长句标题直接去掉方括号，句中引用改成「唤醒提示里会话令牌那一行」这类说法。
- 折叠行由 `prompt-fold.mjs` 的 `FOLD_TEXT` + 装配器的 `collapsed="1"` 生成，「怎么取回」只在 `<actions>` 说一次。
- `identity.mjs` 的 `nearTokenErrorText` / `tokenNoticeRotatedText` 等保留，但文案里不得出现工具参数语法（`check-text-ownership` 规则 2 继续生效）。
- 例外：`core.mjs` 的 `snapshotNotice` 内部含多行消息摘要，允许换行与 `-` 列表，仍不带标签。

---

## 10. 插件标准

### 10.1 manifest 新增段

```yaml
prompt:
  blocks:                        # 新增块
    - id: memory-digest          # ^[a-z][a-z0-9-]{1,39}$，全局唯一
      tag: memory                # 必须 ∈ PROMPT_TAGS
      priority: 120              # 同 tag 内排序，默认 100
      profiles: [wake]           # ⊆ PROMPT_BLOCK_PROFILES
      timing: every-wake         # ∈ PROMPT_BLOCK_TIMINGS
      maxChars: 800              # 必填，1..20000
      template: digest.md        # 可选；相对插件目录，存在则用文件，否则用 render
  decorates:                     # 修饰已有块
    - target: { block: core-style }
      order: 200
      after: '（以上风格与插件无关）'
  overrides:                     # 覆盖已有块
    - target: { block: core-stickers }
      disable: true
  tagPolicy: deny                # deny | allow-tool-syntax | allow-brackets
```

### 10.2 校验规则（`validateManifest`）

| 规则 | 失败后果 |
| --- | --- |
| `id` 全局唯一（含内置块 id） | 加载失败 `duplicate-block-id` |
| `tag ∈ PROMPT_TAGS` | 加载失败 `unknown-tag`（**插件不能造新类别**） |
| `maxChars` 必填且 `1..20000` | 加载失败 `bad-max-chars` |
| `decorates/overrides` 的 `target.block` 存在 | 加载失败 `unknown-target`（在注册完成后校验） |
| `target` 只允许 `{ block }`（`tag` 形式仅 `decorate` 可用） | 加载失败 `bad-target` |
| 声明了但没注册、注册了但没声明 | 加载失败 `declaration-mismatch` |

最后一条是本方案的关键：**manifest 是给人看的清单，不能和实际行为脱节**。

### 10.3 五个注册动作（`ctx.prompt`）

```js
ctx.prompt.registerBlock({ id, tag, priority, profiles, timing, maxChars, render }) // render(ctx) → string
ctx.prompt.decorate({ target: { block } | { tag }, order, before, after, transform }) // transform(text, ctx) → string
ctx.prompt.override({ target: { block }, render | disable })                          // render(ctx) → string
```

- 两个变换参数的形状不同，是有意的：`override` 是**换掉**，所以它拿输入上下文、自己产出全文（`render(ctx)`）；`decorate` 是**改字**，所以它拿到现有正文（`transform(text, ctx)`）。写成同一个名字会诱导插件在 override 里去调 transform，把「替换」实现成「在旧文上打补丁」，那就没替换干净。

- `owner` 由内核注入为 `'plugin:' + pluginId`，**插件不能写**（删掉 `normalizeOwner`）。
- `render(ctx)` 的 ctx 与内置块一致：`wakePromptCtx` 的子集 `{ key, sessionId, reason, persona, now, promptVars }`（补齐现状只有 `{key, sessionId, persona}` 的缺）。
- 三个方法都**同步返回**；异步内容请插件自己缓存后同步给出。

### 10.4 五步流水线（`prompt-blocks.mjs` 内部）

```
base       ← 块自身 render()
   ↓
override   ← 至多一个；disable 则整块退出（status='empty'）
   ↓
decorate.transform ← 按 order 升序，同 order 按 pluginId 字典序链式
   ↓
decorate.before / after ← before 正序拼在前，after 正序拼在后，各自独占一行
   ↓
clipToBoundary(maxChars) → 包标签（由装配器做）
```

三条确定性规则：

1. `override` 每块只允许一个，第二个注册失败（要叠加用 decorate）。
2. 多个 decorate 的顺序**只**由 `order` + `pluginId` 决定，与加载顺序无关。
3. `decorate` 作用在 `override` 的输出上；`decorate` 之间按 order 链式，后者拿得到前者的结果。

### 10.5 总量与裁剪

- 超过 `maxTotalChars` 时，**只裁剪插件贡献**：按 `manifest.prompt.blocks` 声明顺序**从后往前**整块省略，每次记 `prompt.budget.plugin-omitted`（含 id 与字数）。内置块不参与裁剪。
- 理由：裁剪内核块会让「这一轮为什么醒来」这类信息消失，后果不可预期；裁剪插件只是少一条附加信息。

### 10.6 生命周期

- `disposeEntry`（`src/plugins/kernel.mjs:300-345`）增加：清 `setOverrides` 条目、清该插件的 decorations 与 overrides。
- 停用插件后，它修饰过的块必须回到内核原文——这是「不留技术债」里最容易被漏的一条。

### 10.7 `onPromptBuild` 删除

- 删 `kernel.mjs:838-877` 的 `promptAdditions`、`manifest.mjs:20` 的 `KNOWN_HOOKS` 项、`bridge.js:14388-14395` 的调用。
- 能力由 `decorate({ target: { block } })` 与 `decorate({ target: { tag } })` 承担。外层 `<bridge-context>` **不可装饰**（它由装配器创建、不挂任何块）；需要在整段末尾补话的插件注册一个 `tag: 'plugin'` 的块。
- 同步删 `docs/spec/PLUGIN_KERNEL.md` 的 §6.2 与钩子表里那一行。

---

## 11. `bridge.js` 接线

### 11.1 目标形态

```js
const parts = [
  ...corePromptBlocks.renderParts(profile, wakeCtx),   // 内置 + 插件，已按 tag 归组
  snapshotPart(wakeCtx),
  schedulingPart(wakeCtx),
  slangPart(wakeCtx),
  mediaPart(wakeCtx),
];
const { text: modelText, parts: report, missing } = assembleParts(parts);
```

`deliverPromptNow` 里现有 7 处 `+=` 全部删除；`content` 组装不变（`[{type:'text',text:modelText}, ...media.parts]`）。

### 11.2 各 part 的 tag 归属

| 现位置 | 归入 tag | 备注 |
| --- | --- | --- |
| `corePromptBlocks.renderProfileSync` | 各自块已声明的 tag | 主链路 |
| `core-snapshot`（`bridge.js:14366`） | `snapshot` | 不再单独 `+=`，改为 part |
| `schedulingNoticeV2`（`:14380`） | `notice` | 裸字符串进 part |
| `withSlangContext`（`:14385`） | `memory` | 黑话属于「我记得什么」，不再前置 |
| `pluginBlocks`（`:14400`） | 插件声明的 tag | |
| `media.lines` / `hintText`（`:14410`） | `snapshot` | 媒体行是这批消息的一部分 |

### 11.3 block 定义改造

`registerCoreBlocks()` 里每个块的 `slot: 'identity'` → `tag: 'identity'`；`profiles`、`timing`、`priority`、`maxChars` 保留；`slot` 字段删除（`node` 里 grep 到 `slot` 即视为未完成）。

---

## 12. 控制台

### 12.1 API

| 端点 | 变化 |
| --- | --- |
| `GET /api/prompt-blocks` | `blocks[]` 增 `tag`、`text`（正文），删 `slot` |
| `POST /api/prompt-preview` | 请求增 `mode: 'full'\|'ref'\|'auto'`（默认 `auto`）；响应增 `problems[]`、`parts[]`（含正文与 `collapsed`） |
| `GET /api/prompt-audit` | **新增**：`{ assets: [{id, chars, tags, mode, fp}], parts: [...], contractGaps: [...] }` |
| `PUT /api/platform/prompts/<id>` | 400 时 body 带 `{ error, line, code }`；200 时带 `{ saved, contract: { missing } }` |
| `PUT /api/platforms/<id>/behavior` | 同上 |

### 12.2 页面（严格复用既有组件与类名）

| 页面 | 改动 |
| --- | --- |
| 平台 › 行为表现 | 编辑器下方常驻结构条（`<p class="meta" role="status">`，与页面既有说明行同款）：`✓ <platform-shape>　⚠ 缺 <content-shapes>　｜　每轮投递 N 字；ondemand M 字留在磁盘上`；缺 required 时状态行旁给「插入骨架」按钮（`extraActions`）；语法错显示带行号的原文并 `editor.gotoLine(N)` 把光标落过去；保存成功后用响应回填正文与「缺什么」 |
| 平台 › 行为表现 › 语感 | 同上；`promptSections.contractMissing` 在保存后写进卡片状态行 |
| 聊天行为 › 注入块 | 块表格 `slot` 列换 `tag`；预览区按 `parts[]` 的类别折叠展示（复用 `.collapse`） |
| 新增：提示词体检 | 三张卡：资产表 / 装配明细 / 契约缺口。数据全部来自 `GET /api/prompt-audit` |
| 人格与角色 | 接后端已算的 `warnings` / `stats` / `sections`（纯前端） |

**样式纪律**（用户要求）：不新增 `<style>` 块、不写内联 `style=`、不用新颜色；新页面骨架照抄 `public/console/pages/platforms/page.js` 的 `<header class="page-head">` + `.cards` 结构。

---

## 13. 门禁与测试

### 13.1 新增脚本

| 脚本 | 断言 |
| --- | --- |
| `scripts/test-prompt-markup.mjs` | 12 条错误码各一例；行号正确；`asset`/`assembly` 两模式；性能 < 5ms/10KB |
| `scripts/test-prompt-assembly.mjs` | 顺序 = `PROMPT_TAGS`；同 tag 合并只包一次；空组不输出；`missing` 记录；外层唯一；输出能被自己解析回来 |
| `scripts/test-prompt-contract.mjs` | `mergeContract` 并集语义；缺 required 只报不拦；`unknown` 不算错 |
| `scripts/test-prompt-fold.mjs` | 30 次/12 小时后转 `ref`；`ref` 时正文是 `FOLD_TEXT` 且**不含 `op=`**；台账跨进程可读 |
| `scripts/check-prompt-contract.mjs` | 仓库内所有 `*.default.md` 满足自身契约；`platform.yml` 的 `format` 必须为 2 |
| `scripts/check-prompt-assembly.mjs` | `src/bridge.js` 里除装配器调用外不得出现 `promptText +=` / `modelText = \`…\n\n…\`` 这类手工拼接；`\n\n` 拼提示词的字面量只允许出现在 `src/runtime/prompt-assembly.mjs` |
| `scripts/check-system-baseline.mjs` | `profiles/agent-platforms/*/render.yml` 的 `persona.header` 不得含 `群聊`/`私聊`/`只读`/`完全访问` 等按会话变化的词 |

### 13.2 改写脚本

- `scripts/test-prompt-golden.mjs`：夹具从「整段文本」改为 `{ parts: [{tag, chars, status}], text }`；`normalize()` 保留时间/令牌/权限行剥离；4 个 variant 保留；**新增 `--capture` 会同时重建 `wake-prompt-golden.json` 与逐块断言**。
- `scripts/test-prompt-registry.mjs`：改为断言 `renderParts()` 的结构，删掉所有 `slot` 相关用例。
- `scripts/verify-adaptation.mjs:592`：`allowedProfiles` 改为从 `PROMPT_BLOCK_PROFILES` 取，删掉白名单硬编码（红灯 #2 的修复）。
- `scripts/check-text-ownership.mjs`：判定从「按目录」改为「按标签切段 + 按导出函数映射」，规则表照 DESIGN §4.7。

### 13.3 验收命令

```bash
node scripts/test-prompt-markup.mjs
node scripts/test-prompt-assembly.mjs
node scripts/test-prompt-contract.mjs
node scripts/test-prompt-fold.mjs
node scripts/test-prompt-registry.mjs
node scripts/test-prompt-golden.mjs
node scripts/check-prompt-texts.mjs
node scripts/check-prompt-contract.mjs
node scripts/check-prompt-assembly.mjs
node scripts/check-system-baseline.mjs
node scripts/check-text-ownership.mjs
node scripts/verify-adaptation.mjs --layer repo   # 必须 0 红
```

---

## 14. 交付判据

一轮改动算完成，必须同时满足：

1. 第 13.3 的命令全绿（`verify-adaptation` 0 红）。
2. `grep -rn "slot:" src/` 零命中；`grep -rn "section: " src/` 零命中；`grep -rn "onPromptBuild" src/` 零命中。
3. 控制台四个页面在真实会话上手工走一遍：改坏标签 → 保存被拒并定位到行；删掉 required → 保存成功但结构条报警；预览三档可切换。
4. 一次真实唤醒的 `state/prompt-budget.jsonl` 里 `total` 与预览一致（±0）。
5. 偏差表里本轮所有偏差都有处置结论（已修 / 已接受 / 已回退）。
