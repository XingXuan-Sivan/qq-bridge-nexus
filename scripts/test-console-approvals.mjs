// 控制台「会话与审批」页的决定通道：看得见、点得动、点完状态一致。
//
// 端点是 POST /api/requests/:id/decide；决定与 QQ 回复走同一个 decideApproval，
// 所以这里断言的不只是 HTTP 码，还有「执行体真的收到了回执」和「第二次点不会重复下发」。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const OWNER = 123;
const KEY = `qq:private:${OWNER}`;
const CONSOLE = { 'x-console-token': 'fixture-console-token' };

function call(port, pathname, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: pathname, method, headers: { 'content-type': 'application/json', ...CONSOLE, ...headers } },
      (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => { let json = null; try { json = JSON.parse(data); } catch {} resolve({ status: res.statusCode, json, body: data }); });
      },
    );
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

const settle = () => new Promise((r) => setTimeout(r, 20));

/** 登记一条审批：先让适配层记住这次请求（线上由 $events 帧驱动），再进总线。 */
function openApproval(h, sid, eventId, { toolName = 'pwsh', sessionId } = {}) {
  h.agentEvents.requestEvent({ type: 'approval/requested', clientId: 'k', sessionId: sid, eventId, toolName });
  return h.ext.approvals.open({
    sessionKey: KEY, sessionId: sessionId ?? sid, ref: { instance: 'dsh', requestId: eventId }, requestId: eventId, toolName,
  }).entry;
}

test('控制台能列出待审批、点通过后执行体收到回执，重复点不再下发', async () => {
  const h = await bridgeHarness();
  h.setMode('reserved2');
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise((r) => server.once('listening', r));
  const port = server.address().port;
  try {
    const sid = await h.ensureSession(KEY);
    const entry = openApproval(h, sid, 'ev1');

    const listed = await call(port, '/api/pending');
    const row = listed.json.pending.find((x) => x.kind === 'approval' && x.approvalId === entry.id);
    assert.ok(row, '待审批列表里带编号');
    assert.equal(row.state, 'pending');
    assert.equal(row.toolName, 'pwsh');
    assert.equal(row.key, KEY, '行里带会话 key，页面不用再查');
    assert.equal(row.expiresAt > row.createdAt, true);

    const decided = await call(port, `/api/requests/${entry.id}/decide`, { method: 'POST', body: { decision: 'allow' } });
    assert.equal(decided.status, 200, decided.body);
    assert.equal(decided.json.ok, true);
    assert.equal(decided.json.state, 'allowed');
    await settle();
    assert.equal(h.calls.responds.length, 1, '回执只发一次');
    assert.equal(h.calls.responds[0].eventId, 'ev1');
    assert.equal(h.calls.responds[0].outcome.value, 'allowed-once');

    const again = await call(port, `/api/requests/${entry.id}/decide`, { method: 'POST', body: { decision: 'deny' } });
    assert.equal(again.status, 409);
    assert.equal(again.json.error, 'already-settled');
    assert.equal(again.json.state, 'allowed', '409 带回当前状态供页面刷新');
    await settle();
    assert.equal(h.calls.responds.length, 1, '重复点不会二次下发');

    const after = await call(port, '/api/pending');
    assert.equal(
      after.json.pending.some((x) => x.kind === 'approval' && x.approvalId === entry.id),
      false,
      '处理完的审批不再留在挂起列表（历史走 /api/requests）',
    );
    const history = await call(port, '/api/requests?limit=50');
    const record = history.json.requests.find((x) => x.id === entry.id);
    assert.ok(record, '已处理记录能读回，页面的「审批者」列才有数据');
    assert.equal(record.state, 'allowed');
    assert.equal(record.settledBy.by.kind, 'console', '审批者列要知道是谁批的');
  } finally {
    server.close();
  }
});

