# 配置模型：三条轴与存储分层（PROFILES_MODEL）

> **状态**：✅ 现行（B0–B6 口径）。改 `profiles/`、`config.json` 或会话档案结构前先读本文；
> 文中的字段名与文件路径都可在仓库里核对，语义争议以代码为准。
>
> 一条会话最终怎么跑由**三条轴**决定：行为（`behavior`）/ 注入预设（`agentPreset`）/ 权限条目标（`permission`）。
> **行为只有一条解析链**：会话覆盖 → 平台 `platform.yml` 的 `behavior` 段 → 内核 `DEFAULT_BEHAVIOR`。
> 平台目录里两份正文各管一件事：`mechanics.md` 写「这个平台是什么样」（平台事实），`style.md` 写
> 「在这里怎么说话」（语感策略）。没有行为档案层（档案列表 / 克隆 / `usedBy` / 备份目录），
> 没有平台级 `defaultBehavior`，也没有「运行方案」层；会话档案直接持有三条轴。
> 旧的 `config/behaviors/`、`config/platform/`、`profiles/behavior-engines/`、`dsh/agent-presets/` 都已删除，没有兼容层。
>
> **源码 vs 产物**：`profiles/` 是**权威源**（人写的 yml / md / mjs），`artifacts/<agent平台>/` 是**生成或打包产物**（DSH 加载用）。
> 产物一律由该平台的适配器生成，不手改；二者的关系见 [AGENT_PLATFORM_EVOLUTION.md](./PLATFORM_AGENT_EVOLUTION.md)。
> 权限条目、守卫与审批闸门的运行期语义见 [PRESET_PERMISSION_MODEL.md](./PERMISSION_PRESET_MODEL.md)；
> 许可（一次一签）与节奏闸门的定性见 [SESSION_SUBSYSTEM.md](./SESSION_SUBSYSTEM.md) §4。

---

## 一、三条轴、存储分层与默认解析链

### 1.1 三条轴：一条会话最终怎么跑

| 轴 | 取值 | 决定什么 | 住哪 |
| --- | --- | --- | --- |
| **行为** `behavior` | `null`（跟随平台）或**覆盖对象**（`delivery` / `sticker` / `prompt` 的子集） | 说出去的方式（回执 / 命令 / 黑话）、用不用表情包、语感提示词怎么拼。**时间与节拍不在这**——触发面、节奏、在场、预算与延后回话都在平台 `scheduling` 段 | 会话档案 `behavior` → 平台 `platform.yml` 的 `behavior` 段 + 同级 `style.md` → 内核 `DEFAULT_BEHAVIOR`（`src/session/behavior.mjs`） |
| **注入预设** `agentPreset` | `inherit` / `injected` / `agent-default` | 用桥接注入的那份 `bridge` 预设，还是跑执行体自带默认预设 | 会话档案 `agentPreset`；`inherit` 取全局 `config.json` 的 `agentPreset.default`（缺省 `injected`） |
| **权限条目标** `permission` | 执行体权限目录里的条目名（`inherit` = 跟随全局） | 这个会话里工具能走到哪一档 | 会话档案 `permission`；`inherit` 取 `config.json` 的 `permission.default`（缺省 `workspace-write`）；**目录由执行体提供** |

三条轴互不推导。`agentPreset: agent-default` 的会话不装桥接预设、直接跑执行体默认预设，
但它仍然受 `qq-tool-restrict` 与 `qq-approval-gate` 约束（守卫读的是沙箱模式与会话工作目录，不是预设名）。
`permission` 只是**条目名**：桥接不定义等级、不维护条目表，只把名字透传给执行体
（`/permission <名字>`），条目自带的 `value` / `name` / `description` 由执行体给出。

行为覆盖**只存写了的字段**：缺项与 `null` 都表示「取上一层」，空对象等同不覆盖。
覆盖对象不是全量快照，平台段改了值，没写覆盖的会话下一轮就跟着变。

### 1.2 存储分层

| 层 | 回答的问题 | 存储 | 谁提供 |
| --- | --- | --- | --- |
| **用户侧平台**（user platform） | AI 在哪个聊天平台上做事（QQ、微信、B 站……）：怎么连、有哪些动作、平台长什么样、怎么说话 | `profiles/platforms/<id>/`：`platform.yml`（含 `actions` 动作声明）+ `mechanics.md` + `style.md`（后两份各带 `.default.md` 出厂副本） | 系统给接口与公共配置（`configSchema` / `vars`），平台事实、语感与动作由该平台目录提供 |
| **Agent 平台**（agent platform） | AI 跑在哪个 Agent 运行时（当前 DSH 与 ACP），以及往它注入什么 | `profiles/agent-platforms/<id>/`：`agent-platform.yml` + `tools.yml` + `adapters/`；DSH 另有 `render.yml` 与 `artifacts/dsh/qq-agent-presets/` | 系统给 `AgentPort` 契约与权限目录读取；单预设行表、产物与适配器由该平台目录提供 |
| **会话档案**（session） | 单个会话的三条轴，以及人格 / 提示词 / 模型 / 绑定 | `state/sessions/<平台>[@<账号>]/<类型>/<id>.json` | 会话级；缺省值按 §1.3 解析 |
| **范围名单**（access） | 这个会话能被动回话吗、能主动开口吗 | `state/sessions/defaults.json`（`passive` / `proactive` 两轴，各 `allow` / `deny`） | 控制台「访问与安全」；与行为无关，行为段里没有开关 |
| **运行态**（runtime） | 节奏闸门与游标这类「说到哪了」的易失状态 | `state/session-runtime.json`（每会话的 `pace` 段） | 运行期写入，可丢；丢了只影响节奏判断，不影响配置 |

