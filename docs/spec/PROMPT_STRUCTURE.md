# 提示词结构与渲染（方案）

状态：**📝 设计稿（2026-11-30 修订四），未动代码**。落地批次见 §8，每批收尾按 `DEVELOPMENT_RULES.md` §4 贴门禁结果。

一句话：把「提示词」从一个**七处手拼、五种载体、三套投递策略、两处折叠互相不知道对方存在**的状态，收成**一张词表、一个装配器、一份契约**；分块统一用超文本标签（`<tag>`）表达，标签既是模型的阅读边界，也是程序唯一的读取依据。

本版在上一稿基础上补了三块内容：**模型实际看到的全景**（§2.6）、**折叠机制**（§2.7）、**注入块的遵循性审计与债务清算**（§2.8 / §2.9）；并用一整节重写了 §7 插件标准——插件可以**新增、修饰、覆盖**任意块，用哪一个由插件自己决定，不再被限定在同一个兜底标签里（每块用自己的标签，需要归到某一段时声明 `into`）。修订四按一致性复核意见修了 10 处「文档自相矛盾、照抄会写错实现」的地方，逐条记在 `PROMPT_STRUCTURE_PLAN.md` 的 DEV-016…DEV-025。

---

## 1. 为什么现在要动

四条实证，都可复现：

1. **拼装是散的。** 一条唤醒提示词由 `deliverPromptNow()` 里 **7 处拼接**拼出来（§2.3），块注册表只管其中第一段。所以「各类提示词堆在一条消息里」不是观感问题，是结构问题：没有任何一个地方能回答「这条消息由哪几块组成、按什么顺序、谁写的」。
2. **格式对不上。** 同一个信息（「这一段是什么」）有四种写法：`【】` 标题（45 处，程序从不读）、`<!-- section: resident -->`（只区分投不投）、`{{var}}` 模板（只覆盖 `src/runtime/prompt-texts/*.md` 这 6 个模板，通知文案走 JS 字面量）、纯散文（6 个模板里 5 个没有标题）。用户删掉一段，系统不吭声。
3. **声明的维度多数没接线。** §2.8 审计出 12 个声明维度里 9 个不生效或半生效：`settings` 完全没人读、`timing: on-event/on-change` 注册表不筛、插件的 `slot`/`profiles`/`timing` 是装饰、`enabledDefault` 硬编码、`perBlockDefault` 只兜 `core`、`owner` 可伪造、`maxChars` 缺省不限且无总量栅栏、`list()` 抢用 `priority`、块定义无内容级契约。
4. **门禁已经在报，而且是红的。** `node scripts/verify-adaptation.mjs --layer repo` 当前 **73 通过 / 2 失败**，两处失败全在提示词域：

   ```
   ❌ 文本归属：核心只写机制、平台只写事实
      — src/runtime/prompt-texts/notices/identity.mjs：机制文本里出现工具参数语法 \bop\s*=
   ❌ 注入块的 profile 只取 wake / context — continuity
   ```

   第一条不是笔误，是**折叠机制与归属规则的结构性冲突**（§2.7）；第二条说明注册表白名单（`wake` / `context` / `continuity`）与门禁白名单（`wake` / `context`）已经漂移。

---

## 2. 现状

> 本章是**改动前的快照**（提交 `12260cc`），用来解释「为什么要动」。轮一落地后，`slot`、`【】` 分节、`\n\n` 手工拼接都已经不在代码里——读本章时不要拿它当当前实现，当前实现看 [`PROMPT_STRUCTURE_SPEC.md`](../design/PROMPT_STRUCTURE_SPEC.md)。

### 2.1 五类载体

| 载体 | 文件 | 结构 | 读取依据 | 写口校验 |
| --- | --- | --- | --- | --- |
| 注入块注册表 | `src/plugins/prompt-blocks.mjs` + `src/bridge.js:2259-2440` 的 28 处 `registerCoreBlock`（wake 档 25 块） | JS 渲染函数 | `slot` / `timing` / `profiles` | 注册时校验 9 项（id / render / priority / maxChars / slot / timing / reasons / profiles / settings），`render()` 出的正文不校验 |
| 模板 | `src/runtime/prompt-texts/{turn,actions,outbox,continuity,sticker,sticker-live}.md` | `{{var}}` + `<!-- if: -->` | 正则 | 有（`scripts/check-prompt-texts.mjs`，含字面上限与变量白名单） |
| 通知文案 | `src/runtime/prompt-texts/notices/{core,identity,social}.mjs` | JS 字符串字面量，45 处 `【】` | **无** | 无 |
| 平台提示词 | `profiles/platforms/<id>/mechanics.md`、`style.md` | `<!-- section: resident/ondemand -->` | 正则 | mechanics 有（仅语法）、style **完全没有**（只 `trim()`） |
| 角色卡 | `roles/<name>.md` | ATX 标题 + `〔一代〕`/`〔二代〕` | 正则 | 无（只有 3 条不阻断保存的软告警，且控制台不显示） |

### 2.2 一条唤醒提示词的真实形态

夹具 `scripts/fixtures/wake-prompt-golden.json` 的 `default.atMention`，4727 字 / 131 行 / 22 个 `【】` 标题。段落顺序：

| # | 内容 | 有标题吗 | 谁写的 |
| --- | --- | --- | --- |
| 1 | 能力边界 + 送达方式 | 【】 | 内核 |
| 2 | 会话令牌 | 【】 | 内核 |
| 3 | 平台机制（3 节） | 【】 | **平台目录，用户可改** |
| 4 | 语感（11 节，约 3000 字，占 63%） | 【】 | **平台目录，用户可改** |
| 5 | 怎么说话（outbox） | **无** | 内核模板 |
| 6 | 积极性 / 此刻状态 / 当前唤醒 | 【】 | 内核 |
| 7 | 进行中的话题 / 印象 | 【】 | 内核（记忆 provider） |
| 8 | 唤醒原因 + 收尾契约（turn） | **无** | 内核模板 |
| 9 | 可用动作清单 | **无** | 内核模板 |

两个直接后果：

- **语义被顺序打散**：「为什么醒来」在 80% 处，「当前唤醒条件」在第 6 段，两者本是一件事。
- **作者身份不可见**：内核写的规则和用户可改的平台机制紧挨着，模型无法区分「这条是桥接的铁律」还是「这位用户自己写的偏好」。

### 2.3 七处拼接（`src/bridge.js`）

| # | 位置 | 内容 | 方式 |
| --- | --- | --- | --- |
| 1 | `14357` / `14360` | `renderProfileSync('continuity'\|'wake', wakeCtx)` — wake 档按注册表全部常驻块（`core-continuity` 只进 continuity，`core-now` 只进 context），按 slot+priority 排序，`\n\n` 拼接，**无任何标记** | 赋给 `promptText` |
| 2 | `14366-14375` | `core-snapshot` 用 `renderBlockSync` 单独渲染（块注册在 `2423-2426`） | `+=` 追加 |
| 3 | `14380-14383` | `schedulingNoticeV2()` 返回裸字符串（注释明写「不参与注入块注册表」） | `+=` 追加 |
| 5 | `14388-14395` | `plugins.promptAdditions()` 的 `{prependText, appendText}` | 首尾各一 |
| 6 | `14400-14405` | `plugins.promptBlocks()` 的 `injected.text` | `+=` 追加 |
| 7 | `14410-14414` | `media.lines` + `media.hintText` | `+=` 追加 |

然后 `content = [{type:'text', text: modelText}, ...media.parts]` → `agentPort.prompt()`（`14425`）。全仓没有直连模型 API 的旁路（`chat/completions` 命中 0），所以装配路径唯一——改造面收敛在 `14425` 这一条线上。

### 2.4 三套互不知情的投递策略

| 策略 | 实现 | 管什么 | 判定键 |
| --- | --- | --- | --- |
| 块台账 | `src/prompt-blocks.js` | mechanics / style / sticker / slang 的 `full` / `ref` / `omit` | 会话 + 资产名 + 16 位指纹 |
| 角色卡刷新 | `src/role-refresh.js` | 角色卡整卡 | 会话 + 卡指纹（`sha256(name\nhint).slice(0,16)`） |
| 块级覆盖 | `prompt-blocks.mjs` + `config.promptBlocks` | 每块 `enabled` / `maxChars` | 块 id |

三者都对，但都只认自己的名字，没有一个共同的「资产」概念——所以「这一轮到底投了什么」要在三个地方分别对账。

### 2.5 平台提示词的读取为什么不可靠

`src/user-side/prompt.mjs`：

- `parsePlatformPrompt`（`92-107`）只判**分段标记的语法完整性**（未闭合 / 重名 / 未知层名 / 顺序颠倒 / 正文在标记外 / resident 为空）。结构坏了就**降级为「整份当 resident」**，不报错。
- 正文里的 `【这个地方是什么样】`、`【认人：只认 QQ 号】`、`【内容形态】` **一个字都不参与读取**——它们纯粹是给人看的装饰。
- 于是「用户删掉了认人规则」这件事，系统**在语义上完全不知道**：字数变少了、token 省了、模型少了这条事实，没有任何地方记录下来。

