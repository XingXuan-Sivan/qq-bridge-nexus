# 管理命令与审批通道

> 状态：✅ 已按 0.4.0 模型修订（2026-11-20）
> 代码：`src/commands/admin.mjs`（管理命令声明）· `src/commands/{registry,gate,help}.mjs`（注册表、闸门与帮助）· `src/admin/admins.mjs`（owner / 管理员名单与能力位）· `src/admin/approvals.mjs`（审批总线：状态机、编号、决定与作废）· `src/admin/approval-reply.mjs`（人话解析）· `src/admin/audit-log.js`（审计哈希链）· `src/bridge-extensions.js`（执行、回执与通知文案）· `src/bridge.js`（拦截、`/perm`、`/panic`、权限下发、`POST /api/requests/:id/decide`）。

管理命令是 owner 与管理员**绕过模型**操作桥接的入口：由桥接直接执行并回执，消息不进入任何执行体会话。斜杠命令在群里和私聊都能用，判定只看发送者身份；「通过 #7」这类审批回复仍只在私聊里认。

## 一、入口与边界

### 1.1 命令认身份，审批回复认私聊

斜杠命令走命令注册表（`src/commands/gate.mjs`）：**群聊与私聊同一套判定**，只看发送者是不是 owner 或 `config.admins` 里的管理员，不因会话类型降档；某条命令需要更窄的生效场景，由它自己声明 `scope`。「通过 #7」这类审批回复不是斜杠命令、走不到闸门，仍只在私聊里拦，条件是发送者就是会话对象且身份不是普通群友（`src/bridge.js` 的 `actorOfSender` 解析一次身份，审批拦截与命令闸门共用）。身份由地址解析给出：`actorForAddress()` 返回 `{ role: 'owner' | 'admin' | 'user', can(cap) }`（`src/admin/admins.mjs`）；owner 来自 `config.owner`，天然拥有全部能力，不写进 `admins`（写进去会被剔除）。

### 1.2 先于模型处理

命令与审批回复在**任何准入判断之前**被拦下（`src/bridge.js:16820` 起），处理过的消息不进入会话；其 id 记进 `adminHiddenMessageIds`，之后引用这条消息、或让模型调 `get_message_detail`，都读不回。`config.admin.enabled` 为 `false` 时整条通道关闭（默认 `true`，见 `src/bridge.js:1771`）。

### 1.3 特权斜杠不透传

`permission` / `permissions` / `sandbox` / `approval` / `preset` / `presets` / `agent` / `yolo` / `mode` / `level` / `plan` / `goal` / `model` / `export` 开头的斜杠文本由桥接拦截，只回一句提示、不转交执行体（`src/commands/gate.mjs` 的 `PRIVILEGED_SLASH`）。会话权限走 `/perm`。

## 二、命令

### 2.1 管理命令

管理命令和普通斜杠命令在同一张注册表里，权限由各自声明决定：`admin` 档 owner 与管理员都能用，`owner` 档只有 owner 能用。没有单独的硬编码命令表。

| 命令 | 权限 | 作用 |
| --- | --- | --- |
| `/status` | admin | 待审批数量、人物库统计、审计链状态 |
| `/approvals` | admin | 待审批明细：`#编号 会话 工具` + 剩余超时秒数（另需 `approve` 能力位） |
| `/audit [条数]` | admin | 审计链是否完整 + 最近若干条（默认 10，显示上限 50） |
| `/panic` | owner | 把所有会话降到执行体权限目录里最严的条目，见 §五 |
| `/whois <QQ>` | admin | 某人的档案：称呼、认识程度、各会话名片、记忆条数 |
| `/people [关键词]` | admin | 人物列表，最多 20 条 |
| `/review` | admin | 待审核汇总：共享申请、旧记忆待确认 |
| `/say <群号> <内容>` | owner | 以机器人身份往指定群发一句话（受白名单与频率限制） |
| `/person name <QQ> <称呼>` | admin | 改跨会话称呼 |
| `/person level <QQ> <等级>` | admin | 改认识程度 |
| `/person prefer <QQ> <偏好> <ok\|avoid>` | admin | 记互动偏好 |
| `/person alias <QQ> <小号QQ>` | admin | 把另一个 QQ 记为此人的小号（只做标注） |
| `/person forget <QQ>` | owner | 删除某人的全部记录 |
| `/note add <QQ> <内容>` | admin | 添加一条全局记忆（只在 `sharePolicy=shared` 的群可见） |
| `/note del <QQ> <编号>` | owner | 删除某人的第 `编号` 条记忆 |
| `/share approve <QQ> <编号>` | owner | 批准某条记忆的跨群共享申请 |
| `/share reject <QQ> <编号>` | owner | 驳回某条记忆的跨群共享申请 |

