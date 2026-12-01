# 会话模型统一：身份 · 准入 · 节奏

> 状态：✅ 已实现（`src/session/` 的 `key` / `directory` / `behavior` / `pace` / `admission`，`src/inbox/`、`src/turn/`、`src/outbox/`、`src/scheduling/`）。行为只有「平台默认 + 会话覆盖」一条链（§5）；一轮的终点由回合契约收口（§13）；许可生命周期见 §12。

## 0. 一句话

一个会话只有三件东西：**一个身份**（`qq:group:456`）、**一份行为配置**（声明式字段）、**两个判定**（`openTurn()` 决定能不能说话，`paceVerdict()` 决定现在合不合适说）。平台只提供类型词汇与能力，不参与判定；核心不认识任何平台名。

## 1. 现状：四处「同一件事两份实现」

| 位置 | 第二份实现 | 后果 |
| --- | --- | --- |
| 身份 | `parseKey()` 同时接受 `qq:group:1` 与 `group:1`（`src/session/key.mjs:50,154-163`），另有 `TYPE_ALIAS` 把 `private/chat/dm` 归到 `direct` | 同一会话在 `state/` 里出现两条：`private:2897715886` 与 `qq:private:2897715886`；`qq:private:x` 与 `qq:direct:x` 也各存一份 |
| 入站 | chat 自建队列 + `agentPort.prompt`（`:17363-17411`）；v1 状态机 + 轮询（`:14170-14887`）；v2 唤醒管道 | 三条路三种准入前判断 |
| 节奏 | v1 的 `skipProbability` / `activeDeadline` / `probeDeadline`；v2 的潜水/活跃两态与预算 | 同一件事（现在该不该说）没有统一表达 |
| 平台 | 核心层写着 `qq`：`bridge.js:1820,7201,7227` 用 `PLATFORMS_ROOT/qq`；`:11550` 用 `^qq:group:` 校验；`:3183` 直接拼 OneBot 段；`admins.mjs:161,196,208` 字段名叫 `qq` | 换平台要在核心层改代码，而不是加一份声明 |

## 2. 分层：核心层与平台层

**判据**：删掉 `qq` 之后，这份代码还能不能原样用来接 Telegram？能 → 核心；不能 → 平台。

### 2.1 核心层（`src/` 内，平台无关）

| 关注点 | 位置 | 规则 |
| --- | --- | --- |
| 身份文法 | `src/session/key.mjs` | `<platform>[@<account>]:<type>:<id>`，只此一种；类型必须是平台声明过的；不合法即失败 |
| 形状词汇 | 同上 | `group` / `direct` / `temp` 三个**内核语义**；类型→形状的映射由平台声明，核心不再写别名表 |
| 名单与准入 | `src/session/access.mjs`、`admission.mjs` | 两轴名单 + 许可；判据只看会话状态与名单 |
| 节奏闸门 | `src/session/pace.mjs`（新） | 冷却、选择性沉默、在场窗口、试探冷却；只让 bot 更少说，不让它更多说 |
| 管道 | `src/bridge.js` | 入站 → 标注 → 缓冲 → 触发 → 签发 → 节奏 → 渲染 → 回合 → 出站，各一步 |
| 出站 | `bridge.js` 的 `sendAllowed` / `captureSendGuard` | 唯一守卫，覆盖 9 个下层出口 + 工具发送入口 |
| 入站 | `src/inbox/index.mjs` | 事件流 `state/inbox/<platform>/<type>/<id>/`：追加、折叠摘要、游标与 `inbox_snapshot` 读口；影子双写，`st.unread` 仍是「回不回」的真相 |
| 回合 | `src/turn/index.mjs` | 一轮的打开 / 触碰 / 收尾：三级收敛、`deferred` 定时器、`turn_finish` 的准入判断（§13） |
| 出站 | `src/outbox/index.mjs` | 每会话逻辑链 + 每平台物理链；内容驱动分条、拆句合并、媒体句柄化、失败回灌 `notice` |
| 行为 schema | `src/session/behavior.mjs` | `delivery` / `sticker` 两组表达字段，加载时校验；触发面、节拍与延后回话在 `src/scheduling/config.mjs` |
| 状态 | `state/sessions/**`、`state/session-runtime.json` | 主键一律规范 key；写入前 `parseKey(...).key` |

核心层**不得**出现：平台名（`qq`）、平台专属类型名（`private` 作为判定条件）、平台报文字段（`data.qq`）、平台类型判断（`kind === 'private'` → 改 `shapeOfKey(key) === 'direct'`）。

### 2.2 平台层（`profiles/platforms/<id>/` + `src/user-side/adapters/<id>/`）

| 关注点 | 位置 | 内容 |
| --- | --- | --- |
| 平台声明 | `profiles/platforms/qq/platform.yml` | `id` / `label` / `actions`（`supports` / `defaultOff` / `reactions`）/ 话术 / `vars` / `configSchema` / **新增 `conversationTypes`**（类型名 + 形状） |
| 类型词汇 | 同上 | `group: group`、`private: direct`（QQ 只声明它真有的类型） |
| 行为配置 | `platform.yml` 的 `behavior` 段 + 会话档案覆盖 | 一条解析链，没有档案 id、不会解析失败 |
| 适配器 | `src/user-side/adapters/qq/*` | 报文映射、能力声明、动作名；QQ 专属的一切都在这里 |
| 连接器 | `interface-platform/` | 契约 §4「能力声明」补类型声明；onebot-v11 的 `private/group` 映射留在连接器 |

