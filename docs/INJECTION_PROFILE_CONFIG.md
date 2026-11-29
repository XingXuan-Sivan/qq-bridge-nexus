# 注入块、运行档案与配置归一

> **已被取代的部分**：§3（运行相关对象）、§4（保存栏）、§5.2（迁移表）已由配置模型的存储分层取代（见 [`PROFILES_MODEL.md`](PROFILES_MODEL.md) §一），当前模型以 `PROFILES_MODEL.md` 为准；「运行档案」页与 §7 的页面清单随四轴模型（应用方式 / 工具面 / 权限权威 / 行为）退役，§0 / §1 / §6 / §8–§10 是设计期的决策记录，只用于追溯。0.4.2 起行为档案层也已删除：平台行为由 `profiles/platforms/<平台>/platform.yml` 的 `behavior` 段与同目录 `behavior.md` 决定，没有「行为档案」资源。

- 状态：§2（注入块模型与内置块清单）按实现维护，代码在 `src/plugins/prompt-blocks.mjs`；投递口径与体量指标见 [`PROMPT_BUDGET.md`](PROMPT_BUDGET.md)。
- 适用版本：`qq-bridge-nexus`（按“无历史包袱、不做兼容层”维护）。

---

## 0. 结论速览

1. **注入块**：升级为独立的「聊天行为 › 注入块」页，支持排序、启停、上限、作用域、按会话预览；块的“内部策略”由块自己声明 settings，值存 `config.promptBlocks[id].settings`。现在只有 3 个块真正走注册表，其余 5 处（人格、黑话、在场人物、唤醒骨架、插件前后缀）全部迁入。
2. **运行对象**：现在把 5 个轴（协议 / 行为 / 预设 / 权限 / 准入）折进一个 `mode` 枚举，另有 2 个全局下拉，所以“重叠”。目标拆成独立对象，各自有源页面；新增「运行档案」把对象组合起来；`mode` 概念删除。
3. **页面**：新增「注入块」（聊天行为第一项）、「运行档案」（管理）；预设页、行为档案页、准入页、会话详情保留并各自收敛职责；删除运行模式卡、全局预设/级别下拉、插件页的注入块卡、模式卡上的紧急关闭。
4. **保存栏**：全局配置改为“一页一保存栏、按 dirty 卡片出现、内容流内 sticky、保存/丢弃都重置基线”。
5. **配置**：4 处迁出（`mode.json`、`scheduler.settings`、`plugins.json`、`silence-schedule.json`），2 类会话级设置归位（`current-role.json` 的 `byKey`、手动静默），3 个残留清理。
6. **开发者导向**：不写死“Agent 不能进群”；默认档案不提供极端组合，自定义档案可组合，运行时做能力校验 + 风险提示。

---

## 1. 对象总表

| # | 对象 | 一句话职责 | 谁配置 | 页面 | 生效 |
| --- | --- | --- | --- | --- | --- |
| 1 | 注入块 | 唤醒提示词里的一段文字 | 内核 / 插件 | 聊天行为 › 注入块（新） | 下一次投递 |
| 2 | 协议 | 消息怎么走（对话 / v1 / v2 / agent） | 内核（只读属性） | 运行档案编辑器里展示 | 下次唤醒 |
| 3 | 行为档案 | 仿真话术与节奏参数（YAML） | 用户 | 聊天行为 › 行为档案（现有） | 下次唤醒 |
| 4 | DSH 预设 | DSH 侧的工具、系统提示词、基线权限 | 用户 | 预设（现有） | 新建/重建会话 |
| 5 | 权限级别 | Agent 协议的权限范围（L1/L2/L3） | 用户 | 运行档案 › Agent 档案内 | 下次唤醒 |
| 6 | 准入 | 哪些会话允许被服务（白名单/黑名单、被动/主动） | 用户 | 全局配置 › 准入（现有） | 下一条消息 |
| 7 | 运行档案 | 把 2–5 组合成一个命名档案 | 用户 | 管理 › 运行档案（新） | 新会话；已有会话需“应用” |
| 8 | 会话设置 | 单个会话的覆盖（档案、人格、模型、唤醒） | 用户 | 会话与审批 › 详情（现有） | 下次唤醒 |

