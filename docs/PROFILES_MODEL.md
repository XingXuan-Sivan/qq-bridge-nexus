# 配置模型：三条轴与存储分层（PROFILES_MODEL）

> **状态**：✅ 现行权威（2026-11-20）。改 `profiles/`、`config.json` 或会话档案结构前先读本文；
> 文中的字段名与文件路径都可在仓库里核对，语义争议以代码为准。
>
> 一条会话最终怎么跑由**三条轴**决定：行为（`behavior`）/ 注入预设（`agentPreset`）/ 权限条目标（`permission`）。
> 轴是语义分类，§一 的表说明**取值存在哪**：桥接的“配置”只剩一条主链
> **用户侧平台 → 行为档案 / Agent 平台 → 单预设产物 → 会话档案三条轴**，
> 没有「运行方案」这一层，也没有桥接自维护的权限档位层——会话档案直接持有三条轴。
> 旧的 `config/behaviors/`、`config/platform/`、`dsh/agent-presets/` 三处存储已删除，没有兼容层。
>
> **源码 vs 产物**：`profiles/` 是**权威源**（人写的 yml / md / mjs），`artifacts/<agent平台>/` 是**生成或打包产物**（DSH 加载用）。
> 产物一律由该平台的适配器生成，不手改；二者的关系见 [AGENT_PLATFORM_EVOLUTION.md](AGENT_PLATFORM_EVOLUTION.md)。
> 权限条目、守卫与审批闸门的运行期语义见 [PRESET_PERMISSION_MODEL.md](PRESET_PERMISSION_MODEL.md)。

---

## 一、三条轴、存储分层与默认解析链

### 1.1 三条轴：一条会话最终怎么跑

| 轴 | 取值 | 决定什么 | 住哪 |
| --- | --- | --- | --- |
| **行为** `behavior` | `inherit` / `none` / `social-v1` / `social-v2` / … | 回合怎么被驱动、话术风格 | 会话档案 `behavior` → `profiles/platforms/<id>/behaviors/`；`inherit` 取用户平台条目的 `defaultBehavior` |
| **注入预设** `agentPreset` | `inherit` / `injected` / `agent-default` | 用桥接注入的那份 `bridge` 预设，还是跑执行体自带默认预设 | 会话档案 `agentPreset`；`inherit` 取全局 `config.json` 的 `agentPreset.default`（缺省 `injected`） |
| **权限条目标** `permission` | 执行体权限目录里的条目名（`inherit` = 跟随全局） | 这个会话里工具能走到哪一档 | 会话档案 `permission`；`inherit` 取 `config.json` 的 `permission.default`（缺省 `workspace-write`）；**目录由执行体提供** |

三条轴互不推导。`agentPreset: agent-default` 的会话不装桥接预设、直接跑执行体默认预设，
但它仍然受 `qq-tool-restrict` 与 `qq-approval-gate` 约束（守卫读的是沙箱模式与会话工作目录，不是预设名）。
`permission` 只是**条目名**：桥接不定义等级、不维护条目表，只把名字透传给执行体
（`/permission <名字>`），条目自带的 `value` / `name` / `description` 由执行体给出。

### 1.2 存储分层

| 层 | 回答的问题 | 存储 | 谁提供 |
| --- | --- | --- | --- |
| **用户侧平台**（user platform） | AI 在哪个聊天平台上做事（QQ、微信、B 站……）：怎么连、有哪些平台工具、怎么说话 | `profiles/platforms/<id>/`（`platform.yml` + `tools.yml` + `prompt.md` + `behavior-types/` + `behaviors/`） | 系统给接口与公共配置（`configSchema` / `vars`），具体工具、话术、档案类型由该平台目录提供 |
| **行为引擎 / 行为档案**（behavior） | 在这个平台上“怎么表现”（一代仿真 / 二代仿真 / 别的风格） | 引擎 `profiles/behavior-engines/<engine>.yml`（字段清单 + 默认值）；档案 `profiles/platforms/<id>/behaviors/*.yml`（`config` 是保存时的全量快照） | 引擎定义由系统提供，档案作者只改取值与文案（内置两份，可增删）；在「平台 › 详情 › 行为」里改，没有整页 |
| **Agent 平台**（agent platform） | AI 跑在哪个 Agent 运行时（当前 DSH 与 ACP），以及往它注入什么 | `profiles/agent-platforms/<id>/`：`agent-platform.yml` + `tools.yml` + `adapters/`；DSH 另有 `render.yml` 与 `artifacts/dsh/qq-agent-presets/` | 系统给 `AgentPort` 契约与权限目录读取；单预设行表、产物与适配器由该平台目录提供 |
| **会话档案**（session） | 单个会话的三条轴，以及人格 / 提示词 / 唤醒 / 模型 / 绑定 | `state/sessions/<platform>/<kind>/<id>.json` | 会话级；缺省值按 §1.3 解析 |

