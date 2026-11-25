// 调度内核（src/scheduling/）的回归：合批、预算、收尾判据、策略解析、溢出交代。
//
// 前四组是纯函数（无 IO、无时钟依赖），第五组走夹具验证桥接侧的接线：
// 「合批窗口真的排上了定时器」「direct 打空真的照常投递」「积压真的会触达」「溢出真的被交代」。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { batchDelayMs, tighterTier } from '../src/scheduling/batching.mjs';
import { PACING_TIERS, createPacingState, normalizePacingState, pacingSnapshot, refundToken, takeToken } from '../src/scheduling/pacing.mjs';
import { classifyPendingWake, clearAcknowledgedOverflow, noteOverflow } from '../src/scheduling/cursor.mjs';
import { batchLimits, resolveSchedulingPolicy, tierOf } from '../src/scheduling/policy.mjs';
import { bridgeHarness } from './audit-bridge-harness.mjs';

// 调度默认值的唯一真源在 src/scheduling/policy.mjs 的 DEFAULT_POLICY（内核内置，未导出）；
// 这里抄一份同值字面量做断言基准 —— 行为档案层已删除，groupDefaults() 不再存在。
const WAKE_DEFAULTS = {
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
};

let failures = 0;
async function test(name, run) {
  try { await run(); console.log('PASS', name); }
  catch (error) { failures++; console.error('FAIL', name, '—', error?.stack ?? error); }
}

// ── 1. 合批：等多久 ─────────────────────────────────────────────────────────
await test('合批：关闭动态合批时等价于「等满窗口剩余时间」', () => {
  // 首条：等满 maxWait
  assert.equal(batchDelayMs({ now: 1000, firstAt: 1000, prevAt: 0, quietMs: 1200, maxWaitMs: 3000, adaptive: false }), 3000);
  // 窗口已过 2 秒：只剩 1 秒
  assert.equal(batchDelayMs({ now: 3000, firstAt: 1000, prevAt: 0, quietMs: 1200, maxWaitMs: 3000, adaptive: false }), 1000);
  // 窗口已过完：立刻发
  assert.equal(batchDelayMs({ now: 5000, firstAt: 1000, prevAt: 0, quietMs: 1200, maxWaitMs: 3000, adaptive: false }), 0);
});

await test('合批：quiet 从最后一条入站算起，maxWait 从批首算起，谁先到听谁的', () => {
  // 刚收到 100ms：安静剩下的时间才等
  assert.equal(batchDelayMs({ now: 1100, firstAt: 1000, prevAt: 1000, quietMs: 1200, maxWaitMs: 3000, adaptive: true }), 1100);
  // 已经安静 1.5 秒（超过 quiet）：不必再等
  assert.equal(batchDelayMs({ now: 2500, firstAt: 1000, prevAt: 1000, quietMs: 1200, maxWaitMs: 3000, adaptive: true }), 0);
  // 追加重置：新消息把 quiet 重新计时（安静剩 1900ms 才动）
  assert.equal(batchDelayMs({ now: 1900, firstAt: 1000, prevAt: 1800, quietMs: 2000, maxWaitMs: 3000, adaptive: true }), 1900);
  // 但绝不能突破批首的 maxWait：批首已经过去 1.9 秒，只剩 1.1 秒可用
  assert.equal(batchDelayMs({ now: 2900, firstAt: 1000, prevAt: 2800, quietMs: 2000, maxWaitMs: 3000, adaptive: true }), 1100);
  // 没有上一条（首条）→ 从批首算，等满 quiet
  assert.equal(batchDelayMs({ now: 1000, firstAt: 1000, prevAt: 0, quietMs: 1200, maxWaitMs: 3000, adaptive: true }), 1200);
  // maxWait 为 0 表示不等待
  assert.equal(batchDelayMs({ now: 1000, firstAt: 1000, prevAt: 0, quietMs: 1200, maxWaitMs: 0, adaptive: true }), 0);
});

await test('合批：合并窗口里出现更急的一档时整体升为 direct', () => {
  assert.equal(tighterTier('ambient', 'direct'), 'direct');
  assert.equal(tighterTier('direct', 'ambient'), 'direct');
  assert.equal(tighterTier('ambient', 'ambient'), 'ambient');
  assert.equal(tighterTier(undefined, 'ambient'), 'ambient');
});

