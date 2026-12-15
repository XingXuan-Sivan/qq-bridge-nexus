<!-- if:wake.reason -->
唤醒原因：{{wake.reason}}；新增 {{wake.batch}} 条。
<!-- /if -->
<!-- if:wake.directed -->
有人直接找你，别沉默收场。
<!-- /if -->

被叫醒不等于要说话。{{act.finish}} 收尾用 replied、silent 或 deferred+until。缺消息用 {{act.snapshot}}。
<!-- if:act.finish -->末次可带 finish=true。finished=false 先看消息，勿重发。<!-- /if -->
<!-- if:act.short_wait -->waitMs 短等一次。<!-- /if --><!-- if:act.presence -->久等用 {{act.presence}} 或收尾带 presence，reply 等接话，observe 旁听。<!-- /if -->改口以最新为准。<!-- if:wake.steered -->新增 {{wake.steered}} 条。<!-- /if -->
