# 插件详情页：概览的统计卡与基本信息

> 范围：`#plugins/<id>` 的「概览」标签。调用统计与基本信息两块的字段、分组与数据来源。
> 不在范围：配置 / 界面 / 审计三个标签，清单卡片与市场卡片的布局。

## 1. 目标与非目标

目标是让概览回答四个问题，且每个字段都有一个明确来源：

1. 这是什么东西：名称、版本、来源（内置 / 手工 / 市场）、作者、发布时间。
2. 能跑在哪：平台、桥接版本区间、API 版本、当前状态。
3. 能做什么：权限、钩子、命令、动作 / 传输 / agent provider、注入块。
4. 跑得怎么样：钩子调用与失败（带最近时间）、本轮注入字数、版本是否落后、最近一次错误。
5. 装在哪：入口与加载时间。

非目标：

- 不把市场页的作者、分类、下载量做成第二份「市场条目」；概览只取当前版本、最新版本与来源这几项。
- 不引入新的轮询接口：概览跟随详情接口与一次既有的更新检查。
- 不在概览里放实时图表；统计都是本次启动以来的进程内计数，不做持久化。

## 2. 现状与问题

| 问题 | 依据 | 影响 |
| --- | --- | --- |
| 「最近变更」不是文件变更时间 | `src/plugins/kernel.mjs` 里 `entry.updatedAt = isoNow()` 在每次加载、重载、热重载时刷新 | 重启桥接后它变成启动时间，读者会以为插件刚改过 |
| 漏掉 `apiVersion` | `detail()` 已返回 `apiVersion`，概览只展示 `coreVersion` | 两个版本概念并列却只出现一个，排障时分不清是清单版本还是接口版本 |
| 「最近错误」只看加载错误 | 只读 `entry.error`；钩子失败写在 `counters.lastErrorAt` | 钩子出错而加载正常时，概览显示「没有记录」 |
| 「注入块」与下方分区重复 | 基本信息列块 id，注入块分区逐块列 id / 标签 / 容器 / 字符 | 同一信息两处出现，且概览这一行没有增量信息 |
| 「命令」几乎永远为空 | 内置三份清单都没有 `commands` | 固定占一行「—」 |
| 统计卡缺时间与上下文 | 只显示 `hookCalls / hookErrors / reloads`，`lastHookAt`、`lastErrorAt` 未使用 | 读不出「最近调用是什么时候」，也读不出计数是本次启动以来的 |
| 「热重载」对使用者没有信息量 | 只在开发期文件热重载时 +1 | 生产环境恒为 0，占一张卡 |
| 市场相关字段缺席 | `origin`、`entry` 的数据已可取得，概览未展示 | 装完就看不到来源与作者，也看不到是否落后 |

## 3. 信息架构

概览自上而下：**调用统计（四张卡）→ 注入块 → 基本信息（四组）**。注入块分区保持原样。

### 3.1 基本信息：四组

空组整组不渲染；组内空值不出行（「最近错误」例外，它固定出现）。

| 组 | 字段 | 取值 | 为空时 |
| --- | --- | --- | --- |
| 标识 | 名称 / id | `name` + `id` | — |
| | 版本 | `version`；有新版时附金色 `↑ v<latest>` | — |
| | 来源 | `origin.source`：`market` → 「市场 · <源标题或地址>」；`builtin` → 「内置」；无 origin → 「手工放入」 | 「手工放入」 |
| | 作者 | 市场条目 `entry.author` | 不显示 |
| | 发布时间 | 市场条目 `entry.publishedAt`（本地时区） | 不显示 |
| 兼容 | 平台 | `platforms`；空或含 `all` → 「所有平台」 | 「所有平台」 |
| | 桥接版本 | `coreVersion` 区间 | 「所有桥接版本」 |
| | API 版本 | `apiVersion` | 不显示 |
| | 状态 | 与页头同一枚状态标签 | — |
| 能力 | 权限 | `permissions` | 不显示 |
| | 钩子 | `hooks` | 不显示 |
| | 命令 | `commands` | 不显示 |
| | 动作 | `actions` | 不显示 |
| | 传输 / Agent | `transports` / `agentProviders`（两类合并成一行「传输 / Agent」，各自标签） | 不显示 |
| | 注入块 | 「N 个块 · 本轮 M 字」（`blocks.length`、`promptBlocks[].lastChars` 之和）；细节留在下方分区 | 不显示 |
| 运行与位置 | 加载于 | `updatedAt`（本地时区） | 不显示 |
| | 文件修改于 | `fileUpdatedAt`（本地时区） | 不显示 |
| | 最近错误 | `entry.error`（加载错误）与 `counters.lastErrorAt`（钩子错误）合并，带时间；两者都无时写「没有记录」 | 「没有记录」 |
| | 入口 | `source.dir` 与 `source.main`，独占整行 | — |

