# 配置说明（v0.3.0 起新增的字段）

> **0.4.2 口径**：行为预设层已整层删除（档案列表、克隆、`usedBy`、备份目录、条目级 `defaultBehavior` 都不存在了）。平台行为由 `profiles/platforms/<平台>/platform.yml` 的 `behavior` 段与同目录的 `style.md`（语感）决定，机制说明在 `mechanics.md`；没有全局默认方案；旧 `social-v1` / `social-v2` / `access` 页面已下线。本文只描述**当前版本**的字段。

原版字段（`allow/deny`、`social*` 等）的说明见 [../../README.md](../../README.md)「安装与配置」，含义未变。

**平台配置（当前 v4）**：所有「用哪个平台、它怎么连」都收在 `config.json` 的 `platforms` 段里，
旧版顶层键 `platform.*` / `snowluma.*` / `dsh.*` 在首次启动时**一次性迁移并删除**（迁移前备份
`config.json.bak-<YYYYMMDD-HHmm>`，之后不再读旧键）。v2/v3 → v4 只做一件事：把旧的默认运行方案
（`runtime.defaultPlan` / `platforms.users.<id>.defaultPlan`）删掉；默认行为方案这一层已不存在，不再有替代字段。

```jsonc
"platforms": {
  "active": { "user": "qq", "agent": "dsh" },      // 用哪个平台；不可用时启动直接报错并列出已注册 id
  "users":  { "qq":  { "account": "", "enabled": true, "transport": { /* 连接参数 */ }, "options": { /* 行为选项 */ } } },
  "agents": { "dsh": { "endpoint":  { /* 地址与鉴权 */ }, "options": { /* 模型与行为选项 */ } } }
}
```

下文中带 `platforms.users.<id>.` / `platforms.agents.<id>.` 前缀的路径都指这个段；写散在条目里
（不在 `transport`/`options`/`endpoint` 下）的键会被自动归位，不会丢。

## `platforms.agents.<id>` —— 多实例与默认 Agent 平台

Agent 侧可以同时存多条平台的配置：`agents` 里每条都有自己的 `endpoint`（怎么连）与 `options`（模型与行为选项），
`active.agent` 只决定「默认用哪一个」。没被选中的条目照样可读、可写、可探活 —— 切换默认 Agent 平台不需要先把另一条删掉。

| 入口 | 作用 |
| --- | --- |
| 平台 › Agent 侧 › 详情 › 配置 | 表单字段就是 `platforms.agents.<id>` 那一份，保存只写用户给的键（不把 schema 默认值固化成设置） |
| 平台 › Agent 侧 › 详情 › Agent 平台 | 「探活」与「设为默认 Agent 平台」；后者先探活，探不通不落盘 |

- **端点与选项的生效时机不同**：`endpoint.*`（`baseUrl` / `authToken` / `authTokenExplicit` / `authHeader` /
  `authPrefix` / `allowRemote`）决定「下一次连接去哪」，改了要重启桥接；`options.*`（`provider` / `model` /
  `reasoningEffort`）由调用面每次现读，改完即生效。
- **切换默认 Agent 平台只改 `active.agent`**，条目原样保留。运行期的连接层句柄是启动时装配的单例，所以切换后要重启桥接；
  在那之前注册表会给一条 `active_pending_restart`（warn），控制台同时显示「已设为默认，重启后生效」与列表里的「待重启」。
- **默认 Agent 平台没有第二份配置**：控制台「默认 Agent 平台」与 `/api/config/runtime` 的 `runtime.defaultAgent` 读的都是
  `platforms.active.agent`。两处各存一份必然漂移 —— 一个由控制台写、一个由手改 `config.json` 写。

## `platforms.users.<id>` —— 用户侧实例与启用开关

`users` 里每条条目就是一个**实例**：一个平台 + 一个账号。每条实例在启动时各自装配一条入站管线
（校验 → 准入 → 会话映射 → 唤醒），`id` 既是配置键也是实例键，`account` 是这条实例在该平台上的账号。

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 条目级开关。`false` 的实例启动时直接跳过装配（不连接、不收消息），控制台标「已停用」 |
| `account` | `""` | 账号名；空串 = 该平台的默认账号，会话 key 里也就不带 `@` 段 |

- **没有 `defaultBehavior`**：平台行为由 `profiles/platforms/<id>/platform.yml` 的 `behavior` 段与 `style.md` 决定，会话只在档案里写覆盖（`behavior` 对象），没有全局默认方案。旧键写到 `config.json` 里不会被读，写口也会拒绝。
- **`enabled` 不是平台的选项**：它不进 `transport` / `options`，也不在 `configSchema` 里 —— 控制台把它排在
  配置表单首位，保存时与平台字段一起提交；校验只针对平台字段，所以配置本身不合规时也能先把实例停掉。