会话标识只有一种写法 `<平台>[@<账号>]:<类型>:<id>`，`src/session/key.mjs` 的 `parseKey()` 是唯一解析入口，
启动期必须 `configureKeys({ platform, account, types })`；未登记的平台或类型返回 `null`，
旧写法 `group:123` / `private:456` 一律非法。平台目录里的 `<类型>` 由平台自己声明（§3.1 `conversationTypes`）。

### 1.3 默认解析链

行为是**三层**，其余两轴是**两层**；都是「第一处有值即停」。

| 项 | 第一层：会话档案 | 第二层：平台 / 全局 | 兜底 |
| --- | --- | --- | --- |
| 行为 `behavior` | 档案里的覆盖对象（只含写了的字段） | 平台 `platform.yml` 的 `behavior` 段 | 内核 `DEFAULT_BEHAVIOR`（`src/session/behavior.mjs`，冻结对象） |
| 平台机制说明 `mechanics.md` | ——（没有会话级改写） | 平台目录的 `mechanics.md` | 空块（整块不注入） |
| 语感提示词 `style.md` | 覆盖对象的 `prompt` 字段（会话级改写） | 平台目录的 `style.md`（`behavior.prompt` 指向） | 空串（不注入） |
| 注入预设 `agentPreset` | 同档案的 `agentPreset`（`inherit` / `injected` / `agent-default`） | 全局 `config.json` 的 `agentPreset.default` | `injected` |
| 权限 `permission` | 同档案的 `permission`（`inherit` / 条目名） | 全局 `config.json` 的 `permission.default` | `workspace-write`；执行体目录里没有该名字时落到目录第一项（§四 `pickPermission`） |

平台声明里没有 `behavior` 段不算故障：新装平台就是「只用内核兜底」。
`behavior` 段校验失败时沿用它上一份有效值并回报 `problems`，只有从未成功加载过才退回 `DEFAULT_BEHAVIOR`——
所以改坏了平台行为不会让某个平台突然全部沉默，会在日志里持续可见。

### 1.4 出厂副本与还原

两份正文都有出厂副本：`mechanics.md` / `mechanics.default.md`、`style.md` / `style.default.md`。
新平台第一次被读取时若缺 `.default.md`，`ensurePlatformFactory()` 会用当前正文补一份，保证「还原」总有东西可取。

| 还原什么 | 入口 | 动什么 |
| --- | --- | --- |
| 平台机制说明 | `POST /api/platform/prompts/:id/restore` | 只把 `.default.md` 抄回 `mechanics.md`，`platform.yml` 不动 |
| 语感提示词 | `POST /api/platforms/:id/behavior/restore` | 只把 `style.default.md` 抄回 `style.md`，行为字段不动 |

两份正文生效时机不同：机制说明在启动期装载，写口返回 `requiresRestart: true`，改完要重启；
语感提示词每轮按文件戳热读，改完下一轮生效。
行为字段没有「档案」这个概念，因此没有可克隆 / 可重命名的对象，也没有「被哪些会话引用」这种反查。

### 1.5 空平台兜底与三道闸

没有任何 `behavior` 段、没有 `mechanics.md`、没有 `style.md` 的平台也能跑：行为全取 `DEFAULT_BEHAVIOR`
（`src/session/behavior.mjs` 的冻结对象，字段名 / 类型 / 默认值唯一真源），机制说明是空块，语感提示词是空串。
渲染出的提示词里不得出现任何具体平台词——这条由三道闸守：

| 闸 | 脚本 | 断言 |
| --- | --- | --- |
| 文本归属 | `scripts/check-text-ownership.mjs`（`scanTextOwnership`） | 核心侧只写机制、平台侧只写事实；核心侧残留的中文【 记在冻结基线棘轮上，只降不升 |
| 出厂副本一致 | `scripts/verify-adaptation.mjs --layer repo` | 两份 `.default.md` 与正文逐字一致；`prompt.md` / `behavior.md` 等旧文件名不得存在；旧块 id `core-platform-prompt` / `core-behavior-prompt` 不得出现 |
| 空平台可跑 | `scripts/test-neutral-platform.mjs` | 只声明 `conversationTypes` 的平台也能渲染出干净提示词（无平台词、体积在上限内） |

