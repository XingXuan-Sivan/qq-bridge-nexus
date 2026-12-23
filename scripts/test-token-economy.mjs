// Exercise real bridge HTTP handlers and prompt delivery with isolated files,
// fixture-only QQ/DSH peers, and no production process or credentials.
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const KEY = 'qq:group:456';
const ACTIVE = { infinite: true };
const plain = (value) => JSON.parse(JSON.stringify(value));
const seqs = (messages) => Array.from(messages, (message) => message.seq);
let failures = 0;
let tests = 0;

async function test(name, run) {
  tests++;
  // 这些是社交层运行参数（cfg.socialV2.*），不是会话行为（behavior 四组）：
  // 行为档案层的 v2 预设已随统一会话模型删除，旧的 behavior.v2 在这里只会被拒收。
  const h = await bridgeHarness({
    behavior: {
      // 表情块不进提示词：这里断言的是记忆/水位的 token 账，不掺表情清单。
      sticker: { enabled: false },
    },
  });
  h.cfg.socialV2.wake = { ...h.cfg.socialV2.wake };
  const st = h.getSocialV2State(KEY);
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  const request = (route, { body, token = st.agentToken, key = KEY, admin = false, query = '' } = {}) => new Promise((resolve, reject) => {
    const headers = { 'x-console-token': 'fixture-console-token' };
    if (!admin) headers['x-agent-token'] = token;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const req = http.request({ hostname: '127.0.0.1', port: server.address().port,
      path: `${route.startsWith('/') ? route : `/api/socialV2/${route}`}?key=${encodeURIComponent(key)}${query}`,
      method: body === undefined ? 'GET' : 'POST', headers,
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, data: JSON.parse(data) }); }
        catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.setTimeout(4000, () => req.destroy(new Error('fixture HTTP request timed out')));
    req.end(body === undefined ? undefined : JSON.stringify({ key, ...body }));
  });
  const append = (text, { key = KEY, id = `fixture-${h.getSocialV2State(key).lastUnreadSeq + 1}`, media = [], forwards = [] } = {}) => {
    h.appendSocialV2Message(key, 'fixture-person', text, text, false, id, media, '789', forwards);
    return h.getSocialV2State(key).lastUnreadSeq;
  };
  try { await run({ h, st, request, append }); console.log('PASS', name); }
  catch (error) { failures++; console.error('FAIL', name, error.stack); }
  finally { await new Promise((resolve) => server.close(resolve)); await h.close(); }
}

await test('mark-read acknowledges only the displayed watermark and preserves a message arriving afterwards', async ({ st, request, append }) => {
  append('first displayed message');
  const read = await request('unread');
  assert.equal(read.status, 200);
  assert.equal(read.data.readThroughSeq, 1);
  append('new arrival while model thinks');
  const marked = await request('mark-read', { body: { throughSeq: read.data.readThroughSeq } });
  assert.equal(marked.status, 200);
  assert.equal(marked.data.markedCount, 1);
  assert.deepEqual(seqs(st.unread), [2]);
  assert.equal(st.lastReadThroughSeq, 1);
});

await test('wake-config atomically acknowledges its displayed watermark while preserving later unread', async ({ st, request, append }) => {
  append('first displayed message');
  const read = await request('unread');
  append('unseen new arrival');
  const result = await request('wake-config', { body: { config: ACTIVE, throughSeq: read.data.readThroughSeq } });
  assert.equal(result.status, 200);
  assert.equal(result.data.markedCount, 1);
  assert.equal(st.wakeConfig.confirmedBy, 'setWakeConfig');
  assert.equal(st.wakeConfig.infinite, true);
  assert.deepEqual(seqs(st.unread), [2]);
});

