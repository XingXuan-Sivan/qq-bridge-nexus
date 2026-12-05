// 节奏闸门：只回答「现在合不合适说」，不回答「能不能说」。
//
// 许可（admission.mjs）先签发，这里只会把 speak 降成 hold，永远不会把 denied_* 变成允许，
// 也不读名单——名单与 operator 轴属于许可层。随机源可注入，测试不靠概率。
// 所有时间参数都来自调度段（`policy`，见 src/scheduling/config.mjs）；行为段不参与判定。

export const PACE_CODES = Object.freeze({
  cooldown: 'pace_cooldown',
  skip: 'pace_skip',
  idle: 'pace_idle',
  probe: 'pace_probe',
});

/** 直接对话档：这些 reason 永不被节奏拦。 */
const DIRECT_REASONS = Object.freeze(['private', 'atMention', 'quote', 'keyword']);

const SKIP_GRACE_MS = 60_000;
const PACE_STATE_KEYS = Object.freeze(['lastSpokeAt', 'probedAt', 'skipped']);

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
    probedAt: Number(source.probedAt) || 0,
    skipped: Array.isArray(source.skipped) ? source.skipped.slice() : [],
  };
}

function ensurePace(st) {
  if (!st) return { lastSpokeAt: 0, probedAt: 0, skipped: [] };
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
 * 释放许可、不启动回合。`retryAt` 取对应闸门的到期时刻，没有明确到期时刻就不给。
 */
export function paceVerdict({ key, policy, st, reason, operator = false, now = Date.now(), rng = Math.random, cooldownFloorMs = 0 } = {}) {
  const pace = paceStateOf(st);
  const scheduling = policy ?? {};
  const spin = scheduling.spin ?? {};
  const idleStage = spin.idle ?? {};
  const proactiveStage = spin.proactive ?? {};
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

  // 3 选择性沉默：刚说过话就跳过；否则越热闹越容易少说。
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

  // 4 冷场：试探与主动开话题各按自己阶段的概率决定这次要不要冒泡，
  //   没冒就隔对应阶段的冷却再看。
  const stage = reason === 'idle' ? idleStage : (reason === 'proactive' ? proactiveStage : null);
  if (stage) {
    const speakProbability = Math.max(0, Math.min(1, Number(stage.probability) || 0));
    if (speakProbability <= 0 || rng() >= speakProbability) {
      const retryMs = Math.max(0, Math.round(Number(stage.cooldownMs) || 0));
      return { action: 'hold', code: PACE_CODES.idle, retryAt: now + retryMs };
    }
  }

  // 5 冷场试探：刚试探过就不再追一次，间隔取试一试阶段的冷却。
  const probeCooldownMs = Math.max(0, Math.round(Number(idleStage.cooldownMs ?? proactiveStage.cooldownMs) || 0));
  if (probeCooldownMs > 0 && reason === 'silenceEnded' && pace.probedAt > 0 && now - pace.probedAt < probeCooldownMs) {
    return { action: 'hold', code: PACE_CODES.probe };
  }

  return { action: 'speak' };
}

/**
 * 记一次「说了话」：更新 lastSpokeAt；`probe` 为真时同时记 probedAt（冷场试探的冷却基准）。
 *
 * 在场由调度段的段式在场（`presence.*`）表达，不再有第二个窗口记在这里。
 */
export function noteSpoken(st, { probe = false, now = Date.now() } = {}) {
  const pace = ensurePace(st);
  pace.lastSpokeAt = now;
  if (probe) pace.probedAt = now;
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

/**
 * 清掉一份会话运行状态上的节奏记账。
 *
 * 入参是状态对象本身（调用方自己查表，模块不认识存储）：会话退役、手动重置、
 * 换人接管都该清，否则新会话会继承上一次的 cooldown。
 */
export function resetPace(state) {
  if (!state || typeof state !== 'object') return;
  delete state.pace;
}

/**
 * 拟人等待：这一轮的第一句回复要等多久（毫秒）。
 *
 * 只读调度段的 `pacing.replyDelayMs` 区间，取一次随机值；区间上限为 0 表示不等。
 * 每轮只调用一次（由调用方记账），消息条数不影响等待时长。
 */
export function replyDelayOf(policy, rng = Math.random) {
  const range = policy?.pacing?.replyDelayMs ?? { min: 0, max: 0 };
  const min = Math.max(0, Math.round(Number(range.min) || 0));
  const max = Math.max(min, Math.round(Number(range.max) || 0));
  if (max <= 0) return 0;
  return randInt(rng, min, max);
}

export { directOf as isDirectReason };
