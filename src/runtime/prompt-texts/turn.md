<!-- if:wake.reason -->
唤醒原因：{{wake.reason}}；新增 {{wake.batch}} 条。
<!-- /if -->
<!-- if:wake.directed -->
有人直接找你，别沉默收场。
<!-- /if -->

被叫醒不等于要说话。收尾用 {{act.finish}}：说了 replied，不说 silent，稍后 deferred+until（如 quiet:300s），只想被点名加 onEvent=directed。没交去向按沉默结算；没内联的消息用 {{act.snapshot}} 读。
想听就用 {{act.presence}}：reply 等对方说完，observe 退场前再听一段；回合照常收尾。<!-- if:wake.steered -->有人在等：{{wake.steered}} 条。<!-- /if -->
