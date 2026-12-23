// /api/inbox/snapshot：事件流读取、since 钳到已交付游标、truncated 与游标推进。
import assert from 'node:assert/strict';
import http from 'node:http';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const GROUP = 456;
const KEY = `qq:group:${GROUP}`;
const SELF = 999999;
let failures = 0;
let tests = 0;

const text = (value) => ({ type: 'text', data: { text: value } });
const groupMsg = (id, body) => ({
  post_type: 'message',
  message_type: 'group',
  group_id: GROUP,
  user_id: 777,
  self_id: SELF,
  message_id: id,
  time: Math.floor(Date.now() / 1000),
  message: [text(body)],
  raw_message: body,
  sender: { user_id: 777, card: '群友', nickname: '群友' },
});

async function test(name, run, options) {
  tests++;
  const h = await bridgeHarness(options);
  h.setMode('reserved2');
  const st = h.getSocialV2State(KEY);
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  const snapshot = (body, { token = st.agentToken } = {}) => new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: server.address().port,
      path: '/api/inbox/snapshot',
      method: 'POST',
      headers: { 'x-console-token': 'fixture-console-token', 'content-type': 'application/json', ...(token ? { 'x-agent-token': token } : {}) },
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
  try { await run({ h, st, snapshot }); console.log('PASS', name); }
  catch (error) { failures++; console.error('FAIL', name, error.stack); }
  finally { await new Promise((resolve) => server.close(resolve)); await h.close(); }
}

await test('空会话返回空数组与零水位', async ({ snapshot }) => {
  const res = await snapshot({ key: KEY });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.deepEqual(res.json.messages, []);
  assert.equal(res.json.readThroughSeq, 0);
  assert.equal(res.json.truncated, false);
});

await test('limit 截断后返回 truncated，第二次从未交付处继续', async ({ h, snapshot }) => {
  for (const [id, line] of [[9001, '第一句'], [9002, '第二句'], [9003, '第三句']]) {
    await h.handleIncoming('group', GROUP, groupMsg(id, line), h.cfg);
  }
  const first = await snapshot({ key: KEY, limit: 2 });
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.deepEqual(first.json.messages.map((m) => m.seq), [1, 2], '第一次只给前两条');
  assert.equal(first.json.truncated, true, '还有没给完的事件必须标记截断');
  assert.equal(first.json.readThroughSeq, 2, '水位跟着已展示的连续事件走');
  assert.deepEqual(first.json.messages[0].body, [{ type: 'text', text: '第一句' }]);
  assert.equal(first.json.messages[0].kind, 'message');
  assert.deepEqual(first.json.messages[0].actor, { id: '777', name: '群友' });

  const second = await snapshot({ key: KEY });
  assert.deepEqual(second.json.messages.map((m) => m.seq), [3], '第二次从已交付游标之后开始');
  assert.equal(second.json.truncated, false);
  assert.equal(second.json.readThroughSeq, 3);
});

await test('快照中的 @自己和引用自己携带指向，普通聊天和 @别人没有', async ({ h, snapshot }) => {
  h.bot.request = async (action, params) => ({
    status: 'ok', retcode: 0,
    data: action === 'get_msg'
      ? { ...groupMsg(params.message_id, '原话'), user_id: SELF, sender: {user_id: SELF} }
      : { user_id: params.user_id, nickname: '其他成员' },
  });
  for (const [id, segment] of [
    [9051, {type: 'at', data: {qq: SELF}}],
    [9052, {type: 'reply', data: {id: '8800'}}],
    [9053, {type: 'at', data: {qq: '987'}}],
    [9054, text('[CQ:at,qq=999999]')],
  ]) {
    await h.handleIncoming('group', GROUP, { ...groupMsg(id, '早安'), message: [segment, text('早安')] }, h.cfg);
  }
  const res = await snapshot({ key: KEY });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.messages.map(m => [m.directed, m.mentions]), [
    [true, ['self']], [true, ['self']], [undefined, undefined], [undefined, undefined],
  ]);
});

await test('since 早于已交付游标时被钳制，不会重复投递', async ({ h, snapshot }) => {
  for (const [id, line] of [[9101, '甲'], [9102, '乙']]) {
    await h.handleIncoming('group', GROUP, groupMsg(id, line), h.cfg);
  }
  await snapshot({ key: KEY });
  const clamped = await snapshot({ key: KEY, since: 0 });
  assert.deepEqual(clamped.json.messages, [], 'since=0 不能重放已交付事件');
  assert.equal(clamped.json.truncated, false);
});

await test('非法 since 与鉴权失败都在入口拒绝', async ({ h, snapshot }) => {
  const bad = await snapshot({ key: KEY, since: -1 });
  assert.equal(bad.status, 400);
  assert.match(String(bad.json.error), /since 必须是非负安全整数/);
  const missing = await snapshot({ key: KEY }, { token: '' });
  assert.equal(missing.status, 403);
  assert.match(String(missing.json.error), /agent token/);
  const wrong = await snapshot({ key: KEY }, { token: 'not-a-token' });
  assert.equal(wrong.status, 403);
});

await test('能力位默认关闭时 403', async ({ snapshot }) => {
  const res = await snapshot({ key: KEY });
  assert.equal(res.status, 403);
  assert.match(String(res.json.error), /inbox_snapshot/);
}, { actions: { inbox: false } });

console.log(`inbox snapshot: ${tests - failures}/${tests} passed`);
process.exit(failures ? 1 : 0);
