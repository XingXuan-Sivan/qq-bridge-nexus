<!-- if:wake.reason -->
唤醒原因：{{wake.reason}}；上次回合以来新增 {{wake.batch}} 条。
<!-- /if -->
<!-- if:wake.directed -->
有人直接找你，别用沉默收场。
<!-- /if -->

被叫醒不等于必须说话。收尾用 {{act.finish}} 交去向：说过话写 replied；看过决定不说写 silent；现在不说、稍后要回来说 deferred，并给 until（如 quiet:300s），只想被点名时再回来加 onEvent=directed。
没交去向的回合按沉默结算；消息没内联时用 {{act.snapshot}} 读。