> 命名去重：现在的 `state.profiles`（会话级覆盖）改叫**会话设置**（`sessionOverrides`）；新的“运行档案”专指运行组合，避免两个 profile 打架。

---

## 2. 注入块系统

### 2.1 块定义

```js
{
  id: 'core-memory',             // ^[a-z][a-z0-9-]{1,39}$
  owner: 'core',                 // core | plugin:<id> | declared（缺省按注册方推断）
  label: '记忆',                  // 控制台显示名
  tag: 'memory',                 // 装配类别，必须是 PROMPT_TAGS 里的一项
  priority: 210,                 // 同一类别内升序
  timing: 'every-wake',          // every-wake | reason | on-event | on-change
  reasons: [],                   // timing=reason 时必填，支持 memberJoin 前缀匹配
  profiles: ['wake'],            // wake | context | continuity
  maxChars: 2400,                // null = 不限
  settings: [],                  // 控制台字段规格（renderFields 渲染）
  render(ctx) { return ''; }     // 返回空串 / 非字符串 = 本轮不注入
}
```

- 覆盖：`config.promptBlocks[id] = { enabled, maxChars }`，对任意 owner 生效；`limits.promptBlocks.perBlockDefault` 只兜底「内置块且没单独配上限」的情况（插件块内部各段有自己的预算，不在此处再切一刀）。
- `core-persona` 是**不进注册表**的虚拟块：人格卡由取卡路径单独注入，配置只认 `promptBlocks['core-persona'].enabled | maxChars`（缺省启用、上限 8000），控制台把它列在块表里、改的就是这两个键。
- 插件注册块的入口是 `ctx.prompt.registerBlock(def)`，字段校验与内置块一致，`tag` 只能取 `PROMPT_TAGS` 里的值；插件停用 / 卸载时按 `pluginId` 整体注销。

### 2.2 tag / timing / profiles

- **tag（类别）**决定这一段在成品里的位置与外形。词表见 `src/runtime/prompt-vocab.mjs` 的 `PROMPT_TAGS`，顺序即装配顺序：

  ```
  notice → identity → persona → safety → mechanics → style
         → situation → memory → resources → snapshot → actions → plugin
  ```

  同一类别可以有多个贡献者：装配器在类别内按 `priority` 升序、并列按块 id 排序，再**合并成一段、只包一次标签**。所以「内核的记忆」「插件的摘要」都落在 `<memory>` 里，模型读到的是一个连贯的类别，而不是两个互不相干的段落。
- **timing（何时出现）**：
  - `every-wake`：每次都试；
  - `reason`：只在 `reasons` 命中的唤醒原因出现（`memberJoin` 会命中 `memberJoin:member_start`）；
  - `on-event` / `on-change`：注册表不筛选，块自己按上下文返回空串决定不注。
- **profiles（出现在哪种提示词）**：`wake`（唤醒）/ `context`（唤醒前导段：当前时间、黑话表）/ `continuity`（段内续谈）。不写就是 `['wake']`。块只在声明过的档案里出现：续期想带上哪一块，就让那块把 `continuity` 写进 `profiles`，不必在续期模板里再描述一遍。
- 块与块之间不再约定分隔符：注册表只交部件，装配器负责包标签与空行。正文里不要再自己写 `【小标题】`——标签已经说明了这是哪一类，重复的小标题只会让模型读两遍。

### 2.3 内置块清单

