// 在场窗口：申请 / 取消 / 非阻塞收尾 / 续窗上限 / 令牌门。
import assert from 'node:assert/strict';
import http from 'node:http';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const GROUP = 456;
const KEY = `qq:group:${GROUP}`;
let failures = 0;
let tests = 0;

function post(server, path, body, { token } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: server.address().port,
      path,
      method: 'POST',
      headers: {
        'x-console-token': 'fixture-console-token',
        'content-type': 'application/json',
        ...(token ? { 'x-agent-token': token } : {}),
      },
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch { json = { raw: data }; }
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

function get(server, path) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: server.address().port,
      path,
      method: 'GET',
      headers: { 'x-console-token': 'fixture-console-token' },
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, json: JSON.parse(data) }); }
        catch { resolve({ status: res.statusCode, json: null }); }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

async function withHarness(run) {
  const h = await bridgeHarness();
  h.setMode('reserved2');
  const st = h.getSocialV2State(KEY);
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  // 上一个用例可能留下未关的窗口；先取消，保证每个用例从干净状态开始。
  await post(server, '/api/presence/cancel', { key: KEY }, { token: st.agentToken });
  try {
    await run({ h, st, server });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await h.close();
  }
}

function entryOf(body) {
  const list = body.sessions ?? body.items ?? [];
  return list.find((item) => item.key === KEY);
}

async function test(name, run) {
  tests++;
  try {
    await run();
    console.log(`PASS ${name}`);
  } catch (error) {
    failures++;
    console.error(`FAIL ${name}: ${error.message}`);
  }
}

await test('reply 窗口：申请后会话可见，取消即关窗', async () => {
  await withHarness(async ({ st, server }) => {
    const opened = await post(server, '/api/presence/request', { key: KEY, purpose: 'reply', quietMs: 1000, windowMs: 3600000 }, { token: st.agentToken });
    assert.equal(opened.status, 200, JSON.stringify(opened.json));
    assert.equal(opened.json.ok, true);
    assert.equal(opened.json.purpose, 'reply');
    assert.equal(opened.json.windowMs, 300000);
    assert.ok(String(opened.json.presenceId).startsWith('pres-'));

    const sessions = await get(server, '/api/sessions');
    assert.equal(sessions.status, 200);
    const entry = entryOf(sessions.json);
    assert.ok(entry, '会话列表里应能看到这个会话');
    assert.equal(entry.presence.purpose, 'reply');
    assert.ok(entry.presence.deadlineAt > Date.now());

    const closed = await post(server, '/api/presence/cancel', { key: KEY }, { token: st.agentToken });
    assert.equal(closed.json.ok, true);
    assert.equal(closed.json.closed, true);
    const after = await get(server, '/api/sessions');
    assert.equal(entryOf(after.json).presence, null);
  });
});

await test('observe 允许立即收尾，订阅继续生效', async () => {
  await withHarness(async ({ h, st, server }) => {
    h.openBridgeTurn(KEY, { reason: 'atMention' });
    const opened = await post(server, '/api/presence/request', { key: KEY, purpose: 'observe', quietMs: 60000 }, { token: st.agentToken });
    assert.equal(opened.status, 200);
    assert.equal(opened.json.purpose, 'observe');

    const first = await post(server, '/api/turn/finish', { key: KEY, terminal: 'silent' }, { token: st.agentToken });
    assert.equal(first.status, 200);
    assert.equal(entryOf((await get(server, '/api/sessions')).json).presence.purpose, 'observe');
  });
});

await test('reply 窗口不拦 silent 收尾，收尾后保持监听', async () => {
  await withHarness(async ({ h, st, server }) => {
    h.openBridgeTurn(KEY, { reason: 'atMention' });
    await post(server, '/api/presence/request', { key: KEY, purpose: 'reply', quietMs: 60000 }, { token: st.agentToken });
    const done = await post(server, '/api/turn/finish', { key: KEY, terminal: 'silent' }, { token: st.agentToken });
    assert.equal(done.status, 200);
    const sessions = await get(server, '/api/sessions');
    assert.equal(entryOf(sessions.json).presence.purpose, 'reply');
  });
});

await test('observe 窗口跨 deferred 保留：退场再回来还在场', async () => {
  await withHarness(async ({ h, st, server }) => {
    h.openBridgeTurn(KEY, { reason: 'atMention' });
    const opened = await post(server, '/api/presence/request', { key: KEY, purpose: 'observe', quietMs: 60000 }, { token: st.agentToken });
    assert.equal(opened.status, 200);
    // 「观察完再退场」与「稍后再说」不矛盾：observe 窗口留着，deferred 回来时人还在场。
    const done = await post(server, '/api/turn/finish', { key: KEY, terminal: 'deferred', until: 'after:5m' }, { token: st.agentToken });
    assert.equal(done.status, 200, JSON.stringify(done.json));
    const sessions = await get(server, '/api/sessions');
    const entry = entryOf(sessions.json);
    assert.ok(entry.presence, 'observe 窗口不应该跟着 deferred 关掉');
    assert.equal(entry.presence.purpose, 'observe');
  });
});

await test('续窗有上限：连着申请第四次被拒', async () => {
  await withHarness(async ({ st, server }) => {
    const statuses = [];
    for (let i = 0; i < 4; i += 1) {
      const res = await post(server, '/api/presence/request', { key: KEY, purpose: 'reply' }, { token: st.agentToken });
      statuses.push({ status: res.status, json: res.json });
    }
    assert.equal(statuses[0].status, 200);
    assert.equal(statuses[1].status, 200);
    assert.equal(statuses[2].status, 200);
    assert.equal(statuses[3].status, 409);
    assert.equal(statuses[3].json.code, 'presence_renew_exhausted');
  });
});