- **翻开关要重启**：装配只发生在启动期，改 `enabled` 不会断开已经连上的实例，写口固定回 `requiresRestart: true`。
  在那之前注册表里 `enabled` 与 `inboundState` 会不一致 —— 前者是配置面，后者是本进程装配的事实。
- **入站结论按实例记**：`inboundState` 是 `open` / `closed` / `error` / `disabled` / `send-only` / `unregistered`
  之一，`null` 表示本进程还没走到装配那一步。停用是有意关掉的，不产生诊断。
- **出站与开关无关**：能不能发消息由「谁接管了这条平台的传输」决定，注册表的 `outbound` 写明走内置适配器
  （`via: adapter`）还是插件 transport（`via: transport` + `owner`），`none` 表示没人接。

| 入口 | 作用 |
| --- | --- |
| 平台 › 用户侧 › 详情 › 配置 | `PATCH /api/platforms/registry/user/:id/config`：字段由 `configSchema` 生成，外加条目开关 |
| 平台 › 用户侧 › 详情 › 实例 | 「设为默认实例」只改 `active.user`，重启后装配；同一端点上的 `probe` 对用户侧固定 400 —— 没有主动探活，连接结论看 `inboundState` |

`active.user` 只决定「默认用哪一个」：它是出站没有地址上下文时的兜底（`defaultAddress()` 读它），
也是控制台与日志里「哪个账号是主账号」的答案，与 `/api/config/runtime` 的 `runtime.defaultUser` 是同一个值。

本文只列 0.3.0 起新增的配置段、工具开关和状态文件。所有字段都可省略，省略即取下表默认值；**默认值都是安全的**。
修改 `config.json` 后需要重启桥接；修改 `socialV2.tools.*` 还需要重启 DSH（MCP 工具清单在 DSH 启动时读取）。

## `access` —— 控制台与控制中心的访问边界（公网访问）

默认不写这个段时行为与以前完全一致：只监听 `127.0.0.1`，Host/Origin 只认回环。要让内网穿透或反向代理进来，登记域名即可（**只放开 Host/Origin 白名单，鉴权不变**）：

```jsonc
"access": {
  "bind": "127.0.0.1",                       // 穿透客户端与控制台同机时保持默认；只有穿透终点在别的机器才改 0.0.0.0
  "publicHosts": ["nexus.example.com"],      // 逐条写，不接受通配符；映射到非标准端口就写 "example.com:8443"
  "publicScheme": "https",                   // https 时 cookie 带 Secure（改名为 __Host-console_token）、下发 HSTS
  "failedAuthLimit": 10,                     // 连续失败超过该次数返回 429（默认 10）
  "failedAuthWindowSec": 300                 // 计数窗口（默认 300 秒）
}
```

- 判断逻辑唯一真源：`src/http/access.mjs`（`hostAllowed` / `originAllowed` / `addressFor`）。控制台 3111 与控制中心 3099 共用同一组 `publicHosts`。
- 回环不看端口：`127.0.0.1` / `localhost` / `[::1]` 带任何端口都算本机；公网域名必须登记，允许空端口 / 绑定端口 / scheme 默认端口。DNS rebinding 用的攻击者域名仍在 hostname 层被拒绝。
- 「打开控制台」的地址按访问者实际从哪进来算（`addressFor`）：本机进就给本机地址，经公网域名进才给公网地址。没有全局公网地址可配，所以不会出现「本地点进去被送进已失效的隧道」。
- 没有真实来源 IP 可用（穿透后全是 `127.0.0.1`，`X-Forwarded-For` 可伪造），所以限流按全局计数，不按 IP。
- 部署步骤、风险清单与两种典型拓扑见 `docs/_internal/CONSOLE_PUBLIC_ACCESS_PLAN.md`。