`platform.yml` 的 `behaviors` 整段删除——行为改在 `behavior:` 段声明，平台层不再有「引擎 / 类型档案」这类概念。

将来平台多出会话类型时，改动只落在这一层：`conversationTypes` 加一行、适配器加一条报文映射。核心只认形状，不认类型名——所以「QQ 以后有频道 / 临时会话」不会变成一次核心改造。只有出现**既不是群聊也不是一对一**的类型（例如广播频道），才需要给内核加第四种形状，那是一次单独的设计决定，不由加类型触发。

## 3. 目标模型

```
入站 handleIncomingImpl（唯一）
 1 身份   parseKey / requireKey         → qq:group:456；失败立即报错
 2 标注   classifyDirect               → directKind（private/at/quote/keyword 或 null）
 3 缓冲   写 unread                     → 唯一真相（不再有 recentMessages / silentContext）
 4 触发   wakeOf(st, event)             → reason（读调度段 trigger.events，只描述「谁在叫我」）
 5 签发   openTurn                     → 能不能说（名单 + 静默 + operator）
 6 节奏   paceVerdict                  → 现在合不合适说（冷却 / 选择性沉默 / 冷场 / 试探去重）
 7 渲染   buildTurnPrompt               → 上下文 + 人格 + 黑话 + 「看到但没回」
 8 回合   agentPort.prompt              → 一轮
 9 出站   sendAllowed → checkSend        → 唯一守卫
```

五个权威，各管一件事，互不越界：

| 权威 | 回答 | 判据来源 |
| --- | --- | --- |
| `parseKey` | 这是哪个会话 | 文法 + 平台声明 |
| `openTurn` | 能不能开始一轮 | 名单 + 静默状态 + operator 标记 |
| `behaviorOf` | 这个会话按什么语感行动 | `platform.yml` 的 `behavior` 段（两组）+ 会话覆盖 + 内核兜底 |
| `paceVerdict` | 现在该不该说 | 调度段 `pacing` / `spin` + 会话节奏状态 |
| `buildTurnPrompt` | 说什么 | 行为 `delivery` + 人格 + 未读 |
| `checkSend` | 这条能不能发出去 | 本轮许可 |

## 4. 身份

### 4.1 文法

```
<platform>[@<account>]:<type>:<id>
```

- `platform`：平台 id，必须是已注册的平台（`profiles/platforms/<id>/platform.yml` 存在）。
- `account`：可选，同一平台多账号；省略 = 该平台默认账号。
- `type`：**平台声明的会话类型**（QQ：`group` / `private`）。未声明即非法。
- `id`：不透明字符串，1–128 字符，不含路径分隔符与空白（它同时是目录名和 JSON 主键）。
- 大小写敏感；纯数字 id 去前导零。

例：`qq:group:1073929920`、`qq:private:2897715886`、`tg:private:42`（`private` 是 Telegram 自己声明的类型名，形状同为 `direct`）。

### 4.2 规则

- **INV-K1 单一文法**：`parseKey()` 只认上面这一种。`group:456`、`qq:direct:1`、`qq:chat:1` 全部返回 `null`。
- **INV-K2 不猜**：没有「默认平台」回落。`key.mjs` 的 `DEFAULT_PLATFORM` 删除；配置层选「哪个平台实例在跑」用的是 `config.platforms.active.user`（`src/config/platforms.mjs` 的 `DEFAULT_USER_PLATFORM` 只影响新装配置的初值，与解析无关）。
- **INV-K3 失败可见**：需要 key 的入口用 `requireKey(raw)`，失败抛错并带上原始字符串与期望形态；过滤器场景用 `parseKey` 返回 `null`。写入状态前必须 `parseKey(...).key`，不允许把原始串当主键。
- **INV-K4 类型来自平台**：`type` 必须在该平台 `conversationTypes` 里；`shape`（`group`/`direct`/`temp`）由声明给出，核心的 `TYPE_ALIAS` / `SHAPE_OF_TYPE` 删除，`isGroupKey` / `isPrivateKey` 改为读 shape。形状是**内核封闭词汇**：加类型不用改内核，加形状要改内核并走一次设计评审。

### 4.3 数据一次性重写

| 位置 | 处理 |
| --- | --- |
| `state/prompt-block-state.json`、`state/role-seen.json` | 重复条目合并为一条规范 key |
| `state/roles.json` 的 `byKey`（4 处）、`state/scheduler.json` | 改写为规范 key |
| `state/slang.json` 的 `evidence[].key`（631 处） | 改写为 `qq:...`；依据是这些记录全部由 QQ 入站写入，补平台是事实修正 |
| `state/sessions/**` | `behavior` 退化为可选覆盖段（当前全是 `inherit`，等价于空覆盖，无需改） |
| `state/session-runtime.json`（原 `social-v2.json`） | 文件改名；会话键规范化；合并重复条目（曾出现 `private:X` 与 `qq:private:X` 两条）；删掉脏键（如 id 少一位的空壳 `qq:private:289715886`） |
| `state/persona-cache.json`、`state/feedback.json` | 顶层与 `entries` 里的裸 key 改写为规范 key |
| `state/behavior-backups/` | 整目录删除：它是预设层的备份，随预设层一起消失 |
| `state/mode.json`、`state/runtime.json` | 孤儿文件（`src/` 内无读取方），删除 |
| `config.json`、`config.example.json` | `allow` 名单里若有裸 key 一并改写 |

不写迁移脚本：改动期间一次性就地重写，改完 `group:456` 是非法输入。

## 5. 行为配置：平台默认 + 会话覆盖

