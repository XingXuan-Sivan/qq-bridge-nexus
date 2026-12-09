# 人物（people）

跨群、跨时间记得同一个人：称呼、关系、备注与在场人物注入。**仅 QQ**，作为内置插件提供，默认关闭。

## 状态

- P1 骨架：插件可加载、可启停；状态、提示词节点、`/people` `/whois` `/note add` `/person level`、`get_member` 工具已就位。
- 旧 `state/social/people.json` 的迁移和核心人物接线的删除在 P2；P1 启用后是空库，不会与核心人物库同时写。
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

`state/plugins/people/people.json`，结构沿用核心人物库的 `version / people / conversations`；`settings.json` 在 P2 迁移后启用。