三道闸都在 `node scripts/verify-adaptation.mjs --layer repo` 里跑；改了平台目录或提示词分块先跑它。

---

## 二、目录与文件

```
profiles/
├── platforms/                    # 用户侧：一层一个目录，新增平台不改内核
│   └── qq/
│       ├── platform.yml          # id / label / actions / prompt / segments / conversationTypes / behavior / behaviorFields / vars / configSchema
│       ├── mechanics.md          # 平台机制说明：resident + ondemand 两段（可编辑）
│       ├── mechanics.default.md  # 机制说明出厂副本（「还原」从这里取）
│       ├── style.md              # 语感提示词，与 mechanics.md 同级、热读
│       └── style.default.md      # 出厂语感（「还原」只还原这个）
├── agent-platforms/              # Agent 侧：一层一个目录（dsh 为默认 active）
│   ├── dsh/
│   │   ├── agent-platform.yml    # id / label / tools / runtime / configSchema / modelCatalog
│   │   ├── tools.yml             # Agent 模块目录（平台工具声明）
│   │   ├── render.yml            # 单预设：preset + rows（10 条）+ compaction + persona.header
│   │   └── adapters/             # 该平台的构建 / 安装 / 运行期适配器
│   │       ├── build.mjs         # planArtifacts()：渲染 → 产物文件清单（纯函数）
│   │       ├── render.mjs        # renderPresetRows / renderPresetMeta（纯函数，构建与运行期共用）
│   │       ├── install.mjs       # install()：产物装进运行时（写 profile patch / bundle 注册）
│   │       └── runtime.mjs       # 声明面：能力位 + 注入的 preset id
│   └── acp/                      # 第二实现：没有产物要渲染，只有协议适配器
│       ├── agent-platform.yml    # command / args / cwd 等 configSchema
│       ├── tools.yml             # 空（工具由 ACP 对端决定）
│       └── adapters/runtime.mjs  # 声明面：能力位（上限由对端回执收缩）
└── schemas/                      # platform / agent-platform / behavior 三份 JSON Schema

state/
├── sessions/
│   ├── defaults.json             # 范围名单（passive / proactive）
│   └── <平台>[@<账号>]/<类型>/<id>.json   # 会话档案（§3.6）
└── session-runtime.json          # 运行态：每会话的 pace 段等

artifacts/                        # 各 Agent 平台的产物根（目录名 = agent 平台 id）
└── dsh/
    └── qq-agent-presets/         # DSH bundle：presets/bridge.patch.yml + 手写守卫 mjs + package.json
```

`artifacts/dsh/qq-agent-presets/presets/bridge.patch.yml` 由 **DSH 平台的 build 适配器**
（`profiles/agent-platforms/dsh/adapters/build.mjs`）把 `render.yml` 的单预设交给渲染层
（`adapters/render.mjs`）编译成插件行后写出，入口是
`node scripts/build-artifacts.mjs dsh`（`npm run build:artifacts`）；改 `render.yml` 后要重新生成并重启 DSH。

同一目录里**手写**的文件（`qq-tool-restrict.mjs`、`qq-approval-gate.mjs`、`protected-paths.mjs`、`package.json`）
不是产物，构建不会覆盖它们 —— 生成器只写 `presets/*.patch.yml`。

安装（把产物接进 DSH 运行时：profile patch、bundle 注册、两层 junction）走
`profiles/agent-platforms/dsh/adapters/install.mjs`，入口是 `node scripts/install-agent-platform.mjs dsh <profile>`；
`node scripts/setup-dsh.mjs` 保留为兼容入口，等价于后者。ACP 没有 `render.yml`、没有 `build.mjs`、也没有产物目录：
它从不注入预设，会话总跑对端默认预设。

---

## 三、各文件字段

### 3.1 平台声明 `platform.yml`

| 键 | 含义 |
| --- | --- |
| `version` / `id` / `label` | 文件版本、平台 id（`^[a-z][a-z0-9-]{0,39}$`）、显示名 |
| `actions` | 动作面声明（§3.3）：`supports`（能力位 id → 中文标签）、`defaultOff`（默认关闭的能力位数组）、`reactions`（可挂的反应种类数组） |
| `segments` | 消息段声明（如 `at: { type: at, idKey: qq }`）：内核拼 `at` 段时按这里声明的类型与字段名走 |
| `conversationTypes` | **会话类型的名字由平台声明**：左键是标识里的第二段，右键是内核形状（只认 `group` / `direct` / `temp`）。QQ 是 `{ group: group, private: direct }` |
| `prompt` | 平台机制说明文件：`{ active: mechanics.md, default: mechanics.default.md }` |
| `behavior` | 平台默认行为：`prompt`（语感提示词文件名）+ `delivery` / `sticker` 两组表达字段（§3.2）；缺省或整段缺失都回落内核默认 |
| `scheduling` | 平台默认调度：`preset`（`social-v1` / `social-v2`）+ 键值覆盖（触发面、合批、预算、在场、冷场、投递、回合上限与延后回话）；缺省按平台能力推默认档，见 `docs/spec/SCHEDULING_SPEC.md` |
| `vars` | 提示词变量（`platform` / `displayName` / `owner`）；构建期渲染产物、运行期渲染唤醒提示词都读它，白名单外键丢弃 |
| `configSchema` | 这个平台有哪些配置项（扁平字段，`additionalProperties: true`，不设 `required`）；注册表用它判 `config_invalid`，控制台用它画表单 |