「内置」= 目录里同时存在 `<id>.yml` 与 `.defaults/<id>.yml`：有副本的就是内置（只能克隆、可以重置），
没有副本的就是自定义（只能删）。行为档案、平台话术同一套判定；控制台的重置按钮只对内置项出现，
点击即把副本复制回正式文件。Agent 平台只有一份预设，没有「克隆 / 新建预设」这回事。

### 1.3 默认解析链（两层）

会话档案不写某一项时，按下面的顺序取值，第一处有值即停：

| 项 | 会话档案 | 全局 / 条目 | 兜底 |
| --- | --- | --- | --- |
| 行为 `behavior` | `state/sessions/<platform>/<kind>/<id>.json` 的 `behavior`（`inherit` / `none` / 档案 id） | 用户平台条目 `config.json` 的 `platforms.users.<id>.defaultBehavior`（空 = 不挂行为） | `none`（聊天模式，不挂行为） |
| 注入预设 `agentPreset` | 同档案的 `agentPreset`（`inherit` / `injected` / `agent-default`） | 全局 `config.json` 的 `agentPreset.default` | `injected` |
| 权限 `permission` | 同档案的 `permission`（`inherit` / 条目名） | 全局 `config.json` 的 `permission.default` | `workspace-write`；执行体目录里没有该名字时落到目录第一项（§四 `pickPermission`） |

`defaultBehavior` 是**条目级键**，与 `enabled` 同级、不进 `options`：它描述「这个平台新建的会话挂哪份行为档案」，
不是全局唯一值。会话 key 的首段就是用户平台 id，所以「按平台」不需要额外索引。
没有 `state/runtime.json` 运行时指针，也没有全局「切换方案」接口。

---

## 二、目录与文件

```
profiles/
├── behavior-engines/             # 行为引擎：字段清单与默认值的唯一真源
│   ├── v1.yml
│   └── v2.yml
├── platforms/                    # 用户侧：一层一个目录，新增平台不改内核
│   └── qq/
│       ├── platform.yml          # id / label / note / vars / configSchema（字段字典见 §三）
│       ├── tools.yml             # 平台工具目录（flag、宿主工具名、风险、defaultOff）
│       ├── prompt.md             # 平台话术（可编辑）
│       ├── prompt.default.md     # 出厂话术（「还原」从这里取）
│       ├── behavior-types/
│       │   ├── social-v1.yml     # 类型：label / platform / engine / fields（按名覆盖）
│       │   └── social-v2.yml
│       └── behaviors/
│           ├── .defaults/        # 出厂副本：只有文案，字段默认值来自引擎
│           ├── social-v1.yml     # 一代仿真（kind: social-v1，config 全量）
│           └── social-v2.yml     # 二代仿真（kind: social-v2，config 全量）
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

### 行为引擎 `behavior-engines/<engine>.yml`

```yaml
engine: v2
label: 二代仿真
fields:
  - name: wake_backlogEnabled        # 下划线段数 = 嵌套深度：config.wake.backlogEnabled
    type: switch                     # switch / number / select / list / text
    label: 堆积触达
    default: true
    section: 投递节奏
