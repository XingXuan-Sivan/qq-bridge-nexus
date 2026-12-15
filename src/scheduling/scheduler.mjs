// 会话调度状态机。
//
// 一个会话任一时刻只处于一个状态，只有一个到期时间；所有「等一会儿再看」都只是
// 状态里的一个时间戳，不再各自挂一只定时器。执行动作（开回合、注入、投递）由
// 调用方通过 hooks 提供，这里只决定「什么时候该发生什么」。
//
// 「段」（run）是发言之后的那一段连续在场：段里的第一条消息开一枪，之后同一段里的
// 直接来信优先，普通消息可按段内节拍合批。
//   · `presence.observeMs`：段内静默多久算结束（v2 = 5 分钟）；
//   · `presence.runMs`：段的最长寿命（到点无论有没有人都结账）；
//   · `presence.reviewMs`：普通消息的回看间隔。
// 段的寿命与「回合」不同：一段可以跨多个回合，段到期不终止执行中的任务。

import { isSpin, needsInitiative } from './spin.mjs';
import { steerDecision } from './steer.mjs';

export const SCHEDULER_STATES = Object.freeze([
  'idle',        // 无待办，等事件
  'delaying',    // 已在合批窗口里等
  'opening',     // 窗口到，正在开回合（准入 + 预算）
  'busy',        // 回合在飞
  'observing',   // 说完还在场，接注入
  'held',        // 在场保持，等接话
  'suspended'    // 主动退场
]);

const DIRECT_TIER = 'direct';
const AMBIENT_TIER = 'ambient';
// setTimeout 超过 2^31-1ms 会按 1ms 触发；远未来的睡眠按小步长续期，每段都用当前时间重算。
const SLEEP_CHUNK_MS = 100_009;

// 「想开一枪但外面还忙」的退避：首枪 1 秒，逐步翻倍到 30 秒封顶。
// 这一步存在的意义只有一个——任何时刻这个会话都必须有一只定时器接着，
// 不能停在「没有回合、也没有定时器」的状态里等一个可能永远不来的回调。
const QUEUE_RETRY_BASE_MS = 1_000;
const QUEUE_RETRY_MAX_MS = 30_000;

// `busy` 的租约：进入 busy 时挂一个自检，到点确认「真的还有回合在跑」。
// 没有就收回来——这条不变式比任何一条早退路径都可靠。
const BUSY_LEASE_MS = 20_000;

// 未设置批量回看节拍时，仅以此间隔检查段内遗漏的待办。
const RUN_CHECK_MS = 30_000;

function emptyState(key) {
  return {
    key,
    state: 'idle',
    reason: '',
    tier: AMBIENT_TIER,
    priority: 0,
    since: 0,
    dueAt: 0,
    windowUntil: 0,
    observeUntil: 0,
    holdUntil: 0,
    steerCount: 0,
    delivery: null,
    waiting: null,
    steerAt: 0,
    deferred: null,
    pending: 0,
    // 「段」：发言之后的那一段连续在场。runId=0 表示当前不在段里。
    runId: 0,
    runStartAt: 0,
    runCapAt: 0,
    runExchanges: 0,
    silentStreak: 0,
    leaveEpoch: 0,
    runCheckAt: 0,
    runCheckMs: 0,
    runPending: 0,
    runEndReason: '',
    followSpeaker: '',
    followUntil: 0,
    lastLine: '',
    // 「想开一枪，但外面已经有回合在跑」时的重试计数：退避重排，不占着 busy 干等。
    queueAttempts: 0,
    busyCheckAt: 0,
    // 被挡下的消息里最强的那一条：direct 找上门（@ / 引用 / 私聊）必须跟着这一枪走到下一次开口，
    // 不能因为「回合收尾时只剩一个计数」就被降级成 ambient 水聊。
    carryTier: '',
    carryReason: '',
    statePath: []
  };
}

/**
 * @param {object} deps
 * @param {() => number} deps.now 时钟，测试注入
 * @param {() => number} deps.rng 随机数，测试注入
 * @param {(key: string) => object} deps.policy 当前会话的调度策略（含 batch/presence/observe/steer/budget）
 * @param {(entry: object) => void} deps.ledger 台账
 * @param {(key: string, plan: object) => {ok: boolean, busy?: boolean, denyCode?: string}} deps.openTurn
 *       开回合；ok=false 表示被拒，busy=true 表示已有回合在跑（沿用并留待注入）
 * @param {(key: string, message: object) => boolean} deps.inject 往在途回合塞消息；返回是否送达
 * @param {(key: string, tier: string) => {ok: boolean, bucket?: string, retryAt?: number}} deps.takeBudget
 *        预算；只在 opening 成功前调用
 */