test('控制台拒绝同样生效；未知编号与非法决定分别 404 / 400', async () => {
  const h = await bridgeHarness();
  h.setMode('reserved2');
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise((r) => server.once('listening', r));
  const port = server.address().port;
  try {
    const sid = await h.ensureSession(KEY);
    const entry = openApproval(h, sid, 'ev2', { toolName: 'write' });

    const bad = await call(port, `/api/requests/${entry.id}/decide`, { method: 'POST', body: { decision: 'maybe' } });
    assert.equal(bad.status, 400);
    assert.equal(h.calls.responds.length, 0, '非法决定不下发任何回执');

    const missing = await call(port, '/api/requests/999/decide', { method: 'POST', body: { decision: 'allow' } });
    assert.equal(missing.status, 404);

    const denied = await call(port, `/api/requests/${entry.id}/decide`, { method: 'POST', body: { decision: 'deny' } });
    assert.equal(denied.status, 200);
    assert.equal(denied.json.state, 'denied');
    await settle();
    assert.equal(h.calls.responds[0].outcome.value, 'rejected');
  } finally {
    server.close();
  }
});

test('会话已失效的审批：控制台点通过也不会执行，直接 409 outdated', async () => {
  const h = await bridgeHarness();
  h.setMode('reserved2');
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise((r) => server.once('listening', r));
  const port = server.address().port;
  try {
    const sid = await h.ensureSession(KEY);
    const entry = openApproval(h, sid, 'ev3', { sessionId: 'not-current' });
    const res = await call(port, `/api/requests/${entry.id}/decide`, { method: 'POST', body: { decision: 'allow' } });
    assert.equal(res.status, 409);
    assert.equal(res.json.error, 'outdated');
    assert.equal(res.json.state, 'outdated');
    await settle();
    assert.ok(!h.calls.responds.some((r) => r.outcome?.value === 'allowed-once'), '不会放行');
  } finally {
    server.close();
  }
});

test('决定通道只对控制台开放：AI 的令牌拿不到', async () => {  const h = await bridgeHarness();
  h.setMode('reserved2');
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise((r) => server.once('listening', r));
  const port = server.address().port;
  try {
    const sid = await h.ensureSession(KEY);
    const entry = openApproval(h, sid, 'ev4');
    const token = h.getSocialV2State(KEY)?.agentToken;
    assert.ok(token, '会话有 agent 令牌');
    const res = await call(port, `/api/requests/${entry.id}/decide`, {
      method: 'POST',
      headers: { 'x-agent-call': '1', 'x-agent-token': token, 'x-console-token': '' },
      body: { decision: 'allow' },
    });
    assert.ok([401, 403].includes(res.status), `AI 的令牌拿不到决定通道：${res.body}`);
    assert.equal(h.calls.responds.length, 0);  } finally {
    server.close();
  }
});