```

- 字段清单、控件类型、取值域、默认值只写在这里：平台行为类型按名字覆盖文案，实例档案存「默认值 + 覆盖」的全量快照。
- 新增引擎 = 加一份 yml；新增平台行为类型 = 加一份只写 `label` / `platform` / `engine` / `fields` 的 yml，不抄字段表。
- 调度策略的默认值也从这里取（`groupDefaults(engine, 'wake')` 注入 `resolveSchedulingPolicy`），代码里没有第二份数字。

### 行为档案 `behaviors/<id>.yml`

```yaml
version: 1
platform: qq
kind: social-v1       # 必须是 behavior-types/ 里注册的类型；engine 决定用哪套字段与解析
label: 一代仿真
description: 单人设、短回复，适合小群
prompt: |             # 行为提示词（和档案同一次保存）
  …
config: {}            # 全量快照：每个字段都有值，保存时按引擎默认值补齐
```

- `kind` 由平台提供：类型定义在 `behavior-types/<id>.yml`（`label` / `platform` / `engine` / `fields` 覆盖），档案只引用类型 id。
- 顶层只允许 `version/platform/kind/label/description/prompt/config`；不在类型注册表里的 `kind` 一律报错，没有别名兜底。
- 出厂副本 `.defaults/<id>.yml` 只放 `version/platform/kind/label/description/prompt`，不存 `config`——字段默认值归引擎；「重置」= 复制副本 + 按引擎材料化。
- 新建档案时选的是「平台 + 类型」，同一类型下可以有多份档案（如 `social-v1`、`social-v2` 都是内置类型各一份）。

### Agent 平台 `agent-platform.yml`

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

### 单预设 `render.yml`（仅 DSH）

```yaml
version: 1
preset:                       # DSH 预设列表要的元信息
  name: "QQ 桥接 Agent"
  description: "QQ 桥接注入的通用 Agent：工具面固定，按会话当前权限由守卫与审批闸门放行。"
  order: 10
rows:                         # 顺序即 cordis 装配顺序；id 唯一，module 必须是裸说明符
  - id: persona
    module: '@deepseek-ai/dsh-persona'
    config: { prefix: '${persona}' }
  - id: tool-pwsh
    module: '@deepseek-ai/dsh-tool-pwsh'
  …                           # 共 10 条，见下表
compaction:                   # 上下文压缩阈值：单档
  thresholdChars: 50000
  headChars: 45000
  tailChars: 2000
persona:
  header: |-                  # 只写对所有会话都成立的文本
    You are an assistant deployed behind the QQ bridge.
    …
