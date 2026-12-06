// 发言额度的纯逻辑：窗口裁剪、三道闸、以及「接近上限时变慢」的减速带。
//
// 放在这里而不是桥接里，是为了让判定可以脱离进程单测——桥接只负责取窗口、
// 调 decideSend、必要时 sleep，以及把命中记下来。
//
// 口径：
//   · 一批算一格：一次发送调用（可能拆成几条气泡、带媒体、带顺手动作）只占一格；
//   · 突发上限对所有人都生效，单位是「批/分钟」，按平台账号计（多会话共享）；
//   · 主动开口（ambient/idle/proactive 这类没人找它的回合）另有一小时上限；
//   · 被动回复（私聊/@/引用/backlog/continuity/手动发送）没有小时上限，只受突发与兜底约束。

/** 兜底：任何情况下都不允许超过这个量。正常聊天碰不到，只在失控循环时生效。 */
export const SEND_CEILING_PER_HOUR = 240;

/** 自己决定开口的唤醒理由。其余（私聊/@/引用/backlog/continuity/手动发送）都算被动回复。 */
const PROACTIVE_WAKE_REASONS = new Set(['ambient', 'idle', 'proactive', 'spin']);

/** 唤醒理由 → 这一批的类别。没理由（手动接口）按被动算：宁可少拦，不误伤。 */
export function sendClassOfWakeReason(reason) {
  return PROACTIVE_WAKE_REASONS.has(String(reason ?? '')) ? 'proactive' : 'reactive';
}

/**
 * 减速台阶：最近 60 秒已经发了这么多批，就在这一批之前多等一会儿。
 * 从高到低排列，取第一个命中的。
 */
export const SEND_GAP_STEPS = Object.freeze([
  Object.freeze({ at: 6, extraMs: 2000 }),
  Object.freeze({ at: 3, extraMs: 1000 }),
]);

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

function finiteCount(value) {
  const n = Math.round(Number(value) || 0);
  return n > 0 ? n : 0;
}

/** 丢掉窗口里超过一小时的条目。 */
export function trimWindow(window, now) {
  return (Array.isArray(window) ? window : []).filter((item) => now - Number(item?.at ?? 0) < HOUR_MS);
}

/** 最近 ms 毫秒内的批数（可限定某一类）。 */
export function countSince(window, now, ms, klass) {
  return (Array.isArray(window) ? window : []).filter((item) => {
    if (now - Number(item?.at ?? 0) >= ms) return false;
    return klass ? item?.klass === klass : true;
  }).length;
}

/** 这一批之前该多等多少毫秒。 */
export function adaptiveGapMs(window, now) {
  const recent = countSince(window, now, MINUTE_MS);
  return SEND_GAP_STEPS.find((step) => recent >= step.at)?.extraMs ?? 0;
}

/**
 * 判定这一批能不能发。
 *
 * @param {{ window?: Array<{at:number, klass:string}>, now: number, klass: string,
 *           limits: { sendPerMinute?: number, proactivePerHour?: number } }} input
 * @returns {{ ok: boolean, code?: 'burst'|'proactive'|'ceiling', minute: number, hour: number, proactiveHour: number, extraGapMs: number }}
 */
export function decideSend({ window, now, klass, limits } = {}) {
  const entries = trimWindow(window, now);
  const minute = countSince(entries, now, MINUTE_MS);
  const hour = countSince(entries, now, HOUR_MS);
  const proactiveHour = countSince(entries, now, HOUR_MS, 'proactive');
  const sendPerMinute = finiteCount(limits?.sendPerMinute);
  const proactivePerHour = finiteCount(limits?.proactivePerHour);
  const base = { minute, hour, proactiveHour, extraGapMs: 0 };

  if (sendPerMinute > 0 && minute + 1 > sendPerMinute) {
    return { ok: false, code: 'burst', ...base };
  }
  if (klass === 'proactive' && proactivePerHour > 0 && proactiveHour + 1 > proactivePerHour) {
    return { ok: false, code: 'proactive', ...base };
  }
  if (hour + 1 > SEND_CEILING_PER_HOUR) {
    return { ok: false, code: 'ceiling', ...base };
  }
  return { ok: true, ...base, extraGapMs: adaptiveGapMs(entries, now) };
}
