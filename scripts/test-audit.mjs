// Safe audit suite: fixtures and mocks only, never production QQ/DSH.
//
// 用法：
//   node scripts/test-audit.mjs                      全部脚本，默认并发（上限 4）
//   node scripts/test-audit.mjs --only capability    只跑文件名含该词的脚本，可重复
//   node scripts/test-audit.mjs --jobs 8             指定并发；--serial 退回串行
//   node scripts/test-audit.mjs --list               列出清单
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const tests = [
  'test-audit-bridge.mjs', 'test-audit-protocol.mjs', 'test-audit-protocol-helpers.mjs',
  'test-audit-security.mjs', 'test-audit-security-mcp.mjs',
  'test-audit-setup.mjs', 'test-audit-setup-guards.mjs',
  // DSH 会话队列（inbox 投影）解析：0.2.0 把队列从 control baseline 的
  // `value.queues[<id>]` 挪进了 `value.projections[<id>].values.inbox`。
  // 认错形状的后果不是"少清几条"，而是**每一次退役会话都抛错**、旧任务继续跑，
  // 且只留下一行日志 —— 必须有登记期断言钉住（活 DSH 侧的实测见
  // scripts/test-dsh-session-retire.mjs）。
  'test-dsh-inbox-projection.mjs',
  'test-md-to-plain.mjs', 'test-onebot-send-call.mjs', 'test-slang-learn.mjs', 'test-mux-reconnect.mjs',
  'test-inbox-snapshot.mjs', 'test-outbox-say.mjs', 'test-token-economy.mjs', 'test-model-view.mjs', 'test-identity.mjs',
  // 在场窗口（替掉回合内等待）：申请/取消、收尾闸门只拦一次、续窗上限、令牌门。
  'test-presence.mjs',
  // 出站分链（会话链保序 + 平台链限速 + 失败回灌）与回合契约（deferred 钳制）。
  'test-outbox.mjs', 'test-delivery-journal.mjs', 'test-turn-contract.mjs',
  'test-role-card.mjs',
  // 体检修复回归：无令牌智能体调用面、发送失败记账、唤醒限频重试、
  // 定时器类暂存唤醒补发、collector 生命周期、owner 覆盖语义、预设名校验、
  // wake triggers 白名单、memory-update 边界、wait 租约归一化、md/黑话/表情/账本；
  // 本轮新增：/api/send/* 失败路径的作用域错误（R15）、reserved2 落库丢表情识别字段（R16）。
  'test-audit-regressions.mjs',
  // 调度内核（src/scheduling/）：合批窗口、双桶预算、收尾判据、策略解析，
  // 以及桥接侧接线（积压触达、溢出交代、窗口内原因升级）。
  'test-scheduling.mjs',
  // 会话调度状态机（src/scheduling/scheduler.mjs）：七态迁移、合批窗口、引导与注入、
  // 预算拒绝、单定时器不变式。
  'test-scheduling-engine.mjs',
  // 段内入站与回合生命周期的桥接侧回归：段内普通群消息直接交给调度器，
  // 不再攒到 backlog.wakeAfter；重连按回合编号核对结束事件。
  'test-segment-inbound.mjs',
  // 图片/表情链路（动图/表情包字段、CDN 优先与 emoji_id 兜底）+ 联网搜索
  // （DSH 同一路 DeepSeek 搜索、Bing RSS 兜底、凭据优先级与端点安全；
  //  本轮新增：空结果 note 必须在写缓存之前生成，否则缓存命中丢掉提示）。
  'test-media-search.mjs',
  // 媒体载体与物化（MediaRef 归一、注册表策略、缓存与限额）+ 配置端点与缓存清理
  'test-media-registry.mjs',
  'test-media-processors.mjs',
  'test-media-av-runtime.mjs',
  'test-media-materialize.mjs',
  'test-media-config.mjs',
  'test-media-artifact.mjs',
  'test-media-config-api.mjs',
  'test-media-policy.mjs',
  'test-media-ladder.mjs',
  'test-media-derive.mjs',
  'test-media-delivery.mjs',
  'test-media-cards.mjs',
  'test-media-transformers.mjs',
  // 地址解析（工件 → 平台定位 → 远端链接 → 拿不到）与文本化（文本直给、二进制拒绝）
  'test-media-address.mjs',
  'test-media-textify.mjs',
  'test-forward-tree.mjs',
  // GitHub issue 回归：#22 模式 user 层优先 / #11/#19 回合判忙租约 / #29 机器人身份注入。
  'test-issue-regressions.mjs',
  // 二代「会话初始提示词」：只在首次唤醒注入、管理面隔离、损坏文件只读降级、
  // 以及控制台「立即唤醒」不得顶掉首次 bootstrap（否则初始提示词永远发不出去）。
  'test-v2-initial-prompt.mjs',
  // 令牌账本 / 价目表 与 体检修复回归（纯函数，无外部依赖）
  'test-token-usage.mjs', 'test-hardening.mjs',
  // 价目表本机覆盖层（state/pricing/<agent>.yml）：只存差异、整段替换、新增模型必须能算钱
  'test-pricing.mjs',
  // 原件读取、处理、插件注册与生成。
  'test-media-original.mjs',
  'test-media-video.mjs',
  'test-media-operations.mjs',
  // 音量：参数校验 + 真的调用 ffmpeg 调音量 + 自算 RMS 验证增益
  'test-voice-volume.mjs',
  // 音频库边界、格式和本地试听。
  'test-voice-edge.mjs',
  'test-media-preview.mjs',
  // 控制台静态契约（跑不了 Playwright 的环境下的替代回归）
  'test-console-static.mjs',
  'test-console-page-css.mjs',
  // 表单字段规格要能被表单组件渲染（字段类型写错时弹窗会静默打不开）
  'test-console-form-fields.mjs',
  // 扩展 catalog（P1）：技能/MCP 统一视图、真工具数的缓存与错误隔离
  'test-extension-catalog.mjs',
  // HTTP 边界（docs/spec/HTTP_BOUNDARY.md）：静态资源穿越/符号链接/扩展名白名单，未启用与未知端点 404
  'test-http-boundary.mjs',
  // 语音系统整体结构检查（入口/依赖/端点/开关/文档一致性）
  // SnowLuma 账号/token 自发现（换 QQ 账号后 token 会变，写死的工具会 401）
  'test-snowluma-conn.mjs',
  // 启动器与编码（乱码根因：.cmd 里的非 ASCII 会被 cmd 按 ANSI 解码）
  'test-encoding.mjs',
  // 控制台乱码机制（UTF-8 字节被按 GBK 解码）+ chcp 修复
  'test-console-encoding.mjs',
  // 🔴 铁律 L7（仿真会话不得拥有本地执行能力）：注册期断言——
  //    preset 挂了守卫、守卫的 restrict 名单覆盖全部已知本地工具、且执行期一律拒绝。
  //    这是唯一挡住"绕过桥接直连 OneBot HTTP"的东西（见 QSH_PLAN.md §0.1/§5.2），
  //    所以必须在每次回归里跑，而不是一次性验收。
  // SnowLuma 上游健康（被误诊成「qq-bridge 注入失败」的那个失败形态）：
  //   · good 必须取自心跳 status.good / get_status —— 取自 get_login_info 会**静默失效**
  //     （SDK 不校验 data 载荷，good 会永远停在 null，整条权威信号变成死分支）；
  //   · 静默检测不得冒充 hook 检测（心跳是 SnowLuma 本地定时器无条件发的）；
  //   · 客户端库版本不得低于 bot_status 出现的版本。
  'test-snowluma-upstream-health.mjs',
  // ── v0.3.0 新功能（全部离线，假数据）────────────────────────────────────────
  // 人际连续性：QQ 号认人、改名、入群分类/去重、首次部署对账、可见范围过滤、跨群协作、存储可靠性。
  // 接线：真实 bridge.js + 假 DSH/OneBot —— /perm 与 /panic、非 owner 无法提权、
  // 对端权限档钉住与 fail-closed、审批编号绑定参数、入群唤醒、AI 工具的会话边界。
  // 审批总线状态机与「看得见也管得动」的控制台决定通道（问题 3、4）。
  'test-approval-bus.mjs', 'test-console-approvals.mjs',
  // 审批回复解析（裸词 / 多编号 / all）与通知文案、终态记录、平台动作失败要退回挂起。
  'test-approval-reply.mjs', 'test-approval-copy.mjs',
  // 提问回复解析：序号轮换、`答 #N` 的三种形态、只认展示的符号。
  'test-question-reply.mjs',
  // 运维 Agent 的审批闸门 / 工具白名单 / 凭据路径保护（不依赖 Windows 沙箱）。
  // 插件内核（v1.2.0）：清单/配置坏输入只降级、钩子超时隔离、人格 provider 注册表、关闭流程。
  // 插件内核与配置 schema：清单校验、默认值/边界、无 schema 兼容。
  'test-plugin-kernel.mjs',
  'test-soulkit-embedded.mjs',
  'test-soulkit-prompt-journey.mjs',
  'test-soulkit-recovery.mjs',
  'test-plugin-config-schema.mjs',
  // 内置插件（soulkit-memory / slang）从 builtin-plugins 真实装载：能力注册、写一条、渲染一次、读回来。
  'test-builtin-plugins.mjs',
  // 普通人格选择与会话隔离。
  'test-persona-resolve.mjs',
  // 普通人格引用、修订与并发冲突。
  'test-persona-catalog.mjs',
  // 取数阶段的触发消息：消息驱动的唤醒把入站投影交给 prepare，时钟唤醒给 null，
  // 一次唤醒只消费一条；取数期间会话退役时取消信号立即生效（真内核端到端一遍）。
  'test-prompt-trigger.mjs',
  // 命令注册表（P3a）：最长匹配、别名、元数据回退、权限/scope、冲突保留先注册者。
  'test-command-registry.mjs',
  // 命令闸门（权限唯一入口）：命中按 actor.role 判权、未命中的 / 文本当聊天、特权斜杠与
  // 管理通道命令拦截。也钉住「旧 isOwner 字段不再参与判定」这条边界。
  'test-command-gate.mjs',
  // 会话重置（P7 第三步）：逐桶清理、落盘/停 DSH/回执的顺序、停止失败不阻断归档。
  'test-session-reset.mjs',
  // 会话级模型（P2b）：模型签名进指纹、档案优先、看图能力与全局参数回退。
  'test-session-model.mjs',
  // 主动检查点（P2b）：调度器跳过通知去重/落盘、方案 A 的 v1 主动轴门禁。
  'test-session-proactive.mjs',
  // 行为链路：三组字段的 schema 与扁平值契约（get→flat→patch→apply 往返、未知键报错）。
  'test-behavior.mjs',
  // 会话准入、回复依据和唤醒判定。
  'test-admission.mjs',
  // 节奏：冷却、选择性沉默、冷场冒泡与试探去重、拟人等待（全读调度段，等待只在区间内取一次）。
  'test-pace.mjs',
  // 新平台开箱即用：只有基本信息的档案也能推出 preset 与开口方式，调度键写错不崩。
  'test-platform-minimal.mjs',
  'test-platform-events.mjs',
  // 平台详情两页：触发面（存在 scheduling 段）挂在行为页、按能力/事件门控；两包值一起校验一起写。
  'test-platform-pages.mjs',
  // v1 校准：老形态的数值与形状（15–30 分钟一段、10–30 秒回看、15% 跳过、forward 直发）。
  'test-v1-calibration.mjs',
  // 忙时让路：直接找上门的消息插进在途回合，有间隔与每回合上限；非直接档一律排队。
  'test-steer.mjs',
  // 多管理员（P3）：名单归一化、capability、角色与私聊被动豁免。
  'test-admins.mjs',
  // 手动静默：策略归一化、owner/管理员/普通矩阵、阶段开关、sendOnly、旧状态兼容。
  'test-manual-silence.mjs',
  // 会话档案端点（P1）：并集列表、GET/PATCH/DELETE、权限与非法值。
  'test-session-profiles.mjs',
  // 准入名单：条目前缀、白/黑空语义、旧三态迁移与 v2 校验。
  'test-session-access.mjs',
  // sessions.json 读写（P7 第三步续）：损坏/读失败降级为只读不写、缺字段补齐、可写才落盘。
  'test-session-store.mjs',
  // 会话映射表（P7 第三步收尾）：映射与策略指纹成对维护、isCurrent 三条件、state 被替换后仍有效。
  'test-session-registry.mjs',
  // 会话稳定性（P0）：新建即命名、启动对账标 missing、prompt not-found 退役重建一次、60 秒 3 次熔断。
  'test-session-lifecycle.mjs',
  // 会话策略指纹：引擎 / preset / 模型进指纹（换了就要退役旧会话）、级别不进指纹、isCurrent 三条件。
  'test-session-policy.mjs',
  // 会话档案目录：扫描/写入、损坏隔离、旧三态迁移、v2 档案的 planId / mode 改写成能力档 + 行为。
  'test-session-directory.mjs',
  // 会话标识平台化：key 组装/解析、新旧形态互认、非法输入不产出半成品 key。
  'test-session-key.mjs',
  // 地址模型（B2）：账号维度、非数字 id、开放类型、withAddress 上下文与跨平台串号。
  'test-session-key-address.mjs',
  // 上游适配（P7 第四步）：SnowLuma「自报坏」与「静默」两个故障面、边沿告警、get_status 兜底轮询。
  'test-upstream-snowluma-health.mjs',
  // 上游编排的纯策略：DSH 探活 + 自动识别地址的节流重试、SnowLuma 连接参数自愈（两个 token / 端点跟随开关）。
  'test-upstream-dsh-probe.mjs',
  'test-upstream-conn-update.mjs',
  'test-core-prompt-blocks.mjs',
  // 提示词模板自检：三个模板不写参数名/平台词、变量都在白名单里、缺值或缺文件时该炸的地方都炸。
  'check-prompt-texts.mjs',
  // 注入块重构（P1）：唤醒提示词按 slot/priority 拼装后，逐字节等于重构前的 golden 夹具
  // （4 种配置 × 13 个唤醒原因），防止「谁来拼」的改动顺手改了「拼出什么」。
  'test-prompt-golden.mjs',
  // 注册表 v2 语义（P2）：槽位顺序、reason 前缀匹配、profiles 筛选、单块上限、两条渲染路径的总量语义、插件块豁免默认上限。
  // 旧注册表测试随 prompt-blocks.mjs 一并删除；新节点注册表由 test-prompt-tree.mjs 覆盖。
  // 删除台账：§9 清单里的旧符号、旧文件名、旧注入块 id 不许再出现在代码树里。
  'test-deleted-symbols.mjs',
  // 迁移脚本：旧状态文件清成新结构、幂等、--dry-run 不写盘、平台声明格式稳定。
  'test-migrate-message-link.mjs',
  // 唤醒台账：窗口统计、超阈值计数、按块聚合、最后一条、轮转与坏行隔离。
  'test-prompt-budget.mjs',
  // 回合台账：开账/收尾、步数与工具计数、turn-end 丢失时的兜底结账、轮转。
  'test-turn-log.mjs',
  // 入站事件流：seq 单调、游标、按天切文件、超限折叠成 digest、重启不回退。
  'test-inbox.mjs',
  // 热度：窗口计数与去重、三档判定、策略覆盖（热时更短、direct 不动）。
  'test-heat.mjs',
  // 配置归一（P3）：定时任务/定时静默/插件配置的设置存 config，状态文件只留运行态，旧文件首读迁移。
  'test-config-unify.mjs',
  // 运行期组合语义：引擎由行为决定、预设只有一条桥接预设、权限条目由执行体解释。
  'test-runtime-combo.mjs',
  // 直通运行期（P5）：预设轴三态、前缀话术通道、权限代改的回读与漂移、会话详情两个端点。
  'test-passthrough-plan.mjs',
  // 动作注册表：组顺序、能力位状态、提示词三档投影与工具投影都从同一份声明派生。
  'test-actions-registry.mjs', 'test-plugin-actions.mjs',
  'test-permission.mjs',
  // 工作区清单的 HTTP 面：增删改、默认项、会话绑定与 409/403。
  'test-workspace-api.mjs',
  // 出站段归一：相对路径、图片内联、名称补全、越界与缺失的报错。
  'test-outbound-segments.mjs',
  'test-prompt-compose.mjs',
  'test-platform-prompt.mjs',
  // 空平台（DEV-016）：只写 conversationTypes 的最小目录也必须渲染出干净的唤醒提示词。
  'test-neutral-platform.mjs',
  // C2b 插件适配器注册表 + 平台声明面：vars / configSchema 住在 profiles/*，内核不再有内置清单。
  'test-platform-adapter-registry.mjs',
  // 技能清单（§9.2）：frontmatter 解析、同名去重、固定行数渲染、字数预算、扫描缓存。
  'test-skills-index.mjs',
  // 技能存储：frontmatter 校验、写入/备份/启停/删除、仓库安装落盘与路径边界。
  'test-skill-store.mjs',
  // 技能仓库来源：地址解析、三条发现规则、逐文件抓取的上限与路径边界、来源记录。
  'test-skill-source.mjs',
  // 扩展 Hub：preset 过滤 MCP/技能、工具 deny、技能正文读取。
  'test-extension-hub.mjs',
  // 插件安装/卸载（P2b）：目录与 zip、清单失败回滚、路径穿越与超限拒绝、卸载进 _trash。
  // 插件市场（PLUGIN_MARKET.md §2/§4/§5）：索引解析的丢弃粒度、四种安装写法归一、
  // 缓存命中与 stale 回退、市场安装的来源校验、只有市场来源才可检查更新。
  'test-plugin-market.mjs',
  // 索引生成（PLUGIN_MARKET.md §3）：id 与清单一致、拿不到 zip 整条跳过、给了 zip 不打 Release。
  'test-market-index.mjs',
  // 系统更新：只做安全快进，脏工作区/本地提交/远端不可达都拒绝（假 git，不碰真仓库）。
  'test-system-update.mjs',
  // 系统新版本：GitHub 最新 Release 的仓库解析、版本判定与 TTL 缓存（假 fetch，不打网络）。
  'test-release-feed.mjs',
  // preset 源与 bundle patch 不漂移（v0.3.0 起多了 readonly，一并钉住）。
  'test-agent-preset-patches.mjs',
  // v0.4.0 控制中心：目录识别、数据迁移、鉴权、子进程管理、固定命令集与 L6（只由用户点击启停 SnowLuma）。
  'test-control-center.mjs',
  // v0.4.1 部署反馈：握手只发 error 的自愈 + 连接看门狗；DSH 回合错误可定位且不外泄；DSH 端口自动识别。
  'test-snowluma-reconnect.mjs',
  'test-agent-errors.mjs',
  'test-log-store.mjs',
  'test-conversations.mjs',
  'test-dsh-endpoint.mjs',
  // v0.4.2 管理员私聊托付群会话（方案 C）：只有 owner 私聊能托付白名单群，交给群会话自己发言，会话隔离不变。
  'test-owner-relay.mjs',
  // 接口平台（仓库内 interface-platform/，M1；缺失即失败）：假 SnowLuma + 真实 SDK 客户端走 OneBot 兼容入口；控制中心托管平台进程、
  // 接入桥接的备份/还原；viaPlatform 时自愈不得绕过平台；顶部大标签切换不发请求。
  'test-platform.mjs',
  // 表情单张大小上限 behavior.sticker.maxBytes（默认 10MB）：收藏/发送用它；媒体管线用 media.defaults.budget.maxBytes（默认 8MB）。
  // 管理员私聊跨会话只读（默认关闭）：只有 owner 私聊能用、只读不改已读、不碰目标会话的已读进度。
  'test-owner-peek.mjs',
  // NapCat 管理：版本显示（后端自报 / Windows 安装文件）、检查更新（只提示）、目录与启动文件设置、系统「浏览…」窗口（Mac / Windows）。
  'test-napcat-manage.mjs',
  // 桥接日志按实际 QQ 后端称呼（经接口平台 · NapCat），不再一律写 SnowLuma。
  'test-qq-backend-label.mjs',
  // macOS 无窗口启动 App（npm run mac-app 生成，不入库）：脚本约定；macOS 上实际编译一次。
  'test-mac-app.mjs',
  // DSH 探活：连续 2 次失败才判定不可用（偶发一次只在恢复时记一笔），失败原因分类（超时 / 连接被拒 / 其他）。
  'test-dsh-health.mjs',
  // Linux 支持（增量，Windows / macOS 行为不变）：SnowLuma 2.x 发行包识别与启动、Node 要求、按平台的更新建议、Linux「浏览…」、NapCat 在 Linux、systemd 用户服务。
  'test-linux-support.mjs',
  // Windows 实机部署反馈的问题：Release ZIP 中文文件名 UTF-8 标志、黑话研究日志计数、会话重置清等待租约、Linux 服务文件 POSIX 路径、禁止 URL.pathname 当路径。
  'test-deploy-fixes.mjs',
  'test-dsh-model.mjs',
  'test-quote-forward.mjs',
  'test-scheduler.mjs',
  'test-silence-schedule.mjs',
  'test-role-refresh.mjs',
  'test-sticker-describe.mjs',
  'test-web-image.mjs',
  'test-auto-compact.mjs',
  'test-role-management.mjs',
  'test-scheduling-config.mjs', 'test-send-limit.mjs', 'test-send-limit-console.mjs',
  'test-message-inject.mjs',
  'test-backfill.mjs',
  'test-operator-replies.mjs',
  'test-prompt-switches.mjs',
  'test-role-per-key.mjs',
  'test-dsh-auth-hint.mjs',
  'test-prompt-fold.mjs', 'test-prompt-tree.mjs', 'test-core-nodes.mjs', 'test-prompt-assemble.mjs', 'test-wake-delivery.mjs', 'test-prompt-api.mjs',
  'test-prompt-vocab.mjs', 'test-turn-archive.mjs',
  // 表情库：合并/去重、按意图打分、参考名字与别名、收藏护栏、配置面与提示词接线。
  'test-stickers.mjs',
  // 平台行为契约：注册表查表、未注册时整套关闭、6 动词与四类声明、resolve 无副作用。
  'test-sticker-behavior.mjs',
  // 发表情：sticker（op=send_sticker）命中就发一条带 sub_type 的图、没配上当场回候选、旧通道退场。
  'test-sticker-outbound.mjs',
  'test-agent-token-guard.mjs',
  // AI 收藏表情的后端适配：SnowLuma 照旧 base64://；NapCat 只收本地路径时改用桥接自建的受控临时文件（用完即删）。
  'test-sticker-collect.mjs',
  // B5 运行期适配器：两侧注册表的 fail-closed、门面委托（buildSendCall / AgentApiClient），
  // 以及「平台专属实现不得回流 src/ 根与 src/lib/」。
  'test-platform-adapters.mjs',
  // S2 原语面：13 项词表、未声明即 capability_unsupported、reply/reaction 降级、
  // 以及 QQ 适配器把拍一拍 / 历史 / 转发 / 收藏表情落到哪个 OneBot 动作。
  'test-primitives.mjs',
  // B6 中立段与统一出站：11 种段的形状校验、按 capabilities 降级、段降级不得扩大能力。
  'test-unified-segments.mjs',
  // B6 统一事件：形状校验 + platform/account 由内核补全（插件伪造的平台必须被覆盖）。
  'test-unified-event.mjs',
  // C3 入站管线：校验 → 准入 → 会话映射 → 唤醒，顺序不可交换（畸形事件不得先进准入）。
  'test-unified-inbound.mjs',
  // C3 QQ 入站：OneBot 报文 → 统一事件（陌生段降级不丢消息）+ connect() 的订阅/退订契约。
  'test-qq-inbound.mjs',
  // S3a 入站正文双写：self / sender 名片与角色 / message.seq / 媒体清单与 raw 同值。
  'test-inbound-body-fields.mjs',
  // B6 插件 transport：id 冲突拒绝、sendAction 路由、降级先于 transport、QQ 报文不变；
  // C3 起还跑一遍 mock 平台端到端（收 → 准入 → 唤醒 → 发）。
  'test-transport-plugin.mjs',
  // B7 平台元数据：内置 + 插件合成一张表、只含常量、resolveSendTarget 的校验顺序
  // （未注册平台与未声明的会话类型在这里就被挡住，而不是到发送时才报超时）。
  'test-platform-metadata.mjs',
  // C1 平台统一注册表：四源合一 + 诊断码（profile_only / inbound_unsupported /
  // active_unregistered / id_conflict / config_invalid）。界面只读这一个端点。
  'test-platform-registry.mjs',
  // 运行事实：运行时会话表按平台聚合（承载 / 7 天活跃 / 最近入站），不读磁盘档案。
  'test-platform-activity.mjs',
  // C2 平台配置：只认当前形状（旧形状当场报错，没有迁移层）、写散键按白名单归位、扁平投影。
  'test-platform-config.mjs',
  // C2 启动期激活：platforms.active 必须真的落到运行期，两侧 fail-closed。
  'test-platform-activate.mjs',
  // C2 能力位自检：缺必备位与旧名字只报不拦，启动日志点名。
  'test-platform-capabilities.mjs',
  // C5 AgentPort：中立动词 + 能力位 fail-closed（capability_unsupported 而不是 TypeError），
  // 以及 DSH 适配器把每个动词落到正确的 RPC（策略判定留在桥接）。
  'test-agent-port.mjs', 'test-agent-tasks.mjs', 'test-agent-conversations.mjs',
  // S5 第二消费者：同一份能力档意图，DSH 编译成插件行、ACP 编译成 session/new 报文；
  // 两个执行体的认领差异（提示通道 / 对端权限档）必须可计算，不静默失真。
  // P1 Agent 侧插件化：owner 归属（同 owner 覆盖 / 换 owner 拒绝 / 按 owner 注销）、
  // 装配结论（离线 / 契约不合规 / 自证失败）与三条诊断码、插件内核的 agent:provide。
  'test-agent-provider.mjs',
  // P2 平台配置写口：按 id 打补丁、端点/选项分界、切换默认执行体只改指针，
  // 以及注册表为控制台补的 configured / probe 读视图与 active_pending_restart。
  'test-platform-config.mjs',
  // P3 多实例：一条 `platforms.users` 条目 = 一个实例（enabled 是条目级键、userInstances
  // 派生）、注册表的 inboundState / outbound，以及只存在配置里的条目也可见（config_only）。
  'test-user-instances.mjs',
];
// 运行器：132 个脚本串行 spawn 的固定开销比测试本身还大，stdio 直连又会把终端刷爆。
// 默认并发（上限 4），每个脚本的输出先收进内存 —— 通过只回一行，失败才整段回放。
const argv = process.argv.slice(2);
let jobs = Math.min(4, Math.max(1, os.availableParallelism?.() ?? os.cpus().length ?? 1));
const only = [];
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (arg === '--list') {
    console.log(tests.join('\n'));
    process.exit(0);
  } else if (arg === '--serial') {
    jobs = 1;
  } else if (arg === '--jobs' || arg === '-j') {
    i += 1;
    jobs = Math.max(1, Number(argv[i]) || 1);
  } else if (arg.startsWith('--jobs=')) {
    jobs = Math.max(1, Number(arg.slice('--jobs='.length)) || 1);
  } else if (arg === '--only' || arg === '-o') {
    i += 1;
    only.push(argv[i] ?? '');
  } else if (arg.startsWith('--only=')) {
    only.push(arg.slice('--only='.length));
  } else {
    only.push(arg);
  }
}
const selected = only.length === 0
  ? tests
  : tests.filter((name) => only.some((needle) => needle && name.includes(needle.replace(/\.mjs$/, ''))));
