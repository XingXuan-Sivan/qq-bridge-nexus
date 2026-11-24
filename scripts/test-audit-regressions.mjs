// 全项目体检后的「已确认缺陷」回归：每条都钉住一个真实故障形态，
// 防止以后有人在不知情的情况下改回去。
//
// 覆盖（对应体检报告里的编号）：
//   R2  分条发送失败时 st/now 越界（ReferenceError）→ 额度不回滚 / 报错不可读
//   R3  唤醒限频命中时不得直接丢弃（timeout 会留下无定时器的静默态）
//   R4  繁忙期间暂存的 timeout/replyCheck 不得因「未读被标读」被丢弃
//   R5  turn/end 没有对应 turn/start 时不得留下永久 collector（会话永久繁忙）
//   R7  能力档 id 必须先校验再拼路径（id 会落成文件名，不能带 `../` 进 path.join）
//   R8  wake-config 的 triggers 只允许已知字段（防状态文件/提示词被垃圾键撑大）
//   R9  memory-update 不得凭空建条目、不得写穿原型链
//   R10 回合收尾按归一化 key 记账（qq:group:0456 与 qq:group:456 是同一个回合）
//   R11 mdToPlain：`*` 列表/乘法不被当成斜体；超长畸形输入不再 O(n²)
//   R12 黑话提取的候选扫描次数有上限（大量 `[` 不得卡住事件循环）
//   R13 表情备注截断不切开代理对
//   R14 token 账本：被淘汰采样被新基线覆盖后不得重复计费
//   R15 /api/send/* 失败路径的 st/now 越界（与 R2 同型，残留在这条旧发送工具真正走的端点）
//   R16 reserved2 消息落库不得丢 kind/stickerId/summary/subType（表情 CDN 兜底与标签全靠它）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import { mdToPlain } from '../src/md-to-plain.js';
import { extractJsonArray } from '../src/slang-learner.js';
import { sanitizeStickerText } from '../src/sticker-lib.js';
import { createTokenLedger } from '../src/token-ledger.js';
import { DSH_PRICE_TABLE } from './dsh-price-fixture.mjs';

const CONSOLE = { 'x-console-token': 'fixture-console-token' };
let failures = 0;

async function test(name, run) {
  try { await run(); console.log('PASS', name); }
  catch (error) { failures++; console.error('FAIL', name, '—', error?.stack ?? error); }
}

function call(port, pathname, { method = 'GET', headers = {}, body, token } = {}) {
  const h = { 'content-type': 'application/json', ...CONSOLE, ...headers };
  if (token) h['x-agent-token'] = token;
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, path: pathname, method, headers: h }, (response) => {
      let data = '';
      response.on('data', (chunk) => { data += chunk; });
      response.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch {}
        resolve({ status: response.statusCode, json, body: data });
      });
    });
    request.on('error', reject);
    request.setTimeout(15000, () => request.destroy(new Error('request hung')));
    request.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

