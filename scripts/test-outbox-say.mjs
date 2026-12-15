// /api/outbox/say：句柄先行、分条与媒体后台投递、失败落台账。
// 走真实 HTTP 处理器 + 夹具网关，不碰生产进程与凭据。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const KEY = 'qq:group:456';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let failures = 0;
let tests = 0;

// 出站最后都落到平台适配层的 send 动作；标签里不能出现文本，只认动作名与载荷。
const SEND_ACTION = /\/send_(group|private)_msg$|\/send_msg$/;
const isSend = (call) => SEND_ACTION.test(call.url);

async function waitFor(check, { timeoutMs = 8000, label = '条件' } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await check()) return;
    await sleep(20);
  }
  throw new Error(`等待超时：${label}`);
}

/**
 * 每个用例一套隔离实例。fetch 桩可故意变慢，用来证明「句柄先回、投递后走」。
 */
async function test(name, opts, run) {
  if (typeof opts === 'function') { run = opts; opts = {}; }
  tests++;
  const completed = [];
  const sent = [];
  const fetchStub = async (url, init = {}) => {
    const body = (() => { try { return JSON.parse(init.body ?? '{}'); } catch { return init.body; } })();
    if (opts.slowMs) await sleep(opts.slowMs);
    completed.push(String(url));
    sent.push({ url: String(url), body });
    if (opts.failFetch || (opts.failAfter != null && sent.filter(isSend).length > opts.failAfter)) return { ok: false, status: 500, json: async () => ({ status: 'failed', retcode: 100, wording: 'gateway down' }) };
    if (String(url).endsWith('/get_msg')) {
      return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { message_id: 9001, message: [{ type: 'text', data: { text: '被引用的原话' } }] } }) };
    }
    return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { message_id: 9001 } }) };
  };
  // 分条长间隔是概率性的（`longGapProbability`）；这组用例只验顺序与句柄，
  // 关掉长间隔，免得 5–10 秒的停顿把 `waitFor` 和夹具生存期拖过去。
  const scheduling = {
    ...(opts.scheduling ?? {}),
    delivery: { longGapProbability: 0, ...(opts.scheduling?.delivery ?? {}) },
  };
  const h = await bridgeHarness({ globals: { fetch: fetchStub }, ...(opts.behavior ? { behavior: opts.behavior } : {}), scheduling });
  // 发送工具只对 Agent 会话开放；写接口还要一张本轮许可（checkSend 的闸门）。
  h.state.profiles[KEY].agentPreset = 'agent-default';
  assert.equal(h.openTurn(KEY, { operator: true }).ok, true, '先签一张本轮许可');
  const st = h.getSocialV2State(KEY);
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  const post = (route, body, { token = st.agentToken, headers = {} } = {}) => new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: server.address().port,
      path: route,
      method: 'POST',
      headers: { 'x-console-token': 'fixture-console-token', 'content-type': 'application/json', ...(token ? { 'x-agent-token': token } : {}), ...headers },
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, json: JSON.parse(data) }); }
        catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('fixture HTTP request timed out')));
    req.end(JSON.stringify(body));
  });
  try { await run({ h, st, post, completed, sent }); console.log('PASS', name); }
  catch (error) { failures++; console.error('FAIL', name, error.stack); }
  finally { await new Promise((resolve) => server.close(resolve)); await h.close(); }
}

await test('显式收尾只在平台确认之后，参数不合法时不能先发送', async ({ h, st, post, sent }) => {
  h.openBridgeTurn(KEY);
  const send = extra => post('/api/outbox/say', { key: KEY, messages: '收到啦', finish: true, ...extra });
  assert.equal((await send({ presence: { purpose: 'wrong' } })).status, 400);
  assert.equal(sent.filter(isSend).length, 0);
  const res = await send({ presence: { purpose: 'observe' } });
  assert.equal(res.json.finished, true, JSON.stringify(res.json));
  assert.equal(res.json.queued, false);
  assert.equal(sent.filter(isSend).length, 1);
  assert.equal(h.turns.get(KEY), null);
  assert.equal(st.presence.purpose, 'observe');
  assert.equal((await send()).status, 403, '完成收尾后原许可失效');
  assert.equal(sent.filter(isSend).length, 1);
});