| 块 | tag / 优先级 | timing | profiles | 单块上限 |
| --- | --- | --- | --- | --- |
| `core-backfill-notice` | notice / 10 | on-event | wake | — |
| `core-token-notice` | notice / 20 | on-event | wake | — |
| `core-continuity` | notice / 10 | every-wake | continuity | — |
| `core-owner-relay` | notice / 100 | on-event | wake | — |
| `core-scheduled` | notice / 110 | on-event | wake | — |
| `core-role` | identity / 100 | every-wake | wake | — |
| `core-identity` | identity / 110 | every-wake | wake | — |
| `core-token` | identity / 120 | every-wake | wake | — |
| `core-initial-prompt` | identity / 130 | every-wake | wake | — |
| `core-persona-refresh` | persona / 30 | on-event | wake | — |
| `core-safety` | safety / 95 | every-wake | wake | — |
| `core-mechanics` | mechanics / 145 | every-wake | wake | — |
| `core-style` | style / 148 | every-wake | wake | — |
| `core-proactivity` | situation / 150 | every-wake | wake | — |
| `core-state` | situation / 190 | every-wake | wake | — |
| `core-wake-info` | situation / 200 | every-wake | wake | — |
| `core-participation` | situation / 230 | every-wake | wake | 600 |
| `core-now` | situation / 100 | every-wake | context | — |
| `core-memory` | memory / 210 | every-wake | wake | 2400 |
| `core-people` | memory / 220 | every-wake | wake | 1600 |
| `core-slang` | memory / 110 | on-change | context | — |
| `core-skills` | resources / 160 | every-wake | wake | — |
| `core-stickers` | resources / 170 | every-wake | wake + continuity | — |
| `core-snapshot` | snapshot / 900 | on-event | wake | — |
| `core-sticker-nudge` | actions / 85 | every-wake | wake + continuity | — |
| `core-turn` | actions / 90 | every-wake | wake | — |
| `core-actions` | actions / 95 | every-wake | wake | — |
| `core-outbox` | actions / 150 | every-wake | wake | — |
| `core-persona`（虚拟） | persona / — | on-change | wake | 默认 8000 |

- 上限一列写「—」的是不限，但仍受 `limits.promptBlocks.perBlockDefault` 兜底与总量告警约束。
- 部分块正文内部的预算由块自己决定（如技能清单按 `skills.maxChars`、黑话表按条数），不占注册表的 `maxChars`。
- `core-stickers` 拆成两块（见 `docs/STICKER_BEHAVIOR.md` §6）：**稳定机制**住 `src/runtime/prompt-texts/sticker.md`（标题 + 收藏条数 + 「发」+「可用表情」+「收」），落 `resources` 类别、按台账折叠，指纹没变时换成「和上次一样，没有变化。」；**动态判据行**住 `sticker-live.md`（`nudgeChance` 命中的发送判据，以及 `collectNudgeChance` 命中且本轮有可收表情时的收藏提醒），由 `core-sticker-nudge` 落 `actions` 类别、每轮独立渲染、不参与折叠。关闭 `core-stickers` 会同时关掉判据行；参考名单每 `sampleEveryWakes` 轮换一批或收藏条数变了，稳定文本换指纹、整块重新完整给一次；库为空、能力关掉或总开关关掉时两块都不渲染。

### 2.4 三条渲染路径与装配器

| 路径 | 用途 | 顺序 | 上限 |
| --- | --- | --- | --- |
| `renderProfileSync(profile, ctx)` | 唤醒 / 段内续谈 / 前导段 | 类别顺序，再 priority | 只做单块 `maxChars`（按段落边界截断）；不做总量裁剪，总量由调用方记台账并告警 |
| `renderBlockSync(id, ctx)` | 需要就地取用的单个段落（消息快照、推送文案） | — | 单块 `maxChars` |
| `render(ctx)` | 插件追加段（异步） | 类别顺序，再 priority | 单块 `maxChars` + `limits.maxPromptAppendChars` 总量栅栏：放不下的块**整块**跳过（`status='budget'`），不截半句 |