// ── 2. 预算：两档令牌桶 ─────────────────────────────────────────────────────
const PACING = { direct: { capacity: 3, refillMs: 20000 }, ambient: { capacity: 6, refillMs: 300000 } };

await test('预算：连发三次后 direct 桶打空，不再放行', () => {
  let state = createPacingState(PACING, 0);
  for (let i = 0; i < 3; i += 1) {
    const took = takeToken(state, 'direct', PACING, 0);
    assert.equal(took.allowed, true, `第 ${i + 1} 次应放行`);
    state = took.state;
  }
  const blocked = takeToken(state, 'direct', PACING, 0);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.waitMs, 20000, '还差一整个回填间隔');
  assert.equal(blocked.tokens, 0);
});

await test('预算：回填按经过时间连续计息，差一点就满也会恢复', () => {
  const t0 = 1_700_000_000_000;
  let state = createPacingState(PACING, t0);
  state = takeToken(state, 'direct', PACING, t0).state;
  state = takeToken(state, 'direct', PACING, t0).state;
  state = takeToken(state, 'direct', PACING, t0).state; // 空
  const half = takeToken(state, 'direct', PACING, t0 + 10000);
  assert.equal(half.allowed, false);
  assert.equal(half.tokens, 0.5, '半个回填间隔回填半个 token');
  assert.equal(half.waitMs, 10000);
  const full = takeToken(half.state, 'direct', PACING, t0 + 20000);
  assert.equal(full.allowed, true, '满一个回填间隔后必须能再取一个');
});

await test('预算：两档物理隔离，ambient 打空不影响 direct', () => {
  let state = createPacingState(PACING, 0);
  for (let i = 0; i < 6; i += 1) state = takeToken(state, 'ambient', PACING, 0).state;
  assert.equal(takeToken(state, 'ambient', PACING, 0).allowed, false);
  assert.equal(takeToken(state, 'direct', PACING, 0).allowed, true);
});

await test('预算：容量 <= 0 视为不限额（配置写坏不能把会话锁死）', () => {
  const unlimited = { direct: { capacity: 0, refillMs: 20000 }, ambient: { capacity: 0, refillMs: 0 } };
  const state = createPacingState(unlimited, 0);
  for (let i = 0; i < 10; i += 1) assert.equal(takeToken(state, 'direct', unlimited, 0).allowed, true);
});

await test('预算：投递失败退回 token，不白扣额度', () => {
  let state = createPacingState(PACING, 0);
  state = takeToken(state, 'direct', PACING, 0).state;
  assert.equal(state.direct.tokens, 2);
  state = refundToken(state, 'direct', PACING, 0);
  assert.equal(state.direct.tokens, 3);
  // 满桶再退不越界
  assert.equal(refundToken(state, 'direct', PACING, 0).direct.tokens, 3);
});

await test('预算：落盘状态归一补齐缺档、夹紧越界、时间戳异常按此刻', () => {
  const t0 = 1_700_000_000_000;
  const restored = normalizePacingState({ direct: { tokens: 99, at: 0 } }, PACING, t0);
  assert.deepEqual(PACING_TIERS, ['direct', 'ambient']);
  assert.equal(restored.direct.tokens, 3, '越界夹到容量');
  assert.equal(restored.direct.at, t0, '时间戳缺失按此刻');
  assert.equal(restored.ambient.tokens, 6, '缺档补满');
  const snapshot = pacingSnapshot({ direct: { tokens: 1, at: t0 } }, PACING, t0 + 20000);
  assert.equal(snapshot.direct.tokens, 2, '读侧视图算上回填');
  assert.equal(snapshot.direct.capacity, 3);
});