await test('部分发送失败不收尾，不承诺在场', { failAfter: 1 }, async ({ h, st, post }) => {
  h.openBridgeTurn(KEY);
  const res = await post('/api/outbox/say', { key: KEY, messages: ['第一句说完了', '我想起来还有一件事'], finish: true, presence: { purpose: 'reply' } });
  assert.equal(res.json.sent, 1, JSON.stringify(res.json));
  assert.equal(res.json.finished, false);
  assert.ok(h.turns.get(KEY));
  assert.ok(!st.presence);
});

await test('发送期间收到新消息，通知模型仍待处理，已发消息不重发', { slowMs: 300 }, async ({ h, st, post }) => {
  h.openBridgeTurn(KEY);
  const pending = post('/api/outbox/say', { key: KEY, messages: '好', finish: true });
  await sleep(100);
  st.lastUnreadSeq = (st.lastUnreadSeq || 0) + 1;
  const result = await pending;
  assert.equal(result.json.code, 'new_input');
  assert.equal(result.json.finished, false);
  assert.ok(h.turns.get(KEY));
});

await test('句柄先回，分条消息在后台按顺序投递', { slowMs: 120 }, async ({ h, post, completed, sent }) => {
  const res = await post('/api/outbox/say', { key: KEY, messages: ['第一句', '第二句'] });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.match(String(res.json.handle), /^out_[0-9a-z]+_[0-9a-f]+$/, '必须返回发送句柄');
  assert.equal(res.json.queued, true);
  assert.deepEqual(res.json.messages, ['第一句', '第二句']);
  assert.equal(res.json.mediaPending, false);
  assert.equal(completed.length, 0, '响应返回时投递还没完成（回合不被发送阻塞）');

  await waitFor(() => completed.filter((url) => /\/send_group_msg$/.test(url)).length >= 2, { label: '两条消息投出去' });
  const texts = sent.filter(isSend).map((call) => call.body.message.find((seg) => seg.type === 'text')?.data?.text);
  assert.deepEqual(texts, ['第一句', '第二句'], '分条内容与顺序必须原样保留');
});