async function withServer(h, run) {
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  try { await run(server.address().port); }
  finally { await new Promise((resolve) => server.close(resolve)); }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ── R2. 发送失败：先回句柄，失败落台账，预占额度要回滚 ─────────────────────
await test('R2 say 失败不阻塞回合：先回句柄，失败进台账并回滚发送额度', async () => {
  const h = await bridgeHarness({
    globals: {
      fetch: async () => ({ ok: false, status: 500, json: async () => ({ status: 'failed', retcode: 100, wording: 'gateway down' }) })
    }
  });
  try {
    h.setMode('reserved2');
    // 发送工具只对 Agent 会话开放；统一会话模型下判据是 agentPresetOf(key)==='agent-default'
    // （旧模型里靠 behavior:'none' 的等价物，见 src/bridge.js:4245 isAgentSession → :4240 passthroughOf）。
    h.state.profiles['qq:group:456'].agentPreset = 'agent-default';
    // 写接口仍由 sendAllowed 把关（src/session/admission.mjs checkSend）：先签一张本轮许可，
    // 旧模型里靠「二代仿真模式」自动放行的那一层已经随模式概念删除。
    assert.equal(h.openTurn('qq:group:456', { operator: true }).ok, true, '先签一张本轮许可');
    const st = h.getSocialV2State('qq:group:456');
    const before = st.sendTimes.length;
    let handle = '';
    await withServer(h, async (port) => {
      const res = await call(port, '/api/outbox/say', {
        method: 'POST', token: st.agentToken, body: { key: 'qq:group:456', messages: ['a', 'b'] }
      });
      assert.equal(res.status, 200, `句柄必须在投递前返回，实际：${res.body}`);
      assert.equal(res.json?.queued, true);
      assert.match(String(res.json?.handle ?? ''), /^out_[0-9a-z]+_[0-9a-f]+$/, '必须返回发送句柄');
      handle = res.json.handle;
    });
    const ledgerPath = path.join(h.temp, 'state', 'outbox-failures.jsonl');
    // 后台投递与到期 tick 抢同一个事件循环：CI 并发跑时给足 5 秒，别把调度延迟当成失败。
    for (let i = 0; i < 250 && !fs.existsSync(ledgerPath); i += 1) await sleep(20);
    assert.ok(fs.existsSync(ledgerPath), '投递失败必须写状态/outbox-failures.jsonl，否则错误只剩日志');
    const rows = fs.readFileSync(ledgerPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].handle, handle);
    assert.equal(rows[0].key, 'qq:group:456');
    assert.equal(rows[0].status, 'failed');
    assert.match(String(rows[0].error ?? ''), /gateway down|OneBot/i, `台账里的错误要可读，实际：${rows[0].error}`);
    assert.ok(!/st is not defined/.test(String(rows[0].error ?? '')), '不得泄露作用域错误');
    assert.equal(st.sendTimes.length, before, '失败后预占的发送额度必须回滚（否则接下来一分钟被假 429）');
  } finally { await h.close(); }
});

// ── R3. 唤醒预算：ambient 打空时搭车重试而不是丢弃 ──────────────────────────
await test('R3 ambient 预算打空时安排搭车重试，不丢这一枪', async () => {
  const h = await bridgeHarness({ config: { socialV2: { wake: { ambientBudgetCapacity: 1, ambientRefillMs: 60000 } } } });
  try {
    h.setMode('reserved2');
    const st = h.getSocialV2State('qq:group:456');
    // 桶已打空：question 属 ambient 档，不得立即投递。
    st.wakePacing = { direct: { tokens: 1, at: Date.now() }, ambient: { tokens: 0, at: Date.now() } };
    const before = h.calls.prompts.length;
    await h.sendWakePromptV2('qq:group:456', 'question');
    assert.equal(h.calls.prompts.length, before, '预算打空期间不得立即投递');
    assert.ok(st.pendingAmbient, '必须记下待补的那一枪');
    assert.ok(st.ambientRetryTimer, '必须安排搭车重试（直接丢弃会让这一枪永久消失）');
    clearTimeout(st.ambientRetryTimer);
    st.ambientRetryTimer = null;
  } finally { await h.close(); }
});

// ── R3b. direct 桶打空是异常熔断：照常投递，不排队 ──────────────────────────
await test('R3b direct 预算打空仍照常投递', async () => {
  const h = await bridgeHarness({ config: { socialV2: { wake: { directBudgetCapacity: 1 } } } });
  try {
    h.setMode('reserved2');
    const st = h.getSocialV2State('qq:group:456');
    st.wakePacing = { direct: { tokens: 0, at: Date.now() }, ambient: { tokens: 6, at: Date.now() } };
    await h.sendWakePromptV2('qq:group:456', 'atMention');
    assert.equal(h.calls.prompts.length, 1, '点名唤醒被预算拦住就是事故');
    assert.equal(st.wakeDirectOverflow, 1, '打空要记一笔告警');
  } finally { await h.close(); }
});

