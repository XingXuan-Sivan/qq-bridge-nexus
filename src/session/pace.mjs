// 节奏闸门：只回答「现在合不合适说」，不回答「能不能说」。
//
// 许可（admission.mjs）先签发，这里只会把 speak 降成 hold，永远不会把 denied_* 变成允许，
// 也不读名单——名单与 operator 轴属于许可层。随机源可注入，测试不靠概率。

export const PACE_CODES = Object.freeze({
  cooldown: 'pace_cooldown',
  presence: 'pace_presence',
  skip: 'pace_skip',
  idle: 'pace_idle',
  probe: 'pace_probe',
});

/** 直接对话档：这些 reason 永不被节奏拦。 */
const DIRECT_REASONS = Object.freeze(['private', 'atMention', 'quote', 'keyword']);

/** 时钟类唤醒：我们自己排的下一枪，不是「群里的闲话」，不受在场窗口拦。 */
const CLOCK_REASONS = Object.freeze([
  'silenceEnded', 'idle', 'probe', 'resume', 'scheduled', 'timeout', 'bootstrap', 'roleRefresh', 'admin', 'followup',
]);

const SKIP_GRACE_MS = 60_000;
const PACE_STATE_KEYS = Object.freeze(['lastSpokeAt', 'presenceUntilAt', 'probedAt', 'skipped']);

function randInt(rng, min, max) {
  const lo = Math.max(0, Math.round(Number(min) || 0));
  const hi = Math.max(lo, Math.round(Number(max) || 0));
  if (hi === lo) return lo;
  return lo + Math.floor(rng() * (hi - lo));
}

function directOf(reason) {
  const value = String(reason ?? '');
  if (DIRECT_REASONS.includes(value)) return true;
  // 关键词触发在 reason 里带命中词（`keyword:小鲸鱼`），同样算直接档。
  return value.startsWith('keyword:');
}

function unreadCountOf(st) {
  const list = st?.unread;
  if (Array.isArray(list)) return list.length;
  return 0;
}

/** 会话节奏状态：缺省一份空状态，不写盘。 */
export function paceStateOf(st) {
  const pace = st?.pace;
  const source = pace && typeof pace === 'object' ? pace : {};
  return {
    lastSpokeAt: Number(source.lastSpokeAt) || 0,
    presenceUntilAt: Number(source.presenceUntilAt) || 0,
    probedAt: Number(source.probedAt) || 0,
    skipped: Array.isArray(source.skipped) ? source.skipped.slice() : [],
  };
}

function ensurePace(st) {
  if (!st) return { lastSpokeAt: 0, presenceUntilAt: 0, probedAt: 0, skipped: [] };
  if (!st.pace || typeof st.pace !== 'object') st.pace = {};
  for (const key of PACE_STATE_KEYS) {
    if (key === 'skipped') {
      if (!Array.isArray(st.pace.skipped)) st.pace.skipped = [];
    } else if (!Number.isFinite(Number(st.pace[key]))) {
      st.pace[key] = 0;
    }
  }
  return st.pace;
}

/**
 * 判定这一轮现在该不该开口。
 *
 * 返回 `{ action: 'speak' }` 或 `{ action: 'hold', code, retryAt? }`；`hold` 时调用方负责
 * 释放许可、不启动回合。`presence` 的 retryAt 取在场窗口到期时刻，`cooldown` 取冷却结束时刻。
 */