### 2.6 模型实际看到的全景

「注入块」不只桥接一家。模型一轮实际收到的东西有**四层**来源，只有第一层桥接管得到：

| 来源 | 内容 | 谁决定 | 桥接能改吗 |
| --- | --- | --- | --- |
| **桥接运行期** | 唤醒提示词（25 个内置块 + 插件块 + 快照 + 媒体行） | 本仓库 | 能，且应统一 |
| **平台预设（构建期）** | `profiles/agent-platforms/dsh/render.yml:66-72` 的 `persona.header` — 5 行英文，经 `:20-22` 的 `prefix: '${persona}'` 编成 `@deepseek-ai/dsh-persona` 的 prefix，位于最前 | 本仓库，但**构建期固化** | 改 yml 需重新编译预设 |
| **平台自身** | DSH 的系统提示、工具描述、技能目录、MNEMON 快照 | DSH | 不能；只能避免冲突 |
| **压缩** | `render.yml:58-61` 的 `thresholdChars: 50000` / `headChars: 45000` / `tailChars: 2000`，由 `:50-55` 的 `@deepseek-ai/dsh-compaction-tool-result-pruner` 执行 | 本仓库配置 | 能调阈值，但裁的是**工具结果**，不是提示词正文 |

两点结论：

1. **推进 system prompt 的只有 `persona.header` 一处**，且它对所有会话相同、运行期改不到（`scripts/test-passthrough-plan.mjs:60` 断言 `created.systemPrompt === undefined`，注释写「没有 system 通道」；`promptChannel` 恒为 `{channel:'prefix'}`）。ACP 侧连 render.yml 都没有，桥接不向对端注入预设。
2. 所以「按会话变化的东西」全部落在唤醒提示词里，**这就是它必须结构化的根本原因**——它承担了整个 system prompt 的职责，却没有任何 system prompt 的结构。

### 2.7 折叠：两处，都在产生提示词文本

**A. 资产折叠**（`src/prompt-blocks.js` + `notices/identity.mjs`）

机制没变时，整段正文换成一行引用，省 token：

```js
// src/prompt-blocks.js:27-32
export const BLOCK_REFS = {
  slang:     blockRefSlang('slang（op=slang_query）'),
  mechanics: blockRefMechanics('admin（op=get_prompt）'),
  style:     blockRefStyle('admin（op=get_prompt）'),
  sticker:   blockRefSticker(),          // '想发就调 act（op=send_sticker）…'
};
```

触发条件：会话内指纹未变；上限是 `REFRESH_EVERY_WAKES = 30` 次唤醒或 `REFRESH_EVERY_MS = 12h` 强制全量一次（`:18-20`）。

三个问题，一个比一个深：

1. **折叠决策在块渲染之前**。`bridge.js:15720-15721` 先把 `mechanicsPrompt` / `stylePrompt` 算成文本（折叠时就是那条裸行），再交给 `core-mechanics`（`:2313`）/ `core-style`（`:2320`）原样吐出。所以折叠态下那一块**没有任何标签**，模型看不出「这里本来有一节，只是折叠了」——**折叠和不存在在文本上长得一模一样**。
2. **折叠行必须带工具语法，而归属规则禁止它**。`check-text-ownership.mjs` 规则 2 规定 `src/runtime/prompt-texts/**` 不得出现 `op=` / `timeoutMs=` / `throughSeq=`，理由是对的（核心文本不该教怎么调工具）。但折叠后若不给「怎么取全文」，模型这一轮就没有可执行动作。规则和需求正面冲突——这就是 §1 里那条红灯。
3. **折叠行绕过工具名解析**。`promptVarsV2`（`bridge.js:15639-15661`）本已按平台能力现算 `tool.admin_prompt`，并在平台缺工具时发告警；`BLOCK_REFS` 却把 `admin（op=get_prompt）` 写死。平台没有 `admin` 时，折叠行会**告诉模型调用一个不存在的东西**。

**B. 消息折叠**（`src/inbox/index.mjs` `foldIfNeeded` `:199`）

超出单会话保留条数时，最老的区间折成一条 digest；提示词侧由 `foldedHistoryNotice`（`src/runtime/prompt-texts/notices/core.mjs:107-110`）说明：

```
【更早的消息（已折叠）】共 {{count}} 条，这里留 {{shown}} 条开头一行；要全文用 {{snapshot}}(since={{since}}) 读。
```

这处设计是对的（给了取回路径），但它同样是**一条无归属的散句**，且和资产折叠用两套完全不同的词汇（「已折叠」vs「和上次一样」）。

**C. 预览看不到折叠态**：`bridge.js:15760` 的 `full(stylePromptDecide(...))` 强制全量，所以控制台预览永远显示完整正文——**折叠态在生产里是什么样，没有任何界面能看**。

### 2.8 遵循性审计：12 个声明维度

「注入块被不被遵循」分两个层面。**代码层面**可以静态核实：

| 声明 | 声明位置 | 实情 | 证据 | 批次 |
| --- | --- | --- | --- | --- |
| `slot` | 块定义 | 内置块生效；**插件块不生效**（`render()` 忽略 slot） | `prompt-blocks.mjs:293` vs `bridge.js:14397` | B2（删除） |
| `priority` | 块定义 | 内置与插件块**都生效**（`render():186` 第一行就按 priority 排）；问题在于它同时被当成「全局顺序」用于 `list()`，与 `slot` 争抢语义 | `prompt-blocks.mjs:186`、`:158-165` | B5 |
| `timing: 'reason'` | 块定义 | **生效**，支持 `memberJoin` 前缀 | `prompt-blocks.mjs:73-77` | — |
| `timing: 'on-event'/'on-change'` | 块定义 | **不生效**：注册表不筛，全靠 render 自己返回空串 | `:39-40` 注释自认 | B2 |
| `profiles` | 块定义 | 内置生效；插件块不生效；白名单两处不一致 | `verify-adaptation.mjs:592` vs `prompt-blocks.mjs:36` | B0/B5 |
| `settings` | 块定义 | **完全没人读**：存了、`list()` 漏出、`status()` 不输出 | `:117` 存，`:348` 无 | B2 |
| `maxChars` | 块定义 / 覆盖 | 生效，但**硬切半句**（`text.slice(0, limit)`） | `:215` `:260` `:328` | B2 |
| `maxTotalChars` | 注册表构造 | `render()` 有总量栅栏；`renderProfileSync()` **完全没有** | `:48` `:216` | B2 |
| `enabledDefault` | 块定义 | **硬编码 `true`**，不可声明 | `:118` | B5 |
| `perBlockDefault` | 构造选项 | **只兜底 `owner === 'core'`**；选项自身的注释（`:55`）也是这么写的，但文件头 `:15-16` 的「对任意 owner 生效」指的是 `setOverrides`，两句话被放在一起读就成了矛盾 | `:55` `:90` | B2 |
| `owner` | 块定义 | **可被插件伪造**：非空字符串直接采用，写 `owner:'core'` 即享 core 兜底 | `:79-82` | B5 |
| 契约（必需段落） | 无 | **不存在这个概念** | — | B4 |

另一层面是**模型是否遵守**这些规则（比如 style 的「单条 ≤30 字」「不总结不劝架」）。这一层静态查不出来，需要真实会话证据，本方案只做两件可确定的事：

1. **消除互相冲突的指令**：冲突的规则无法被遵守。已知的冲突面：`core-proactivity`（【积极性】）与 style 的 `【保持主体性】`/`【该说/不该说】` 语义重叠；`core-turn`（收尾契约）与 style 的 `【分条与节奏】` 都在讲「每条怎么发」；折叠行的工具语法与归属规则冲突（§2.7）。
2. **让「投了什么」可对账**：装配器回传每块的状态与字数后，才能对同一条会话比较「这轮给了什么 / 回成什么样」。这是行为审计的前置条件，不是行为审计本身。

### 2.9 技术债清算清单

「彻底、不留债」的落点是这张表——每一项都有位置、有归属批次，不做「以后再说」：

