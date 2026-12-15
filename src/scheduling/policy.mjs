// 调度策略：把「这份配置」翻译成引擎读的那几个字段，外加两张分类表。
//
// 配置从哪来：平台档案的 `scheduling:` 段（见 `config.mjs` 的 schema 与两档预设）。
// 这里不存默认值、不做校验——校验与默认值只有一份，就在 `config.mjs`。
//
// 核心中立：这里不出现「礼貌」「拟人」「该不该回」，只出现「投递一次的成本与顺序」。

import { resolveSchedulingConfig, toEnginePolicy, DEFAULT_SCHEDULING } from './config.mjs';

/** 明确冲 bot 来的原因：被别的唤醒挤掉就是事故，单独走 direct 档。 */
const DIRECT_WAKE_REASONS = new Set(['replyFollow', 'private', 'atMention', 'quote', 'supplement', 'ownerRelay', 'speaker']);

/**
 * 时钟类原因：它们属于「到点了」而不是「有信号了」。
 * 不消耗预算 —— timeout 被预算拦住会让会话停在「潜水已到期 + 没有任何定时器」的静默态，
 * 比省一次唤醒严重得多。
 */
const CLOCK_WAKE_REASONS = new Set(['timeout', 'resume', 'followup', 'idle', 'proactive', 'scheduled', 'admin', 'silenceEnded', 'roleRefresh', 'bootstrap']);

/**
 * 唤醒原因 → 档位。原因可能带子类型（`keyword:小鲸鱼`、`speaker:昵称`），只取冒号前的基名。
 *
 * 未登记的原因落到 ambient 而不是 direct：漏登记的代价只是「慢一点」，
 * 反过来会让一条陌生原因无限量抢占 direct 额度。
 */
export function tierOf(reason) {
  const base = String(reason ?? '').split(':')[0];
  if (CLOCK_WAKE_REASONS.has(base)) return 'clock';
  if (DIRECT_WAKE_REASONS.has(base)) return 'direct';
  return 'ambient';
}

/** 内核默认策略（= 默认预设 `social-v2` 翻译出来的那一份）。 */
export const DEFAULT_POLICY = Object.freeze(toEnginePolicy(DEFAULT_SCHEDULING));

/**
 * 解析策略：配置 → 引擎策略。
 *
 * @param {object} [raw] 平台档案的 `scheduling:` 段（可含 `preset`）
 * @param {{preset?: string, source?: string}} [opts]
 */
export function resolveSchedulingPolicy(raw = {}, opts = {}) {
  return toEnginePolicy(resolveSchedulingConfig(raw, opts).config);
}

/** 某一档的合批窗口（`clock` 按 ambient 合批：它不该因为「是时钟」就少等或插队）。 */
export function batchLimits(policy, tier) {
  return tier === 'direct' ? policy.batching.direct : policy.batching.ambient;
}

/**
 * 唤醒原因 → 模型看得懂的那一层语义。
 *
 * 提示词不该出现 `atMention` / `backlog` 这类平台或调度内部的名字：它们每天都在变，
 * 模型也读不出「有人在等我」这层意思。对外只有四种：
 *   · `direct`   有人直接找它（私聊、@、引用、指名、托付）
 *   · `followup` 上一轮说完话后的收尾回看，没人叫它
 *   · `resume`   它自己约的「稍后再看」到点了
 *   · `ambient`  其余环境唤醒（积压、搭车、时钟、成员变化…）
 */
export function semanticWakeReason(reason) {
  const base = String(reason ?? '').split(':')[0];
  if (DIRECT_WAKE_REASONS.has(base)) return 'direct';
  if (base === 'followup') return 'followup';
  if (base === 'resume') return 'resume';
  return 'ambient';
}

