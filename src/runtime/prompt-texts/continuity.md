（接着上面那段说。）
<!-- if:wake.last_line -->
你上一句：「{{ wake.last_line }}」
<!-- /if -->
<!-- if:wake.has_messages -->
期间又来了 {{ wake.unread_count }} 条消息{{ wake.exchange_note }}：
{{ wake.messages }}
<!-- /if -->
<!-- if:wake.no_messages -->
期间没有新消息。
<!-- /if -->
<!-- if:act.finish -->
想接就接着说；不想接就 {{ act.finish_name }}(terminal="silent") 收尾。
<!-- /if -->