| # | 债 | 位置 | 批次 |
| --- | --- | --- | --- |
| 1 | 折叠行含工具语法，与归属规则冲突（红线） | `notices/identity.mjs:40-73` | B0 |
| 2 | 块 profile 白名单与门禁不一致（红线） | `verify-adaptation.mjs:592` | B0 |
| 3 | 索引指向不存在的 `PROMPT_LAYERS.md` | `docs/README.md` 原 35 / 169 行 | B0（本稿已修） |
| 4 | `slot` 缺省 `'core'`，不在 `PROMPT_BLOCK_SLOTS` 内 | `prompt-blocks.mjs:113` | B2 |
| 5 | `settings` 死字段 | `prompt-blocks.mjs:117` | B2 |
| 6 | 单块上限硬切半句 | `prompt-blocks.mjs:215` 等 3 处 | B2 |
| 7 | `renderProfileSync` 无总量栅栏，插件块默认不限 | `prompt-blocks.mjs:286-338` | B2 |
| 8 | `list()` 按 priority 排序，与控制台暗示的「注入顺序」不符 | `prompt-blocks.mjs:160` | B2 |
| 9 | `perBlockDefault` 只兜 core | `prompt-blocks.mjs:90` | B2 |
| 10 | `begin()` 连预览一起计数，统计被污染 | `prompt-blocks.mjs:167` | B2 |
| 11 | 预览只回字数不回正文，文档却承诺正文 | `bridge.js:15768-15781` | B2 |
| 12 | 预览强制 full，看不到折叠态 | `bridge.js:15760` | B6 |
| 13 | 插件块忽略 `profiles`/`timing`，且走 `render()` 而非装配器：永远排最末、关不掉 | `bridge.js:14397-14409`、`prompt-blocks.mjs:185-231` | B2（接入装配器）/ B5（补 `profiles`/`timing` 语义） |
| 14 | `corePromptBlocks` 从未传给插件内核，两个注册表隔离 | `bridge.js:2484-2507` | B5 |
| 15 | `/api/plugins` 的 `promptBlocks` 被 coreStatus 覆盖 | `bridge.js:6151-6163` | B5 |
| 16 | `registerBlock` staging 无条件 `return true`，非法定义静默丢 | `kernel.mjs:408-411` | B5 |
| 17 | `owner` 可伪造 | `prompt-blocks.mjs:79-82` | B5 |
| 18 | 块 id 全局拒绝，与文档「同一插件内唯一」不符 | `prompt-blocks.mjs:103-106` | B5 |
| 19 | `style.md` 无分层标记，整份当 resident | `profiles/platforms/qq/style.md` | B3 |
| 20 | 平台提示词缺「必需段」概念 | `src/user-side/prompt.mjs` | B4 |
| 21 | `writePlatformBehavior` 对 `prompt` 零校验（只 trim） | `src/platforms/index.mjs:389-392` | B4 |
| 22 | 平台机制保存失败只落一行灰字、成功不回填 | `prompt-card.js:77-93` | B4 |
| 23 | `?section=` 后端支持、前端从未使用 | `bridge.js:7129-7137` | B4 |
| 24 | 人格页丢弃后端算好的 `warnings`/`stats`/`sections` | `persona/page.js:233-234` | B4 |
| 25 | `requiresRestart` 与界面「下一轮唤醒生效」互相矛盾 | `platform-detail.js:461` | B4 |
| 26 | 45 处 `【】` 标题零读取 | `notices/*.mjs` | B7 |
| 27 | 6 个模板里 5 个无标题 | `prompt-texts/*.md` | B7 |
| 28 | `check-text-ownership` 用目录代理归属，误伤折叠行 | `check-text-ownership.mjs` | B8 |
| 29 | `docs/design/PROFILE_INJECTION_CONFIG.md` §2 块清单与实际不符（多出 5 个、名称也对不上） | `docs/` | B8 |
| 30 | `docs/spec/PLUGIN_KERNEL.md` 仍提已不存在的 `core-digest` | `docs/` | B8 |

---

## 3. 设计原则

1. **一个信息只说一次。** 标签表达了的信息，不再用 `【】` 重复。`【】` 只保留在**语义层有子分节需求**的地方（如 `mechanics.md` 里 `<content-shapes>` 内部的分类行）；装配层标签内部一律不再加 `【】` 行首标题——平台资产的 `【】` 标题直接删掉，不并存。
2. **给模型看的和给程序看的分开。** 正文里只放模型需要读的东西；版本、契约、白名单放进 `platform.yml` / manifest。标签是唯一的例外——它同时服务两边，这是它值得存在的原因。
3. **单一装配点。** 顺序与包装只在一处决定；任何「某段自己拼进去」的旁路都是缺陷。
4. **折叠是一种状态，不是一种缺失。** 折叠后的段落必须仍然可识别（存在、为何省略、怎么取回），否则模型无法区分「没有这一节」和「这一节省了」。
5. **归属按标签判，不按文件路径判。** 谁有权写工具语法，应该由它说的是什么决定，而不是由它存在哪个目录决定（§4.7）。
6. **契约可声明、可到期。** 每类资产声明自己必须有哪些段；声明是数据，不是代码分支。
7. **不设第二套口径。** 按 `DEVELOPMENT_RULES.md`：改完旧格式即非法——读到 `<!-- section:` 或没有 `<resident>` 的文件直接报错，不降级、不兼容。

---

## 4. 方案总览

三层，自上而下：

```
词表（prompt-tags.mjs）      标签名、语法、解析、包装 —— 唯一一处知道「标签长什么样」
   ↓
装配器（prompt-assembly.mjs） 有序部件清单 → 一段带标签的正文 —— 唯一一处决定顺序与边界
   ↓
契约（prompt-contract.mjs）  每类资产必须有哪些标签 —— 写口、读口、表单、门禁共用一份判定
```

### 4.1 标签语法

```
标签   := '<' 名称 [属性] '>'   |   '</' 名称 '>'
名称   := [a-z][a-z0-9-]{1,39}          （与 prompt 块 id 的正则一致）
属性   := 名 '=' '"' 值 '"'，每枚标签 0~2 个（`collapsed` 与 `truncated` 可同时出现）
```

规则：

- 不收自闭合、不收嵌套同名、同一层同名只允许一次。
- **未闭合或未知标签是错误**，报错带行号；不降级、不猜测。
- 属性只表达**状态**，不表达来源：允许 `collapsed="1"`（折叠）、`truncated="1"`（截断）与 `mode="full|groups|names"`（只给 `<actions>`：这一节的清单给到多细）。来源记在台账与控制台，不进正文——模型不需要知道哪一段是谁写的，它需要知道这一节是什么、有没有缺东西。
- **解析只发生在资产文件与装配前的部件上，绝不解析装配后的成品。** 因此正文里出现用户随手打的 `<` 不会破坏任何东西——这也是不引入转义的原因（转义要么让模型读到 `&lt;`，要么得多一层还原，两头都是成本）。

### 4.2 三套词表，同一套语法

| 层 | 谁写 | 出现位置 | 作用 |
| --- | --- | --- | --- |
| **投递层** `<resident>` / `<ondemand>` | 用户（平台提示词文件顶层） | 只在文件里，装配时被消费、不进成品 | 决定这段投不投 |
| **装配层** `<identity>` 等 11 个（另有外层 `<bridge-context>`） | 桥接 | 成品正文 | 给模型划边界，给程序做体检 |
| **语义层** `<platform-shape>` 等 | 用户（资产文件内层）+ 插件 | 成品正文（跟着装配层的块一起） | 声明「这一节讲的是什么」，**必填校验的对象** |

### 4.3 分类矩阵

装配层 12 个类别（11 个部件 + 1 个外层），每个类别的 owner / 生命周期 / 投递策略都不同——这张表就是「系统性地重新整理分类」的落点：

| 标签 | 讲什么 | owner | 生命周期 | 投递 | 载体 |
| --- | --- | --- | --- | --- | --- |
| `<notice>` | 这一次唤醒的特殊情况（补收 / 令牌抄错 / 换卡 / 调度合并） | 内核 | 事件 | on-event | 运行期 |
| `<identity>` | 我是谁：平台账号、会话令牌、当前角色名 | 内核 | 每轮 | always | notices |
| `<persona>` | 人设卡全文 | **用户资产** | 变则投 | full（指纹） | `roles/*.md` |
| `<safety>` | 能做什么、不能说什么、话怎么送出去 | 内核 | 每轮 | always | `safety-prompt.mjs` |
| `<mechanics>` | 这个平台怎么运作（事实） | **平台目录，可改** | 变则投 | full/ref/omit | `mechanics.md` |
| `<style>` | 用什么语气说话（风格） | **平台目录，可改** | 变则投 | full/ref/omit | `style.md` |
| `<situation>` | 此刻：唤醒原因、未读、积极性、参与度 | 内核 | 每轮 | always | 运行期 + 模板 |
| `<memory>` | 我记得什么：话题 / 想法 / 印象 / 在场人物 / 群规则 | **插件**（`memory` 内置插件，块 id `memory`） | 每轮 | always | `state/plugins/memory/store.json` |
| `<resources>` | 我手上有什么：技能清单、收藏的表情包 | 内核 + 插件 | 每轮 | always | 运行期 |
| `<snapshot>` | 这一批消息（含折叠摘要与媒体行） | 内核 | 每轮 | always | 运行期 |
| `<actions>` | 怎么发、怎么收尾、有哪些动作可用、**怎么取回省略的内容** | 内核 | 每轮 | always | 模板 |
| 插件自有标签 | 每个块用自己的标签；要归到某一段就声明 `into`（见 §7.2）。不再有统一的兜底类别 | **插件** | 声明式 | 按声明 | 插件 |
| `<bridge-context>` | **外层**：整段都是桥接上下文，不是某个人说的话 | 内核 | 每轮 | always | 装配器 |

**一个类别可以有多个贡献者。** 内置块和插件块都可以落到同一个类别里；装配器先在类别内按 `priority` 排序，再合并成一段、**只包一次标签**。所以 `<memory>` 里既有内核的话题与印象、也有插件塞进来的摘要，模型读到的是一个连贯的「我记得什么」，而不是两个抢地盘的同名标签。谁贡献了哪一段记在台账与控制台，不进正文。

