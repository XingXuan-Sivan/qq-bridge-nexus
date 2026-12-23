<!-- if:wake.reason -->{{wake.reason}}<!-- /if -->
<!-- if:act.finish -->
用 {{act.finish}} 收尾，已回复选 replied，不发言选 silent，稍后再看选 deferred 并填 until。
末次发送可带 finish=true。finished=false 时先核对回执和新消息，勿重发。
<!-- /if -->
<!-- if:act.short_wait -->{{act.snapshot}} 可用 waitMs 短等一次。<!-- /if --><!-- if:act.presence -->久等用 {{act.presence}} 或收尾带 presence，reply 等接话，observe 旁听。<!-- /if -->改口以最新为准。