// ── 3. 收尾判据：显式回执 → 未读还在 → 已被挤出 ────────────────────────────
await test('收尾判据：显式回执优先于「未读里还有」', () => {
  const item = { reason: 'atMention', seq: 2 };
  const unread = [{ seq: 1 }, { seq: 2 }];
  assert.equal(classifyPendingWake({ item, unread, lastReadThroughSeq: 2, overflow: null }), 'explicitAck');
  assert.equal(classifyPendingWake({ item, unread, lastReadThroughSeq: 0, overflow: null }), 'unreadStill');
  assert.equal(
    classifyPendingWake({ item, unread: [], lastReadThroughSeq: 0, overflow: { count: 3, fromSeq: 1, toSeq: 5 } }),
    'overflowed',
  );
  // seq 不在溢出范围内：仍然算未读还在（不猜）
  assert.equal(
    classifyPendingWake({ item: { reason: 'atMention', seq: 9 }, unread: [], lastReadThroughSeq: 0, overflow: { count: 3, fromSeq: 1, toSeq: 5 } }),
    'unreadStill',
  );
});

await test('溢出：多次裁剪合并成一个区间，读水位越过末条就销账', () => {
  const first = noteOverflow(null, [{ seq: 1 }, { seq: 2 }], 10);
  assert.deepEqual([first.count, first.fromSeq, first.toSeq], [2, 1, 2]);
  const second = noteOverflow(first, [{ seq: 3 }], 20);
  assert.deepEqual([second.count, second.fromSeq, second.toSeq], [3, 1, 3], '同一次唤醒内继续合并');
  assert.equal(clearAcknowledgedOverflow(second, 2), second, '没读到头不清');
  assert.equal(clearAcknowledgedOverflow(second, 3), null, '读水位覆盖到末条即销账');
});

// ── 4. 策略解析：默认值、覆盖、档位归属 ─────────────────────────────────────
await test('策略：空配置落到引擎默认值，覆盖值只改自己', () => {
  const fallback = resolveSchedulingPolicy({}, WAKE_DEFAULTS);
  assert.equal(fallback.adaptiveDebounce, WAKE_DEFAULTS.adaptiveDebounce);
  assert.deepEqual(fallback.batching.direct, {
    quietMs: WAKE_DEFAULTS.directQuietMs,
    maxWaitMs: WAKE_DEFAULTS.directMaxWaitMs,
  });
  assert.equal(fallback.pacing.ambient.capacity, WAKE_DEFAULTS.ambientBudgetCapacity);
  const tuned = resolveSchedulingPolicy({ directMaxWaitMs: 500, ambientQuietMs: 'bad', ambientBudgetCapacity: -1 }, WAKE_DEFAULTS);
  assert.equal(tuned.batching.direct.maxWaitMs, 500);
  assert.equal(tuned.batching.ambient.quietMs, WAKE_DEFAULTS.ambientQuietMs, '非法值回落默认');
  assert.equal(tuned.pacing.ambient.capacity, WAKE_DEFAULTS.ambientBudgetCapacity, '越界值回落默认');
});

await test('策略：档位归属 —— 点名走 direct，时钟不耗预算，其余 ambient', () => {
  assert.equal(tierOf('atMention'), 'direct');
  assert.equal(tierOf('private'), 'direct');
  assert.equal(tierOf('ownerRelay'), 'direct');
  assert.equal(tierOf('speaker:张三'), 'direct');
  assert.equal(tierOf('timeout'), 'clock');
  assert.equal(tierOf('followup'), 'clock');
  assert.equal(tierOf('bootstrap'), 'clock');
  assert.equal(tierOf('scheduled'), 'clock');
  assert.equal(tierOf('question'), 'ambient');
  assert.equal(tierOf('keyword:小鲸鱼'), 'ambient');
  assert.equal(tierOf('backlog'), 'ambient');
  assert.equal(tierOf('memberJoin'), 'ambient', '没登记的定时器类也不许抢 direct 额度');
  assert.equal(tierOf(''), 'ambient');
});

await test('策略：clock 与 ambient 共用同一套合批窗口', () => {
  const policy = resolveSchedulingPolicy({ ambientQuietMs: 1000, ambientMaxWaitMs: 2000, directQuietMs: 10, directMaxWaitMs: 20 });
  assert.deepEqual(batchLimits(policy, 'clock'), batchLimits(policy, 'ambient'));
  assert.deepEqual(batchLimits(policy, 'direct'), { quietMs: 10, maxWaitMs: 20 });
});

