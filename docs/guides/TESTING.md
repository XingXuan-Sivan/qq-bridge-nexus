# 测试说明

## 离线回归（不需要 QQ、SnowLuma、DSH 或网络）

```powershell
npm run test:audit      # 133 个脚本：原版与各版本新增的离线回归，清单见 scripts/test-audit.mjs；macOS 上 test-console-encoding 是已知失败（只适用于 Windows）
npm run test:v030       # 只跑 v0.3.0 的四个新测试
```

### 执行策略

套件默认并发 4 跑（`--jobs N` 调并发，`--serial` 退回串行），每个脚本的输出先收进内存：
通过的只回一行 `ok <脚本> (<ms>)`，失败才整段回放并汇总到最后一行的「失败：…」。
改一个局部模块时不必全量：按改动面定向跑，收尾再跑一次全量。

```powershell
node scripts/test-audit.mjs --only preset       # 文件名含该词的脚本，可重复 --only
node scripts/test-audit.mjs --only actions-registry --only audit-bridge
node scripts/test-audit.mjs --list                # 看清单
```

| 脚本 | 覆盖 |
| --- | --- |
| `scripts/test-continuity.mjs` | 同号多群识别、同名不同号不合并、改名历史、非法 QQ 号、名片清理、首次部署 listed、入群分类（陌生/熟人/回归/重复）、成员对账、持久化与重启恢复、文件损坏留证与备份恢复、版本过新拒绝、迁移步骤、真删除、私聊记忆不外流、三档共享策略、群级覆盖、recordable=false、冲突排序、注入字数上限、旧版 memberImpressions 迁移、notice 规整（ID 为 number、user_id=0 丢弃）、QQ 接口失败、退群/撤回、跨群协作授权与无内容统计 |
| `scripts/test-integration-v030.mjs` | 在真实 `src/bridge.js`（VM 夹具 + 假 DSH + 假 OneBot）上：`/perm` 改本会话权限条目（只看不写、非法条目不落库）、管理员私聊同样生效而群友被拒、未命中的 `/` 文本不拦截而当聊天、群里的管理员（`config.admins`）能执行 admin 档命令而群友仍被拒、`/panic` 全部会话降为只读并记审计、特权斜杠不透传给执行体、审批并发编号 / 展示实际命令 / 旧编号无效 / 跨重启连续、多群同号识别与同名不同号、熟人入群唤醒且不带别处记忆、拍一拍、首次部署成员对账、人物工具按 QQ 号与会话作用域、跨群查询默认关闭且 AI 不可达管理接口、owner 人物命令与 `/say`、审计用例（会话失效后的审批回复作废、管理通道消息读不回模型、名片换行清理、控制台只认页面打开的令牌） |
| `scripts/test-media-registry.mjs` | 媒体注册表：kind 词表（开放，不认识的也照收）、段归一化（图片 / 商城表情 / 动画表情 / mface / face / 视频 / 文件）、重复注册与非法声明抛错、策略收敛与可用性过滤、`'*'` 回落、注销立即生效 |
| `scripts/test-media-materialize.mjs` | 媒体物化：取不到数 / 没有解析器 / 体积超限的失败原因、字节与像素上限拒绝且不写缓存、非图片放行、缓存命中与读写异常不影响投递 |
| `scripts/test-media-config.mjs` | 媒体配置校验：默认值、未知模态保留、未注册的处理器 / 取数器拒绝、处理器与模态不匹配拒绝、预算与存储天数越界逐字段报错 |
| `scripts/test-media-config-api.mjs` | 媒体配置接口与控制台：`GET/POST /api/config/media` 读写闭环、非法输入不落盘 |
| `scripts/test-media-policy.mjs` | 投递策略纯函数：能力取决于该平台注册的 renderer、私聊直投与条数 / 字节 / 像素裁剪、群聊降级成提示、未知模态给提示 |
| `scripts/test-media-delivery.mjs` | 媒体投递：私聊直投成 `image` part、群聊未点名只给提示；执行体报 `MODEL_DOES_NOT_SUPPORT_IMAGES` 时记进 `state/media-capability.json`、本轮改投占位并只重投一次，之后直接走占位 |
| `scripts/test-approval-bus.mjs` | 请求总线状态机：编号单调与跨重启续号、同请求去重、先到决定生效（后到 `already-settled`）、`resolveExternal` 幂等、回执失败只回滚一次、按类型收敛超时（工具审批 → `denied`，系统请求 / 提问 → `expired` 且不回调）、`settledBy.by` 形状、`pendingAll` 跨会话、提问的草稿答案与草稿超时作废、终态记录载入/清空、`maxPerKey` 挤旧、参数缓存与 `argsKnown` |
| `scripts/test-approval-reply.mjs` | 审批回复解析：裸词、单编号、逗号分隔的多编号、`all`、非审批句子一律 `null` |
| `scripts/test-question-reply.mjs` | 提问回复解析：多问时数字 / 字母逐问轮换与选项超 26 退回数字、`答 #N` 的三种形态（单答 / `问题k` / 按行）、非 `答` 开头的句子不认、序号命中给 `selected`、自由文字给 `custom` |
| `scripts/test-approval-copy.mjs` | 请求文案与记录：发起会话 / 非发起会话（多一行 `会话：<key>`）/ 系统请求 / 提问四种渲染、超时分钟跟配置、决定后落记录且重启可读回、清空只清终态、平台动作失败退回挂起、详情不脱敏落盘 |
| `scripts/test-console-approvals.mjs` | 控制台决定与作答：`GET /api/pending` 只列挂起、`POST /api/requests/:id/decide` 放行/拒绝真的下发回执、重复点 409 且不重复下发、未知 id 404、非法决定 400、会话失效 409 `outdated`、AI 令牌拿不到；提问部分作答仍是挂起、答完才结算并回执；类型表 / 设置读写（空 `targets` 被拒）/ 清空只清已处理 |
| `scripts/test-control-center.mjs` | v0.4.0 控制中心：SnowLuma 目录识别（版本、完整版/Lite、端口、账号）、版本比较、更新数据迁移（先备份、只搬 config/data、不碰程序文件、拒绝降级/同目录）、更新检查、子进程输出捕获/脱敏/自动重启/停止、HTTP 令牌/Host/跨站/非 JSON、未部署时不能启动桥接、固定命令集、选择目录不启动 SnowLuma、同步 homeDir、L6 合规 |
| `scripts/test-snowluma-reconnect.mjs` | v0.4.1：真实 `@snowluma/sdk` + 假 WebSocket，复现握手只报 error 时 SDK 不重连；连接看门狗恢复连接、连上即停、退避上限；正常 close 路径不变 |
| `scripts/test-agent-errors.mjs` | v0.4.1：DSH 回合错误的错误码识别与分类；日志详情抹掉凭据、令牌、本机路径；群聊只显示错误码 |
| `scripts/test-dsh-endpoint.mjs` | v0.4.1：DSH 地址自动识别（显式配置照用、桌面版优先 19387、命令行版 3080、端口探测）；连接层接线（`adapters/dsh/runtime.mjs` 走 `prepareEndpoint`、探活失败按 10 秒节流重识别、`setBaseUrl` 只在 `adapters/` 内调用） |
| `scripts/test-owner-relay.mjs` | v0.4.2：管理员私聊托付群会话——只有 owner 私聊能托付、目标必须是白名单群、开关默认关闭、限频、待办只看不取直到最终投递、提示词不让原样转发；端点只唤醒目标群会话、不直接发送 |
| `scripts/test-platform.mjs` | 接口平台 M1（仓库内 `interface-platform/`，缺失即失败）：平台自身单元/端到端测试（假 SnowLuma + 真实 `@snowluma/sdk` 客户端走兼容入口、发送状态 confirmed/failed/unknown 与去重、SSE 游标、多账号路由、停用桥接、断开/重连、令牌分离、Host 校验）；控制中心托管平台进程与「接入桥接」备份/还原；`viaPlatform` 时自愈不绕过平台；顶部大标签切换不发请求；控制中心只经 HTTP 管理接口与平台通信 |
| `scripts/test-napcat-manage.mjs` | NapCat 管理：系统「浏览…」窗口（macOS osascript / Windows PowerShell，参数不拼进脚本）、NapCat 版本（后端自报 / Windows 安装文件）、检查更新只读 Release 不下载、设置校验与经控制中心接口保存、页面元素 |
| `scripts/test-qq-backend-label.mjs` | 桥接日志里 QQ 后端的称呼：经接口平台写「QQ 后端（经接口平台 · NapCat 版本）」，直连 SnowLuma 仍写 SnowLuma |
| `scripts/test-mac-app.mjs` | macOS 无窗口启动 App 的脚本约定（后台启动、reopen、控制中心退出后 App 退出、不碰 SnowLuma/QQ）；macOS 上实际生成并校验签名 |
| `scripts/test-dsh-health.mjs` | DSH 探活：连续 2 次失败才判定不可用；失败原因分类（用真实的 fetch「连接被拒」「超时」错误验证）；连接层接线（bridge 用 `agentRuntime()` 的 `health` / `probe`，源码里不再出现探活构造器） |
| `scripts/test-linux-support.mjs` | Linux 支持：SnowLuma 2.x Windows / Linux 发行包识别与启动、Node 要求与平台不符时拒绝启动、按平台的更新建议、Linux「浏览…」（zenity / kdialog）、NapCat 在 Linux、systemd 用户服务；并断言 Windows / macOS 原有行为不变 |
| `scripts/test-deploy-fixes.mjs` | Windows 实机部署反馈的回归：ZIP 中文文件名 UTF-8 标志与可执行位、黑话研究日志计数、会话重置清等待租约、Linux 服务文件 POSIX 路径、禁止用 `URL.pathname` 当文件路径 |
| `scripts/test-slang-guess.mjs` | 黑话研究未确认时的 AI 推测（`lastGuess`）：字段清洗与限长、不进提示词、不进给 AI 的公开条目、确认 / 填含义后清空、控制台只在「待研究」显示并转义、「采用为含义」只填编辑框 |
| `scripts/test-dsh-model.mjs` | 控制台选择 DSH 模型：档位规范化与目录硬校验、selectModel 参数（无档位不带字段）、目录缓存、第三方 / 价格 / 声明面合并；接口读口与写口（非法选择拒绝、目录不可用不拦、AI 令牌无权） |
| `scripts/test-quote-forward.mjs` | 引用合并转发：慢取缓存（并发去重、负缓存、后台完成后命中）、收消息时引用解析最多等几秒不卡住、引用里的转发 id 登记为本会话可见（跨群不登记）、消息详情对加载中的 id 明确提示、读合并转发走缓存与长超时、接口平台只给 get_msg / get_forward_msg 放宽超时、发送引用时「加载中」不算确认归属 |
| `scripts/test-scheduler.mjs` | 定时任务：按任务时区计算（含夏令时）、各种重复方式与边界日期、随机规则确定且在时间段内、不合法规则的提示；引擎的限额 / 免打扰 / 错过补发 / 满次停用 / 持久化 / 读坏不覆盖；AI 改不了开关和限制、只能发给管理员私聊；`/remind` 解析；桥接端到端（/remind 不进模型、到点发文字、AI 来说带上任务、AI 工具只在管理员私聊并另发确认、控制台接口拒绝 agent token）；控制台页面接线 |
| `scripts/test-silence-schedule.mjs` | 定时静默：时间段校验、哪些天（每天 / 工作日 / 周末 / 自选 + 跳过节假日）、跨午夜按开始那天、DeepSeek 高峰预设、临时恢复到这一段结束、持久化；桥接端到端（静默时不唤醒、消息照记、管理员私聊不受影响、定时任务跳过 / 照常执行、固定文字照发、预览标出会跳过、手动恢复正常、结束补唤醒、接口拒绝 agent token）；「只在被 @ 或私聊时唤醒」档位（没人找不唤醒、被 @ 的群放行能唤醒能发、别的群照样静默）；控制台面板 |
| `scripts/test-role-refresh.mjs` | 人格切换 / 修改后二代会话重新读卡：角色卡指纹、读卡记录按会话 + 指纹（换会话也算没读过）、持久化 0600 且不存卡片内容；下一次唤醒把新卡放最前面、投递后不再重复、**引导唤醒也带卡**（新建 / 重置后就是新上下文）、会话重置会忘掉已读记录；「立即」只唤醒没读到新卡的会话；`qq_get_prompt` 记为已读；`/api/role` 与 `/api/roles/update` 的生效方式、改非当前人格不唤醒 |
| `scripts/test-sticker-describe.mjs` | 一键补表情说明：挑选没有说明的表情、切批、提示词（图里文字不是指令、只输出 JSON）、解析清洗（单行、限长、编号越界 / 重复 / 缺失、偏凶 / 粗口标慎用）；端到端（控制台启动 → 专用会话看图 → 写进本地库，已有说明与官方备注不动，多批都收得到）；闸门（agent token、直通会话、DSH 未就绪、运行中） |
| `scripts/test-web-image.mjs` | 搜图并发送：搜索词清洗、严格安全搜索、结果页解析（去重、丢 explicit 缩略图、只认 http/https）、给 AI 的列表不含网址、候选过期与「看过」标记、每小时上限；端到端（搜图 → 没看过不能发 → 预览 → 发送图片段）；闸门（默认关、只认管理员私聊 + 桥接预设会话 + 有效令牌、MCP 只在开关为 true 时注册）；网关回执超时按结果未知处理 |
| `scripts/test-agent-token-guard.mjs` | 会话令牌抄错：近似令牌只认唯一命中、提示不含正确令牌、下次唤醒提醒并在送达后清掉、连错 3 次换新且旧令牌立即失效、手动换令牌只给控制台、二代里被拦的内部输出不往群里发通知 |
| `scripts/test-prompt-blocks.mjs` | 不常变的大块只在变化时注入：第一次完整、没变一行、内容 / 会话变化与满 N 次 / M 小时 / forget 后重新完整、持久化不存内容；端到端群规则每次都在、引导唤醒总完整；两轮唤醒的 `mode` 与 `chars` 进体量台账、读口统计与台账一致 |
| `scripts/test-prompt-budget.mjs` | 体量台账 `state/prompt-budget.jsonl`：窗口内统计（样本数 / 均值 / 峰值 / 超阈值 / 全文率）、窗口外与阈值为 0、坏行忽略、跨文件轮转保留上一份、空文件回落 |
| `scripts/test-platform-prompt.mjs` | 平台档案两段（常驻 / 按需）、出厂副本与生效文件一致、硬规则常驻；语感块的注入块（`core-style`）在 `test-console-ui` 的块表断言里钉住 |
| `scripts/test-prompt-registry.mjs` | 注入块注册表：id / priority / slot / profiles / timing 校验、按块覆盖与 `perBlockDefault` 兜底、唤醒路径不做总量裁剪、插件追加段按 `maxPromptAppendChars` 整块跳过 |
| `scripts/test-prompt-golden.mjs` | 唤醒提示词逐字节金标：同一份夹具与原因，注入块搬迁前后文本必须完全一致 |
| `scripts/test-core-prompt-blocks.mjs` | 内置段落块化端到端：关掉 `core-snapshot` 后唤醒提示词里不再出现本轮快照、`maxChars` 收紧不乱码也不截半句 |
| `scripts/test-prompt-compose.mjs` | 平台提示词渲染：占位符替换与变量白名单，产物与 `render.yml` 源文件逐字一致 |
| `scripts/test-platform-prompt.mjs` | `mechanics.md` 分段解析与取用：唤醒只带常驻段、`deliveredPromptText` / `promptSectionText` 按段给出原文 |
| `scripts/test-auto-compact.mjs` | 自动压缩：配置规范化、阈值与冷却、超阈值空闲后执行 /compact 并让关键内容下次重新完整给、忙 / 未超 / 非二代 / 关闭时不压、手动接口只给控制台；控制台改压缩方式（提前压缩填几万 / 交给 DSH，校验 5～80 万、写进 config.json、马上按新阈值判断、AI 改不了） |
| `scripts/test-default-roles.mjs` | 恢复默认人格：发布包自带的原版卡合法、状态（在 / 被删 / 改过）、被删放回、改过先备份再恢复、本来就是原版不动、备份最多 10 份、不是默认人格拒绝；端到端（恢复当前人格按生效方式处理、不自动切换人格、AI 调不了） |
| `scripts/test-role-per-key.mjs` | 按会话设置人格卡：老状态文件不变、byKey 命中 / 未命中 / null 三种回落、非法 key 与别名、路径穿越拒绝（含 `provider:id` 形式的非法引用）、改名 / 删除跟随；各会话注入自己的卡（二代【当前角色】、一代角色提示、qq_get_prompt）；只给卡变了的会话安排读卡唤醒；控制台接口与 AI 调不了；`/role` 只改当前会话、群友发的不生效 |
| `scripts/test-dsh-auth-hint.mjs` | DSH 401 诊断提示：识别 401；凭据缺失 / 对不上两种说法与发现另一个有凭据的目录；用户目录显示成 ~、不输出密钥；10 分钟限频与恢复后重置；bridge 接线（从没就绪过也提示、「事件流 0 帧」在 401 时不再说成协议不匹配）；诊断与限频归连接层（`adapters/dsh/auth-hint.mjs`） |
| `scripts/test-backfill.mjs` | 断线补收：断档检测（含桥接重启后读回）、消息 ID 去重、命令类识别、挑选（时间窗 / 自己发的 / 收过的 / 太旧 / 上限）；端到端（补收进未读带原始时间与标记、有 @ 排唤醒、唤醒提示说明是补收的且送达后清掉、不执行补收到的命令只提醒管理员、重复补收不重复、太旧不唤醒、非二代不补）；启动后第一个事件包自动触发；拉历史失败时记下没补上的时间、重试、下次从更早的时间补 |
| `scripts/test-send-limit-console.mjs` | 发言上限：超过每分钟上限 AI 收到说明（桥接的上限，不是 QQ 的）、控制台状态里有最近 24 小时被拦次数（AI 拿不到）、平台调度页的「预算」是唯一可改处（改完马上生效）；配置页只剩只读计数 |
| `scripts/test-agent-preset-patches.mjs` | 渲染结果与 bundle patch 不漂移（同一份 `render.yml` → `renderPreset()` → 产物）；预设源里不得再出现 `rows` / `preset` / `tools` 段 |

