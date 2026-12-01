# 表情包：归属、契约与 QQ 收藏/发送

本文是表情包的行为规格：**表情是平台的玩法，核心只提供「平台可以贡献一套行为」的接口**。
核心不认识「备注」「标签」「收藏」，也不知道消息里有没有表情。

## 0 一句话

平台注册一个 `stickerBehavior`（6 个动词 + 1 份声明）就能拥有完整的表情能力；没注册的平台这套功能不存在。
QQ 的实现把库、收藏、备注、发送、补说明、台账全部放在 `src/user-side/adapters/qq/sticker/` 下。

## 1 结构

| 位置 | 职责 |
|---|---|
| `src/user-side/behavior.mjs` | 注册表：`registerStickerBehavior` / `stickerBehaviorOf` / `activeStickerBehavior`，以及 `stickerPromptBlocks` / `stickerHttpRoutes` 两个读取器 |
| `src/bridge.js` | 装配：把行为注入运行时上下文（`callPrimitive` / `deliver` / `fetchImage` / `behaviorOf` / `stateDir` / `log`），渲染它的提示词块、按声明挂控制台路由、提供 `callStickerAct(group, op, args, …)` |
| `src/actions/registry.mjs`、`src/actions/project.mjs` | 平台动作组注册表与投影：`groupsOf('qq')` 取平台声明，`registerTools()` 把核心组与平台组合并成工具面与提示词清单，核心不写死表情 op |
| `src/user-side/adapters/qq/sticker/behavior.mjs` | QQ 实现：6 动词 + 声明（6 个 op、2 个提示词块、2 条控制台路由） |
| `sticker/library.mjs` | 库：装载/合并/打分/别名/使用统计/收藏策略 |
| `sticker/describe.mjs` | 补说明：挑未说明的、组提示词、解析模型输出 |
| `profiles/platforms/qq/platform.yml` | 只放平台采集参数（开关、提醒几率、参考条数、收藏配额与字节上限） |

控制台没有表情管理页：备注/说明/收藏都通过模型的动作面完成，控制台只有补说明入口。

## 2 契约

```js
{
  listForModel(ctx, { limit }) -> entry[],        // 每轮给参考名单，由平台决定抽哪些
  resolve(ctx, ref) -> entry | null,              // 纯匹配：id / md5 / url / 一句意图
  act(ctx, op, args) -> { text, data },           // 唯一动作入口（见 §3）
  record(row) -> void,                            // 台账：一行一次结果
  markUsed(entryId, alias = '') -> void,          // 使用统计与别名记忆
  describe: { status(ctx), run(ctx, { limit }) } | null,

  declarations: {
    promptBlocks: [{ id, role: 'stable' | 'live', tag, priority, render(ctx) }],
    httpRoutes: [{ method, path, handler }],
  },
}
```

动作不在这份声明里：表情的 6 个 op 属于平台动作组，声明在 `src/user-side/adapters/qq/actions.mjs`（`requires` 是 `platform.yml` 里 `actions.supports` 的能力位，全部满足才出现；`send_sticker → sendSticker`）。

约束：

- 核心**不读**行为内部字段、**不持有**行为状态；库、台账、补说明进度全在平台自己的文件里。
- 没注册行为 = 表情功能整套不存在（不生成 op、不渲染块、不挂路由）。
- 提示词块必须带 `role`：`stable` 按指纹折叠，`live` 每轮都给。
- 启用开关只有一个来源：`platform.yml` 的 `sticker.enabled`。

## 3 act op

| op | 参数 | 返回 |
|---|---|---|
| `list_stickers` | `query?`, `limit?` | 列表：id、label、tags、useCount |
| `get_sticker_image` | `ref` | 图片本身（多模态附图）+ 一句说明 |
| `collect_sticker` | `messageId?`, `remark?`, `note?`, `tags?` | `{ ok, text, data: { emojiId, duplicate, entry, remark: { requested, applied, error? } } }` |
| `sticker_note` | `ref`, `note?`, `tags?` | 更新后的条目摘要 |
| `set_sticker_remark` | `ref`, `remark` | `{ ok, text, data: { entry, remark: { requested, applied } } }`，写后回读 |
| `send_sticker` | `ref` | 命中：`{ ok, text: '已发送表情「X」。', data: { entry, handle } }`；未命中：`{ ok: false, miss: true, text: '表情库里没有和「X」匹配的图；可换说法或从这些里挑：…', data: { near: [...] } }` |

`send_sticker` 的 `ref` 支持 id / md5 / url / 一句意图。解析顺序：精确匹配 → 意图打分（同标签 1、互相包含 0.9、Dice 相似度阈值 0.34，命中标签再 +0.2）→ 分数加权抽签（`score × (1/(1+useCount))^0.25`）。

## 4 发送

1. 模型调 `act(op=send_sticker, ref)`。
2. 平台先强制同步一次库（刚收藏的能用、刚删的不会发）。
3. 解析命中 → 下载图片字节（`fetchImage`，大小受 `stickerMaxBytes` 限制）→ 交付 `{ type: 'sticker', data: { file, summary? } }`。
4. 交付失败（网关不收子类型）→ 退回 `{ type: 'image', data: { file } }`，台账记 `sent-image`。
5. 成功：台账 `sent` + `markUsed`（同一张用得越多，抽中概率略降）。
6. 未命中：不发任何东西，当场把候选给模型，可同轮换说法重试。

- **不保证**「先文字后表情」：两者各自调用，谁先到谁先发；连续调用就是连续多个表情气泡。
- 一条气泡里只有一张表情、不带文字。
- QQ wire：`sticker` 段翻译成 `image + sub_type:1`（不带这个子类型，客户端会当普通图片）。

## 5 收藏