## `continuity` —— 人际连续性

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 总开关。关闭后不记录人物、不处理成员事件、不注入【在场人物】 |
| `sharePolicy` | `"identity"` | `none` / `identity` / `shared`，见 [CONTINUITY.md](CONTINUITY.md) §4；非法值按 identity 处理 |
| `injectPeople` | `true` | 是否在二代唤醒提示词里注入【在场人物】 |
| `injectMaxPeople` | `8` | 每次最多注入几个人 |
| `injectMaxChars` | `1500` | 【在场人物】小节的字数上限（成本护栏） |
| `reconcileOnConnect` | `true` | 连上 SnowLuma 后拉成员名单对账（首次部署建档 / 补记漏掉的入退群） |
| `joinEvents.wake` | `true` | 入群事件是否唤醒二代会话 |
| `joinEvents.wakeOn` | `["stranger","knownElsewhere","returning"]` | 哪些入群分类会唤醒 |
| `leaveEvents.wake` | `false` | 退群事件是否唤醒 |
| `dedupeWindowMs` | `600000` | 入/退群事件去重窗口 |
| `pruneListedAfterDays` | `0`（关） | 保留策略：删除这么多天未出现、无记忆、未被管理员设定的 `listed` 记录 |
| `groups.<群号>.label` | `""` | 群标签。在 `identity`/`shared` 策略下，别的群里会显示「也在『标签』见过」；不设则只显示「另外 N 个群」 |
| `groups.<群号>.sharePolicy` | 继承 | 只能比全局更严 |
| `groups.<群号>.recordable` | `true` | `false`：该群不写人物库、不被其它群看见、AI 不能在该群记人 |

> `config.example.json` 里的 `groups` 用的是**示例群号 10001 / 20002**，部署时请删除或改成真实群号。

## `admin` —— owner 私聊管理通道

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 关闭后 owner 私聊不再处理管理命令；特权斜杠命令仍被拦截，不会透传 |
| `showPrivateNotes` | `false` | 管理通道 `/whois` 是否显示私聊来源记忆的原文（默认只显示条数） |
| `approvalArgsMaxChars` | `600` | 审批消息里参数展示的字数上限 |

owner 与管理员名单（`owner` / `admins`）的字段与命令可用范围见 [ADMIN_CHANNEL.md](ADMIN_CHANNEL.md)；管理员条目的 `caps` 决定他能做什么（`approve` / `sessions` / `scheduler` / `memory`），没有「通知」这一维。

## `approvals` —— 审批通知与记录

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `notify` | `true` | 是否推送审批消息；关掉只影响推送，不改变谁能决定 |
| `targets` | `["requester","owner","admins"]` | 通知对象，同时决定谁能在 QQ 里直接批复：`requester` 发起审批的会话、`owner` 所有者私聊、`admins` 具 `approve` 能力位的管理员私聊 |
| `timeoutMin` | `5` | 等待分钟数（下限 1）；工具审批到点自动拒绝，系统请求到点只标「已忽略」 |
| `keepRecords` | `200` | 终态记录保留条数；超出后旧记录从 `state/admin/requests.jsonl` 里滚掉 |

缺省整段即用默认值；控制台「会话与审批」页的「请求设置」读写的就是这一段。

提问超时不在这一段：顶层 `questionTimeoutMs`（毫秒，默认 `300000`），控制台「请求设置 → 提问超时（分钟）」写的就是它。提问与审批共用同一套条目、通知与记录，类型分别是 `question` 与 `agent-operation` / `system-request`。

## `crossGroup` —— 跨群受控查询

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `false` | 总开关 |
| `links` | `[]` | 有向链接：`{ "from": "<群号>", "to": "<群号>", "allow": ["presence", "activity"] }`。模板里的链接是示例 |

## `socialV2.tools` 新增开关（默认都是 `true`）

| 开关 | 工具 | 说明 |
| --- | --- | --- |
| `personProfile` | `get_member` 的 `get_person` / `note_person` | 按用户 id 查看/记录人物（按可见范围过滤；只能写当前会话作用域） |
| `crossGroup` | `admin` 的 `cross_group_query` | 还需要 `crossGroup.enabled` 与链接授权 |
| `schedule` | `qq_schedule_create / list / update / delete` | AI 在管理员私聊里登记定时任务（定时任务的总开关在控制台「定时任务」页面，和这个工具开关是两回事）。见 [SCHEDULER.md](SCHEDULER.md) |
| `webImage`（**默认 `false`**） | `qq_search_images` / `qq_preview_image` / `qq_send_web_image` | 管理员私聊里搜图并发送：只能发搜到且看过的候选，图片由桥接安全下载；搜索词会发给 Bing。必须显式设为 `true`，改后重启 DSH |

## `compact` —— 会话太长时自动压缩

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `mode` | `early` | `early` = 桥接提前压缩；`agent` = 交给 Agent 平台自己压（它按模型窗口的比例触发，窗口大的模型要到很晚才压） |
| `thresholdTokens` | `300000` | 某个二代会话最近一步读的 token 超过它，就在这一轮结束、会话空闲后执行一次 Agent 平台的 `/compact`。默认 30 万，与具体平台无关；平台申报了更早的 `modelCatalog.compact.approxTokens` 时按更早的那个算（填得比它晚没有意义，平台自己会先压） |
| `cooldownMinutes` | `120` | 同一个会话两次自动压缩的最小间隔（失败也算） |

