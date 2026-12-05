# 动作模型：一处声明，三个投影

> 状态：✅ 已实施（2026-12-01）。
> 范围：动作的声明、工具与提示词两个投影、平台能力位、控制台展示。
> 相关：[PROFILES_MODEL.md](./PROFILES_MODEL.md)、[PROMPT_BUDGET.md](./PROMPT_BUDGET.md)、[PLATFORM_DECOUPLING.md](./PLATFORM_DECOUPLING.md)。

## 0. 结论

一条链，四个词：

```
能力位（平台说能不能） → 动作（桥接说会不会） → 工具 / 提示词（模型看见什么）
```

- **能力位**是平台事实：这个平台有哪些开关、哪些默认关。
- **动作**是可调用的最小单元，一个动作一个 `op`，只声明一次（在 `src/actions/groups/*.mjs` 或平台的 `actions.mjs` 里）。
- **工具**和**提示词**都是这条声明的投影，不单独维护。
- 执行体自己的工具（文件、终端、任务、联网）与动作无关，是一条旁路。

三条硬边界：

1. 核心不出现任何平台名、平台专属词。核心只认「组」和「能力位」这两个概念。
2. 能力位未声明 = 该动作不注册；`defaultOff` 未打开 = 不注册。两件事都不在运行时静默兜底。
3. 控制台不维护第二份动作表，只读 `GET /api/actions`。

## 1. 一条链怎么走

```
platform.yml 的 actions.supports      ← 平台声明能力位
        │
        ├── 核心组（src/actions/groups/*.mjs）  requires: ['say'] …
        └── 平台组（platforms/<id>/…/actions.mjs） requires: ['sendPoke'] …
        │
     registry.resolve({ platform, cfg, declared })
        │  每个 op 得到 state：on / off / unsupported，以及 why
        ├── project.toolSpecs()      → MCP 工具（一个组一个工具，op 是枚举）
        ├── project.promptProjection() → 提示词里的动作一节（三档）
        └── registry.snapshot()      → 控制台的动作快照
```

## 2. 四个词

### 2.1 能力位

平台在 `platform.yml` 的 `actions` 段里声明：

```yaml
actions:
  supports:            # 能力位 id → 给人读的标签
    say: 发消息
    sendPoke: 拍一拍
  defaultOff:          # 默认关的能力位
    - sendVoice
  reactions: [poke, sticker]   # 能挂的反应种类
```

约定：

- 能力位只有名字，没有类型、没有默认值以外的字段。
- 不在 `supports` 里 = 平台没有这个能力；用到它的 op 不会注册。
- 在 `defaultOff` 里 = 平台有这个能力，但默认不开；管理员打开后生效。
- `reactions` 只影响提示词里的一句指导语，核心不解释这些名字。
- `inbox` 是用户侧平台的**必备**能力位：缺了它入站消息进不了统一管线。启动时自检并打一行诊断（不阻断），旧名 `inboxSnapshot` 出现时也点名，不做任何兼容。

顶层还有一个 `capabilities`，说的是**消息长什么样**（引用、表情、@、转发、发送）。它与 `actions.supports` 是两件事：前者决定内核怎么降级消息，后者决定哪些动作可用。字段不同名，不要混。

### 2.2 动作

一个动作 = 一个 `op`。声明里带这些信息：

| 字段 | 给谁看 | 说明 |
| --- | --- | --- |
| `op` | 全部 | 动作名，`[a-z][a-z0-9_]{1,39}` |
| `label` | 工具的 op 列表 | 中文短名 |
| `description` | 工具 schema | 一句话说明；缺省回落到组摘要 |
| `summary` | 提示词、控制台 | 缺省回落到组摘要 |
| `requires` | 注册期 | 能力位 id 列表，全部满足才注册 |
| `params` | 工具 schema | zod 字段，与 `SESSION_FIELDS` 合并 |
| `run` | 工具调用 | 核心动作的本地实现 |
| `call` | 工具调用 | 平台动作返回「发给平台的请求描述」 |
| `render` | 工具调用 | 平台动作返回后怎么渲染给模型 |
| `failure` | 工具调用 | 失败前缀 |
| `enabled` | 注册期 | 部署级开关，回调拿配置，返回 false 即不注册 |
| `listed` | 提示词 | false 时只进工具、不进提示词 |

### 2.3 组

组是声明单位，也是工具单位：一个组就是一个 MCP 工具，组名就是工具名。

- 核心组在 `src/actions/groups/*.mjs`，用 `defineGroup()` 声明，顺序由 `order` 决定（核心从 100 起，平台从 200 起）。
- 平台组在平台自己的 `actions.mjs` 里，用 `registerGroup(platformId, {...})` 声明，模块加载时注册。
- 组名 `[a-z][a-z0-9_]{1,31}`，与核心或同平台重名即抛错。