`conversationTypes` 是平台与内核的唯一接缝：新增平台只改这里，内核不认 `private` 这种叫法，只认
`direct`。`parseKey()` 用这张表把第二段翻译成形状，然后 `configureKeys({ types })` 把它钉进内核。

### 3.2 平台行为 `behavior` 段与 `style.md`

`behavior` 段只写两组字段（**表达面**：怎么说、用不用表情），**字段名与默认值以内核 `DEFAULT_BEHAVIOR` 为准**：

| 组 | 管什么 | 典型字段 |
| --- | --- | --- |
| `delivery` | 说出去的方式 | `ack`（回执）、`commands`（斜杠命令直执）、`slang`（黑话注入范围） |
| `sticker` | 表情包：总开关、提醒概率、参考条数与换批轮次 | `enabled` / `nudgeChance`（0–1，只管提醒）/ `samplePerTurn`（0–30，0 = 不给参考）/ `sampleEveryWakes`（1–30，每几轮换一批） |
| `platform` | **平台自定义字段**（由同级 `behaviorFields:` 声明，内核只校验类型与表单） | 声明什么就是什么，如 `replyStyle` / `voiceTag` |

**平台自定义字段**：平台在 `platform.yml` 里用 `behaviorFields:` 声明本平台才有的字段，值写在
`behavior.platform.<name>`；控制台把它们渲染在声明里 `group` 指定的那张卡里（QQ 的收藏项并进「表情包」），
`requires: { capability / event / conversationType }` 不满足时连字段都不出现。声明写错只记问题、
按「没有自定义字段」继续跑，不清空整个平台的语感配置（细节见 `docs/spec/PLATFORM_PAGES.md` §3.4b）。

**时间与节拍不属于行为段**：什么消息能叫起回合（`trigger.*`）、首条延迟与冷却（`pacing.*`）、冷场试探（`spin.*`）、
在场连续性（`presence.*`）、回合上限与延后回话（`turn.*`）、出站分条与规模（`delivery.*`）、唤醒预算与发言上限（`budget.*`）都在平台调度的
`scheduling` 段（键表见 `docs/spec/PLATFORM_PAGES.md` §2，实现见 `src/scheduling/config.mjs`）。改语感只动 `behavior`，
改节拍只动 `scheduling`，两边不重叠。
延后回话现在是 `scheduling.turn.deferred`：默认 `enabled: true` / `minQuietMs: 0` / `maxQuietMs: 600000`；QQ 平台把它收紧成 60000 / 600000。
它是 `turn_finish(terminal=deferred)` 的硬边界，参数语义见 `docs/spec/MESSAGE_PACING.md` §7。

`behavior.prompt` 指向语感提示词文件（默认 `style.md`），它与 `mechanics.md` 同级、**每轮按文件戳热读**：
改完下一轮生效，不需要重启。文件里的 `<!-- section: … -->` 标记在读取时剥掉。

两份正文分工固定：`mechanics.md` 讲「这是什么平台」（场景、认人、内容形态、平台限制），`style.md` 讲
「用这个平台时怎么说话」（语感与策略）。注入时是两块独立的提示词（`core-mechanics` / `core-style`），互不覆盖。

`behavior` 段与 `style.md` 在控制台「平台详情 › 行为与提示词」一处编辑
（`GET/PUT /api/platforms/:id/behavior`），`writePlatformBehavior` 会同时写 `platform.yml` 的 `behavior`
段与语感提示词文件；还原按钮只从 `style.default.md` 复制提示词。
机制说明走另一个读口：`GET/PUT /api/platform/prompts/:id`（带 `?section=resident|ondemand|full` 可预览单层）。

### 3.3 平台动作声明 `actions` 段

动作面只住平台声明：`platform.yml` 的 `actions` 段写 `supports`（能力位 id → 中文标签）、`defaultOff`
（默认关闭的能力位数组）与 `reactions`（可挂的反应种类数组）。动作 `requires` 的能力位必须出现在
`supports` 里，否则那个动作不会被注册。内核用 `readPlatformActions()` 读它，`src/actions/registry.mjs`
据此声明核心组与平台组；控制台在「平台配置 → 某个平台 → 能力清单」按同一份声明列出每个动作的来源与
启停状态。`config.json` 里没有逐工具开关。

