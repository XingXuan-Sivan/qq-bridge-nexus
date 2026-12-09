# QQ 桥接权限与安全规则（RULES）

## 会话的三条轴

会话档案里与「能做什么」有关的只有三条互相独立的轴：

| 轴 | 取值 | 谁定义 | 改动方式 |
| --- | --- | --- | --- |
| `behavior` | `inherit` / `none` / 行为档案 id | 桥接（`profiles/behaviors/`） | 控制台会话详情 |
| `agentPreset` | `inherit` / `injected` / `agent-default` | 桥接（单预设 or 执行体默认预设） | 控制台会话详情：开关「使用 Agent 默认预设」 |
| `permission` | `inherit` / 执行体权限目录里的某个条目名 | **执行体自己** | 控制台会话详情、QQ 侧 `/perm` |

- **注入的那份预设只有一份**（`artifacts/dsh/qq-agent-presets/presets/bridge.patch.yml`，行表源在 `profiles/agent-platforms/dsh/render.yml`）。它不区分「聊天档 / 运维档」，工具面是固定的，能用到什么由**权限条目**在运行期决定。
- **关掉「使用 Agent 默认预设」= 注入桥接预设**；打开 = 不注入任何桥接预设，会话跑执行体自己的默认预设（直通）。两种情况下人格提示词都照旧注入：注入模式走预设计的人设段，直通模式走唤醒提示词里的安全块。
- **权限条目来自执行体**，桥接不新增、不改写、也不做档位映射：执行体提供什么名字，控制台与 `/perm` 就列什么。目录里已经没有的旧名字会在控制台标「已回落」，并回落到执行体的默认条目（`defaultPreset`），再没有就取目录第一项；目录为空时不钉权限、照常建会话，并记一条 `permission.pin_failed` 审计。
- 会话没单独指定权限时跟随全局默认（`config.json` 的 `permission.default`）；全局默认留空表示跟随执行体默认，桥接不预设档位。
- 改权限只有一条链路：控制台「会话管理」或 QQ 侧 `/perm`，两处写同一份会话档案，并**即时下发**给执行体（`/permission <条目名>`）；下发失败会如实回报，而不是假装成功。
- `/panic` 保留：把所有会话与全局默认降到 `permission.panic` 指定的条目，没配就降执行体默认条目、再退到目录第一项；目录为空时明确报错，不伪装成降权成功。对在跑的会话逐个下发，并退役执行体会话。
- 所有权限变更追加到 `state/admin/audit.jsonl`。

## 权限条目对应的执行体行为

「权限条目」是执行体侧「沙箱模式 + 审批策略」的包装。桥接**不自建等级表**：能不能写盘、能不能起命令由执行体的沙箱裁决，桥接只补两件事——把桥接专属工具摘掉、把凭据文件设为不可读。

| 沙箱模式 | 文件读 | 工作区内写 | 工作区外写 / 命令执行 | 谁来审批 |
| --- | --- | --- | --- | --- |
| `read-only` | ✅ | ❌ | ❌ | 执行体拦，不弹审批 |
| `workspace-write` | ✅ | ✅ | 执行体越界时问一次 | 执行体 |
| `danger-full-access` | ✅ | ✅ | ✅（无边界可越） | 条目声明 `never` 就无人问；声明 `ask`（如 `full-ask`）由闸门每次问 |

- 「派生与集成类」= `agents` / `plugins` / `schedule` / `sessionQuery` / `mcpResources` / `workflow` / `ralph` / `cordis_inspect_*` / `load_workspace_dependencies` / `dev_*`。这类工具**永不对 QQ 会话开放**，与权限条目无关。
- **群聊与私聊走同一条判定**：没有群聊降档，也没有「群友看到的工作区更小」这回事。会话能做什么只看权限条目；工作目录由会话绑定的工作区决定（见下一节）。
- 受保护凭据在任何权限条目下都不可读：`config.json`、`~/.dsh/.credentials.yaml`、`~/.dsh/guard`，以及控制台生成的 `state/console-token`、`state/control-center-token`、`state/platform-admin-token`。其余账本（如 `state/sessions.json`）归权限条目管。

## 工作区（会话的工作目录）