await test('invalid watermarks cannot change unread, wake config or action state', async ({ st, request, append }) => {
  append('protected unread');
  await request('unread');
  const snapshot = () => plain({ unread: st.unread, wakeConfig: st.wakeConfig, lastActionAt: st.lastActionAt,
    lastReadThroughSeq: st.lastReadThroughSeq });
  for (const route of ['mark-read', 'wake-config']) {
    for (const throughSeq of [null, '1', true, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, {}, []]) {
      const before = snapshot();
      const result = await request(route, { body: { throughSeq, config: ACTIVE } });
      assert.equal(result.status, 400, `${route} should reject ${JSON.stringify(throughSeq)}`);
      assert.deepEqual(snapshot(), before, `${route} invalid request must be atomic`);
    }
  }
});

await test('a late slice cannot authorize clearing an earlier unseen message', async ({ st, request, append }) => {
  append('older unseen message');
  append('latest message');
  const latest = await request('unread', { query: '&limit=1' });
  assert.deepEqual(seqs(latest.data.messages), [2]);
  assert.equal(latest.data.readThroughSeq, 0);
  const denied = await request('mark-read', { body: { throughSeq: 2 } });
  assert.equal(denied.status, 400);
  assert.deepEqual(seqs(st.unread), [1, 2]);
  const older = await request('recent', { query: '&limit=1&offset=1' });
  assert.deepEqual(seqs(older.data.messages), [1]);
  assert.equal(older.data.readThroughSeq, 2);
  const marked = await request('mark-read', { body: { throughSeq: older.data.readThroughSeq } });
  assert.equal(marked.status, 200);
  assert.equal(marked.data.markedCount, 2);
  assert.deepEqual(seqs(st.unread), []);
});

await test('console browsing does not authorize the agent to acknowledge unseen messages', async ({ st, request, append }) => {
  append('console-only read');
  const read = await request('unread', { admin: true });
  assert.equal(read.status, 200);
  const denied = await request('wake-config', { body: { throughSeq: 1, config: ACTIVE } });
  assert.equal(denied.status, 400);
  assert.deepEqual(seqs(st.unread), [1]);
});

await test('my-recent returns an existing safe cursor without authorizing unrelated unread', async ({ h, st, request, append }) => {
  append('not yet seen');
  h.recordSentMessagesV2(KEY, ['my own earlier reply']);
  const mine = await request('my-recent');
  assert.equal(mine.status, 200);
  assert.equal(mine.data.messages.length, 1);
  assert.equal(mine.data.readThroughSeq, 0);
  assert.equal((await request('mark-read', { body: { throughSeq: 1 } })).status, 400);
  await request('unread');
  assert.equal((await request('my-recent')).data.readThroughSeq, 1);
  assert.deepEqual(seqs(st.unread), [1]);
});

await test('another conversation token, pause and allowlist guards still reject combined close', async ({ h, st, request, append }) => {
  append('protected conversation');
  await request('unread');
  const otherToken = h.getSocialV2State('qq:private:123').agentToken;
  const body = { config: ACTIVE, throughSeq: 1 };
  assert.equal((await request('wake-config', { body, token: otherToken })).status, 403);
  h.socialV2.paused = true;
  assert.equal((await request('wake-config', { body })).status, 403);
  h.socialV2.paused = false;
  // 「模式」闸门已随统一会话模型删除：切平台行为不再改变准入，读接口照样按会话闭包放行。
  // 覆盖点转移到 test-admission.mjs（准入决定谁能跑）与 test-behavior.mjs（行为只有四组字段）。
  h.setMode('chat');
  assert.equal((await request('unread')).status, 200, '切行为不再拒绝读接口');
  // 两态单源：把被动白名单清空即等价于「被移出白名单」（空白名单=全部拒绝）。
  h.state.defaults.passive = { mode: 'allow', entries: [] };
  assert.equal((await request('wake-config', { body })).status, 403);
  assert.deepEqual(seqs(st.unread), [1]);
});