### 3.4 Agent 平台 `agent-platform.yml`

```yaml
version: 1
id: dsh
label: DeepSeek Harness
tools: tools.yml              # Agent 模块目录（相对本目录）
runtime: adapters/runtime.mjs # 声明面模块
modelCatalog: {}              # 可选：平台自描述的模型目录（只读元数据）
configSchema: {}              # 扁平字段表，控制台画表单、注册表校 config_invalid
```

`agent-platform.yml` 只放身份、目录元信息与 `configSchema` / `modelCatalog`；权限条目、工具放行都不在这里声明。

### 3.5 单预设 `render.yml`（仅 DSH）

`preset`（`name` / `description` / `order`）+ `rows` + `compaction` + `persona.header`。
`rows` 共 10 条，顺序即 cordis 装配顺序（`compaction` 是 group，展开后 13 条装配项）：

| # | 行 id | 模块 | 备注 |
| --- | --- | --- | --- |
| 1 | `persona` | `@deepseek-ai/dsh-persona` | `prefix: '${persona}'`，正文来自 `persona.header` |
| 2 | `tool-pwsh` | `@deepseek-ai/dsh-tool-pwsh` | 本地命令；能不能执行由执行体沙箱裁决 |
| 3 | `tool-fs` | `@deepseek-ai/dsh-tool-fs` | 文件读写 |
| 4 | `tool-fs-search` | `@deepseek-ai/dsh-tool-fs-search` | `sampleOverCapGlobResults: false` |
| 5 | `tool-jobs` | `@deepseek-ai/dsh-tool-jobs` | 后台作业 |
| 6 | `tool-ask-user` | `@deepseek-ai/dsh-tool-ask-user` | 提问工具 |
| 7 | `tool-todo` | `@deepseek-ai/dsh-tool-todo` | `allowParallelInProgress: true` |
| 8 | `qq-tool-restrict` | `qq-agent-presets/qq-tool-restrict.mjs` | 注册期摘除派生 / 集成类工具，执行期按沙箱模式与会话工作目录判定 |
| 9 | `qq-approval-gate` | `qq-agent-presets/qq-approval-gate.mjs` | `tools/pre-execute` 上按沙箱模式派生 allow / ask / deny |
| 10 | `compaction` | `cordis:group` | 子行 `compaction-basic` / `command-compact` / `tool-result-pruner`，阈值来自 `compaction` 段 |

桥接**不挂** DSH 内置 `tool-web`：联网统一走 `src/mcp/bridge.mjs` 的 `web_search` / `web_fetch`（已做 SSRF 加固）——
少一条行就少一条「谁都能直接抓外网」的路径，也是群聊会话唯一需要的联网口子。

- 占位符：字符串值恰好等于 `${...}` 时整体替换（保留类型）；出现在句子中间时做文本插值。
  可用 `${compaction.thresholdChars}` / `${compaction.headChars}` / `${compaction.tailChars}` / `${persona}`。
- `persona.header` 里**不得**出现「群聊 / 运维」「只读 / 完全访问」这类按会话变化的事实——那些由唤醒提示词的
  `core-safety` 块在运行期按会话现值生成（`src/runtime/safety-prompt.mjs`）。
- 行里的 `persona` 与 `qq-tool-restrict` 不允许缺失，行 id 必须唯一，插件说明符必须是裸包名
  （`qq-agent-presets/qq-tool-restrict.mjs`；`./x.mjs` 会被按 profile 目录解析而装不上）。
- ACP 侧没有这份文件：它不注入预设，`listPresets()` 动态读对端清单。

### 3.6 会话档案 `state/sessions/<平台>[@<账号>]/<类型>/<id>.json`

`SESSION_DIR_VERSION = 4`（`src/session/directory.mjs`）。路径由 `keyPath()` 从规范 key 推出
（`qq/group/123.json`、`qq@napcat/group/123.json`）——账号进路径，同一平台两个账号的同号群不会写进同一份档案。

