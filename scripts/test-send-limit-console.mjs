// 发言上限归平台调度段（平台详情 › 调度机制 › 预算）：被拦时 AI 知道、控制台看得见，
// 改平台调度配置后马上生效；全局配置页只留只读的拦截计数，不再有第二处可写。
// 全部离线、假数据（夹具里的假号 123 / 456）。
import test from 'node:test';
import assert from 'node:assert/strict';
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

test('① 被发言上限拦下：AI 知道原因、控制台看得见、改平台调度后马上生效', async () => {
  // 出站统一由准入层的本轮许可把关（src/session/admission.mjs checkSend），所以这里先
  // 开一轮操作者回合：单测不能靠旧「模式放行」白名单，那层已随统一会话模型删除。
  const h = await bridgeHarness({
    // 发言上限现在只在平台调度段的 budget 里；拟人等待归调度段：这些用例只关心上限，先把等待关掉。
    scheduling: { pacing: { replyDelayMs: { min: 0, max: 0 } }, budget: { sendPerMinute: 2, sendPerHour: 60 } },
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

    // 唯一可写处：平台调度段的预算。PUT 之后同一个桥接实例马上改口径。
    const view = (await call(port, '/api/platforms/qq/scheduling')).json;
    assert.equal(view.ok, true, '调度页能读');
    assert.equal(view.values['budget.sendPerMinute'], 2, '读到的就是平台档案里的值');
    const saved = await call(port, '/api/platforms/qq/scheduling', {
      method: 'PUT',
      body: { preset: view.preset, values: { ...view.values, 'budget.sendPerMinute': 10, 'budget.sendPerHour': 100 } },
    });
    assert.equal(saved.status, 200, saved.body);
    assert.equal(saved.json.values['budget.sendPerMinute'], 10);
    assert.notEqual((await send('五')).status, 429, '改了平台调度里的上限马上生效');
  } finally {
    await new Promise((r) => server.close(r));
    await h.close();
  }
});

test('② 控制台：全局配置页只剩只读说明，发言上限在平台的调度页里改', () => {
  const html = readConsoleSource();
  // 旧设置项与旧接口都下线：不留第二处可写。
  assert.doesNotMatch(html, /data-overview-fields="sendLimit"/);
  assert.doesNotMatch(html, /id="sendLimitMin"|id="sendLimitHour"|name: 'sendLimitMin'/);
  assert.doesNotMatch(html, /\/api\/config\/send-limit/);
  assert.doesNotMatch(html, /sendLimitSection/);
  // 只读的拦截计数还在（状态刷新时更新），并说明去哪改。
  assert.match(html, /id="sendLimitHits"/);
  assert.match(html, /renderSendLimitHits\(s\.sendLimit\)/, '状态刷新时显示被拦次数');
  assert.match(html, /调度机制/, '说明指向平台详情的调度机制页');
  // 调度页的字段由后端 spec 下发（预算组），页面不自带一份键表。
  assert.match(html, /预算/, '说明里点明在「预算」组');
  assert.match(html, /mountSchedulingPanel/, '调度面板按平台挂载');
});
