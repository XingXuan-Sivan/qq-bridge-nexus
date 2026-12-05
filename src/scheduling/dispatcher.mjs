// 唤醒调度（SPEC §4.2）。
//
// 「什么时候叫醒这个会话」只在这里算：判忙、判合批、判静默、判 deferred 各写一遍，
// 改一个判断要同时读三处是之前的问题。抽成纯函数之后，输入是快照、输出一个决定，
// 可以单测，也能被不同入口重复调用而不漂。
//
// 决策顺序是固定的（先到先判）：
//   暂停 → 静默 → 回合在跑 → 有未到期的 deferred（被点名则穿透）→ 合批窗口未到 → 唤醒
//
// 预算不在这里：token 只有真要开口时才知道该花哪个桶，扣在投递口（`sendWakePromptV2`），
// 调度只回答「现在叫还是等」。两处都判会互相打架，详情见 TASKS 的 DEV-007。

import { batchDelayMs } from './batching.mjs';
import { effectivePolicy } from './heat.mjs';

export const DISPATCH_ACTIONS = ['wake', 'defer'];
export const DISPATCH_TIERS = ['direct', 'ambient'];
export const DISPATCH_REASONS = ['direct', 'ambient', 'resume', 'followup'];
export const DISPATCH_QUEUE_REASONS = ['busy', 'batch', 'paused', 'silenced'];
// 注意：没有 `probe`。真正「主动看一眼」是 `src/session/pace.mjs` 的试探去重（`spin.idle.cooldownMs`）
// 触发 `silenceEnded`，它走时钟档；在这里留一个没人发的原因，只会让文档写出一条实际不存在的链路。

const clampMs = (value, fallback = 0) => {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? num : fallback;
};

/**
 * 算一次唤醒计划。纯函数：不读时钟、不写状态、不碰会话。
 *
 * @param {object} input
 * @param {string} input.key
 * @param {number} input.now
 * @param {{ paused?: boolean, silenced?: boolean, busy?: boolean, deferred?: {until?: number, onEvent?: string}|null, lastIncomingAt?: number }} input.state
 * @param {object} input.policy 调度策略（`resolveSchedulingPolicy` 的结果）
 * @param {{ directed?: boolean, pending?: number, lastAt?: number, batchFrom?: number, batchTo?: number }} input.inbox
 * @param {{ baseMs?: number, maxWaitMs?: number, firstAt?: number, prevAt?: number, tier?: string, reason?: string }} [input.batch]
 * @param {{ tier?: 'idle'|'warm'|'hot', count?: number }|null} [input.heat] 热度（`heatOf` 的结果）；
 *   给了就按该档位覆盖 ambient 节拍与预算补满速度，没给则用原策略。
 * @returns {{action:'wake'|'defer', tier:'direct'|'ambient', dueAt:number, reason:string, batch:{from:number,to:number,count:number}, heat:object|null, queuedBecause?:string, waitMs:number}}
 */
export function planDispatch(input) {
  const now = clampMs(input?.now, Date.now());
  const state = input?.state ?? {};
  const inboxCfg = input?.inbox ?? {};
  const heat = input?.heat ?? null;
  // 热度只改节拍不改规则：策略副本在这里生成，调用方拿到的 `policy` 保持原样。
  const policy = heat?.tier ? effectivePolicy(input?.policy, heat.tier) : input?.policy;
  const directed = inboxCfg.directed === true;
  const tier = directed ? 'direct' : (input?.batch?.tier === 'direct' ? 'direct' : 'ambient');
  const batch = {
    from: Number(inboxCfg.batchFrom ?? 0) || 0,
    to: Number(inboxCfg.batchTo ?? 0) || 0,
    count: Math.max(0, Number(inboxCfg.pending ?? Math.max(0, (Number(inboxCfg.batchTo) || 0) - (Number(inboxCfg.batchFrom) || 0))) || 0),
  };
  const base = { tier, reason: reasonOf({ directed, batchReason: input?.batch?.reason, deferred: state.deferred }), batch, heat };

  if (state.paused === true) {
    return { ...base, action: 'defer', dueAt: now, queuedBecause: 'paused', waitMs: 0 };
  }
  if (state.silenced === true) {
    return { ...base, action: 'defer', dueAt: now, queuedBecause: 'silenced', waitMs: 0 };
  }
  // 回合还在跑：这一批只能等它结束。调用方在回合收尾时会重新 plan，所以 dueAt 给 now。
  if (state.busy === true) {
    return { ...base, action: 'defer', dueAt: now, queuedBecause: 'busy', waitMs: 0 };
  }
  // 未到期的 deferred：被点名就穿透（`directed` 优先级高于「别叫我」），否则等到期。
  const deferredUntil = clampMs(state.deferred?.until, 0);
  if (deferredUntil > now) {
    if (directed) {
      return { ...base, action: 'wake', dueAt: now, waitMs: 0 };
    }
    return { ...base, action: 'defer', dueAt: deferredUntil, waitMs: deferredUntil - now };
  }
  // 合批窗口：窗口没到就等到窗口末；`firstAt` 是这一批第一条的到达时间，
  // `prevAt` 是上一条，给了就在「上一条之后」重新计时（追加重置窗口）。
  const windowMs = windowOf({ policy, tier, now, batch: input?.batch });
  if (windowMs > 0) {
    return { ...base, action: 'defer', dueAt: now + windowMs, queuedBecause: 'batch', waitMs: windowMs };
  }
  return { ...base, action: 'wake', dueAt: now, waitMs: 0 };
}

function reasonOf({ directed, deferred }) {
  if (directed) return 'direct';
  if (deferred && clampMs(deferred.until, 0) > 0) return 'resume';
  return 'ambient';
}

/**
 * 还差多久到合批窗口末。
 *
 * 直接复用 `batchDelayMs`：窗口算法只有一份，改参数时不会出现「两处各算一套」
 * 的情况 —— 之前线上和影子各写一遍，调参就把两边调漂了。
 */
export function windowOf({ policy, tier, now, batch } = {}) {
  // 策略来自 `resolveSchedulingPolicy`，窗口参数在 `policy.batching[tier]` 下。
  // 早先这里读的是扁平的 `policy.directBaseMs`，而真实策略是嵌套的，两者对不上，
  // 结果配置里改窗口永远不生效、线上一直是默认值 —— 别再退回扁平字段。
  const limit = policy?.batching?.[tier];
  if (!limit) return 0;
  const quietMs = clampMs(limit.quietMs);
  const maxWaitMs = clampMs(limit.maxWaitMs);
  if (maxWaitMs <= 0) return 0;
  const firstAt = clampMs(batch?.firstAt, null) ?? now;
  const prevAt = clampMs(batch?.prevAt, 0);
  return batchDelayMs({
    now,
    firstAt,
    prevAt,
    quietMs,
    maxWaitMs,
    adaptive: policy.adaptiveDebounce !== false,
  });
}