- 三条路径都只返回**部件**，不返回成品正文：`renderProfileSync` → `{ profile, parts, blocks, chars }`，`render` → `{ parts, blocks, chars }`。部件形如 `{ tag, text, priority, contributors }`。
- 成品由装配器拼：`assembleParts(parts) → { text, parts, missing }`（`src/runtime/prompt-assembly.mjs`）。同 tag 的部件合并成一段、只包一次标签；空类别整段不出现；最后整体包一层 `<bridge-context>`。**除装配器外，任何地方都不得再用 `\n\n` 拼提示词。**
- 截断按段落边界：`clipToBoundary(text, maxChars)` 依次找空行、换行、句末标点，切口不到一半就判为「切不干净」→ 整块省略并记 `budget`。
- 内置块的 `render` 必须是同步的；返回 Promise 会被判为失败（避免「偷偷异步」把文本变成空串）。
- 每次渲染都把状态与字数记在块自己头上（`injected` / `truncated` / `empty` / `off` / `timing` / `budget` / `error`），控制台的「本轮实际」列与体量台账据此展示。
- 段内续谈也是一次渲染：续期正文本身就是 `core-continuity` 块，其余块只有在 `profiles` 里声明了 `continuity` 才跟着出现。续期沿用唤醒时刻的折叠判定（`blockPlan`），不推进强刷计数——否则一个段里十几次续谈会把引用行反复撑回全文。

### 2.5 页面：聊天行为 › 注入块

四张卡，从上到下：

1. **上限与阈值**：总量告警阈值（`limits.promptBlocks.total`，字）、单块默认上限（`perBlockDefault`，`0` = 不兜底）、人格卡注入上限（`promptBlocks['core-persona'].maxChars`）。
2. **投递策略**：平台话术投递（`auto` / `full`）、行为提示词注入（`auto` / `full` / `off`）、强刷窗口（多少次唤醒 / 多少小时）。
3. **统计行**：告警阈值、近 24 小时样本数 / 均值 / 峰值 / 超阈值次数、平台与行为全文率、最近一轮（会话、原因、各段字数与投递方式）。数据来自 `state/prompt-budget.jsonl`。
4. **块表**：每行「开关 / 标签 / 归属 / 类别 · timing / 单块上限 / 本轮实际」。「本轮实际」显示最近一次唤醒里这块实投多少字（有上限时写成 `已用 / 上限`），平台话术 / 行为提示词 / 快照 / 记忆四行另带投递方式标签：

| 标签 | 含义 |
| --- | --- |
| 全文 | 这一轮给了完整正文 |
| 引用 | 本会话上下文里已有，只给了一行引用 |
| 不带 | 这一轮根本没放（通道不允许 / 内容为空 / 被关掉） |

预览：选会话 + 档案（`wake` / `context` / `continuity`）+ 唤醒原因 → `POST /api/prompt-preview {key, profile, reason}`，返回装配后的成品正文与每个类别的字数；不写 state、不调模型。选 `continuity` 时按「刚聊到一半、期间没有新消息」渲染，用来确认续期实际会带哪几块。

读写：`GET / PATCH /api/prompt-blocks`，body 为 `{ promptBlocks?, limits?, delivery? }`；读口另回 `tags`（类别词表），供前端筛选项与列名使用。

### 2.6 与插件的关系

- 插件用 `ctx.prompt.registerBlock(def)` 注册块，落在自己声明的类别里，与内置块同权：同类别内一起排序、一起合并。
- 插件块不可能挤进别的类别之外的位置：类别就是位置，注册时 `tag` 非法则拒绝注册。
- 插件页只读展示；编辑统一在注入块页。
- 插件被停用 / 卸载时，其块自动下线（注册表 `unregisterPlugin`）。
- 声明式清单、修饰（decorate）与覆盖（override）如何落地见 `docs/PROMPT_STRUCTURE_SPEC.md` §10，批次见 `docs/PROMPT_STRUCTURE_PLAN.md`。


## 3. 运行相关对象：完整模型

### 3.1 现状对比

