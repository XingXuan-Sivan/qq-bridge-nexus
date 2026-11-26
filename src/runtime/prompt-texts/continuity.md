（接着上面那一段继续说：不用重新自我介绍，也不用把规则、角色、机制再交代一遍。）
<!-- if:wake.last_line -->
你上一句：「{{ wake.last_line }}」
<!-- /if -->
<!-- if:wake.has_messages -->
这段工夫群里又来了 {{ wake.unread_count }} 条：
{{ wake.messages }}
<!-- /if -->
<!-- if:wake.no_messages -->
这段工夫没有新消息。
<!-- /if -->
<!-- if:wake.many_exchanges -->
（这是这一段里的第 {{ wake.exchanges }} 次交接。）
<!-- /if -->
<!-- if:act.finish -->
想接就接着说；不想接就 {{ act.finish }}(terminal="silent") 收尾。
<!-- /if -->