行为只有一条解析链，没有"预设"这一层。下面这份 YAML 是写在 `platform.yml` 的 `behavior:` 段里的形态：只有**两组表达字段**（`delivery` / `sticker`）+ 语感提示词文件名。

```yaml
# 平台默认行为（platform.yml 的 behavior 段）
prompt: style.md              # 该平台的语感提示词（正文在 style.md，机制说明另由 platform.yml 的 prompt 键指向）

# 触发面（谁能引起唤醒）与节奏（首条延迟、冷却、冷场、在场）都不在 behavior 段：
# 它们是平台调度的键——`scheduling.trigger.*` / `scheduling.pacing.*` / `scheduling.spin.*` /
# `scheduling.presence.*`，见同文件的 `scheduling:` 段与 docs/spec/PLATFORM_PAGES.md §2。

delivery:                   # 说出去的方式
  ack: ''                   # 收到即回执
  commands: true            # 斜杠命令不经模型
  slang: group              # none | group | all

sticker:                    # 表情包
  enabled: true
  nudgeChance: 0.2     # 每轮掷一次提醒；1 = 每轮都提，0 = 不提醒
  samplePerTurn: 8          # 表情块里给几条参考名字；0 = 不给
  sampleEveryWakes: 4       # 每几轮换一批参考；换批时表情块重新完整给一次

# 收藏开关、收藏限速、单张体积是「这个账号的收藏夹规矩」，不进行为段——
# 由平台在 behaviorFields: 里声明（QQ 的 stickerCollectEnabled / stickerCollectPerHour /
# stickerMaxBytes），值落 behavior.platform.*。备注长度属于平台实现细节，不开放配置。

# 分条节奏（`delivery.gapMs` / `maxMessagesPerReply` / `longGapProbability`）、合批（`trigger.events.backlog`）、
# 送达方式（`delivery.mode`）都在 `scheduling:` 段，不在这一块。

# 延后回话（`turn.deferred.{enabled,minQuietMs,maxQuietMs}`）也在 `scheduling:` 段：
# 它是回合预算的一部分，和 `turn.maxMs` 放在一起。
```

`bootstrap`（会话首轮开场）与操作者通道（定时任务、控制台手动唤醒、`/say`）不受这组开关控制，它们走 operator 轴；行为配置只决定「用户消息能引起什么」。

**没有「预设」这一层。** 行为只有一条解析链：

```
会话档案的 behavior 覆盖（可写任意子集）
   ↓ 缺省
platform.yml 的 behavior 段（平台默认）
   ↓ 缺省
内核 DEFAULT_BEHAVIOR 常量（「还原默认」时的取值）
```

三处同一份 schema，缺什么就往下取；解析永远成功，不存在「档案不存在」这种故障态。`prompt` 是例外：内核没有默认提示词文本，只有平台层与会话覆盖两层，都没有时按空串渲染。

内核 `DEFAULT_BEHAVIOR` 只给「什么都不开」的兜底：`delivery` 为 `ack ''`、`commands true`、`slang none`；`sticker.enabled false`、`nudgeChance 0.2`、`samplePerTurn 8`、`sampleEveryWakes 4`。触发面、节奏与延后回话的兜底都在调度段（`DEFAULT_SCHEDULING`），不在行为段。

**v1 / v2 退役为两套取值，不再是可选对象。** 它们本来只有参数差异；想复刻哪一种，就在对应位置写那几项。QQ 的平台默认直接采用 `social-v2` 的实值（线上 19/19 都是它）：

| 可观察差异 | 在场参与（`social-v1`） | 群聊跟随（`social-v2`，QQ 默认） |
| --- | --- | --- |
| 触发面 | `trigger.events.name/question` 开、`probability 0.1` | 只直接指向 + `backlog`，`probability 0` |
| 首条延迟 | `pacing.replyDelayMs {2000,8000}` | `{1200,3000}` |
| 选择性沉默 | `pacing.skipProbability 0.15` | `0` |
| 长时间冷场 | `trigger.events.idle true`、`spin {afterMs 360000, probability 0.25, cooldownMs 1800000}` | `idle false`、`spin {1800000, 0.2, 5400000}` |
| 回合上限 | `turn.maxMs 60000` | `600000` |
| 送达方式 | `delivery.mode forward`（最终文字自动发） | `tool`（只认发送工具） |

两档的完整取值就是 `src/scheduling/config.mjs` 的 `SCHEDULING_PRESET_VALUES`，文档里的表只是摘要；想复刻哪一档，写 `preset: social-v1|social-v2`，再按需覆盖单键。

**两件容易混的事**：`pacing.replyDelayMs`（调度段）是「发出前的拟人等待」，在唯一管道里只应用一次（基线里 `cfg.social.activeReplyDelayMinMs/MaxMs` 散在 5 处调用）；`src/scheduling/pacing.mjs` 的档位令牌桶（`direct` / `ambient`）是「一段时间能发几条」的频率预算，仍由调度器 policy 提供，不进行为 schema。一个管延迟、一个管配额，不互相替代，也不重复判定。

**配置分两处、各管一件事**：`profiles/platforms/<id>/platform.yml` 的 `behavior:` 段（两组表达字段 + `prompt` 指向的语感提示词 `style.md`）与会话档案里的覆盖段管「怎么说」；同一个 `platform.yml` 的 `scheduling:` 段（`preset` + 键覆盖）管「什么时候说」，延后回话的开关与时长也在那里（`turn.deferred`）。覆盖范围 = 两组字段 + 语感提示词，逐字段合并、数组整体替换、`null` 表示「取平台默认」。