// ── 5. 桥接侧接线 ──────────────────────────────────────────────────────────
// 触发面现在只由平台行为段的 wake 组决定（四组字段 + prompt），会话级 wakeConfig 与行为档案层
// 都已删除；合批/预算/积压这些「调度策略」参数仍来自 cfg.socialV2.wake（不进行为 schema）。
const QUIET = {
  wake: {
    at: true,
    name: false,
    question: false,
    poke: false,
    probability: 0,
    keyword: [],
    speakerIds: [],
    anyMessage: false,
    backlog: true,
    idle: false,
    silenceEnded: false,
  },
};
const QUIET_CONFIG = {
  socialV2: {
    wake: {
      adaptiveDebounce: false,
      ambientMaxWaitMs: 1000,
      backlogEnabled: true,
      backlogWakeAfter: 3,
      backlogQuietMs: 0,
    },
  },
};
const groupEvent = (messageId, text) => ({
  self_id: 999, user_id: 123, group_id: 456, message_id: messageId,
  message: [{ type: 'text', data: { text } }], raw_message: text,
  sender: { nickname: '测试群友', card: '测试群友' },
});

await test('接线：无人点名的消息不进唤醒，积压到阈值才补一次', async () => {
  const h = await bridgeHarness({ behavior: QUIET, config: QUIET_CONFIG });
  try {
    h.setMode('reserved2');
    const st = h.getSocialV2State('qq:group:456');
    st.bootstrapSent = true; // 跳过首次引导，只看积压
    await h.handleIncoming('group', '456', groupEvent(7001, '今天天气不错'), h.cfg);
    assert.equal(st.pendingWakeTimer, null, '第 1 条不触发');
    await h.handleIncoming('group', '456', groupEvent(7002, '确实'), h.cfg);
    assert.equal(st.pendingWakeTimer, null, '第 2 条不触发');
    assert.equal(st.backlogSinceWake, 2);
    await h.handleIncoming('group', '456', groupEvent(7003, '嗯嗯'), h.cfg);
    assert.equal(st.pendingWakeReason, 'backlog', '第 3 条到达阈值，补一次积压唤醒');
    assert.ok(st.pendingWakeTimer, '走合批窗口，不插队');
    clearTimeout(st.pendingWakeTimer);
    st.pendingWakeTimer = null;
  } finally { await h.close(); }
});

await test('接线：已有合批定时器时再来一条，仍然要等窗口，不能立刻兑现', async () => {
  const h = await bridgeHarness({ behavior: QUIET, config: QUIET_CONFIG });
  try {
    h.setMode('reserved2');
    const st = h.getSocialV2State('qq:group:456');
    st.bootstrapSent = true;
    const atEvent = (messageId, text) => ({
      self_id: 999, user_id: 123, group_id: 456, message_id: messageId,
      message: [{ type: 'at', data: { qq: '999' } }, { type: 'text', data: { text } }],
      raw_message: `[CQ:at,qq=999] ${text}`,
      sender: { nickname: '测试群友', card: '测试群友' },
    });
    await h.handleIncoming('group', '456', atEvent(7201, '在吗'), h.cfg);
    assert.equal(st.pendingWakeReason, 'atMention');
    const first = st.pendingWakeTimer;
    assert.ok(first, '第一条被排进合批窗口');
    await h.handleIncoming('group', '456', atEvent(7202, '看下这个'), h.cfg);
    // 关键：第二条不能因为「已经排了定时器」就判成「会话在忙」而立刻兑现。
    assert.ok(st.pendingWakeTimer, '第二条仍然在等窗口');
    assert.equal(h.calls.prompts.length, 0, '窗口没到就投递 = 合批失效');
    clearTimeout(st.pendingWakeTimer);
    st.pendingWakeTimer = null;
    st.pendingWakeBatch = null;
    st.pendingWakeReason = null;
  } finally { await h.close(); }
});