| 对象 | 现在怎么配 | 现在存哪 | 问题 |
| --- | --- | --- | --- |
| 模式 | 运行模式卡（4 张写死的卡） | `state/mode.json` | 点击立即影响所有未覆盖会话；把 5 个轴塞进一个枚举 |
| DSH 预设 | ① 全局下拉（运行模式卡）② 预设页（CRUD）③ 会话详情 | `config.agentPreset` + `profiles[key].presetId` | 三个入口，语义不同：全局下拉改的是“新会话默认”，预设页改的是“预设本体” |
| 权限级别 | 运行模式卡下拉 | `state/mode.json > level` | 只对 agent 有意义，却作为全局项出现 |
| 行为档案 | 行为档案页 + 全局配置「默认行为档案」 | `config/behaviors/*.yml` + `config.behavior.default` | 两个来源；v1/v2 各一份，但全局默认只有一项 |
| 准入 | 全局配置 › 准入 + 会话详情 | `config.security/continuity` + 会话覆盖 | 与模式隐含的“agent 仅管理员私聊”重复 |
| 会话覆盖 | 会话详情 | `sessions.json > profiles` | 与“运行档案”同名冲突（本设计改叫会话设置） |

**结论**：不是“多了一个权限级别”，而是 5 个不同维度的对象被折进了同一个枚举，另外 2 个维度又有各自页面。用户看到的“重叠”来自这里。

### 3.2 目标模型

```
协议 protocol（代码能力，不可编辑）
  ├ chat        普通对话
  ├ social-v1   一代仿真
  ├ social-v2   二代仿真
  └ agent       Agent 工具循环

行为档案 behavior（用户可建，YAML）
  └ social-v1.yml / social-v2.yml / 自定义

DSH 预设 preset（用户可建，DSH 侧）
  └ chat / chat-v2 / qq-agent-* / 自定义

权限级别 permission（仅 agent）
  └ read-only(L1) / workspace(L2) / full(L3)

准入 access（会话级策略）
  └ 白名单/黑名单 + 被动/主动/管理命令

运行档案 runtime profile
  = protocol + behavior + preset + permission
  （不含 access，准入是独立策略）

会话设置 session override
  = runtime profileId + persona + model + preset 覆盖 + 唤醒配置
```

### 3.3 职责边界（回答“权限级别属于哪类”）

| 问题 | 答案 |
| --- | --- |
| 模式 = 预设 + 级别？ | 接近，但还包含**协议**；且预设/级别只在各自协议下有意义。 |
| 权限级别属于哪类？ | 属于 **agent 协议的权限轴**，不是全局维度；它和预设一起决定“能做什么”，但预设决定“有哪些工具/提示词”，级别决定“文件与命令的访问范围”。 |
| 为什么现在觉得乱？ | 因为协议、行为、预设、级别被一个枚举藏起来，而预设、行为又有各自页面；准入还被模式隐含了一份。 |
| 统一标准 | 每个轴一个对象、一个源页面；运行档案只做组合；准入独立。 |

### 3.4 页面与存放位置

| 对象 | 页面 | 位置 | 说明 |
| --- | --- | --- | --- |
| 注入块 | 注入块（新） | 聊天行为 · 第一项 | 见第 2 节 |
| 行为档案 | 行为档案（现有） | 聊天行为 | 只对 social-v1/v2 生效，页面顶部注明 |
| 预设 | 预设（现有） | 管理 | 预设本体 + 扩展授权；不再承担“全局默认” |
| 运行档案 | 运行档案（新） | 管理 | 档案列表 + 编辑器 + 「应用到现有会话」 |
| 权限级别 | 运行档案 › Agent 档案 | 档案编辑器内 | 不做全局页 |
| 准入 | 准入（现有） | 全局配置 | 白名单/黑名单 + 轴开关；与档案解耦 |
| 默认档案 | 运行与模型 | 全局配置 | 一个下拉 + 说明；不再是 4 张卡 |
| 会话设置 | 会话详情（现有） | 会话与审批 | 档案、人格、模型、唤醒 |
| 紧急关闭 | 桥接控制 | 调试与运维 | 从运行模式卡移走 |