await test('legacy mark-read still clears all unread and legacy wake-config preserves unread', async ({ st, request, append }) => {
  append('legacy message');
  const config = await request('wake-config', { body: { config: ACTIVE } });
  assert.equal(config.status, 200);
  assert.deepEqual(seqs(st.unread), [1]);
  append('legacy second message');
  const marked = await request('mark-read', { body: {} });
  assert.equal(marked.status, 200);
  assert.equal(marked.data.markedCount, 2);
  assert.deepEqual(seqs(st.unread), []);
});

await test('an invalid wake configuration cannot acknowledge an otherwise valid cursor', async ({ st, request, append }) => {
  append('must remain unread');
  await request('unread');
  const before = plain(st.wakeConfig);
  // 触发面已经不在这个接口里：用类型不对的租约值验证「坏配置不认账」。
  const result = await request('wake-config', { body: { throughSeq: 1, config: { infinite: 'always' } } });
  assert.equal(result.status, 400);
  assert.deepEqual(seqs(st.unread), [1]);
  assert.deepEqual(plain(st.wakeConfig), before);
});

await test('zero and repeated watermarks never acknowledge a later unseen arrival', async ({ st, request, append }) => {
  append('first seen');
  await request('unread');
  assert.equal((await request('mark-read', { body: { throughSeq: 0 } })).data.markedCount, 0);
  assert.deepEqual(seqs(st.unread), [1]);
  assert.equal((await request('mark-read', { body: { throughSeq: 1 } })).data.markedCount, 1);
  append('later unseen');
  assert.equal((await request('mark-read', { body: { throughSeq: 1 } })).data.markedCount, 0);
  assert.deepEqual(seqs(st.unread), [2]);
  assert.equal((await request('mark-read', { body: { throughSeq: 2 } })).status, 400);
});

await test('closing honors the inbox capability: without it the cursor is never advanced', async ({ h, st, request, append }) => {
  append('protected by the capability');
  await request('unread');
  h.setActionFlags({ inbox: false });
  // 看消息这一位关掉后，收尾里的「按水位清未读」也不该悄悄生效：
  // 宁可整次调用被拒，也不要出现「提示词里看不到消息、水位却往前走了」。
  assert.equal((await request('wake-config', { body: { throughSeq: 1, config: ACTIVE } })).status, 403);
  assert.deepEqual(seqs(st.unread), [1], 'no unread may be cleared while the capability is off');
  assert.equal((await request('mark-read', { body: { throughSeq: 1 } })).status, 403);
  h.setActionFlags({ inbox: true });
  const ok = await request('wake-config', { body: { throughSeq: 1, config: ACTIVE } });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.markedCount, 1);
  assert.deepEqual(seqs(st.unread), []);
});

await test('budgeted snapshot takes the newest window and folds the rest into one-line summaries', async ({ h, st, request, append }) => {
  h.injection().wakeMessageLimit = 2;
  h.injection().wakeRecentLimit = 0;
  append('first'); append('second'); append('third');
  const snapshot = h.buildWakeSnapshotV2(KEY);
  // 窗口取最新两条（second/third 给全文），更早的 first 折成一行摘要：
  // 它仍然算「给过模型」，所以水位能继续推进，不会永远停在 1。
  assert.deepEqual(seqs(snapshot.messages), [1, 2, 3]);
  assert.equal(snapshot.messages[0].text.startsWith('first'), true);
  assert.equal(snapshot.messages[2].text, 'third');
  assert.equal(snapshot.includedUnreadCount, 3);
  assert.equal(snapshot.unreadCount, 3);
  assert.equal(snapshot.partial, false);
  assert.equal(snapshot.readThroughSeq, 3);
  assert.ok(JSON.stringify(snapshot).length <= h.injection().wakeMaxChars);
  // 水位虽然到了 3，收尾仍只能确认「给过并处理过」的部分：给过 2 但没处理完时不许拿 3 冒领。
  assert.equal((await request('mark-read', { body: { throughSeq: 2 } })).status, 400);
  assert.deepEqual(seqs(st.unread), [1, 2, 3]);
});