await test('回合结束时还有分条在后台：许可等队列排空才撤（否则第 2 条起被吞）', { slowMs: 30, scheduling: { delivery: { gapMs: { min: 40, max: 40 } } } }, async ({ h, post, sent }) => {
  // 这一轮的形状：模型先排三条，然后立刻收尾。收尾只记下 grant id，等队列空了才真撤。
  assert.ok(h.openBridgeTurn(KEY), '先把「回合」这本账开起来');
  const res = await post('/api/outbox/say', { key: KEY, messages: ['一', '二', '三'] });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  h.turns.settle(KEY, { terminal: 'replied', via: 'explicit' });
  assert.ok(h.currentGrant(KEY), '队列还没排空，许可不能被撤');

  await waitFor(() => sent.filter(isSend).length >= 3, { label: '三条都投出去' });
  const texts = sent.filter(isSend).map((call) => call.body.message.find((seg) => seg.type === 'text')?.data?.text);
  assert.deepEqual(texts, ['一', '二', '三'], '三条都要发出去，不能只剩第一句');

  await h.flushOutbox();
  await waitFor(() => !h.currentGrant(KEY), { label: '排空之后才撤许可' });
  const ledger = path.join(h.temp, 'state', 'outbox-failures.jsonl');
  const rows = fs.existsSync(ledger)
    ? fs.readFileSync(ledger, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
    : [];
  assert.equal(rows.length, 0, `不该有投递失败：${JSON.stringify(rows.slice(-1))}`);
});

await test('续谈按实际投递顺序保留同轮多批文字，媒体不覆盖，下一轮另起', async ({ h, post }) => {
  const say = async body => {
    const res = await post('/api/outbox/say', { key: KEY, ...body });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    await h.flushOutbox();
  };
  h.openBridgeTurn(KEY);
  await say({ messages: ['第一句', '第二句'] });
  await say({ messages: ['还有呢'] });
  const legacy = await post('/api/send/group', { key: KEY, message: '再补一句' });
  assert.equal(legacy.status, 200, JSON.stringify(legacy.json));
  await say({ media: { type: 'image', url: 'https://public.invalid/a.png' } });
  assert.equal(h.wakeScheduler.stateOf(KEY).lastLine, '第一句\n第二句\n还有呢\n再补一句');
  h.turns.settle(KEY, { terminal: 'replied', via: 'explicit' });
  await waitFor(() => !h.currentGrant(KEY));
  assert.ok(h.openTurn(KEY, { operator: true }).ok);
  await say({ messages: ['新回合'] });
  assert.equal(h.wakeScheduler.stateOf(KEY).lastLine, '新回合');
  await say({ messages: ['😀'.repeat(89), '最后一句'] });
  const tail = h.wakeScheduler.stateOf(KEY).lastLine;
  assert.ok(tail.length <= 160 && tail.endsWith('\n最后一句') && !tail.includes('新回合'));
  assert.equal(Buffer.from(tail).toString(), tail);
});

await test('部分失败只记成功文字，不改变整批失败的在场状态', { failAfter: 1 }, async ({ h, post }) => {
  const res = await post('/api/outbox/say', { key: KEY, messages: ['送到了', '未送达'] });
  assert.equal(res.status, 200);
  await h.flushOutbox();
  const snap = h.wakeScheduler.stateOf(KEY);
  assert.equal(snap.lastLine, '送到了');
  assert.equal(snap.runExchanges, 0);
});

await test('会话重置后不继承仍在投递的旧回复', { slowMs: 120 }, async ({ h, post }) => {
  const res = await post('/api/outbox/say', { key: KEY, messages: ['旧会话'] });
  assert.equal(res.status, 200);
  h.retireSession(KEY);
  await h.flushOutbox();
  assert.equal(h.wakeScheduler.stateOf(KEY).lastLine, '');
});

await test('媒体只回 mediaPending 句柄，随后按段投递', async ({ h, post, sent }) => {
  const res = await post('/api/outbox/say', {
    key: KEY,
    media: { type: 'image', url: 'https://public.invalid/a.png' }
  });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.mediaPending, true, '媒体必须先回句柄，不能等上传');
  assert.deepEqual(res.json.messages, []);

  await waitFor(() => sent.some((call) => isSend(call) && JSON.stringify(call.body).includes('public.invalid')), { label: '媒体段投递' });
  const sentMedia = sent.find((call) => isSend(call) && JSON.stringify(call.body).includes('public.invalid'));
  const image = sentMedia.body.message.find((seg) => seg.type === 'image');
  assert.equal(image.data.url, 'https://public.invalid/a.png');
});

await test('replyTo 与 mention 同时给时引用优先，@ 被静默丢弃', async ({ st, post, sent }) => {
  // 用本地 seq 引用（而不是裸 message id）：桥接会把它映射到真实 id，且不必等待上游慢查询。
  st.recentMessages = [...(st.recentMessages ?? []), { seq: 7, messageId: '9001', sender: '群友', text: '被引用的原话' }];
  const res = await post('/api/outbox/say', {
    key: KEY, messages: ['甲', '乙'], replyTo: '7', mention: '789'
  });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.ok(res.json.quoted, '引用解析成功时必须回 quoted 供模型确认');

  await waitFor(() => sent.filter(isSend).length >= 2, { label: '两条消息投出去' });
  const [first, second] = sent.filter(isSend);
  assert.ok(first.body.message.some((seg) => seg.type === 'reply' && String(seg.data.id) === '9001'), '第一条带引用');
  assert.ok(!first.body.message.some((seg) => seg.type === 'at'), '引用与 @ 二选一，@ 被丢弃');
  assert.ok(!second.body.message.some((seg) => seg.type === 'reply' || seg.type === 'at'), '第二条不再重复引用/@');
});