await test('缺 agent token 不给申请', async () => {
  await withHarness(async ({ server }) => {
    const rejected = await post(server, '/api/presence/request', { key: KEY, purpose: 'reply' });
    assert.equal(rejected.status, 403);
    assert.match(String(rejected.json.error), /agent token/);
  });
});

await test('按目标人收集补充，无关闲聊不推迟，收尾后只投递一次', async () => {
  await withHarness(async ({ h, st, server }) => {
    st.bootstrapSent = true;
    const token = st.agentToken;
    const invalid = await post(server, '/api/presence/request', { key: KEY, purpose: 'reply', actorId: [] }, { token });
    assert.equal(invalid.status, 400);
    const opened = await post(server, '/api/presence/request', { key: KEY, purpose: 'reply', actorId: '111',
      quietMs: 500, windowMs: 5000 }, { token });
    assert.equal(opened.status, 200);
    const send = (user_id, message_id, text) => h.handleIncoming('group', GROUP, {
      self_id: 999999, user_id, group_id: GROUP, message_id, sender: { nickname: '访客' },
      message: [{ type: 'text', data: { text } }], raw_message: text,
    }, h.cfg);
    await send(111, 9191, '我想换工作');
    const due = h.wakeScheduler.stateOf(KEY).quietUntil;
    assert.ok(due > 0);
    await send(222, 9192, '旁边的话题');
    assert.equal(h.wakeScheduler.stateOf(KEY).quietUntil, due);
    await send(111, 9193, '先别给建议');
    const deadline = Date.now() + 4000;
    while (!h.calls.prompts.length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(h.calls.prompts.length, 1);
    assert.match(JSON.stringify(h.calls.prompts[0]), /先别给建议/);
  });
});

await test('长任务中同一人补充，发旧答前要求先看新消息，查看后不重复追加', async () => {
  await withHarness(async ({ h, st, server }) => {
    st.bootstrapSent = true;
    const token = st.agentToken;
    assert.ok(h.openTurn(KEY, { operator: true }).ok);
    h.openBridgeTurn(KEY, { reason: 'atMention' });
    st.currentSpeaker = '111';
    const send = async (id, text) => h.handleIncoming('group', GROUP, {
      self_id: 999999, user_id: 111, group_id: GROUP, message_id: id, sender: { nickname: '访客' },
      message: [{ type: 'text', data: { text } }], raw_message: text,
    }, h.cfg);
    await send(9201, '第一条已经展示');
    st.modelSeenSeqs.add(st.lastUnreadSeq);
    await send(9202, '等下，换成周五');
    const stale = await post(server, '/api/outbox/say', { key: KEY, messages: ['按周四安排'] }, { token });
    assert.equal(stale.json.code, 'new_input', JSON.stringify(stale.json));
    const delta = await post(server, '/api/inbox/snapshot', { key: KEY, onlyNew: true }, { token });
    assert.equal(delta.json.messages.length, 1);
    assert.match(JSON.stringify(delta.json.messages), /换成周五/);
    h.wakeScheduler.releaseQuiet(KEY);
    assert.equal(h.calls.prompts.length, 0);
    assert.equal(st.unread.length, 2, '展示不代表已读');
  });
});

await test('短等一次，新入站提前返回，结束回合立即中断旧等待', async () => {
  await withHarness(async ({ h, st, server }) => {
    st.bootstrapSent = true;
    const token = st.agentToken;
    const wait = (waitMs = 3000) => post(server, '/api/inbox/snapshot', { key: KEY, waitMs, onlyNew: true }, { token });
    assert.equal((await wait(5001)).status, 400);
    assert.ok(h.openTurn(KEY, { operator: true }).ok);
    h.openBridgeTurn(KEY, { reason: 'atMention' });
    const waiting = wait();
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal((await wait(1)).status, 409);
    await h.handleIncoming('group', GROUP, {
      self_id: 999999, user_id: 111, group_id: GROUP, message_id: 9233, sender: { nickname: '访客' },
      message: [{ type: 'text', data: { text: '还有半句' } }], raw_message: '还有半句',
    }, h.cfg);
    const reply = await waiting;
    assert.match(JSON.stringify(reply.json.messages), /还有半句/);
    assert.equal((await wait(1)).status, 409);
    h.openBridgeTurn(KEY, { reason: 'atMention' });
    const interrupted = wait();
    await new Promise(resolve => setTimeout(resolve, 100));
    h.openBridgeTurn(KEY, { reason: 'atMention' });
    assert.equal((await interrupted).status, 409);
    assert.equal((await wait(1)).status, 200);
  });
});

await test('收尾同时申请在场或主动离段，拒绝无效意图不结账', async () => {
  await withHarness(async ({ h, st, server }) => {
    h.openBridgeTurn(KEY);
    const finish = (purpose, terminal = 'replied') => post(server, '/api/turn/finish', {
      key: KEY, terminal, presence: { purpose, actorId: 'guest' },
    }, { token: st.agentToken });
    assert.equal((await finish('unknown')).status, 400);
    assert.equal((await finish('observe', 'deferred')).status, 400);
    assert.equal((await finish('reply')).status, 200);
    assert.equal(st.presence.actorId, 'guest');
    h.openBridgeTurn(KEY);
    assert.equal((await finish('leave')).status, 200);
    assert.equal(st.presence.closeReason, 'leave');
    assert.equal(h.wakeScheduler.stateOf(KEY).runId, 0);
  });
});

if (failures > 0) {
  console.error(`presence: ${tests - failures}/${tests} passed`);
  process.exitCode = 1;
} else {
  console.log(`presence: ${tests}/${tests} passed`);
}