await test('oversized first stored unread remains intact and cannot be skipped by the snapshot', async ({ h, st, request, append }) => {
  h.injection().wakeMaxChars = 500;
  // Existing bridge storage keeps head/tail excerpts. Distinct long excerpts
  // exceed this snapshot budget and must not be truncated a second time.
  const long = '消息前半部分'.repeat(100) + '消息后半部分'.repeat(100);
  append(long); append('small but newer');
  const storedBefore = plain(st.unread[0]);
  const snapshot = h.buildWakeSnapshotV2(KEY);
  assert.equal(snapshot.messages.length, 0);
  assert.equal(snapshot.partial, true);
  assert.equal(snapshot.readThroughSeq, 0);
  assert.ok(JSON.stringify(snapshot).length <= 500);
  assert.deepEqual(plain(st.unread[0]), storedBefore);
  const unread = await request('unread');
  assert.deepEqual(unread.data.messages[0], storedBefore);
});

await test('snapshot recent history stays chronological and does not duplicate unread', async ({ h, request, append }) => {
  append('history 1'); append('history 2'); append('history 3');
  await request('mark-read', { body: {} });
  append('current unread');
  h.injection().wakeRecentLimit = 2;
  const snapshot = h.buildWakeSnapshotV2(KEY);
  assert.deepEqual(seqs(snapshot.messages), [4]);
  assert.deepEqual(seqs(snapshot.recent), [2, 3]);
  assert.equal(snapshot.partial, false);
  assert.equal(snapshot.readThroughSeq, 4);
});

await test('snapshot feature flag cannot be bypassed through inline recent history', async ({ h, request, append }) => {
  append('authorized old history');
  await request('mark-read', { body: {} });
  append('unread requiring inbox');
  h.setActionFlags({ inbox: false });
  assert.equal(h.buildWakeSnapshotV2(KEY), null, '关掉快照就不该注入任何消息');
  h.setActionFlags({ inbox: true });
  const snapshot = h.buildWakeSnapshotV2(KEY);
  assert.deepEqual(seqs(snapshot.messages), [2]);
  assert.deepEqual(seqs(snapshot.recent), [1]);
  assert.equal(snapshot.partial, false);
  assert.equal(snapshot.readThroughSeq, 2);
  h.injection().inlineWakeMessages = false;
  assert.equal(h.buildWakeSnapshotV2(KEY), null);
});

await test('a compact image handle still resolves after unread outlives the recent buffer', async ({ h, st, request, append }) => {
  h.cfg.socialV2.context.recentLimit = 1;
  append('old unread image', { id: '900719925474099312345', media: [{ kind: 'image', ref: { file: 'fixture-kept-image' } }] });
  append('newer text');
  assert.deepEqual(seqs(st.recentMessages), [2]);
  assert.deepEqual(seqs(st.unread), [1, 2]);
  const snapshot = h.buildWakeSnapshotV2(KEY);
  assert.equal(snapshot.messages[0].media[0].index, 1);
  assert.equal(snapshot.messages[0].media[0].ref, undefined);
  // 按需图片工具对所有会话开放（凭 agent token 鉴权），不再要求「Agent 会话」这一层。
  const id = snapshot.messages[0].media[0].mediaId;
  assert.match(id, /^m_[a-f0-9]{32}$/);
  const body = { id, op: 'open' };
  const fetchItem = (options = {}) => request('/api/inbox/media', { body, ...options });
  assert.equal((await fetchItem({ admin: true })).status, 403);
  assert.equal((await fetchItem({ token: 'invalid' })).status, 403);
  const located = await fetchItem({ body: { op: 'inspect', messageId: '900719925474099312345', index: 1 } });
  assert.equal(located.data.mediaId, id);
  const fetched = await fetchItem();
  assert.equal(fetched.status, 200, JSON.stringify(fetched.data));
  assert.equal(Buffer.from(fetched.data.data, 'base64').subarray(1, 4).toString(), 'PNG');
  assert.deepEqual(h.calls.images, ['fixture-kept-image']);
  await h.handleNoticeEvent({ conversation: { type: 'group', id: KEY.split(':').at(-1) },
    notice: { type: 'recall', ref: { messageId: '900719925474099312345' } } });
  assert.equal((await fetchItem()).status, 404);
  assert.equal(st.unread[0].hasMedia, false);
});

