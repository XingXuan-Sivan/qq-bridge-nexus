// 控制台「会话与审批」页的决定通道：看得见、点得动、点完状态一致。
//
// 端点是 POST /api/approvals/:id/decide；决定与 QQ 回复走同一个 decideApproval，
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

    const decided = await call(port, `/api/approvals/${entry.id}/decide`, { method: 'POST', body: { decision: 'allow' } });
    assert.equal(decided.status, 200, decided.body);
    assert.equal(decided.json.ok, true);
    assert.equal(decided.json.state, 'allowed');
    await settle();
    assert.equal(h.calls.responds.length, 1, '回执只发一次');
    assert.equal(h.calls.responds[0].eventId, 'ev1');
    assert.equal(h.calls.responds[0].outcome.value, 'allowed-once');

    const again = await call(port, `/api/approvals/${entry.id}/decide`, { method: 'POST', body: { decision: 'deny' } });
    assert.equal(again.status, 409);
    assert.equal(again.json.error, 'already-settled');
    assert.equal(again.json.state, 'allowed', '409 带回当前状态供页面刷新');
    await settle();
    assert.equal(h.calls.responds.length, 1, '重复点不会二次下发');

    const after = await call(port, '/api/pending');
    assert.equal(
      after.json.pending.some((x) => x.kind === 'approval' && x.approvalId === entry.id),
      false,
      '处理完的审批不再留在挂起列表（历史走 /api/approvals）',
    );
    const history = await call(port, '/api/approvals?limit=50');
    const record = history.json.approvals.find((x) => x.id === entry.id);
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

    const bad = await call(port, `/api/approvals/${entry.id}/decide`, { method: 'POST', body: { decision: 'maybe' } });
    assert.equal(bad.status, 400);
    assert.equal(h.calls.responds.length, 0, '非法决定不下发任何回执');

    const missing = await call(port, '/api/approvals/999/decide', { method: 'POST', body: { decision: 'allow' } });
    assert.equal(missing.status, 404);

    const denied = await call(port, `/api/approvals/${entry.id}/decide`, { method: 'POST', body: { decision: 'deny' } });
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
    const res = await call(port, `/api/approvals/${entry.id}/decide`, { method: 'POST', body: { decision: 'allow' } });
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
    const res = await call(port, `/api/approvals/${entry.id}/decide`, {
      method: 'POST',
      headers: { 'x-agent-call': '1', 'x-agent-token': token, 'x-console-token': '' },
      body: { decision: 'allow' },
    });
    assert.ok([401, 403].includes(res.status), `AI 的令牌拿不到决定通道：${res.body}`);
    assert.equal(h.calls.responds.length, 0);  } finally {
    server.close();
  }
});

test('类型表、审批设置与清空记录：设置落配置，清空只清已处理的', async () => {
  const h = await bridgeHarness();
  h.setMode('reserved2');
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise((r) => server.once('listening', r));
  const port = server.address().port;
  try {
    const types = await call(port, '/api/approvals/types');
    assert.deepEqual(types.json.types.map((t) => t.id), ['agent-operation', 'system-request']);
    assert.equal(types.json.types[1].label, '系统请求');

    const before = await call(port, '/api/approvals/settings');
    assert.deepEqual(before.json.settings.targets, ['requester', 'owner', 'admins']);

    const locked = await call(port, '/api/approvals/settings', { method: 'POST', body: { targets: [] } });
    assert.equal(locked.status, 400, '目标为空等于让审批死锁，必须拒');

    const typo = await call(port, '/api/approvals/settings', { method: 'POST', body: { targets: ['everyone'] } });
    assert.equal(typo.status, 400);

    const saved = await call(port, '/api/approvals/settings', { method: 'POST', body: { notify: false, targets: ['owner'], timeoutMin: 9 } });
    assert.equal(saved.status, 200, saved.body);
    assert.equal(saved.json.settings.timeoutMin, 9);
    assert.equal(h.cfg.approvals.notify, false, '写回运行时配置，不用重启');
    assert.equal(h.cfg.approvals.targets.join(','), 'owner');

    const sid = await h.ensureSession(KEY);
    const pendingEntry = openApproval(h, sid, 'ev6');
    const settled = openApproval(h, sid, 'ev7');
    await call(port, `/api/approvals/${settled.id}/decide`, { method: 'POST', body: { decision: 'deny' } });
    await settle();

    const cleared = await call(port, '/api/approvals/clear', { method: 'POST' });
    assert.equal(cleared.json.ok, true);
    assert.equal(cleared.json.removed, 1, '只有一条已处理记录');
    assert.ok(cleared.json.removed >= 1);

    const history = await call(port, '/api/approvals?limit=50');
    assert.equal(history.json.approvals.length, 0, '清空后历史为空');
    const pending = await call(port, '/api/pending');
    assert.ok(pending.json.pending.some((x) => x.approvalId === pendingEntry.id), '挂起的审批不受清空影响');
  } finally {
    server.close();
  }
});