export function createScheduler(deps) {
  const now = deps.now ?? Date.now;
  const rng = deps.rng ?? Math.random;
  const policyOf = deps.policy ?? (() => ({}));
  const ledger = deps.ledger ?? (() => {});
  const openTurn = deps.openTurn ?? (() => ({ ok: false, denyCode: 'no_opener' }));
  const inject = deps.inject ?? (() => false);
  const takeBudget = deps.takeBudget ?? (() => ({ ok: true }));
  const alive = typeof deps.alive === 'function' ? deps.alive : null;

  const states = new Map();
  const setTimer = deps.setTimeout ?? setTimeout;
  const clearTimer = deps.clearTimeout ?? clearTimeout;
  let timer = null;
  let timerAt = 0;
  let runSeq = 0;

  function stateOf(key) {
    let st = states.get(key);
    if (!st) {
      st = emptyState(key);
      states.set(key, st);
    }
    return st;
  }

  /** 区间取值（`{min,max}` 或单个数）；0 表示不启用。 */
  function spanOf(range) {
    const min = Math.max(0, Math.trunc(Number(range?.min ?? range) || 0));
    const max = Math.max(min, Math.trunc(Number(range?.max ?? min) || 0));
    if (max <= 0) return 0;
    return min + Math.floor(rng() * (max - min + 1));
  }

  function inRun(st) {
    return st.runId > 0;
  }

  /** 段该结账了吗；返回原因或空串。 */
  function runOver(st, policy, at) {
    if (!inRun(st)) return '';
    if (st.runCapAt && at >= st.runCapAt) return 'runMs';
    return '';
  }

  function startRun(st, policy, at) {
    const pres = policy.presence ?? {};
    const capMs = spanOf(pres.runMs);
    st.runId = ++runSeq;
    st.runStartAt = at;
    st.runCapAt = capMs ? at + capMs : 0;
    st.runExchanges = 1;
    st.runCheckMs = spanOf(pres.reviewMs) || RUN_CHECK_MS;
    st.runCheckAt = st.runCheckMs ? at + st.runCheckMs : 0;
    st.runPending = 0;
    st.runEndReason = '';
    note(st.key, { kind: 'run_start', runId: st.runId, capAt: st.runCapAt, checkMs: st.runCheckMs, statePath: st.statePath });
  }

  function endRun(st, endReason, at = now()) {
    if (!inRun(st)) return;
    note(st.key, {
      kind: 'run_end',
      runId: st.runId,
      endReason,
      runMs: Math.max(0, at - st.runStartAt),
      exchanges: st.runExchanges,
      statePath: st.statePath
    });
    st.runEndReason = endReason;
    st.followSpeaker = '';
    st.followUntil = 0;
    if (st.waiting?.event.reason === 'replyFollow') st.waiting = null;
    st.runId = 0;
    st.runStartAt = 0;
    st.runCapAt = 0;
    st.runExchanges = 0;
    st.silentStreak = 0;
    st.runCheckAt = 0;
    st.runCheckMs = 0;
    st.runPending = 0;
  }

  /** 段内静默截止：observeMs 从最近一次活动算，且不超过段硬顶。 */
  function observeUntilFrom(st, policy, at) {
    const observeMs = Math.max(0, Math.trunc(Number(policy.presence?.observeMs) || 0));
    let until = observeMs ? at + observeMs : 0;
    if (st.runCapAt && (!until || until > st.runCapAt)) until = st.runCapAt;
    return until;
  }

  // 等补充和执行任务互不覆盖。所有到期点仍由同一只定时器驱动。
  function dueAtOf(st) {
    const due = stateDue(st);
    if (!st.waiting) return due;
    return due ? Math.min(due, st.waiting.at) : st.waiting.at;
  }

  function stateDue(st) {
    if (st.state === 'delaying') return st.windowUntil;
    if (st.state === 'observing') {
      const candidates = [st.observeUntil, st.runCheckAt, st.runCapAt].filter((v) => v > 0);
      return candidates.length ? Math.min(...candidates) : 0;
    }
    if (st.state === 'held') return st.holdUntil;
    if (st.state === 'suspended' && st.sleepUntil) return Math.min(st.sleepUntil, now() + SLEEP_CHUNK_MS);
    if (st.state === 'busy') return st.busyCheckAt || 0;
    if (st.state === 'opening') return st.dueAt;
    return 0;
  }

  function arm(st) {
    const at = dueAtOf(st);
    st.dueAt = at;
    if (!at) return;
    if (timer && timerAt <= at) return;
    if (timer) clearTimer(timer);
    timerAt = at;
    timer = setTimer(() => {
      timer = null;
      timerAt = 0;
      drain();
    }, Math.max(0, at - now()));
    timer?.unref?.();
  }

  function drain() {
    const at = now();
    for (const st of states.values()) {
      const due = dueAtOf(st);
      if (!due || due > at) continue;
      fire(st, at);
    }
    rearmAll();
  }

  function rearmAll() {
    let next = 0;
    for (const st of states.values()) {
      const at = dueAtOf(st);
      if (at && (!next || at < next)) next = at;
    }
    if (timer) {
      clearTimer(timer);
      timer = null;
      timerAt = 0;
    }
    if (!next) return;
    timerAt = next;
    timer = setTimer(() => {
      timer = null;
      timerAt = 0;
      drain();
    }, Math.max(0, next - now()));
    timer?.unref?.();
  }

  function enter(st, state, patch = {}) {
    st.state = state;
    Object.assign(st, patch);
    st.since = now();
    st.statePath.push(state);
    if (st.statePath.length > 32) st.statePath.shift();
    arm(st);
  }

  function note(key, entry) {
    ledger({ at: now(), key, ...entry });
  }

  function pendingReason(st) {
    return st.reason || 'ambient';
  }

  /** 计算合批窗口：返回该事件应等多久。`immediate` 是运营/定时触发，不进窗口。 */
  function windowDelay(policy, tier, event) {
    if (event.immediate || event.reason === 'supplement') return 0;
    const batch = tier === DIRECT_TIER ? policy.batching?.direct : policy.batching?.ambient;
    const quietMs = Math.max(0, Number(batch?.quietMs) || 0);
    const maxWaitMs = Math.max(0, Number(batch?.maxWaitMs) || 0);
    if (!quietMs && !maxWaitMs) return 0;
    const firstAt = event.firstAt ?? now();
    const lastAt = event.at ?? now();
    const remaining = maxWaitMs - (now() - firstAt);
    if (!quietMs) return Math.max(0, remaining);
    const quiet = Math.min(quietMs, maxWaitMs);
    return Math.max(0, Math.min(remaining, quiet - (now() - lastAt)));
  }

  /**
   * 记一条「被挡下、等下一次开口」的消息。
   *
   * 只加计数不够：收尾时若只剩一个数字，`@` 和群聊水话就没区别了，下一枪必然按 ambient 打。
   * 所以把最强的那条单独留成标记（direct 压过 ambient），`finished` 用它决定下一枪的档位与理由。
   */
  function markWaiting(st, tier, reason) {
    st.pending += 1;
    const why = String(reason ?? '').trim();
    if (tier === DIRECT_TIER) {
      st.carryTier = DIRECT_TIER;
      if (why) st.carryReason = why;
      return;
    }
    if (!st.carryTier && why) st.carryReason = why;
  }

  function clearCarry(st) {
    st.carryTier = '';
    st.carryReason = '';
  }

  /** 把等待标记折进当前这一枪：预算/重试拒了也要按最强的那条重排，别在收尾时丢掉。 */
  function foldCarry(st) {
    if (st.carryTier === DIRECT_TIER) {
      st.tier = DIRECT_TIER;
      if (st.carryReason) st.reason = st.carryReason;
    }
    clearCarry(st);
  }

  function waitForQuiet(key, event, at, maxWaitMs = 0) {
    const st = stateOf(key);
    const prior = st.waiting?.event;
    // 闲聊可以被带入同一批快照，但不能挤掉真正要等的接话者或推迟其截止时间。
    if (prior?.tier === DIRECT_TIER && event.tier !== DIRECT_TIER) return;
    const deadline = maxWaitMs > 0 ? st.waiting?.deadline ?? now() + maxWaitMs : at;
    st.waiting = { at: Math.min(deadline, at), deadline, event: { ...event, immediate: true } };
    arm(st);
  }

  function releaseQuiet(key) {
    const st = states.get(key);
    if (!st?.waiting) return;
    const { event } = st.waiting;
    st.waiting = null;
    if (event.reason === 'replyFollow' && (!inRun(st) || !st.followSpeaker ||
        (st.observeUntil && now() >= st.observeUntil) || runOver(st, policyOf(key), now()))) {
      arm(st);
      return;
    }
    if (deps.stillPending?.(key, event.seq) === false) {
      arm(st);
      return;
    }
    inbound(key, event);
  }

  // 工具返回时把被节流的直接来信再交给同一条投递路径。失败仍由收尾接手。
  function checkpoint(key) {
    const st = states.get(key);
    if (!st || st.delivery || st.waiting || !st.pending || st.carryTier !== DIRECT_TIER) return;
    if (!steerDecision({ steer: policyOf(key).steer, state: st, tier: st.carryTier, now: now() }).ok) return;
    const event = { tier: st.carryTier, reason: st.carryReason };
    if (tryDelivery(st, event, inRun(st))) {
      st.pending = 0;
      clearCarry(st);
    }
  }

  // 预留一次在途投递。只有实际受理才消耗插入次数，迟到的回执不能修改下一轮。
  function tryDelivery(st, event, continuity) {
    if (st.delivery) return false;
    const { key } = st;
    const receipt = { event };
    let result;
    try { result = inject(key, { ...event, continuity, pending: st.pending + 1 }); }
    catch { return false; }
    if (!result) return false;
    st.delivery = receipt;
    function settle(ok) {
      if (states.get(key) !== st || st.delivery !== receipt) return;
      st.delivery = null;
      if (ok) {
        st.steerCount++;
        st.steerAt = now();
      } else {
        markWaiting(st, event.tier, event.reason);
      }
      note(key, { kind: continuity ? 'inject' : 'steer', reason: event.reason, ok, continuity,
        count: st.steerCount, statePath: st.statePath });
    }
    if (typeof result.then === 'function') Promise.resolve(result).then(ok => settle(ok === true), () => settle(false));
    else settle(result === true);
    return true;
  }

  function recoverDelivery(st) {
    if (!st.delivery) return;
    const { event } = st.delivery;
    st.delivery = null;
    markWaiting(st, event.tier, event.reason);
  }

  /** 事件入口。event: {tier, reason, priority, seq, at, firstAt} */
  function inbound(key, event = {}) {
    const st = stateOf(key);
    const policy = policyOf(key) ?? {};
    const tier = event.tier === DIRECT_TIER ? DIRECT_TIER : AMBIENT_TIER;
    const priority = Number(event.priority) || 0;
    if (tier === DIRECT_TIER) {
      if (event.reason === 'replyFollow' && (!inRun(st) || !st.followSpeaker)) return st.state;
      st.followSpeaker = '';
      st.followUntil = 0;
      if (st.waiting?.event.reason === 'replyFollow') st.waiting = null;
    }

    switch (st.state) {
      case 'idle':
      case 'suspended': {
        const delay = windowDelay(policy, tier, event);
        st.reason = event.reason ?? 'ambient';
        st.tier = tier;
        st.priority = priority;
        st.deferred = null;
        if (delay <= 0) {
          enter(st, 'opening', { windowUntil: now() });
          fireOpening(st);
        } else {
          enter(st, 'delaying', { windowUntil: now() + delay });
          note(key, { kind: 'plan', reason: st.reason, tier, dueAt: st.windowUntil, statePath: st.statePath });
        }
        return st.state;
      }
      case 'delaying': {
        const delay = windowDelay(policy, tier, event);
        const nextAt = now() + delay;
        const upgrade = tier === DIRECT_TIER || priority > st.priority;
        if (delay <= 0) {
          st.reason = event.reason ?? st.reason;
          st.tier = tier;
          st.priority = Math.max(st.priority, priority);
          st.windowUntil = 0;
          enter(st, 'opening', { windowUntil: 0 });
          fireOpening(st);
          return st.state;
        }
        if (upgrade || nextAt < st.windowUntil) {
          st.reason = upgrade ? event.reason ?? st.reason : st.reason;
          st.tier = tier === DIRECT_TIER ? DIRECT_TIER : st.tier;
          st.priority = Math.max(st.priority, priority);
          st.windowUntil = Math.min(st.windowUntil || nextAt, nextAt);
          arm(st);
          note(key, { kind: 'plan', reason: st.reason, tier: st.tier, dueAt: st.windowUntil, upgrade: true, statePath: st.statePath });
        } else {
          markWaiting(st, tier, event.reason);
          note(key, { kind: 'defer', reason: event.reason, because: 'batch', statePath: st.statePath });
        }
        return st.state;
      }
      case 'busy': {
        const steer = policy.steer ?? {};
        const decision = steerDecision({ steer, state: st, tier, reason: event.reason, now: now() });
        const canSteer = decision.ok;
        if (canSteer && tryDelivery(st, { ...event, tier }, false)) return st.state;
        markWaiting(st, tier, event.reason);
        note(key, { kind: 'defer', reason: event.reason, because: 'busy', statePath: st.statePath });
        return st.state;
      }
      case 'observing': {
        // 普通来信可按配置集中回看。其余消息按当前回合状态追加或开增量回合。
        const why = runOver(st, policy, now());
        if (why) {
          endRun(st, why);
          enter(st, 'idle', { observeUntil: 0, holdUntil: 0 });
          return inbound(key, event);
        }
        // 收到普通来信不延长观察。明确邀请和实际发言才刷新截止时间。
        if (tier === DIRECT_TIER && event.reason !== 'replyFollow') st.observeUntil = observeUntilFrom(st, policy, now());
        st.priority = Math.max(st.priority, priority);
        st.deferred = null;
        if (inRun(st)) {
          if (tier === AMBIENT_TIER && (!event.immediate || event.seq != null) && Number(policy.presence?.reviewMs?.max) > 0) {
            st.runPending++;
            arm(st);
            return st.state;
          }
          const active = alive?.(key);
          if (st.delivery || (active && !steerDecision({ steer: policy.steer, state: st, tier, now: now() }).ok)) {
            markWaiting(st, tier, event.reason);
            arm(st);
            return st.state;
          }
          if (tryDelivery(st, { ...event, tier }, true)) {
            arm(st);
            return st.state;
          }
          st.runPending += 1;
          st.reason = 'continuity';
          st.tier = tier === DIRECT_TIER ? DIRECT_TIER : AMBIENT_TIER;
          enter(st, 'opening', { windowUntil: 0 });
          fireOpening(st, { continuity: true, triggerReason: event.reason });
          return st.state;
        }
        // 没有段（理论上不该在这里）：退回普通入站。
        enter(st, 'idle', { observeUntil: 0, holdUntil: 0 });
        return inbound(key, event);
      }
      case 'held': {
        if (tier === DIRECT_TIER) {
          st.reason = event.reason ?? st.reason;
          st.tier = DIRECT_TIER;
          st.priority = priority;
          enter(st, 'opening', { holdUntil: 0, windowUntil: now() });
          fireOpening(st);
          return st.state;
        }
        markWaiting(st, tier, event.reason);
        note(key, { kind: 'defer', reason: event.reason, because: 'held', until: st.holdUntil, statePath: st.statePath });
        return st.state;
      }
      default:
        return st.state;
    }
  }

  function fireOpening(st, { continuity = false, triggerReason } = {}) {
    const key = st.key;
    const reason = continuity ? 'continuity' : st.reason;
    // 段内增量不重新领预算：一次唤醒换来的一段连续在场，不该一格一格扣。
    // 同一枪的重试同样不扣：第一枪已经付过，重试说的是同一句话。
    const retry = !continuity && (Number(st.queueAttempts) || 0) > 0;
    const budget = continuity || retry ? { ok: true } : takeBudget(key, st.tier, { reason: pendingReason(st) });
    if (!budget?.ok) {
      // 这一枪被预算挡下：先把等待里最强的那条折进来，再归零，别让它跟着计数一起消失。
      st.pending = 0;
      foldCarry(st);
      if (budget?.retryAt && !isSpin(reason)) {
        // 预算回填：等到 retryAt 再看一眼，不丢这一枪（drop 比慢更糟）。
        enter(st, 'delaying', { windowUntil: budget.retryAt });
        note(key, { kind: 'deny', reason: st.reason, tier: st.tier, code: budget?.bucket ?? 'budget', retryAt: budget.retryAt, statePath: st.statePath });
        return;
      }
      enter(st, 'idle', { windowUntil: 0 });
      note(key, { kind: 'deny', reason: st.reason, tier: st.tier, code: budget?.bucket ?? 'budget', statePath: st.statePath });
      return;
    }
    const opened = openTurn(key, { reason, tier: st.tier, continuity, triggerReason });
    // 宿主可在 openTurn 内同步判定冷却或拒绝。不能用迟到的 busy 覆盖已收回的状态。
    if (st.state !== 'opening') return;
    if (opened?.ok) {
      if (st.tier === DIRECT_TIER) st.silentStreak = 0;
      st.steerCount = 0;
      st.steerAt = 0;
      st.pending = 0;
      st.queueAttempts = 0;
      if (continuity && inRun(st)) {
        st.runPending = 0;
        st.runExchanges += 1;
        st.runCheckAt = st.runCheckMs ? now() + st.runCheckMs : 0;
        if (st.runCapAt && st.runCheckAt > st.runCapAt) st.runCheckAt = st.runCapAt;
        note(key, { kind: 'continuity_open', runId: st.runId, exchanges: st.runExchanges, statePath: st.statePath });
      }
      enter(st, 'busy', { observeUntil: continuity ? st.observeUntil : 0, holdUntil: 0, busyCheckAt: now() + BUSY_LEASE_MS });
      note(key, { kind: 'open', reason, continuity, tier: st.tier });
      note(key, { kind: 'turn_start', reason, tier: st.tier, statePath: st.statePath });
      return;
    }
    if (opened?.busy) {
      if (continuity) {
        // 回合还在跑：这条留给回合内的注入，回段里等着。
        st.runPending = Math.max(1, st.runPending);
        enter(st, 'observing', { holdUntil: 0 });
        note(key, { kind: 'queue', because: 'busy', reason, continuity: true, statePath: st.statePath });
        return;
      }
      // 待办只在第一枪记一次：重试是同一句话，不该把一条消息记成好几条。
      if (!retry) st.pending += 1;
      // 回合在跑：直接找上门的消息先塞进这一轮，剩下的排队等回合结束。
      note(key, { kind: 'queue', because: 'busy', reason: st.reason });
      const injected = steerDecision({ steer: policyOf(key).steer, state: st, tier: st.tier, now: now() }).ok &&
        tryDelivery(st, { reason: st.reason, tier: st.tier }, false);
      if (injected) {
        st.pending = Math.max(0, st.pending - 1);
        // 塞进去了：这一枪确实有一只在跑的回合接着，等它的 `finished` 回调即可。
        enter(st, 'busy', { busyCheckAt: now() + BUSY_LEASE_MS });
        return;
      }
      note(key, { kind: 'piggyback', reason: st.reason, statePath: st.statePath });
      // 没塞进去，说明「忙」可能只是对面还没收利索（标记没清、队列还在跑），
      // 那只回合不一定会再来一次 `finished`。不能停在没有回合、也没有定时器的 `busy` 里：
      // 自己排一枪退避重试，保证这个会话始终有一只定时器接着。
      st.queueAttempts = Math.min(20, (Number(st.queueAttempts) || 0) + 1);
      const waitMs = Math.min(QUEUE_RETRY_MAX_MS, QUEUE_RETRY_BASE_MS * 2 ** (st.queueAttempts - 1));
      enter(st, 'delaying', { windowUntil: now() + waitMs, holdUntil: 0 });
      return;
    }
    if (continuity) {
      // 增量开不出来（回合被拒）：留在段里，等下一次回看或下一条消息再试。
      st.runPending = Math.max(1, st.runPending);
      enter(st, 'observing', { holdUntil: 0 });
      note(key, { kind: 'deny', reason, tier: st.tier, code: opened?.denyCode ?? 'denied', continuity: true, statePath: st.statePath });
      return;
    }
    st.pending = 0;
    clearCarry(st);
    enter(st, 'idle', { windowUntil: 0 });
    note(key, { kind: 'deny', reason: st.reason, tier: st.tier, code: opened?.denyCode ?? 'denied', statePath: st.statePath });
  }

  function fire(st, at) {
    if (st.waiting && st.waiting.at <= at) {
      releaseQuiet(st.key);
      return;
    }
    if (st.state === 'suspended' && st.sleepUntil) {
      // 远未来按小步长续期：每次都用当前时间重算，时钟被校正/跳变能自愈。
      if (st.sleepUntil > at + 1000) return;
      st.sleepUntil = 0;
      note(st.key, { kind: 'sleep_end', statePath: st.statePath });
      inbound(st.key, { tier: AMBIENT_TIER, reason: 'timeout' });
      return;
    }
    if (st.state === 'busy') {
      // 自检：busy 必须真有回合接着。没有就是「等一个不会来的 finished」，收回来重排。
      if (alive && alive(st.key) === false) {
        abort(st.key, { reason: 'stale_busy' });
        return;
      }
      st.busyCheckAt = at + BUSY_LEASE_MS;
      arm(st);
      return;
    }
    if (st.state === 'delaying') {
      enter(st, 'opening', { windowUntil: 0 });
      fireOpening(st);
      return;
    }
    if (st.state === 'observing') {
      if (st.runCapAt && at >= st.runCapAt) {
        endRun(st, 'runMs', at);
        enter(st, 'suspended', { observeUntil: 0, holdUntil: 0 });
        note(st.key, { kind: 'hold_end', because: 'runMs', statePath: st.statePath });
        return;
      }
      if (st.observeUntil && at >= st.observeUntil) {
        endRun(st, 'silent', at);
        enter(st, 'suspended', { observeUntil: 0, holdUntil: 0 });
        note(st.key, { kind: 'hold_end', because: 'silent', statePath: st.statePath });
        return;
      }
      if (st.runCheckAt && at >= st.runCheckAt) {
        st.runCheckMs = spanOf(policyOf(st.key)?.presence?.reviewMs) || RUN_CHECK_MS;
        // 静默回看：真有没投出去的东西才开增量回合，否则只记一笔、继续等。
        st.runCheckAt = st.runCheckMs ? at + st.runCheckMs : 0;
        if (st.runCapAt && st.runCheckAt > st.runCapAt) st.runCheckAt = st.runCapAt;
        if (st.runPending > 0) {
          st.reason = 'continuity';
          st.tier = AMBIENT_TIER;
          enter(st, 'opening', { windowUntil: 0 });
          note(st.key, { kind: 'run_check', pending: st.runPending, open: true, statePath: st.statePath });
          fireOpening(st, { continuity: true });
        } else {
          note(st.key, { kind: 'run_check', pending: 0, open: false, statePath: st.statePath });
          arm(st);
        }
        return;
      }
      return;
    }
    if (st.state === 'held') {
      if (st.deferred) {
        // 带到点的「稍后再说」：到点按 resume 叫一次，不是静默退场。
        const resume = st.deferred;
        st.deferred = null;
        st.reason = 'resume';
        st.tier = AMBIENT_TIER;
        note(st.key, { kind: 'hold_end', resume: true, deferred: resume, statePath: st.statePath });
        enter(st, 'opening', { holdUntil: 0 });
        fireOpening(st);
        return;
      }
      enter(st, 'suspended', { holdUntil: 0 });
      note(st.key, { kind: 'hold_end', statePath: st.statePath });
    }
  }

  // 只记已投递的文字。按回合合并多次发送，保留消息边界，超长时优先保留结尾。
  // 记回执与进入在场分开，部分投递成功也能更新续谈上下文，不改变调度计数。
  function rememberReply(st, lines, turnId) {
    const batch = lines.map(line => String(line ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean);
    if (!batch.length) return;
    if (turnId != null && st.lastReplyTurn === turnId && st.lastLine) batch.unshift(st.lastLine);
    st.lastReplyTurn = turnId;
    const text = batch.join('\n');
    st.lastLine = text.length <= 160 ? text : '…' + text.slice(-159).replace(/^[\uDC00-\uDFFF]/, '').trimStart();
  }

  // 入队时绑定调度状态。重置后即使同名会话已重建，也要丢弃旧回执。
  function captureReply(key, turnId) {
    const st = stateOf(key);
    return (lines) => {
      if (states.get(key) !== st) return false;
      rememberReply(st, lines, turnId);
      return true;
    };
  }

  /** 回合内已经说了话：记在段上，进入在场。 */
  function spoke(key, { at = now(), line } = {}) {
    const st = stateOf(key);
    st.silentStreak = 0;
    const policy = policyOf(key) ?? {};
    const why = runOver(st, policy, at);
    if (why) {
      // 这一轮已经把段用完了：结账，不再续。下一次开口要从新的入站重新起段。
      endRun(st, why, at);
      enter(st, 'suspended', { observeUntil: 0, holdUntil: 0 });
      note(key, { kind: 'hold_end', because: why, statePath: st.statePath });
      return st.state;
    }
    if (!inRun(st)) {
      startRun(st, policy, at);
    } else {
      // 段内开轮已计数；分条发送、回执和收尾只更新观察时间。
      st.runCheckAt = st.runCheckMs ? at + st.runCheckMs : 0;
      if (st.runCapAt && st.runCheckAt > st.runCapAt) st.runCheckAt = st.runCapAt;
    }
    if (line) rememberReply(st, [line]);
    const followMs = policy.presence?.followMs || 0;
    st.followSpeaker = followMs ? deps.speaker?.(key) || '' : '';
    st.followUntil = st.followSpeaker ? at + followMs : 0;
    st.observeStart = at;
    st.observeUntil = observeUntilFrom(st, policy, at);
    if (st.observeUntil > at || st.runCheckAt > at || st.runCapAt > at) {
      enter(st, 'observing', { observeUntil: st.observeUntil, holdUntil: 0 });
      note(key, { kind: 'speak', runId: st.runId, exchanges: st.runExchanges, until: st.observeUntil, statePath: st.statePath });
      return st.state;
    }
    endRun(st, 'silent', at);
    enter(st, 'suspended', { observeUntil: 0, holdUntil: 0 });
    note(key, { kind: 'hold_end', statePath: st.statePath });
    return st.state;
  }

  /** 回合收尾。terminal: replied | silent | deferred | failed | timeout */
  function finished(key, { terminal, until, leave = false } = {}) {
    const st = stateOf(key);
    const policy = policyOf(key) ?? {};
    recoverDelivery(st);
    // 回合期间有消息没被 steer 进来：收尾后别再等合批窗口，直接开下一轮。
    const carried = Math.max(0, Math.trunc(Number(st.pending) || 0));
    // 被挡下的那批消息里最强的一条：收尾时决定下一枪的档位与理由。
    const carriedTier = st.carryTier === DIRECT_TIER ? DIRECT_TIER : '';
    const carriedReason = String(st.carryReason ?? '').trim();
    const reopenIfCarried = () => {
      if (carried <= 0) return false;
      st.pending = 0;
      clearCarry(st);
      const tier = carriedTier || AMBIENT_TIER;
      if (inRun(st)) {
        // 段里还有没接上的消息：立刻续一段，不重新领预算、不走合批窗口。
        st.reason = 'continuity';
        st.tier = tier;
        st.priority = 0;
        enter(st, 'opening', { windowUntil: 0, holdUntil: 0 });
        note(key, { kind: 'plan', reason: st.reason, tier: st.tier, carry: carried, carryReason: carriedReason || undefined, continuity: true, statePath: st.statePath });
        fireOpening(st, { continuity: true, triggerReason: carriedReason });
        return true;
      }
      // 直接找上门的那条没接上：下一枪仍按 direct 重开，理由照原样带过去，
      // 不能因为「收尾时只剩一个计数」被稀释成 ambient 水聊。
      st.reason = carriedReason || (st.reason || 'backlog');
      st.tier = tier;
      st.priority = 0;
      enter(st, 'opening', { windowUntil: 0, observeUntil: 0, holdUntil: 0 });
      note(key, { kind: 'plan', reason: st.reason, tier: st.tier, carry: carried, statePath: st.statePath });
      fireOpening(st);
      return true;
    };
    if (leave) {
      st.leaveEpoch += 1;
      if (st.waiting?.event.tier !== DIRECT_TIER) st.waiting = null;
      endRun(st, 'leave');
      st.pending = 0;
      clearCarry(st);
      enter(st, 'suspended', { observeUntil: 0, holdUntil: 0, busyCheckAt: 0 });
      if (carriedTier === DIRECT_TIER) reopenIfCarried();
      return st.state;
    }
    if (terminal === 'replied') {
      st.silentStreak = 0;
      if (st.state === 'observing') {
        reopenIfCarried();
        return st.state;
      }
      spoke(key);
      reopenIfCarried();
      return st.state;
    }
    if (terminal === 'deferred' && until && !carried) {
      endRun(st, 'deferred');
      enter(st, 'held', { holdUntil: until, deferred: { until } });
      note(key, { kind: 'hold', until, deferred: true, statePath: st.statePath });
      return st.state;
    }
    // 没接这一句时保留原本的剩余观察时间。不能因旁听而续期。
    if (terminal === 'silent' && inRun(st) && !runOver(st, policy, now()) && st.observeUntil > now()) {
      enter(st, 'observing', { holdUntil: 0, busyCheckAt: 0 });
      st.silentStreak += 1;
      note(key, { kind: 'listen', runId: st.runId, until: st.observeUntil, silentStreak: st.silentStreak });
      reopenIfCarried();
      return st.state;
    }
    // 首轮沉默、已到期、失败或超时：退场。
    endRun(st, `turn:${terminal}`);
    enter(st, 'suspended', { observeUntil: 0, holdUntil: 0 });
    note(key, { kind: 'turn_end', terminal, statePath: st.statePath });
    reopenIfCarried();
    return st.state;
  }

  /**
   * 中止一枪「已经记过账」的唤醒。
   *
   * 调度器在 `fireOpening` 里先记 `open`/`turn_start`、把状态置成 `busy`，之后才把这一枪交给桥接；
   * 而桥接那头在真正建起回合之前就可能放弃（节奏拦截、准入拒绝、执行体暂停、会话被重置）。
   * 这些路径以前只删 pending 标记，调度器一直以为回合还在跑，整个会话就卡在 `busy`：
   * 之后每条消息都只能记 `defer because:'busy'`，只有 direct 档能硬插进来——群里就表现为「不 @ 它就不理」。
   *
   * 这里把状态收回来：段还在就回段里等（`runPending` 记着，下一次回看或下一条消息再试）；
   * 不在段里就按 `retryAt` 排一枪，没给时间就退回 idle，让下一条消息正常起段。
   *
   * `deny:true` 的那一类（准入拒绝）例外：结论已经定了，重试只会重复同一个结论。
   * 收段、清待办、退场，等下一条真实入站；既不留空转，也不把会话钉在 `busy`。
   */
  function abort(key, { reason, retryAt, deny = false } = {}) {
    const st = stateOf(key);
    recoverDelivery(st);
    const at = Math.max(0, Math.trunc(Number(retryAt) || 0));
    note(key, { kind: 'abort', reason: reason ?? st.reason, deny: deny || undefined, retryAt: at, statePath: st.statePath });
    if (deny) {
      st.waiting = null;
      // 外部给的是**结论**而不是故障：这一批消息不构成开口理由（准入拒绝最典型）。
      // 重试只会把同一个结论再走一遍——收段退场，等下一条真实入站再起段。
      // 与 `scope: 'turn:...'` 的 run_end 配对，保证每次 open/turn_start 都有收口。
      endRun(st, `turn:${reason ?? 'denied'}`);
      st.pending = 0;
      clearCarry(st);
      enter(st, 'suspended', { windowUntil: 0, observeUntil: 0, holdUntil: 0, deferred: null });
      note(key, { kind: 'turn_end', terminal: 'denied', statePath: st.statePath });
      return st.state;
    }
    if (inRun(st)) {
      st.runPending = Math.max(1, Math.trunc(Number(st.runPending) || 0));
      st.reason = 'continuity';
      st.tier = AMBIENT_TIER;
      const floor = Math.max(now(), at, Number(st.runCheckAt) || 0);
      const nextCheck = at > now() ? at : st.runCheckMs ? Math.max(floor, now() + st.runCheckMs) : floor;
      st.runCheckAt = st.runCapAt ? Math.min(nextCheck, st.runCapAt) : nextCheck;
      enter(st, 'observing', { observeUntil: st.observeUntil ?? 0, holdUntil: 0 });
      return st.state;
    }
    const carried = Math.max(0, Math.trunc(Number(st.pending) || 0));
    if (carried > 0) {
      // 被中止的这一枪身后还排着消息：按最强的那条重排，别跟着 abort 一起丢。
      // 这里宁可晚一秒再试，也不要「回头重发一条已经在排队的消息」。
      const tier = st.carryTier === DIRECT_TIER ? DIRECT_TIER : AMBIENT_TIER;
      const why = st.carryReason || st.reason || 'backlog';
      st.pending = 0;
      clearCarry(st);
      return retry(key, { at: Math.max(now() + QUEUE_RETRY_BASE_MS, at), reason: why, tier });
    }
    if (at > now()) return retry(key, { at, reason: reason ?? st.reason });
    if (st.state === 'busy' || st.state === 'opening' || st.state === 'delaying') {
      enter(st, 'idle', { windowUntil: 0, observeUntil: 0, holdUntil: 0, deferred: null, busyCheckAt: 0 });
    }
    return st.state;
  }

  /**
   * 睡眠租约：模型说「睡到某个时刻」，到点按 `timeout` 叫醒（与旧 sleepTimer 同一语义）。
   * `untilAt` 为空表示「取消睡眠」，不动当前状态。
   */
  function sleep(key, { untilAt } = {}) {
    const at = Math.trunc(Number(untilAt) || 0);
    const st = stateOf(key);
    st.sleepUntil = 0;
    if (!Number.isFinite(at) || at <= 0) {
      if (st.state === 'suspended') arm(st);
      return st.state;
    }
    if (at <= now()) return inbound(key, { tier: AMBIENT_TIER, reason: 'timeout' });
    endRun(st, 'sleep');
    enter(st, 'suspended', { windowUntil: 0, observeUntil: 0, holdUntil: 0, sleepUntil: at });
    note(key, { kind: 'sleep', until: at, statePath: st.statePath });
    return st.state;
  }

  // 撤权时只取消尚未投递的自主唤醒，不吞掉正在合批的来信。
  function cancelInitiative(key) {
    const st = states.get(key);
    if (!st) return;
    sleep(key, {});
    if ((st.state === 'delaying' && needsInitiative(st.reason)) || (st.state === 'held' && st.deferred)) {
      abort(key, { deny: true });
    }
  }

  function suspend(key, { because = 'manual' } = {}) {
    const st = stateOf(key);
    st.delivery = null;
    st.waiting = null;
    endRun(st, 'manual');
    enter(st, 'suspended', { windowUntil: 0, observeUntil: 0, holdUntil: 0 });
    note(key, { kind: 'suspend', because, statePath: st.statePath });
    return st.state;
  }

  /** 指定时刻再试一次（预算回填、节奏判定的 retryAt），窗口不再按合批重算。 */
  function retry(key, { at, reason, tier = AMBIENT_TIER } = {}) {
    const st = stateOf(key);
    const when = Number(at) || now();
    st.reason = reason ?? st.reason;
    st.tier = tier === DIRECT_TIER ? DIRECT_TIER : AMBIENT_TIER;
    enter(st, 'delaying', { windowUntil: when });
    note(key, { kind: 'plan', reason: st.reason, tier: st.tier, retry: true, dueAt: when, statePath: st.statePath });
    return st.state;
  }

  function snapshot(key) {
    const st = stateOf(key);
    return {
      key,
      awaitingReceipt: Boolean(st.delivery),
      quietUntil: st.waiting?.at ?? 0,
      state: st.state,
      reason: st.reason,
      tier: st.tier,
      dueAt: dueAtOf(st),
      observeUntil: st.observeUntil ?? 0,
      holdUntil: st.holdUntil ?? 0,
      deferred: Boolean(st.deferred),
      steered: Math.max(0, Math.trunc(Number(st.steerCount) || 0)),
      pending: st.pending,
      steerCount: st.steerCount,
      runId: st.runId ?? 0,
      runStartAt: st.runStartAt ?? 0,
      followUntil: st.followUntil ?? 0,
      runCapAt: st.runCapAt ?? 0,
      runExchanges: st.runExchanges ?? 0,
      silentStreak: st.silentStreak,
      runCheckAt: st.runCheckAt ?? 0,
      runCheckMs: st.runCheckMs ?? 0,
      runPending: st.runPending ?? 0,
      runEndReason: st.runEndReason ?? '',
      lastLine: st.lastLine ?? '',
      busyCheckAt: st.busyCheckAt ?? 0,
      queueAttempts: st.queueAttempts ?? 0,
      statePath: st.statePath.slice()
    };
  }

  /** 会话退役 / 重置：连同待定的唤醒一起忘掉，新会话不继承旧节拍。 */
  function forget(key) {
    const st = states.get(key);
    if (!st) return;
    states.delete(key);
    note(key, { kind: 'forget', statePath: st.statePath });
    if (states.size === 0) {
      if (timer) clearTimer(timer);
      timer = null;
      timerAt = 0;
    }
  }

  function dispose() {
    if (timer) clearTimer(timer);
    states.clear();
    timer = null;
    timerAt = 0;
  }

  function isReplyFollow(key, senderId) {
    const st = states.get(key);
    return Boolean(st && inRun(st) && senderId && senderId === st.followSpeaker && now() < st.followUntil);
  }

  return { isReplyFollow, checkpoint, waitForQuiet, releaseQuiet, inbound, retry, abort, captureReply, spoke, finished, sleep, cancelInitiative, suspend, forget, stateOf: snapshot, dispose };
}
