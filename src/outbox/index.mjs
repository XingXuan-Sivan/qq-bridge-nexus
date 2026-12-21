// 出站分链（SPEC §4.4 / REWORK §4.4）。
//
// 所有出站共用一条 promise 链时，一个会话的慢发送会把别的会话一起堵住（REWORK D4）。
// 这里把「顺序」和「速率」拆成两层：
//   · 会话链：每个会话 key 一条，保证同一会话里先说的先到；
//   · 平台链：每个平台一条，真正调平台 API 的那一步在这里卡最小间隔 ——
//     平台限速是平台级资源，不属于任何单个会话，但慢调用不许占住这道闸。
// 两层用「一步一发」连接：会话链发完一条才排下一条，别的会话的待发消息因此能插进
// 这个会话两条消息之间，而不是排在它整段计划后面。
//
// 句柄先回、投递在后台。失败没有同步回包的通道，所以必须走 onFailure（桥接用它写
// 台账并把一条 notice 事件回灌进入站流），否则模型永远不知道自己那条没发出去。

import { randomBytes } from 'node:crypto';

/** 句末标点：超长文本优先在这些位置切开，避免把一句话从中间劈断。 */
const SENTENCE_BREAKS = '。！？!?；;…\n';

/** 结尾明显是半句的助词/连接词：只用来判断「后一条是不是被拆开的后半句」。 */
const INCOMPLETE_TAIL_RE = /(?:的|吗|嘛|呢|吧|啊|呀|什么|怎么|为什么|因为|所以|但是|然后|而且|以及|或者)$/;

const TRAILING_PUNCT_RE = /[，,、；;：:]$/;
const LEADING_END_PUNCT_RE = /^[？?！!。.…~～]/;
const FINAL_PUNCT_RE = /[。！？!?…~～]$/;

/** 这些短句本身就是完整回应，后面出现的半句不能并进来。 */
const COMPLETE_SHORT = new Set(['好的', '好吧', '行了', '算了', '没事', '收到', '知道了', '嗯', '哦', '好', '行', 'ok']);

const defaultSleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** `qq@123:group:456` 的平台段是 `qq`（账号不是平台，不能混进物理链的键）。 */
export function platformOfKey(key) {
  const head = String(key ?? '').split(':')[0];
  return head.split('@')[0] || '';
}