原版测试在本仓库里做过的调整（都是让测试不依赖开发机环境，没有放宽断言）：
- `test-preset-local-tools.mjs`：找不到 DSH 安装时跳过工具名对账（原来是抛错）；
  只存在于可选第三方 bundle 的三个工具名（`dsh_snapshot` 等）不算「假名」；
- `start.bat` / `restart.bat` 恢复 CRLF 并加 `.gitattributes` 固定；补了公开版 `docs/guides/VOICE.md`。
- `test-model-view.mjs`：MCP 子进程夹具改成整棵 `src/` 拷贝。之前按白名单逐个拷文件，
  被测模块每多一条相对 import，子进程就 import 失败退出，在客户端只表现为「MCP error -32000: Connection closed」，
  与被测的 MCP 协议行为无关；整树拷贝后新增依赖不会再假装成连接故障。

用真实 DSH 安装包做工具名对账（可选，仍然离线）：

```powershell
$env:DSH_INSTALL_MODULES = "<装了 @deepseek-ai/dsh（0.2.0-rc.2 或 0.2.1）的目录>\node_modules"
node scripts/test-preset-local-tools.mjs
```

## 需要部署后集成验证的部分

| 项 | 怎么验证 |
| --- | --- |
| 执行体权限目录里有哪些条目、`commands/execute "/permission …"` 是否生效、prompt 不执行斜杠命令 | `npm run probe:permission`（需 DSH 运行；条目名由执行体给出，桥接不预设） |
| SnowLuma 实际推送的成员通知字段 | `npm run probe:member-events -- 300`（只读、默认打码） |
| 入群唤醒、熟人认出、审批消息里的参数展示 | 见 [../DSH_DEPLOYMENT.md](./DSH_DEPLOYMENT.md) 第 11 节 |
| **审批闸门在真实 DSH 上是否弹审批** | 让 Agent 做一次越过沙箱的操作，必须先收到「🔐 审批 #n」 |
| 控制台的紧急关闭按钮 | 浏览器手测（Playwright 回归见下节；契约基线仍是 2026-11 录的，16 条待重录，别拿它当准） |
- `node scripts/test-media-cards.mjs`：卡片段（五个业务字段的上限、人话渲染）与 QQ 的 `json`/`xml`/`light_app` 解析、`node`/`forward` 同形归一。
- `node scripts/test-forward-tree.mjs`：合并转发按 `config.forward` 递归展开（默认两层、`maxDepth` 放大到三层、全树字符预算用尽后不再往下）。