await test('media handles agent workspace input only after conversation authorization', async ({ h, request }) => {
  const file = 'agent-sample.txt';
  fs.writeFileSync(path.join(h.workspaceFor(KEY).root, file), 'workspace sample');
  const body = { op: 'process', path: file };
  const send = (options = {}) => request('/api/inbox/media', { body, ...options });
  assert.equal((await send({ admin: true })).status, 403);
  assert.equal((await send({ token: 'invalid' })).status, 403);
  assert.equal((await send({ body: { ...body, id: 'fake' } })).status, 400);
  assert.equal((await send({ body: { ...body, path: '../sample.txt' } })).status, 400);
  const result = await send();
  assert.equal(result.status, 200, JSON.stringify(result.data));
  assert.equal(result.data.text, 'workspace sample');
});

await test('busy and rate-limited wake attempts leave unread state untouched', async ({ h, st, append }) => {
  append('already observed');
  st.lastActionAt = 123;
  const snapshot = () => plain({ unread: st.unread, lastActionAt: st.lastActionAt, lastReadThroughSeq: st.lastReadThroughSeq });
  const before = snapshot();
  h.promptQueues.set(KEY, { running: true, queue: [] });
  // 单一管道：忙的时候不再「丢弃 + 暂存」，而是排进按会话的串行队列；这里只关心它没有改动未读水位。
  void h.deliverWakeV2(KEY, 'question');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(snapshot(), before, '繁忙时被拦下的唤醒不能改动未读水位');
  h.promptQueues.delete(KEY);
  st.wakePacing = { direct: { tokens: 1, at: Date.now() }, ambient: { tokens: 0, at: Date.now() } };
  h.wakeScheduler.inbound(KEY, { tier: 'ambient', reason: 'question', priority: 80 });
  assert.deepEqual(snapshot(), before, '被限流的唤醒不能改动未读水位');
  assert.equal(h.calls.prompts.length, 0);
  assert.equal(h.wakeScheduler.stateOf(KEY).state, 'delaying', '打空要留一次重试');
});

await test('a rejected prompt does not authorize the undelivered snapshot', async ({ h, st, request, append }) => {
  append('rejected snapshot');
  h.api.sessions.prompt = async (params) => {
    h.calls.prompts.push(params);
    return { result: { ok: false, error: { code: 'FIXTURE_REJECT', message: 'fixture rejection' } } };
  };
  await h.deliverWakeV2(KEY, 'question');
  assert.equal(h.calls.prompts.length, 1);
  assert.equal((await request('mark-read', { body: { throughSeq: 1 } })).status, 400);
  assert.deepEqual(seqs(st.unread), [1]);
});

await test('a new arrival during prompt acceptance is not implicitly part of the delivered snapshot', async ({ h, st, request, append }) => {
  append('snapshot message');
  h.api.sessions.prompt = async (params) => {
    h.calls.prompts.push(params);
    append('arrived after snapshot construction');
    return { result: { ok: true, value: {} } };
  };
  await h.deliverWakeV2(KEY, 'question');
  assert.equal((await request('mark-read', { body: { throughSeq: 2 } })).status, 400);
  assert.equal((await request('wake-config', { body: { throughSeq: 1, config: ACTIVE } })).status, 200);
  assert.deepEqual(seqs(st.unread), [2]);
});