控制台「全局配置 → 行为与模型 → 上下文压缩」可以直接改：选「提前压缩」并填几万 token（5 万起，上限取平台申报点），或选「交给 Agent 平台自己压缩」；留空 = 回到默认的 30 万。卡片里还列出每个会话上一步读了多少。

“平台自己什么时候压”由平台在 `profiles/agent-platforms/<id>/platform.yml` 的 `modelCatalog.compact.approxTokens` 申报；桥接只用它当阈值上限，默认阈值是桥接自己的通用档位，不读平台数字、也不为某个平台特调。

压缩只把较早的历史换成摘要，桥接自己的记忆（群规则、话题、印象）不受影响；压缩后下一次唤醒会重新完整给表情块和角色卡。

## 提示词投递与体量观测（`promptDelivery` / `behaviorPrompt` / `limits.promptBlocks`）

平台话术与行为约束不再每轮全量重发：同会话第一次给全文，之后只给一行引用。
口径与验收指标见 [PROMPT_BUDGET.md](../spec/PROMPT_BUDGET.md)，控制台入口是「注入块」页。

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `promptDelivery.platform` | `"auto"` | `auto` = 每会话只发一次全文，之后给引用；`full` = 每轮全量（不再复用） |
| `promptDelivery.refreshWakes` | `30` | 同一会话满这么多次唤醒后强制重新给一次全文（防止早先那次被对端压缩掉） |
| `promptDelivery.refreshHours` | `12` | 同上，按小时计；两个条件任一满足就重发 |
| `behaviorPrompt.injection` | `"auto"` | 行为提示词的注入方式：`auto` / `full` / `off`（`off` 后完全不出现在提示词里） |
| `limits.promptBlocks.total` | `20000` | 唤醒提示词总量的**告警阈值**（字），不是硬预算：超过只写一条告警日志（同会话每小时最多一条），不裁任何块；`0` = 不告警 |
| `limits.promptBlocks.perBlockDefault` | `0` | 没有单独配上限的内置块的默认字符上限；`0` = 不兜底。单块超出按字符截断；只有总量栅栏（`maxPromptAppendChars`）才会整块跳过 |

- 单块上限也可以按块 id 写在 `promptBlocks.<id>.maxChars`（`null` = 不限）。插件块默认不限，由实现自己决定各段预算。
- `limits.maxPromptAppendChars` 只管插件追加段的总量栅栏（整块跳过），与唤醒提示词无关。
- 两个状态文件：`state/prompt-block-state.json`（会话 + 内容指纹，只存指纹不存正文）、`state/prompt-budget.jsonl`（一行一唤醒的字符数与投递方式，4MB 轮转）。删掉前者等于让所有会话重新收一次全文。

## 定时任务与定时静默

这两项的设置**不在 `config.json` 里**，在桥接控制台改（「定时任务」页面；「运行总览 → 静默开关」），保存在 `state/scheduler.json` 与 `state/silence-schedule.json`，改完立即生效、不用重启。
说明见 [SCHEDULER.md](SCHEDULER.md)、[SILENCE.md](SILENCE.md)。

## 管理员私聊托付群会话（v0.4.2，默认关闭）

每个 QQ 会话（群、私聊）在 DSH 里是独立的 AI 会话，会话令牌只能发到自己的会话。所以你在私聊里说「去 X 群说两句」，
私聊里的 AI 发不出去（以前会回答「令牌不对」）。打开这个工具后，私聊里的 AI 可以把这件事**托付**给 X 群**自己的**会话：
桥接把托付交过去并唤醒它，由群会话看着群里的上下文自己组织语言、用自己的令牌发言。会话之间的隔离不变。

| 配置 | 默认 | 说明 |
| --- | --- | --- |
| `socialV2.tools.ownerRelay` | `false` | 开关，对应工具 `qq_ask_group_session`。必须显式设为 `true`；改动后重启 DSH 才会出现在工具列表里 |
| `socialV2.ownerRelay.maxPerHour` | `10` | 每小时最多托付次数（全部群合计） |
| `socialV2.ownerRelay.maxPerTargetPerHour` | `5` | 同一个群每小时最多托付次数 |
| `socialV2.ownerRelay.maxChars` | `300` | 托付内容最长字数 |
| `socialV2.ownerRelay.ttlMs` | `1800000` | 托付等待群会话处理的最长时间（30 分钟），过期丢弃 |
| `socialV2.ownerRelay.notifyOwner` | `true` | 每次托付后桥接私聊告诉你转交了什么 |

