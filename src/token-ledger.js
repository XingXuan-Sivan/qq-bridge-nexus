// Token 用量账本：把归一用量事件里的 provider usage 落成「按会话 × 按回合」的可查明细，
// 并在读取时用平台申报的价目折算成金额（没申报价目的模型只计 token，不计价）。
//
// 为什么这样设计（三条约束决定了实现形态）：
//
// 1. **权威总量来自平台的 tokenUsage 投影，不来自桥接自己累加。**
//    `session/follow` 的 snapshot 帧带整条会话日志的累计桶（含桥接启动之前的历史）。
//    桥接只补「基线之后」的增量，所以总量是精确的，不需要重放全部历史。
//
// 2. **逐轮明细靠采样折叠，且必须幂等。**
//    snapshot 帧的 `records` 是最多 maxMessages 条历史事件，重连时会**重新下发**；
//    因此同一 (session, turn, step, retry) 的采样必须「后到覆盖先到」，而不是累加。
//    口径与平台自己的 token 计量一致：同一步骤的第二次请求另算一次，重试序号由适配器
//    在翻译事件时算好并随采样带进来 —— 账本不认识平台的宣告事件。
//
// 3. **不能把唯一副本放在会被重连清空的内存里。**
//    `pumpMux` 的 finally 会清掉所有 per-turn Map（否则重连后回复会重复累加）。
//    所以每条采样一到就 append 到 JSONL 日志，内存只是它的投影。
//
// 存储：`state/token-usage.jsonl`，两种行：
//   {"k":"base", t, sid, key, seq, model, provider, b:{cacheMiss,cacheHit,cacheWrite,output,reasoning}}
//   {"k":"turn", t, sid, key, seq, turn, step, retry, model, provider, b:{...}}
// 行数超过上限时按内存态重写（自动去重 + 丢弃被覆盖的旧采样）。
import fs from 'node:fs';
import path from 'node:path';
import {
  ZERO_BUCKETS,
  addBuckets,
  costOfBuckets,
  isPeakAt,
  normalizeUsage,
  priceUsage,
  ratesAtTier,
  tierAt,
  totalTokensOf
} from './model-prices.js';
import { isSessionKey, parseKey } from './session/key.mjs';

/** 采样键：同一回合同一步骤同一次重试只保留一条（后到覆盖先到）。 */
function sampleKeyOf(sessionId, turn, step, retry) {
  return `${sessionId}|${turn}|${step}|${retry}`;
}

/**
 * 会话 key → 控制台要的三列（平台 / 类型 / id）。
 *
 * 只认带平台的完整标识：账本里要是还留着不带平台的写法，
 * 说明数据没迁移干净。这里明确标成不合法，而不是悄悄替它猜一个平台 ——
 * 猜出来的归属会污染「按平台拆分」的每一个数字。
 */
function keyMeta(key) {
  if (!isSessionKey(key)) return { platform: '', account: '', kind: '', id: '', valid: false };
  const parsed = parseKey(key);
  return {
    platform: parsed.platform,
    account: parsed.account,
    kind: parsed.type,
    id: parsed.id,
    valid: true
  };
}

/**
 * 走势图的桶宽阶梯（毫秒）与选择规则。
 *
 * 导出给离线 fixture 复用：控制台走势图的示例数据必须和生产用**同一套桶宽**，
 * 否则「近 7 天」在离线预览里和生产里会是两种粒度，预览就失去意义了
 * （这类两边各写一份常量的漂移，正是这次体检里反复出现的问题）。
 */
export const BUCKET_LADDER_MS = [
  5 * 60 * 1000, 15 * 60 * 1000, 30 * 60 * 1000,
  60 * 60 * 1000, 2 * 60 * 60 * 1000, 3 * 60 * 60 * 1000,
  6 * 60 * 60 * 1000, 12 * 60 * 60 * 1000,
  24 * 60 * 60 * 1000, 2 * 24 * 60 * 60 * 1000, 7 * 24 * 60 * 60 * 1000
];

/** 在不超过 maxBuckets 的前提下选最细的桶。 */
export function pickBucketMs(windowMs, maxBuckets) {
  for (const candidate of BUCKET_LADDER_MS) {
    if (windowMs / candidate <= maxBuckets) return candidate;
  }
  return BUCKET_LADDER_MS[BUCKET_LADDER_MS.length - 1];
}

/**
 * 建立一个 token 账本。
 * @param {object} options
 * @param {string} options.file           JSONL 落盘路径
 * @param {(msg: string, err?: unknown) => void} [options.log]
 * @param {() => (object|null)} [options.getPriceTable] 取当前生效的价目表（`priceTableFromCatalog()` 的结果）；
 *                                       每次取用时重新取，换表即重算历史金额。未申报时为 null，此时只计 token、不计价
 * @param {(sessionId: string) => (string|undefined)} [options.resolveKey] 运行期 sessionId → 会话 key 解析
 * @param {number} [options.maxLines]     日志行数上限，超出即压缩重写
 * @param {() => number} [options.now]
 */