另有一类**不进成品**：

| 类别 | 载体 | 说明 |
| --- | --- | --- |
| `system-baseline` | `profiles/agent-platforms/dsh/render.yml` | 构建期编译、进 system prompt、对所有会话相同。纳入本分类体系只为让「系统提示词」这一类有落点；其形态、编译链、校验方式均不变（只校一条：不得出现按会话变化的事实）。**它不是标签**，不占 `PROMPT_TAGS` 的 12 个位置，也不参与装配顺序。 |

### 4.4 顺序

现行 7 个 slot（`head → identity → behavior → resources → situation → action → tail`）只影响顺序、不影响可辨识度，而且它的缺省值 `'core'` 根本不在词表里（§2.9 债 #4）。新方案**把 slot 整个删掉**：类别标签本身决定位置，`priority` 只负责同一类别内的先后。新顺序按「模型读这段时该先知道什么」排：

```
notice → identity → persona → safety → mechanics → style
       → situation → memory → resources → snapshot → actions → plugin
```

相对现在的三处实质变化：

1. `<situation>` 从末尾提到 `<mechanics>` 之后——唤醒原因紧跟身份，而不是压在 80% 处；
2. `<persona>` 从 `head`（「这次唤醒之前发生的一件事」）挪到 `identity` 之后——它讲的是「我是谁」，不是「发生了什么」；
3. `<actions>` 收拢到最末——「说完怎么交出去」是收尾契约，放最后最自然；它同时是 §4.6 折叠取回路径的唯一出口。

**顺序变化会影响模型行为**，所以它必须与「加标签」**分两批上线**：B2 只包装、不改序；B2b 才改序。一次上线同时动了包装与顺序，出了问题分不清是谁的锅，也没法单独回退（回退成本从「撤销 B2b」变成「撤销全部」）。两批之间用同一组可观测量对照，见 §9.5。

### 4.5 装配器

新增 `src/runtime/prompt-assembly.mjs`：

```js
// 有序清单 = 类别词表本身：位置由数组下标决定，没有第二套 slot 概念
export const WAKE_PARTS = [
  { tag: 'notice',    required: false },
  { tag: 'identity',  required: true  },
  { tag: 'persona',   required: false },
  { tag: 'safety',    required: true  },
  { tag: 'mechanics', required: false },
  { tag: 'style',     required: false },
  { tag: 'situation', required: false },
  { tag: 'memory',    required: false },
  { tag: 'resources', required: false },
  { tag: 'snapshot',  required: false },
  { tag: 'actions',   required: true  },
];

export function assembleParts(parts) // → { text, blocks: [{tag, chars, status, contributors}] }
```

`parts` 按 `tag` 收口，每个 `tag` 下可以有**多个块**（内置 + 插件）。装配器对同一 `tag` 先按 `priority` 排序，再合并成一段、只包一次标签；`contributors` 记下这一节由谁拼成（`['core:core-people', 'plugin:memory:memory']`），进台账与控制台，不进正文。

`deliverPromptNow()` 的 7 处拼接全部改成「产出一个部件」，交给 `assembleParts`。空部件不出标签（与现在空块不占位一致）。`blocks` 回传每块字数与状态，控制台预览直接消费——今天预览只有字数、没有正文（`docs/design/PROFILE_INJECTION_CONFIG.md:139` 承诺了但没有），这一步顺手补齐。

`required` 只标「内核每轮必然产出、空着就是异常」的三类：`identity` / `safety` / `actions`。其余九类空着都是正常的，各有原因：`mechanics` / `style` 空是**投递策略**（`omit` 或折叠成 `ref`），`persona` 空是用户关掉了人格，`situation` / `memory` / `resources` / `snapshot` 空是**事实**（这一轮没有被叫醒的理由、没有记忆、没有收藏表情、没有新消息），`notice` / `plugin` 空是常态。把这些也标成 required，它们每轮都会被报一次「缺失」，误报一多，真正该看的告警就没人看了。为空时**不阻断**投递，只记一条 `prompt.assembly.missing` 事件，作为 §6 体检页的数据。

### 4.6 折叠态怎么表达

原则 4：折叠是状态，不是缺失。所以：

| 场景 | 现在 | 改成 |
| --- | --- | --- |
| 语感没变 | 一条裸行 `【说话风格】和上次一样，没有变化（完整内容用 admin（op=get_prompt）(section=style) 查）。` | `<style collapsed="1">和上次一样，没有变化。</style>`，取回入口在 `<actions>`（已实施） |
| 平台机制没变 | 同上，`【平台机制】…` | `<mechanics collapsed="1">和上次一样，没有变化。</mechanics>` |
| 表情包没变 | `【表情包】…想发就调 act（op=send_sticker）…` | `<resources collapsed="1">和上次一样，没有变化。</resources>`，发送能力由 `<actions>` 说 |
> 实现口径：折叠态由块的渲染函数返回 `{ text: FOLD_TEXT, collapsed: true }`，注册表经 `readRender` 归一后写进部件，装配器再落成 `collapsed="1"`。文案常量 `FOLD_TEXT` 由 `src/runtime/prompt-fold.mjs` 导出，四个资产共用；「怎么取回」只由 `<actions>` 说一次。
| 历史被折叠 | `【更早的消息（已折叠）】共 N 条…要全文用 {snapshot}(since=…) 读` | `<snapshot>开头一句「更早的 N 条已折叠，这里留 M 条开头一行」，再接这一批消息</snapshot>` |
| 段内续谈 | `continuity.md` 的 `（接着上面那段说。）` | 并进 `<snapshot>` 的首句，不再单独成段——续谈只有一个部件：这一段的新消息 |

关键改动：**「怎么取回」从四处折叠行里收出来，由 `<actions>` 统一承担一次**。

```md
<actions>
本回合可用的动作：
{{act.list}}

没内联的消息用 {{act.snapshot}}(since=…) 读；想看完整的平台机制或语感提示词，用 {{tool.admin_prompt}}(section=mechanics|style)。
</actions>
```

这样解决 §2.7 的三个问题：

1. **归属冲突消失**：`<mechanics>` / `<style>` 的折叠行只说「没变」，不再含工具语法；工具语法集中在 `<actions>`（本身就该讲动作）。
2. **不再说谎**：`{{tool.admin_prompt}}` 由 `promptVarsV2` 按平台能力现算，平台缺这个工具时那一句不出现（沿用现有 `missingToolNoticesV2` 的判定）。
3. **省 token**：4 条折叠行各带一遍工具语法的成本消失，改为 `<actions>` 里一句。

代价：折叠态下模型要多跳一步（先读 `<actions>` 才知道怎么取回）。可接受——`<actions>` 是 `always` 投递，且今天它本来就在。

### 4.7 谁有权写工具语法

`scripts/check-text-ownership.mjs` 现在是**按目录**判归属：

- 规则 1：`src/**`（除 `src/runtime/prompt-texts/**`）不得含中文 `【`
- 规则 2：`src/runtime/prompt-texts/**` 与 `profiles/platforms/**/*.{md,yml}` 不得含 `op=` / `timeoutMs=` / `throughSeq=`
- 规则 3：平台档案不得含旧工具名

目录是归属的**代理指标**，而 §2.7 证明它错了：折叠行必须给工具语法，它却住在被禁的目录里。改成**按标签**判：

| 标签 | 允许工具语法 | 允许中文 `【` |
| --- | --- | --- |
| `<actions>` | ✅（动作说明本来就是工具形态） | ✅ |
| `<notice>` | ✅（令牌抄错提示要报出参数名） | ✅ |
| `<identity>` `<safety>` `<situation>` `<snapshot>` `<memory>` `<resources>` `<bridge-context>` | ❌ | ✅ |
| `<mechanics>` `<style>` `<persona>` | ❌ | ❌（由标签承担分节） |
| 插件自定义的标签 | 由 manifest 的 `tagPolicy` 声明，默认 ❌ | 默认 ❌ |

判定方式：`check-text-ownership` 改为先按标签切段、再对每段施规则。对 JS 字符串字面量（`notices/*.mjs`）无法切段，改为**按导出函数映射到标签**——今天与工具语法相关的导出函数共 3 个，必须全部列出（漏一个就是留一个白名单洞）：`blockRefMechanics` → `<mechanics>`、`blockRefStyle` → `<style>`、`blockRefSticker` → `<resources>`。其中只有 `blockRefSticker` 把 `op=` 硬编码在函数体里（`notices/identity.mjs:70`，就是今天那条红灯），另外三个的 `op=` 是由 `src/prompt-blocks.js:28-31` 作为参数传进去的——所以按函数映射只是把「错在哪个目录」换成「错在哪个函数」，真正的收敛要等 B7 让这些函数只返回标签内文本。这条规则不完美，但比目录准得多，且随 B7 把 notices 标签化后，`notices/*.mjs` 会退化成常量表，规则自然收紧。

### 4.8 契约

新增 `src/runtime/prompt-contract.mjs`，一个函数三处用：

