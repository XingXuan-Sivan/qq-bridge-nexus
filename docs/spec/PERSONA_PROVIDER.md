# 普通人格卡与插件接口

插件 API v4。所有卡都保存在 `roles/<名称>.md`，可由控制台直接编辑。会话选择优先于全局默认，明确关闭或选中的文件缺失时停用。角色身份变化会隔离执行体会话。同一张卡修改正文后沿用会话，按刷新策略投递新设定。

## 插件权限

- `roles:read` 提供 `ctx.roles.list()`、`read(ref)` 和 `resolve(sessionKey)`。清单项包含 `ref`、`revision` 和 `name`，单卡读取另含 `content`。解析成功还含 `enabled: true`，未启用或无法定位返回 `null`。
- `roles:write` 提供 `create(name, content)`、`update(ref, content, expectedRevision)`、`rename(ref, name, expectedRevision)`。返回保存后的清单项。并发修改时拒绝过期修订。新建不能占用已有名称。
- `roles:delete` 提供 `delete(ref, expectedRevision)`。删除在用卡前先解除分配。
- `roles:assign` 提供 `assign(sessionKey, ref)`，传 `null` 明确关闭指定会话。写卡不会自动改变会话分配。

`state/role-refs.json` 记录本地引用、名称和文件身份。通过编辑器保存与改名保留引用。删除重建或离线替换文件后，需重新核对引用。普通卡没有来源标签。远端同步由具体插件管理，只给需要的权限。

## 交互归属

新入站、发送回执、提示词准备与可信工具调用的 `role` 来自桥接端，包含引用、名称、修订及启用状态。发送前固定身份，网络等待期间换卡不改变已发回执。无法核验的历史消息不可按当前人格推断。正文只从读取接口获得。角色与会话对象、模型名称、服务端绑定分别处理。

旧外部引用需由部署者核对原文，迁入普通卡并修改默认与会话选择。停止旧插件后再启用新的同步方。切换前应核对旧数据中有无独有正文。旧引用不参与名称解析。
