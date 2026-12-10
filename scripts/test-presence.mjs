// 在场窗口：申请 / 取消 / 收尾闸门 / 续窗上限 / 令牌门。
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
    const opened = await post(server, '/api/presence/request', { key: KEY, purpose: 'reply', quietMs: 1000 }, { token: st.agentToken });
    assert.equal(opened.status, 200, JSON.stringify(opened.json));
    assert.equal(opened.json.ok, true);
    assert.equal(opened.json.purpose, 'reply');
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

await test('observe 闸门只拦一次：第一次 403 带剩余毫秒，第二次放行', async () => {
  await withHarness(async ({ h, st, server }) => {
    h.openBridgeTurn(KEY, { reason: 'atMention' });
    const opened = await post(server, '/api/presence/request', { key: KEY, purpose: 'observe', quietMs: 60000 }, { token: st.agentToken });
    assert.equal(opened.status, 200);
    assert.equal(opened.json.purpose, 'observe');

    const first = await post(server, '/api/turn/finish', { key: KEY, terminal: 'silent' }, { token: st.agentToken });
    assert.equal(first.status, 403);
    assert.equal(first.json.code, 'presence_observe_pending');
    assert.ok(first.json.quietRemainingMs > 0);
    assert.ok(String(first.json.hint || '').length > 0);

    const second = await post(server, '/api/turn/finish', { key: KEY, terminal: 'silent' }, { token: st.agentToken });
    assert.equal(second.status, 200);
    assert.equal(second.json.ok, true);
  });
});

await test('reply 窗口不拦 silent 收尾，并随收尾关窗', async () => {
  await withHarness(async ({ h, st, server }) => {
    h.openBridgeTurn(KEY, { reason: 'atMention' });
    await post(server, '/api/presence/request', { key: KEY, purpose: 'reply', quietMs: 60000 }, { token: st.agentToken });
    const done = await post(server, '/api/turn/finish', { key: KEY, terminal: 'silent' }, { token: st.agentToken });
    assert.equal(done.status, 200);
    const sessions = await get(server, '/api/sessions');
    assert.equal(entryOf(sessions.json).presence, null);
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

if (failures > 0) {
  console.error(`presence: ${tests - failures}/${tests} passed`);
  process.exitCode = 1;
} else {
  console.log(`presence: ${tests}/${tests} passed`);
}