await test('接线：回合在跑时有人找它，消息直接注进这一轮，不必等回合结束', async () => {
  const h = await bridgeHarness({ behavior: QUIET, config: QUIET_CONFIG });
  try {
    h.setMode('reserved2');
    const st = h.getSocialV2State('qq:group:456');
    st.bootstrapSent = true;
    await h.handleIncoming('group', '456', groupEvent(7201, '在吗，帮我看个东西'), h.cfg);
    clearTimeout(st.pendingWakeTimer);
    st.pendingWakeTimer = null;
    st.pendingWakeBatch = null;
    st.pendingWakeReason = null;
    // 先正常投递一次：建会话、开出在途回合（harness 不会回 turn/end，回合就一直开着）
    await h.sendWakePromptV2('qq:group:456', 'atMention');
    const before = h.calls.prompts.length;
    // 回合在跑 = 会话被占住（生产里由 pendingWakeKeys 表示）
    h.pendingWakeKeys.add('qq:group:456');
    h.scheduleWakeV2('qq:group:456', 'atMention');
    await new Promise((resolve) => setTimeout(resolve, 60));

    const fresh = h.calls.prompts.slice(before);
    const injected = fresh.filter((params) => JSON.stringify(params).includes('回合进行中'));
    assert.equal(injected.length, 1, '回合在跑时 @ 它，应该把消息注进当前回合');
    assert.ok(JSON.stringify(injected[0]).includes('在吗，帮我看个东西'), '注入内容要带上那条消息');
    const rows = fs.readFileSync(path.join(h.temp, 'state', 'scheduling.jsonl'), 'utf8')
      .split('\n').filter(Boolean).map((line) => JSON.parse(line));
    assert.equal(rows.filter((row) => row.kind === 'inject' && row.ok === true).length, 1, '注入成功要留一行台账');
    assert.equal(rows.filter((row) => row.kind === 'queue').length, 1, '排队原因仍要保留兜底，注入只是提前看见');
  } finally { await h.close(); }
});

await test('接线：积压唤醒计数在投递后归零', async () => {
  const h = await bridgeHarness({ behavior: QUIET, config: QUIET_CONFIG });
  try {
    h.setMode('reserved2');
    const st = h.getSocialV2State('qq:group:456');
    st.bootstrapSent = true;
    for (const [id, text] of [[7101, '一'], [7102, '二'], [7103, '三']]) {
      await h.handleIncoming('group', '456', groupEvent(id, text), h.cfg);
    }
    assert.equal(st.backlogSinceWake, 3);
    // 合批窗口开着时投递会被暂存（窗口本身就是「忙」的来源），先让它落地。
    clearTimeout(st.pendingWakeTimer);
    st.pendingWakeTimer = null;
    st.pendingWakeBatch = null;
    st.pendingWakeReason = null;
    await h.sendWakePromptV2('qq:group:456', 'backlog');
    assert.equal(h.calls.prompts.length, 1, '积压唤醒必须真的投递');
    assert.equal(st.backlogSinceWake, 0, '投递后重新计时');
  } finally { await h.close(); }
});

await test('接线：被挤出缓冲的消息在提示词里交代条数与 seq', async () => {
  const h = await bridgeHarness({ behavior: QUIET, config: QUIET_CONFIG });
  try {
    h.setMode('reserved2');
    const st = h.getSocialV2State('qq:group:456');
    st.bootstrapSent = true;
    st.wakeOverflow = { count: 5, fromSeq: 11, toSeq: 15, at: Date.now() };
    await h.sendWakePromptV2('qq:group:456', 'question');
    assert.equal(h.calls.prompts.length, 1);
    const text = h.calls.prompts[0].content.map((c) => String(c?.text ?? '')).join('\n');
    assert.match(text, /调度说明/);
    assert.match(text, /5 条消息/);
    assert.match(text, /11~15/);
  } finally { await h.close(); }
});

await test('接线：挤出缓冲的消息折成摘要进快照，模型至少知道说了什么', async () => {
  const h = await bridgeHarness({ behavior: QUIET, config: QUIET_CONFIG });
  try {
    h.setMode('reserved2');
    const key = 'qq:group:456';
    const st = h.getSocialV2State(key);
    st.bootstrapSent = true;
    // 事件流里这几条仍在：摘要就从这里取开头一行，不需要重新读未读缓冲。
    const day = new Date().toISOString().slice(0, 10);
    const dir = path.join(h.temp, 'state', 'inbox', 'qq', 'group', '456');
    fs.mkdirSync(dir, { recursive: true });
    const events = [11, 12].map((seq) => JSON.stringify({
      seq,
      at: Date.now(),
      kind: 'message',
      actor: { id: '9', name: '群友甲' },
      body: [{ type: 'text', text: `第 ${seq} 条：周末聚会定在几点？` }],
      mentions: [],
    }));
    fs.writeFileSync(path.join(dir, `events-${day}.jsonl`), `${events.join('\n')}\n`, 'utf8');
    st.wakeOverflow = { count: 5, fromSeq: 11, toSeq: 15, at: Date.now() };
    await h.sendWakePromptV2(key, 'question');
    assert.equal(h.calls.prompts.length, 1);
    const text = h.calls.prompts[0].content.map((c) => String(c?.text ?? '')).join('\n');
    assert.match(text, /已折叠/, '被挤出的消息要有摘要，不能只报条数');
    assert.match(text, /第 11 条：周末聚会定在几点/, '摘要要带正文开头');
    assert.match(text, /其余 3 条在本机事件流里已无留底/, '事件流里没有的条数要如实交代');
  } finally { await h.close(); }
});