await test('允许引用关掉时完全不带引用，并记一条 disabled', { scheduling: { delivery: { allowQuote: false } } }, async ({ h, st, post, sent }) => {
  st.recentMessages = [...(st.recentMessages ?? []), { seq: 7, messageId: '9001', sender: '群友', text: '被引用的原话' }];
  const res = await post('/api/outbox/say', { key: KEY, messages: ['收到'], replyTo: '7' });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.ok(!res.json.quoted, '关掉时不回 quoted');
  assert.equal(res.json.quote, 'disabled', '结果里要告诉模型引用被丢的原因');

  await waitFor(() => sent.filter(isSend).length >= 1, { label: '消息投出去' });
  const [first] = sent.filter(isSend);
  assert.ok(!first.body.message.some((seg) => seg.type === 'reply'), '关掉后消息不该带引用段');

  const ledger = path.join(h.temp, 'state', 'outbound.jsonl');
  await waitFor(() => fs.existsSync(ledger), { label: '引用台账落盘' });
  const rows = fs.readFileSync(ledger, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(rows.some((row) => row.key === KEY && row.quote === 'disabled'), '台账记 disabled');
});

await test('引用开着时正常带引用，并记一条 kept', async ({ h, st, post, sent }) => {
  st.recentMessages = [...(st.recentMessages ?? []), { seq: 7, messageId: '9001', sender: '群友', text: '被引用的原话' }];
  const res = await post('/api/outbox/say', { key: KEY, messages: ['收到'], replyTo: '7' });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.ok(res.json.quoted, '开着时引用解析成功');

  await waitFor(() => sent.filter(isSend).length >= 1, { label: '消息投出去' });
  const [first] = sent.filter(isSend);
  assert.ok(first.body.message.some((seg) => seg.type === 'reply' && String(seg.data.id) === '9001'), '带引用段');

  const ledger = path.join(h.temp, 'state', 'outbound.jsonl');
  await waitFor(() => fs.existsSync(ledger), { label: '引用台账落盘' });
  const rows = fs.readFileSync(ledger, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(rows.some((row) => row.key === KEY && row.quote === 'kept'), '台账记 kept');
});

await test('投递失败进台账，句柄仍然算已受理', { failFetch: true }, async ({ h, post }) => {  const res = await post('/api/outbox/say', { key: KEY, messages: ['发不出去'] });
  assert.equal(res.status, 200, '失败必须发生在句柄之后');
  const handle = res.json.handle;
  const ledgerPath = path.join(h.temp, 'state', 'outbox-failures.jsonl');
  await waitFor(() => fs.existsSync(ledgerPath), { label: '失败台账落盘' });
  const rows = fs.readFileSync(ledgerPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].handle, handle);
  assert.equal(rows[0].key, KEY);
  assert.equal(rows[0].status, 'failed');
  assert.match(String(rows[0].error), /gateway down|OneBot/i);
});

await test('投递失败会把一条回执写进入站流，下一回合的 snapshot 能读到', { failFetch: true }, async ({ post }) => {
  const res = await post('/api/outbox/say', { key: KEY, messages: ['失败也要让模型知道'] });
  assert.equal(res.status, 200, '失败必须发生在句柄之后');
  let notice = null;
  await waitFor(async () => {
    const snap = await post('/api/inbox/snapshot', { key: KEY, since: 0 });
    assert.equal(snap.status, 200, JSON.stringify(snap.json));
    notice = snap.json.messages.find((event) => event.kind === 'notice') ?? null;
    return notice;
  }, { label: '失败回执进入入站流' });
  assert.match(String(notice.body?.[0]?.text), /没发出去（.+），如果要重发请说一遍/);
});

await test('空内容与缺 token 在同步阶段就被拒，不产生句柄', async ({ post }) => {
  const empty = await post('/api/outbox/say', { key: KEY });
  assert.equal(empty.status, 400);
  assert.match(String(empty.json.error), /至少一种内容/);
  const noToken = await post('/api/outbox/say', { key: KEY, messages: ['hi'] }, { token: '' });
  assert.equal(noToken.status, 403);
  assert.match(String(noToken.json.error), /agent token/);
});

console.log(`outbox say: ${tests - failures}/${tests} passed`);
process.exit(failures ? 1 : 0);
