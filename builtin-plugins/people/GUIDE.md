# 人物（people）

跨群、跨时间记得同一个人：称呼、关系、备注与在场人物注入。**仅 QQ**，作为内置插件提供，默认关闭。

## 状态

- 插件提供人物状态、提示词节点、`/people` `/whois` `/note add` `/person level`、`get_member` 工具与控制台页；事件只用来记账，不参与措辞。
- 默认 _关闭_；打开后仅在 `ctx.platforms` 包含 `qq` 时激活，没有启用的 QQ 用户实例就不加载。
- 首次启用时从核心人物库一次性迁移，之后只读写自己的状态；不会与核心人物库同时写。
- 配置页由 `configSchema` 自动渲染；启用开关是 `config.enabled`（默认 `false`），不是系统插件总开关。

## 启用

1. 在「插件 → 人物 → 配置」里打开「启用人物插件」；
2. 确认 `config.json` 里至少有一个启用的 QQ 用户实例；
3. 重启桥接或重载插件。

## 命令

- `/people [关键词]`：人物库列表/搜索；
- `/whois <用户 id>`：称呼、认识程度、备注；
- `/note add <用户 id> <备注>`：加一条公开备注；
- `/person level <用户 id> <listed|observed|talked|familiar>`：设置认识程度。

插件命令默认 `owner`，上面这些显式声明为 `admin`。

## 数据

`state/plugins/people/people.json`（`ctx.state` 名 `people`），结构 `version / people / conversations / noteSeq`；首次启用时从核心人物库一次性迁移。
