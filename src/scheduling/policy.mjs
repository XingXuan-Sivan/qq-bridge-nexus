// 调度策略：把「这份配置」翻译成引擎读的那几个字段，外加两张分类表。
//
// 配置从哪来：平台档案的 `scheduling:` 段（见 `config.mjs` 的 schema 与两档预设）。
// 这里不存默认值、不做校验——校验与默认值只有一份，就在 `config.mjs`。
//
// 核心中立：这里不出现「礼貌」「拟人」「该不该回」，只出现「投递一次的成本与顺序」。

import { resolveSchedulingConfig, toEnginePolicy, DEFAULT_SCHEDULING } from './config.mjs';

/** 明确冲 bot 来的原因：被别的唤醒挤掉就是事故，单独走 direct 档。 */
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