| 字段 | 取值 | 说明 |
| --- | --- | --- |
| `version` | `4` | 目录版本；旧档案由 `normalizeProfile` 归一 |
| `key` | `<平台>[@<账号>]:<类型>:<id>` | 规范写法，必须与路径一致，否则整份档案作废 |
| `displayName` | 字符串 | 控制台展示名 |
| `behavior` | `null` 或覆盖对象 | 行为轴：`null` = 跟随平台；对象只含写了的字段（§1.1） |
| `agentPreset` | `inherit` / `injected` / `agent-default` | 注入预设轴；老档案 `capability: 'direct'` 读出来翻译成 `agent-default` |
| `permission` | `inherit` / 执行体条目名 | 权限轴 |
| `permissionMirror` | `{ preset, at }` 或 `null` | 只用于漂移判断，不参与生效值 |
| `persona` | `{ mode, name }` | 人格选择 |
| `workspace` | `{ id }` 或 null | 会话绑定的工作区；`null` 表示跟随默认 |
| `prompt` | `{ initialText, updatedAt }` | 会话级初始提示词 |
| `wake` | `{ config }` | 旧调度覆盖，保留字段；现行触发条件在平台的 `scheduling.trigger.events` |
| `model` | `{ provider, model, reasoning }` 或 `null` | 模型与思考强度 |
| `binding` | `{ agentRef, fingerprint, status, checkedAt, createdAt }` | Agent 绑定与指纹（执行体的工作区 id 只在进程内缓存） |
| `updatedAt` | ISO 时间 | 最后写入时间 |

`applyPatch` 只覆盖 `displayName` / `agentPreset` / `behavior` / `permission` / `permissionMirror` /
`persona` / `workspace` / `prompt` / `wake` / `model` / `binding`，`version` 与 `key` 不可改。
写坏的覆盖对象只丢覆盖本身，不会让整份会话档案读不出来。

---

## 四、代码接口

| 能力 | 模块 |
| --- | --- |
| 会话标识 | `src/session/key.mjs`：`configureKeys` / `parseKey` / `canonicalKey` / `normalizeKey` / `keyFor` / `shapeOfKey` / `KERNEL_SHAPES` |
| 平台与动作目录 | `src/platforms/index.mjs`：`listPlatforms` / `loadPlatform` / `readPlatformActions` / `readPlatformConversationTypes` / `readPlatformSegments` / `listAgentPlatformDirs` / `readAgentPlatformTools` / `readAgentPlatformSurface` / `PLATFORM_TOOL_RISKS` |
| 平台行为与语感 | `src/platforms/index.mjs`：`readPlatformBehavior` / `writePlatformBehavior` / `restorePlatformBehavior`（读盘、剥 section 标记、失败沿用上一份有效值） |
| 行为合并 | `src/session/behavior.mjs`：`DEFAULT_BEHAVIOR` / `BEHAVIOR_GROUPS` / `normalizeBehavior` / `normalizeBehaviorOverride` / `mergeBehavior` / `behaviorFieldSpecs` / `behaviorToFlat` / `behaviorPatchFromFlat` / `applyBehaviorPatch` |
| 范围名单 | `src/session/access.mjs`：`ACCESS_AXES` / `ACCESS_MODES` / `parseAccessEntry` / `resolveAccess` / `resolveAccessSummary` |
| 会话档案 | `src/session/directory.mjs`：`SESSION_DIR_VERSION` / `keyPath` / `createProfile` / `normalizeProfile` / `applyPatch` / `loadSessionDirectory` |
| 运行态 | `src/session/store.mjs`：`loadSessionState` / `saveSessionState`（`state/session-runtime.json`，含每会话 `pace`） |
| 节奏闸门 | `src/session/pace.mjs`：`paceVerdict` / `noteSpoken` / `noteSkipped` / `paceStateOf` |
| 许可 | `src/session/admission.mjs`：`openTurn` / `checkSend` / `currentGrant` / `releaseTurn` / `bumpGeneration` |
| 执行指纹 | `src/session/policy.mjs`：`createSessionPolicy` / `policyOf` |
| 权限条目 | `src/session/permission.mjs`：`INHERIT_PERMISSION` / `normalizePermissionConfig` / `normalizeSessionPermission` / `resolvePermission` / `pickPermission` / `pickPanicPermission` / `permissionText` |
| 平台机制说明 | `src/user-side/prompt.mjs`：`readPlatformPrompt` / `writePlatformPrompt` / `restorePlatformPrompt` / `parsePlatformPrompt` / `promptSectionText` / `deliveredMechanicsText` / `PROMPT_SECTIONS` / `DELIVERED_PROMPT_SECTIONS` |
| 提示词模板 | `src/runtime/prompt-texts/registry.mjs`：`PROMPT_TEXT_IDS` / `KNOWN_VARIABLES` / `createPromptTexts` / `renderPromptText`（`{{var}}` 与 `<!-- if:x -->` 条件段，未登记变量加载时报错、未赋值变量渲染时报错） |
| 出厂副本 | `src/profiles/factory.mjs`：`hasFactory` / `listFactoryIds` / `readFactoryText` / `copyFactory`（目录名 `.defaults`） |
| 目录常量 | `src/profiles/paths.mjs`：`PROFILES_ROOT` / `PLATFORMS_ROOT` / `AGENT_PLATFORMS_ROOT` / `SCHEMAS_ROOT` / `platformDir(id)` / `agentPlatformDir(id)` |
| 平台话术渲染 | `src/runtime/prompt-compose.mjs`：`DEFAULT_PROMPT_VARS` / `PROMPT_VAR_KEYS` / `normalizePromptVars` / `renderPlatformPrompt` |
| 平台适配器发现 | `scripts/agent-platform-adapters.mjs`：`ADAPTER_KINDS` / `adapterFile` / `listAgentPlatforms` / `loadAdapter` / `normalizeArtifactFiles`。**约定优于声明**：只看 `profiles/agent-platforms/<id>/adapters/<kind>.mjs` 存不存在，不读 `agent-platform.yml` |
| 产物构建调度 | `scripts/build-artifacts.mjs`：`buildArtifacts({targets, check})`。遍历平台 → 调 `planArtifacts()` → 校验路径/去重 → 写盘；`--check` 只比对不写（漂移即非零退出） |
| 产物安装调度 | `scripts/install-agent-platform.mjs`：`installAgentPlatform({agentPlatform, profile})`。**先 build 再 install**，避免装到旧产物 |
| 运行期适配器 `runtime.mjs` | `profiles/agent-platforms/<id>/adapters/runtime.mjs` 是**声明面**：能力位、注入的 preset id、`permissionCommandSucceeded` 等纯常量与纯函数，**不得 import `src/`**。协议面（RPC 客户端、鉴权、事件解包）在 `src/agent-side/adapters/<id>/`，由 `src/agent-side/builtin.mjs` 拼装后注册；内核只经 `src/agent-side/runtime.mjs` 的 `agentRuntime()` 调用 |

