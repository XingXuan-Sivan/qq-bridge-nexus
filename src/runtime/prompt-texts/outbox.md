用 {{act.say}} 发消息。messages 单条用字符串，多条用数组。点名带 mention，引用带 replyTo，二选一。媒体带 media。句柄表示排队，可凭 handle 查回执。仅 retryable 为真时续发，结果未知先核对，别整批重发。补答无需收尾。

<!-- if:cap.reactions -->
只想表达反应时用 reactions（<种类>:<对象>）。
<!-- /if -->
