// 隔离桥接验证减速、真实出站顺序、面板统计与热更新。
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

test('① 分钟阈值只减速，面板热更新后长任务超过 240 批仍全部送达', async () => {
  // 出站统一由准入层的本轮许可把关（src/session/admission.mjs checkSend），所以这里先
  // 开一轮操作者回合：单测不能靠旧「模式放行」白名单，那层已随统一会话模型删除。
  const h = await bridgeHarness({
    scheduling: { pacing: { replyDelayMs: { min: 0, max: 0 } }, budget: { sendPerMinute: 3, sendDelayCapMs: 400 } },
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

    assert.equal((await call(port, '/api/status')).json.sendLimit, undefined, '全局状态里不再有这份统计');
    for (const text of ['一', '二', '三', '四']) {
      const reply = await send(text);
      assert.equal(reply.status, 200, reply.body);
      assert.equal(reply.json.queued, true);
    }
    await h.flushOutbox();
    assert.deepEqual(h.calls.outbound.map(row => row.text), ['一', '二', '三', '四']);
    const st = h.sendLimitStatsOf('qq');
    assert.equal(st.slowed, 2);
    assert.equal(st.lastKey, GROUP);
    const asAgent = await call(port, '/api/status', { headers: { 'x-agent-call': '1', 'x-agent-token': token } });
    assert.equal(asAgent.json.sendLimit, undefined, 'AI 拿不到这份状态');

    // 唯一可写处：平台调度段的预算。PUT 之后同一个桥接实例马上改口径。
    const view = (await call(port, '/api/platforms/qq/scheduling')).json;
    assert.equal(view.ok, true, '调度页能读');
    assert.equal(view.values['budget.sendPerMinute'], 3, '读到的就是平台档案里的值');
    const fields = view.spec.map(item => item.name);
    assert.ok(fields.includes('budget.sendDelayCapMs'));
    assert.ok(!fields.includes('budget.sessionSendPerHour') && !fields.includes('budget.proactivePerHour'));
    const hint = view.spec.find(item => item.name === 'section.budget').hint;
    assert.match(hint, /减速 2 次.*达到分钟减速阈值/);
    assert.doesNotMatch(hint, /240 批|异常保护/);
    const saved = await call(port, '/api/platforms/qq/scheduling', {
      method: 'PUT',
      body: { preset: view.preset, values: { ...view.values, 'budget.sendPerMinute': 10, 'budget.sendDelayCapMs': 0 } },
    });
    assert.equal(saved.status, 200, saved.body);
    assert.equal(saved.json.values['budget.sendPerMinute'], 10);
    assert.equal((await send('五')).status, 200);
    await h.flushOutbox();
    assert.equal(h.calls.outbound.at(-1).text, '五');
    assert.equal(h.sendLimitStatsOf('qq').slowed, 2);

    // 模拟长任务连续回报进度。用上面的热更新关闭等待，实际跑过原先的平台小时边界。
    const progress = Array.from({ length: 241 }, (_, i) => '任务进度 ' + (i + 1));
    for (const text of progress) {
      const res = await send(text);
      assert.equal(res.status, 200, res.body);
      assert.equal(res.json.queued, true);
    }
    await h.flushOutbox();
    assert.deepEqual(h.calls.outbound.slice(5).map(row => row.text), progress);
    assert.equal(h.sendLimitStatsOf('qq').slowed, 2);
  } finally {
    await new Promise((r) => server.close(r));
    await h.close();
  }
});

test('② 控制台：全局配置页不再有发言上限卡，字段与减速统计都在平台调度页里', () => {
  const html = readConsoleSource();
  // 旧卡片、旧计数、旧接口全部下线：不留第二处显示或可写。
  assert.doesNotMatch(html, /id="sendLimitHits"/);
  assert.doesNotMatch(html, /renderSendLimitHits/);
  assert.doesNotMatch(html, /title: '发言上限'/);
  assert.doesNotMatch(html, /data-overview-fields="sendLimit"/);
  assert.doesNotMatch(html, /\/api\/config\/send-limit/);
  // 字段与「最近 24 小时减速情况」都由平台调度页承载（spec 由后端下发，页面不自带键表）。
  assert.match(html, /mountSchedulingPanel/, '调度面板按平台挂载');
});
