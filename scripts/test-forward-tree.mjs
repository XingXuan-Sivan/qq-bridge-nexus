// 合并转发的一次读取：按 config.forward 的深度 / 条数 / 字符预算递归展开。
// 这里钉三件事：①外层与嵌套层都出现；②深度到 maxDepth 就停；③全树共享字符预算。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const KEY = 'qq:group:456';
const CONSOLE = { 'x-console-token': 'fixture-console-token' };

const TREES = {
  outer: {
    messages: [{
      sender: { nickname: '甲', user_id: '1001' },
      time: 1700000000,
      message_id: 'm1',
      message: [{ type: 'text', data: { text: '外层正文' } }, { type: 'forward', data: { id: 'f2' } }],
    }],
  },
  f2: {
    messages: [{
      sender: { nickname: '乙', user_id: '1002' },
      time: 1700000001,
      message_id: 'm2',
      message: [{ type: 'text', data: { text: '第二层正文' } }, { type: 'node', data: { res_id: 'f3' } }],
    }],
  },
  f3: {
    messages: [{
      sender: { nickname: '丙', user_id: '1003' },
      time: 1700000002,
      message_id: 'm3',
      message: [{ type: 'text', data: { text: '第三层正文' } }],
    }],
  },
};

function call(port, pathname, token) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: pathname,
      method: 'GET',
      headers: { 'content-type': 'application/json', ...CONSOLE, 'x-agent-token': token },
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch {}
        resolve({ status: res.statusCode, json, body: data });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

async function withServer(config, run) {
  const h = await bridgeHarness({
    config,
    botRequest: async (action, params) => {
      if (action === 'get_forward_msg') {
        const tree = TREES[String(params?.id ?? '')];
        return tree ? { status: 'ok', retcode: 0, data: tree } : { status: 'failed', retcode: 100, data: null };
      }
      return { status: 'ok', retcode: 0, data: {} };
    },
  });
  h.setMode('reserved2');
  h.ensureSession(KEY);
  // 可见性：端点只允许读本会话确实收到过的转发 id。
  const st = h.getSocialV2State(KEY);
  st.recentMessages.push({ seq: 1, messageId: '1', forwardIds: ['outer'], text: '收到一条转发' });
  const token = st.agentToken;
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise((r) => server.once('listening', r));
  try {
    return await run(server.address().port, token, h);
  } finally {
    await new Promise((r) => server.close(r));
    await h.close();
  }
}

test('① 默认深度 2：外层 + 第二层，第三层不展开', async () => {
  await withServer({}, async (port, token) => {
    const r = await call(port, `/api/socialV2/forward-message?key=${encodeURIComponent(KEY)}&id=outer`, token);
    assert.equal(r.status, 200, r.body);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.messages.length, 1);
    assert.equal(r.json.level, 1);
    assert.equal(r.json.messages[0].text, '外层正文[转发]');
    const nested = r.json.messages[0].nested;
    assert.equal(nested.length, 1);
    assert.equal(nested[0].id, 'f2');
    assert.equal(nested[0].level, 2);
    assert.equal(nested[0].messages[0].text, '第二层正文[转发]');
    assert.equal(nested[0].messages[0].nested, undefined, '默认 maxDepth=2，第三层不再展开');
  });
});

test('② maxDepth=3 时第三层也展开', async () => {
  await withServer({ forward: { maxDepth: 3, maxMessages: 10, maxCharsPerMessage: 500, totalChars: 6000 } }, async (port, token) => {
    const r = await call(port, `/api/socialV2/forward-message?key=${encodeURIComponent(KEY)}&id=outer`, token);
    assert.equal(r.status, 200, r.body);
    const second = r.json.messages[0].nested[0];
    const third = second.messages[0].nested;
    assert.equal(third.length, 1);
    assert.equal(third[0].id, 'f3');
    assert.equal(third[0].messages[0].text, '第三层正文');
    assert.equal(third[0].level, 3);
  });
});

test('③ 字符预算全树共享：预算见底后不再展开下一层', async () => {
  // 外层一条就吃掉 500 字预算（超过每条上限时按每条上限截断），第二层没有剩余。
  TREES.outer.messages[0].message = [{ type: 'text', data: { text: 'x'.repeat(600) } }, { type: 'forward', data: { id: 'f2' } }];
  try {
    await withServer({ forward: { maxDepth: 3, maxMessages: 10, maxCharsPerMessage: 500, totalChars: 500 } }, async (port, token) => {
      const r = await call(port, `/api/socialV2/forward-message?key=${encodeURIComponent(KEY)}&id=outer`, token);
      assert.equal(r.status, 200, r.body);
      assert.equal(r.json.remainingChars, 0, '外层正文用掉了全部预算');
      const nested = r.json.messages[0].nested;
      assert.equal(nested.length, 1);
      assert.match(String(nested[0].error), /字符预算已用完/);
    });
  } finally {
    TREES.outer.messages[0].message = [{ type: 'text', data: { text: '外层正文' } }, { type: 'forward', data: { id: 'f2' } }];
  }
});