### 3.5 合并 / 移除 / 新建清单

| 处置 | 对象 | 说明 |
| --- | --- | --- |
| 删除 | 运行模式卡（4 张卡） | 由「默认档案」下拉 + 运行档案页替代 |
| 删除 | 全局「DSH 预设」下拉 | 预设只属于档案；预设页仍是本体 |
| 删除 | 全局「权限级别」下拉 | 级别只属于 Agent 档案 |
| 删除 | `state/mode.json` | 迁移到 `config.runtimeProfiles` + `config.defaultProfile` |
| 删除 | `config.agentPreset` | 迁移到档案 |
| 删除 | `config.behavior.default` | 行为由档案指定 |
| 删除 | `config.role.maxInjectChars` | 改 `promptBlocks['core-persona'].maxChars` |
| 删除 | 插件页「注入块」卡 | 迁到注入块页 |
| 删除 | 模式卡上的紧急关闭 | 迁到桥接控制 |
| 合并 | `state.current-role.json` | `byKey` → 会话设置；`silent` → 静默；全局 `role` 删 |
| 合并 | `plugins.json` | 并入 `config.plugins` |
| 合并 | `state/scheduler.json > settings` | 并入 `config.scheduler` |
| 合并 | `state/silence-schedule.json` | 并入 `config.silence` |
| 新建 | 注入块页 | 聊天行为第一项 |
| 新建 | 运行档案页 | 管理 |
| 保留 | 预设页 / 行为档案页 / 准入页 / 会话详情 | 各自收敛职责 |

### 3.6 生效语义

| 改动 | 对已有会话 | 对新会话 |
| --- | --- | --- |
| 注入块配置 | 下一次投递 | 下一次投递 |
| 运行档案本体（改预设/权限） | 不自动生效；点「应用到现有会话」后，下次唤醒重建 | 生效 |
| 默认档案 | 不自动生效（避免“莫名切换”） | 生效 |
| 会话设置 | 下次唤醒 | — |
| 预设本体 | 下次重建 | 下次创建 |
| 行为档案 | 下次唤醒 | 下次唤醒 |
| 准入 | 下一条消息 | — |

“应用到现有会话”是一个按钮 + 二次确认，可选“跳过管理员私聊”。

### 3.7 自定义与极端组合

- 内置档案：聊天 / 一代仿真 / 二代仿真 / Agent L1 / Agent L2 / Agent L3。
- 自定义档案：复制内置档案后改 protocol/preset/behavior/permission；协议与权限映射可改，但需要**能力校验**：
  - `agent + 群聊`：允许创建，卡片标「未验证组合」；要求确认；运行时仍要求 @ 触发、发送限速、工具白名单；
  - `agent + L3 + 群聊`：同上，额外标「高权限」；
  - `social-v2 + 无工具预设`：提示“仿真协议依赖工具，可能无法运行”，不阻止。
- **默认不提供**极端档案，但不写死禁止；风险提示 + 能力检查，而不是拒绝加载。
- 权限级别与准入解耦：`agent + L3 + 群聊` 是合法组合，由用户显式创建。

### 3.8 数据模型

```jsonc
// config.json
{
  "runtimeProfiles": [
    {
      "id": "social-v2",
      "label": "二代仿真",
      "protocol": "social-v2",
      "behavior": "social-v2",
      "preset": "chat-v2",
      "permission": null,
      "builtin": true,
      "risk": "verified"
    },
    {
      "id": "agent-l3",
      "label": "Agent · L3",
      "protocol": "agent",
      "behavior": null,
      "preset": "full",
      "permission": "full",
      "builtin": true,
      "risk": "verified"
    }
  ],
  "defaultProfile": "social-v2"
}
```

```jsonc
// sessions.json
{
  "sessions": { "qq:group:123": "session-…" },
  "sessionOverrides": {
    "qq:group:123": {
      "profileId": "social-v1",
      "persona": "星苒-内部",
      "model": { "provider": "…", "model": "…" },
      "preset": null
    }
  }
}
```

