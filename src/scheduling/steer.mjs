// 忙时让路：agent 正在跑长任务时，群里的新消息不该干等。
// 这里的规则只有一条主线——直接找上门的消息，往在途回合里插一句；其余排队。
// 插话本身有节流：同一回合最多 maxPerTurn 次，两次之间至少 gapMs，避免把工具调用挤碎。

/**
 * 决定这一枪要不要插进在途回合。
 * @param {object} args
 * @param {object} args.steer     平台调度的 steer 配置 {gapMs, maxPerTurn}
 * @param {object} args.state     调度器维护的会话状态（只用 steerCount / steerAt）
 * @param {string} args.tier      'direct' | 'ambient'
 * @param {string} args.reason    唤醒原因
 * @param {number} args.now       当前毫秒
 * @returns {{ok: boolean, because: string}}
 */
export function steerDecision({ steer = {}, state = {}, turn = null, tier, reason, now = Date.now() }) {
  const maxPerTurn = Math.max(0, Math.trunc(Number(steer.maxPerTurn) || 0));
  if (maxPerTurn <= 0) return { ok: false, because: 'disabled' };
  if (tier !== 'direct') return { ok: false, because: 'tier' };

  const count = Math.max(0, Math.trunc(Number(state.steerCount) || 0));
  if (count >= maxPerTurn) return { ok: false, because: 'limit' };

  const gapMs = Math.max(0, Math.trunc(Number(steer.gapMs) || 0));
  const lastAt = Number(state.steerAt) || 0;
  // 已经插过一次才需要看间隔：第一次不受限（steerAt 可能是 0，别把它当成「刚插过」）。
  if (gapMs > 0 && count > 0 && now - lastAt < gapMs) return { ok: false, because: 'gap' };

  return { ok: true, because: 'direct' };
}