// ── R4. 繁忙队列里的定时器类唤醒不能被"未读已处理"吞掉 ───────────────────────
await test('R4 timeout/replyCheck 类暂存唤醒按定时器语义补发', async () => {
  const h = await bridgeHarness({ config: { socialV2: { proactive: { enabled: false } } } });
  try {
    h.setMode('reserved2');
    const st = h.getSocialV2State('qq:group:456');
    // 模拟「回合结束、未读已显式标读」，队列里留着一条到期的 timeout 与一条已经处理过的 @
    st.unread = [];
    st.lastUnreadSeq = 1;
    st.lastReadThroughSeq = 1;
    st.pendingWakeReasons = [{ reason: 'timeout', seq: 1 }, { reason: 'atMention', seq: 1 }];
    st.wakeConfig.infinite = false;
    st.wakeConfig.sleepUntil = new Date(Date.now() - 1000).toISOString();

    const result = h.replayPendingWakeReasonsV2('qq:group:456');
    assert.equal(result?.action, 'timer', 'timeout 必须走定时器补偿，而不是按未读判断');
    assert.equal(result?.acked, 1, '已经显式标读的那条 @ 不得重复补发');
    // 到期定时器被补偿后应立即补一次 timeout 唤醒
    for (let i = 0; i < 40 && !h.calls.prompts.length; i += 1) await sleep(25);
    assert.equal(h.calls.prompts.length, 1, '到期的有限潜水必须补发一次 timeout 唤醒');
    const text = h.calls.prompts[0].content.map((c) => String(c?.text ?? '')).join('\n');
    // 补发的那次唤醒，原因要如实写进提示词（timeout 而不是被合批成别的说法）。
    assert.match(text, /唤醒原因：timeout/);

    // 只剩消息类且已标读 → 仍然按消息语义跳过
    st.pendingWakeReasons = [{ reason: 'atMention', seq: 1 }];
    const second = h.replayPendingWakeReasonsV2('qq:group:456');
    assert.equal(second?.action, 'skipped', '已被当前回合处理的消息类唤醒仍然跳过');
  } finally { await h.close(); }
});

// ── R5. turn-end 没有 turn-start：不得留下永久 collector ────────────────────
await test('R5 未跟踪的 turn-end 不留下 collector（否则会话永久繁忙）', async () => {
  const h = await bridgeHarness();
  try {
    h.setMode('reserved2');
    const sid = 'fixture-session';

    // ① 只有 turn-end（重连快照没带上 turn-start）
    const orphan = h.trackTurnEvent(sid, { kind: 'turn-end', turn: 7, reason: { kind: 'completed' } });
    assert.equal(orphan.ended, null);
    assert.equal(h.collectors.has(sid), false, '孤儿 turn-end 不得留下 collector');

    // ② 只有 text（首条事件不是 turn-start）
    h.trackTurnEvent(sid, { kind: 'text', turn: 8, delta: 'hi' });
    assert.equal(h.collectors.has(sid), false, '非 turn-start 的首条事件不得创建 collector');

    // ③ 正常回合仍然要能收集到文本并收尾
    h.trackTurnEvent(sid, { kind: 'turn-start', turn: 9 });
    assert.equal(h.collectors.has(sid), true, 'turn-start 必须建立 collector');
    h.trackTurnEvent(sid, { kind: 'text', turn: 9, delta: '回复内容' });
    const done = h.trackTurnEvent(sid, { kind: 'turn-end', turn: 9, reason: { kind: 'completed' } });
    assert.equal(done.ended?.text, '回复内容', '正常回合的文本必须被收集');
    assert.equal(h.collectors.has(sid), false, '正常回合结束后 collector 必须清理');
  } finally { await h.close(); }
});

// ── R8. wake-config 只接受已知 triggers 字段 ────────────────────────────────
await test('R8 wake-config 丢弃未知 triggers 键（不落盘、不回传模型）', async () => {
  const h = await bridgeHarness();
  try {
    h.setMode('reserved2');
    const st = h.getSocialV2State('qq:group:456');
    // 让沉睡前观察放行：10 分钟前来过消息
    st.lastIncomingAt = Date.now() - 10 * 60 * 1000;
    await withServer(h, async (port) => {
      const res = await call(port, '/api/socialV2/wake-config', {
        method: 'POST', token: st.agentToken, body: {
          key: 'qq:group:456',
          config: { mode: 'diving', infinite: true, triggers: { atMention: true, junkKey: 'x'.repeat(100), another: { nested: true } } }
        }
      });
      assert.equal(res.status, 200, res.body);
      // 唤醒条件已迁到行为侧（wake），睡眠租约里不再有 triggers：
      // 未知键在 wakeOverrideFromTriggersV2（src/bridge.js:12727 WAKE_TRIGGER_FIELD_MAP）被丢弃。
      assert.equal(res.json.wakeConfig.triggers, undefined, '睡眠租约里不得再有 triggers');
      assert.equal('junkKey' in res.json.wake, false, '行为侧不得回传垃圾键');
      assert.equal('another' in res.json.wake, false);
      assert.equal(res.json.wake.at, true, '已知字段（atMention→at）仍需生效');
      assert.equal(st.wakeConfig.triggers, undefined, '内存态不得被污染');
      assert.equal(st.wakeConfig.mode, 'diving');
      assert.equal(h.behaviorOf('qq:group:456').wake.at, true, '已知字段翻译进行为覆盖');
      assert.equal(h.behaviorOf('qq:group:456').wake.junkKey, undefined);
      const file = JSON.parse(fs.readFileSync(path.join(h.temp, 'state', 'sessions', 'qq', 'group', '456.json'), 'utf8'));
      assert.equal(file.behavior.wake.at, true, '落盘档案的行为覆盖要含已知字段');
      assert.equal(file.behavior.wake.junkKey, undefined, '落盘档案不得含垃圾键');
    });
  } finally { await h.close(); }
});

