说话用 {{act.say}}：messages 每条单独发；点名带 mention，媒体带 media（表情可只给 intent，如 {type:"sticker",intent:"吃瓜"}）；多数发言不用引用，只有要点明回哪句才带 replyTo（一对一通常不必）。
媒体拿到句柄就可以继续往下做，后台会把它传完，不要等它。

<!-- if:cap.reactions -->
只想表达反应、不打算发文字时，用 reactions 代替（poke:<对象> 或 sticker:<表情 id>）。
<!-- /if -->