**控制台按问句排列**，不暴露字段名：收到消息先回不发回执 / 斜杠命令走不走模型 / 黑话给谁看 / 用不用表情包 / 延后回话等多久。时间与节拍的问句在「调度」页（预设下拉 + 自动生成的键表单）。

### 5.2 提示词怎么投递

语感提示词与平台机制说明都不是硬拼的字符串，它们各占一个提示词块（prompt block）：

| 步骤 | 做什么 | 位置 |
| --- | --- | --- |
| 取全文 | 会话覆盖 → 平台 `style.md`（`platform.yml` 的 `behavior.prompt`）→ 空串 | `stylePromptFull()` |
| 定投递 | `behaviorPrompt.injection`：`off` 不投 / `full` 每轮全量 / `auto`（默认）按指纹 | `stylePromptDecide()` |
| 指纹 | sha256 前 16 位，按「会话 × 块」记 `{fp, at, wakes}`；没变只发一行引用；`REFRESH_EVERY_WAKES` 或 12 小时到点强刷 | `src/plugins/prompt-blocks.mjs` |
| 渲染 | 语感块 `core-style`（`slot: behavior`、`priority: 148`，正文取 `ctx.stylePrompt`）；机制说明块 `core-mechanics`（145，取 `ctx.mechanicsPrompt` 的 resident 层） | 块注册表 |
| 注入 | 唤醒上下文 `stylePrompt` / `mechanicsPrompt`；bootstrap 首轮强制全量 | `buildTurnPrompt` |
| 取回 | `GET /api/platform/prompts/<id>?section=resident`（机制说明，`full` 取全文）；`GET /api/platforms/<id>/behavior`（语感正文），就是引用行指的那条路 | 平台路由 |

用起来是这样：改 `style.md` 下一轮生效；已经说过的会话只收到「和上次一样」那一行，要全文自己取。内容没变时给引用行而不给空——整段消失会让长会话退回客服腔。

**与 AstrBot 的对照**：AstrBot 的人格是数据库记录（`Persona` 表的 `system_prompt` 字段），按「会话强制 → 会话自己 → 运行器默认 → 系统默认」选定后，用 `req.system_prompt += "\n# Persona Instructions\n\n{prompt}\n"` 追加进一个越来越长的系统提示词，后面还有 skills、router、安全模式、沙箱、时间、工具等十几处继续追加；没有按块的预算、没有内容未变时的复用、没有 `off`/`full`/`auto` 三档。

保留的差异：块化 + 指纹复用 + 引用行 + 全量取回；人格交给 persona provider，行为提示词只管「这个平台默认怎么说话」，为空就空着，不塞内置人格文案（这点与 AstrBot 的 `enable_default_system_prompt` 相反，是有意为之）。

**生效时机**：`style.md` 与 `platform.yml` 的 `behavior` 段每次唤醒时读取，改完下一轮生效；`mechanics.md` 只在启动时装载（写正文返回 `requiresRestart: true`）。为了避免「改坏一个字把群聊静音」，读取或校验失败时沿用上一份加载成功的值并记日志；从未成功加载过才退回 `DEFAULT_BEHAVIOR`。

## 6. 节奏闸门（`src/session/pace.mjs`）

### 6.1 位置与不变式

```
deliverPromptNow:
  admission = openTurn(...)              // 5 能不能说
  if (!admission.ok) → 拒绝，不启动回合
  pace = paceVerdict(...)                // 6 现在该不该说
  if (pace.action === 'hold') → 释放许可、不启动回合、不花 token
  否则 → 渲染 → 回合
```

**提前放弃要收口**：上面每一条「不启动回合」的路径（手动静默、准入拒绝、节奏 hold、会话重置、投递中途放弃、投递抛错）都必须调 `wakeScheduler.abort(key, { reason, retryAt })` 再返回。调度器在答应开回合时就已经记了 `open`/`turn_start` 并进了 `busy`，收不到收口信号就会永远停在 `busy`——之后所有入站只能 `defer because=busy`，只有 @/引用靠 steer 挤进来，表现就是「聊着聊着忽然不理人，控制台也没有任何东西」（I6，见 D-019）。

**收尾通知的顺序**：`settleTurnV2` 先清 `pendingWakeKeys` 与租约标记，再调 `wakeScheduler.finished`。反过来做，收尾里想带着 pending 再开一枪时，`isConversationBusyV2` 会看到这一枪自己留下的标记、判成「外面还忙」，两笔记账互相卡死。另外 `busy` 只允许两种情况进（自己开成了 / 消息塞进了真在跑的回合），其余一律退避重排；`busy` 自带 20 秒租约，到点用 `alive()` 探针确认回合是否还在（I7，见 D-021）。

- **INV-S1 只减不增**：`pace` 只能把 `speak` 变成 `hold`，永远不能把 `denied_*` 变成允许。
- **INV-S2 不读名单**：`pace` 只看调度段（`policy`）与会话节奏状态，不看名单、不看 reason→准入映射。
- **INV-S3 确定性**：随机源可注入（`rng`），测试不靠概率。

### 6.2 判定顺序

