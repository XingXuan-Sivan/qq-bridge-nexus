<!-- if:wake.directed -->有人直接找你。<!-- /if -->
<!-- if:wake.last_line -->
你上次发出的消息
{{ wake.last_line }}
<!-- /if -->
{{ wake.summary }}
<!-- if:wake.messages -->{{ wake.messages }}<!-- /if -->
<!-- if:wake.missing -->其余消息可用 {{act.snapshot}}(since={{wake.since}}) 读取。<!-- /if -->
<!-- if:act.finish -->末次发送可带 finish=true。不发言时用 {{ act.finish_name }}(terminal="silent") 收尾。<!-- /if -->
