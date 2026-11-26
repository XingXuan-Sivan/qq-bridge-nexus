// 会话调度状态机。
//
// 一个会话任一时刻只处于一个状态，只有一个到期时间；所有「等一会儿再看」都只是
// 状态里的一个时间戳，不再各自挂一只定时器。执行动作（开回合、注入、投递）由
// 调用方通过 hooks 提供，这里只决定「什么时候该发生什么」。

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
    steerAt: 0,
    deferred: null,
    pending: 0,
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

  const states = new Map();
  const setTimer = deps.setTimeout ?? setTimeout;
  const clearTimer = deps.clearTimeout ?? clearTimeout;
  let timer = null;
  let timerAt = 0;

  function stateOf(key) {
    let st = states.get(key);
    if (!st) {
      st = emptyState(key);
      states.set(key, st);
    }
    return st;
  }

  function dueAtOf(st) {
    if (st.state === 'delaying') return st.windowUntil || st.dueAt;
    if (st.state === 'observing') return st.observeUntil;
    if (st.state === 'held') return st.holdUntil;
    if (st.state === 'suspended' && st.sleepUntil) return Math.min(st.sleepUntil, now() + SLEEP_CHUNK_MS);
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
    if (event.immediate) return 0;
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

  /** 事件入口。event: {tier, reason, priority, seq, at, firstAt} */
  function inbound(key, event = {}) {
    const st = stateOf(key);
    const policy = policyOf(key) ?? {};
    const tier = event.tier === DIRECT_TIER ? DIRECT_TIER : AMBIENT_TIER;
    const priority = Number(event.priority) || 0;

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
          st.pending += 1;
          note(key, { kind: 'defer', reason: event.reason, because: 'batch', statePath: st.statePath });
        }
        return st.state;
      }
      case 'busy': {
        const steer = policy.steer ?? {};
        const decision = steerDecision({ steer, state: st, tier, reason: event.reason, now: now() });
        const canSteer = decision.ok;
        if (canSteer) {
          const ok = inject(key, { reason: event.reason, tier, pending: st.pending + 1 });
          if (ok) {
            st.steerCount += 1;
            st.steerAt = now();
            note(key, { kind: 'steer', reason: event.reason, count: st.steerCount, statePath: st.statePath });
            return st.state;
          }
        }
        st.pending += 1;
        note(key, { kind: 'defer', reason: event.reason, because: 'busy', statePath: st.statePath });
        return st.state;
      }
      case 'observing': {
        // 观察窗只为「回合还开着」服务：新消息塞进当前回合，窗口按 waitMs 顺延、封顶 observeMs；
        // 注入失败说明回合已结束，按普通入站重新排一枪。
        const pres = policy.presence ?? {};
        const waitMs = Math.max(0, Number(pres.waitMs) || 0);
        const hardCapMs = Math.max(0, Number(pres.observeMs) || 0);
        const capFrom = Number.isFinite(Number(st.observeStart)) ? Number(st.observeStart) : now();
        const next = hardCapMs
          ? Math.min(now() + waitMs, capFrom + hardCapMs)
          : now() + waitMs;
        st.observeUntil = Math.max(st.observeUntil, next);
        const ok = inject(key, { reason: event.reason, tier, observe: true });
        if (ok) {
          note(key, { kind: 'inject', reason: event.reason, ok, until: st.observeUntil, statePath: st.statePath });
          arm(st);
          return st.state;
        }
        const delay = windowDelay(policy, tier, event);
        st.reason = event.reason ?? st.reason;
        st.tier = tier;
        st.priority = priority;
        st.deferred = null;
        if (delay <= 0) {
          enter(st, 'opening', { windowUntil: now() });
          fireOpening(st);
        } else {
          enter(st, 'delaying', { windowUntil: now() + delay });
          note(key, { kind: 'plan', reason: st.reason, tier, dueAt: st.windowUntil, afterObserve: true, statePath: st.statePath });
        }
        return st.state;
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
        st.pending += 1;
        note(key, { kind: 'defer', reason: event.reason, because: 'held', until: st.holdUntil, statePath: st.statePath });
        return st.state;
      }
      default:
        return st.state;
    }
  }

  function fireOpening(st) {
    const key = st.key;
    const budget = takeBudget(key, st.tier, { reason: pendingReason(st) });
    if (!budget?.ok) {
      st.pending = 0;
      if (budget?.retryAt) {
        // 预算回填：等到 retryAt 再看一眼，不丢这一枪（drop 比慢更糟）。
        enter(st, 'delaying', { windowUntil: budget.retryAt });
        note(key, { kind: 'deny', reason: st.reason, tier: st.tier, code: budget?.bucket ?? 'budget', retryAt: budget.retryAt, statePath: st.statePath });
        return;
      }
      enter(st, 'idle', { windowUntil: 0 });
      note(key, { kind: 'deny', reason: st.reason, tier: st.tier, code: budget?.bucket ?? 'budget', statePath: st.statePath });
      return;
    }
    const opened = openTurn(key, { reason: st.reason, tier: st.tier });
    if (opened?.ok) {
      st.steerCount = 0;
      st.steerAt = 0;
      st.pending = 0;
      enter(st, 'busy', { observeUntil: 0, holdUntil: 0 });
      note(key, { kind: 'open', reason: st.reason, tier: st.tier });
      note(key, { kind: 'turn_start', reason: st.reason, tier: st.tier, statePath: st.statePath });
      return;
    }
    if (opened?.busy) {
      st.pending += 1;
      // 回合在跑：直接找上门的消息先塞进这一轮，剩下的排队等回合结束。
      note(key, { kind: 'queue', because: 'busy', reason: st.reason });
      const injected = st.tier === DIRECT_TIER && inject(key, { reason: st.reason, tier: st.tier }) === true;
      enter(st, 'busy', {});
      if (!injected) note(key, { kind: 'piggyback', reason: st.reason, statePath: st.statePath });
      return;
    }
    st.pending = 0;
    enter(st, 'idle', { windowUntil: 0 });
    note(key, { kind: 'deny', reason: st.reason, tier: st.tier, code: opened?.denyCode ?? 'denied', statePath: st.statePath });
  }

  function fire(st, at) {
    if (st.state === 'suspended' && st.sleepUntil) {
      // 远未来按小步长续期：每次都用当前时间重算，时钟被校正/跳变能自愈。
      if (st.sleepUntil > at + 1000) return;
      st.sleepUntil = 0;
      note(st.key, { kind: 'sleep_end', statePath: st.statePath });
      inbound(st.key, { tier: AMBIENT_TIER, reason: 'timeout' });
      return;
    }
    if (st.state === 'delaying') {
      enter(st, 'opening', { windowUntil: 0 });
      fireOpening(st);
      return;
    }
    if (st.state === 'observing') {
      const policy = policyOf(st.key) ?? {};
      const holdMs = sampleHold(policy);
      if (holdMs > 0) {
        enter(st, 'held', { observeUntil: 0, holdUntil: at + holdMs });
        note(st.key, { kind: 'hold', holdMs, until: st.holdUntil, statePath: st.statePath });
      } else {
        enter(st, 'suspended', { observeUntil: 0, holdUntil: 0 });
        note(st.key, { kind: 'hold_end', statePath: st.statePath });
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

  function sampleHold(policy) {
    const range = policy.presence?.holdMs ?? policy.holdMs;
    if (!range) return 0;
    const min = Math.max(0, Number(range.min) || 0);
    const max = Math.max(0, Number(range.max) || 0);
    if (!min && !max) return 0;
    if (max <= min) return min;
    return Math.round(min + rng() * (max - min));
  }

  /** 回合内已经说了话：进入观察。 */
  function spoke(key, { at = now() } = {}) {
    const st = stateOf(key);
    const policy = policyOf(key) ?? {};
    const observeMs = Math.max(0, Number(policy.presence?.observeMs ?? policy.observeMs) || 0);
    st.observeStart = at;
    st.observeUntil = at + observeMs;
    if (observeMs > 0) {
      enter(st, 'observing', { observeUntil: at + observeMs, holdUntil: 0 });
      note(key, { kind: 'speak', until: st.observeUntil, statePath: st.statePath });
      return st.state;
    }
    const holdMs = sampleHold(policy);
    if (holdMs > 0) {
      enter(st, 'held', { observeUntil: 0, holdUntil: at + holdMs });
      note(key, { kind: 'hold', holdMs, until: st.holdUntil, statePath: st.statePath });
    } else {
      enter(st, 'suspended', { observeUntil: 0, holdUntil: 0 });
      note(key, { kind: 'hold_end', statePath: st.statePath });
    }
    return st.state;
  }

  /** 回合收尾。terminal: replied | silent | deferred | failed | timeout */
  function finished(key, { terminal, until } = {}) {
    const st = stateOf(key);
    const policy = policyOf(key) ?? {};
    // 回合期间有消息没被 steer 进来：收尾后别再等合批窗口，直接开下一轮。
    const carried = Math.max(0, Math.trunc(Number(st.pending) || 0));
    const reopenIfCarried = () => {
      if (carried <= 0) return false;
      st.pending = 0;
      st.reason = st.reason || 'backlog';
      st.tier = AMBIENT_TIER;
      st.priority = 0;
      enter(st, 'opening', { windowUntil: 0, observeUntil: 0, holdUntil: 0 });
      note(key, { kind: 'plan', reason: st.reason, tier: st.tier, carry: carried, statePath: st.statePath });
      fireOpening(st);
      return true;
    };
    if (terminal === 'replied') {
      if (st.state === 'observing') {
        reopenIfCarried();
        return st.state;
      }
      spoke(key);
      reopenIfCarried();
      return st.state;
    }
    if (terminal === 'deferred' && until && !carried) {
      enter(st, 'held', { holdUntil: until, deferred: { until } });
      note(key, { kind: 'hold', until, deferred: true, statePath: st.statePath });
      return st.state;
    }
    // silent / failed / timeout：退场
    if (terminal === 'silent' && policy.presence?.holdOnSilent && !carried) {
      enter(st, 'held', { holdUntil: now() + sampleHold(policy) });
      note(key, { kind: 'hold', silent: true, statePath: st.statePath });
      return st.state;
    }
    enter(st, 'suspended', { observeUntil: 0, holdUntil: 0 });
    note(key, { kind: 'turn_end', terminal, statePath: st.statePath });
    reopenIfCarried();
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
    enter(st, 'suspended', { windowUntil: 0, observeUntil: 0, holdUntil: 0, sleepUntil: at });
    note(key, { kind: 'sleep', until: at, statePath: st.statePath });
    return st.state;
  }

  function suspend(key, { because = 'manual' } = {}) {
    const st = stateOf(key);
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
    timer = null;
    timerAt = 0;
  }

  return { inbound, retry, spoke, finished, sleep, suspend, forget, stateOf: snapshot, dispose };
}
