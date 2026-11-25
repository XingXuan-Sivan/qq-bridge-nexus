// 调度策略解析：内核默认值 + `config.wake` 覆盖 → 内核用的普通对象。
//
// 参数只有一条解析链：这里的 `DEFAULT_POLICY` → `config.wake.<name>` → 策略对象。
// 会话态不承载任何节奏参数：会话态是「这个群现在的状态」，不是「这个平台的手感」。
//
// 核心中立：这里不出现「礼貌」「拟人」「该不该回」，只出现「投递一次的成本与顺序」。

/** 明确冲 bot 来的原因：被别的唤醒挤掉就是事故，单独走 direct 档与 direct 桶。 */
const DIRECT_WAKE_REASONS = new Set(['private', 'atMention', 'ownerRelay', 'speaker']);

/**
 * 时钟类原因：它们属于「到点了」而不是「有信号了」。
 * 不消耗预算 —— timeout 被预算拦住会让会话停在「潜水已到期 + 没有任何定时器」的静默态，
 * 比省一次唤醒严重得多。
 */
const CLOCK_WAKE_REASONS = new Set(['timeout', 'resume', 'followup', 'idle', 'scheduled', 'admin', 'silenceEnded', 'roleRefresh', 'bootstrap']);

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

/**
 * 内核默认策略：没有平台声明、也没有 `config.wake` 时就是这一份。
 * 数值按「一次投递值多少钱」定：direct 快而少，ambient 慢而多，ebacklog 攒够三条再问。
 */
export const DEFAULT_POLICY = Object.freeze({
  adaptiveDebounce: true,
  directQuietMs: 1200,
  directMaxWaitMs: 3000,
  ambientQuietMs: 4000,
  ambientMaxWaitMs: 8000,
  directBudgetCapacity: 3,
  directRefillMs: 20000,
  ambientBudgetCapacity: 6,
  ambientRefillMs: 300000,
  backlogEnabled: true,
  backlogWakeAfter: 3,
  backlogQuietMs: 60000,
  // 热度：同一套规则在安静群与热闹群里换节拍。数值口径见 `src/scheduling/heat.mjs`。
  heat: {
    windowMs: 180000,
    hotMessages: 5,
    maxWakesPerHour: { idle: 4, warm: 8, hot: 12 },
    ambientCapacity: 3,
    // 热会话里，回合在跑时把新消息直接注进去（等回合结束再看就晚了）。
    injectAmbient: true,
  },
});

const toBool = (value, fallback) => (typeof value === 'boolean' ? value : fallback);
const toInt = (value, fallback, min, max) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const rounded = Math.round(n);
  if (rounded < min || rounded > max) return fallback;
  return rounded;
};

/**
 * 解析策略。`wake` 是 `config.wake` 段（引擎默认值之上叠了档案覆盖），
 * `defaults` 默认就是本文件的 `DEFAULT_POLICY`，平台想改手感写在 `config.wake` 里，不改这里。
 *
 * @param {object} [wake]
 * @param {object} [defaults]
 * @returns {{
 *   adaptiveDebounce: boolean,
 *   batching: { direct: {quietMs:number,maxWaitMs:number}, ambient: {quietMs:number,maxWaitMs:number} },
 *   pacing: { direct: {capacity:number,refillMs:number}, ambient: {capacity:number,refillMs:number} },
 *   backlog: { enabled: boolean, wakeAfter: number, quietMs: number },
 *   heat: { windowMs:number, hotMessages:number, maxWakesPerHour:{idle:number,warm:number,hot:number}, ambientCapacity:number }
 * }}
 */
export function resolveSchedulingPolicy(wake = {}, defaults = DEFAULT_POLICY) {
  const w = wake && typeof wake === 'object' ? wake : {};
  const d = defaults && typeof defaults === 'object' ? defaults : {};
  return {
    adaptiveDebounce: toBool(w.adaptiveDebounce, d.adaptiveDebounce),
    batching: {
      direct: {
        quietMs: toInt(w.directQuietMs, d.directQuietMs, 0, 600000),
        maxWaitMs: toInt(w.directMaxWaitMs, d.directMaxWaitMs, 0, 600000),
      },
      ambient: {
        quietMs: toInt(w.ambientQuietMs, d.ambientQuietMs, 0, 600000),
        maxWaitMs: toInt(w.ambientMaxWaitMs, d.ambientMaxWaitMs, 0, 600000),
      },
    },
    pacing: {
      direct: {
        capacity: toInt(w.directBudgetCapacity, d.directBudgetCapacity, 0, 1000),
        refillMs: toInt(w.directRefillMs, d.directRefillMs, 0, 86400000),
      },
      ambient: {
        capacity: toInt(w.ambientBudgetCapacity, d.ambientBudgetCapacity, 0, 1000),
        refillMs: toInt(w.ambientRefillMs, d.ambientRefillMs, 0, 86400000),
      },
    },
    backlog: {
      enabled: toBool(w.backlogEnabled, d.backlogEnabled),
      wakeAfter: toInt(w.backlogWakeAfter, d.backlogWakeAfter, 1, 1000),
      quietMs: toInt(w.backlogQuietMs, d.backlogQuietMs, 0, 3600000),
    },
    heat: {
      windowMs: toInt(w.heat?.windowMs, d.heat?.windowMs, 1000, 3600000),
      hotMessages: toInt(w.heat?.hotMessages, d.heat?.hotMessages, 1, 200),
      maxWakesPerHour: {
        idle: toInt(w.heat?.maxWakesPerHour?.idle, d.heat?.maxWakesPerHour?.idle, 0, 600),
        warm: toInt(w.heat?.maxWakesPerHour?.warm, d.heat?.maxWakesPerHour?.warm, 0, 600),
        hot: toInt(w.heat?.maxWakesPerHour?.hot, d.heat?.maxWakesPerHour?.hot, 0, 600),
      },
      ambientCapacity: toInt(w.heat?.ambientCapacity, d.heat?.ambientCapacity, 0, 100),
      injectAmbient: w.heat?.injectAmbient === undefined ? d.heat?.injectAmbient !== false : w.heat.injectAmbient === true,
    },
  };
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