```js
// 返回 { ok, tags, missing, unknown, malformed }
export function checkContract(text, contract)
```

契约来自三处，优先级从高到低：平台 `platform.yml` 的 `prompt.contract` → 资产类型默认（`DEFAULT_MECHANICS_CONTRACT`）→ 空。

- **必需段缺失** → 提醒（表单角标 + 控制台「提示词体检」+ 运行期 `prompt.contract.missing` 事件），**不阻断保存**。
- **语法错误**（未闭合 / 未知标签 / 属性非法）→ **拒绝保存**，报错带行号。

---

## 5. 平台提示词：文件格式与必填校验

### 5.1 格式（改前 / 改后）

改前（`profiles/platforms/qq/mechanics.md`，现状）：

```md
<!-- section: resident -->
【这个地方是什么样】
- 两类会话：一对一私聊，和多人群聊。…
【认人：只认 QQ 号】
- 消息里的 QQ 号才是一个人的身份。…
【内容形态】
- 文字是主形态。…
<!-- /section -->

<!-- section: ondemand -->
【不常用的内容形态】
- 引用：…
<!-- /section -->
```

改后：

```md
<resident>
<platform-shape>
- 两类会话：一对一私聊，和多人群聊。…
</platform-shape>
<identity-rule>
- 消息里的 QQ 号才是一个人的身份。…
</identity-rule>
<content-shapes>
- 文字是主形态。…
</content-shapes>
</resident>

<ondemand>
<rare-shapes>
- 引用：…
</rare-shapes>
</ondemand>
```

三处变化，逐条对应你提的要求：

1. **分层标记从 HTML 注释换成标签**：`<!-- section: resident -->` → `<resident>`。注释只能表达「这行是什么」，标签能表达「这个范围是什么」，而且和装配层共用同一套语法与同一个解析器。
2. **语义分节从 `【】` 换成标签**：`【认人：只认 QQ 号】` → `<identity-rule>`。这是**唯一**的读取依据；`【】` 不再被任何代码读取（今天也不读，所以这不算收紧，是把「事实上的装饰」换成「事实上的契约」）。
3. **`【】` 标题直接删掉，不并存**：`<identity-rule>` 本身就是标题，人读文件时标签就是分节。理由见 §9 的实测——两者并存要多花 5.2% token，只保留标签是 1.3%。

> 如果你希望文件里保留中文小标题给人看（比如 `<identity-rule>` 后面再跟一行 `认人：只认 QQ 号`），可以做，但那一行会原样进提示词并计入预算。默认不做。

`style.md` 同理：11 个 `【…】` 变成 11 个语义标签（`<anti-ai>`、`<agency>`、`<when-to-speak>`、`<no-host>`、`<openers>`、`<pacing>`、`<quoting>`、`<stickers>`、`<presence>`、`<memory-hygiene>`、`<learn-from-group>`），补上顶层 `<resident>`。今天 `style.md` 完全没有分层标记（整份当 resident），补上后低频小节可以下沉到 `<ondemand>`。

### 5.2 契约声明（`platform.yml`）

```yaml
prompt:
  format: 2                      # 文件格式版本；读到不认识的值直接报错
  active: mechanics.md
  default: mechanics.default.md
  contract:
    mechanics:
      required: [platform-shape, identity-rule, content-shapes]
      recommended: [rare-shapes]
    style:
      required: []
      maxChars: 8000
```

- `format` 是给程序的，放 yml；正文只给模型看（原则 2）。
- `required` 缺失 → 提醒；`recommended` 缺失 → 不提。
- 没写 `contract` 的平台继承 `DEFAULT_MECHANICS_CONTRACT`——这就是「各平台通用」：新平台零配置也有三条底线可查。

### 5.3 四个校验面，一次判定

| 面 | 时机 | 行为 |
| --- | --- | --- |
| 写口 | `writePlatformPrompt` / `writePlatformBehavior` | 语法错 → **400 拒绝保存**；缺 required → **200 保存成功**，响应带 `contract.missing` |
| 读口 | `readPlatformPrompt` | 返回 `contract` 字段；坏结构 / 旧 `format` 直接**读取失败并告警，不产出可装配文本**（原则 7：不降级）；只有「缺 required」仍是可装配状态，`contract.missing` 随返回值带出 |
| 表单 | 平台 › 行为表现 | 编辑器上方结构条：`✓ platform-shape ✓ identity-rule ⚠ 缺 content-shapes [插入骨架]`；语法错定位到行 |
| 门禁 | `scripts/check-prompt-contract.mjs` | 出厂副本 `*.default.md` 必须满足自己的契约；不满足则 CI 红 |

**为什么不把「缺 required」也拦在写口**：编辑中途本来就会短暂缺标签，硬拦会让人存不了草稿、刷新就丢改动；而缺一条平台事实的后果是「模型少知道一件事」，属于质量下降，不是故障。写口拦的是**语法**——那是文件坏掉，与内容完整是两件事。这条与 `DEVELOPMENT_RULES.md` 规则 3「旧口径非法」不冲突：那是管**格式版本**，读到旧格式必须报错；这里是管**内容完整性**，允许残缺并明确告知。

### 5.4 存量资产怎么改

| 文件 | 动作 |
| --- | --- |
| `profiles/platforms/qq/mechanics.md` | 30 行 → 标签化，4 节 |
| `profiles/platforms/qq/mechanics.default.md` | 同批改到逐字节一致（`verify-adaptation.mjs` 有这条闸） |
| `profiles/platforms/qq/style.md` | 67 行 → 标签化，11 节 + `<resident>`，低频 4 节下沉 `<ondemand>` |
| `profiles/platforms/qq/style.default.md` | 同批改到逐字节一致 |
| `profiles/platforms/qq/platform.yml` | 加 `prompt.format` 与 `prompt.contract` |

---

## 6. 控制台

沿用既有形态（`DEVELOPMENT_RULES.md` 规则 4），不新增视觉语言：

| 位置 | 现状 | 改成 |
| --- | --- | --- |
| 平台 › 行为表现 › 平台机制说明 | 只有一行灰字的错误、保存后不回填、`?section=` 未接 | 结构条（缺什么 / 一键插骨架 / 点标签跳到那行）；保存后回填正文与出厂状态；接上 `?section=resident\|ondemand\|full` 预览；显示「resident N 字 / ondemand M 字」 |
| 平台 › 行为表现 › 语感提示词 | 零校验，清空即合法 | 同上的结构条；`behaviorInjection === 'off'` 时提示「这层现在不会被投递」 |
| 聊天行为 › 注入块 | 预览只给合并正文 + 字数列，无分块正文 | `assembleParts` 回传的 `blocks[]` 带正文，按块折叠展示；契约问题以 `contract.missing` 一起回 |
| 聊天行为 › 注入块 › 预览 | 强制 full，看不到折叠态 | 三档切换：`full` / `ref`（走真实台账）/ `auto`（按当前会话实际状态） |
| 新增：提示词体检 | 无 | 一页列出「当前提示词由哪些资产与块组成、各多少字、谁在投、折叠了什么、契约缺什么」——今天控制台没有任何一处能回答这个问题 |
| 人格与角色 | 后端算了 `warnings` / `stats` / `sections.v1\|v2`，前端全丢 | 接上（后端已就绪，纯前端改动） |

---

## 7. 插件：统一到同一套标准

### 7.1 今天的四条通道

| 通道 | 入口 | 受声明维度控制 | 控制台可见 | 可关闭 |
| --- | --- | --- | --- | --- |
| 前后缀 | `onPromptBuild` → `{prependText, appendText}` | 否 | 否 | 否（§7.8 删除） |
| 具名块 | `ctx.prompt.registerBlock(def)` | **否**（§2.8） | **否** | **否** |
| 人格正文 | `ctx.persona.register(provider)` | 是 | 是 | 是 |
| 记忆正文 | `ctx.memory.registerProvider()` | 是 | 是 | 是 |

具名块那条最像「插件提示词标准」，实际最残：`bridge.js:14397-14409` 只调 `render()`，不走 `renderProfileSync`；永远拼在最末；段内续谈也整段重发；`corePromptBlocks` 从未传给插件内核，两个注册表实例完全隔离；`enabledDefault` 硬编码 `true`，插件块关不掉。

### 7.2 三个动作，由插件自己选

插件对提示词的关系只有三种。宿主不规定用它做哪一件，只保证三件事：**声明得到、顺序确定、来源可见**。

| 动作 | API | 效果 |
| --- | --- | --- |
| **新增** | `registerBlock({ id, tag, priority, profiles, timing, maxChars, render })` | 自有内容进自己声明的类别，与内置块同权排队 |
| **修饰** | `decorate({ target, order, before, after, transform })` | 不夺走归属，只在目标块正文前后插入或就地改字，**仍包在目标标签内** |
| **覆盖** | `override({ target, render \| disable })` | 整段替换目标块，或让它本轮不投 |

`target` 有两种写法，但**不是三个动作都能用**：`{ block }` 精确到块，三个动作都支持；`{ tag }` 指的是整个类别，只给 `decorate` 用。`override` 不接受 `{ tag }`——把一个类别的全部贡献者一起替换或关掉，等于让别的插件刚注册的内容凭空消失，这不是「由插件自己决定」，而是不可预测。

