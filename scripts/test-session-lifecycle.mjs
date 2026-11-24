// P0 会话稳定性：DSH 会话的确定性命名、启动对账、not-found 自愈与熔断。
// 全部离线：DSH RPC 由 audit-bridge-harness 的 api 桩提供，测试按需覆盖。
import test from 'node:test';
import assert from 'node:assert/strict';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const GROUP = 'qq:group:456';

test('P0：新建会话写入确定性标题，重建后标题一致', async () => {
  const h = await bridgeHarness();
  h.setReady(true);
  const sessionId = await h.ensureSession(GROUP);
  assert.equal(sessionId, 'fixture-1');
  assert.equal(h.calls.created.length, 1);
  assert.equal(h.calls.renames.length, 1, '创建后应调用 session.rename');
  assert.equal(h.calls.renames[0].sessionId, sessionId);
  // 去平台化之后标题直接用平台 id（不再是 QQ 这类展示名），见 src/bridge.js:12484 sessionTitleForKey。
  assert.equal(h.calls.renames[0].title, 'qq·群 456');
  assert.equal(h.getDshHealth(GROUP, sessionId).status, 'online');

  const rebuilt = await h.rebuildSession(GROUP);
  assert.equal(rebuilt.oldSessionId, 'fixture-1');
  assert.equal(rebuilt.sessionId, 'fixture-2');
  assert.equal(h.calls.renames.at(-1).title, 'qq·群 456');
  assert.equal(h.getDshHealth(GROUP, 'fixture-2').status, 'online');
});

test('P0：启动对账把 DSH 侧缺失的绑定标成 missing，且不主动解绑', async () => {
  const h = await bridgeHarness();
  h.setReady(true);
  const sessionId = await h.ensureSession(GROUP);
  h.api.sessions.list = async () => ({ result: { ok: true, value: { items: [{ sessionId }] } } });
  let r = await h.reconcileDshSessions();
  assert.equal(r.ok, true);
  assert.equal(r.online, 1);
  assert.equal(r.missing, 0);
  assert.equal(h.getDshHealth(GROUP, sessionId).status, 'online');

  h.api.sessions.list = async () => ({ result: { ok: true, value: { items: [] } } });
  r = await h.reconcileDshSessions();
  assert.equal(r.ok, true);
  assert.equal(r.online, 0);
  assert.equal(r.missing, 1);
  const health = h.getDshHealth(GROUP, sessionId);
  assert.equal(health.status, 'missing');
  assert.match(health.error, /找不到/);
  // 对账只标记，不拆绑定：用户还能在详情页看到它并点重建。
  assert.equal(h.sessions.get(GROUP), sessionId);
});

test('P0：DSH 归档的会话在清单里还在，但对账要判成 missing', async () => {
  // 归档不体现在 session/list（存储层索引照样列它、也没有 archivedAt 字段）：
  // 只有工作区注册表的 archivedSessionIds 认得出来。这条用例守住「判据来自注册表」。
  const h = await bridgeHarness();
  h.setReady(true);
  const sessionId = await h.ensureSession(GROUP);
  h.api.workspaceRegistry = async () => ({ workspaces: [], archivedSessionIds: [sessionId], pinnedSessionIds: [] });
  const r = await h.reconcileDshSessions();
  assert.equal(r.ok, true);
  assert.equal(r.online, 0);
  assert.equal(r.missing, 1);
  const health = h.getDshHealth(GROUP, sessionId);
  assert.equal(health.status, 'missing');
  assert.match(health.error, /已归档/);
  // 归档的会话仍接受投递（事件流不回传），所以判据必须在桥接这边成立：
  // 一旦标成 missing，下一次投递前 ensureSession 就会退役重建。
  assert.equal(h.sessions.get(GROUP), sessionId);
});

test('P0：投递前发现绑定已归档，就换新会话再投（归档不会让 prompt 报错）', async () => {
  const h = await bridgeHarness();
  h.setReady(true);
  const sessionId = await h.ensureSession(GROUP);
  // 关键前提：归档的会话在 session/list 里照常出现、prompt 也照常受理，
  // 只有注册表知道它归档了 —— 不主动查就会把消息投进一个没人读的会话。
  h.api.workspaceRegistry = async () => ({ workspaces: [], archivedSessionIds: [sessionId], pinnedSessionIds: [] });
  const out = await h.deliverPromptNow(GROUP, '在吗', { wakeReason: 'poke' });
  assert.equal(out.ok, true, JSON.stringify(out));
  const fresh = h.sessions.get(GROUP);
  assert.notEqual(fresh, undefined);
  assert.notEqual(fresh, sessionId, '归档的绑定必须重建，不能复用');
  assert.equal(h.calls.prompts.at(-1).sessionId, fresh, '重投必须落在新会话上');
  assert.equal(h.getDshHealth(GROUP, fresh).status, 'online');
});