| 顺序 | 条件 | 结果 |
| --- | --- | --- |
| 1 | `reason` 属直接档（私聊/@/引用/关键词），或本轮是 operator | `speak`（直接对话永不被节奏拦） |
| 2 | `pacing.cooldownMs`（与热档 `cooldownFloorMs` 取大）> 0 且距上次发言不足 | `hold(pace_cooldown)`，`retryAt = lastSpokeAt + cooldownMs` |
| 3 | `pacing.skipProbability > 0` 且 `reason === 'backlog'`：若 60 秒内刚说过话则跳过本条；否则 `skip = skipProbability - min(0.5, 未读数 × 0.1)`，命中则 | `hold(pace_skip)`，未读保持未读，下次投递渲染成「你看到但没回」 |
| 4 | `reason === 'idle'` 且 `spin.probability` 没命中 | `hold(pace_idle)`，`retryAt = now + spin.cooldownMs` |
| 5 | `reason === 'silenceEnded'` 且 `spin.cooldownMs` 内已试探过 | `hold(pace_probe)` |
| 6 | 其余 | `speak` |

`speak` 时 `noteSpoken()`：只记 `lastSpokeAt`；本轮是冷场试探（`silenceEnded`）再记 `probedAt`，给第 5 条去重用。在场窗口已删——「说了话之后还算在场」由 P3 的段式在场（`presence.runMs/checkMs/observeMs`）表达，不再由节奏闸门记账。

### 6.3 状态

`state/session-runtime.json`（由 `state/social-v2.json` 改名，见 §8.3）每个会话新增 `pace` 段落：`{ lastSpokeAt, probedAt, skipped: [seq...] }`，写进 `saveSessionRuntime` 的白名单。`skipped` 只影响渲染（哪些消息要标「看到但没回」），不影响准入。

## 7. 机制去哪儿了

| 原机制 | 合并后 | 状态 |
| --- | --- | --- |
| chat：每条都开一轮 | `trigger.events.anyMessage: true` | 一个字段 |
| chat：未就绪入队 + 重启提示 | `deliverPromptNow` 的唯一队列 | 保留，去重 |
| chat：`ackMessage` | `delivery.ack` | 保留 |
| chat / v1：回合结束自动转发最终文字（工具已发过则跳过） | `scheduling.delivery.mode`（`forward` / `tool`） | 保留为字段；QQ 平台默认 `tool` |
| chat：斜杠命令直通 | 入站第 2 步判 `isCommand` | 保留 |
| chat：黑话上下文 | `delivery.slang` | 保留 |
| v1：四相状态机 | 在场感 → P3 段式在场（`presence.runMs/checkMs/observeMs`）；触发 → `trigger.events` | 语义保留 |
| v1：观望期主动开话题 | `trigger.events.idle` + `spin.afterMs`/`spin.probability`/`spin.cooldownMs`（第 6.2 节第 4 条） | 保留原参数 |
| v1：`triggerProbability` | `trigger.events.probability`，走主动档 | 保留且受准入约束 |
| v1：活跃期批量检测 | `trigger.events.backlog` | 保留 |
| v1：选择性沉默 | `pacing.skipProbability`（第 6.2 节第 3 条） | 保留 |
| v1：`silentContext`「看到但没回」 | `st.unread` + `pace.skipped` 渲染段 | 保留 |
| v1：冷场试探 | `trigger.events.silenceEnded` + `spin.cooldownMs` 去重 | 保留 |
| v1：试探无回应回观望 | 第 5 条 `pace_probe` | 保留 |
| v1：活跃超时退场 + 收尾 | 在场窗口到期 + 现有 `farewell`/`exitingSessions` | 保留 |
| v1：私聊即时、主人私聊立即 | `trigger.events.private` + 直接档不合批 | 保留 |
| v1：上下文块 / 摘要投喂 | `buildTurnPrompt`（唯一渲染器） | 保留 |
| v1：回复延迟 2–8s | `pacing.replyDelayMs` | 保留 |
| v1：`isDirectAddress` / `isMustReplyText` | `classifyDirect` + `trigger.events.name`/`trigger.events.question` | 保留为可开字段 |
| v2：唤醒管道（触发源 → 签发 → 渲染 → 预算） | 原样并入唯一管道，命名不再叫 `reserved2` | 保留 |
| 三条路各自的准入前判断、三套队列、三套计时器 | 删除 | 不保留 |

## 8. 一次性改动清单

> 以下是 0.4.2 落地时的改动清单：表里出现的是被删除的旧名字（模式名、`behavior-engines/`、`behaviors/` 等），
> 保留它们是为了让回滚与 grep 有对照；现行结构见 §2 与 §5。

### 8.1 核心层