1. 定位消息：`messageId` 省略时取「刚看到的那张」；只能收藏别人发的、必须在最近消息里。
2. 取字节（图片/表情都走统一取件），超过 `stickerMaxBytes` 拒绝。
3. 用 md5 去重；`stickerCollectPerHour` 限流。
4. `add_custom_face` 建表情，拿到 `emoji_id`。
5. 备注：`REMARK = { label: '备注', maxChars: 10, charset: /[\p{L}\p{N}]/u }` —— 只留汉字/字母/数字，按上限截断；平台拒收时收藏仍成功，但回执带 `remark.error` 并明确说「备注没写进去」。
6. 同步库并回读 `desc`，与请求不一致时如实告诉模型；回执文案带「现在共 N 张」。
7. 本地认知：`note`（给模型看的说明）、`tags`（匹配与检索用）与平台备注互不覆盖。

## 6 提示词

| 位置 | 内容 |
|---|---|
| `src/runtime/prompt-texts/sticker.md` | 稳定块：收藏条数、可用表情、`- 收：`（`act op=collect_sticker`）、`- 发：`（`act op=send_sticker`） |
| `src/runtime/prompt-texts/sticker-live.md` | 动态块（进 `<situation>`）：`- 表情包发送提醒：…` 与/或 `- 表情包收藏提醒：…`；工具名、概率、messageId 都是变量，两个概率各自掷 |
| `profiles/platforms/qq/mechanics.md` | 机制细节（什么算一条、怎么读图） |
| `profiles/platforms/qq/style.md` | 语感：什么时候配、频率、斗图分寸 |

- 块的 id 与角色由平台声明（`sticker` = stable、`sticker-live` = live），核心按 `role` 取块，不认字面 id；**放在哪个标签由核心决定**：稳定部分进 `<resources>`（`core-stickers`），提醒进 `<situation>`（`core-sticker-nudge`）。
- 参考名单每 `sampleEveryWakes` 轮换一批，取 `samplePerTurn` 条。
- 动态行不是「许可」而是**行动判据**（什么时候该发、不发也别硬发）；`nudgeChance=0` 时不出现，但发送动作始终可用。提醒里的概率就是 `nudgeChance` 本身（不写死 0.2/0.8），文案见 `sticker-live.md`。
- 收藏提醒（`collectNudgeChance`，默认 0.3）只在「最近一条别人发的表情、库里还没有、同一条没提过」时出现；`stickerCollectEnabled=false` 或概率 0 时不出现。
- 没有「上一轮没配上」的残留提醒：没配上当场就告诉模型。

## 7 数据

`state/stickers.json`（数组，平台行为读写）：

| 字段 | 用途 |
|---|---|
| `id` / `resId` / `url` / `md5` | 平台镜像与去重 |
| `desc` | 平台备注（QQ 上是界面短名） |
| `localNote` / `tags` / `aliases` | 本地认知：说明、标签、用户叫过的名字 |
| `usage` | 补说明产出的用法一句 |
| `useCount` | 使用次数（影响抽签权重） |
| `source` | 条目来源，用于同步时清理平台侧已删的条目 |

`state/stickers.jsonl`：台账，一行一次结果（`sent` / `sent-image` / `miss` / `collected` / `remark` / `described`），带 `key`、`ref`、`entryId`、`at`。
`state/sticker-describe-session.json`：补说明专用会话。
`platform.yml` 不再有 `stickerRemarkMaxChars`：备注限制是 QQ 实现细节，不开放配置。

## 8 入口

- 模型：`sticker` 组的 6 个 op（枚举由 `groupsOf('qq')` 里的平台动作组声明生成，工具面不另开独立工具）。每个 op 的参数（`params`）、怎么调（`call`）、结果怎么呈现（`render`）都写在 `src/user-side/adapters/qq/actions.mjs` 的声明里；`registerTools()` 只把声明翻译成工具，不再保存第二份实现表，声明缺 `call` 在启动时直接抛错。
- 控制台：`GET|POST /api/platforms/qq/stickers/describe`（补说明进度与触发），鉴权在核心。
- 通用动作通道：`POST /api/socialV2/act`（宿主 MCP 工具走这里）。
- 查询类：`GET /api/platforms/qq/stickers`、`GET /api/platforms/qq/stickers/:id/image`（控制台的只读视图）。

已经不存在：正文标记 `[[表情:…]]` 及其指令注册表、`/api/stickers*`、`/api/socialV2/sticker-*`、`/api/socialV2/collect-sticker`、`qq_sticker_note` / `qq_set_sticker_remark` 两个宿主工具。

## 9 测试

- `scripts/test-sticker-behavior.mjs`：注册表、6 动词与声明、resolve 纯匹配、发送命中/回退/未命中、备注失败可见、改备注回读
- `scripts/test-sticker-outbound.mjs`：act 发送的 wire 形状、未命中零发送、提醒不影响许可、旧通道退场、提示词文案与抽样
- `scripts/test-stickers.mjs`：库合并、打分、候选、收藏护栏、配置面与提示词接线
- `scripts/test-actions-registry.mjs`：核对 7 个核心组与平台组的 op 枚举、`platform.yml` 的 `actions.supports` 能力位完全一致（防「提示词说有、schema 里没有」复发）
- `scripts/test-mcp-servers-stdio.mjs`：以 stdio 真握手核对两个 MCP server 的工具清单与平台能力枚举
- `scripts/test-sticker-collect.mjs`、`scripts/test-sticker-describe.mjs`：收藏取件与补说明
- 全量：`node scripts/test-audit.mjs`

## 10 不做

- 不做表情管理页、自动补说明队列、库结构迁移。
- 不加回按会话隔离的备注作用域：备注是账号级共享认知。
- 不把表情写进正文：要发就单独调 `send_sticker`。
