# 在场窗口与增量读取

角色可以声明想等谁、关注哪条回复以及愿意等多久，随后继续执行任务或结束当前回合。

## 申请与取消

动作 `presence` 需要 `inbox` 和 `presence`。后者由平台调度的 `presence.requestMs > 0` 派生。动作经当前会话的 Agent 授权与准入校验。每会话至多一个生效窗口。仅对话中的发言意图使用此接口。

`POST /api/presence/request` 对应 `op=request`。示例中的标识来自平台投影。

```json
{
  "key": "example:room:7",
  "purpose": "reply",
  "actorId": "person-9",
  "replyTo": "message-12",
  "quietMs": 3500,
  "windowMs": 60000
}
```

| 参数 | 约束与缺省行为 |
| --- | --- |
| purpose | 动作必填。reply 等对方说完，observe 关注新消息，HTTP 省略时取 reply |
| actorId / replyTo | 可独立省略。各为 1 到 160 字符的非空标识，同时传入须同时匹配。都省略则关注会话内来信 |
| quietMs | 0 到 600000 毫秒。reply 每次匹配后重新起算，受绝对截止约束。二代默认 10000。observe 不等静默 |
| windowMs | 1000 到 3600000 毫秒，受 requestMs 与已有段截止限制。reply 默认 requestMs，observe 默认 observeMs |

返回 `ok`、`presenceId`、`purpose`、`quietMs`、`windowMs`、`deadlineAt` 和 `quietRemainingMs`。实际截止以 `deadlineAt` 为准。对有效窗口重复申请会替换原窗口，连续续两次之后再申请返回 `409 presence_renew_exhausted`。无效用途或目标返回 `400 bad_purpose` 或 `400 bad_target`。预设禁用时返回 `403 preset_disabled`。

`POST /api/presence/cancel` 对应 `op=cancel`。传 `key` 和可选 `reason`，返回 `ok` 与 `closed`。取消或替换释放已排队的补充，已看过的内容不再触发。没有新来信时，窗口到期只停止关注。会话重置或退役会清理窗口。

## 在场与回合相互独立

- 申请立即返回。`turn_finish` 可按常规收尾，`silent` 和 `deferred` 不会自动撤销申请。其他发言人的普通闲聊不延长目标的静默时间，直接找角色的消息仍有机会介入。
- 发言人和回复目标只决定谁能触发窗口。收件箱和后续上下文仍受原会话权限约束，可能包含同一会话内他人的发言。
- 进行中可用 `inbox_snapshot` 的 `op=snapshot` 主动查看。`onlyNew=true` 过滤已展示内容，`truncated=true` 时应继续分页，即使过滤后本页为空。`readThroughSeq` 可随收尾提交。查看本身不等于确认已读。
- 文本发送收到 `409 new_input` 表示发送尚未执行。先查看补充，结合最新意图重新决定。具体执行体是否支持打断长工具调用由其能力决定。

## 短等与收尾

`inbox_snapshot(op=snapshot, onlyNew=true, waitMs=1500)` 在本页没有可展示的增量且无需翻页时等待新入站。实际等待受 `presence.shortWaitMs` 限制。同一活动回合只有一次等待额度。入站、超时、连接关闭或回合结束均释放等待。返回前再次检查原回合与授权。普通快照继续立即返回。

`turn_finish` 可附带 `presence` 对象，字段与申请接口相同。设置 `purpose=leave` 可结束当前段并取消窗口，保留排队的直接邀请。省略该对象会保留原窗口。显式意图与 `deferred` 互斥。

`say(op=send, finish=true)` 可携带同样的意图和已展示的 `readThroughSeq`。默认发送仍在入队时返回句柄。选择一并收尾后，先检查参数和许可，再等全部发送步骤成功，最后复核回合、授权和新入站。

| 返回结果 | 调用方处理 |
| --- | --- |
| `finished=true` | 已发送并收尾，结束本轮 |
| `queued=false` 且 `finished=false` | 内容已经发出。检查原因，有新入站时读增量，避免重发 |
| `409 new_input` | 发送尚未开始，先读新消息 |
| 部分失败 | 按 `sent` 核对已完成的步骤，回合和已读水位保持原状 |

DSH 适配器只对顶层工具已被接受且与当前会话匹配的成功结账回执请求结束生成。拒绝、替换、排队和投递失败均保留正常工具循环。其他执行体继续按各自能力处理终态。

段内交接数 `runExchanges` 从 1 开始，每次受理独立续谈加 1。同轮多条发言、回执和收尾都不累加。采样中的 `silentStreak` 记录当前段连续旁听的次数。

## 核验

`GET /api/sessions` 的 `presence` 显示当前有效窗口或 null。`state/scheduling.jsonl` 记录 `presence_open`、`presence_armed`、`presence_wake` 和 `presence_close`。窗口有效期间的其他触发也会记录 `presence_wake`，判断原因时结合 `reason`、静默排期和投递记录。

参见[调度规格](SCHEDULING_SPEC.md)、[整体流程图](../guides/SCHEDULING_CONVERSATION.md)和[隔离验收用例](../../scripts/test-presence.mjs)。
