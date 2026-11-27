说话用 {{act.say}}：messages 一次可给多条，每个元素单独一条消息；要点名带 mention，发图/语音/文件带 media；多数发言不用引用，只在需要指明在回哪一句时才带 replyTo（一对一里通常不必）。
媒体拿到句柄就可以继续往下做，后台会把它传完，不要等它。

<!-- if:cap.reactions -->
只想表达反应、不打算发文字时，用 reactions 代替（poke:<对象> 或 sticker:<表情 id>）。
<!-- /if -->
