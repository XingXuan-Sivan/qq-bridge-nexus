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
    if (opts.uncertain && isSend(sent.at(-1))) return {ok:true,status:200,json:async()=>({status:'failed',retcode:1504})};
    if ((opts.rejectOnce && sent.filter(isSend).length === 2) || opts.failFetch || (opts.failAfter != null && sent.filter(isSend).length > opts.failAfter)) return { ok: false, status: 500, json: async () => ({ status: 'failed', retcode: 100, wording: 'gateway down' }) };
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
  h.state.profiles[KEY].agentPreset = 'agent-default';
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

await test('主动会话没有回合也能发送，回执独立，无法关闭不存在的回合', async ({ h, post, sent }) => {
  const say = await post('/api/outbox/say', { key: KEY, messages: '稍后补充' });
  assert.equal(say.status, 200);
  await h.flushOutbox();
  assert.equal(sent.filter(isSend).length, 1);
  const status = await post('/api/outbox/status', {key:KEY, handle:say.json.handle});
  assert.equal(status.json.status, 'delivered');
  assert.equal(status.json.sent, 1);
  assert.equal((await post('/api/outbox/status',{key:KEY,handle:say.json.handle},{token:'wrong'})).status,403);
  const late = await post('/api/outbox/say',{key:KEY,messages:'补充说明',finish:true,readThroughSeq:42,presence:{purpose:'observe'}});
  assert.equal(late.status,200);
  assert.equal(late.json.finished,false);
  assert.equal(late.json.code,'turn_changed');
  assert.equal(h.turns.get(KEY),null);
  assert.equal(h.getSocialV2State(KEY).lastReadThroughSeq ?? 0,0);
  assert.ok(!h.getSocialV2State(KEY).presence);
  assert.equal(sent.filter(isSend).length,2);
});

await test('仅被动会话可对已读的点名补充回复，普通聊天不授予发言权', async ({ h, post, st, sent }) => {
  h.state.defaults.proactive = { mode:'allow', entries:[] };
  const send = () => post('/api/outbox/say', {key:KEY,messages:'我想起来了'});
  h.appendSocialV2Message(KEY,'A','普通聊天','普通聊天',false,1,[],'123');
  assert.equal((await send()).status,403);
  h.appendSocialV2Message(KEY,'A','@我','@我',false,2,[],'123',[],{direct:'at',time:Date.now()});
  st.unread.length=0;
  st.lastReadThroughSeq=st.lastUnreadSeq;
  assert.equal((await send()).status,200);
  await h.flushOutbox();
  assert.equal(sent.filter(isSend).length,1);
  h.state.defaults.passive = { mode:'allow', entries:[] };
  assert.equal((await send()).status,403);
});

await test('明确拒收后只续发剩余步骤，旧句柄不能被其他会话使用', {rejectOnce:true}, async ({h, post, sent}) => {
  const {json:{handle}} = await post('/api/outbox/say', {key:KEY,messages:['第一条完成。','第二条尚未完成。']});
  await h.flushOutbox();
  const request = {key:KEY,handle};
  const receipt = (await post('/api/outbox/status',request)).json;
  assert.equal(receipt.status,'failed');
  assert.equal(receipt.sent,1);
  assert.equal(receipt.retryable,true);
  const [failure] = await h.logEvents('outbox-failures');
  assert.equal(failure.handle,handle);
  assert.equal(failure.sent,1);
  assert.ok(!JSON.stringify(receipt).includes('第一条'));
  assert.equal((await post('/api/outbox/retry',{key:'qq:group:999',handle})).status,403);
  assert.equal((await post('/api/outbox/retry',request)).status,200);
  await h.flushOutbox();
  assert.equal((await post('/api/outbox/retry',request)).status,409);
  assert.equal((await post('/api/outbox/status',request)).json.sent,2);
  const receipts = await h.logEvents('delivery.receipt');
  assert.deepEqual(receipts.map(row => row.count).sort(),[1,2]);
  assert.ok(receipts.every(row => row.planned === 2 && row.handle === handle));
  assert.equal(sent.filter(isSend).length,3);
  assert.deepEqual(sent.filter(isSend)[1].body,sent.filter(isSend)[2].body);
});