限制：单管道下所有会话都可用；只有你本人私聊（`<平台>:private:<你的 id>`，QQ 即 `qq:private:<号>`）的会话能托付；目标只能是白名单里的群；
目标群开着静默模式时拒绝；托付内容会过敏感信息过滤，只保存在内存里（不落盘）；每次托付或被拒都记入管理审计（`/audit`）。
群会话按群里的情况决定怎么说；明显不合适的托付（比如会泄露私聊内容）它可以不做。

## 管理员私聊跨群查看（默认关闭）

会话之间默认互相隔离：私聊里的 AI 看不到群里的消息，它记下的东西也只存在私聊会话自己的记忆里。打开这个开关后，**只有你本人的私聊**会话多一个工具：

| 工具 | 作用 |
| --- | --- |
| `qq_owner_peek_group` | 只读查看某个白名单群最近的消息（≤50 条）。不会标记那个群的已读，也不能在那个群发言 |

| 配置 | 默认 | 说明 |
| --- | --- | --- |
| `socialV2.tools.ownerGroupAccess` | `false` | 开关。必须显式设为 `true`；改动后重启桥接，并重启 DSH 才会出现在工具列表里 |

不变的边界：在群里说话仍然只能走托付（`qq_ask_group_session`），私聊的令牌依旧不能直接往群里发；长期规则不在核心，改由内置的记忆插件在控制台「记忆」页里按会话维护（见 `MEMORY_SUBSYSTEM.md`）。查看记入管理审计。

## 平台行为 `behavior.sticker.maxBytes` —— 表情单张大小上限（默认 `10485760`，即 10MB）

AI **收藏**群友的表情、**发送**收藏表情时，桥接会先自己下载并校验图片（DNS 固定、逐跳校验、限制大小），再以 base64 交给网关；超过这个上限就拒绝。

- 写在 `profiles/platforms/<平台>/platform.yml` 的 `behavior.sticker.maxBytes`，也可以由单个会话覆盖；取值范围 256KB ～ 40MB，超出按边界钳制。上界是给传输留的余量：base64 会膨胀约 1/3，40MB 编码后约 54MB，仍在接口平台单条消息 64MB 的上限内。
- **不影响媒体管线**：把聊天图片 / 表情图交给模型看（含 `qq_get_sticker_image`）用的是另一组配置 `media.defaults.budget`（单条字节上限默认 8MB、像素上限默认 4MP、单条消息最多 3 项），可在「全局配置 → 扩展功能 → 媒体处理」里改。
- 直连 SnowLuma（不经接口平台）时，SnowLuma 自身对单条消息的大小限制没有实测过；遇到发送失败可以先调小这个值。

## `platforms.users.<平台>.transport.stickerTempDir` —— NapCat 收藏表情用的临时目录（默认留空）

只在网关是 NapCat 时用到：NapCat 的 `add_custom_face` 只接受本地文件路径，桥接会把已校验的表情字节写成一个随机名、权限 0600 的临时文件交给它，调用结束立即删除。
留空时：macOS 用 QQ 沙盒容器里的 `~/Library/Containers/com.tencent.qq/Data/tmp`（App Store 版 QQ 读不到系统临时目录），其它系统用系统临时目录。SnowLuma 不用这个目录。

## `media` —— 图片 / 语音 / 视频怎么送进模型

媒体管线的策略、预算、缓存与组件参数。控制台「全局配置 › 扩展功能 › 媒体处理」改的就是这一段。

```jsonc
{
  "media": {
    "defaults": { "strategy": "auto", "budget": { "maxItems": 3, "maxBytes": 8000000, "maxPixels": 4000000 } },
    "kinds": { "image": { "strategy": "auto" }, "video": { "strategy": "hint", "maxFrames": 6 }, "file": { "strategy": "path" } },
    "transformers": {},
    "resolvers": { "qq": { "timeoutMs": 15000, "maxBytes": 8000000 } },
    "cache": { "days": 3 }
  }
}
```

