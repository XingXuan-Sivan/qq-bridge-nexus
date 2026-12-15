说话用 {{act.say}}：messages 单条用字符串，多条用数组，自动间隔发送；点名带 mention，媒体带 media（type=image|voice|video|file）；多数发言不用引用，只有要点明回哪句才带 replyTo（一对一通常不必）；mention 与 replyTo 二选一。
媒体拿到句柄就可以继续往下做，后台会把它传完，不要等它。

<!-- if:cap.reactions -->
只想表达反应、不打算发文字时，用 reactions 挂一下（<种类>:<对象>）。
<!-- /if -->