`profiles` 与 `timing` 的取值直接沿用 §4.3 表格里的「投递」列：`always` → `profiles:['wake','context','continuity']` + `timing:'every-wake'`；`on-event` → 保留 `profiles` 并写 `timing:'on-event'`；`full/ref/omit` 是**资产投递策略**，由平台配置决定，不由块声明。这一列到两个字段的映射由 `prompt-vocab.mjs` 提供（`deliveryToDecl(delivery)`），免得每个插件各自解释。

```js
// 新增：进 <memory>，按 priority 插在系统自带的记忆块之后
ctx.prompt.registerBlock({
  id: 'digest', tag: 'memory', priority: 500,
  profiles: ['wake'], timing: 'every-wake', maxChars: 4000,
  render: () => digestText(),
});

// 修饰：往 <style> 里补一条，并顺手改个词
ctx.prompt.decorate({
  target: { block: 'core-style' },        // 或 { tag: 'style' } 作用于该类别全部块
  order: 10,
  before: '- 本群额外规矩：晚上十点后不主动开话题。',
  transform: (text) => text.replaceAll('客服', '群友'),
});

// 覆盖：整段换掉平台机制说明
ctx.prompt.override({
  target: { block: 'core-mechanics' },
  render: (ctx) => myMechanicsText(ctx),
  // 或 disable: true —— 这块本轮不投
});
```

`tag` 省略时用块 id（块名就是标签名）。系统类别（11 个部件 + 外层）是词表，由内核维护；插件块的标签名不能占用它们，但可以**声明 `into` 落进其中任一类**，也可以自带一个容器把别的块收进去——这样 §4.3 的分类才守得住，插件又不被挤进同一个兜底名字里。

**但「能落进」不等于「该落进」。** 插件自有内容默认落在自己的标签里（不写 `into` 就是顶级块），只有确实属于某个系统类别语义时才声明 `into`，例如提醒与通知走 `<notice>`、环境与在场信息走 `<situation>`、长期记忆补注走 `<memory>`。只有内容确实属于某个内置类别的语义时才复用那一类，例如提醒与通知走 `<notice>`、环境与在场信息走 `<situation>`、长期记忆走 `<memory>`。判断标准只有一条：**别的主语是否也会产出同类内容**。把插件私有的知识塞进 `<memory>` 这类通用段落，会让模型读到的是「被某插件专属数据稀释过的通用语义」，属于把可用性债务转嫁给内核——§7.2 举的 `digest` 例子是往 `<memory>` 加块，前提是它真的是记忆摘要；黑话表、表情包清单、插件私有统计这类内容不属于任何内置类别，一律留在 `<plugin>`。

### 7.3 流水线：固定五步，顺序不可调

```
base        = 块自己的 render()
override    → 至多一个，替换 base（disable 则整块退出）
decorate.transform  → 按 order 链式改正文
decorate.before / after → 按 order 拼在标签内前后
截断        → 按段落边界（§7.6）
包标签      → <tag collapsed="1" truncated="1">
```

三条确定性规则，都是为了「同一组插件在任何加载顺序下产出同一段文本」：

1. **`override` 每块只允许一个**，第二个注册直接失败。要叠加请用 `decorate`——两种叠加语义混在一起就再也说不清最终文本长什么样。
2. 多个 `decorate` 按 `order` 升序，同 `order` 按 pluginId 字典序；`before` 正序拼在前，`after` 正序拼在后。
3. `decorate` 作用在 `override` 的输出上（先覆盖、再修饰），不可调。

### 7.4 manifest 声明

```json
"prompt": {
  "blocks": [
    { "id": "digest", "tag": "memory", "priority": 500,
      "profiles": ["wake"], "timing": "every-wake", "maxChars": 4000,
      "template": "digest.md" }
  ],
  "decorates": [{ "target": { "block": "core-style" }, "order": 10 }],
  "overrides": [{ "target": { "block": "core-mechanics" } }],
  "tagPolicy": "deny"
}
```

`tagPolicy` 取 `deny | allow-tool-syntax | allow-brackets`，缺省 `deny`，与 §4.7「插件自定义标签默认禁」一致；要从宽由插件自己声明并承担 CI 红。B5 的字段清单里必须包含它（四个 → 五个）。`template` 与 `render` 的关系只有一条：**给了 `template` 就用文件渲染，`render` 只提供模板变量**；没给 `template` 才用 `render` 作正文。两者同时给正文就无法回答「这个块到底写在哪」，因此注册时二选一，同时给则加载失败——`template` 让插件提示词也能享受 `{{var}}` 与条件段，不必再手写字符串。

**声明与注册必须互相兑现**：声明了却没注册 → 插件加载失败；注册了却没声明 → 加载失败。这条不只管新块，也管 `decorates` / `overrides`——于是**安装之前**就能从 manifest 读出「这个插件会动哪些块」，而不是装上以后在提示词里发现某一段变了样。

### 7.5 归属规则对插件同样生效

§4.7 的所有权判定在**装配前的部件上按标签执行**（与 §4.1「不解析装配后的成品」一致），且不区分来源：插件往 `<mechanics>` 里塞 `op=`，和内核往里塞，判定结果一样。落地方式：装配器对每个部件文本先按标签切段再施规则，同一份判定函数也被 CI 复用。

- CI / `verify:adaptation`：硬红，拦合并。
- 生产：只记 `prompt.ownership.violation` 审计并在体检页标红，**不阻断投递**——阻断会让整个聊天挂掉，代价远大于一条越界文案。

### 7.6 上限必须写成声明，不能靠兜底

今天插件块 `maxChars` 默认 `null`（不限），`renderProfileSync` 又没有总量栅栏（§2.9 #7）——一个写坏的插件可以把唤醒提示词撑到任意长，而**唯一的告警只在总量超过 20000 字时响一次**，不阻断。

改成：

- manifest 的 `prompt.blocks[].maxChars` **必填**，缺省不合法；
- 装配器对每个插件段做**硬上限 + 可见截断标记**（不切半句，见 §7.7）；
- 总量超过 `config.limits.promptBlocks.total` 时，**插件段**按声明顺序从后往前整段省略并告警；内置块不参与裁剪。这一步**不在块流水线里**——它发生在装配完成时对整组 `plugin` 贡献的处理，所以流水线仍是五步。

### 7.7 截断不能切半句

`text.slice(0, limit)` 现在会切在句子中间（`prompt-blocks.mjs:215` / `:260` / `:328`），而文件头注释写的是「宁可少一块，也不截半句话」——注释和实现对不上。改成：

1. 按段落边界切（`\n\n` → `\n` → 句末标点）；
2. 一定截不出干净边界时整块省略，状态记 `budget`；
3. 被截断的块在标签上留 `truncated="1"`，让模型知道这里少了东西，也让人在日志里能对上。

### 7.8 取消 `onPromptBuild`

今天 `onPromptBuild` 返回 `{prependText, appendText}`，经 `kernel.mjs:838-877` 拼到首尾，**绕过一切标签与契约**；而且它拿得到整段 `text`，一个插件就能把任何结构改烂——这恰恰是本方案要消灭的那类旁路。全仓没有真实使用者（只有 `scripts/test-plugin-kernel.mjs:38` 与 `scripts/audit-bridge-harness.mjs:820` 的桩）。

按 `DEVELOPMENT_RULES.md` 规则 1：**删除钩子**。等价能力由 `decorate({ target: { block } })` 与 `decorate({ target: { tag } })` 承担，测试同步改。四条通道收成三条，且三条共用同一套标签与契约。

外层 `<bridge-context>` **不可装饰**——它是装配器自己的框，没有块可挂，也不该给插件。需要在整段末尾补一句话的插件，注册一个不带 `into` 的块即可（顶级块排在系统标签之后，按优先级升序、同序按名字）。这样「首尾随便插」的能力被有意收掉：那正是今天 `prependText` / `appendText` 破坏结构的方式。

### 7.9 卸载与生命周期

现状是完整的（`kernel.mjs:300-345` 的 `disposeEntry`，五个入口都汇到它，`test-plugin-kernel` 锁定），本方案不动，只补两条：

1. `setOverrides` 里属于已卸载插件的条目要在卸载时清掉，否则重新启用会继承更早的开关；
2. 该插件的 `decorators` / `override` 必须在同一处清掉——否则核心块会一直挂着别人的修改，而插件已经不在了。

---

## 8. 批次与门禁

按 `DEVELOPMENT_RULES.md` §3 的顺序（schema → 调用点 → 表单 → 提示词 → 文档 → 删旧），一次到位，不留过渡态。