### 2.4 工具与执行体工具

- **工具**是动作在 MCP 上的样子：名 = 组名，`op` 是枚举，参数是该组内所有 op 参数合并后的形状。模型看到的是工具，不是组。
- **执行体工具**是另一回事：文件读写、终端、任务管理、联网这些由执行体自己提供，工具名、风险等级、开关都在 `profiles/agent-platforms/<id>/tools.yml` 里，与平台无关，也不经过动作注册表。

### 2.5 两条门

```
requires: ['flag']   能力位门 —— 平台有没有（加载期判定，事后不翻转）
enabled: (cfg) => …   部署门 —— 这次运行要不要（每次注册时判定）
```

两条门分开写、分开读：

- 能力位不满足 → 这个 op 不注册，加载期在 stderr 报一行「需要能力位 X，但平台未声明它——已跳过该 op」。
- 部署门关闭 → 不注册，不报错，因为它本来就是这个部署的选择。
- 运行时不推翻注册结果：注册发生在进程启动时，之后改配置要重启，工具列表才刷新。

### 2.6 判定顺序

```
op 声明的 requires 是否都在 supports 里？ ── 否 → unsupported（why：平台未声明 X）
在 defaultOff 里吗？                     ── 是 → off（why：X 默认关闭）
op.enabled(cfg) 返回 false 吗？          ── 是 → off（why：部署配置已关闭）
否则                                      → on
```

组内所有 op 都不是 `on` 时，这个组不产生工具、也不进提示词。

## 3. 声明在哪里

```
src/actions/
  schema.mjs             z 与 SESSION_FIELDS（key/token），全仓唯一的参数写法
  registry.mjs           声明、合并、判定、快照
  project.mjs            三个投影：toolSpecs / promptProjection / consoleProjection
  execute.mjs            平台动作的通道：spec.call → 桥接 API → 渲染
  groups/
    inbox_snapshot.mjs   order 110
    say.mjs              120
    turn_finish.mjs      130
    get_member.mjs       140
    admin.mjs            170
    index.mjs            按顺序导出
```

平台侧：

```
profiles/platforms/<id>/platform.yml      actions: supports / defaultOff / reactions
src/user-side/adapters/<id>/actions.mjs   平台组的声明与 call
```

平台的 `actions.mjs` 在做平台适配器的模块加载时被 import，注册进同一张表。适配器只声明自己多出来的那两组，不必重复核心的七组。

## 4. 三个投影

### 4.1 工具

`project.toolSpecs(resolved)` 给出一组工具描述，`registerTools(server, specs)` 把它们注册到 MCP 上：

- 工具名 = 组名；`op` 是枚举，描述里列出每个 op 的标签与说明。
- 参数 = `SESSION_FIELDS` + 该组内 op 参数的合并结果；同名参数在不同 op 里类型冲突时取联合类型。
- handler 按 `op` 找实现：核心动作直接跑 `run`，平台动作走 `call` → 桥接 API → `render`。
- 缺失必需参数时报 `op=X 缺少必需参数：…`，未知 op 报 `未知操作：X（组 支持：a、b）`。

### 4.2 提示词

`project.promptProjection(resolved, mode)` 给出 `list`、`nameOf`、`opName`、`callShape` 与 `reactions`。

三档由「执行体是否加载了本连接层的 MCP 服务」自动推导，没有手工覆盖：

| 档位 | 何时 | 写法 |
| --- | --- | --- |
| `groups` | 执行体声明 `toolSurface: mcp` | 每组一行：组名 + 摘要 |
| `full` | 执行体拿不到工具面 | 每组一行，再列出全部 op |
| `names` | 兜底 | 只有组名，用 ` / ` 连 |

具体变量：

| 变量 | 来源 |
| --- | --- |
| `act.say` | `say` 组名 |
| `act.finish` / `act.finish_name` | `turn_finish` 的调用形状 / 组名 |
| `act.snapshot` | `inbox_snapshot` 组名 |
| `act.wait` | `inbox_snapshot` 的 wait 调用形状 |
| `act.list` | 上面的三档之一 |
| `act.mode` | 当前档位 |
| `act.hint` | 与档位配套的一句提示 |
| `cap.reactions` | `actions.reactions` 是否非空 |
| `tool.admin_prompt` | `admin` 的 `get_prompt` 调用形状 |

提示词模板在 `src/runtime/prompt-texts/`，动作相关只有 `actions.md`、`outbox.md`、`turn.md`、`continuity.md` 里那几处变量。

### 4.3 控制台

`registry.snapshot()` 是控制台唯一的数据来源，`GET /api/actions` 原样返回：