test('P0：启动对账发现会话目录与工作区不符时退役重建', async () => {
  const h = await bridgeHarness();
  h.setReady(true);
  const sessionId = await h.ensureSession(GROUP);
  const created = h.calls.created[0];
  assert.equal(created.workspaceId, 'fixture-workspace', '建会话时挂到工作区');
  assert.equal(created.cwd, undefined, '有工作区时不再另传 cwd（执行体只接受其一）');
  const root = h.workspaceFor(GROUP).root;
  assert.ok(root, '工作区应当有目录');
  h.api.sessions.list = async () => ({ result: { ok: true, value: { items: [{ sessionId, cwd: root }] } } });
  let r = await h.reconcileDshSessions();
  assert.equal(r.online, 1);
  assert.equal(r.moved, 0);

  h.api.sessions.list = async () => ({ result: { ok: true, value: { items: [{ sessionId, cwd: `${root}-old` }] } } });
  r = await h.reconcileDshSessions();
  assert.equal(r.moved, 1);
  assert.equal(h.calls.archived.includes(sessionId), true, '旧会话应归档');
  assert.ok(!h.sessions.get(GROUP), '绑定应解开，等下一条消息重建');
});

test('P0：prompt 返回 session/not-found 时退役重建并重试一次', async () => {
  const h = await bridgeHarness();
  h.setReady(true);
  await h.ensureSession(GROUP);
  let attempts = 0;
  const promptSessions = [];
  h.api.sessions.prompt = async (params) => {
    attempts += 1;
    promptSessions.push(params.sessionId);
    if (attempts === 1) throw new Error('session/prompt failed: session/not-found: session gone');
    return { result: { ok: true, value: {} } };
  };
  const r = await h.deliverPrompt(GROUP, '你好', { silent: true });
  assert.equal(r.ok, true);
  assert.equal(attempts, 2, '首次失败后应重试一次');
  assert.equal(h.calls.created.length, 2, '应重建一个新 DSH 会话');
  assert.equal(promptSessions.at(-1), 'fixture-2');
  assert.equal(h.getDshHealth(GROUP, 'fixture-2').status, 'online');
});

test('P0：60 秒内连续 3 次自愈后熔断，第 4 次不再重建', async () => {
  const h = await bridgeHarness();
  h.setReady(true);
  await h.ensureSession(GROUP);
  let attempts = 0;
  h.api.sessions.prompt = async () => {
    attempts += 1;
    throw new Error('session/prompt failed: session/not-found: still gone');
  };
  for (let i = 0; i < 3; i += 1) {
    await assert.rejects(h.deliverPrompt(GROUP, `第 ${i + 1} 次`, { silent: true }), /not-found/i);
  }
  assert.equal(h.calls.created.length, 4, '首次创建 + 3 次自愈重建');
  const createdBefore = h.calls.created.length;
  const attemptsBefore = attempts;
  await assert.rejects(
    h.deliverPrompt(GROUP, '第 4 次', { silent: true }),
    /not-found/i,
    '熔断后不再重建，原错误抛给调用方',
  );
  assert.equal(attempts, attemptsBefore + 1, '熔断后只尝试一次 prompt');
  assert.equal(h.calls.created.length, createdBefore, '熔断后不应继续重建');
});

test('C5：老形状（裸 sessionId）继续复用，升级不丢上下文', async () => {
  const h = await bridgeHarness();
  h.setReady(true);
  const first = await h.ensureSession(GROUP);
  const createdBefore = h.calls.created.length;
  // 模拟升级前的落盘：映射是裸 id，指纹不变。
  h.state.sessions[GROUP] = 'fixture-legacy';
  const again = await h.ensureSession(GROUP);
  assert.equal(again, 'fixture-legacy', '形状变了不代表会话没了：旧 id 必须照常复用');
  assert.equal(h.calls.created.length, createdBefore, '不能因为“形状不对”就重建');
  assert.notEqual(again, first);
});

test('C5：映射属于其他平台时按当前平台重建，不去打扰旧平台的会话', async () => {
  const h = await bridgeHarness();
  h.setReady(true);
  // 上个平台留下的引用（同 id 在另一个平台可能恰好存在，直接复用会串台）。
  h.state.sessions[GROUP] = { instance: 'acp:claude', sessionId: 'acp-session-9' };
  const sid = await h.ensureSession(GROUP);
  assert.notEqual(sid, 'acp-session-9', '不能把别的平台的 id 当自己的用');
  assert.equal(h.calls.created.length, 1, '应按当前平台新建一条');
  assert.ok(!h.calls.archived.includes('acp-session-9'), '旧平台的会话不在当前平台，归档只会换回 404');
  assert.ok(!h.calls.cancelled.includes('acp-session-9'), '同理，不发 cancel');
  assert.deepEqual(h.state.sessions[GROUP], { instance: 'dsh', sessionId: sid }, '新映射带平台标识落盘');
});