| 批次 | 内容 | 收尾门禁 |
| --- | --- | --- |
| **B0 止血** | 修两处红灯：①`BLOCK_REFS` 的「怎么取」从四条折叠行收出——B0 只做「删掉 `op=` 表述」，把取回句的落点交给 B6 的 `<actions>`（中间几轮不带取回提示，比教模型调不存在的工具更安全）；②`verify-adaptation.mjs:592` 的白名单补 `continuity`。索引勘误（本稿已修）。 | `verify:adaptation --layer repo` **0 红** |
| **B1 词表与解析** | 新增 `src/runtime/prompt-tags.mjs`（语法、解析、包装、行号报错）；单测覆盖未闭合 / 重名 / 未知 / 属性非法 | `node --test scripts/test-prompt-tags.mjs` |
| **B2 装配器** | 新增 `prompt-assembly.mjs`；§2.3 的 7 处拼接改成 11 个部件 + 1 个外层；输出加标签；补齐 §2.9 的 #4-#11（`slot` 删除、`settings`、截断、总量栅栏、`list` 排序、`perBlockDefault`、`begin` 计数、预览正文）；`prompt-budget.jsonl` 的 `blocks[]` 把 `slot` 字段换成 `tag`、并补 `turnId`（**只对 B2 起新写入的行生效**：旧行按 `DEVELOPMENT_RULES.md` §3 不迁移、不回填，§9.5 的统计口径按「新段样本」计算）；同步更新 `docs/design/PROFILE_INJECTION_CONFIG.md` | golden 重捕 + 逐块语义对照；`test-prompt-registry` / `test-core-prompt-blocks` 全绿；`docs/design/PROFILE_INJECTION_CONFIG.md` 与实现一致 |
| **B2b 顺序重排** | 只改 `WAKE_PARTS` 的次序（§4.4），不动包装 | 前后各 3–5 天，§9.5 三个指标偏离超 15% 即回退本批（B2 保留） |
| **B3 平台资产** | `mechanics.md` / `style.md` 标签化；`.default.md` 同批逐字节一致；`platform.yml` 加 `format` + `contract`；`prompt.mjs` 改用标签读取，旧注释标记报错 | `verify:adaptation --layer repo`；`test-platform-prompt` 全绿 |
| **B4 契约与校验面** | `prompt-contract.mjs`；写口/读口/表单/预览/体检五处接上；`check-prompt-contract.mjs` 新闸；补齐 #20-#25 | 把 `mechanics.md` 的 `<platform-shape>` 改名为 `<platform-shap>` 后，`verify:prompt-contract` 报 `missing: [platform-shape]`；改回即绿 |
| **B5 插件标准** | manifest `prompt.{blocks,decorates,overrides,tagPolicy}`（`template` 写在 block 里）；声明↔注册互验；`registerBlock` / `decorate` / `override` 三条 API；接入装配器与 `setOverrides`；块级 `template` 渲染；`maxChars` 必填；控制台可见；**删除 `onPromptBuild`**；补齐 #14-#18 与 #13 的 `profiles`/`timing` 部分（#13 的「接入装配器」在 B2） | `test-plugin-kernel` 扩充；停用/卸载后 `blocks` 与 `decorators` 归零；声明 `template` 但文件缺失 → 加载失败 |
| **B6 折叠** | 折叠态标签化（§4.6）；`<actions>` 承担取回路径；消息折叠摘要作为 `<snapshot>` 的首句；预览支持 `ref` / `auto` 两档；补齐 #12 | 折叠态下模型仍能取到全文（用固定上下文断言文本） |
| **B7 文案统一** | `notices/*.mjs` 的 45 处 `【】` 收成标签或内部子节；6 个模板加标签；`check-prompt-texts.mjs` 扩展（标签必闭合、变量仍白名单） | `node scripts/check-prompt-texts.mjs` |
| **B8 门禁收口** | `check-text-ownership.mjs` 改为按标签判归属（§4.7）；新增 `check-system-baseline.mjs`（`render.yml` 的 `persona.header` 不得出现按会话变化的词：群聊 / 私聊 / 只读 / 完全访问 / 权限档——`render.yml:63-65` 写了这条规则，但今天没有任何东西在检查它）；修文档漂移 #29/#30；`docs/README.md` 索引同批 | `verify:adaptation --layer repo` **0 红** |

批次之间的真实依赖只有两条：B0 必须最先（否则新门禁套在两条老红上，红了也看不出来）；B3 依赖 B1（平台资产要用标签解析器）。B2 与 B3 **无依赖**——装配器只消费块返回的部件，不读平台资产里的标签（§4.1 的「绝不解析装配后的成品」就是为此）。`mechanics.default.md` 与 `mechanics.md` 的「逐字节一致」闸意味着两份文件必须在同一批次里改完。

---

## 9. 代价、风险与实测数

### 9.1 token

以 4727 字的 `default.atMention` 为基准实测：

| 做法 | 增量 | 占比 |
| --- | --- | --- |
| 11 个部件各加开闭标签（该夹具里 `resources` 为空，实际落地 10 个），`【】` 全保留 | +176 token | **+5.2%** |
| 同上，但删掉被标签取代的 22 个 `【】` 标题 | +44 token | **+1.3%** |
| 再把 4 条折叠行的工具语法收编进 `<actions>` | 常在态 +18（多一句取回说明）、折叠态 −32，合计约 **+1.8%** | — |

所以「标签替代【】、不并存」不是审美选择，是预算选择。验收线有两层：**层一**（B2 收尾，硬线）新夹具字数 / 旧夹具字数 ≤ 1.03；**层二**（B7 收尾，目标线）+1.8%。两者分母都只算唤醒提示词正文，不含媒体行与快照。

### 9.2 测试影响面（必须同批改）

| 对象 | 规模 | 说明 |
| --- | --- | --- |
| `【】` 断言 | 20+ 条，散在 8 个测试文件 | `test-core-prompt-blocks` / `test-issue-regressions` / `test-integration-v030` / `test-backfill` / `test-agent-token-guard` / `test-prompt-blocks` 等 |
| 黄金夹具 | 4 个变体 × 13 个 reason | 逐字节比对；**重捕会把意外改动一起固化** |
| `test-platform-prompt` | 整个文件 | 测的就是 `parsePlatformPrompt` 的分段与 problems |
| `check-prompt-texts` | 3 处字面上限 | 加标签会占字数，上限要同步重算 |
| `check-text-ownership` | 规则 1/2/3 全改 | 换成按标签判，需要重写判定与全部用例 |

**重捕的正确做法**：先写一次性对照脚本（不提交），把旧夹具与新渲染按块切开逐块比字符，确认「内容相同、只是包装不同」之后再 `--capture`。只跑 `--capture` 等于把 bug 一起接受。

### 9.3 行为风险

- **顺序重排**（§4.4）与 `【】` 消失都可能改变模型行为。因为模型输出正文**没有任何一处留存**（`state/turn-log.jsonl` 每回合只有 `terminal`/`steps`/`toolCalls`/`promptChars`；`state/outbound.jsonl` 只有 `{at,key,quote}`；`state/inbox/**` 只有别人发的消息），所以**无法事后回放构造基线**，只能靠上线前后的真实使用对照。B2b 因此单列一批：B2 上线后观测 3–5 天拿到「包装后」的基线，再上 B2b，再观测同样长度。可算指标与数据缺口见 §9.5。
- **折叠态多跳一步**（§4.6）：模型要先读 `<actions>` 才知道怎么取回。B6 要验证「折叠态与全量态的行为是否等价」，不等价就退回折叠行自带取回路径（并相应放宽归属规则，而不是偷偷违规）。

### 9.4 不做什么

| 不做 | 原因 |
| --- | --- |
| 双格式解析（有标签走标签、没有走 `【】`） | `DEVELOPMENT_RULES.md` 规则 1；且两套路径要养两套测试 |
| 角色卡内部标签化 | 已定：只做外层 `<persona>` 包裹，卡内格式不动（D1） |
| 标签转义 `&lt;` | 成品不再被解析，转义只会让模型读到噪音 |
| 新建一套前端组件 | 规则 4；沿用 `prompt-card` 与既有 `setNotice` / toast |
| 动投递策略（full/ref/omit）的**判据** | 与标签化正交；只改折叠态的**表达**，不改「什么时候折」 |
| 给插件开放新的类别名 | 类别是词表，词表由内核维护，否则 §4.3 的分类会被插件条目稀释成装饰；插件往任一类里加内容即可（D10） |
| 改 DSH 侧 prompt（系统提示、工具描述、`compaction` 阈值） | 不在本仓库职责内；只在 `persona.header` 上加一条「不得出现按会话变化的事实」的校验 |

### 9.5 行为审计的数据前提（实测）

「模型是否遵守规则」这一层能不能测，取决于有没有留存。查了 `state/` 的实际内容：

| 数据 | 位置 | 有什么 | 缺什么 |
| --- | --- | --- | --- |
| 提示词分块明细 | `state/prompt-budget.jsonl`（2018 条） | `{at, k, key, reason, sessionId, total, blocks[]}`，`blocks[]` 每项带 `id` / `owner` / `slot` / `status` / `mode` / `chars` | **没有 `turnId`**，只能按 `sessionId` + 时间近似关联 |
| 回合结局 | `state/turn-log.jsonl`（2323 条） | `turnId` / `key` / `reason` / `terminal` / `via` / `steps` / `toolCalls` / `promptChars` / `runExchanges` | 没有提示词正文，**没有回复正文** |
| 出站事件 | `state/outbound.jsonl` | `{at, key, quote}` | 只有 quote 记账，无消息文本 |
| 入站消息 | `state/inbox/**/events-*.jsonl` | `{seq, at, kind, actor, body[]}` | 只有别人发的消息，不含本机回复 |