### 3.2 调用统计：四张卡

计数都是**本次启动以来**的进程内计数，卡片文案必须体现这一点（副文案或分区说明）。

| 卡 | 数值 | 副文案 | 为空时 |
| --- | --- | --- | --- |
| 钩子调用 | `counters.hookCalls` | `最近 <HH:MM>`（`lastHookAt`） | 不显示副文案 |
| 调用失败 | `counters.hookErrors` | `最近 <HH:MM>`（`lastErrorAt`）或不显示 | — |
| 本轮注入 | `promptBlocks[].lastChars` 之和 | `<N> 个块` | 全部为 0 时仍显示 0 |
| 版本 | `entry.version`，有新版时写 `→ <latest>` | `最新` / `落后` | 更新检查不可用时整张卡不显示 |

「热重载」卡删除。

## 4. 数据契约

1. `GET /api/plugins/<id>`：`plugin` 增加 `fileUpdatedAt`（ISO 字符串或 `null`）。取 `plugin.json` 与入口文件 `mtime` 的较大值；两者都读不到时为 `null`。
2. `GET /api/plugins/<id>/update`：`entry` 从「被裁掉」改为「去掉 `readme` 的市场条目」。这样版本卡与作者 / 发布时间都能复用这一次请求，不再新增接口。
3. 列表接口与市场接口不变。

## 5. 展示规则

- 时间一律本地时区 `YYYY-MM-DD HH:MM`，复用 `fmtDateTime`；相对时长用 `fmtAgoMs`。
- 长值（路径、错误）用 `title` 悬停给全文，正文按两行截断。
- 标签型值复用 `tag()`，空数组写「—」，不写空字符串。
- 统计卡复用 `detailCardHtml`（`value` + `hint`），不新写卡片样式。

## 6. 组件

- 基本信息分组复用 `keyValueHtml`：新增可选 `groups: [{ title, rows, columns? }]`，渲染成「小标题 + 键值网格」。不新建组件；现有 `rows` 调用不变。
- 分组小标题样式写进 `public/console/components/key-value/key-value.css`，沿用 `--muted` 与既有间距刻度。

## 7. 删除清单

- 「热重载」卡。
- 基本信息里的「注入块」行（改成组内聚合那一行，不再列块 id）。
- 「最近变更」这个说法与其旧语义（加载时间）。
- `countersCardsHtml` 里对 `reloads` 的引用。

## 8. 测试点

- `scripts/test-plugin-kernel.mjs`：`detail()` 返回 `fileUpdatedAt`；改文件后 `mtime` 变化能反映出来（用临时目录）。
- `scripts/console-ui-suite.mjs`：概览统计卡数量 3 → 4；基本信息出现「加载于」「文件修改于」两个标签；「热重载」不再出现。
- `scripts/test-console-static.mjs`：`key-value` 组件支持 `groups`，且插件详情不再引用 `reloads`。
- `node --check` 与既有 console 静态检查全绿。

## 9. 文档同步

- `docs/spec/CONSOLE.md` 插件页段落：概览的四张卡与四组基本信息的说法。
- `docs/spec/PLUGIN_KERNEL.md` 的 `detail()` 字段表：补 `fileUpdatedAt`。
- `CHANGELOG.md`：新增「插件详情页」条目。