产物链路自检：`npm run verify:artifacts`（产物未漂移）、`npm run test:artifact-pipeline`（发现/校验/幂等/mock 平台隔离）。
行为字段的契约以 `DEFAULT_BEHAVIOR`（冻结对象，字段名 / 类型 / 默认值唯一真源）与
`profiles/schemas/behavior.schema.json` 为准；平台声明与 Agent 平台声明各有一份 schema 在 `profiles/schemas/`。

> `scripts/check-profiles.mjs` 的断言清单仍按「行为引擎 / 行为类型 / 行为档案」三件套写的，
> 0.4.2 删掉 `src/behaviors/` 后它已无法运行（`ERR_MODULE_NOT_FOUND`），属于代码侧待补项，不是本文的配置模型。

### 适配器契约（P1）

`profiles/agent-platforms/<id>/adapters/build.mjs`：

```js
export const agentPlatform = 'dsh';                                   // 必须等于所在目录名
export function planArtifacts({ repoRoot }) {                         // 纯函数：不读环境、不写盘
  return { files: [{ path: path.join(repoRoot, 'artifacts/dsh/…'), content: '…' }] };
}
```

`profiles/agent-platforms/<id>/adapters/install.mjs`：

```js
export const agentPlatform = 'dsh';
export async function install({ repoRoot, profile, env, log }) {     // 失败抛错，不 process.exit
  return { profile, runtimeHome, bundles: ['qq-agent-presets', 'qq-mode-console'] };
}
```

`profiles/agent-platforms/<id>/adapters/runtime.mjs`：运行期只读描述，**同步、纯常量 + 纯函数**
（启动时由 `src/agent-side/builtin.mjs` 同步 import）：

```js
export const agentPlatform = 'dsh';
export const id = 'dsh';
export const label = 'DeepSeek Harness';
export const AGENT_PRESET_ID = 'bridge';                              // 桥接注入的 preset id
export const capabilities = Object.freeze(['session', 'rename', 'permission', 'models', 'settings', 'workspace', 'events', 'compact']);
export function permissionCommandSucceeded(result, wanted) {}
```

`capabilities` 是**声明面**（控制台展示与降级判断）：前七项与 `AgentPort` 能力位同名，
`events` 是事件流订阅（不属于调用面），`maintenance` 故意不声明（DSH 没有重建/自愈的 RPC）。
ACP 的声明面同形，`capabilities` 是 `['session', 'permission', 'models', 'events']` 并作为**上限**
（对端没声明 `session/close` 就没有 archiveSession）；`permissionCommandSucceeded` 按
`{ ok, modeId }` 判定，因为没有回执可读。
`AgentPort` 自己的能力位、核心方法与返回值形状见 [PLATFORM_UNIFICATION.md](../design/PLATFORM_UNIFICATION.md) §5.1。

内核侧只认接口，不认平台名：`src/agent-side/runtime-registry.mjs`（中立、零平台名、fail-closed 抛错）负责登记与转发，`src/agent-side/builtin.mjs` 是**唯一**允许写具体平台目录的装配点，`src/admin/agent-permission.js` 只做转发。`verify:repo` 会钉住这条边界：`src/` 不得出现具体平台名，也不得在 `builtin.mjs` 之外装配平台。

