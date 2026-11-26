// 发言上限放到控制台里能直接改，被拦时看得见。全部离线、假数据（夹具里的假号 123 / 456）。
//   ① 端到端：超过每分钟上限 → AI 收到 429 和说明（是桥接的上限、不是 QQ 的）；日志只记一次、控制台状态里有最近 24 小时的次数；
//      控制台改上限后马上生效；AI 的令牌拿不到这份状态；
//   ② 控制台：总览页有「发言上限」卡片。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import { readConsoleSource } from './console-source.mjs';

const GROUP = 'qq:group:456';
const CONSOLE = { 'x-console-token': 'fixture-console-token' };
function call(port, pathname, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers: { 'content-type': 'application/json', ...CONSOLE, ...headers } }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(data); } catch {} resolve({ status: res.statusCode, json, body: data }); });
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

test('① 被发言上限拦下：AI 知道原因、控制台看得见、改了马上生效', async () => {
  // 出站统一由准入层的本轮许可把关（src/session/admission.mjs checkSend），所以这里先
  // 开一轮操作者回合：单测不能靠旧「模式放行」白名单，那层已随统一会话模型删除。
  const h = await bridgeHarness({
    config: { limits: { send: { maxSendPerMinute: 2, maxSendPerHour: 60 } } },
    // 拟人等待归调度段：这些用例只关心上限，先把等待关掉。
    scheduling: { pacing: { replyDelayMs: { min: 0, max: 0 } } },
  });
  h.setMode('reserved2');
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise((r) => server.once('listening', r));
  const port = server.address().port;
  try {
    await h.ensureSession(GROUP);
    const token = h.getSocialV2State(GROUP).agentToken;
    assert.equal(h.openTurn(GROUP, { operator: true }).ok, true, '先签一张本轮许可');
    const send = (text) => call(port, '/api/outbox/say', { method: 'POST', headers: { 'x-agent-call': '1', 'x-agent-token': token }, body: { key: GROUP, token, messages: [text] } });

    assert.equal((await call(port, '/api/status')).json.sendLimit, null, '没被拦过');
    for (const t of ['一', '二']) assert.notEqual((await send(t)).status, 429, `第 ${t} 条能发`);
    const third = await send('三');
    assert.equal(third.status, 429, '超过每分钟 2 条');
    assert.match(third.json.error, /桥接的发言上限，不是 QQ 的限制/, 'AI 知道是哪一层拦的');
    await send('四');

    const st = (await call(port, '/api/status')).json.sendLimit;
    assert.equal(st.count, 2, '控制台看得到最近 24 小时被拦了几次');
    assert.equal(st.lastKey, GROUP);
    assert.equal(h.sendLimitSummaryV2().count, 2);
    const asAgent = await call(port, '/api/status', { headers: { 'x-agent-call': '1', 'x-agent-token': token } });
    assert.equal(asAgent.json.sendLimit, undefined, 'AI 拿不到这份状态');

    const saved = await call(port, '/api/config/send-limit', { method: 'POST', body: { maxSendPerMinute: 10, maxSendPerHour: 100 } });
    assert.equal(saved.status, 200, saved.body);
    assert.equal(saved.json.send.maxSendPerMinute, 10);
    assert.notEqual((await send('五')).status, 429, '改了上限马上生效');
  } finally {
    await new Promise((r) => server.close(r));
    await h.close();
  }
});

test('② 控制台：全局配置页有「发言上限」分组，保存走页面级保存条', () => {
  const html = readConsoleSource();
  assert.match(html, /data-overview-fields="sendLimit"/);
  const hasId = (id) => html.includes(`id="${id}"`) || html.includes(`name: '${id}'`) || html.includes(`id: '${id}'`);
  // 发言上限不再有独立保存按钮：并入配置页的页面级保存条（saveLimitSection → createSaveBar）。
  for (const id of ['sendLimitMin', 'sendLimitHour', 'sendLimitMsg', 'sendLimitHits']) assert.ok(hasId(id), id);
  assert.match(html, /sendLimitSection/);
  assert.match(html, /renderSendLimitHits\(s\.sendLimit\)/, '状态刷新时显示被拦次数');
});
