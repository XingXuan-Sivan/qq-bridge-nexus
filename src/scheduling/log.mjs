const labels = {
  plan:'已安排下一次唤醒检查', defer:'暂缓唤醒，稍后复查', deny:'当前策略不允许唤醒', abort:'取消本次唤醒',
  open:'进入消息合并窗口', continuity_open:'准备续谈', backlog:'新消息已暂存，等待下一次唤醒',
  queue:'消息已排队', overflow:'未读消息超过上限，已裁剪', directOverflow:'直接唤醒超出预算，本次仍放行',
  turn_start:'开始处理回合', turn_end:'结束本轮调度', listen:'继续旁听', speak:'已记录发言',
  run_start:'开始连续在场', run_end:'结束连续在场', hold:'等待更多消息', hold_end:'消息等待结束',
  sleep:'进入潜水', sleep_end:'结束潜水', suspend:'暂停调度', forget:'已清除调度状态',
  piggyback:'消息并入当前回合', ambient:'已记录环境消息', steer:'向进行中的回合追加消息',
  presence_open:'开始观察会话', presence_close:'结束观察会话', presence_armed:'已安排在场回看',
  presence_wake:'观察结束，准备唤醒', drop:'消息未进入调度', inject:'追加消息失败',
};
const paceReasons = { pace_cooldown:'发言冷却中', pace_skip:'本轮选择保持沉默', pace_idle:'等待冷场时机', pace_probe:'尚未到下次试探时间' };

export function schedulingLog(kind, fields) {
  let level = 'DEBUG', message = labels[kind] ?? '调度状态已更新';
  if (kind === 'run_check') {
    level = fields.open ? 'INFO' : 'TRACE';
    message = fields.open ? `回看发现 ${fields.pending} 条待处理消息，准备续谈` : '在场回看完成，暂无待处理消息';
  } else if (kind === 'pace') {
    message = fields.action === 'hold' ? paceReasons[fields.code] ?? '暂缓发言' : '发言节奏检查通过';
    if (fields.retryAt) message += `，${Math.max(0, Math.ceil((fields.retryAt - Date.now()) / 1000))} 秒后复查`;
  } else if (kind === 'deliver') {
    message = `准备唤醒模型，距最近一条消息 ${fields.latencyMs} 毫秒`;
  } else if (kind === 'inject' || kind === 'directOverflow') level = 'WARN';
  return { level, message: fields.key ? fields.key + ' ' + message : message };
}
