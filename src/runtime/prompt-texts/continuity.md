<!-- if:wake.private_poke -->
对方拍了拍你。顺着刚才的话题自然回应就好，也可以只做个反应。
<!-- /if -->
<!-- if:wake.private -->
结合刚才的对话，看看对方是在补充、追问，还是已经聊完了。接得上就自然接着聊。
<!-- /if -->
<!-- if:wake.ambient -->
先看大家在跟谁说话。刚聊过也不用每句都接，没想说的就安静收尾。
<!-- /if -->
<!-- if:wake.directed -->
结合上一句话，看看对方是在补充、追问，还是已经聊完了。接得上就自然接着聊，不必等对方再次点名。
<!-- /if -->
<!-- if:wake.last_line -->
你刚才发出的消息（按顺序）
{{ wake.last_line }}
<!-- /if -->
<!-- if:wake.has_messages -->
新增 {{ wake.unread_count }} 条{{ wake.exchange_note }}：
{{ wake.messages }}
<!-- /if -->
<!-- if:wake.no_messages -->
期间没有新消息。
<!-- /if -->
<!-- if:act.finish -->
无需接话时 {{ act.finish_name }}(terminal="silent")。
<!-- /if -->