因此：

| 现在能算（有历史数据） | 现在算不了（没有数据） |
| --- | --- |
| 回不回（`terminal` 分布） | 单条是否 ≤30 字 |
| 每回合步数 / 工具调用数 | 是否分条、分几条 |
| 提示词总长与**每块**字数、折叠态占比（`mode: ref/omit`） | 是否总结、劝架、站队（AI 味） |

结论：**结构改造的回归对照现在就能做，语感类审计现在做不了**。

- B2 顺手给 `prompt-budget` 补 `turnId`，两张表就能精确 join。此后每次改造前后各跑一次 SQL 级的对照（`terminal` 分布、`steps` 分布、每块字数分布），是全自动的，不需要人工标注。
- 语感类指标要等模型**回复正文**有留存才可测。建议的埋点很小：`state/turn-archive.jsonl`，每回合一行 `{turnId, key, reason, terminal, partChars{tag:chars}, replyCounts[], replyChars[]}`；正文默认不落盘，`config.debug.archiveReply=true` 才记（隐私与体积）。积累 1–2 周真实会话后再做语感审计——在那之前做人工标注，样本少、不可复现，且同一时间上线多个变量时无法归因。

---

## 10. 决策记录

| # | 决策 | 依据 |
| --- | --- | --- |
| D1 | 角色卡只做外层 `<persona>` 包裹，卡内保持 Markdown + `〔一代〕/〔二代〕` | 角色卡是用户资产，已有三张卡（其中 `星苒-内部` 走外部 provider `soulkit:saren`），强改会让仓库外的卡全部作废 |
| D2 | 语法错拦保存；缺必需标签只提醒（表单 + 角标 + 一键骨架 + 运行期告警） | 编辑中途本就短暂残缺；缺内容属于质量下降，与「文件坏掉」是两件事 |
| D3 | 构建期系统基线纳入分类（`system-baseline`），形态与编译链不变 | 让「系统提示词」这一类有落点，同时不假装运行期能改 system prompt |
| D4 | 标签语法：kebab-case、无命名空间前缀、属性只表达状态（`collapsed` / `truncated`） | 与块 id 正则同规则；来源记台账不进正文，属性越少越不容易漂移 |
| D5 | 投递层（`<resident>` / `<ondemand>`）也用标签，删掉 `<!-- section: -->` | 一套语法一个解析器；注释只能标注行，标签能界定范围 |
| D6 | 顺序调整（situation 提前、persona 前移、actions 收尾）**纳入本次范围**，但与包装分两批上线（B2 包装、B2b 改序） | 顺序影响行为；分批才能归因，回退成本也从「撤销全部」降到「撤销 B2b」（§9.3） |
| D7 | 折叠态的「取回路径」统一归 `<actions>`，折叠行只表达「没变」 | 消除 §2.7 的归属冲突与硬编码工具名两个问题；代价是多一跳，可验证 |
| D8 | 归属判定从「按目录」改为「按标签」 | 目录只是代理指标，已被折叠行证伪；标签是内容自身的属性 |
| D9 | 插件块 `maxChars` 必填 | 不限长的插件块 + 无总量栅栏 = 可被一个写坏的插件撑爆提示词；声明式比兜底更可查 |
| D10 | 插件可**新增 / 修饰 / 覆盖任意块**，用哪一个由插件自己决定；宿主只保证声明得到、顺序确定、来源可见 | 只许写进同一个兜底标签会让插件无法参与已有类别（§7.2）；而「修饰」与「覆盖」是两种不同的意图，不该被压成一种 |
| D11 | 取消 `onPromptBuild` | 它拼在首尾、绕过一切标签与契约，还能拿到并改坏整段文本；全仓零真实使用者，能力由 `decorate` 承担（§7.8） |
| D12 | 删除 `slot`，位置由类别标签决定，`priority` 只管类别内先后 | `slot` 与 `tag` 是两套并存的位置概念，缺省值还不在词表里；一套就够 |
| D13 | 同一类别允许多个贡献者，合并成一段、只包一次标签 | 让插件能真正进入 `<memory>` / `<style>`，同时保证模型读到的是连贯的「这一节是什么」，而不是两个抢地盘的同名标签 |
| D14 | 行为审计现在只做「能算的」（`terminal` / `steps` / 每块字数），语感类推迟到回复正文埋点积累之后 | 输出正文今天没有任何留存，事后无法构造基线；人工标注样本少、不可复现，且同一窗口上线多个变量时无法归因（§9.5） |
| D15 | `override` 只接受 `{ block }`，`{ tag }` 仅 `decorate` 可用 | 覆盖整个类别会把其他贡献者一起吞掉：别的插件刚注册的内容凭空消失，且不报错。这是不可预测，不是「插件自己决定」 |
| D16 | 新增第 13 类 `<resources>`（技能清单、表情包） | 设计初审时分类表里无处安放 `core-skills` 与 `core-stickers`；旧 slot 名本来就叫 `resources`，靠「塞进 `<memory>`」会更错 |

---

## 11. 验收口径

一次改动算完成，要同时满足：

1. `node scripts/verify-adaptation.mjs --layer repo` **0 红**（今天 2 红）。
2. 黄金夹具字数 / 旧夹具字数 ≤ 1.03，且逐块语义 diff 为空。
3. `prompt-budget.jsonl` **B2 起新写入的每条**都带 `turnId`，且能与同 `turnId` 的 `turn-log` 记录一一对应（新段关联率 100%；2026-11-30 之前的 2018 条不迁移，见 §9.5）。
4. B2b 前后各 3–5 天的对照表（`terminal` 分布、`steps` 分布、每块字数分布）偏离 ≤15%；超了回退 B2b、保留 B2。
5. 平台提示词：删掉 `<identity-rule>` 保存 → 表单立刻列出缺失并可一键补回；改成未闭合 → 保存被拒并指出行号。
6. 插件**新增**：声明了块但没注册 → 加载失败；注册了块 → 控制台可见、可关、关掉后提示词里不再出现该标签；`maxChars` 缺省 → 加载失败。
7. 插件**修饰**：`decorate({ target: { block: 'core-style' }, transform })` 生效后，那段文字出现在 `<style>` **内部**、且 `<style>` 仍然只有一个；插件卸载后这段文字消失。
8. 插件**覆盖**：`override({ target: { block: 'core-mechanics' }, render })` 生效后 `<mechanics>` 内文整体替换；同一块第二个 `override` 注册失败。
9. **同类多贡献者**：往 `<memory>` 里加一个块后，输出里 `<memory>` 只出现一次，两段内容按 `priority` 前后排列。
10. 折叠：同一会话连续两次唤醒，第二次 `<style collapsed="1">…</style>`，且 `<actions>` 里有取回入口；控制台预览能切到 `ref` 档看到同样内容。
11. 注入块页预览能看到每块的正文，不只是字数。
12. `roles/*.md` 一字未改，`〔一代〕/〔二代〕` 行为不变。
13. `onPromptBuild` 已不存在：`KNOWN_HOOKS` 里没有它，manifest 声明它 → 加载失败。
14. `docs/README.md` 索引同批更新（本文件已登记）。

---

## 12. 与既有文档的关系

| 文档 | 关系 |
| --- | --- |
| `DEVELOPMENT_RULES.md` | 本方案的批次与门禁遵循它；§5.3 的「缺 required 只提醒」与规则 3 的边界已在该节说明 |
| `PROMPT_BUDGET.md` | 投递强度（`full`/`ref`/`omit`）的**判据不变**（§9.4）；改的是折叠态的表达与取回路径；§9.1 的 token 增量纳入它的预算口径 |
| `INJECTION_PROFILE_CONFIG.md` | §2 的块定义新增 `tag` 字段、删除 `slot` 字段（位置改由 `tag` 决定，§4.4）；「预览返回分块正文」从承诺变成实现 |
| `PLATFORM_PAGES_SPEC.md` §3.1 | `prompt.mechanics` / `prompt.style` 仍是契约固定项，新增 `prompt.format` 与 `prompt.contract` |
| `PERSONA_PROVIDER.md` | 不动；角色卡仍按 `name + text` 指纹去重，外层包裹不影响指纹 |
| `PLUGIN_KERNEL.md` §5.4 | 由「API 说明」升级为「声明式标准」：新增 `registerBlock` / `decorate` / `override` 三个动作与互验规则，删除 `onPromptBuild`（§6.2 整节作废）；插件块从装饰变成生效 |
| `PROFILES_MODEL.md` | `platform.yml` 新增两个键，需同批更新其字段表 |

> **索引勘误**：`docs/README.md` 原有一行指向 `PROMPT_LAYERS.md`（状态「📝 设计稿（2026-11-26），未动代码」），但该文件在磁盘上并不存在（2026-11-30 核查）。本轮登记时已修正那一行，不保留一个指向空文件的链接。