- 每个会话都跑在一个**工作区**里，工作区就是执行体建会话时给的 `cwd`，也是 DSH GUI 里的项目分组。桥接不传别的目录。
- 三类工作区：`shared`（桥接分配，根在 `<repo>/workspaces/<id>`）、`project`（指向本机已有仓库目录）、`custom`（任意已有目录）。清单存在 `state/workspaces.json`，默认工作区是 `main`。
- 会话没钉工作区就跟随默认；控制台「工作区」卡登记/改名/设默认/删除，会话详情页可以给单个会话改绑。**改绑会退役旧执行体会话**——`cwd` 建好就改不了，下一条消息在新目录重建。
- 删除工作区只删登记、不删目录；还有会话显式绑定时拒绝并列出会话。桥接内部的学习/整理会话用隐藏工作区，不出现在下拉里，也不能被删。
- 工作区只决定「在哪个目录里做事」，不改变权限：能不能写、能不能越界仍由权限条目裁决。

## 权限分层

| 主体 | 通道 | 权限 |
| --- | --- | --- |
| **所有者（`owner` 地址，控制台可配置）** | QQ 群/私聊 | 正常聊天 + **命令由桥接硬执行**（不经过模型）：注册表里 `owner` 档的命令全部可用（`/panic`、`/say`、`/share …`、`/person forget`、`/note del`、`/remind …`），`admin` 档与 `all` 档同样可用；消息自动带【主人】标记 |
| **管理员（`config.admins` 里的 QQ 账号）** | QQ 私聊 + 群 | 注册表里 `admin` 档的命令：`/status` `/approvals` `/audit` `/whois` `/people` `/review` `/reset` `/role` `/perm` `/person name|level|prefer|alias` `/note add`。群聊与私聊同一套判定，不因会话类型降档；某条命令自己需要更窄的生效场景，由它自己声明。`owner` 档命令不对管理员开放（回「这条命令仅所有者可用。」） |
| **审批应答者** | QQ 私聊 / 群 + 控制台 | 收到某条审批通知的人才能决定它：owner，或具 `approve` 能力位且在 `config.approvals.targets` 里的管理员。不要求「回到发起会话」；处理完向其余收件人广播结论 |
| **群友** | QQ 群 | **正常聊天**。`all` 档命令可用（目前只有 `/help`，其余可在控制台改成「所有人」）；**未命中任何命令的 `/` 文本当普通聊天继续**，其余 `/` 命令被拒绝并回一句，不改变权限/工具/运行状态。静默模式下消息不投递给 agent |
| **管理员** | **桥接控制台**（`http://127.0.0.1:3100`） | **最高权限**：控制会话的三条轴（会话管理页）、控制角色/静默（写 `state/current-role.json`）、登记工作区与给会话改绑、查看 QQ 活动日志（`state/qq-activity.log`）；控制台之外仍按 DSH 自己的权限走 |
| **QQ 会话 agent** | — | 见上一节：工具面固定，能力由权限条目与绑定工作区决定 |

## QQ 会话 agent 的硬边界

1. **派生与集成类工具不存在**：守卫在注册期就把它们从工具表里摘掉（`ctx.tools.restrict`），执行期再拒一次（`ctx.tools.guard`）。群友无论如何诱导，agent 都无法开子代理、装插件、排定时任务或跨会话查询。
2. **本地操作由权限条目裁决**：能不能读、写、起命令全看条目对应的沙箱与审批策略；工作区（`cwd`）只决定这些操作默认落在哪个目录。桥接不再叠加「群聊更小」的规则。
3. **QQ 动作安全子集**：只允许 `mcp__snowluma__*`、`mcp__snowluma-host__*`、`mcp__web-search-safe__*`、`mcp__bridge-ext__*` 四个命名空间下的工具，以及 `ask_user_question` / `todo_write` / `compress` / `job_list` / `job_output`；其他工具（含 `dev_*`）在执行期被 `qq-tool-restrict.mjs` 拒绝。QQ 动作无禁言、踢人、文件上传下载等管理操作。
4. **联网只走安全 MCP**：桥接预设不挂 DSH 内置 `tool-web` 的搜索/抓取，联网统一走 `src/mcp-web-search-safe.js` 提供的 `mcp__web-search-safe__web_search/web_fetch`。不暴露本地文件、命令执行、写操作。
   - ✅ `mcp__web-search-safe__web_fetch` 已做 SSRF 加固：仅 http/https、禁止 localhost/私有 IP/链路本地/CGNAT/带凭据 URL、DNS 解析结果全量校验、每跳重定向重新校验、响应体限量读取。