迁移：读 `mode.json` + `agentPreset` + `sessions.json.profiles`，生成 6 个内置档案与 `defaultProfile`；`profiles[key].mode/presetId` 映射成 `sessionOverrides[key].profileId`；备份后删除旧文件与旧键。

---

## 4. 全局配置统一保存

现状问题：保存栏跨页面显示、浮动占底部空间、丢弃后 dirty 不消失。

根因与修法：

| 问题 | 根因 | 修法 |
| --- | --- | --- |
| 跨页面显示 | 保存栏是 body 上的单例，路由切换不销毁 | 保存栏挂到页面容器，离开路由时销毁；只在当前 tab 有 dirty 卡片时渲染 |
| 占底部空间 | `position: fixed` 但内容区没预留高度 | 改为内容流内 `sticky bottom`，并给 `main` 加 `padding-bottom`（= 栏高） |
| 丢弃后仍显示更改 | discard 只重置表单，没重置基线 | 维护 `baseline` 快照；保存/丢弃都替换基线并重新拉取；进入页面时若与服务端一致自动清 dirty |

配套：`dirty` 按卡片计算（卡片内字段 vs 基线），保存栏显示“N 张卡片有未保存更改”，保存只提交 dirty 卡片。

---

## 5. 配置归一清单

### 5.1 已在 `config.json`（保留）

`dsh.*`、`role.default`、`snowluma.*`、`owner`、`ackMessage`、`sendDelayMs`、`questionTimeoutMs`、`consolePort`、`consoleToken`、`security.*`、`continuity.*`、`admin.*`、`crossGroup.*`、`slang.*`、`webSearch.*`、`promptBlocks.*`、`platform.*`、`memory.*`、`admins[]`、`tools.*`、`compact.*`、`voice.*`、`media.*`、`limits.*`、`permission.{default,panic}`。工作区登记表不在 `config.json` 里，存在 `state/workspaces.json`。

### 5.2 迁出

| 范围 | 现在 | 目标 |
| --- | --- | --- |
| 运行档案 / 默认档案 | `state/mode.json`、`config.agentPreset` | `config.runtimeProfiles`、`config.defaultProfile` |
| 定时任务设置 | `state/scheduler.json > settings` | `config.scheduler` |
| 插件设置 | `plugins.json` | `config.plugins` |
| 静默时段 | `state/silence-schedule.json` | `config.silence` |
| 注入总预算 | `plugins.json > limits.maxPromptAppendChars` | `config.limits.promptAppendChars` |
| 按会话人格 | `state/current-role.json > byKey` | `sessionOverrides[key].persona` |
| 手动静默 | `state/current-role.json > silent` | `config.silence.manual` |

### 5.3 保留在 `state/`（运行数据）

`sessions.json`（映射 + `sessionOverrides`）、`session-runtime.json`（原 `social-v2.json`，含每会话 `pace`）、`prompt-blocks.json`（改名 `prompt-block-state.json`）、`role-seen.json`、`persona-cache.json`、`persona-external.json`、`slang.json`、`local-memory.json`、`stickers.json`、`scheduler.json`（tasks/history/counters）、`control-center.json`（独立进程，不并）、日志与统计文件。

### 5.4 资源型文件

`profiles/platforms/qq/platform.yml`（`behavior` 段与 `prompt` 指针）、`profiles/platforms/qq/{mechanics.md,style.md}`（平台事实与语感策略，热读）、`profiles/agent-platforms/dsh/render.yml`（单份预设行表：`preset` / `rows` / `compaction` / `persona.header`）与同目录 `tools.yml`（工具面与插件行）、`extensions/mcp/<id>/server.json`、`state/extensions/secrets.json`。

### 5.5 待清理

`current-role.json`、`roles.json`、`role-content.json`、`config.agentPreset`、`config.behavior.default`、`config.role.maxInjectChars`。

---

## 6. 紧急关闭