```

固定行表（`rows` 共 10 条，顺序即装配顺序；`compaction` 是 group，展开后 13 条装配项）：

| # | 行 id | 模块 | 备注 |
| --- | --- | --- | --- |
| 1 | `persona` | `@deepseek-ai/dsh-persona` | `prefix: '${persona}'`，正文来自 `persona.header` |
| 2 | `tool-pwsh` | `@deepseek-ai/dsh-tool-pwsh` | 本地命令；实际放行由守卫按沙箱模式判定 |
| 3 | `tool-fs` | `@deepseek-ai/dsh-tool-fs` | 文件读写 |
| 4 | `tool-fs-search` | `@deepseek-ai/dsh-tool-fs-search` | `sampleOverCapGlobResults: false` |
| 5 | `tool-jobs` | `@deepseek-ai/dsh-tool-jobs` | 后台作业 |
| 6 | `tool-ask-user` | `@deepseek-ai/dsh-tool-ask-user` | 提问工具 |
| 7 | `tool-todo` | `@deepseek-ai/dsh-tool-todo` | `allowParallelInProgress: true` |
| 8 | `qq-tool-restrict` | `qq-agent-presets/qq-tool-restrict.mjs` | 注册期摘除派生 / 集成类工具，执行期按沙箱模式与会话工作目录判定 |
| 9 | `qq-approval-gate` | `qq-agent-presets/qq-approval-gate.mjs` | `tools/pre-execute` 上按沙箱模式派生 allow / ask / deny |
| 10 | `compaction` | `cordis:group` | 子行 `compaction-basic` / `command-compact` / `tool-result-pruner`，阈值来自 `compaction` 段 |

桥接**不挂** DSH 内置 `tool-web`：联网统一走 `src/mcp-web-search-safe.js`（已做 SSRF 加固）——
少一条行就少一条「谁都能直接抓外网」的路径，也是群聊会话唯一需要的联网口子。

- 占位符：字符串值恰好等于 `${...}` 时整体替换（保留类型）；出现在句子中间时做文本插值。
  可用 `${compaction.thresholdChars}` / `${compaction.headChars}` / `${compaction.tailChars}` / `${persona}`。
- `persona.header` 里**不得**出现「群聊 / 运维」「只读 / 完全访问」这类按会话变化的事实——那些由唤醒提示词的
  `core-safety` 块在运行期按会话现值生成（`src/runtime/safety-prompt.mjs`）。
- 行里的 `persona` 与 `qq-tool-restrict` 不允许缺失，行 id 必须唯一，插件说明符必须是裸包名
  （`qq-agent-presets/qq-tool-restrict.mjs`；`./x.mjs` 会被按 profile 目录解析而装不上）。
- ACP 侧没有这份文件：它不注入预设，`listPresets()` 动态读对端清单。

### 平台 / Agent 平台的声明面字段

`platform.yml`、`agent-platform.yml` 放身份与目录元信息（`id` / `label` / 目录项）与下面两个声明面字段；平台工具目录在 `tools.yml`，Agent 模块目录在 `agent-platforms/<id>/tools.yml`。

| 键 | 位置 | 含义 |
| --- | --- | --- |
| `vars` | 仅 `platform.yml` | 提示词变量（`platform` / `displayName` / `owner`）。构建期渲染产物、运行期渲染唤醒提示词都读它；白名单外键丢弃 |
| `configSchema` | 两侧 yml | 这个平台有哪些配置项。统一注册表用它判 `config_invalid`，控制台用它画表单。字段是**扁平**的（不写 `transport.` / `endpoint.` 前缀），`additionalProperties: true`，不设 `required` |

`listAgentPlatforms()` 每项只有 `{ id, label, capabilities, configSchema, modelCatalog, owner, source, issues }`：
权限条目与提示词通道都不在声明面上。

### 会话档案 `state/sessions/<platform>/<kind>/<id>.json`

`SESSION_DIR_VERSION = 4`（`src/session/directory.mjs`）。字段：

| 字段 | 取值 | 说明 |
| --- | --- | --- |
| `version` | `4` | 目录版本；旧档案由 `normalizeProfile` 归一 |
| `key` | `<platform>:<kind>:<id>` | 目录与路由的主键 |
| `displayName` | 字符串 | 控制台展示名 |
| `behavior` | `inherit` / `none` / 档案 id | 行为轴 |
| `agentPreset` | `inherit` / `injected` / `agent-default` | 注入预设轴；缺省按旧 `capability === 'direct'` 归一到 `agent-default`、否则 `injected` |
| `permission` | `inherit` / 执行体条目名 | 权限轴 |
| `permissionMirror` | `{ preset, at }` 或 `null` | 只用于漂移判断，不参与生效值 |
| `persona` | `{ mode, name }` | 人格选择 |
| `prompt` | `{ initialText, updatedAt }` | 会话级初始提示词 |
| `wake` | `{ config }` | 唤醒配置 |
| `model` | `{ provider, model, reasoning }` 或 `null` | 模型与思考强度 |
| `binding` | `{ agentRef, workspaceId, fingerprint, status, checkedAt, createdAt }` | Agent 绑定与指纹 |
| `updatedAt` | ISO 时间 | 最后写入时间 |

`applyPatch` 只覆盖 `displayName` / `agentPreset` / `behavior` / `permission` / `permissionMirror` /
`persona` / `prompt` / `wake` / `model` / `binding`，`version` 与 `key` 不可改。

---

## 四、代码接口

| 能力 | 模块 |
| --- | --- |
| 读平台与工具目录 | `src/platforms/index.mjs`：`listPlatforms`（带 `label` / `vars` / `configSchema`）/ `loadPlatform` / `readPlatformTools` / `listAgentPlatformDirs` / `PLATFORM_TOOL_RISKS` |
| 行为档案读写 | `src/behaviors/index.mjs`：`loadBehaviorProfiles` / `normalizeBehavior` / `resolveBehavior` / `readBehaviorDocument` / `writeBehaviorData` / `duplicateBehavior` / `removeBehaviorFile` |
| 平台话术 | `src/user-side/prompt.mjs`：`readPlatformPrompt` / `writePlatformPrompt` / `restorePlatformPrompt` / `renderPlatformText` |
| 会话档案 | `src/session/directory.mjs`：`SESSION_DIR_VERSION` / `createProfile` / `normalizeProfile` / `applyPatch` / 读写与枚举 |
| 权限条目 | `src/session/permission.mjs`：`INHERIT_PERMISSION` / `DEFAULT_PERMISSION` / `normalizePermissionConfig` / `normalizeSessionPermission` / `resolvePermission` / `pickPermission` / `permissionText` |
| 安全提示词 | `src/runtime/safety-prompt.mjs`：`buildSafetyPrompt({ permission, engine, chat, agentDefault })` |
| 工具目录 | `src/tools/catalog.mjs`：`TOOL_GROUPS`（8 个中立工具组，由平台 flag 推出） |
| 出厂副本 | `src/profiles/factory.mjs`：`hasFactory`（是否内置）/ `listFactoryIds` / `readFactoryText` / `copyFactory`（目录名 `.defaults`） |
| 行为引擎 | `src/behaviors/engines.mjs`：`listEngines` / `getEngine` / `engineFields` / `groupDefaults` / `materialize` / `flattenConfig` / `buildConfig` / `validateConfig` |
| 目录常量 | `src/profiles/paths.mjs`：`PROFILES_ROOT` / `PLATFORMS_ROOT` / `AGENT_PLATFORMS_ROOT` / `BEHAVIOR_ENGINES_ROOT` / `SCHEMAS_ROOT` / `agentPlatformDir(id)` |
| 平台话术渲染 | `src/runtime/prompt-compose.mjs`：`DEFAULT_PROMPT_VARS` / `PROMPT_VAR_KEYS` / `normalizePromptVars` / `renderPlatformPrompt` |
| 平台适配器发现 | `scripts/agent-platform-adapters.mjs`：`ADAPTER_KINDS` / `adapterFile` / `listAgentPlatforms` / `loadAdapter` / `normalizeArtifactFiles`。**约定优于声明**：只看 `profiles/agent-platforms/<id>/adapters/<kind>.mjs` 存不存在，不读 `agent-platform.yml` |
| 产物构建调度 | `scripts/build-artifacts.mjs`：`buildArtifacts({targets, check})`。遍历平台 → 调 `planArtifacts()` → 校验路径/去重 → 写盘；`--check` 只比对不写（漂移即非零退出） |
| 产物安装调度 | `scripts/install-agent-platform.mjs`：`installAgentPlatform({agentPlatform, profile})`。**先 build 再 install**，避免装到旧产物 |
| 运行期适配器 `runtime.mjs` | `profiles/agent-platforms/<id>/adapters/runtime.mjs` 是**声明面**：能力位、注入的 preset id、`permissionCommandSucceeded` 等纯常量与纯函数，**不得 import `src/`**。协议面（RPC 客户端、鉴权、事件解包）在 `src/agent-side/adapters/<id>/`，由 `src/agent-side/builtin.mjs` 拼装后注册；内核只经 `src/agent-side/runtime.mjs` 的 `agentRuntime()` 调用 |

自检：`node scripts/check-profiles.mjs`（十条资源契约：出厂副本成对、副本只放内容、字段表只有引擎一份、
行为档案写全量快照、工具面只住平台声明、`render.yml` 只有一份预设、行 id 唯一且 `persona` / `qq-tool-restrict` 不缺、
渲染层能编译这套声明、话术与工具面双向对账、话术三层分段结构完好）。
产物链路自检：`npm run verify:artifacts`（产物未漂移）、`npm run test:artifact-pipeline`（发现/校验/幂等/mock 平台隔离）。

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
`AgentPort` 自己的能力位、核心方法与返回值形状见 [PLATFORM_UNIFICATION.md](PLATFORM_UNIFICATION.md) §5.1。

内核侧只认接口，不认平台名：`src/agent-side/runtime-registry.mjs`（中立、零平台名、fail-closed 抛错）负责登记与转发，`src/agent-side/builtin.mjs` 是**唯一**允许写具体平台目录的装配点，`src/admin/agent-permission.js` 只做转发。`verify:repo` 会钉住这条边界：`src/` 不得出现具体平台名，也不得在 `builtin.mjs` 之外装配平台。

新增一个 Agent 平台 = 加一个 `profiles/agent-platforms/<id>/` 目录并实现这三个文件（有产物才需要 `build.mjs`）；
调度器无需改动。调度器刻意**不 import `src/`**（只依赖 Node 内置模块），这样离线夹具只要拷 `scripts/` 子集 + `profiles/` 整棵就能跑。
运行时同理：换 Agent 平台只需改 `src/agent-side/builtin.mjs` 的一行 import，内核其余文件不动。

---

## 五、已删除的旧结构

| 旧位置 | 现在 |
| --- | --- |
| `config/behaviors/*.yml` | `profiles/platforms/qq/behaviors/*.yml` |
| `config/platform/<id>.yml`（含 `prompt`） | `profiles/platforms/qq/prompt.md` + `prompt.default.md` |
| `dsh/agent-presets/agent-*`（能力产物） | `artifacts/dsh/qq-agent-presets/presets/bridge.patch.yml`（单预设） |
| `dsh/agent-presets/qq-*`（DSH preset 源） | `profiles/agent-platforms/dsh/render.yml` 的 `rows` 行模板 |
| `profiles/agent-platforms/dsh/agents/<id>/`（多预设目录） | 同上：桥接只有一份预设，预设 id 固定为 `bridge` |
| 五份 `presets/*.patch.yml`（chat / chat-v2 / readonly / workspace / full） | 合并为 `presets/bridge.patch.yml` 一份 |
| `profiles/capabilities/`、`profiles/agent-platforms/<id>/capabilities/`、`src/capabilities/` | 已删除：权限条目由执行体提供，桥接只存条目名与 `permission.default` |
| `config.json` 的 `capabilities` / `defaultCapability` | 已删除：会话档案直接记三条轴 |
| `config.json` 的 `behavior.default` | 用户平台条目的 `defaultBehavior`（空 = 不挂行为） |
| `config.json` 的 `runtime.plans[]` | 已删除：三条轴直接记在会话档案里，不再有方案层 |
| `config.json` 的 `tools`（38 键） | 平台声明 `profiles/platforms/<id>/tools.yml`（`defaultOff` 决定默认不注册） |
| `config.json` 的 `role.maxInjectChars` / `limits.personaInjectChars` | `config.promptBlocks['core-persona'].maxChars`（注入块页） |
| `profiles/plans/*.yml`（运行方案整层） | 已删除：行为档案进会话档案的 `behavior`，预设进 `agentPreset`，权限进 `permission` |

启动时桥接会把 `behavior.default`、`runtime.plans`、`role.maxInjectChars`、`limits.personaInjectChars`
从 `config.json` 里清掉并写回（日志会说明）。

---

## 六、相关文档

- [PRESET_PERMISSION_MODEL.md](PRESET_PERMISSION_MODEL.md)：单预设产物、三条轴、权限条目透传、守卫与闸门
- [AGENT_PLATFORM_EVOLUTION.md](AGENT_PLATFORM_EVOLUTION.md)：Agent 平台适配层的目录分工与渲染层不变式
- [FOLDER_MAP.md](FOLDER_MAP.md)：目录地图
- [INJECTION_PROFILE_CONFIG.md](INJECTION_PROFILE_CONFIG.md)：注入块与提示词拼接
- [archive/models/GLOBAL_CONFIG.md](archive/models/GLOBAL_CONFIG.md)：三层配置与 `config.json` 键表（历史对照）