定时任务也在这张表里：`/remind list`、`/remind del|on|off|run <编号>`、`/remind add daily|workdays|weekly|monthly|once|in|random …`，任务默认发给 owner 私聊；每一档的参数语法见对应条目的说明。

只打组名（`/person`、`/note`、`/share`、`/remind`、`/remind add`）会列出这一组可用的命令，不必背下全部参数。

管理员能用的是上表标 `admin` 的那几条：只读诊断（`/status` `/audit` `/whois` `/people` `/review`）、审批（`/approvals`）、会话操作（`/reset` `/role` `/perm`）、可逆的档案维护（`/person name|level|prefer|alias`、`/note add`）。标 `owner` 的命令对管理员回「这条命令仅所有者可用。」，`admin` 档命令对普通群友回「这条命令仅管理员可用。」——群里私聊一样，判定只看身份。

### 2.2 内置斜杠命令

| 命令 | 权限 | 作用 |
| --- | --- | --- |
| `/reset` | `admin` | 重置本会话上下文，下一条消息开新会话 |
| `/role [名字\|off\|default]` | `admin` | 查看 / 切换本会话的人格卡；`off` 不挂卡，`default` 回全局 |
| `/silent` | `owner` | 全局静默：群友消息不再回复，只有管理员能对话 |
| `/active` | `owner` | 退出静默，恢复正常回复 |
| `/perm [条目名]` | `admin` | 查看 / 切换本会话的权限条目，见 §四 |

权限档由命令自己申报（`all` / `admin` / `owner`，见 `src/commands/registry.mjs`），管理员名单不携带级别。`admin` 档覆盖 owner 与 `config.admins` 里的账号（按**发送者**解析，群里同样生效）。斜杠命令的判定只在 `src/commands/gate.mjs` 一处：命中注册表按档判权；未命中且不是管理通道/特权命令的 `/` 文本当普通聊天继续，不回任何拒绝文案。

## 三、请求与审批

完整规格见 [`docs/spec/PERMISSION_APPROVALS.md`](../spec/PERMISSION_APPROVALS.md)（审批与平台请求）与 [`docs/spec/QUESTIONS.md`](../spec/QUESTIONS.md)（提问）：一条链路同时处理 agent 的工具审批、agent 发起的提问、平台发起的系统请求（加好友 / 入群）。

### 3.1 通知

需要人点头时，桥接按 `config.approvals.targets`（缺省：发起会话 + owner + 具 `approve` 能力位的管理员）逐个发一条（`src/bridge-extensions.js` 的 `renderApprovalRequest`）：

```text
🔐 审批 #7：agent 请求使用工具「pwsh」
理由：……
参数：
  command: npm run build
回复「通过 #7」或「拒绝 #7」；多条一起处理：通过 #7，#8；通过 all 全部放行。
5 分钟内不回复自动拒绝，只放行本次操作。
```

非发起会话收到的通知会多一行 `会话：qq:group:1234`（只写会话 key，不写「群 / 私聊」——平台不止 QQ）。参数按凭据脱敏并截断到 `admin.approvalArgsMaxChars`（默认 600），桥接没收到参数时明写「参数：（桥接没有收到这次调用的参数，无法展示具体命令）」。

平台发起的请求（`system-request`）文案不同：首行是 `🔐 审批 #7：系统请求「好友申请」`，带 `详情：`，末行是 `5 分钟内不回复视为忽略（不会自动拒绝）。`——请求本身在平台侧还有有效期，忽略不等于拒绝。

### 3.2 回复与边界

收到通知的人（owner，或 `canDecide` 为真的管理员）在**自己的会话里**回复即可，不必回到发起会话：`通过 #7` / `拒绝 #7`；支持逗号分隔的编号（`通过 #7，#8`）与 `通过 all` / `拒绝 all`（作用域限于你有权处理的那几条）。单条挂起时裸回「通过」「拒绝」也认，多条挂起必须带编号。同义词与英文都接受（通过 / 批准 / 同意 / 允许 / approve / yes / y / ok；拒绝 / 否决 / 不同意 / 不允许 / deny / reject / no / n），解析在 `src/admin/approval-reply.mjs`。

- 成功：`✅ 已通过审批 #7（仅这一次）` / `❌ 已拒绝审批 #7`；处理完向其余收件人广播「谁批的、结论是什么」。
- 超时：工具审批回执为拒绝并通知会话；系统请求只标「已忽略」，不动平台侧。
- 会话已失效：「审批 #7 所属的会话已失效（会话、能力或准入已变化），已作废并拒绝，不会执行。」
- 已在别处决定：执行体侧自行结算时桥接同步作废并广播。