await test('a retired prompt session cannot grant a receipt when its old acceptance returns', async ({ h, st, request, append }) => {
  append('retired snapshot');
  h.api.sessions.prompt = async (params) => {
    h.calls.prompts.push(params);
    h.retireSession(KEY);
    return { result: { ok: true, value: {} } };
  };
  await h.deliverWakeV2(KEY, 'question');
  assert.equal((await request('mark-read', { body: { throughSeq: 1 }, token: st.agentToken })).status, 400);
  assert.deepEqual(seqs(st.unread), [1]);
});

await test('offline wake replay builds a fresh snapshot with the current session token', async ({ h, st, request, append }) => {
  await h.ensureSession(KEY);
  const originalToken = st.agentToken;
  append('queued initial message');
  h.setReady(false);
  await h.deliverWakeV2(KEY, 'question');
  assert.equal(h.calls.prompts.length, 0);
  assert.equal((await request('mark-read', { body: { throughSeq: 1 } })).status, 400);
  h.retireSession(KEY);
  append('queued later message');
  h.setReady(true);
  await h.flushQueue();
  assert.equal(h.calls.prompts.length, 1);
  const content = h.calls.prompts[0].content.map((part) => part.text || '').join('\n');
  assert.ok(content.includes('queued initial message'));
  assert.ok(content.includes('queued later message'));
  assert.ok(content.includes(st.agentToken));
  assert.ok(!content.includes(originalToken));
  assert.equal((await request('mark-read', { body: { throughSeq: 2 }, token: st.agentToken })).status, 200);
});

// 原用例是「reserved2 的离线队列不能串进聊天会话」。reserved2 / 聊天模式这层模式闸门已随
// 统一会话模型删除（见 docs/design/SESSION_UNIFICATION.md），覆盖点转移到「排队中的唤醒在真正投递时
// 仍要过一遍准入」：准入不放行就不投，自然也不会串到任何会话。
await test('a queued wake is re-checked against access when it is finally delivered', async ({ h, append }) => {
  append('queued while offline');
  h.setReady(false);
  await h.deliverWakeV2(KEY, 'question');
  const saved = JSON.parse(JSON.stringify(h.state.defaults.passive));
  h.state.defaults.passive = { mode: 'allow', entries: [] };
  let error = null;
  try {
    h.setReady(true);
    await h.flushQueue();
  } catch (err) {
    error = err;
  } finally {
    h.state.defaults.passive = saved;
  }
  assert.match(String(error?.message ?? ''), /不在准入范围内/, '投递时准入拒绝，排队的唤醒直接失败');
  assert.equal(h.calls.prompts.length, 0, '投递时准入不放行，排队的唤醒也不发');
});

await test('real wake delivery inlines compact messages with exact quote and media handles', async ({ h, st, request, append }) => {
  append('fixture-inline-content', { id: '900719925474099312345',
    media: [{ kind: 'image', ref: { file: 'fixture-local-image', url: 'https://images.invalid/fixture-secret' } }],
    forwards: ['fixture-forward-123'],
  });
  await h.deliverWakeV2(KEY, 'question');
  assert.equal(h.calls.prompts.length, 1);
  const text = h.calls.prompts[0].content.filter((part) => part.type === 'text').map((part) => part.text).join('\n');
  assert.ok(text.includes('fixture-inline-content'));
  assert.ok(text.includes('900719925474099312345'), 'quote ID must remain an exact string');
  assert.ok(text.includes('fixture-forward-123'), 'forward handle must remain fetchable');
  assert.ok(text.includes('readThroughSeq'));
  assert.ok(!text.includes('fixture-secret'), 'media URL is unnecessary when the local seq can resolve it');
  const close = await request('wake-config', { body: { config: ACTIVE, throughSeq: 1 } });
  assert.equal(close.status, 200, 'delivered inline content should authorize its cursor');
  assert.deepEqual(seqs(st.unread), []);
});