await test('重连只恢复启动时未开始的部分，换身份后不得续发', async ({h,post,sent}) => {
  const db = h.deliveryJournal;
  const plan = {version:1,kind:'say',items:[{text:'已送达'},{text:'尚未送达'}],reactions:[]};
  for (const [handle,binding] of [['same',h.deliveryBinding(KEY)],['old','retired']]) {
    db.accept({key:KEY,binding,handle,plan,total:2});
    db.start(handle,0);
    db.confirm(handle,0,'123');
  }
  h.restoreDeliveries('qq');
  await h.flushOutbox();
  assert.equal(sent.filter(isSend).length,1);
  assert.match(JSON.stringify(sent.find(isSend).body),/尚未送达/);
  assert.equal(db.lookup('old',KEY,'retired').status,'cancelled');
  assert.equal((await post('/api/outbox/status',{key:KEY,handle:'old'})).status,404);
  const result = (await post('/api/outbox/status',{key:KEY,handle:'same'})).json;
  assert.equal(result.status,'delivered');
  assert.deepEqual(result.messageIds,['123','9001']);
});

await test('网关没有明确回执时不能用句柄重放', {uncertain:true}, async ({h,post,sent}) => {
  const {json:{handle}} = await post('/api/outbox/say',{key:KEY,messages:'避免重复。'});
  await h.flushOutbox();
  const request = {key:KEY,handle};
  assert.equal((await post('/api/outbox/status',request)).json.status,'unknown');
  const [row] = await h.logRows('outbox-failures');
  assert.equal(row.attributes.status,'unknown');
  assert.match(row.message,/结果未知/);
  assert.equal((await post('/api/outbox/retry',request)).status,409);
  assert.equal(sent.filter(isSend).length,1);
});

await test('已经排队但尚未成功时不能声明已回复', {slowMs:300}, async ({h,post}) => {
  h.openBridgeTurn(KEY);
  await post('/api/outbox/say',{key:KEY,messages:'等回执。'});
  const finish = () => post('/api/turn/finish',{key:KEY,terminal:'replied'});
  assert.equal((await finish()).status,409);
  assert.ok(h.turns.get(KEY));
  await h.flushOutbox();
  assert.equal((await finish()).status,200);
});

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
  assert.equal((await post('/api/turn/finish',{key:KEY,terminal:'replied'})).status, 409, '不能重复收尾');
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

await test('回合结束并开启新回合，前一批仍按序投递', { slowMs: 30, scheduling: { delivery: { gapMs: { min: 40, max: 40 } } } }, async ({ h, post, sent }) => {
  assert.ok(h.openBridgeTurn(KEY), '先把「回合」这本账开起来');
  const res = await post('/api/outbox/say', { key: KEY, messages: ['一', '二', '三'] });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  h.turns.settle(KEY, { terminal: 'replied', via: 'explicit' });
  h.openBridgeTurn(KEY);

  await waitFor(() => sent.filter(isSend).length >= 3, { label: '三条都投出去' });
  const texts = sent.filter(isSend).map((call) => call.body.message.find((seg) => seg.type === 'text')?.data?.text);
  assert.deepEqual(texts, ['一', '二', '三'], '三条都要发出去，不能只剩第一句');

  await h.flushOutbox();
  const rows = await h.logEvents('outbox-failures');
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
  h.openBridgeTurn(KEY);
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

  await waitFor(async () => (await h.logEvents('outbound')).length, { label: '引用记录' });
  const rows = await h.logEvents('outbound');
  assert.ok(rows.some((row) => row.key === h.logRef(KEY) && row.quote === 'disabled'), '台账记 disabled');
});