- `defaults.strategy`：没有单独指定的模态走这一条。可选 `auto` / `direct` / `transcribe` / `extract` / `textify` / `list` / `address` / `hint`：`direct` 要有模型真能收的投递组件，`transcribe`（语音转写）、`extract`（视频抽帧）要有可用处理器，`textify`（按文本读）与 `list`（只列条目）不需要外部工具，`address` 只给路径或链接让模型自己取。没注册过的策略在保存时就被拒绝，不会留成永远不生效的死配置。
- `defaults.budget`：`maxItems` 0～20 项、`maxBytes` 64KB～64MB、`maxPixels` 1 万～2 亿像素。超出的媒体不进模型，改成带原因的占位文字。
- `kinds.<模态>`：按模态覆盖策略。模态是开放词表（内置 image/sticker/face/video/audio/file/card），插件新增的模态不认识也照收，落回 `defaults`。
- `transformers` / `resolvers`：按 id 放组件参数。id 必须是真的注册过，否则保存时拒绝。
- **语音转写**：内置 `whisper` 组件在 `transformers.whisper.endpoint` 非空时立即可用（OpenAI 兼容的 `/audio/transcriptions`，`multipart/form-data`，回 `{ "text": "..." }`）；端点留空时 `transcribe` 策略不可选，语音落回提示。转写结果是 `[语音 1：<文本>]`，失败是 `[语音 1：<原因>]`。
- `storage.days` / `storage.maxBytes`：工件库保留天数（1～30，默认 3）与总量上限（默认 512MB）。工件按内容寻址存在 `state/media/`，同一份内容只占一份空间；超期或超量按最旧优先淘汰，每小时跑一次，启动与保存配置时也各跑一次。

## `forward` —— 合并转发一次读多少

模型用 `read_messages（op=get_forward_msg）` 打开一条合并转发时，桥接按这四个数展开，**整棵树共享一份字符预算**：

```jsonc
{
  "forward": { "maxDepth": 2, "maxMessages": 10, "maxCharsPerMessage": 500, "totalChars": 6000 }
}
```

| 键 | 默认 | 范围 | 含义 |
| --- | --- | --- | --- |
| `maxDepth` | 2 | 1–3 | 含主层最多展开几层；到顶只留转发 id，模型可以再查一次 |
| `maxMessages` | 10 | 1–20 | 每层最多返回几条 |
| `maxCharsPerMessage` | 500 | 20～2000 | 每条正文最多多少字 |
| `totalChars` | 6000 | 500～40000 | 整棵树共享的正文字符预算，用完就不再往下展开 |

取不到的层（还在加载、超时、预算用尽、同一个转发被引用两次）会在该节点写明原因，不会让整条转发打不开。

## `limits.messageDetailChars` —— 消息详情能看多长

`read_messages（op=get_message_detail）` 返回的正文上限，默认 `1200` 字（200～8000）。引用预览另有一套更小的上限（200 字），两者互不影响；正文被截断时响应里带 `textTruncated: true`。

## `platforms.agents.<id>.options`：`provider` / `model` / `reasoningEffort` —— 模型选择

推荐在桥接控制台的 Agent 平台 › DSH 详情的「模型与思考强度」里选：提供方、模型、思考强度三个控件联动，选项来自该平台声明的模型目录
（`modelCatalog` 声明 + 实时目录，见 `GET /api/platforms/registry/agent/<id>/models`），保存后对已有会话的下一条消息生效，不用重启桥接。手改 `config.json` 也可以，重启桥接后生效。

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `options.provider` | `deepseek-official` | 提供方。DSH 桌面版 0.2.1 起 DeepSeek 自家的提供方叫 `deepseek-account`。其它提供方是第三方：QQ 里的聊天内容会发给它们，控制台会提示隐私并在保存前再确认一次 |
| `options.model` | `deepseek-flash` | 模型 id（DeepSeek-V4.1-Flash） |
| `options.reasoningEffort` | `max` | 思考档位：`off` / `minimal` / `low` / `medium` / `high` / `xhigh` / `max`，具体模型支持哪些以 DSH 目录为准；留空 = 用模型默认。`off` 是关闭思考，回复更快但工具调用和人格一致性可能变差。模型没有思考档位时自动不带这个参数 |

- 控制台保存时由服务端按目录硬校验：提供方 / 模型不在目录里、档位不在该模型的列表里都会拒绝；目录读不到时**不保存**（返回 503），聊天照常按原配置进行。
- 价目是三层的（内置官方价 → 平台声明的 `modelCatalog.models[].pricing` → 本机覆盖 `state/pricing/<agent>.yml`），且只为**全局默认模型**匹配；改单价在「全局配置 › 行为与模型 › 价目表」的最后一张卡，高峰时段 / 星期 / 倍数按行走「操作 › 编辑高峰」的弹窗改，写进本机覆盖层（只盖写了的组，没写的组回落声明面）。三层都没价的模型不报价：账本只计 token、金额显示 `—`，不做兜底估算；补上单价后历史金额立即重算（不迁移账本）。
- 只有控制台能改模型：AI 的令牌调不了这些接口，QQ 私聊管理通道也没有改模型的命令。
- 和思考强度一样，切换会同时写入 DSH 的全局默认（`~/.dsh/settings.yaml` 的 `agent-default-model`），Web GUI 里新建会话的默认模型也会跟着变。