| 文件 | 改动 |
| --- | --- |
| `src/session/key.mjs` | 删 `LEGACY_RE`、`TYPE_ALIAS`、`SHAPE_OF_TYPE`、`DEFAULT_PLATFORM` 回落、`legacyToKey`；新增 `requireKey()`；`configureKeys()` 必须给 platform（无上下文且未配置 → 抛错）；shape 从平台声明读取；文件头注释重写（不写历史） |
| `src/session/access.mjs` | `parseAccessEntry` 只走 `parseKey`；裸写法返回 `null` |
| `src/session/admission.mjs` | `canonical()` 走 `requireKey`/`parseKey`，不再补平台 |
| `src/session/behavior.mjs` | 新增：七组字段 schema、`normalizeBehavior()`、`mergeBehavior()`、`DEFAULT_BEHAVIOR` 常量（新装与还原默认时的取值） |
| `src/session/pace.mjs` | 新增，见 §6 |
| `src/session/directory.mjs` | 目录名继续由 key 派生（`:`→`/`），补 account 维度 |
| `src/session/migrate.mjs` | 删 `platform = 'qq'` 默认参数 |
| `src/bridge.js`（模式层） | `modeOfBehavior` / `effectiveMode` / `defaultMode` / `behaviorFor` / `socialEnabledForKey` 合并为 `behaviorOf(key)`（平台默认与会话覆盖合并后的结果，永远非 null）；`reserved` / `reserved2` / `chat` 三个模式名删除，也不再存在「档案是否存在」这个状态 |
| `src/bridge.js` | 删 v1 分支（`:17286-17361`）、chat 管线（`:17363-17411`）、`socialState`/`enterActive`/`scheduleSocialReply`/`socialLoopTick`/`isDirectAddress`/`isMustReplyText`/`triggerActiveDurationExit`/`leaveActive`/`buildBatchPrompt`/`buildProbePrompt`；`PLATFORMS_ROOT/qq` 改活动平台；`:11550` 的 `^qq:group:` 改 `shapeOfKey`；`:3183` 的 OneBot 段改中立 `mention`；`apiKey` 严格；`deliverPromptNow` 插入 `paceVerdict`；`sendOwnerDirect` 走 `withOperatorSend`；`kind === 'private'` 一律改 `shapeOfKey(key) === 'direct'` |
| `src/social/people.js`、`src/social/memory-policy.js`、`src/commands/registry.mjs` | 同上：类型判断改 shape |
| `src/memory/local-store.mjs` | 删 `^(qq:)?(group\|private):` 正则，改 `parseKey` + shape |
| `src/admin/admins.mjs` | 删 `qq:` 别名字段与 QQ 专属文案；owner/管理员地址走 `parseKey` |
| `src/config/platforms.mjs` | `DEFAULT_USER_PLATFORM` 保留为「新装配置初值」，注释写明与 key 解析无关 |
| `src/platforms/index.mjs` | 读 `platform.yml` 的 `conversationTypes`；`kinds` 字段删除 |

### 8.2 平台层（QQ）

| 位置 | 改动 |
| --- | --- |
| `profiles/platforms/qq/platform.yml` | 加 `conversationTypes: { group: group, private: direct }`；新增 `behavior:` 段（七组 + `prompt: behavior.md`）；删 `behaviors` 整段（`dir` / `default` / `kinds`）；该段改为热读（每次唤醒读盘，不重启） |
| `profiles/platforms/qq/behavior.md`、`behavior.default.md` | 新增：把现 `social-v2.yml` 的 `prompt` 段原样搬入（active/default 一对，沿用现有的编辑与还原机制） |
| `profiles/platforms/qq/behavior-types/` | 整目录删除 |
| `profiles/behavior-engines/` | `v1.yml`、`v2.yml` 删除（引擎概念消失） |
| `src/user-side/adapters/qq/*` | 声明 `conversationTypes`（含 shape）；QQ 报文与动作名留在本层 |
| `interface-platform/docs/CONTRACT.md` §4 | 能力声明补「会话类型 + 形状」，第三方连接器按同一份声明接入 |

### 8.3 数据 / 配置 / 测试 / 文档

| 位置 | 改动 |
| --- | --- |
| `state/**` | 按 §4.3 就地重写；改动前整体复制到 `state.backup-<日期>/`，验证后删 |
| `state/social-v2.json` → `state/session-runtime.json` | 内容不变，文件改名与新模型一致；一次性的重命名，不留双读 |
| `config.json` / `config.example.json` | 删 `social.*` 与 `platforms.users.<id>.defaultBehavior`（行为由 `platform.yml` 的 `behavior` 段决定）；名单与定时任务目标改规范 key |
| `scripts/**` | 239 处夹具改规范 key；新增「旧形态必须解析失败」断言 |
| `public/console/pages/sessions/fields.js` | 占位符改 `qq:group:123456789`，提示「必须是 平台:类型:id；会话类型见平台声明」 |
| `docs/spec/SESSION_SUBSYSTEM.md` §4、`docs/spec/MESSAGE_PACING.md` §5、`docs/README.md`、`CHANGELOG.md` | 同步；`MESSAGE_PACING.md` 的档位表保留（档位与准入正交），准入指向本文与 ADMISSION_MODEL |

## 9. 验收

> 以下是 0.4.2 落地时的验收记录：第 7–10 条用「原 `default` / 原 `social-v1` / 原 `social-v2` 的取值」当对照，
> 指的是迁移前那三套参数，不是现在还能选的模式。

### 9.1 结构（grep + 单测）

1. `grep -RIn "LEGACY_RE\|legacyToKey\|TYPE_ALIAS\|SHAPE_OF_TYPE\|modeOfBehavior\|effectiveMode\|socialState\|socialEnabledForKey\|engine: v1\|engine: v2\|reserved2\|social-v1\|social-v2" src/` 无输出。
2. `grep -RIn "'qq'\|\"qq\"" src/session src/social src/bridge.js src/admin src/config src/memory` 无输出（`src/user-side/adapters/qq`、`src/launcher` 除外）。
3. `parseKey('group:1') === null`；`parseKey('qq:direct:1') === null`；`parseKey('qq:group:1').key === 'qq:group:1'`。
4. `requireKey('group:1')` 抛错，错误信息含原始字符串。
5. `paceVerdict` 七条规则各一条单测（注入 `rng`），含「直接档永不被拦」与「operator 永不被拦」。
6. 全量脚本 147/157（10 个失败与基线一致）。

### 9.2 行为

