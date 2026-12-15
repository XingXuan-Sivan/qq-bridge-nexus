# 黑话词库

黑话词库默认关闭。需要使用时，在「插件 → 已安装」中启用「黑话词库」。

收集群里反复出现的陌生词，先当候选攒着，确认后再以「群聊黑话表」注入提示词，同时给智能体两个查词/提交工具。

## 数据

| 内容 | 位置 |
| --- | --- |
| 词条（候选 / 已确认 / 已驳回） | `state/plugins/slang/store.json` |
| 插件的启用与参数 | `config.json` 的 `plugins.plugins.slang` |

词条上限默认 2000 条，超出按「已确认 → 出现次数 → 最近更新」保留。

## 收集与学习

`onEvent` 订阅 `message.received`，把每个会话的实时消息攒进内存窗口（`data.source === "history"` 的补收不算）。窗口达到 `extractMinMessages` 且距上次提取超过 `extractCooldownMs` 时，插件向内核申请一次 Agent 学习会话，让模型从这一批消息里挑出疑似黑话，写回候选。

候选的 `count` 落在 `inferenceThresholds` 上（默认 `2 / 4 / 8`）且 `autoResearch` 打开时，会再让 Agent 联网确认这个词的意思、用法和出处，把 `meaning` / `usage` / `example` 补全。两条链路都走 `ctx.agent.ask`，插件自己不建会话、不碰 DSH 配置。

## 注入

声明了顶层提示词节点 `slang`，只在 `context` 场景渲染。只注入**已确认且有释义**的词条，按出现次数排序，默认 8 条，上限由 `injectMax` 控制。

## 智能体工具

声明了 `actions` 组 `slang_tools`：

| 工具 | 作用 | 需要的能力位 |
| --- | --- | --- |
| `slang_query` | 按词查含义、用法、例子 | `slangQuery` |
| `slang_submit` | 把群友说的新词提交为候选 | `slangSubmit` |

提交有节流：同一会话一小时最多 10 次。能力位由平台在 `profiles/platforms/<id>/platform.yml` 里声明。

## 控制台

插件详情页的「界面」标签打开：按会话筛选，逐条确认 / 驳回 / 编辑 / 删除，支持批量确认、批量驳回、批量删除与清空，也可以手动触发一次提取或研究。页面只调 `/plugin-api/slang/*`。

## 配置

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `injectMax` | 8 | 注入提示词最多几条（1–30） |
| `extractMinMessages` | 10 | 攒够多少条消息触发一次提取 |
| `extractCooldownMs` | 300000 | 同一会话两次提取的最小间隔 |
| `autoResearch` | true | 候选达到阈值时自动联网确认 |
| `inferenceThresholds` | `[2, 4, 8]` | 触发研究的出现次数 |
| `maxEntries` | 2000 | 词条上限 |

## 权限

`state:store`、`events:observe`、`prompt:provide`、`action:register`、`console:page`、`agent:ask`。