## `platforms.agents.<id>.endpoint.baseUrl` —— DSH 地址（默认留空 = 自动识别）

留空时按顺序识别：桌面版固定端口 19387 / 命令行版 3080 → 都连不上时查 DSH 桌面版进程正在监听的回环端口（DSH 桌面版 0.2.1 起每次启动换随机端口），
并用未登录请求的 401 提示文字确认确实是 DSH。DSH 不可用期间桥接每 10 秒重新识别一次，DSH 重启换端口后会自动跟上。
显式填写时一律照用、不做发现（DSH 跑在别处或别的端口时才需要填）。

## `platforms.users.<id>.transport.viaPlatform` —— 经接口平台连接（默认 `false`）

为 `true` 时，同段的 `wsUrl` / `httpUrl` / `accessToken` 指向接口平台（与桥接平行的 `interface-platform/`）的 OneBot 兼容入口，令牌是平台的数据令牌：

- token 自愈不再扫描 SnowLuma 目录（`homeDir` / `launcherPath` / `SNOWLUMA_HOME` 一律忽略），也不跟随发现到的端点 —— 否则会拿到 SnowLuma 的真实地址、绕过平台直连；
- 等同于强制 `followDiscoveredEndpoint: false`。

一般不用手改：在控制中心「接口平台 → 设置」点「接入桥接」，会写好这几个字段并把原值备份到 `state/platform-link-backup.json`，「恢复直连」可还原。「接入桥接」时数据令牌和地址由平台经管理接口交给控制中心，控制中心不读平台的文件，所以平台必须正在运行。详见同级目录的 `interface-platform/README.md`。

## `platforms.users.<id>.options.backfill` —— 断线期间错过的消息，恢复后补收

电脑睡眠（比如 Mac 合盖）、NapCat 重启、桥接停过的时候，这段时间群里和私聊的消息不会作为事件推给桥接，AI 也就不知道有人 @ 过它。
桥接发现两次事件包隔得太久，就在连接恢复后用 `get_group_msg_history` / `get_friend_msg_history` 把这段时间的消息补收进未读。

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 总开关 |
| `gapMs` | `120000` | 两次事件包隔了这么久就认为断过（心跳 30 秒一次；范围 1～60 分钟） |
| `settleMs` | `10000` | 恢复后等多久再补收 |
| `maxAgeMinutes` | `360` | 比这更早的消息只记下，不唤醒 AI |
| `maxPerConversation` | `50` | 每个会话最多补几条 |
| `lookbackMs` | `60000` | 从断线前最后一个事件包再往前多看一点，防止边界上的消息漏掉（重复的按消息 ID 去掉） |

- 补收对所有会话生效（单管道，没有模式开关）。
- 补收的消息带 `backfill: true` 和原始发送时间；有 @ / 私聊等直接找 AI 的，照常排唤醒，唤醒提示最前面会说明这是补收的。
- **补收的消息不执行任何命令、审批、角色切换**；管理员私聊里补收到的命令只私聊提醒你「没有执行，需要的话重发」。
- 补不回来的：拍一拍、入群等通知事件；断线期间被撤回的消息。

## `plugins.market` —— 插件市场的索引源与工具开关

```json
{
  "plugins": {
    "market": {
      "indexes": [
        {
          "url": "https://raw.githubusercontent.com/XingXuan-Sivan/qq-bridge-nexus/dev/market/index.json",
          "title": "QQ Bridge 插件市场"
        }
      ],
      "tools": { "search": true, "install": false }
    }
  }
}
```

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `indexes` | 一条默认源 | 索引源清单，最多 8 条，**第一个是默认源**。`url` 只接受 `https:`；本机调试可写 `http://127.0.0.1:端口/...`。写空数组表示不配任何源，市场页显示「没有配置索引源」，不报错 |
| `indexes[].title` | 索引自己的 `title` | 下拉里显示的名字；省略时用索引里的 `title`，再省略用主机名 |
| `tools.search` | `true` | 是否把 `plugin_market`（列源 / 搜索 / 看详情）暴露给 AI |
| `tools.install` | `false` | 是否把 `plugin_install`（安装 / 卸载）暴露给 AI。默认关闭：安装会往磁盘写代码 |

- 索引格式见 [PLUGIN_MARKET.md](../spec/PLUGIN_MARKET.md) §2——任何按它写的 HTTPS JSON 都是一个可用的源，不限于本仓库。
- 分类不是配置项：条目里的 `category` 是自由文本，控制台按当前源里真实出现过的值生成筛选器，一个都没有就不显示这个下拉，也不会因此报错。
- 索引缓存在 `state/plugins/market/<sha1(url)>.json`，内存 10 分钟；网络失败时回落磁盘缓存，页面标注「索引可能过期」。
- 改了 `indexes` 下一次打开市场标签即生效，不需要重启。