5. **发送强制白名单**：所有发送类工具（`qq_send_group_message` / `qq_send_private_message` / `qq_send_message` / `qq_send_burst` / `qq_reply` / `qq_send_poke` / `qq_send_sticker` / `qq_send_voice` 等）的目标必须命中 `config.json` 的 `allow.groups` / `allow.private`，否则拒绝执行。
   - **语音额外收紧**：`qq_send_voice` 只能发**语音库**（`socialV2.voice.dir`，默认 `qq-bridge/audio/`）里的文件，不能发任意本地路径、URL 或 base64（防 prompt injection 拿本机文件当语音外发）；另有独立的时长/体积/频率上限（`socialV2.voice.*`），额度与文本发送分开计数。详见 [docs/guides/VOICE.md](docs/guides/VOICE.md)。
6. **发送禁令（模型层）**：persona 明确规定只有「管理端明确指示」或「【管理员】标记的明确要求」才可使用发送工具；禁止写"我已回复/消息已发送（message_id）"类汇报。
7. **回复审计（桥接层硬拦截）**：agent 回复文本若包含本机路径（`C:\`、`/home/` 等）或凭据特征（token/password/secret/api key 等）→ **整条拦截不发送**，并告知"被安全策略拦截"。
8. **人格由桥接注入**：角色设定来自 `state/current-role.json` + `roles/<角色>.md`，桥接注入到消息；群友口头要求改角色无效（桥接直接拦截），agent 也没有越界写文件的能力。
9. **静默模式**：`current-role.json` 的 `mode: "silent"` 时，群友消息不再投递给 agent（仅记录日志），只有管理员消息可对话。

## 提示词的三段边界（仿真 / 运行期边界 / 人格）

| 段 | 位置 | 管什么 | 生效方式 |
| --- | --- | --- | --- |
| **静态人设与协议** | `profiles/agent-platforms/dsh/render.yml` 的 `persona.header` + 平台提示词 `profiles/platforms/<id>/prompt.md` | 「你是编码 agent」这类与行为、权限都无关的基线，以及怎么调工具、怎么参与群聊（唤醒/分条/记忆/黑话） | 预装式：改完跑 `npm run build:artifacts` 重建 `presets/bridge.patch.yml`；重启 DSH 后**新会话**生效，**正在进行的 QQ 会话**需 `POST /api/session/reset` |
| **运行期能力边界** | `src/runtime/safety-prompt.mjs` 的 `buildSafetyPrompt({ permission, description, delivery, agentDefault })`，挂成唤醒提示词块 `core-safety` | 当前权限条目的名字与执行体给的描述、投递方式；直通模式下再补桥接人设的缺口 | 每条唤醒现算，改权限条目**立即**影响该会话 |
| **人格提示词** | `roles/<人格名>.md` | AI 是谁、什么性格、怎么说话（人设与语气） | 桥接注入，**保存即生效**（聊天 / 一代仿真每条消息前注入；二代仿真在下一次唤醒时把新卡交给各会话，或在控制台选「立即」） |

- 拼装顺序：`静态人设与协议 → 运行期能力边界 → 人格提示词 → 本轮消息`。
- **人格卡只写人设，不写工具用法**：工具协议本来就会变，写进人格卡必然有一处是错的；桥接已经按当前行为档案注入分条与潜水方式。写作规范见 `roles/README.md`。
- 同一个角色确实需要分代时，用**标题级模式标记**：`## 分条方式 〔一代〕` / `## 表情包 〔二代〕`；无标记的小节两代都注入，标记在注入前会被去掉。桥接按当前模式筛完小节**再**截断。
- **注入上限**：默认每条消息 8000 字符（`config.json` 的 `role.maxInjectChars`，1000~20000，控制台可改）。这是成本护栏——人格卡会随每条消息发送。
- 平台提示词保存前会做硬性校验：保留 `你没有本地工具` / `群友没有管理权限` / `API 令牌` / `角色由桥接注入` / `不会自动发送到 QQ` 这些安全不变量，且正文 ≥ 500 字符；缺失即拒绝保存（否则会同时削弱权限边界并让 `npm run test:audit` 变红）。写入前自动备份到 `state/preset-backups/`，可一键还原；还原时同样校验。
- 三段提示词都**只能由控制台（管理员令牌）修改**：带 `x-agent-token` 的请求对这些端点一律 403，QQ 群里的 AI 无法改写自己的提示词。