// 调用已发起后，只有平台明确拒收才可以重试。
export function classifySendError(error) {
  const rejected = error?.code === 'outbound_failed' && !error.uncertain && error.outcome !== 'unknown';
  return rejected ? 'failed' : 'unknown';
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

// 条间节奏：六成消息连发，四成停 min–max；另有长间隔的条会拉到 5–10 秒。
const SPLIT_CONTINUOUS_PROBABILITY = 0.6;
const LONG_GAP_MIN_MS = 5000;
const LONG_GAP_MAX_MS = 10000;

/**
 * 判断后一条是不是前一条被拆开的后半句。
 *
 * 规则必须可解释，否则「合并」会变成随机改写模型的话：
 *   1. 前一条以逗号/顿号/冒号结尾 —— 话没说完；
 *   2. 后一条以句末标点开头 —— 单独成句不会这么写；
 *   3. 前一条停在助词/连接词上，且后一条很短并以句末标点收尾。
 */
function looksLikeSplitHalf(prev, next) {
  if (!prev || !next) return false;
  if (COMPLETE_SHORT.has(prev.trim().toLowerCase())) return false;
  if (TRAILING_PUNCT_RE.test(prev)) return true;
  if (LEADING_END_PUNCT_RE.test(next)) return true;
  return prev.length >= 3 && INCOMPLETE_TAIL_RE.test(prev) && next.length <= 20 && FINAL_PUNCT_RE.test(next);
}

/** 超长文本按句末标点贪心切分；找不到标点时退回硬切（单句超长只能切）。 */
export function splitLongText(text, maxChars) {
  const max = Math.max(1, Number(maxChars) || 1);
  const out = [];
  let rest = String(text ?? '');
  while (rest.length > max) {
    let cut = -1;
    for (let i = 0; i < max; i += 1) {
      if (SENTENCE_BREAKS.includes(rest[i])) cut = i + 1;
    }
    if (cut <= 0) cut = max;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) out.push(rest);
  return out;
}

/**
 * 内容驱动分条：换行一条一条、超长按句读切、相邻半句合并、条间按字数算节奏。
 *
 * @returns {{items: Array<{text: string, chars: number, delayMs: number}>, merges: Array<{prev: string, next: string}>}}
 */
export function planOutboundMessages(messages, sendPolicy = {}, { random = Math.random } = {}) {
  const policy = sendPolicy ?? {};
  const maxChars = Math.max(1, Number(policy.maxMessageChars) || 500);
  // 换行是模型给出的明确分条信号；一段里有几行就发几条。
  const pieces = [];
  for (const message of Array.isArray(messages) ? messages : [messages]) {
    const text = String(message ?? '').replace(/\r\n?/g, '\n');
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      for (const part of splitLongText(trimmed, maxChars)) pieces.push(part);
    }
  }

  const merged = [];
  const merges = [];
  // 半句合并：默认关。模型用换行分条是明确意图，猜「这半句应该接上」经常猜错
  // （尤其两句话本来就该分开发）。要开就显式写 delivery.mergeHalves: true。
  const mergeHalves = policy.mergeHalves === true;
  for (const piece of pieces) {
    const prev = merged[merged.length - 1];
    if (mergeHalves && prev && prev.text.length + piece.length <= maxChars && looksLikeSplitHalf(prev.text, piece)) {
      merges.push({ prev: prev.text, next: piece });
      prev.text += piece;
      continue;
    }
    merged.push({ text: piece });
  }

  const gapRange = policy.gapMs ?? {};
  const minGapMs = Math.max(0, Math.round(Number(gapRange.min) || 0));
  const maxGapMs = Math.max(minGapMs, Math.round(Number(gapRange.max) || 0));
  const longGapProbability = Math.min(1, Math.max(0, Number(policy.longGapProbability) || 0));

  const items = merged.map((item, index) => {
    const chars = [...item.text].length;
    let delayMs = 0;
    if (index > 0) {
      // 三种节奏，和 main 的 send-burst 一致：长间隔（打字打一半去看别的）、
      // 连发（一口气说完）、普通停顿（1–3 秒）。
      if (longGapProbability > 0 && random() < longGapProbability) {
        delayMs = LONG_GAP_MIN_MS + Math.round((LONG_GAP_MAX_MS - LONG_GAP_MIN_MS) * random());
      } else if (random() < SPLIT_CONTINUOUS_PROBABILITY) {
        delayMs = 0;
      } else {
        delayMs = minGapMs + Math.round((maxGapMs - minGapMs) * random());
      }
    }
    return { text: item.text, chars, delayMs };
  });

  return { items, merges };
}

/**
 * 出站分链执行器。
 *
 * @param {object} options
 * @param {(job: object) => Promise<any>} options.deliver 真正调平台的一步（桥接传 deliverSegments 的底层）
 * @param {(failure: object) => void} [options.onFailure] 失败回灌：写台账 + 把 notice 写进入站流
 * @param {(result: object) => void} [options.onDone]
 * @param {() => number} [options.now]
 * @param {(msg: string) => void} [options.log]
 * @param {(ms: number) => Promise<void>} [options.sleep]
 * @param {(key: string) => string} [options.platformOf]
 * @param {(platform: string) => number} [options.minGapMsOf] 平台级最小发送间隔
 * @param {Function} [options.planSend] 返回本次还需等待的时间和实际开始时的回调
 * @param {() => string} [options.newHandle]
 * @param {() => number} [options.random]
 * @param {(platform: string) => boolean} [options.typingOf] 平台能力位：有没有「正在输入」
 * @param {(job: object) => Promise<void>} [options.sendTyping]
 */