7. 原 `default` 的取值：只有私聊 / @ / 引用 / 关键词开回合；群里闲聊、潜水到期都不开回合。
8. 原 `social-v1` 的取值：指向性、逐条概率、冷场（`idle` 与在场期试探）能触发；在场窗口外 `backlog` 被拦，且不烧 token。
9. 原 `social-v2` 的取值：全部照 QQ 今天的实值（`presenceWindowMs: 0`、`skipProbability: 0`）。
10. 在上面三种取值下，关掉主动名单的会话都只有私聊 / @ / 引用 / 关键词能叫醒（原始故障场景回归）。
11. 新装环境（`platform.yml` 没有 `behavior` 段）解析结果是内核 `DEFAULT_BEHAVIOR`，会话能正常开回合、渲染不报错。
12. `state/` 里不存在同一会话的两条 key（脚本扫描）。
13. 改 `style.md` 或 `behavior` 段后，下一轮唤醒即按新值行动（无需重启）。
14. 把 `style.md` 写成非法内容时，服务仍在用上一份有效值，且日志与控制台能看到一条告警。

## 10. 不做

- 不做 key 兼容、不在解析层回退、不留 `legacyToKey`。
- 不留引擎并存、不做运行时灰度、不留 `reserved2` 命名。
- 不做每日上限 / 冷却阶梯扩展（无需求；将来作为 `suppress` 新字段加）。
- 不做多账号控制台 UI（key 已有 account 维度，本次只保证解析与目录正确）。
- 不做「多套命名风格包」（预设层已移除；要换风格就改平台默认或会话覆盖，见 §5）。
- 不做 `state/` 双读或旧文件保留；`social-v2.json` 改名为 `session-runtime.json` 后旧文件删除。
- 不做「保存后重启生效」的重载按钮：平台文件热读，改完即生效，失败回退上一份有效值。
- 不写迁移脚本；不保留旧行为档案文件当备查。

## 11. 风险

| 风险 | 处置 |
| --- | --- |
| `state/` 大面积重写写坏 | 先整体复制到 `state.backup-<日期>/`（临时，验证后删），再重写 |
| `qq:direct:*` 等历史 key 失效 | 属于本次目标；重写前先跑扫描清单并存到临时文件，核对条数 |
| 删 v1 后「在场参与」手感差异 | 由 `pace` 的在场窗口与选择性沉默覆盖；手感参数写在该平台的 `behavior` 段里，可现场调 |
| 慢回合（长工具链）里许可被 TTL 提前作废 | `turnOpen` 期间不看 TTL；`MAX_TURN_MS = 30min` 兜底回收孤儿许可，见 §12 L3.1 |
| `bridge.js` 大改回归 | 每完成一步跑 `node --check` + 关键套件；全量在合并前一次性跑 |
| 平台声明改动影响第三方连接器 | 契约 §4 变更写进 `interface-platform/docs/CONTRACT.md`，并在 CHANGELOG 写明 |

## 12. 许可生命周期与轮次边界

**术语**：一轮（turn）＝从 `deliverPromptNow` 受理成功、签发许可起，到回合结束事件到达、且这个会话的出站队列排空为止。

本节只记**与轮次边界有关**的部分；许可的形状、签发/校验的唯一性、拒绝码的完整定义见 `docs/spec/SESSION_ADMISSION.md` §4，两处不一致时以该文为准。

- **L1 签发唯一**：只在 `deliverPromptNow` 里调用 `openTurn()`；签发前先过 `behaviorBlocks`（行为层阻断）与手动静默。许可形状 `{ id, key, axis, basis, issuedAt, ttl, generation }`。
- **L2 校验唯一**：只在 `sendAllowed()`（内部 `checkSend()`）里校验，对每一次实际出站独立校验，不缓存结果、不在别处补判。
- **L3 生命周期**：
  1. 受理成功即签发；许可带 `turnOpen` 标记，回合进行中不受 TTL 约束（TTL 只约束「没有回合挂着」的许可）；另有 `MAX_TURN_MS = 30min` 兜底，超时视为回合已死、直接作废，避免崩溃留下孤儿许可。
  2. 回合结束（mux 的 `ended`、模型显式收尾）→ **等这个会话的出站队列排空再释放**：分条投递是后台跑的（句柄先回，条间 0.8–6 秒），立刻撤许可会让第 2 条起被判 `no_grant`、整条方案失败。实现是 `releaseTurnWhenDrained(key)`（`outbox.whenIdle()` → `releaseTurn(key, grantId)`），只按 grant id 释放，排队期间被新回合顶掉就什么都不做。
  3. 投递未开始（`result.ok === false`、抛错、被 `pace` hold）→ 立即释放，不留空许可。
  4. 名单变更（`bumpGeneration`）→ 立刻作废所有在途许可，后续出站一律 `superseded`，不中途换判据。
- **L4 操作者通道**：operator 请求遇到未过期的同会话许可时复用（`reused: true`），不顶掉进行中的回合；只有真正新签的那次在结束时释放。owner 私聊在**范围层**永久豁免（`canEverRun` 恒真），理由与边界见 `docs/spec/SESSION_ADMISSION.md` §4.6——它是运维通道，发什么仍受许可约束。
- **L5 拒绝码**：签发侧 `denied_behavior` / `denied_silent` / `denied_both` / `denied_directed` / `denied_invalid_key`；出站侧 `no_grant` / `expired` / `superseded` / `denied_target`。每个码的日志都带 `reason` 与 `basis`。
- **L6 一轮一许可**：不许用上一轮的许可授权下一轮，也不许一个许可覆盖多个回合（同会话串行）。
- **L7 非法标识**：任何入口收到非规范 key 一律 `denied_invalid_key` 并拒绝，不猜测、不回退。

## 13. 回合契约、台账与游标

