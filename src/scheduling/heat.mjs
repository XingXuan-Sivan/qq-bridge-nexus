// 热度：这个会话现在有多热闹，以及「热闹时该把节拍调成什么样」。
//
// 只回答一个问题：同一条规则，在安静的群和聊得正热的群里，应该用同一个节拍吗？
// 不应该。安静时慢一点更省，热闹时快一点才接得上话。
//
// 它不是新的状态机，也不是「活跃就一定发言」的开关：产物只有两样 —— 一个档位，
// 和一份把该档位套进调度策略的副本。要不要开口仍然由 `wakeOf`/`paceVerdict` 决定。
//
// 数据来源是会话里已经在记的未读与最近消息（`st.unread` / `st.recentMessages`），
// 不新增落盘文件、不新增定时器：热度是「读出来的」，不是「攒出来的」。

/** 三档，从静到热。 */
export const HEAT_TIERS = ['idle', 'warm', 'hot'];

/**
 * clock 档里「自己想开口」的原因：和 backlog 一样由系统发起，按 ambient 桶限额。
 * 其余 clock（`timeout`/`resume`/`bootstrap`/`roleRefresh`/`admin`）是恢复与系统事件 ——
 * 被预算拦住的 timeout 会让会话停在「到期且没有定时器」的死态，不能计。
 */
export const CLOCK_SPEAK_REASONS = Object.freeze(['followup', 'idle', 'silenceEnded', 'probe']);

/**
 * 这次唤醒该扣哪个桶：`direct` / `ambient` / `null`（不扣）。
 *
 * 单独拎出来是因为它是一处口径而不是一处实现：`clock` 不等于「免费」，
 * 里面那几种自己找话说的唤醒必须算进 ambient，否则「每小时最多说几次」形同虚设。
 */
export function bucketTierOf(reason, tier) {
  const base = String(reason ?? '').split(':')[0];
  if (tier === 'clock') return CLOCK_SPEAK_REASONS.includes(base) ? 'ambient' : null;
  if (tier === 'direct' || tier === 'ambient') return tier;
  return null;
}

/**
 * 回合在跑时，这条新消息要不要直接注进去。
 *
 * 直接找上门的永远注；群聊里的普通消息只在 `hot` 且开关打开时注 —— 冷群注进去只是
 * 打断它写半截的话，热群不注就等于永远晚一轮。
 */
export function shouldInjectAmbient(heat, policy) {
  if (!heat || heat.tier !== 'hot') return false;
  return policy?.heat?.injectAmbient !== false;
}

/** 内核默认：3 分钟窗口里 5 条算热。 */
export const DEFAULT_HEAT = Object.freeze({
  windowMs: 180000,
  hotMessages: 5,
  maxWakesPerHour: Object.freeze({ idle: 4, warm: 8, hot: 12 }),
  ambientCapacity: 3,
});

const num = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

const messageSeq = (msg) => Number(msg?.seq ?? msg?.messageId ?? 0) || 0;
const messageAt = (msg) => {
  const at = Number(msg?.time ?? msg?.at ?? 0);
  return Number.isFinite(at) && at > 0 ? at : 0;
};

/**
 * 窗口内的消息条数。
 *
 * 未读与最近消息有重叠（未读也进 recentMessages），所以按 `seq` 去重；
 * 同一条消息被算两次会让热度虚高，安静群被误判成热。
 */
export function heatCount(st, { windowMs = DEFAULT_HEAT.windowMs, now = Date.now() } = {}) {
  const since = now - Math.max(0, windowMs);
  const seen = new Set();
  let count = 0;
  const pools = [Array.isArray(st?.unread) ? st.unread : [], Array.isArray(st?.recentMessages) ? st.recentMessages : []];
  for (const pool of pools) {
    for (const msg of pool) {
      const at = messageAt(msg);
      if (!at || at < since) continue;
      const id = messageSeq(msg);
      if (id) {
        if (seen.has(id)) continue;
        seen.add(id);
      }
      count += 1;
    }
  }
  return count;
}

/**
 * 算热度档位。
 *
 * `hot` 需要两个条件同时成立：群里热闹（窗口内条数达标）**并且**自己刚说过话。
 * 只满足前者是 `warm` —— 一个没开过口的群再热闹，也不该让它抢着插话；
 * 那样就退化成「活跃就一定发言」，正是要避免的那件事。
 *
 * @param {object} st 会话状态（读 `unread` / `recentMessages` / `pace.lastSpokeAt`）
 * @param {{ policy?: object, now?: number }} [opts]
 * @returns {{ tier: 'idle'|'warm'|'hot', count: number, spokeRecently: boolean }}
 */
export function heatOf(st, { policy, now = Date.now() } = {}) {
  const heat = policy?.heat ?? DEFAULT_HEAT;
  const windowMs = num(heat.windowMs, DEFAULT_HEAT.windowMs);
  const hotMessages = Math.max(1, num(heat.hotMessages, DEFAULT_HEAT.hotMessages));
  const count = heatCount(st, { windowMs, now });
  const lastSpokeAt = num(st?.pace?.lastSpokeAt, 0);
  const spokeRecently = lastSpokeAt > 0 && now - lastSpokeAt <= windowMs;
  if (count >= hotMessages) return { tier: spokeRecently ? 'hot' : 'warm', count, spokeRecently };
  if (count > 0) return { tier: 'warm', count, spokeRecently };
  return { tier: 'idle', count, spokeRecently };
}

/**
 * 把热度套进策略：返回一份覆盖过的副本，原策略不动。
 *
 * 覆盖的只有四类参数，都是「同一条规则下换节拍」而不是换规则：
 *   · ambient 气泡安静窗与最长等待（热时更短）
 *   · ambient 预算桶的补满速度（由每小时上限换算）
 *   · backlog 的安静阈值（热时不用等那么久才喊）
 * direct 档一概不动：被人直接找上门的响应速度不该随群热闹程度变。
 */
export function effectivePolicy(policy, heatTier = 'warm') {
  if (!policy || !policy.batching || !policy.pacing) return policy;
  const tier = HEAT_TIERS.includes(heatTier) ? heatTier : 'warm';
  const heat = policy.heat ?? DEFAULT_HEAT;
  const perHour = num(heat.maxWakesPerHour?.[tier], DEFAULT_HEAT.maxWakesPerHour[tier]);
  // 0 表示不限：桶容量无限、回填即时，避免「写 0 反而变成最严格」。
  const limited = perHour > 0;
  const refillMs = limited ? Math.round(3600000 / perHour) : 0;
  const ambientQuietMs = tier === 'hot' ? 2000 : tier === 'warm' ? null : 8000;
  const ambientMaxWaitMs = tier === 'hot' ? 4000 : null;
  const backlogQuietMs = tier === 'hot' ? 20000 : null;
  return {
    ...policy,
    batching: {
      ...policy.batching,
      ambient: {
        quietMs: ambientQuietMs ?? policy.batching.ambient.quietMs,
        maxWaitMs: ambientMaxWaitMs ?? policy.batching.ambient.maxWaitMs,
      },
    },
    pacing: {
      ...policy.pacing,
      ambient: {
        capacity: limited ? num(heat.ambientCapacity, DEFAULT_HEAT.ambientCapacity) : Infinity,
        refillMs,
      },
    },
    backlog: {
      ...policy.backlog,
      quietMs: backlogQuietMs ?? policy.backlog.quietMs,
    },
  };
}