await test('引用开着时正常带引用，并记一条 kept', async ({ h, st, post, sent }) => {
  st.recentMessages = [...(st.recentMessages ?? []), { seq: 7, messageId: '9001', sender: '群友', text: '被引用的原话' }];
  const res = await post('/api/outbox/say', { key: KEY, messages: ['收到'], replyTo: '7' });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.ok(res.json.quoted, '开着时引用解析成功');

  await waitFor(() => sent.filter(isSend).length >= 1, { label: '消息投出去' });
  const [first] = sent.filter(isSend);
  assert.ok(first.body.message.some((seg) => seg.type === 'reply' && String(seg.data.id) === '9001'), '带引用段');

  await waitFor(async () => (await h.logEvents('outbound')).length, { label: '引用记录' });
  const rows = await h.logEvents('outbound');
  assert.ok(rows.some((row) => row.key === h.logRef(KEY) && row.quote === 'kept'), '台账记 kept');
});

await test('合并分段只留长度，成功投递只有一条常规日志', { scheduling:{ delivery:{ mergeHalves:true } } }, async ({h,post,sent}) => {
  const messages = ['仅供收件人的', '秘密短句？'];
  const {json:{handle}} = await post('/api/outbox/say', {key:KEY,messages});
  await h.flushOutbox();
  assert.equal(sent.filter(isSend).length, 1);
  assert.ok(JSON.stringify(sent.find(isSend).body).includes(messages.join('')));
  const rows = await h.logRows();
  const merges = rows.filter(row => row.event === 'split-merges');
  assert.equal(merges.length, 1);
  assert.equal(merges[0].level, 'DEBUG');
  assert.equal(merges[0].attributes.prevChars, messages[0].length);
  assert.equal(merges[0].attributes.nextChars, messages[1].length);
  const receipts = rows.filter(row => row.event === 'delivery.receipt');
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].level, 'INFO');
  assert.equal(receipts[0].attributes.handle, handle);
  assert.equal(receipts[0].attributes.count, 1);
  assert.equal(receipts[0].attributes.planned, 1);
  assert.equal(rows.filter(row => ['outbox','delivery'].includes(row.component) && row.level === 'INFO').length, 1);
  assert.doesNotMatch(JSON.stringify(rows), /仅供收件人|秘密短句/);
  assert.ok(!receipts[0].message.includes(KEY));
});

await test('投递失败只告警一次，回执统计不包含平台报错原文', { failFetch: true }, async ({ h, post }) => {
  const res = await post('/api/outbox/say', { key: KEY, messages: ['发不出去'] });
  assert.equal(res.status, 200, '失败必须发生在句柄之后');
  const handle = res.json.handle;
  await h.flushOutbox();
  const rows = await h.logEvents('outbox-failures');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].handle, handle);
  assert.equal(rows[0].key, h.logRef(KEY));
  assert.equal(rows[0].status, 'failed');
  assert.equal(rows[0].code, 'outbound_failed');
  const all = await h.logRows();
  const alerts = all.filter(row => ['ERROR','WARN'].includes(row.level) &&
    ['outbox','outbox-failures','delivery'].includes(row.component));
  assert.deepEqual(alerts.map(row => row.event), ['outbox-failures']);
  const receipt = all.find(row => row.event === 'delivery.receipt');
  assert.equal(receipt.level, 'DEBUG');
  assert.equal(receipt.attributes.handle, handle);
  assert.equal(receipt.attributes.count, 0);
  assert.equal(receipt.attributes.planned, 1);
  assert.doesNotMatch(JSON.stringify(all), /gateway down|发不出去/);
});

await test('普通回复的失败日志也仅记录安全原因码', { failFetch:true }, async ({ h }) => {
  await h.sendToQQ(KEY, '私密回复');
  const [row] = await h.logRows('outbox-failures');
  assert.equal(row.attributes.code, 'outbound_failed');
  assert.equal(row.attributes.key, h.logRef(KEY));
  assert.doesNotMatch(JSON.stringify(row), /gateway down|私密回复|qq:group:456/);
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
  assert.match(String(notice.body?.[0]?.text), /发送句柄 out_.*状态 failed.*续发/);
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