## 工作区（`state/workspaces.json`）

会话的工作目录由**工作区**登记表决定，不在 `config.json` 里：

```json
{
  "version": 1,
  "default": "main",
  "items": [
    { "id": "main", "title": "QQ 聊天", "kind": "shared" },
    { "id": "repo", "title": "项目仓库", "kind": "project", "root": "C:\\...\\qq-bridge-nexus" }
  ]
}
```

| 字段 | 说明 |
| --- | --- |
| `kind: shared` | 根由桥接分配在 `<repo>/workspaces/<id>`，不写 `root` |
| `kind: project` / `custom` | `root` 必须是已存在的绝对路径；`project` 只是给「本机仓库」一个名字 |
| `default` | 没单独绑定的会话跟随它；控制台「设为默认」改这里 |

- 会话档案里的 `workspace.id` 是显式绑定，`null` 表示跟随默认（`src/session/directory.mjs`）。
- 控制台「会话与审批 → 工作区」登记/改名/设默认/删除；同页「会话映射 → 详情」给单个会话改绑。改绑会**退役旧执行体会话**，下一条消息在新目录重建。
- 删除工作区只删登记、不删目录；还有会话显式绑定时返回 409 并列出会话。桥接内部会话（插件 Agent 会话、表情整理）用隐藏工作区，不出现在下拉里。
- 想换默认目录：先把新目录登记为工作区并设为默认，再把需要换的会话逐个改绑（或等它们在下一条消息重建）。不要手工改正在使用的会话的 `binding`。


| 文件 | 内容 |
| --- | --- |
| `state/workspaces.json` | 工作区登记表（默认项与三类工作区），见上一节 |
| `state/social/people.json`（+ `backups/`） | 人物库 |
| `state/admin/audit.jsonl`（滚动 `.1`~`.5`） | 管理审计（哈希链） |
| `state/admin/approval-seq.json` | 审批编号游标（编号跨重启不复用） |
| `state/admin/requests.jsonl` | 请求（审批 / 提问）终态记录：编号、会话、类型、标题、详情、结论、应答者、时间；挂起项不落盘 |
| `state/scheduler.json` |定时任务：总开关、默认时区、安全限制、任务列表、执行记录；0600 |
| `state/silence-schedule.json` |定时静默：时间段、时区、静默期间的行为选项；0600 |
| `state/sticker-describe-session.json` | 一键补表情说明用的专用会话 ID 与 preset；删掉会在下次使用时重建 |
| `state/prompt-block-state.json` |各会话上次完整拿到的表情块 / 平台话术 / 行为提示词指纹（只存指纹，不存正文）；删掉只会让下一次唤醒重新完整给 |
| `state/prompt-budget.jsonl` | 唤醒提示词体量台账：一行一唤醒，记各段字符数与投递方式（`full` / `ref` / `omit`），4MB 轮转；控制台「注入块」页的统计行从这里读，可以随时删 |
| `state/role-backups/` |「恢复默认人格」时，改过的那份角色卡先备份到这里（每个人格最多 10 份，0600）；可以随时删 |
| `state/upstream-seen.json` |最后一次收到 QQ 事件包的时间（每分钟最多写一次），桥接停过之后用来发现断档、补收错过的消息；可以随时删 |
| `state/current-role.json` | 当前人格与手动静默：`{ role, mode }`；可选的 `byKey` 按会话单独设置人格卡，值为人格名、外部引用 `provider:id`（如 `soulkit:saren`）或 `null`（这个会话不挂卡），不在里面的会话用全局 `role`。读的时候人格值与会话 key 都重新校验（本地名与 `provider:id` 走 `safeRoleValue`）；建议在控制台「人格与角色 → 按会话设置人格」或 QQ 里 `/role` 改 |
| `state/role-seen.json` |每个会话读到的角色卡版本（只存会话 ID 与指纹，不存内容）；删掉只会让各会话下一次唤醒再收到一次当前角色卡；**重置会话（`/reset`、`/new` 或控制台按钮）与自动压缩都会忘掉该记录**，所以重置之后的下一次唤醒会重新注入一次整张卡，而不是让新上下文裸奔；0600 |
| `state/persona-cache/<provider>/<id>.json` | 外部人格 provider 的卡片正文缓存（本地卡不建此文件）；provider 离线时沿用旧缓存，新版正文在下一次刷新时覆盖；可随时删，代价是离线期间可能取不到卡 |