审批有多个应答者：QQ 回复、控制台「会话与审批」页的按钮、执行体自己的客户端。**第一个决定生效**，其余应答者拿到 409 / 「已处理」提示；编号全局单调递增、不复用；模型侧没有任何工具能代答；通知对象（以及因此产生的可决权）由控制台的「请求设置」决定，见 §3.3。

### 3.3 控制台

「会话与审批」页的请求表带「请求设置」弹窗：发送请求信息开关、发送对象（发起会话 / 管理员 / 所有者）、审批超时（分钟）、提问超时（分钟）。表格列是编号 / 类型 / 会话 / 详情 / 状态 / 应答者 / 操作，挂起项与最近 50 条已处理记录一起看；挂起的审批能直接通过或拒绝，挂起的提问点「作答」在弹窗里逐问选择（每问也能改写自己的回答），与 QQ 里回 `答 #N` 等价。「清空所有记录」只清已处理的，挂起的不受影响。

### 3.4 提问

提问只投给**提问所在的会话**（不扇给 owner 或管理员），也由那个会话里的人回答：`答 #7 1`（选第 1 项）、`答 #7 问题2 A`（只答第 2 问），或 `答 #7` 后按顺序每问一行。**必须写 `答 #7`**——裸序号或裸文字会被当成普通聊天，避免聊天里随便一个「2」被当成回答。部分作答只回「还剩问题 2」，答完才回执行体；超时视为没人回答（回空答案），不会自动替你选。

## 四、会话权限条目

### 4.1 查看

`/perm`（或 `/perm show`）回三行（`src/bridge.js:16701`），其中「可选」直接来自执行体的权限目录（`permissionPresets.catalog()`），桥接不维护等级：

```text
本会话权限：完全访问（单独设置）
可选：read-only=只读 / workspace-write=工作区读写 / danger-full-access=完全访问
用法：/perm <条目名>；/perm show 只看状态。
```

### 4.2 切换

`/perm <条目名>`（或 `/perm inherit`）把条目名写进会话档案的 `permission`，随即下发 `/permission <条目名>`，让正在跑的会话立刻生效；成功后回「已切到<显示名>」，存盘成功但下发失败回「已存盘但下发失败：…」，条目不在目录里回「条目无效：<名字>」。审计记 `permission.change`（`{ key, level, by: 'command' }`）。

### 4.3 下发与回落

下发成功后在档案里写 `permissionMirror: { preset, at }` 记「此刻执行体钉的是哪一项」，并记 `permission.pin`；失败记 `permission.pin_failed`。全局默认条目（`config.permission.default`，缺省 `workspace-write`）若不在目录里，会话回落到目录默认，控制台标「已回落」，审计记 `permission.fell_back`。

## 五、紧急关闭

`/panic`（owner）与控制台 `POST /api/admin/panic`（`reason='console'`）走同一个函数（`src/bridge.js:4630`），一次做三件事：把 `config.permission.default` 改成目录里最严的条目（有 `read-only` 就用它，否则 `workspace-write`，再否则目录第一条）；把**每份会话档案**的 `permission` 都写成该条目，先前选过更高条的也会被按住；对正在跑的会话逐个重新下发。审计记 `panic`（`{ reason, permission, sessions }`）。它只收紧权限，不停止进程、不下线账号。

## 六、审计

`state/admin/audit.jsonl` 追加写 JSONL，每条带前一条的 SHA-256，形成哈希链；单文件 5MB 滚动、保留 5 份（`src/admin/audit-log.js`）。`/audit` 与 `/status` 会报告「审计哈希链：完整」或「第 N 行起不一致」——它只能**发现**篡改，不能阻止本机直接改文件。

常见事件：`permission.change`、`permission.pin`、`permission.pin_failed`、`permission.fell_back`、`panic`、`slash.blocked`、`person.updated`、`person.deleted`、`person.note_added`、`person.share_reviewed`、`owner.say`。

## 七、配置

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `admin.enabled` | `true` | 关掉后管理命令与审批回复都不处理 |
| `admin.approvalArgsMaxChars` | `600` | 审批通知里参数的最大字符数 |
| `admin.showPrivateNotes` | `false` | `/whois` 是否显示私聊来源的记忆 |
| `admins[]` | `[]` | `{ platform, account, id, name, caps, notify, exemptPassive }`；`caps` 取 `approve` / `sessions` / `scheduler` / `memory` |