```json
{
  "platform": "qq",
  "declared": [{ "id": "say", "label": "发消息", "default": true }],
  "reactions": ["poke", "sticker"],
  "groups": [
    { "key": "say", "label": "发消息", "source": "core", "order": 120,
      "summary": "…",
      "ops": [{ "op": "send", "label": "发消息", "requires": ["say"], "state": "on", "why": "" }] }
  ]
}
```

`state` 只有 `on` / `off` / `unsupported` 三个值，`why` 是核心生成的一句原因。被裁掉的 op 照样列出并标出原因，这样「平台声明了却没出现」不用去翻日志。

展示位置：平台配置 → 某个平台 → 能力清单。核心动作与平台动作在同一张表里，用来源列区分。

## 5. 两个 MCP server

工具面按「谁的生命周期与凭据」切，不按功能分类：

| server | 名 | 工具 | 依赖 |
| --- | --- | --- | --- |
| 核心 | `bridge` | `web_search`、`web_fetch`、`media_inspect`、`media_read`、`media_save`、`ext_list`、`ext_describe`、`ext_call` | 无平台依赖 |
| 平台 | 平台 id（如 `qq`） | `status` 加七个动作组 | 平台适配器 |

- 新增核心能力往 `bridge` 加工具；新增平台能力往平台组加 op。
- 平台 server 的 `status` 是只读探活，不需要会话令牌。
- 安装器把这两条写进执行体的 MCP 配置；server 名与平台 id 绑定，换平台就换名。

## 6. 接口

| 接口 | 用途 |
| --- | --- |
| `GET /api/actions` | 控制台动作快照 |
| `POST /api/socialV2/act` | 平台组动作的统一入口（`{ key, token, group, op, … }`） |
| MCP `tools/list`、`tools/call` | 模型侧 |

`/api/socialV2/act` 在入口按注册表再判一次 `state`，非 `on` 直接 403 并带上 `why`。

## 7. 加一个动作

1. 选组：能放进现有七组就放，放不进再新建组文件。
2. 在组文件的 `ops` 数组里加一项：`op`、`label`、`summary`、`requires`、`params`、`run` 或 `call`。
3. 如果用了新的能力位，去 `platform.yml` 的 `actions.supports` 里声明。
4. 跑测试：注册表解析、工具清单、提示词投影各有一条用例会覆盖到；`node scripts/test-actions-registry.mjs` 能直接看到新 op 的状态。
5. 需要给模型看的说明写在 `description`，需要给人看的写在 `label`，两处都不必重复写「怎么调用」——调用形状由 schema 给出。

平台侧同理，只是第 2 步写在平台自己的 `actions.mjs` 里，`run` 换成 `call`。

## 8. 纪律与验收

- 反查：`rg -n "qq_|poke|sticker" src/actions/` 应为零命中（平台组声明除外）。
- 核心文件里不得出现具体平台 id、平台专属词；平台专属逻辑只能出现在 `profiles/` 与 `src/user-side/adapters/<id>/`。
- 参数只有一种写法：zod。不要另写形状描述。
- 已删除的层不再以任何形式存在：没有兼容分支、没有旧字段兜底、没有「如果配置里还有旧键就…」。
- 相关脚本：`test-actions-registry.mjs`（注册表与三档投影）、`test-mcp-servers-stdio.mjs`（两个 server 的工具清单）、`test-platform-registry.mjs`（平台条目与能力位声明）、`test-neutral-platform.mjs`（空平台渲染里不得出现平台词）。

## 9. 实施记录

2026-12-01 一次切换完成：

| 内容 | 落点 |
| --- | --- |
| 声明与判定 | `src/actions/{registry,project,execute,schema}.mjs` |
| 七个核心组 | `src/actions/groups/*.mjs`（31 个 op） |
| 平台组 | `src/user-side/adapters/qq/actions.mjs`（`poke`、`sticker`，7 个 op） |
| 能力位声明 | `profiles/platforms/qq/platform.yml` 的 `actions` 段 |
| 核心 server | `src/mcp/bridge.mjs`（8 个工具） |
| 平台 server | `src/mcp/platform.mjs`（`status` 加全部动作组，10 个工具） |
| 安装器 | `profiles/agent-platforms/dsh/adapters/install.mjs`（两条 MCP 条目） |
| 审批闸门 | `artifacts/dsh/qq-agent-presets/qq-approval-gate.mjs`（按工具与 op 放行只读动作） |
| 控制台 | 平台能力页的动作分区；`GET /api/actions` |

验证：`node scripts/verify-adaptation.mjs --layer repo` 112 项全过；`node scripts/test-audit.mjs` 全量脚本通过；平台注册表 18 项、动作注册表 8 项、MCP server 工具清单、空平台中立性各有一条用例守着。