export function createTokenLedger({
  file,
  log = () => {},
  debug = () => {},
  getPriceTable = () => null,
  resolveKey,
  maxLines = 20000,
  now = () => Date.now()
} = {}) {
  if (typeof file !== 'string' || !file) throw new Error('createTokenLedger: file is required');

  /**
   * 计价结果 → 「金额 / 档位 / 是否未申报」。
   * 没申报价目的模型只计 token：金额 0、无档位，单独累加到 unpricedTokens。
   */
  const chargeOf = (p) => ({ amount: p.cost ? p.cost.total : 0, tier: p.rates?.tier ?? null, unpriced: !p.cost });

  /** sessionId -> 最新一条投影基线 */
  const baselines = new Map();
  /** sampleKey -> 采样记录 */
  const samples = new Map();
  /** sessionId -> 最近一次见到的会话 key（会话退役后仍可归属到原 QQ 会话） */
  const sessionKeys = new Map();
  /** sessionId -> 被淘汰（只剩累计值、无法再拆到某一轮）的采样汇总 */
  const evicted = new Map();
  let evictedDirty = false;

  /**
   * 淘汰聚合里按「模型 × 档位」存的桶。
   *
   * 为什么不是存金额：价目可能在记账之后才补上（平台申报、本机覆盖、换了个默认模型），
   * 金额必须跟其它读取路径一样**在读取时**按当前表重算，否则这批历史花费永远停在
   * 「当时没有价目」的 0 元上 —— 这就是后补价目追不回来的唯一缺口。
   */
  function priceBucketsOf(raw) {
    const out = {};
    for (const [model, groups] of Object.entries(raw && typeof raw === 'object' ? raw : {})) {
      if (!groups || typeof groups !== 'object') continue;
      const entry = {};
      for (const tier of ['peak', 'off']) {
        if (groups[tier]) entry[tier] = normalizeUsage(groups[tier]);
      }
      if (Object.keys(entry).length) out[model] = entry;
    }
    return out;
  }
  /** sessionId -> 最近一次活动时间 */
  const sessionSeen = new Map();
  /** 落盘行数（含被覆盖的旧采样），用于决定何时压缩 */
  let journalLines = 0;
  let lastIngestAt = 0;
  let lastCompactedAt = 0;
  let droppedLines = 0;

  function keyOf(sessionId) {
    // 受限任务的计量键按应用执行引用独占，不参与聊天会话反查。
    if (sessionId.startsWith('task:') && sessionKeys.has(sessionId)) return sessionKeys.get(sessionId);
    let key;
    try {
      key = resolveKey?.(sessionId);
    } catch {
      key = undefined;
    }
    if (key) {
      sessionKeys.set(sessionId, key);
      return key;
    }
    return sessionKeys.get(sessionId);
  }

  // ── 载入 ────────────────────────────────────────────────────────────────
  function applyRecord(record, { fromDisk }) {
    if (!record || typeof record !== 'object') return false;
    const sid = record.sid;
    if (typeof sid !== 'string' || !sid) return false;
    if (record.key) sessionKeys.set(sid, record.key);
    const seq = Number.isFinite(Number(record.seq)) ? Number(record.seq) : -1;
    const t = Number.isFinite(Number(record.t)) ? Number(record.t) : 0;
    const buckets = normalizeUsage(record.b);

    // 被淘汰的逐轮采样：只保留累计桶与花费，不保留回合归属。
    if (record.k === 'evict') {
      const prevEvicted = evicted.get(sid);
      if (prevEvicted && prevEvicted.dropped >= (Number(record.dropped) || 0)) return false;
      evicted.set(sid, {
        sessionId: sid,
        key: record.key,
        buckets,
        // 逐模型 × 档位的桶：金额读取时重算（后补价目能追溯）。
        priceBuckets: priceBucketsOf(record.pb),
        // 旧格式的淘汰行只落了冻结金额、没有模型维度：这部分数据无法再拆，只能原样保留。
        legacy: record.pb ? null : {
          cost: Number(record.cost) || 0,
          peak: Number(record.peak) || 0,
          off: Number(record.off) || 0,
          unpriced: record.unpriced === true,
          unpricedTokens: Number(record.unpricedTokens) || 0
        },
        dropped: Number(record.dropped) || 0,
        ...(Array.isArray(record.taskSteps) ? {taskSteps:new Set(record.taskSteps)} : {}),
        maxSeq: Number.isFinite(Number(record.maxSeq)) ? Number(record.maxSeq) : -1
      });
      if (t > (sessionSeen.get(sid) ?? 0)) sessionSeen.set(sid, t);
      return true;
    }

    if (record.k === 'base') {
      const prev = baselines.get(sid);
      if (prev && prev.seq > seq) return false; // 旧基线不得覆盖新基线
      baselines.set(sid, {
        sessionId: sid,
        key: record.key,
        seq,
        t,
        model: record.model,
        provider: record.provider,
        buckets
      });
      if (t > (sessionSeen.get(sid) ?? 0)) sessionSeen.set(sid, t);
      return true;
    }

    if (record.k === 'turn') {
      const turn = Number(record.turn);
      const step = Number(record.step);
      const retry = Number.isFinite(Number(record.retry)) ? Number(record.retry) : 0;
      if (!Number.isFinite(turn) || !Number.isFinite(step)) return false;
      const sk = sampleKeyOf(sid, turn, step, retry);
      const prev = samples.get(sk);
      // 幂等关键：只有 seq **严格更新**才允许覆盖。
      // 相等 seq 只可能是同一条事件的重放（重连时 snapshot 会重发），
      // 若放行「相等 seq 覆盖」，旧快照就能把新数据改小 —— 花费会凭空缩水。
      if (prev && seq >= 0 && prev.seq >= seq) return false;
      samples.set(sk, {
        sessionId: sid,
        key: record.key,
        seq,
        t,
        turn,
        step,
        retry,
        requestedAt: record.requestedAt,
        usageRef: typeof record.usageRef === 'string' ? record.usageRef : undefined,
        turnId: typeof record.turnId === 'string' && record.turnId ? record.turnId : null,
        model: record.model,
        provider: record.provider,
        buckets
      });
      if (t > (sessionSeen.get(sid) ?? 0)) sessionSeen.set(sid, t);
      return true;
    }
    return false;
  }

  function load() {
    baselines.clear();
    samples.clear();
    sessionKeys.clear();
    sessionSeen.clear();
    journalLines = 0;
    droppedLines = 0;
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch {
      return; // 首次运行：文件还不存在
    }
    const lines = raw.split('\n');
    for (const line of lines) {
      if (!line) continue;
      journalLines += 1;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        droppedLines += 1; // 进程中断留下的半行：跳过
        continue;
      }
      try {
        applyRecord(record, { fromDisk: true });
      } catch (error) {
        droppedLines += 1;
        log('token 账本：丢弃无法应用的行', error?.message ?? error);
      }
    }
  }

  // ── 落盘 ────────────────────────────────────────────────────────────────
  function appendLine(record) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8');
      journalLines += 1;
      return true;
    } catch (error) {
      log('token 账本：写入失败', error?.message ?? error);
      return false;
    }
  }

  /**
   * 把内存态整体重写回磁盘：顺带丢掉被覆盖的旧采样，控制文件体积。
   */
  function compact() {
    const out = [];
    for (const base of baselines.values()) {
      out.push({
        k: 'base', t: base.t, sid: base.sessionId, key: base.key, seq: base.seq,
        model: base.model, provider: base.provider, b: base.buckets
      });
    }
    for (const s of samples.values()) {
      out.push({
        k: 'turn', t: s.t, sid: s.sessionId, key: s.key, seq: s.seq,
        turn: s.turn, step: s.step, retry: s.retry,
        ...(s.usageRef ? { usageRef:s.usageRef, requestedAt:s.requestedAt } : {}),
        ...(s.turnId ? { turnId: s.turnId } : {}),
        model: s.model, provider: s.provider, b: s.buckets
      });
    }
    for (const e of evicted.values()) {
      out.push({
        k: 'evict', t: sessionSeen.get(e.sessionId) ?? 0, sid: e.sessionId, key: e.key,
        b: e.buckets,
        pb: e.priceBuckets,
        // 旧格式的冻结金额只在没有模型维度时落盘；新记录一笔都不存。
        ...(e.legacy ?? {}),
        ...(e.taskSteps ? {taskSteps:[...e.taskSteps]} : {}),
        dropped: e.dropped, maxSeq: Number(e.maxSeq) >= 0 ? Number(e.maxSeq) : -1
      });
    }
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.${Math.random().toString(16).slice(2, 10)}.tmp`;
      fs.writeFileSync(tmp, out.map((r) => `${JSON.stringify(r)}\n`).join(''), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, file);
      journalLines = out.length;
      evictedDirty = false;
      lastCompactedAt = now();
      return true;
    } catch (error) {
      log('token 账本：压缩失败', error?.message ?? error);
      return false;
    }
  }

  /**
   * 淘汰最旧的逐轮采样，把内存与磁盘都压在 maxLines 条以内。
   *
   * 为什么必须有淘汰：`compact()` 只是把内存态「重写」一遍 —— 如果内存本身无限增长，
   * 那么一旦条数越过上限，**之后每一条采样**都会触发一次整文件同步重写（多 MB 的
   * JSONL 写在 QQ 事件路径上），而且内存会一直涨。所以压缩必须真的丢东西。
   *
   * 关键：**丢明细不能丢总量**。被淘汰的采样先把桶累加进 `evicted`（按「模型 × 档位」分桶），
   * 读取时照样算进权威累计；只是这些旧回合不再能拆到具体某一轮，控制台会
   * 把它归进「未逐轮归属」。这样即使某个会话还没有投影基线，总量也依然精确。
   */
  function evictOldestSamples() {
    // 价目表在**读取时**取：换成新的表（本机覆盖改价）后，历史金额也跟着重算。
    const priceTable = getPriceTable();
    const overflow = samples.size - maxLines;
    if (overflow <= 0) return 0;
    const ordered = [...samples.entries()].sort((a, b) => a[1].t - b[1].t);
    for (let i = 0; i < overflow; i += 1) {
      const [sampleId, sample] = ordered[i];
      samples.delete(sampleId);
      const acc = evicted.get(sample.sessionId) ?? {
        sessionId: sample.sessionId,
        key: sample.key,
        buckets: { ...ZERO_BUCKETS },
        priceBuckets: {},
        legacy: null,
        dropped: 0,
        // 被淘汰采样里最大的 seq：一旦更新的投影基线覆盖到它，这些桶就已经包含在
        // 基线里了，再相加就是重复计费（见 evictionCovered()）。
        maxSeq: -1
      };
      // 每个任务计量引用独占一个虚拟会话，没有可抵扣重放的投影基线。
      // 淘汰明细后仅记下已结算的步骤与重试。旧汇总没有完整清单，继续按最大序号核对。
      if (sample.usageRef && sample.sessionId === 'task:' + sample.usageRef && (!acc.dropped || acc.taskSteps)) {
        (acc.taskSteps ??= new Set()).add(sampleKeyOf('',sample.turn,sample.step,sample.retry));
      }
      acc.buckets = addBuckets(acc.buckets, sample.buckets);
      const sampleSeq = Number(sample.seq);
      if (Number.isFinite(sampleSeq) && sampleSeq >= 0) {
        acc.maxSeq = Math.max(Number(acc.maxSeq) >= 0 ? Number(acc.maxSeq) : -1, sampleSeq);
      }
      // 档位必须在这里定下：读取时只知道「这条属于高峰 / 空闲」，不再知道它几点发生。
      const model = String(sample.model ?? '');
      const tier = tierAt(model, sample.t || now(), priceTable) ?? 'off';
      const groups = acc.priceBuckets[model] ?? (acc.priceBuckets[model] = {});
      groups[tier] = addBuckets(groups[tier] ?? ZERO_BUCKETS, sample.buckets);
      acc.dropped += 1;
      if (sample.key) acc.key = sample.key;
      evicted.set(sample.sessionId, acc);
      evictedDirty = true;
    }
    return overflow;
  }

  /**
   * 被淘汰聚合的金额：逐「模型 × 档位」按**当前价目**重算。
   * 旧格式的冻结值（没有模型维度）只能原样加上，无法再拆。
   */
  function evictedAmount(entry) {
    const table = getPriceTable();
    let cost = entry.legacy?.cost ?? 0;
    const byTier = { peak: entry.legacy?.peak ?? 0, off: entry.legacy?.off ?? 0 };
    let unpriced = entry.legacy?.unpriced ?? false;
    let unpricedTokens = entry.legacy?.unpricedTokens ?? 0;
    for (const [model, groups] of Object.entries(entry.priceBuckets)) {
      for (const tier of ['peak', 'off']) {
        const buckets = groups[tier];
        if (!buckets) continue;
        const rates = ratesAtTier(model, tier, table);
        if (!rates) {
          unpriced = true;
          unpricedTokens += totalTokensOf(buckets);
          continue;
        }
        const amount = costOfBuckets(buckets, rates).total;
        cost += amount;
        byTier[tier] += amount;
      }
    }
    return { cost, byTier, unpriced, unpricedTokens };
  }

  /**
   * 被淘汰的累计桶是否已经被更**新的投影基线**整块覆盖。
   *
   * 为什么必须判断：基线（session/follow 快照的 tokenUsage）本身就是"整条会话日志"的
   * 权威累计，包含 seq <= asOfSeq 的全部事件；而淘汰桶没有 seq，旧代码无条件把它和基线
   * 相加 —— 一旦重连后拿到的基线覆盖了被淘汰的采样，这部分 token 与花费就被算了两遍
   * （实测 +33%，且只有 reset() 能清掉）。
   */
  function evictionCovered(entry) {
    if (!entry) return false;
    const base = baselines.get(entry.sessionId);
    const maxSeq = Number(entry.maxSeq);
    if (!base || !Number.isFinite(maxSeq) || maxSeq < 0) return false;
    return Number(base.seq) >= maxSeq;
  }

  function maybeCompact() {
    if (journalLines <= maxLines && samples.size <= maxLines && !evictedDirty) return;
    const dropped = evictOldestSamples();
    if (dropped > 0) debug(`token 账本：逐轮明细超过 ${maxLines} 条，已淘汰最旧的 ${dropped} 条（累计总量不受影响）`);
    compact();
  }

  // 仍按同一条 (会话、回合、步骤、重试) 路径去重。应用切换时原始会话号可能重用。
  function ingestTaskSample(event, {key, usageRef, requestedAt, model, provider}) {
    const sessionId = 'task:' + usageRef;
    sessionKeys.set(sessionId,key);
    return ingestSample({...event, sessionId, usageRef, requestedAt,
      model:event.model ?? event.usage?.model ?? model, provider:event.provider ?? provider});
  }

  // ── 摄入 ────────────────────────────────────────────────────────────────

  /**
   * 摄入一条用量采样。
   *
   * 入参是**已经归一好的结果样本**（回合/步骤/重试序号、时间、模型都已由适配器解出）：
   * 账本只负责幂等折叠与落盘，不再解析任何平台事件 —— 平台的事件形状、重试宣告
   * 都住在各自的适配层里。
   *
   * @param {object} args
   * @param {string} args.sessionId
   * @param {number} args.turn
   * @param {number} args.step
   * @param {number} [args.retry=0]     同一 (turn, step) 的第几次请求
   * @param {number} [args.seq]         平台事件序号：重放时用来判定新旧
   * @param {number} [args.at]          采样时间（缺省用收到时间）
   * @param {string} [args.model]       实际模型
   * @param {string} [args.provider]
   * @param {object} args.usage         provider 返回的原始用量桶
   * @returns {boolean} 是否产生了新的账本记录
   */
  function ingestSample({ sessionId, turn, step, retry = 0, seq, at, turnId = null, usageRef, requestedAt, model, provider, usage } = {}) {
    if (typeof sessionId !== 'string' || !sessionId || !usage || typeof usage !== 'object') return false;
    // 时间优先取采样自带的时间（由平台写入），它决定峰谷档位；
    // 取不到才回落到「收到时间」，避免机器时钟/重放顺序影响计价。
    const t = Number.isFinite(Number(at)) ? Number(at) : now();
    const seqOf = Number.isFinite(Number(seq)) ? Number(seq) : -1;
    const turnOf = Number(turn);
    const stepOf = Number(step);
    if (!Number.isFinite(turnOf) || !Number.isFinite(stepOf)) return false;
    const retryOf = Number.isFinite(Number(retry)) ? Number(retry) : 0;
    const buckets = normalizeUsage(usage);
    if (totalTokensOf(buckets) === 0) return false;

    const key = keyOf(sessionId);
    const sk = sampleKeyOf(sessionId, turnOf, stepOf, retryOf);
    const prev = samples.get(sk);
    if (prev && seqOf >= 0 && prev.seq >= seqOf) return false;
    if (!prev && usageRef && sessionId === 'task:' + usageRef) {
      // 快照会重复发送已经并入累计桶的用量。按原采样键核对，允许此前缺失的较早步骤迟到。
      const past = evicted.get(sessionId);
      if (past?.taskSteps ? past.taskSteps.has(sampleKeyOf('',turnOf,stepOf,retryOf))
        : past && seqOf >= 0 && seqOf <= past.maxSeq) return false;
    }

    // turnId 指回回合台账：跨会话维度看「这一轮花了多少」靠它把两本账串起来。
    const turnTag = typeof turnId === 'string' && turnId ? turnId : null;
    const record = {
      k: 'turn', t, sid: sessionId, key, seq: seqOf,
      turn: turnOf, step: stepOf, retry: retryOf,
      requestedAt: requestedAt ?? prev?.requestedAt,
      usageRef: usageRef ?? prev?.usageRef,
      ...(turnTag ? { turnId: turnTag } : {}),
      model: model ?? prev?.model,
      provider: provider ?? prev?.provider,
      b: buckets
    };
    samples.set(sk, {
      sessionId, key, seq: seqOf, t, turn: turnOf, step: stepOf, retry: retryOf,
      turnId: turnTag, usageRef: record.usageRef, requestedAt:record.requestedAt,
      model: record.model, provider: record.provider, buckets
    });
    if (t > (sessionSeen.get(sessionId) ?? 0)) sessionSeen.set(sessionId, t);
    lastIngestAt = now();
    appendLine(record);
    maybeCompact();
    return true;
  }

  /**
   * 摄入一条投影基线（整条会话日志的权威累计桶）。
   *
   * 语义：基线与「seq 大于 baseline.seq 的采样」相加才是会话总量。
   */
  function ingestBaseline({ sessionId, tokenUsage, asOfSeq, at, model, provider } = {}) {
    if (typeof sessionId !== 'string' || !sessionId || !tokenUsage || typeof tokenUsage !== 'object') return false;
    const seq = Number.isFinite(Number(asOfSeq)) ? Number(asOfSeq) : -1;
    const t = Number.isFinite(Number(at)) ? Number(at) : now();
    const buckets = normalizeUsage(tokenUsage);
    const prev = baselines.get(sessionId);
    if (prev && prev.seq > seq) return false;
    const key = keyOf(sessionId);
    const same = prev && prev.seq === seq
      && prev.buckets.cacheMiss === buckets.cacheMiss
      && prev.buckets.cacheHit === buckets.cacheHit
      && prev.buckets.cacheWrite === buckets.cacheWrite
      && prev.buckets.output === buckets.output;
    baselines.set(sessionId, { sessionId, key, seq, t, model, provider, buckets });
    if (t > (sessionSeen.get(sessionId) ?? 0)) sessionSeen.set(sessionId, t);
    // 内容与 seq 都没变的重复基线（重连重发）不再落盘：否则每重连一次就多一行，
    // 而 follow 集合只会增长，日志会被无意义地推大。
    if (same) return false;
    lastIngestAt = now();
    appendLine({
      k: 'base', t, sid: sessionId, key, seq,
      model, provider, b: buckets
    });
    // 基线也要参与压缩判断：重连风暴会在每个会话上各追加一行基线，
    // 只靠 ingestSample 触发压缩的话，这些行可能永远等不到一次压缩。
    maybeCompact();
    return true;
  }

  // ── 读取 ────────────────────────────────────────────────────────────────

  /** 按 sessionId 取「基线 + 基线之后采样」的权威桶。 */
  /**
   * 单遍索引：一次扫过所有采样，算出每个会话需要的全部聚合量。
   *
   * 为什么必须这么写：控制台每 3 秒拉一次 `/api/tokens/summary`，而它跑在**和 QQ 事件
   * 同一个事件循环**里。原先 summary 对每个会话都重扫一遍全部采样（O(会话数 × 采样数)，
   * 而且 sessionTotals/sessionCost/turnRows 各扫一遍 = 3 倍），几千条采样、几十个会话
   * 就是百万级迭代。这里压成单遍 O(采样数)。
   *
   * 基线单独计价（它没有逐时明细，只能整体按快照时刻的峰谷算），并只把
   * `seq > 基线 seq` 的采样算进「权威累计」，避免和基线重复计费。
   */
  function buildIndex() {
    const priceTable = getPriceTable();
    const index = new Map();
    for (const s of samples.values()) {
      let entry = index.get(s.sessionId);
      if (!entry) {
        entry = {
          liveBuckets: { ...ZERO_BUCKETS },
          liveCost: 0,
          liveByTier: { peak: 0, off: 0 },
          unpriced: false,
          unpricedTokens: 0,
          turns: new Map(),
          models: new Set()
        };
        index.set(s.sessionId, entry);
      }
      const base = baselines.get(s.sessionId);
      const isLive = !base || s.seq > base.seq;
      const charge = chargeOf(priceUsage(s.buckets, { model: s.model, at: s.t || now(), table: priceTable }));
      if (s.model) entry.models.add(s.model);
      // 被投影基线覆盖的采样：金额已经整体算进基线那一笔，这里只保留 token 与轮次结构，
      // 不再累加金额。以前金额也照加，于是「逐轮金额之和」>「会话花费」，
      // 控制台据此报出「已归属 > 总花费」，未定价提示也会把基线里算过的 token 再报一遍。
      if (isLive) {
        if (charge.unpriced) {
          entry.unpriced = true;
          entry.unpricedTokens += totalTokensOf(s.buckets);
        }
        entry.liveBuckets = addBuckets(entry.liveBuckets, s.buckets);
        entry.liveCost += charge.amount;
        if (charge.tier) entry.liveByTier[charge.tier] += charge.amount;
      }
      let row = entry.turns.get(s.turn);
      if (!row) {
        row = {
          sessionId: s.sessionId,
          key: s.key,
          turn: s.turn,
          ...(s.usageRef ? {usageRef:s.usageRef,requestedAt:s.requestedAt} : {}),
          steps: 0,
          attempts: 0,
          startedAt: s.t,
          endedAt: s.t,
          model: s.model,
          provider: s.provider,
          buckets: { ...ZERO_BUCKETS },
          cost: 0,
          // 这一轮的钱是否「单独计价」：只有整轮采样都在基线之后才算单独计价。
          // 被基线覆盖的轮次照样算出金额（这一轮自己花了多少是确定的），但金额已经
          // 包含在开场基线那一笔里，不能和其它行相加 —— 界面据此打标记。
          counted: true,
          tier: null,
          unpriced: false
        };
        entry.turns.set(s.turn, row);
      }
      row.buckets = addBuckets(row.buckets, s.buckets);
      row.steps += 1;
      row.attempts += s.retry > 0 ? 1 : 0;
      if (s.t < row.startedAt) row.startedAt = s.t;
      if (s.t > row.endedAt) row.endedAt = s.t;
      if (s.model) row.model = s.model;
      if (s.provider) row.provider = s.provider;
      // 每轮的金额始终按这一轮的桶算出来：即使整轮都被开场基线覆盖，这一轮花了多少钱
      // 仍然是确定的。它只是**不能和其它行相加**（那笔钱已经算在基线里了），所以用
      // counted 标出「是否已单独计价」，界面据此给行打「含基线」标记，而不是把金额抹成「—」。
      row.cost += charge.amount;
      // 档位由采样时间决定，与「是否被基线覆盖」无关，所以照常记下来（界面上仍要标峰谷）。
      if (charge.tier) row.tier = row.tier === null || row.tier === charge.tier ? charge.tier : 'mixed';
      if (isLive) {
        row.unpriced ||= charge.unpriced;
      } else {
        row.counted = false;
      }
    }
    return index;
  }

  /** 把一个会话的索引项 + 投影基线合成「会话视图」。 */
  function sessionView(key, sessionIds, index) {
    const priceTable = getPriceTable();
    const view = {
      key,
      sessionIds,
      sessions: sessionIds.length,
      buckets: { ...ZERO_BUCKETS },
      cost: 0,
      unattributedCost: 0,
      attributedCost: 0,
      byTier: { peak: 0, off: 0 },
      turns: 0,
      steps: 0,
      unpriced: false,
      unpricedTokens: 0,
      lastAt: 0,
      firstAt: 0,
      models: []
    };
    const models = new Set();
    for (const sid of sessionIds) {
      const base = baselines.get(sid);
      const entry = index.get(sid) ?? null;
      const rawGone = evicted.get(sid) ?? null;
      const gone = evictionCovered(rawGone) ? null : rawGone;
      // 被淘汰的聚合不存金额，只存「模型 × 档位」的桶：金额在读取时按当前价目算。
      const goneAmount = gone ? evictedAmount(gone) : null;
      const liveBuckets = entry?.liveBuckets ?? { ...ZERO_BUCKETS };
      const cumulative = addBuckets(base?.buckets ?? ZERO_BUCKETS, gone?.buckets ?? ZERO_BUCKETS);
      const total = addBuckets(cumulative, liveBuckets);
      view.buckets = addBuckets(view.buckets, total);

      let cost = (entry?.liveCost ?? 0) + (goneAmount?.cost ?? 0);
      view.byTier.peak += (entry?.liveByTier.peak ?? 0) + (goneAmount?.byTier.peak ?? 0);
      view.byTier.off += (entry?.liveByTier.off ?? 0) + (goneAmount?.byTier.off ?? 0);
      view.unpriced ||= (entry?.unpriced ?? false) || (goneAmount?.unpriced ?? false);
      view.unpricedTokens += (entry?.unpricedTokens ?? 0) + (goneAmount?.unpricedTokens ?? 0);
      if (base) {
        const charge = chargeOf(priceUsage(base.buckets, { model: base.model, at: base.t || now(), table: priceTable }));
        cost += charge.amount;
        if (charge.tier) view.byTier[charge.tier] += charge.amount;
        view.unpriced ||= charge.unpriced;
        if (charge.unpriced) view.unpricedTokens += totalTokensOf(base.buckets);
      }
      view.cost += cost;
      if (entry) {
        for (const model of entry.models) models.add(model);
        for (const row of entry.turns.values()) {
          view.steps += row.steps;
          if (!view.firstAt || row.startedAt < view.firstAt) view.firstAt = row.startedAt;
          if (row.endedAt > view.lastAt) view.lastAt = row.endedAt;
        }
        view.turns += entry.turns.size;
      }
      // 能拆到具体某一轮的花费 = 基线之后那些采样的花费之和（buildIndex 只把这些折进逐轮行）。
      // 差额 = 投影基线 + 已被淘汰的累计：那部分只剩总量，再怎么算也拆不到某一轮。
      const attributed = entry?.liveCost ?? 0;
      view.attributedCost += attributed;
      view.unattributedCost += Math.max(0, cost - attributed);
    }
    view.models = [...models];
    for (const sid of sessionIds) {
      const t = sessionSeen.get(sid);
      if (t && t > view.lastAt) view.lastAt = t;
    }
    return view;
  }

  /**
   * 某个会话的逐轮明细（最近的在前）。
   *
   * 排序必须按结束时间：按轮次号倒序时，同一会话里「今天新开的 session」轮次号只有 1、2，
   * 会被排到历史轮次后面，再被 limit 截掉 —— 看上去就是「逐轮花费停在昨天」。
   */
  function turnsOf(sessionIds, index) {
    const rows = [];
    for (const sid of sessionIds) {
      const entry = index.get(sid);
      if (entry) rows.push(...entry.turns.values());
    }
    rows.sort((a, b) => b.endedAt - a.endedAt || b.turn - a.turn);
    return rows;
  }

  /** 账本里出现过的全部 sessionId（基线、采样、被淘汰汇总、活动记录四处的并集）。 */
  function allSessionIds() {
    const ids = new Set([...baselines.keys(), ...sessionSeen.keys(), ...evicted.keys()]);
    for (const s of samples.values()) ids.add(s.sessionId);
    return ids;
  }

  /**
   * 逐模型的价目覆盖清单。
   *
   * 账本按「模型 × 档位」落盘，所以任何历史用量在换了价目表之后都能重新计价 ——
   * 前提是表里真有这个模型。这里把账本里出现过的模型逐个列出来并标好是否已定价：
   * 控制台据此说明「哪个模型还缺价目」，补上之后金额立刻重算，不需要重新记一遍账。
   *
   * 口径与 summary() 一致：投影基线整体计、只把 seq > 基线 seq 的采样算成逐轮、
   * 被淘汰的聚合按「模型 × 档位」重算，已被基线覆盖的淘汰桶不再相加。
   */
  function coverage() {
    const priceTable = getPriceTable();
    const acc = new Map();
    const touch = (rawModel) => {
      const model = String(rawModel ?? '').trim();
      if (!acc.has(model)) {
        const declared = priceTable?.models?.[model] ?? null;
        acc.set(model, {
          model,
          label: declared?.label ?? (model || '未标注模型'),
          tokens: 0,
          cost: 0,
          unpricedTokens: 0,
          priced: Boolean(declared)
        });
      }
      return acc.get(model);
    };
    const addTokens = (row, buckets) => {
      const tokens = totalTokensOf(buckets);
      row.tokens += tokens;
      if (!row.priced) row.unpricedTokens += tokens;
      return tokens;
    };
    for (const base of baselines.values()) {
      const row = touch(base.model);
      addTokens(row, base.buckets);
      if (row.priced) row.cost += chargeOf(priceUsage(base.buckets, { model: base.model, at: base.t || now(), table: priceTable })).amount;
    }
    for (const s of samples.values()) {
      const base = baselines.get(s.sessionId);
      if (base && !(s.seq > base.seq)) continue;
      const row = touch(s.model);
      addTokens(row, s.buckets);
      if (row.priced) row.cost += chargeOf(priceUsage(s.buckets, { model: s.model, at: s.t || now(), table: priceTable })).amount;
    }
    for (const e of evicted.values()) {
      if (evictionCovered(e)) continue;
      for (const [model, groups] of Object.entries(e.priceBuckets)) {
        const row = touch(model);
        for (const [tier, buckets] of Object.entries(groups)) {
          if (!addTokens(row, buckets) || !row.priced) continue;
          const rates = ratesAtTier(model, tier, priceTable);
          if (rates) row.cost += costOfBuckets(buckets, rates).total;
        }
      }
    }
    return [...acc.values()].sort((a, b) => b.tokens - a.tokens || a.model.localeCompare(b.model));
  }

  /** 汇总：全局 + 每个会话。 */
  function summary({ limit = 200 } = {}) {
    const priceTable = getPriceTable();
    const index = buildIndex();
    const byKey = new Map();
    for (const sid of allSessionIds()) {
      const key = keyOf(sid) ?? (baselines.get(sid)?.key) ?? null;
      // 没有 key 的会话单独成桶。以前写成 `未归属:${sid.slice(0, 8)}`，而 sid 都以
      // `session-` 开头，于是所有这类会话被挤进同一个叫「未归属:session-」的假会话里。
      const bucketKey = key ?? `未归属:${sid}`;
      if (!byKey.has(bucketKey)) byKey.set(bucketKey, []);
      byKey.get(bucketKey).push(sid);
    }
    const allConversations = [];
    for (const [key, sids] of byKey) {
      // 每条会话都带平台 / 类型 / id 三列：控制台直接展示与筛选，不再自己拆 key
      //（`platform@account:` 前缀不是 split(':') 能拆对的）。
      allConversations.push({ ...sessionView(key, sids, index), ...keyMeta(key) });
    }
    // 有一部分 base 行只是「这条会话已经算过」的去重标记（没有 key、也没有任何 token）。
    // 让它们各占一行「未归属:session-…」只会把会话表撑成一堆空行，所以整行不进列表。
    const conversations = allConversations.filter(
      (c) => c.cost > 0 || c.turns > 0 || c.unpricedTokens > 0 || totalTokensOf(c.buckets) > 0
    );
    conversations.sort((a, b) => b.cost - a.cost || totalTokensOf(b.buckets) - totalTokensOf(a.buckets));

    const totals = {
      buckets: { ...ZERO_BUCKETS },
      cost: 0,
      attributedCost: 0,
      unattributedCost: 0,
      byTier: { peak: 0, off: 0 },
      turns: 0,
      steps: 0,
      conversations: conversations.length,
      unpriced: false,
      unpricedTokens: 0
    };
    // 按平台再切一刀：四个指标卡要说清「这笔钱是哪个平台花的」。
    const platformAcc = new Map();
    for (const c of conversations) {
      totals.buckets = addBuckets(totals.buckets, c.buckets);
      totals.cost += c.cost;
      totals.attributedCost += c.attributedCost;
      totals.unattributedCost += c.unattributedCost;
      totals.byTier.peak += c.byTier.peak;
      totals.byTier.off += c.byTier.off;
      totals.turns += c.turns;
      totals.steps += c.steps;
      totals.unpriced ||= c.unpriced;
      totals.unpricedTokens += c.unpricedTokens;
      const pid = c.platform || '';
      let acc = platformAcc.get(pid);
      if (!acc) {
        acc = {
          platform: pid,
          valid: Boolean(c.valid),
          conversations: 0,
          buckets: { ...ZERO_BUCKETS },
          cost: 0,
          turns: 0,
          steps: 0,
          unpriced: false,
          unpricedTokens: 0
        };
        platformAcc.set(pid, acc);
      }
      acc.conversations += 1;
      acc.buckets = addBuckets(acc.buckets, c.buckets);
      acc.cost += c.cost;
      acc.turns += c.turns;
      acc.steps += c.steps;
      acc.unpriced ||= c.unpriced;
      acc.unpricedTokens += c.unpricedTokens;
    }
    // 与 totals 同一套派生口径：控制台拿到的就是能直接画的数，不再自己重算一遍。
    const byPlatform = [...platformAcc.values()].map((row) => {
      const inputTok = row.buckets.cacheMiss + row.buckets.cacheHit + row.buckets.cacheWrite;
      return {
        ...row,
        totalTokens: totalTokensOf(row.buckets),
        inputTokens: inputTok,
        cacheHitRate: inputTok > 0 ? row.buckets.cacheHit / inputTok : 0,
        avgCostPerTurn: row.turns > 0 ? row.cost / row.turns : 0
      };
    }).sort((a, b) => b.cost - a.cost || a.platform.localeCompare(b.platform));
    const totalTok = totalTokensOf(totals.buckets);
    const inputTok = totals.buckets.cacheMiss + totals.buckets.cacheHit + totals.buckets.cacheWrite;
    // 此刻的峰谷档位与货币口径：没有价目表时整块为 null，
    // 控制台据此说「这个 Agent 平台没申报价目」，而不是编一个 0 元。
    const peakNow = priceTable ? isPeakAt(now(), priceTable) : null;
    return {
      ok: true,
      generatedAt: now(),
      priceVersion: priceTable?.version ?? '',
      currency: priceTable?.currency ?? '',
      symbol: priceTable?.symbol ?? '',
      nowTier: priceTable ? {
        tier: peakNow ? 'peak' : 'off',
        tierLabel: peakNow ? '高峰时段' : '空闲时段',
        currency: priceTable.currency,
        symbol: priceTable.symbol,
        peakMultiplier: priceTable.peakMultiplier
      } : null,
      priceTable: priceTable ? {
        version: priceTable.version,
        currency: priceTable.currency,
        symbol: priceTable.symbol,
        unit: priceTable.unit,
        peakMultiplier: priceTable.peakMultiplier,
        peakWindows: priceTable.peakWindows,
        peakWeekdays: priceTable.peakWeekdays,
        holidayCount: (priceTable.holidays ?? []).length,
        models: Object.fromEntries(Object.entries(priceTable.models).map(([name, m]) => [name, { label: m.label, off: m.off }]))
      } : null,
      totals: {
        ...totals,
        totalTokens: totalTok,
        inputTokens: inputTok,
        cacheHitRate: inputTok > 0 ? totals.buckets.cacheHit / inputTok : 0,
        avgCostPerTurn: totals.turns > 0 ? totals.cost / totals.turns : 0,
        avgCostPerStep: totals.steps > 0 ? totals.cost / totals.steps : 0,
        byPlatform
      },
      conversations: conversations.slice(0, Math.max(1, Math.min(500, Number(limit) || 200))),
      // 账本里出现过的模型各自缺不缺价目：控制台用它提示「还差哪个模型」。
      models: coverage()
    };
  }

  /** 单会话明细：汇总 + 逐轮（新的在前）。 */
  function conversation(key, { turnLimit = 200 } = {}) {
    const priceTable = getPriceTable();
    if (typeof key !== 'string' || !key) return null;
    const sids = [];
    for (const sid of allSessionIds()) {
      if (keyOf(sid) === key) sids.push(sid);
    }
    if (!sids.length) return null;
    const index = buildIndex();
    const view = sessionView(key, sids, index);
    const rows = turnsOf(sids, index);
    return {
      ok: true,
      generatedAt: now(),
      currency: priceTable?.currency ?? '',
      symbol: priceTable?.symbol ?? '',
      ...keyMeta(key),
      ...view,
      turnLimit,
      // view.turns 是总轮数，但下面这个 turns 字段被明细数组占用（历史契约），
      // 所以总轮数改叫 turnTotal：控制台据此显示「共 N 轮 / 本次取回 M 条」。
      turnTotal: view.turns,
      turns: rows.slice(0, Math.max(1, Math.min(1000, Number(turnLimit) || 200)))
    };
  }

  /**
   * 按时间分桶的走势数据（控制台走势图用）。
   *
   * 三个刻意的设计：
   * 1. **单遍扫描**：控制台每 3 秒拉一次，不能是 O(会话×采样) 或多次遍历。
   * 2. **空桶补零**：没有调用的时段必须出现在图里（值为 0），否则"那段时间很安静"
   *    会被画成"那两个小时之间什么都没有"，图会撒谎。
   * 3. **桶的峰谷档位**：桶里只有一种档位就用它；混了就标 `mixed`；**空桶按该时刻
   *    实际属于高峰还是空闲来标** —— 这样即使某段时间完全没用量，图上也能看出
   *    "这段时间本来就是 2 倍价"。
   * 桶宽阶梯与选择规则在模块级（`BUCKET_LADDER_MS` / `pickBucketMs`），离线 fixture 复用同一份。
   */
  function series({ hours = 24, maxBuckets = 48, at } = {}) {
    const priceTable = getPriceTable();
    const endAt = Number.isFinite(Number(at)) ? Number(at) : now();
    const windowHours = Math.min(24 * 90, Math.max(1, Number(hours) || 24));
    const windowMs = windowHours * 60 * 60 * 1000;
    const bucketMs = pickBucketMs(windowMs, Math.max(6, Math.min(120, Number(maxBuckets) || 48)));
    // 桶边界对齐到 bucketMs 的整数倍，这样刷新之间桶不会"漂移"。
    const end = Math.floor(endAt / bucketMs) * bucketMs + bucketMs;
    const start = end - Math.ceil(windowMs / bucketMs) * bucketMs;
    const count = Math.round((end - start) / bucketMs);

    const rows = [];
    for (let i = 0; i < count; i += 1) {
      const t = start + i * bucketMs;
      rows.push({
        t,
        cost: 0,
        tokens: 0,
        cacheMiss: 0,
        cacheHit: 0,
        cacheWrite: 0,
        output: 0,
        turns: 0,
        steps: 0,
        tier: null,
        unpricedTokens: 0,
        keys: new Set(),
        // 按平台 / 按会话的桶内拆分：控制台的「分平台堆叠」与「点柱钻取」都靠它，
        // 否则前端要为了点一根柱子再打一次接口。
        byPlatform: {},
        byKey: new Map(),
        keyTurnSeen: new Set()
      });
    }
    const totals = { cost: 0, tokens: 0, turns: 0, steps: 0 };
    let unpriced = false;
    let countedSamples = 0;
    // 逐桶的「轮次」去重集合（键 = sessionId|turn）。
    // steps 数的是计费请求（同一回合的多个 step / 重试各算一条），turns 数的是真正的对话轮次；
    // 旧代码把去重集合的键写成 sampleKeyOf(sid, turn, step, retry) —— 那**正是 samples 的键**，
    // 遍历 samples 时每个键天然唯一，去重永不命中，于是 row.turns 恒等于 row.steps：
    // 图上标的「轮次」其实一直是「请求数」，且这层去重是纯粹的死代码。
    const turnSeen = new Set();
    const rowTurnSeen = rows.map(() => new Set());
    // 权威总额（含窗口之外）的三个组成部分，按 summary() 的同一口径在**同一次遍历**里累加：
    //   ① 被淘汰采样的累计（evicted）② 投影基线自身 ③ 仍然逐轮可拆、且没被基线覆盖的采样（seq > 基线 seq）。
    // 非 live 采样绝不能计入：基线已经包含了它的历史，再算一次就是重复计费，offChartCost 会凭空变大。
    let ledgerCost = 0;
    // 残差的两个可解释来源：投影基线自带的累计、已淘汰采样。剩下的才是「窗口之外的逐轮明细」。
    let baselineCost = 0;
    let evictedCost = 0;
    let ledgerBuckets = { ...ZERO_BUCKETS };
    for (const e of evicted.values()) {
      if (evictionCovered(e)) continue; // 已被投影基线覆盖：再加一次就是重复计费
      const amount = evictedAmount(e).cost;
      ledgerCost += amount;
      evictedCost += amount;
      ledgerBuckets = addBuckets(ledgerBuckets, e.buckets);
    }
    for (const base of baselines.values()) {
      // 与 sessionView() 同口径：基线没有逐时明细，按快照时刻（缺失时取当前）整体计价。
      const amount = chargeOf(priceUsage(base.buckets, { model: base.model, at: base.t || now(), table: priceTable })).amount;
      ledgerCost += amount;
      baselineCost += amount;
      ledgerBuckets = addBuckets(ledgerBuckets, base.buckets);
    }
    for (const s of samples.values()) {
      // 这条采样的计价只算一次：窗口内的桶与窗口外的"总额"共用同一个 charge。
      const charge = chargeOf(priceUsage(s.buckets, { model: s.model, at: s.t || endAt, table: priceTable }));
      const tokens = totalTokensOf(s.buckets);
      const base = baselines.get(s.sessionId);
      if (!base || s.seq > base.seq) {
        ledgerCost += charge.amount;
        ledgerBuckets = addBuckets(ledgerBuckets, s.buckets);
      }
      if (s.t < start || s.t >= end) continue;
      const idx = Math.min(count - 1, Math.max(0, Math.floor((s.t - start) / bucketMs)));
      const row = rows[idx];
      row.cost += charge.amount;
      row.tokens += tokens;
      if (charge.unpriced) row.unpricedTokens += tokens;
      row.cacheMiss += s.buckets.cacheMiss;
      row.cacheHit += s.buckets.cacheHit;
      row.cacheWrite += s.buckets.cacheWrite;
      row.output += s.buckets.output;
      row.steps += 1;
      if (charge.tier) row.tier = row.tier === null || row.tier === charge.tier ? charge.tier : 'mixed';
      const sampleKey = keyOf(s.sessionId) ?? s.key ?? '';
      const sampleMeta = keyMeta(sampleKey);
      row.keys.add(sampleKey || null);
      const pf = row.byPlatform[sampleMeta.platform]
        ?? (row.byPlatform[sampleMeta.platform] = { cost: 0, tokens: 0 });
      pf.cost += charge.amount;
      pf.tokens += tokens;
      const bk = row.byKey.get(sampleKey)
        ?? { key: sampleKey, platform: sampleMeta.platform, kind: sampleMeta.kind, id: sampleMeta.id, valid: sampleMeta.valid, cost: 0, tokens: 0, turns: 0 };
      bk.cost += charge.amount;
      bk.tokens += tokens;
      const turnId = `${s.sessionId}|${s.turn}`;
      if (!rowTurnSeen[idx].has(turnId)) {
        rowTurnSeen[idx].add(turnId);
        row.turns += 1;
      }
      const keyTurnId = `${sampleKey}|${s.turn}`;
      if (!row.keyTurnSeen.has(keyTurnId)) {
        row.keyTurnSeen.add(keyTurnId);
        bk.turns += 1;
      }
      row.byKey.set(sampleKey, bk);
      // 窗口级轮次：跨桶的同一回合只算一次（所以各桶 turns 之和 ≥ totals.turns）。
      if (!turnSeen.has(turnId)) {
        turnSeen.add(turnId);
        totals.turns += 1;
      }
      totals.cost += charge.amount;
      totals.tokens += tokens;
      totals.steps += 1;
      unpriced ||= charge.unpriced;
      countedSamples += 1;
    }
    for (const row of rows) {
      // 空桶也要有档位：用该时刻真实的峰谷归属，而不是留空。
      if (row.tier === null) row.tier = isPeakAt(row.t, priceTable) ? 'peak' : 'off';
      row.keys = [...row.keys].filter(Boolean);
      row.byKey = [...row.byKey.values()].sort((a, b) => b.cost - a.cost || b.tokens - a.tokens);
      delete row.keyTurnSeen;
    }

    let busiest = null;
    for (const row of rows) {
      if (row.cost <= 0) continue;
      if (!busiest || row.cost > busiest.cost) busiest = row;
    }
    // 时间轴之外的那部分（更早的回合 / 投影基线覆盖的历史）。
    //
    // 旧实现在这里调 summary({ limit: 1 }) 只为拿一个总额 —— 那是又一次 buildIndex()（全量采样、
    // 每条约一次 priceUsage、还建两层 Map）加逐会话聚合，把控制台每 3 秒轮询一次的最热端点成本
    // 直接翻倍，也违背了本函数头「单遍扫描」的约定。现在用上面同一次遍历累出的权威总额。
    const ledgerTokens = totalTokensOf(ledgerBuckets);
    return {
      ok: true,
      generatedAt: endAt,
      currency: priceTable?.currency ?? '',
      symbol: priceTable?.symbol ?? '',
      hours: windowHours,
      bucketMs,
      from: start,
      to: end,
      buckets: rows.map(({ keys, ...rest }) => ({ ...rest, keys })),
      totals,
      busiest: busiest ? { t: busiest.t, cost: busiest.cost, tokens: busiest.tokens } : null,
      unpriced,
      unpricedTokens: rows.reduce((sum, row) => sum + row.unpricedTokens, 0),
      countedSamples,
      // 时间轴之外的部分：图上画不出来，控制台会单独说明，避免"图上加起来 ≠ 总花费"引起误会。
      offChartCost: Math.max(0, ledgerCost - totals.cost),
      offChartTokens: Math.max(0, ledgerTokens - totals.tokens),
      // 权威总额（含窗口之外），控制台用它算「这一窗占累计的百分之几」。
      ledgerCost,
      ledgerTokens,
      // 残差的可解释拆分：图上画不出来的那部分，按权重摊到「投影基线自带的累计」与
      // 「已淘汰采样」上。不直接把 baselineCost 原样返回：桶里也累计了被基线覆盖的采样，
      // 两者可能重叠，直接相加会出现「基线 + 窗口 > 总花费」的自相矛盾。
      residual: (() => {
        const gap = Math.max(0, ledgerCost - totals.cost);
        const weight = baselineCost + evictedCost;
        if (weight <= 0) return { baseline: 0, evicted: 0, outOfWindow: gap };
        const baseline = gap * (baselineCost / weight);
        return { baseline, evicted: gap - baseline, outOfWindow: 0 };
      })()
    };
  }

  /** 最近采样流水（实时观察用，按时间倒序）。 */
  function recent(limit = 50) {
    const priceTable = getPriceTable();
    const n = Math.max(1, Math.min(500, Number(limit) || 50));
    const all = [...samples.values()].sort((a, b) => b.t - a.t);
    const out = [];
    for (const s of all.slice(0, n)) {
      const charge = chargeOf(priceUsage(s.buckets, { model: s.model, at: s.t || now(), table: priceTable }));
      const key = keyOf(s.sessionId) ?? s.key ?? null;
      out.push({
        time: s.t,
        key,
        ...keyMeta(key),
        sessionId: s.sessionId,
        turn: s.turn,
        ...(s.usageRef ? {usageRef:s.usageRef} : {}),
        step: s.step,
        retry: s.retry,
        model: s.model ?? null,
        tokens: totalTokensOf(s.buckets),
        ...s.buckets,
        cost: charge.unpriced ? null : charge.amount,
        tier: charge.tier,
        unpriced: charge.unpriced
      });
    }
    return out;
  }

  function stats() {
    const priceTable = getPriceTable();
    return {
      file,
      journalLines,
      maxLines,
      droppedLines,
      sessions: new Set([...baselines.keys(), ...sessionSeen.keys()]).size,
      baselines: baselines.size,
      samples: samples.size,
      lastIngestAt,
      lastCompactedAt,
      priceVersion: priceTable?.version ?? ''
    };
  }

  /** 清空账本（控制台手动重置）。 */
  function reset() {
    baselines.clear();
    samples.clear();
    sessionKeys.clear();
    sessionSeen.clear();
    // 被淘汰采样汇总是「权威累计」的一部分：漏清它，控制台点完重置仍会报出旧花费，
    // 用户以为没清掉。更隐蔽的是 evictedDirty 若保持 true，下一次 maybeCompact() 会走
    // compact()，把内存里这份 **已经被删掉** 的 evicted 重新序列化回磁盘 ——
    // 「删除」的总额在下一个采样到来时原地复活，而且文件被写坏成"重置前的量"。
    evicted.clear();
    evictedDirty = false;
    droppedLines = 0;
    lastCompactedAt = 0;
    journalLines = 0;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '', { encoding: 'utf8', mode: 0o600 });
    } catch (error) {
      log('token 账本：重置失败', error?.message ?? error);
    }
    lastIngestAt = 0;
  }

  load();

  return {
    ingestSample,
    ingestTaskSample,
    ingestBaseline,
    summary,
    conversation,
    series,
    recent,
    stats,
    coverage,
    reset,
    compact,
    hasSession: (sid) => baselines.has(sid) || sessionSeen.has(sid),
    file
  };
}