await test('接线：环境唤醒给最近几条全文，更早的只给一行；直接唤醒全给', async () => {
  // 每条都超过 60 字：摘要会截掉尾巴上的标记，全文会留着。
  const body = (i) => `第${i}条开头。${'细节'.repeat(30)}标记${i}尾巴。`;
  const seed = (st) => {
    for (let i = 1; i <= 8; i += 1) {
      st.unread.push({ seq: 100 + i, time: Date.now() + i, userId: '9', sender: '群友甲', text: body(i), kind: 'message' });
    }
  };
  const ambientH = await bridgeHarness({ behavior: QUIET, config: QUIET_CONFIG });
  try {
    ambientH.setMode('reserved2');
    const st = ambientH.getSocialV2State('qq:group:456');
    st.bootstrapSent = true;
    seed(st);
    await ambientH.sendWakePromptV2('qq:group:456', 'backlog');
    const ambient = ambientH.calls.prompts[0].content.map((c) => String(c?.text ?? '')).join('\n');
    assert.match(ambient, /较早的消息只给开头一行/, '有摘要行时必须说明');
    assert.ok(!ambient.includes('标记1尾巴'), '最早那条只该给开头一行');
    assert.ok(ambient.includes('标记8尾巴'), '最后一条必须给全文，否则等于没听见');
  } finally { await ambientH.close(); }
  const directH = await bridgeHarness({ behavior: QUIET, config: QUIET_CONFIG });
  try {
    directH.setMode('reserved2');
    const st = directH.getSocialV2State('qq:group:456');
    st.bootstrapSent = true;
    seed(st);
    await directH.sendWakePromptV2('qq:group:456', 'atMention');
    const direct = directH.calls.prompts[0].content.map((c) => String(c?.text ?? '')).join('\n');
    assert.ok(direct.includes('标记1尾巴'), '有人直接找你时，窗口内全部给全文');
    assert.ok(!direct.includes('较早的消息只给开头一行'), '全是全文时不该有摘要提示');
  } finally { await directH.close(); }
});

await test('接线：被丢掉的唤醒必须在台账里留一行，不能只写日志', async () => {
  const h = await bridgeHarness({ behavior: QUIET, config: QUIET_CONFIG });
  try {
    h.setMode('reserved2');
    h.socialV2.paused = true;
    h.scheduleWakeV2('qq:group:456', 'atMention');
    h.socialV2.paused = false;
    const rows = fs.readFileSync(path.join(h.temp, 'state', 'scheduling.jsonl'), 'utf8')
      .split('\n').filter(Boolean).map((line) => JSON.parse(line));
    const dropped = rows.filter((row) => row.kind === 'drop');
    assert.equal(dropped.length, 1, '暂停期间那次唤醒要留下一条 drop 行');
    assert.equal(dropped[0].because, 'paused');
    assert.equal(dropped[0].key, 'qq:group:456');
    assert.equal(dropped[0].reason, 'atMention', '原因要原样记下来，方便回答「那条 @ 去哪了」');
  } finally { await h.close(); }

  const busyH = await bridgeHarness({ behavior: QUIET, config: QUIET_CONFIG });
  try {
    busyH.setMode('reserved2');
    busyH.getSocialV2State('qq:group:456');
    busyH.pendingWakeKeys.add('qq:group:456');
    busyH.scheduleWakeV2('qq:group:456', 'atMention');
    const rows = fs.readFileSync(path.join(busyH.temp, 'state', 'scheduling.jsonl'), 'utf8')
      .split('\n').filter(Boolean).map((line) => JSON.parse(line));
    const queued = rows.filter((row) => row.kind === 'queue');
    assert.equal(queued.length, 1, '回合在跑时要留下一条 queue 行');
    assert.equal(queued[0].because, 'busy');
  } finally { await busyH.close(); }
});