export function createOutbox({
  journal = null,
  deliver = async () => { throw new Error('outbox: 未配置 deliver'); },
  onFailure = null,
  onDone = null,
  now = () => Date.now(),
  log = () => {},
  sleep = defaultSleep,
  platformOf = platformOfKey,
  minGapMsOf = () => 0,
  planSend = null,
  newHandle = defaultHandle,
  random = Math.random,
  typingOf = null,
  sendTyping = null,
} = {}) {
  /** key -> 会话链尾（失败已经吞掉，链本身不会断） */
  const sessions = new Map();
  /** key -> 入链序号：whenIdle 用它认出「等的那一链之后又排了新东西」 */
  const chainSeq = new Map();
  /** platform -> 平台链尾 */
  const platforms = new Map();
  /** platform -> 下一次允许开始发送的时刻 */
  const nextSendAt = new Map();
  /** 还在执行的方案（flush 用） */
  const plans = new Set();
  const counters = { queued: 0, inflight: 0, done: 0, failed: 0 };
  const perKey = new Map();

  function bucket(key) {
    let row = perKey.get(key);
    if (!row) {
      row = { queued: 0, inflight: 0, done: 0, failed: 0 };
      perKey.set(key, row);
    }
    return row;
  }

  function bump(key, field, delta) {
    counters[field] += delta;
    bucket(key)[field] += delta;
  }

  /**
   * 平台物理链：同一平台的两次发送开始之间至少隔 minGapMs。
   *
   * 只卡「开始时刻」，不等上一次调用返回：平台慢调用（大图上传）如果占着这道闸，
   * 同平台其它会话照样被拖住，那等于把全局单链缩小成平台单链，问题没解决。
   * 代价是同一平台可能同时有两个调用在路上 —— 跨会话本来就没有顺序承诺，
   * 会话内的先后仍由会话链逐条 await 保证。
   */
  function physical(platform, task, key, guard) {
    const previous = platforms.get(platform) ?? Promise.resolve();
    const gate = previous.then(async () => {
      const at = now();
      // 只有内容发送参与自适应减速。指示器只遵守平台原有最小间隔。
      const plan = key ? planSend?.(platform, key, at) : null;
      const wait = Math.max((nextSendAt.get(platform) ?? 0) - at, plan?.waitMs ?? 0);
      if (wait > 0) await sleep(wait);
      guard?.();
      const started = now();
      plan?.started(started);
      nextSendAt.set(platform, started + Math.max(0, Number(minGapMsOf(platform)) || 0));
    });
    const run = gate.then(() => task());
    platforms.set(platform, gate.then(() => {}, () => {}));
    return run;
  }

  async function runPlan(key, handle, steps, opts) {
    const platform = platformOf(key);
    const sent = [];
    bump(key, 'inflight', 1);
    let outcome;
    let dispatched = false;
    let cancelled = false;
    const offset = opts.resume?.sent ?? 0;
    const storage = (opts.delivery || opts.resume) ? journal : null;
    const guard = () => {
      try { opts.guard?.(); }
      catch (error) { cancelled = true; throw error; }
    };
    try {
      for (let index = offset; index < steps.length; index += 1) {
        const step = steps[index];
        if (Number(step?.delayMs) > 0) await sleep(Number(step.delayMs));
        guard();
        // 媒体预处理（读文件、内联 base64）放在会话链、平台链之外：
        // 它再慢也只拖住这个会话，不占平台的发送窗口。
        const prepared = typeof step?.prepare === 'function'
          ? await step.prepare({ key, platform, handle, index })
          : undefined;
        if (step?.typing && typeof sendTyping === 'function' && typingOf?.(platform)) {
          try {
            await physical(platform, () => sendTyping({ key, platform, handle, index }));
          } catch (error) {
            log(`[outbox] ${key} 正在输入提示发送失败（不影响正文）：${error?.message ?? error}`);
          }
        }
        const result = await physical(platform, () => {
          guard();
          storage?.start(handle, index);
          dispatched = true;
          if (typeof step?.run === 'function') return step.run({ key, platform, handle, index, prepared, guard });
          return deliver({
            guard,
            key,
            platform,
            handle,
            step,
            prepared,
            // 引用/@ 只属于方案里指定的那一条（通常是第一条），其余步骤不能重复挂载。
            replyToMessageId: step?.replyToMessageId ?? opts.replyToMessageId,
            atUserId: step?.atUserId ?? opts.atUserId,
            timeoutMs: step?.timeoutMs ?? opts.timeoutMs,
            audit: step?.audit ?? opts.audit,
          });
        }, key, guard);
        storage?.confirm(handle, index, result?.messageId);
        dispatched = false;
        sent.push({ kind: step?.kind ?? 'send', messageId: result?.messageId ?? null, result });
      }
      outcome = { ok: true, handle, sent, offset, status: 'delivered' };
      bump(key, 'done', 1);
      try { onDone?.(outcome); } catch (error) { log(`[outbox] onDone 失败：${error?.message ?? error}`); }
    } catch (error) {
      // 发起调用之后，只有适配器明确确认未接收的失败才可重试。
      const code = error?.code;
      const blocked = cancelled || ['delivery_cancelled', 'outbound_blocked', 'outbound_dropped'].includes(code);
      const status = blocked ? 'cancelled' : dispatched ? classifySendError(error) : 'failed';
      try { storage?.fail(handle, status); }
      catch (cause) { log(`[outbox] 回执写入失败 ${handle}：${cause.message}`); }
      outcome = { ok: false, handle, sent, offset, status, error };
      bump(key, 'failed', 1);
      const failure = { at: new Date(now()).toISOString(), key, handle, error, sent, offset, status, attempt: opts.resume?.attempts ?? 1, plan: opts.plan ?? null };
      try { onFailure?.(failure); } catch (hookError) { log(`[outbox] onFailure 失败：${hookError?.message ?? hookError}`); }
      log(`[outbox] ${key} 句柄 ${handle} 投递失败：${error?.message ?? error}`);
    } finally {
      bump(key, 'inflight', -1);
    }
    try { opts.onSettled?.(outcome); } catch (error) { log(`[outbox] onSettled 失败：${error?.message ?? error}`); }
    return outcome;
  }

  function enqueue(key, steps, opts = {}) {
    if (!key) return Promise.reject(new Error('outbox: 会话 key 不能为空'));
    if (!Array.isArray(steps) || steps.length === 0) return Promise.reject(new Error('outbox: 没有要发送的内容'));
    const handle = opts.handle ?? newHandle();
    if (opts.delivery || opts.resume) {
      if (!journal) throw new Error('持久化出站未配置');
      const row = opts.resume;
      if (row) {
        if (row.key !== key || row.handle !== handle || row.total !== steps.length || row.sent >= steps.length ||
            (opts.delivery && opts.delivery.binding !== row.binding)) throw new Error('出站计划与回执不一致');
      } else {
        journal.accept({ ...opts.delivery, handle, key, total: steps.length });
      }
    }
    try { opts.onAccepted?.(handle); } catch (error) { log(`[outbox] onAccepted 失败：${error.message}`); }
    bump(key, 'queued', 1);
    chainSeq.set(key, (chainSeq.get(key) ?? 0) + 1);
    const previous = sessions.get(key) ?? Promise.resolve();
    const task = previous.then(() => runPlan(key, handle, steps, { ...opts, handle }));
    const settled = task.finally(() => { plans.delete(settled); });
    plans.add(settled);
    sessions.set(key, settled.then(() => {}, () => {}));
    return settled.then((outcome) => {
      if (!outcome.ok) {
        const error = outcome.error;
        error.sent = outcome.sent;
        error.handle = handle;
        throw error;
      }
      return { handle, sent: outcome.sent };
    });
  }

  function buildSteps(plan = {}) {
    if (Array.isArray(plan.steps)) return plan.steps.slice();
    const steps = [];
    const { items } = planOutboundMessages(plan.messages ?? [], plan.sendPolicy ?? {}, { random });
    for (const item of items) {
      steps.push({
        kind: 'text',
        delayMs: item.delayMs,
        typing: true,
        segments: [{ type: 'text', data: { text: item.text } }],
      });
    }
    if (plan.media) {
      steps.push({
        kind: 'media',
        delayMs: Math.max(0, Number(plan.media.delayMs) || 0),
        prepare: plan.media.prepare,
        segments: plan.media.segments ?? plan.media,
      });
    }
    for (const action of plan.actions ?? []) {
      steps.push({ kind: 'action', delayMs: 0, run: typeof action === 'function' ? action : action.run });
    }
    return steps;
  }

  /**
   * 排队一个出站方案：同步回句柄，投递在后台。失败只经 onFailure 回灌。
   *
   * @param {string} key
   * @param {{steps?: object[], messages?: string[], sendPolicy?: object, media?: object, actions?: object[]}} plan
   * @param {object} [opts] guard / replyToMessageId / atUserId / timeoutMs / audit / handle / onSettled
   */
  function say(key, plan = {}, opts = {}) {
    const steps = buildSteps(plan);
    const handle = opts.handle ?? newHandle();
    if (!steps.length) return { ok: false, handle, error: '没有可发送的内容' };
    // 后台方案必须自己吞掉 rejection：句柄已经回给模型了，这里再抛只会变成
    // unhandledRejection，把「没发出去」变成「进程报错」。
    enqueue(key, steps, { ...opts, handle, plan: opts.plan ?? plan }).catch(() => {});
    return { ok: true, handle, queued: true, steps: steps.length };
  }

  /** 单段（语音/表情/图片/媒体路由）投递：走同一套会话链 + 平台链。 */
  function sendSegments(key, segments, options = {}) {
    const step = { kind: 'segments', segments, delayMs: Math.max(0, Number(options.delayMs) || 0) };
    return enqueue(key, [step], options)
      .then(({ handle, sent }) => {
        const first = sent[0];
        if (first?.result === undefined) throw new Error(`outbox: ${handle} 没有拿到平台回执`);
        return first.result;
      });
  }

  /**
   * 这个会话的出站队列什么时候空？
   *
   * 兑现条件：此刻链上排的方案都已结束，且期间没有新方案入链。队列本来就空时
   * 立刻兑现（下一个微任务）。
   */
  function whenIdle(key) {
    const wait = () => {
      const mark = chainSeq.get(key) ?? 0;
      const settleIdle = () => {
        // 等的过程中又排了新方案：继续等新的链尾，直到真正安静下来。
        if ((chainSeq.get(key) ?? 0) !== mark) return wait();
        return undefined;
      };
      return (sessions.get(key) ?? Promise.resolve()).then(settleIdle, settleIdle);
    };
    return wait();
  }

  async function flush() {
    for (let guard = 0; guard < 1000 && plans.size > 0; guard += 1) {
      const batch = [...plans];
      await Promise.all(batch.map((item) => item.catch(() => {})));
      if (plans.size >= batch.length) break;
    }
    await Promise.all([...platforms.values()].map((item) => item.catch(() => {})));
  }

  function stats() {
    return {
      queued: counters.queued,
      inflight: counters.inflight,
      done: counters.done,
      failed: counters.failed,
      perKey: Object.fromEntries([...perKey].map(([key, row]) => [key, { ...row }])),
    };
  }

  return {
    say,
    enqueue,
    sendSegments,
    whenIdle,
    flush,
    stats,
    pending: () => counters.inflight,
  };
}

function defaultHandle() {
  return `out_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`;
}