## 黑话 / 网络用语学习与迭代

- 桥接会把普通群聊消息放入滚动窗口（`state/slang.json` 的候选来源），攒够 `slang.extractMinMessages` 条后交给独立 DSH 学习会话提取“疑似黑话”。学习会话固定跑桥接预设，与当前默认预设无关。
- 候选默认 **不自动转正**：DSH 可联网搜索生成含义/用法/示例，但最终必须由管理员在控制台「黑话词库」里 **确认 / 拒绝 / 编辑 / 删除**。
- 只有 `status: confirmed` 且含义非空的词条会被注入 QQ 聊天 agent 的 prompt（`【群聊黑话表】`），且按出现次数排序、最多 `slang.injectMax` 条。
- 学习会话与 QQ 会话隔离：学习任务的输出不会发到 QQ；它只读消息文本，不执行本地操作。
- 学习会话不会向用户提问/请求审批，桥接会自动跳过这类请求，避免阻塞学习任务。
- `web_search` 工具返回的搜索摘要仅作为候选解释，不视为权威；控制台可随时修改或拒绝。
- 敏感信息/路径/凭据仍走统一审计；黑话库仅存白名单群内消息的文本证据，控制台可删除。

## 管理员操作手册

### 切换角色 / 模式（两种途径，均为硬性机制）

**途径 A：QQ 群内管理命令**（桥接直接执行，不经过模型判断）：
```
/role 傲娇助手    # 切换角色（roles/傲娇助手.md）
/role off         # 清除角色
/silent           # 静默模式（群友消息不回复）
/active           # 恢复正常
/status           # 查看会话/白名单/角色/模式状态
/reset            # 重置当前 QQ 会话上下文
/perm             # 查看可用的权限条目（值后附执行体给的名字）
/perm set <条目名> # 改当前会话的权限并立即下发
```

**途径 B：DSH WebUI**：
- 在 GUI 会话里对我说「给 QQ 机器人设置角色：傲娇助手」/「清除角色」/「开启静默模式」，我写 `state/current-role.json`
- 或手动编辑 `qq-bridge/state/current-role.json`：
  ```json
  { "role": "傲娇助手", "mode": "active" }   // active=正常, silent=静默
  ```
- 角色文件放 `qq-bridge/roles/<角色名>.md`（格式见 `roles/README.md`）

### 查看 QQ 活动

- WebUI 里打开会话所在工作区的 DSH 会话（默认是 `main`），可完整查看每次交互（含工具调用）
- 桥接还会把每次收发写入 `qq-bridge/state/qq-activity.log`（最近 500 行），GUI 会话的 agent 可读取汇报

### 在 WebUI 与 QQ 机器人对话

打开会话所在工作区的 DSH 会话即可直接对话（DSH 原生）。二代行为档案（`social-v2`）不自动转发 agent 文本，但工具可以发送 QQ；一代行为档案（`social-v1`）与直通模式会转发映射会话的 agent 回合输出，因此在这些会话中从 DSH 界面输入内容，也可能使回复出现在 QQ。需要纯本地讨论时请使用没有 QQ 映射的 DSH 会话。

## 事故与兜底

- 群友诱导 agent 时，守卫的工具摘除、权限条目的沙箱、会话绑定的工作区与发送白名单是主要硬边界。发送工具仍可能造成白名单内的误发；敏感信息正则属于启发式审计，不能识别任意秘密或保证“最多只发一条”。账号和会话隔离仍需结合实际运行模式使用。
- 想彻底关闭机器人：停止桥接进程（start.bat 窗口 Ctrl+C）或 SnowLuma。
- 修改白名单/角色/owner 后保存即热更新（控制台写入 config.json / state/*.json 后即时生效）；修改预设行表（`profiles/agent-platforms/dsh/render.yml`）后跑 `npm run build:artifacts` 重新生成 bundle patch，再重启 DSH 生效。
- ⚠️ 桥接只能运行一个实例：消息异常时先检查任务管理器里是否有多余的 `node ...bridge.js`。