if (selected.length === 0) {
  console.error(`没有匹配的脚本：${only.join('、')}（用 --list 看全部）`);
  process.exit(1);
}

const TIMEOUT_MS = 60000;
const env = {
  ...process.env,
  QQ_BRIDGE_TEST_LIVE: '0',
  // 离线测试一律不碰真实 NapCat 目录（macOS 上在 QQ 沙盒容器里，读它会弹授权窗并卡住）
  QQ_BRIDGE_NAPCAT_HOME: process.env.QQ_BRIDGE_NAPCAT_HOME || path.join(os.tmpdir(), 'qq-bridge-test-no-napcat'),
};
const running = new Set();

function runScript(test) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const child = spawn(process.execPath, [path.join(root, 'scripts', test)], { cwd: root, env });
    running.add(child);
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    const timer = setTimeout(() => {
      output += `\n[runner] ${test} 超过 ${TIMEOUT_MS / 1000} 秒，已终止（按失败计）\n`;
      child.kill('SIGKILL');
    }, TIMEOUT_MS);
    const finish = (ok) => {
      clearTimeout(timer);
      running.delete(child);
      resolve({ test, ok, output, ms: Date.now() - startedAt });
    };
    child.on('error', (error) => { output += `\n[runner] ${error.message}\n`; finish(false); });
    child.on('close', (code) => finish(code === 0));
  });
}

const results = [];
let cursor = 0;
const suiteStartedAt = Date.now();
async function worker() {
  while (cursor < selected.length) {
    const test = selected[cursor];
    cursor += 1;
    const result = await runScript(test);
    results.push(result);
    if (result.ok) console.log(`ok   ${result.test} (${result.ms}ms)`);
    else console.log(`FAIL ${result.test} (${result.ms}ms)\n${result.output.replace(/^/gm, '    ')}`);
  }
}
process.on('SIGINT', () => {
  for (const child of running) child.kill('SIGKILL');
  process.exit(130);
});
const concurrency = Math.min(jobs, selected.length);
await Promise.all(Array.from({ length: concurrency }, () => worker()));

const failed = results.filter((result) => !result.ok).map((result) => result.test).sort();
const seconds = ((Date.now() - suiteStartedAt) / 1000).toFixed(1);
console.log(`\nAudit suite: ${results.length - failed.length}/${results.length} scripts passed in ${seconds}s (jobs=${concurrency}).`);
if (failed.length) {
  console.log(`失败：${failed.join('、')}`);
  process.exitCode = 1;
}