export function paceVerdict({ key, behavior, policy, st, reason, operator = false, now = Date.now(), rng = Math.random, cooldownFloorMs = 0 } = {}) {
  const pace = paceStateOf(st);
  const pacing = behavior?.pacing ?? {};
  const scheduling = policy ?? {};
  const direct = directOf(reason);
  // 1 直接档与操作者通道永不被节奏拦。
  if (direct || operator) return { action: 'speak' };

  // 2 冷却：距上次发言不足 cooldownMs。
  // 平台档案配的是常态冷却；热度高时调用方给一个下限（`cooldownFloorMs`），
  // 保证「刚说完就有人接话」时不至于一秒插一句 —— 取两者的较大值，档案仍可更严。
  const cooldownMs = Math.max(
    Math.max(0, Math.round(Number(scheduling.pacing?.cooldownMs) || 0)),
    Math.max(0, Math.round(Number(cooldownFloorMs) || 0)),
  );
  if (cooldownMs > 0 && pace.lastSpokeAt > 0 && now - pace.lastSpokeAt < cooldownMs) {
    return { action: 'hold', code: PACE_CODES.cooldown, retryAt: pace.lastSpokeAt + cooldownMs };
  }

  const presence = pacing.presenceWindowMs ?? { min: 0, max: 0 };
  const presenceOn = Number(presence.min) > 0 || Number(presence.max) > 0;
  const clockWake = CLOCK_REASONS.includes(String(reason ?? ''));

  // 3 在场限制：不在场时，群里的闲话不跟（自己排的时钟唤醒不算闲话）。
  if (presenceOn && !clockWake && !(pace.presenceUntilAt > now)) {
    return { action: 'hold', code: PACE_CODES.presence, retryAt: pace.presenceUntilAt || undefined };
  }

  // 4 选择性沉默：刚说过话就跳过；否则越热闹越容易少说。
  const skipProbability = Math.max(0, Math.min(1, Number(scheduling.skipProbability) || 0));
  if (skipProbability > 0 && reason === 'backlog') {
    const spokeRecently = pace.lastSpokeAt > 0 && now - pace.lastSpokeAt < SKIP_GRACE_MS;
    if (!spokeRecently) {
      const unread = unreadCountOf(st);
      const warn = Math.min(0.5, unread * 0.1);
      const threshold = skipProbability - warn;
      if (threshold > 0 && rng() < threshold) return { action: 'hold', code: PACE_CODES.skip };
    }
  }

  // 5 冷场主动开口：按 spin.probability 决定这次要不要冒泡；没冒就隔 spin.cooldownMs 再看。
  if (reason === 'idle') {
    const spin = scheduling.spin ?? {};
    const speakProbability = Math.max(0, Math.min(1, Number(spin.probability) || 0));
    if (speakProbability <= 0 || rng() >= speakProbability) {
      const retryMs = Math.max(0, Math.round(Number(spin.cooldownMs) || 0));
      return { action: 'hold', code: PACE_CODES.idle, retryAt: now + retryMs };
    }
  }

  // 6 冷场试探：本轮已经试探过就不再追一次。
  const probeAfterMs = Math.max(0, Math.round(Number(pacing.probeAfterMs) || 0));
  if (probeAfterMs > 0 && reason === 'silenceEnded' && pace.probedAt > 0 && now - pace.probedAt < probeAfterMs) {
    return { action: 'hold', code: PACE_CODES.probe };
  }

  return { action: 'speak' };
}

/**
 * 记一次「说了话」：更新 lastSpokeAt，并开启在场窗口（说过话就算在场，不只直接对话档）。
 * `probe` 为真时同时记 probedAt（冷场试探的冷却基准）。
 */
export function noteSpoken(st, { behavior, probe = false, now = Date.now() } = {}) {
  const pace = ensurePace(st);
  pace.lastSpokeAt = now;
  if (probe) pace.probedAt = now;
  const presence = behavior?.pacing?.presenceWindowMs ?? { min: 0, max: 0 };
  const min = Math.max(0, Math.round(Number(presence.min) || 0));
  const max = Math.max(min, Math.round(Number(presence.max) || 0));
  if (max > 0) pace.presenceUntilAt = now + randInt(Math.random, min, max);
  return pace;
}

/** 记下「看到但没回」的消息序号：只影响渲染，不影响准入。 */
export function noteSkipped(st, seqs = []) {
  const pace = ensurePace(st);
  const set = new Set(pace.skipped.map(Number).filter(Number.isSafeInteger));
  for (const seq of seqs || []) {
    const n = Number(seq);
    if (Number.isSafeInteger(n) && n > 0) set.add(n);
  }
  pace.skipped = [...set].sort((a, b) => a - b).slice(-200);
  return pace.skipped;
}

/** 清空节奏状态：传会话状态对象时就地删掉 `pace`，传 key 时只做空操作占位。 */
/**
 * 清掉一份会话运行状态上的节奏记账。
 *
 * 入参是状态对象本身（调用方自己查表，模块不认识存储）：会话退役、手动重置、
 * 换人接管都该清，否则新会话会继承上一次的 cooldown 与在场窗口。
 */
export function resetPace(state) {
  if (!state || typeof state !== 'object') return;
  delete state.pace;
}

/**
 * 拟人等待：这一轮的第一句回复要等多久（毫秒）。
 *
 * 只读 `pacing.replyDelayMs` 的区间，取一次随机值；区间上限为 0 表示不等。
 * 每轮只调用一次（由调用方记账），消息条数不影响等待时长。
 */
export function replyDelayOf(behavior, rng = Math.random) {
  const range = behavior?.pacing?.replyDelayMs ?? { min: 0, max: 0 };
  const min = Math.max(0, Math.round(Number(range.min) || 0));
  const max = Math.max(min, Math.round(Number(range.max) || 0));
  if (max <= 0) return 0;
  return randInt(rng, min, max);
}

export { directOf as isDirectReason };