**认证只有一条路径**：所有 agent 路由只从 `x-agent-token` 请求头读会话令牌（`agentTokenOf(req)`），请求体里的 `token` 一律忽略。MCP 工具参数里的 `key` / `token` 由 `src/actions/schema.mjs` 的 `SESSION_FIELDS` 统一定义、四个入口共用（`src/mcp/bridge.mjs` 的扩展工具用同一句 `TOKEN_FIELD_HINT`），工具只写自己特有的参数。

### 13.1 三级收敛

一轮的终点只有三种说法：模型自己表态（`POST /api/turn/finish`）、回合结束事件（`turn/end`）、或到总时长上限。收敛顺序是「显式 → 事件 → 兜底」，先到者生效：

| 级别 | 触发 | `via` | `terminal` | 说明 |
| --- | --- | --- | --- | --- |
| 1 | `POST /api/turn/finish` | `explicit` | 由模型给 | 唯一强信号；没有在途回合时 409 |
| 2 | 适配器回执 `turn/end` | `turn/end` | `silent` | 适配器报的结束，不是模型表态 |
| 3 | `TURN_MAX_MS`（300000）到点 | `deadline` | `timeout` | 防长工具链把回合挂死；过程中不再按静默时长二次截断 |
| — | 同会话开了新回合 | `superseded` | `unknown` | 旧回合作废，不推进游标 |
| — | 进程退出 | `superseded` | `unknown` | 同上 |

`terminal` 全集是 `replied` / `silent` / `deferred` / `failed` / `timeout` / `unknown`；只有前三个算「有交代」。`via` 全集是 `explicit` / `turn/end` / `lease` / `superseded`。

### 13.2 `POST /api/turn/finish`

| 字段 | 必填 | 约束 |
| --- | --- | --- |
| 头 `x-agent-token` | 是 | 无 token 一律 403 |
| `key` | 是 | 规范 key，须在当前模式允许范围内 |
| `terminal` | 是 | `replied` / `silent` / `deferred`，其余 400 |
| `readThroughSeq` | 否 | 只接「已展示连续水位」；不传就不推进 |
| `until` / `onEvent` | 仅 `deferred` | `quiet:30s` / `after:2m` 或毫秒数；`onEvent` 取 `directed` / `any` |

| 情况 | 结果 |
| --- | --- |
| `turnFinish` 工具未启用 | 403 |
| `deferred` 但 `scheduling.turn.deferred.enabled === false` | 降级成 `silent`，`until` 置空 |
| `until` 解析不出或越界 | 夹到 `[minQuietMs, max(minQuietMs, maxQuietMs \|\| DEFERRED_MAX_MS)]`；彻底解析不出则 `silent` |
| 没有在途回合 | 409「当前没有进行中的回合」 |

成功后按顺序：`acknowledgeMessagesV2(st, readThroughSeq)` → 清 `pendingWakeKeys`、撤许可 → `noActionCount = 0` → `ensureWakeableV2()` → 落盘；响应 `{ok, key, terminal, readThroughSeq, deferred:{untilAt, onEvent}|null}`。

### 13.3 台账 `state/turn-log.jsonl`

| 字段 | 含义 |
| --- | --- |
| `turnId` / `key` / `sessionId` | 一轮的标识与会话 |
| `reason` / `tier` | 唤醒原因与档位（与 `state/scheduling.jsonl` 对得上） |
| `startedAt` / `endedAt` | 打开与收尾时刻 |
| `terminal` / `via` | 结局与收敛方式（§13.1） |
| `steps` / `toolCalls` / `promptChars` | 本轮步数、工具调用次数、唤醒提示词字符数 |

- 单文件 8 MB，超限轮转到 `turn-log.jsonl.1`；`sweep` 把超过 15 分钟仍未闭合的行按 `timeout` 结掉。
- 读：`node scripts/stat-turnlog.mjs [--since ISO] [--file <path>]`，输出 `via` / `terminal` 分布、步数与时长分位。

### 13.4 游标

| 字段 | 谁推进 | 含义 |
| --- | --- | --- |
| `deliveredSeq` | `inbox_snapshot` 的读取 | 已经投给模型看过的连续水位 |
| `readThroughSeq` | `turn_finish` 的 `readThroughSeq` | 模型声明「读到哪」；不传就停在上一水位 |
| `pendingSince` | 第一次推进 `deliveredSeq` | 有未读但还没被处理的时间点，用于堆积判定 |

- 事件流在 `state/inbox/<platform>/<type>/<id>/events-YYYY-MM-DD.jsonl`，与 `st.unread` 同一套 `seq`：`inbox_snapshot` 返回的 `readThroughSeq` 就是 `turn_finish` 要回填的那个值。
- `advanceTo(key, seq, 'delivered' | 'read')` 只增不减；读取起点取 `max(seq, deliveredSeq)`。
- 事件流不是门禁真相：`st.unread` 决定回不回，事件流只负责「模型看到过什么」。影子双写期间两者允许短暂不一致，用 `node scripts/inbox-parity.mjs` 对账。

### 13.5 `deferred`

`terminal: 'deferred'` 表示「现在不说、稍后再说」：

1. 校验 `scheduling.turn.deferred.enabled`，关掉就降级 `silent`（§13.2）。
2. `until` 夹到 `[minQuietMs, maxQuietMs]`，默认 60000 ~ 600000 毫秒。
3. 回合按 `deferred` 结，`turn-log` 记 `terminal: 'deferred'`、`via: 'explicit'`。
4. 到点由 `armDeferredWakeV2` 以 `resume` 原因重新走一次调度（`state.deferredWake` 是内存态，重启不恢复；重启后按未读重新判定）。
5. `resume` 属时钟档，不消耗预算；期间若有指向性消息，走正常唤醒，不等定时器。