// ── R9. memory-update 不得凭空建条目 / 写穿原型链 ────────────────────────────
await test('R9 memory entries 只编辑已有条目，不写穿对象原型', async () => {
  const h = await bridgeHarness();
  try {
    h.setMode('reserved2');
    const key = 'qq:group:456';
    const token = h.getSocialV2State(key).agentToken;
    const seeded = h.localMemory.add({ key, category: 'impression', content: '', extra: { target: '群友A', traits: ['友善'], interactionCount: 1 } });
    const id = seeded.item.id;
    await withServer(h, async (port) => {
      const inherited = await call(port, '/api/memory/entries', {
        method: 'POST', token, body: { key, category: 'impression', content: '', extra: { target: '__proto__', traits: ['x'] } }
      });
      assert.equal(inherited.status, 400, '原型链关键字不得当作对象名');
      assert.equal(Object.prototype.hasOwnProperty.call(h.localMemory.list({ key }).impressions ?? {}, '__proto__'), false);
      assert.equal(Object.prototype.traits, undefined, '不得往内置对象原型上写属性');

      const unknown = await call(port, '/api/memory/entries', {
        method: 'PATCH', token, body: { key, category: 'impression', id: 'i_nope', content: 'x' }
      });
      assert.equal(unknown.status, 404, '不存在的条目不凭空创建');

      const ok = await call(port, '/api/memory/entries', {
        method: 'PATCH', token, body: { key, category: 'impression', id, content: '', extra: { traits: ['幽默', '爱接梗'] } }
      });
      assert.equal(ok.status, 200, ok.body);
      const row = h.localMemory.list({ key }).impressions.find((x) => x.id === id);
      assert.equal(row.traits.length, 2);
      assert.equal(row.traits[0], '幽默');
      assert.equal(row.traits[1], '爱接梗');
    });
  } finally { await h.close(); }
});

// ── R10. 回合收尾按归一化 key 记账 ───────────────────────────────────────────
await test('R10 回合收尾按归一化 key 记账，收过的回合再收必须 409', async () => {
  const h = await bridgeHarness();
  try {
    h.setMode('reserved2');
    const token = h.getSocialV2State('qq:group:456').agentToken;
    await h.deliverPromptNow('qq:group:456', '在吗', { wakeReason: 'poke' });
    await withServer(h, async (port) => {
      const first = await call(port, '/api/turn/finish', {
        method: 'POST', token, body: { key: 'qq:group:0456', terminal: 'silent' }
      });
      assert.equal(first.status, 200, JSON.stringify(first.json));
      assert.equal(first.json.ok, true);
      assert.equal(first.json.terminal, 'silent');
      const second = await call(port, '/api/turn/finish', {
        method: 'POST', token, body: { key: 'qq:group:456', terminal: 'silent' }
      });
      assert.equal(second.status, 409, '同一个回合第二次收尾必须 409');
      assert.equal(second.json.error, '当前没有进行中的回合');
    });
  } finally { await h.close(); }
});

// ── R11. mdToPlain：列表/乘法不被吃掉，畸形输入不退化 ───────────────────────
await test('R11 mdToPlain 保留 * 列表与乘法式，且拒绝二次方退化', async () => {
  const list = mdToPlain('* 第一点\n* 第二点\n* 第三点');
  assert.match(list, /第一点/);
  assert.match(list, /第二点/);
  assert.match(list, /第三点/);
  assert.equal((list.match(/•/g) || []).length >= 2, true, `列表项应保留（实际：${JSON.stringify(list)}）`);
  assert.equal(mdToPlain('2 * 3 * 4 = 24'), '2 * 3 * 4 = 24', '乘法式里的 * 不能被当成斜体删掉');
  assert.equal(mdToPlain('**粗体** 与 *斜体*'), '粗体 与 斜体', '正常的粗体/斜体仍然要去标记');

  const evil = `${'!['.repeat(20000)}${'[a]('.repeat(10000)}`;
  const t0 = Date.now();
  mdToPlain(evil);
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 500, `畸形 Markdown 不得卡住事件循环（实际 ${elapsed}ms）`);
});

