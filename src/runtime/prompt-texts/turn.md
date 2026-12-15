<!-- if:wake.reason -->
唤醒原因：{{wake.reason}}；新增 {{wake.batch}} 条。
<!-- /if -->
<!-- if:wake.directed -->
有人直接找你，别沉默收场。
<!-- /if -->

被叫醒不等于要说话。{{act.finish}} 收尾用 replied、silent 或 deferred+until。缺消息用 {{act.snapshot}}。
话没说完用 {{act.presence}} 的 reply 等补充，旁听用 observe。任务照做，改口以最新为准。<!-- if:wake.steered -->新增 {{wake.steered}} 条。<!-- /if -->