新增一个 Agent 平台 = 加一个 `profiles/agent-platforms/<id>/` 目录并实现这三个文件（有产物才需要 `build.mjs`）；
调度器无需改动。调度器刻意**不 import `src/`**（只依赖 Node 内置模块），这样离线夹具只要拷 `scripts/` 子集 + `profiles/` 整棵就能跑。
运行时同理：换 Agent 平台只需改 `src/agent-side/builtin.mjs` 的一行 import，内核其余文件不动。

---

## 五、已删除的旧结构

| 旧位置 | 现在 |
| --- | --- |
| `config/behaviors/*.yml` | 已删除：行为由平台 `platform.yml` 的 `behavior` 段 + `style.md` + 会话覆盖承担 |
| `config/platform/<id>.yml`（含 `prompt`） | `profiles/platforms/qq/mechanics.md` + `mechanics.default.md` |
| `profiles/behavior-engines/<engine>.yml`（字段表 + 默认值） | 已删除：默认值只在 `src/session/behavior.mjs` 的 `DEFAULT_BEHAVIOR` 一处 |
| `profiles/platforms/<id>/behavior-types/`（行为类型注册表） | 已删除：类型名不再存在，只有一条行为链 |
| `profiles/platforms/<id>/behaviors/`（行为档案 + `.defaults/` + 克隆 / `usedBy` / 备份目录） | 已删除：会话只写覆盖对象，没有可被引用的档案对象 |
| 平台条目级 `defaultBehavior` | 已删除：平台默认就是 `platform.yml` 的 `behavior` 段，没有「新建会话挂哪份档案」这层选择 |
| `mode` / `engine` / `reserved` / `reserved2` / `effectiveMode` | 已删除：只有一条管道，执行指纹恒为 `["session", preset, model?]` |
| `dsh/agent-presets/agent-*`（能力产物） | `artifacts/dsh/qq-agent-presets/presets/bridge.patch.yml`（单预设） |
| `dsh/agent-presets/qq-*`（DSH preset 源） | `profiles/agent-platforms/dsh/render.yml` 的 `rows` 行模板 |
| `profiles/agent-platforms/dsh/agents/<id>/`（多预设目录） | 同上：桥接只有一份预设，预设 id 固定为 `bridge` |
| 五份 `presets/*.patch.yml`（chat / chat-v2 / readonly / workspace / full） | 合并为 `presets/bridge.patch.yml` 一份 |
| `profiles/capabilities/`、`profiles/agent-platforms/<id>/capabilities/`、`src/capabilities/` | 已删除：权限条目由执行体提供，桥接只存条目名与 `permission.default` |
| `config.json` 的 `capabilities` / `defaultCapability` | 已删除：会话档案直接记三条轴 |
| `config.json` 的 `behavior.default` | 已删除：没有全局默认行为，回落链的终点是内核 `DEFAULT_BEHAVIOR` |
| `config.json` 的 `runtime.plans[]` | 已删除：三条轴直接记在会话档案里，不再有方案层 |
| `config.json` 的 `tools`（38 键） | 平台声明 `profiles/platforms/<id>/platform.yml` 的 `actions` 段（`defaultOff` 里的能力位默认关闭） |
| `config.json` 的 `role.maxInjectChars` / `limits.personaInjectChars` | `config.promptBlocks['core-persona'].maxChars`（注入块页） |
| `state/social-v2.json` | `state/session-runtime.json`（会话运行态，含 `pace` 段） |
| `profiles/plans/*.yml`（运行方案整层） | 已删除：行为进会话档案的 `behavior`，预设进 `agentPreset`，权限进 `permission` |

启动时桥接会把 `behavior.default`、`runtime.plans`、`role.maxInjectChars`、`limits.personaInjectChars`
从 `config.json` 里清掉并写回（日志会说明）；旧档案的三态准入（`access` / `blocked`）由
`src/session/access-migrate.mjs` 翻译成两轴名单后删除 `legacyAccess`。

---

## 六、相关文档

- [SESSION_SUBSYSTEM.md](./SESSION_SUBSYSTEM.md)：会话标识、准入（范围 / 许可 / 节奏）、行为解析与执行指纹
- [PRESET_PERMISSION_MODEL.md](./PERMISSION_PRESET_MODEL.md)：单预设产物、三条轴、权限条目透传、守卫与闸门
- [MESSAGE_PACING.md](./MESSAGE_PACING.md)：唤醒时机、合批窗口、双桶预算、回合收尾与三条运维命令
- [AGENT_PLATFORM_EVOLUTION.md](./PLATFORM_AGENT_EVOLUTION.md)：Agent 平台适配层的目录分工与渲染层不变式
- [FOLDER_MAP.md](./FOLDER_MAP.md)：目录地图
- [INJECTION_PROFILE_CONFIG.md](../design/PROFILE_INJECTION_CONFIG.md)：注入块与提示词拼接
- [archive/models/GLOBAL_CONFIG.md](../archive/models/GLOBAL_CONFIG.md)：三层配置与 `config.json` 键表（历史对照）