- 从运行模式卡移除（含说明与“回到安全模式”文案）。
- 移到「调试与运维 › 桥接控制」，与「重启桥接」同组，红色 `danger`，二次确认。
- 端点与行为不变：`POST /api/admin/panic`。
- 运行模式卡**不留**任何说明或链接。

---

## 7. 页面调整汇总

| 页面 | 调整 |
| --- | --- |
| 聊天行为 › 注入块（新） | 第一项；块列表 + 详情 + 预览 |
| 聊天行为 › 行为档案 | 保留；只对仿真协议生效，页面注明 |
| 管理 › 运行档案（新） | 档案 CRUD + 应用到现有会话 |
| 全局配置 › 运行与模型 | 删模式卡、预设下拉、级别下拉、紧急关闭；保留模型设置、默认档案、默认人格 |
| 全局配置 › 拓展功能 | 不再放注入块；保留工具开关/记忆/压缩 |
| 插件 | 「注入块」卡移除，插件详情显示“贡献 N 个块”+ 跳转 |
| 调试与运维 › 桥接控制 | 新增紧急关闭 |
| 会话与审批 › 详情 | 模式/预设合并为“运行档案”下拉；保留人格、模型、唤醒 |

---

## 8. 执行顺序

1. **P0-A 保存栏修复**：一页一栏、内容流 sticky、基线脏判断。独立可先行。
2. **P0-B 注入块系统**
   - 扩展注册表（slot/timing/scopes/settings/phase），总预算迁 `config.limits.promptAppendChars`。
   - 迁移 5 处非标注入；删 `promptAdditions`；人格策略落地。
   - 新页面「注入块」；插件页移除注入块卡。
   - 预览接口 `/api/prompt-preview`。
   - 验收：同会话同原因，迁移前后逐块对比；长人格场景 token 下降。
3. **P1 运行档案**
   - `runtimeProfiles/defaultProfile` + 迁移脚本（备份、删 `mode.json`）。
   - 运行档案页、默认档案下拉、会话详情合并下拉、「应用到现有会话」。
   - 紧急关闭搬家。
4. **P2 配置归一**
   - `scheduler.settings`、`plugins.json`、静默时段、`current-role.json` 迁入/归位。
   - 清理残留；更新 `GLOBAL_CONFIG.md`、`STATUS.md`、踩坑记录。

每步：`test-console-static`、`test-console-ui`、相关单测、全量 `test-audit`、真机截图。

---

## 9. 风险

| 风险 | 对策 |
| --- | --- |
| 注入顺序变化影响模型行为 | 迁移前后各抓一次真实投递逐块比对；块顺序进 golden 测试 |
| 人格“其余轮一行”导致人设漂移 | 首轮/变更全文；`admin`（`op=get_prompt`）常驻；日志记录本轮是否全文 |
| 保存栏改造影响现有页面 | 先做保存栏，再动配置页；每页跑 UI 用例 |
| 运行档案迁移丢覆盖 | 迁移脚本备份 + 打印摘要；开发阶段一次性迁移 |
| 极端组合（agent 进群、L3+群）被滥用 | 默认不提供；创建时风险确认；运行时能力校验与限速 |
| 插件块破坏顺序 | slot/priority 校验；预览可见；超预算整块跳过并记日志 |

---

## 10. 待拍板

1. 注入块页放「聊天行为」第一项（已定）；块的 `slot` 命名用「头部 / 人格 / 行为 / 资源 / 现场 / 动作 / 尾部」可以吗？
2. 运行档案页放「管理」分组；全局配置只留「默认档案」下拉——可以吗？
3. 准入保持独立页（不并入档案），档案只管协议/行为/预设/权限——同意吗？
4. 行为档案从 `config.behavior.default` 移入档案（即“默认行为档案”这个概念消失）——同意吗？
5. 保存栏按“每页一个 + 内容流 sticky”改造——可以吗？
6. 极端组合只做风险提示 + 能力校验，不做禁止——确认？