test('控制台作答提问：部分作答仍是挂起，答完才结算并回执', async () => {
  const h = await bridgeHarness();
  h.setMode('reserved2');
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise((r) => server.once('listening', r));
  const port = server.address().port;
  try {
    const sid = await h.ensureSession(KEY);
    const received = [];
    const opened = h.ext.approvals.open({
      type: 'question',
      origin: 'agent',
      sessionKey: KEY,
      sessionId: sid,
      title: '发布前想确认两件事',
      questions: [
        { id: 'q1', question: '目标环境是哪个？', options: [{ label: '测试' }, { label: '生产' }] },
        { id: 'q2', question: '要不要先备份？', options: [{ label: '要' }, { label: '不要' }] },
      ],
      respond: (payload) => { received.push(payload); },
    });
    const entry = opened.entry;

    const listed = await call(port, '/api/pending');
    const row = listed.json.pending.find((x) => x.kind === 'question' && x.approvalId === entry.id);
    assert.ok(row, '提问也出现在待处理列表');
    assert.equal(row.type, 'question');
    assert.equal(row.typeLabel, '提问');
    assert.deepEqual(row.questions.map((q) => q.id), ['q1', 'q2']);
    assert.deepEqual(row.numbering.map((n) => n.labels.join('')), ['12', 'AB'], '序号由后端生成：第一问数字、第二问字母');

    const half = await call(port, `/api/requests/${entry.id}/answer`, {
      method: 'POST',
      body: { answers: [{ id: 'q1', selected: ['测试'], custom: '' }] },
    });
    assert.equal(half.status, 200, half.body);
    assert.equal(half.json.complete, false, '只答了一问，请求仍挂起');
    assert.deepEqual(half.json.missing, ['q2']);
    assert.equal(h.ext.approvals.get(entry.id).state, 'pending');

    const rest = await call(port, `/api/requests/${entry.id}/answer`, {
      method: 'POST',
      body: { answers: [{ id: 'q2', selected: [], custom: '要，先备份' }] },
    });
    assert.equal(rest.status, 200, rest.body);
    assert.equal(rest.json.complete, true);
    await settle();
    assert.equal(h.ext.approvals.get(entry.id).state, 'allowed');
    assert.equal(received.length, 1, '答完才回执一次');
    assert.equal(received[0].answers.length, 2);
    assert.equal(received[0].answers[0].selected.join(','), '测试', 'VM 里造的数组原型不同，deepEqual 会失败');
    assert.equal(received[0].answers[1].custom, '要，先备份');

    const again = await call(port, `/api/requests/${entry.id}/answer`, {
      method: 'POST',
      body: { answers: [{ id: 'q1', selected: ['生产'], custom: '' }] },
    });
    assert.equal(again.status, 409, '答完的请求不能再改');
    const history = await call(port, '/api/requests?limit=50');
    const record = history.json.requests.find((x) => x.id === entry.id);
    assert.ok(record, '记录里能查到这条提问');
    assert.equal(record.type, 'question');
    assert.equal(record.answers.length, 2);
  } finally {
    server.close();
  }
});

test('类型表、请求设置与清空记录：设置落配置，清空只清已处理的', async () => {
  const h = await bridgeHarness();
  h.setMode('reserved2');
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise((r) => server.once('listening', r));
  const port = server.address().port;
  try {
    const types = await call(port, '/api/requests/types');
    assert.deepEqual(types.json.types.map((t) => t.id), ['agent-operation', 'system-request', 'question']);
    assert.equal(types.json.types[1].label, '系统请求');
    assert.equal(types.json.types[2].label, '提问');

    const before = await call(port, '/api/requests/settings');
    assert.deepEqual(before.json.settings.targets, ['requester', 'owner', 'admins']);

    const locked = await call(port, '/api/requests/settings', { method: 'POST', body: { targets: [] } });
    assert.equal(locked.status, 400, '目标为空等于让审批死锁，必须拒');

    const typo = await call(port, '/api/requests/settings', { method: 'POST', body: { targets: ['everyone'] } });
    assert.equal(typo.status, 400);

    const saved = await call(port, '/api/requests/settings', { method: 'POST', body: { notify: false, targets: ['owner'], timeoutMin: 9 } });
    assert.equal(saved.status, 200, saved.body);
    assert.equal(saved.json.settings.timeoutMin, 9);
    assert.equal(h.cfg.approvals.notify, false, '写回运行时配置，不用重启');
    assert.equal(h.cfg.approvals.targets.join(','), 'owner');

    const sid = await h.ensureSession(KEY);
    const pendingEntry = openApproval(h, sid, 'ev6');
    const settled = openApproval(h, sid, 'ev7');
    await call(port, `/api/requests/${settled.id}/decide`, { method: 'POST', body: { decision: 'deny' } });
    await settle();

    const cleared = await call(port, '/api/requests/clear', { method: 'POST' });
    assert.equal(cleared.json.ok, true);
    assert.equal(cleared.json.removed, 1, '只有一条已处理记录');
    assert.ok(cleared.json.removed >= 1);

    const history = await call(port, '/api/requests?limit=50');
    assert.equal(history.json.requests.length, 0, '清空后历史为空');
    const pending = await call(port, '/api/pending');
    assert.ok(pending.json.pending.some((x) => x.approvalId === pendingEntry.id), '挂起的审批不受清空影响');
  } finally {
    server.close();
  }
});