await test('oldest-first unread paging can drain a backlog beyond both recent and response limits', async ({ h, st, request, append }) => {
  h.injection().unreadLimit = 150;
  h.cfg.socialV2.context.recentLimit = 100;
  h.injection().inlineWakeMessages = false;
  for (let i = 1; i <= 150; i++) append(`backlog ${i}`);
  const tail = await request('unread', { query: '&limit=100' });
  assert.equal(tail.data.messages[0].seq, 51, 'legacy tail ordering stays unchanged');
  assert.equal(tail.data.readThroughSeq, 0);
  const first = await request('unread', { query: '&limit=30&afterSeq=0' });
  assert.deepEqual(seqs(first.data.messages), Array.from({ length: 30 }, (_, i) => i + 1));
  assert.equal(first.data.readThroughSeq, 30);
  const next = await request('unread', { query: '&limit=30&afterSeq=30' });
  assert.equal(next.data.messages[0].seq, 31);
  assert.equal(next.data.readThroughSeq, 150, 'previous tail receipt now joins the complete prefix');
  append('arrived after complete read');
  assert.equal((await request('wake-config', { body: { config: ACTIVE, throughSeq: next.data.readThroughSeq } })).status, 200);
  assert.deepEqual(seqs(st.unread), [151]);
  for (const value of ['', '-1', '1.2', 'text', '9007199254740992']) {
    assert.equal((await request('unread', { query: `&afterSeq=${value}` })).status, 400);
  }
});

await test('offline queued wakes respect pause and disable at dispatch without exposing messages', async ({ h, st, append }) => {
  append('queued while active');
  for (const policy of ['paused', 'disabled']) {
    h.setReady(false);
    await h.deliverWakeV2(KEY, 'question');
    if (policy === 'paused') h.socialV2.paused = true;
    else h.cfg.socialV2.enabled = false;
    h.setReady(true);
    await h.flushQueue();
    assert.equal(h.calls.prompts.length, 0);
    assert.equal(st.modelSeenSeqs.size, 0);
    assert.deepEqual(seqs(st.unread), [1]);
    h.socialV2.paused = false;
    h.cfg.socialV2.enabled = true;
  }
});

await test('an evicted unread window cannot drag the acknowledged watermark back to zero', async ({ h, st, request, append }) => {
  h.injection().unreadLimit = 5;
  h.cfg.socialV2.context.recentLimit = 100;
  h.injection().inlineWakeMessages = false;
  for (let i = 1; i <= 5; i++) append(`seen ${i}`);
  const read = await request('unread', { query: '&limit=5&afterSeq=0' });
  assert.equal(read.data.readThroughSeq, 5);
  assert.equal((await request('mark-read', { body: { throughSeq: 5 } })).status, 200);
  assert.equal(st.lastReadThroughSeq, 5, 'the acknowledged watermark is persisted');
  // A burst pushes the retained unread window entirely above the watermark, so the
  // earliest buffered seq is no longer through+1. The watermark is a floor: it must
  // never be reported as 0 just because the buffer evicted the seqs that proved it.
  for (let i = 6; i <= 11; i++) append(`burst ${i}`);
  assert.deepEqual(seqs(st.unread), [7, 8, 9, 10, 11], 'older unread was evicted by unreadLimit');
  const after = await request('unread', { query: '&limit=5&afterSeq=5' });
  assert.ok(after.data.readThroughSeq >= 5, `watermark regressed to ${after.data.readThroughSeq}`);
  assert.equal(after.data.messages.length, 5, `afterSeq returned ${JSON.stringify(seqs(after.data.messages))}`);
  assert.equal(after.data.readThroughSeq, 11, `newly displayed messages must extend the watermark from its floor (got ${after.data.readThroughSeq})`);
  const again = await request('mark-read', { body: { throughSeq: 11 } });
  assert.equal(again.status, 200, 'a cursor earned by the model must stay acceptable after eviction');
  assert.deepEqual(seqs(st.unread), []);
});