await test('接线：积压唤醒来由写进提示词，并允许不接话', async () => {  const h = await bridgeHarness({ behavior: QUIET, config: QUIET_CONFIG });
  try {
    h.setMode('reserved2');
    const st = h.getSocialV2State('qq:group:456');
    st.bootstrapSent = true;
    await h.sendWakePromptV2('qq:group:456', 'backlog');
    assert.equal(h.calls.prompts.length, 1);
    const text = h.calls.prompts[0].content.map((c) => String(c?.text ?? '')).join('\n');
    assert.match(text, /唤醒原因：ambient/, '积压唤醒按语义层报「环境」而不是内部原因名');
    // 积压是环境事实、不是有人点名：不能出现「有人直接找你」那种逼着接话的提示。
    assert.ok(!text.includes('有人直接找你'), '积压唤醒不逼着接话');
  } finally { await h.close(); }
});

await test('接线：合批窗口里升级唤醒原因时按 direct 重算等待', async () => {
  const h = await bridgeHarness({ behavior: QUIET, config: QUIET_CONFIG });
  try {
    h.setMode('reserved2');
    const st = h.getSocialV2State('qq:group:456');
    st.bootstrapSent = true;
    for (const [id, text] of [[7201, '闲聊一句'], [7202, '又一句'], [7203, '再来一句']]) {
      await h.handleIncoming('group', '456', groupEvent(id, text), h.cfg);
    }
    assert.equal(st.pendingWakeReason, 'backlog');
    assert.equal(st.pendingWakeBatch?.tier, 'ambient');
    // 窗口内有人点名：原因升级、档位变 direct。
    // 点名触发面现在由平台行为段 wake.at 决定（QUIET 里为 true），会话级 wakeConfig 已删除。
    const atEvent = {
      ...groupEvent(7204, '你好'),
      message: [{ type: 'at', data: { qq: '999' } }, { type: 'text', data: { text: '你好' } }],
    };
    await h.handleIncoming('group', '456', atEvent, h.cfg);
    assert.equal(st.pendingWakeReason, 'atMention', '原因升级到更高优先级');
    assert.equal(st.pendingWakeBatch?.tier, 'direct', '档位随原因收紧');
    clearTimeout(st.pendingWakeTimer);
    st.pendingWakeTimer = null;
  } finally { await h.close(); }
});

await test('接线：唤醒先等在途入站记账，不从一个还在解析引用的消息身上跨过去', async () => {
  const h = await bridgeHarness({ behavior: QUIET, config: QUIET_CONFIG, fetchDelay: { get_msg: 400 } });
  try {
    h.setMode('reserved2');
    const st = h.getSocialV2State('qq:group:456');
    st.bootstrapSent = true;
    // 带引用段：入站要等网关回 get_msg（这里人为拖 400ms）才能把消息记进未读，
    // 那就是真实的「已收到、还没入账」窗口。
    const quoted = {
      ...groupEvent(7301, '你看这个'),
      message: [{ type: 'reply', data: { id: '5555' } }, { type: 'text', data: { text: '你看这个' } }],
    };
    const ingest = h.handleIncoming('group', '456', quoted, h.cfg);
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(st.unread.length, 0, '引用还没解析完，这条消息还没入账');
    const wake = h.sendWakePromptV2('qq:group:456', 'question');
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(h.calls.prompts.length, 0, '有在途入站时唤醒要等它落地，不能先投出去');
    await ingest;
    await wake;
    assert.equal(h.calls.prompts.length, 1, '入站落地后照常投递');
    assert.equal(st.unread.length, 1, '这一枪必须带上那条消息');
  } finally { await h.close(); }
});

if (failures) {
  console.error(`\n${failures} 条调度回归失败`);
  process.exit(1);
}
console.log('\n调度回归全部通过');
