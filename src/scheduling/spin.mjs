// 平台无关的主动机会。只计算下一次检查和候选原因，发言准入与实际发送由出站路径负责。
export const isSpin = reason => reason === 'idle' || reason === 'proactive';
export const needsInitiative = reason => isSpin(reason) || reason === 'timeout' || reason === 'followup' || reason === 'resume';

export function leaseEnd(lease) {
  if (!lease || lease.infinite === true) return 0;
  return typeof lease.sleepUntil === 'number' ? lease.sleepUntil : Date.parse(lease.sleepUntil) || 0;
}

export function sleeping(lease, now, pause = true) {
  return pause && leaseEnd(lease) > now;
}

const enabled = stage => stage?.enabled !== false && stage?.afterMs > 0 && stage.probability > 0;

function nextCheck(stage, now, random) {
  if (!enabled(stage)) return 0;
  const { min, max } = stage.intervalMs;
  return now + Math.round(min + random() * (max - min));
}

export function startClock(spin, now, random = Math.random) {
  return { check: nextCheck(spin.proactive, now, random), probe: 0, retries: 0, wait: 0 };
}

export function nextDeadline(clock) {
  return Math.min(clock.probe || Infinity, clock.check || Infinity);
}

// 来信只推迟尚未到期的首探，不能让随机检查永远被推后，也不重启已结束的试探。
export function incoming(clock, idle, now) {
  if (!clock) return;
  clock.probe = !clock.wait && clock.probe > now && enabled(idle) ? now + idle.afterMs : 0;
  clock.wait = 0;
  if (!clock.probe) clock.retries = 0;
}

export function spoken(st, idle, now, reason) {
  const clock = st.spinClock;
  if (reason === 'proactive') st.lastProactiveAt = now;
  if (reason === 'idle') st.lastProbeAt = now;
  if (!clock) return;
  clock.probe = 0;
  clock.wait = 0;
  if (!enabled(idle) || reason === 'proactive') return;
  if (reason === 'idle') {
    // 同一轮可以发多条，追加次数只在机会到期时扣减。
    clock.wait = now + idle.retryAfterMs;
    if (idle.retryAfterMs && clock.retries > 0) clock.probe = clock.wait;
    return;
  }
  if (!st.lastIncomingAt || now - st.lastIncomingAt > idle.afterMs || needsInitiative(reason) || reason === 'scheduled') return;
  clock.retries = idle.maxProbes;
  clock.probe = now + idle.afterMs;
}

// 即使忙碌、离线、静默或预算不足，也消费这一次机会。绝不补发。
export function due(st, spin, now, random = Math.random) {
  const clock = st.spinClock;
  const { idle, proactive } = spin;
  const check = clock.check > 0 && clock.check <= now;
  if (check) clock.check = nextCheck(proactive, now, random);
  if (clock.probe && clock.probe <= now) {
    clock.probe = 0;
    if (!enabled(idle)) return;
    if (clock.wait) clock.retries--;
    else if (st.lastProbeAt && now - st.lastProbeAt < idle.cooldownMs) return;
    return 'idle';
  }
  if (!check || clock.probe || clock.wait > now || !enabled(proactive)) return;
  if (now - (st.lastIncomingAt || 0) < proactive.afterMs) return;
  if (st.lastProactiveAt && st.lastProactiveAt >= (st.lastIncomingAt || 0)
      && now - st.lastProactiveAt < proactive.unansweredMs) return;
  return 'proactive';
}

export function probability(spin, reason, st, now) {
  const stage = spin[reason];
  if (!stage || stage.enabled === false) return 0;
  let p = Math.min(1, Math.max(0, Number(stage.probability) || 0));
  const d = spin.dynamic;
  if (reason !== 'proactive' || !d?.enabled) return p;
  if (st.lastAiReplyAt && now - st.lastAiReplyAt < d.recentMs) p *= d.recentFactor;
  const hour = new Date(now).getHours();
  const night = d.nightStart > d.nightEnd
    ? hour >= d.nightStart || hour < d.nightEnd
    : hour >= d.nightStart && hour < d.nightEnd;
  if (night) p *= d.nightFactor;
  if (d.hourlyCount > 0 && (st.sentTimes ?? []).filter(t => t > now - 3600000).length >= d.hourlyCount) p *= d.frequentFactor;
  return p;
}