## 浏览器冒烟（控制台）

`node scripts/console-ui-suite.mjs` 用 Playwright 真开一次控制台，走导航、表格、详情与 MCP 页，断言的是渲染出来的 DOM 而不是源码字符串。

Playwright 不装进本仓库——它只为这一支回归服务，装在仓库里会被所有克隆继承。脚本按这个顺序找包：环境变量 `PLAYWRIGHT_MODULE`（指向含 `package.json` 的那一层）→ 仓库自己的 `node_modules/playwright` → 都没有就报错退出。

浏览器默认**不下载**：脚本优先用 `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` 指定的可执行文件，否则用本机已装的 Chrome / Edge。Windows 上只要装了 Edge 就能跑，不需要 `playwright install`。

第一次在这台机器上跑：

```powershell
npm install --prefix "$env:LOCALAPPDATA\playwright-runtime" playwright
[Environment]::SetEnvironmentVariable('PLAYWRIGHT_MODULE', "$env:LOCALAPPDATA\playwright-runtime\node_modules\playwright", 'User')
```

装完新开一个终端（让环境变量生效）再跑 `node scripts/console-ui-suite.mjs`；只想临时用一次，可以在命令前加 `$env:PLAYWRIGHT_MODULE = '...'`。确实需要一个独立于系统浏览器的 Chromium 时，再跑 `npx --prefix "$env:LOCALAPPDATA\playwright-runtime" playwright install chromium`。