await test('a plain query cannot lower the persisted watermark below what was already acknowledged', async ({ h, st, request, append }) => {
  h.injection().unreadLimit = 3;
  h.injection().inlineWakeMessages = false;
  for (let i = 1; i <= 3; i++) append(`seen ${i}`);
  const first = await request('unread', { query: '&limit=3&afterSeq=0' });
  assert.equal(first.data.readThroughSeq, 3);
  assert.equal((await request('mark-read', { body: { throughSeq: 3 } })).status, 200);
  assert.equal(st.lastReadThroughSeq, 3);
  // A burst evicts everything that proved the watermark. The watermark is a floor, so
  // every later report must still start from 3 -- never from 0.
  for (let i = 4; i <= 6; i++) append(`burst ${i}`);
  assert.deepEqual(seqs(st.unread), [4, 5, 6]);
  const state = h.getSocialV2State(KEY);
  const cached = await request('my-recent');
  assert.equal(cached.data.readThroughSeq, 3, `my-recent reported ${cached.data.readThroughSeq}, expected the floor 3`);
  const wake = await request('wake-config', { body: { config: ACTIVE } });
  assert.equal(wake.status, 200);
  assert.equal(wake.data.readThroughSeq, 3, `wake-config reported ${wake.data.readThroughSeq}, expected the floor 3`);
  assert.deepEqual(seqs(state.unread), [4, 5, 6], 'skip-free state: unread is untouched without a cursor');
});

await test('a displayed page extends the watermark across an eviction gap it can never show again', async ({ h, st, request, append }) => {
  h.injection().unreadLimit = 4;
  h.cfg.socialV2.context.recentLimit = 100;
  h.injection().inlineWakeMessages = false;
  for (let i = 1; i <= 2; i++) append(`early ${i}`);
  const early = await request('unread', { query: '&limit=2&afterSeq=0' });
  assert.equal(early.data.readThroughSeq, 2);
  for (let i = 3; i <= 6; i++) append(`burst ${i}`);
  assert.deepEqual(seqs(st.unread), [3, 4, 5, 6], 'nothing was evicted yet');
  // seq 3 is still pending: a cursor for it must not become acceptable just because a
  // later page was displayed.
  assert.equal((await request('mark-read', { body: { throughSeq: 4 } })).status, 400);
  assert.equal((await request('mark-read', { body: { throughSeq: 6 } })).status, 400);
  const page = await request('unread', { query: '&limit=2&afterSeq=2' });
  assert.deepEqual(seqs(page.data.messages), [3, 4]);
  assert.equal(page.data.messages.some((m) => m.seq === 3), true);
  // With 3 and 4 displayed, the run from the floor 2 is unbroken: the cursor is 4, and
  // seq 5,6 stay pending rather than being cleared by it.
  assert.equal(page.data.readThroughSeq, 4);
  assert.equal((await request('mark-read', { body: { throughSeq: 4 } })).status, 200);
  assert.deepEqual(seqs(st.unread), [5, 6]);
});

await test('message detail reports truncation instead of passing a preview off as the full text', async ({ h, st, request, append }) => {
  append('短消息');
  const short = await request('message-detail', { query: '&messageId=1' });
  assert.equal(short.status, 200);
  assert.equal(short.data.info.textTruncated, false, 'a short message is not truncated');
  // 详情正文的上限是独立的配置（limits.messageDetailChars，默认 1200）：
  // 比引用预览长得多，但仍会在到顶时明确标注截断，而不是把预览当全文。
  append('长'.repeat(1600));
  const long = await request('message-detail', { query: '&messageId=2' });
  assert.equal(long.status, 200);
  assert.equal(long.data.info.text.length, 1200);
  assert.equal(long.data.info.textTruncated, true, 'a capped preview must be reported as truncated');
});

console.log(`\nToken economy bridge regressions: ${tests - failures}/${tests} passed.`);
if (failures) process.exitCode = 1;
