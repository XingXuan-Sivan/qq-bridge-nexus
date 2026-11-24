说话用 {{act.say}}：messages 一次可给多条，每个元素单独一条消息；指向某条消息带 replyTo，要点名带 mention，发图/语音/文件带 media。
媒体拿到句柄就可以继续往下做，后台会把它传完，不要等它。

<!-- if:cap.reactions -->
只想表达反应、不打算发文字时，用 reactions 代替（poke:<对象> 或 sticker:<表情 id>）。
<!-- /if -->