/** 只消费适配器投影的会话形态、指向性和发言人。概率只控制段外入场。 */
export function signalReason(events, signal, inSegment, random = Math.random) {
  if (events.private && signal.shape === 'direct') return 'private';
  if (events.atMention && signal.atSelf) return 'atMention';
  if (events.quote && signal.quoteTargetIsSelf) return 'quote';
  if (events.nameMention && signal.named) return 'nameMention';
  if (events.keyword && signal.keyword) return `keyword:${signal.keyword}`;
  if (events.question && signal.question) return 'question';
  if (events.speakerIds?.some(id => String(id) === signal.senderId)) return `speaker:${signal.senderId}`;
  if (events.anyMessage) return 'anyMessage';
  if (!inSegment && events.probability > 0 && random() < events.probability) return 'probability';
  return null;
}

/** 发言人与回复目标同时指定时必须同时满足，外部活动不刷新静默时钟。 */
export function matchesPresence(win, signal) {
  return (!win.actorId || win.actorId === signal.senderId)
    && (!win.replyTo || win.replyTo === signal.replyTo);
}

/** 入站只做一次决定。策略不知道平台消息结构、模型会话和具体的计时器。 */
export function planInbound({ policy, signal, inSegment, busy, currentSpeaker, replyFollow, presence, lastAmbientAt, silentStreak = 0, now, random }) {
  const reason = signalReason(policy.trigger.events, signal, inSegment, random);
  const direct = reason && tierOf(reason) === 'direct';
  const relevant = presence && matchesPresence(presence, signal);
  if (presence && !relevant && !direct) return { action: 'buffer' };
  const selected = Boolean(relevant && (presence.actorId || presence.replyTo));
  const focused = selected || (relevant && presence.purpose === 'reply');
  // 明确在和别人说话时不抢答。点名、主动等待的目标和显式全收仍按原意处理。
  const named = reason === 'nameMention';
  if (policy.trigger.ignoreOtherTargets && signal.addressedElsewhere && !direct && !selected && !named && !policy.trigger.events.anyMessage) {
    return { action: 'buffer' };
  }
  const same = signal.senderId && signal.senderId === currentSpeaker && (busy || inSegment);
  // 只有角色实际接过话的那个人能优先接续一批。旁人的闲聊不会接管这个窗口。
  const follow = Boolean(inSegment && !presence && !signal.addressedElsewhere && !signal.backfill &&
    signal.shape !== 'direct' && replyFollow && !direct);
  const target = focused || (same && busy) || follow;
  const why = direct ? reason : follow ? 'replyFollow' : target ? 'supplement' : reason || 'ambient';
  const plan = { reason: why, tier: tierOf(why), attention: Boolean(busy && (direct || target)), relevant: Boolean(relevant) };
  // 普通回看限频是旁听，不在到期时重放旧消息。保留当前人的接话与明确邀请。
  const threshold = policy.presence.listenAfter;
  const backoff = inSegment && threshold > 0 && silentStreak >= threshold
    ? (silentStreak >= threshold * 2 ? 4 : 2) : 1;
  if (!direct && !target && !named && !policy.trigger.events.anyMessage &&
      lastAmbientAt != null && now - lastAmbientAt < policy.pacing.ambientIntervalMs * backoff) {
    return { action: 'buffer' };
  }
  if (relevant && presence.purpose === 'reply') {
    return { ...plan, action: 'wait', until: Math.min(presence.deadlineAt, now + presence.quietMs) };
  }
  // 段外首轮交给合批。段内普通续句等短暂停顿，连续来信也有硬截止。
  if (!presence && policy.presence.joinMs && (follow || (inSegment && !reason) ||
      (same && (!reason || reason === 'private')))) {
    return { ...plan, action: 'wait', until: now + policy.presence.joinMs, maxWaitMs: policy.batching.ambient.maxWaitMs || policy.presence.joinMs };
  }
  if (reason || inSegment || relevant) return { ...plan, action: 'deliver', immediate: Boolean(follow || relevant || (direct && (inSegment || busy))) };
  return { action: policy.backlog.enabled ? 'backlog' : 'buffer' };
}