// ── R12. 黑话候选扫描次数有上限 ─────────────────────────────────────────────
await test('R12 extractJsonArray 对大量 "[" 不退化（扫描次数有上限）', async () => {
  const t0 = Date.now();
  const out = extractJsonArray('['.repeat(100000));
  const elapsed = Date.now() - t0;
  assert.equal(out, null);
  assert.ok(elapsed < 1000, `扫描必须有界（实际 ${elapsed}ms）`);
});

// ── R13. 表情文本截断不切开代理对 ──────────────────────────────────────────
await test('R13 sanitizeStickerText 截断不产生孤立代理', async () => {
  const text = sanitizeStickerText('a'.repeat(199) + '😀', 200);
  const last = text.charCodeAt(text.length - 1);
  assert.ok(!(last >= 0xd800 && last <= 0xdbff), '结尾不能是孤立高代理');
  assert.equal([...text].length <= 200, true);
});

// ── R14. token 账本：被基线覆盖的淘汰桶不得重复计费 ─────────────────────────
await test('R14 淘汰桶被新基线覆盖后不再重复累加', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-ledger-regress-'));
  const file = path.join(dir, 'usage.jsonl');
  try {
    const ledger = createTokenLedger({ file, getPriceTable: () => DSH_PRICE_TABLE, resolveKey: () => 'qq:group:456', maxLines: 2 });
    const at = Date.parse('2026-03-02T20:00:00+08:00');
    const usage = (input, output) => ({ inputTokens: input, outputTokens: output });
    for (let i = 1; i <= 3; i += 1) ledger.ingestSample({ sessionId: 's1', seq: i, turn: i, step: 1, at, usage: usage(1000, 100) });
    // 基线（整条会话日志的权威累计）覆盖了全部三条
    ledger.ingestBaseline({ sessionId: 's1', tokenUsage: usage(3000, 300), asOfSeq: 3, at });
    const totals = ledger.summary().totals;
    const tokens = totals.buckets.cacheMiss + totals.buckets.cacheHit + totals.buckets.cacheWrite + totals.buckets.output;
    assert.equal(tokens, 3300, `基线已包含被淘汰的采样，不能重复计费（实得 ${tokens}）`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── R15. /api/send/* 失败路径：catch 里的 st/now 必须真的在作用域内 ──────────
// R15 的教训同 R2：`const st/now` 写在 try 内、catch 里使用 ⇒ 任何发送失败都抛 ReferenceError，
// 于是 ① 模型看到的错误是「st is not defined」而不是网关原因；
// ② 预占的发送额度不回滚 ⇒ 接下来一分钟全是假 429；③ 部分成功的已发消息不入账。
await test('R15 /api/send/* 失败路径不抛作用域错误，并回滚发送额度', async () => {
  const h = await bridgeHarness({
    globals: {
      fetch: async () => ({ ok: false, status: 500, json: async () => ({ status: 'failed', retcode: 100, wording: 'gateway down' }) })
    }
  });
  try {
    // 发送工具只对 Agent 会话开放；统一会话模型下判据是 agentPresetOf(key)==='agent-default'
    // （旧模型里靠 behavior:'none' 的等价物，见 src/bridge.js:4245 isAgentSession → :4240 passthroughOf）。
    h.ensureSessionProfile('qq:private:123');
    h.state.profiles['qq:private:123'].agentPreset = 'agent-default';
    // /api/send/* 仍要求 agent token + sendAllowed（准入），不再有「模式」自动放行：
    // 先签一张操作者许可，发送失败才会走到 500 的 catch 分支。
    assert.equal(h.openTurn('qq:private:123', { operator: true }).ok, true, '先签一张本轮许可');
    const st = h.getSocialV2State('qq:private:123');
    const before = st.sendTimes.length;
    await withServer(h, async (port) => {
      const res = await call(port, '/api/send/private', {
        method: 'POST', headers: { 'x-agent-call': '1' }, token: st.agentToken,
        // /api/send/* 的 token 从 body 读（src/bridge.js:11398），不是 header。
        body: { userId: '123', message: '你好', token: st.agentToken }
      });
      assert.equal(res.status, 500, `发送失败应回 500，实际 ${res.status} ${res.body}`);
      const err = String(res.json?.error ?? '');
      assert.match(err, /gateway down|OneBot/i, `错误信息应是网关原因，实际：${res.body}`);
      assert.ok(!/is not defined/.test(err), '不得把作用域错误当成给模型的错误信息');
    });
    assert.equal(st.sendTimes.length, before, '失败后预占的发送额度必须回滚（否则接下来一分钟被假 429）');
  } finally { await h.close(); }
});

// ── R16. reserved2 存储层不得丢表情识别字段 ─────────────────────────────────
// appendSocialV2Message 是 v2 唯一的消息落库入口；qq_get_message_images 又从这里的
// media 取字段（findMessageMedia → fetchOneBotImage）。丢了 stickerId/subType，
// isSticker 判定为假 ⇒ 市场/收藏表情先走必然失败的 get_image，stickerId→CDN 的兜底
// 整条失效；丢了 summary，模型只看到「[图片1]」；kind 被拍平还会让 mface 被当成普通图片。
// （摘要的换行/控制字符清洗在统一事件层 `src/user-side/event.mjs`，见 test-inbound-body-fields。）
await test('R16 appendSocialV2Message 原样保留 MediaRef（不再二次拼装字段）', async () => {
  const h = await bridgeHarness();
  try {
    h.setMode('reserved2');
    const stickerId = 'f96bf2d2d93c3530d5eb148f55206fb1';
    // 形态与统一事件里 message.media 的产物一致：归一化只发生在入站边界。
    h.appendSocialV2Message('qq:group:456', '群友A', '看这个', '看这个', false, 'msg-1001', [
      { kind: 'sticker', ref: { file: `f9-${stickerId}.gif`, stickerId, emojiId: stickerId, packageId: '242139', key: 'k' }, origin: 'qq', subType: '0', summary: '[给你糖吃]' },
      { kind: 'sticker', ref: { url: 'https://multimedia.nt.qq.com.cn/x.gif', stickerId: 'abcabcabcabcabcabcabcabcabcabcab' }, origin: 'qq', subType: '1', summary: '[市场表情]' },
      { kind: 'face', ref: { faceId: '178', url: '' }, origin: 'qq' },
      { kind: 'sticker', ref: { stickerId: 'abcabcabcabcabcabcabcabcabcabcab' }, origin: 'qq', summary: '好图' },
    ], '999', []);
    const stored = h.getSocialV2State('qq:group:456').unread.at(-1);
    assert.equal(stored.media.length, 4, '四条媒体都要落库（没有 url 但有 stickerId 的也算）');
    assert.equal(stored.media[0].kind, 'sticker');
    assert.equal(stored.media[0].ref.stickerId, stickerId, 'stickerId 丢失后 emoji_id→CDN 兜底就没了');
    assert.equal(stored.media[0].ref.packageId, '242139');
    assert.equal(stored.media[0].ref.key, 'k');
    assert.equal(stored.media[0].summary, '[给你糖吃]', 'summary 丢失后模型只能看到「图片」');
    assert.equal(stored.media[0].subType, '0');
    assert.equal(stored.media[1].kind, 'sticker', 'mface（市场表情）不得被拍平成 image');
    assert.equal(stored.media[1].subType, '1');
    assert.equal(stored.media[2].kind, 'face');
    assert.equal(stored.media[2].ref.faceId, '178');
    assert.equal(stored.media[3].ref.stickerId, 'abcabcabcabcabcabcabcabcabcabcab', '没有 url/file 的收藏表情也要留');
    // 兜底地址仍然能从落库后的 ref 推出来（这是 fetchOneBotImage 的实际输入）。
    assert.match(String(h.emojiCdnCandidates(stored.media[0].ref.stickerId)[0] ?? ''), /gxh\.vip\.qq\.com/, '落库字段应足以推出 CDN 兜底地址');
  } finally { await h.close(); }
});

if (failures) {
  console.error(`\n${failures} 项失败`);
  process.exitCode = 1;
} else {
  console.log('\n全部通过');
}
