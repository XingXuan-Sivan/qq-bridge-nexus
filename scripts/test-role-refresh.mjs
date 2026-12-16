// 切换 / 修改人格后，二代仿真会话重新读卡。全部离线、假数据（夹具里的假号 123 / 456、假角色卡）。
//   ① 模块：指纹、读卡记录（按会话 + 指纹，换会话也算没读过）、持久化 0600、坏数据丢弃、提示块文字；
//   ② 端到端：会话读过卡后不重复给；换人格 / 改内容 / 清除人格 → 下一次唤醒把新卡放在最前面，投递后记下、之后不再给；
//      引导唤醒也带（新建 / 重置后就是新上下文，不能靠 AI 自己去读）；
//   ③「立即」：只唤醒还没读到新卡的会话，原因是 roleRefresh；已读到的跳过；非二代模式不唤醒。
//   ④⑤ 接口：qq_get_prompt 记为已读；改人格内容 / 切人格的生效方式与唤醒口径。
//   ⑥ 开关：注入块页关掉人格卡后不注入、不排读卡唤醒，重新打开后卡回到提示词。
import test from 'node:test';
import assert from 'node:assert/strict';
// 纯模块用例直接 import 模块，必须自己登记会话文法（key 归一化依赖 configureKeys）。
import './fixtures/session-grammar.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {
  roleFingerprint, buildRoleRefreshBlock, createRoleRefreshTracker, normalizeApplyMode,
} from '../src/role-refresh.js';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const GROUP_KEY = 'qq:group:456';
const OWNER_KEY = 'qq:private:123';
const CARD_A = '# 角色卡：测试鱼\n你是测试鱼，说话很凶。被怼就顶回去。';
const CARD_B = '# 角色卡：测试鱼\n你是测试鱼，说话软软的。被怼就撒娇。';
const promptText = (p) => (Array.isArray(p?.content) ? p.content.map((c) => String(c?.text ?? '')).join('\n') : '');
const settle = () => new Promise((r) => setTimeout(r, 30));

test('① 模块：指纹、读卡记录、持久化、提示块', () => {
  assert.equal(roleFingerprint('甲', 'x'), roleFingerprint('甲', 'x'));
  assert.notEqual(roleFingerprint('甲', 'x'), roleFingerprint('乙', 'x'), '换名字算换卡');
  assert.notEqual(roleFingerprint('甲', 'x'), roleFingerprint('甲', 'y'), '改内容算换卡');
  assert.match(roleFingerprint(null, ''), /^[0-9a-f]{16}$/, '没有角色也有指纹');
  assert.equal(normalizeApplyMode('immediate'), 'immediate');
  assert.equal(normalizeApplyMode('乱写'), 'nextWake');
  assert.equal(normalizeApplyMode(undefined), 'nextWake');

  const block = buildRoleRefreshBlock({ name: '测试鱼', hint: CARD_B });
  assert.match(block, /^角色卡已更新：/);
  assert.match(block, /当前角色：测试鱼/);
  assert.match(block, /旧版角色卡作废/);
  assert.ok(block.includes(CARD_B), '带新卡全文');
  assert.match(block, /不要在聊天里提起/);
  assert.match(buildRoleRefreshBlock({ name: null, hint: '' }), /清除了当前角色/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'role-refresh-'));
  try {
    const file = path.join(dir, 'state', 'role-seen.json');
    let t = 1000;
    const tr = createRoleRefreshTracker({ file, now: () => t });
    const fp1 = roleFingerprint('甲', CARD_A);
    const fp2 = roleFingerprint('甲', CARD_B);
    assert.equal(tr.needsRefresh(GROUP_KEY, 's1', fp1), true, '没有记录 = 没读过');
    assert.equal(tr.needsRefresh(GROUP_KEY, '', fp1), false, '没有会话就无所谓');
    tr.markSeen(GROUP_KEY, 's1', fp1);
    assert.equal(tr.needsRefresh(GROUP_KEY, 's1', fp1), false);
    assert.equal(tr.needsRefresh(GROUP_KEY, 's1', fp2), true, '指纹变了');
    assert.equal(tr.needsRefresh(GROUP_KEY, 's2', fp1), true, '会话换了');
    assert.deepEqual(tr.stale({ [GROUP_KEY]: 's1', [OWNER_KEY]: 's9' }, fp1), [OWNER_KEY]);
    tr.markSeen('group:', 's1', fp1);
    tr.markSeen(OWNER_KEY, 's9', 'not-a-fp');
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600, '记录文件 0600');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(Object.keys(raw), [GROUP_KEY], '坏 key 不记');
    assert.ok(!JSON.stringify(raw).includes('测试鱼'), '只存指纹，不存卡片内容');
    fs.writeFileSync(file, JSON.stringify({ ...raw, 'qq:group:789': { sessionId: 's', fp: 'zz' }, junk: 1 }));
    const again = createRoleRefreshTracker({ file });
    assert.equal(again.size(), 1, '重启后读回，坏条目丢弃');
    assert.equal(again.needsRefresh(GROUP_KEY, 's1', fp1), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

async function withHarness(run) {
  const h = await bridgeHarness({
    files: {
      'roles/测试鱼.md': CARD_A,
      'roles/测试鱼-2.md': CARD_B,
      'state/current-role.json': { role: '测试鱼', mode: 'active' },
    },
  });
  try {
    h.setMode('reserved2');
    await run(h);
  } finally {
    await h.close();
  }
}

const lastPromptFor = (h, sid) => promptText(h.calls.prompts.filter((p) => p.sessionId === sid).at(-1));

test('续谈只在第 5 轮轻提醒，增长或压缩后恢复完整人格，预览不消耗计数', async () => {
  await withHarness(async (h) => {
    const sid = await h.ensureSession(GROUP_KEY);
    const fp = h.currentRoleFingerprintV2(GROUP_KEY);
    const plan = input => h.roleRefresh.deliveryPlan(GROUP_KEY, sid, fp, input, '测试鱼');
    h.roleRefresh.markSeen(GROUP_KEY, sid, fp, 1000);
    for (let i = 0; i < 4; i++) {
      assert.deepEqual(plan(1000), {});
      h.roleRefresh.advance(GROUP_KEY, sid, fp, 1000);
    }
    assert.match(plan(1000).reminder, /测试鱼/);
    assert.equal(plan(13000).full, true);
    assert.match(plan(1000).reminder, /测试鱼/);
    h.noteAgentCompactionEvent({ kind: 'compaction', sessionId: sid, status: 'failed' });
    assert.equal(h.roleRefresh.needsRefresh(GROUP_KEY, sid, fp), false);
    h.noteAgentCompactionEvent({ kind: 'compaction', sessionId: sid, status: 'in_progress' });
    assert.equal(h.roleRefresh.needsRefresh(GROUP_KEY, sid, fp), false);
    h.noteAgentCompactionEvent({ kind: 'compaction', sessionId: sid, status: 'completed' });
    assert.equal(h.roleRefresh.needsRefresh(GROUP_KEY, sid, fp), true);
    await h.deliverPrompt(GROUP_KEY, '', { wakeReason: 'continuity', continuity: { directed: true, lastLine: '正在聊' } });
    const sent = lastPromptFor(h, sid);
    assert.ok(sent.includes(CARD_A), '续谈先恢复完整人格');
    assert.match(sent, /<persona>\n你仍然是「测试鱼」/);
    assert.doesNotMatch(sent, /角色卡已更新|管理员更新|旧版角色卡作废|换卡/);
    assert.match(sent, /正在聊/);
    assert.match(sent, /<style[ >]/, '续谈补回行为提示词');
    assert.match(sent, /<mechanics[ >]/, '续谈补回平台规则');
    assert.doesNotMatch(sent, /次交接/);
    assert.equal(h.roleRefresh.needsRefresh(GROUP_KEY, sid, fp), false);
  });
});

test('连续受理只在第 5、10、15 轮提醒角色，第 20 轮恢复全文，随后重新计数', async () => {
  await withHarness(async (h) => {
    const sid = await h.ensureSession(GROUP_KEY);
    await h.deliverPrompt(GROUP_KEY, '', { wakeReason: 'bootstrap' });
    for (let i = 1; i <= 21; i++) {
      await h.deliverPrompt(GROUP_KEY, '', { wakeReason: 'continuity', continuity: { directed: false, lastLine: '聊聊' } });
      const text = lastPromptFor(h, sid);
      assert.equal(text.includes('当前角色是「测试鱼」'), i % 5 === 0, '轻提醒 ' + i);
      assert.equal(text.includes(CARD_A), i === 20, '人格全文 ' + i);
      assert.doesNotMatch(text, /你仍然是「测试鱼」|角色卡已更新/);
      assert.equal(text.includes('<style'), i === 20, '行为全文 ' + i);
      assert.equal(text.includes('<mechanics'), i === 20, '平台说明 ' + i);
    }
  });
});

test('压缩恢复在重启后仍可识别，预览不消耗，普通唤醒受理一次后停止', async () => {
  await withHarness(async (h) => {
    const sid = await h.ensureSession(GROUP_KEY);
    const fp = h.currentRoleFingerprintV2(GROUP_KEY);
    h.roleRefresh.markSeen(GROUP_KEY, sid, fp);
    h.noteCompaction(GROUP_KEY, 'request');
    const reloaded = createRoleRefreshTracker({ file: path.join(h.temp, 'state', 'role-seen.json') });
    assert.equal(reloaded.refreshReason(GROUP_KEY, sid, fp), 'restore');
    assert.equal(reloaded.deliveryPlan(GROUP_KEY, sid, fp, 100, '测试鱼').full, true);
    assert.equal(reloaded.refreshReason(GROUP_KEY, 'other', fp), 'update');
    const preview = h.buildWakePromptV2(GROUP_KEY, 'atMention');
    assert.match(preview, /你仍然是「测试鱼」/);
    await h.deliverPrompt(GROUP_KEY, '', { wakeReason: 'atMention' });
    const text = lastPromptFor(h, sid);
    assert.match(text, /你仍然是「测试鱼」/);
    assert.equal(text.split(CARD_A).length, 2);
    assert.doesNotMatch(text, /角色卡已更新/);
    assert.equal(h.roleRefreshBlockV2(GROUP_KEY), '');
    h.noteCompaction(GROUP_KEY, 'request', '', 'retired-session');
    assert.equal(h.roleRefreshBlockV2(GROUP_KEY), '', '旧会话迟到的压缩回执不影响当前角色');
  });
});

test('压缩前后发生的真实改卡、换卡和清空优先于恢复提示', async () => {
  await withHarness(async (h) => {
    const sid = await h.ensureSession(GROUP_KEY);
    h.roleRefresh.markSeen(GROUP_KEY, sid, h.currentRoleFingerprintV2(GROUP_KEY));
    fs.writeFileSync(path.join(h.temp, 'roles/测试鱼.md'), CARD_B);
    h.noteCompaction(GROUP_KEY, 'agent');
    assert.match(h.roleRefreshBlockV2(GROUP_KEY), /管理员更新了你的角色卡[\s\S]*说话软软的/);
    const setRole = role => fs.writeFileSync(path.join(h.temp, 'state/current-role.json'), JSON.stringify({ role, mode: 'active' }));
    setRole('测试鱼-2');
    h.noteCompaction(GROUP_KEY, 'request');
    assert.match(h.roleRefreshBlockV2(GROUP_KEY), /管理员更新了你的角色卡（当前角色：测试鱼-2）/);
    setRole(null);
    assert.match(h.roleRefreshBlockV2(GROUP_KEY), /管理员清除了当前角色/);
    h.roleRefresh.markSeen(GROUP_KEY, sid, h.currentRoleFingerprintV2(GROUP_KEY));
    h.noteCompaction(GROUP_KEY, 'agent');
    assert.match(h.roleRefreshBlockV2(GROUP_KEY), /当前会话未设置角色卡/);
    assert.doesNotMatch(h.roleRefreshBlockV2(GROUP_KEY), /管理员|清除|换卡/);
  });
});

test('② 换卡后下一次唤醒带新卡，投递后记下、不再重复；引导唤醒也带', async () => {
  await withHarness(async (h) => {
    const sid = await h.ensureSession(GROUP_KEY);
    // 引导唤醒也是「新上下文」：还没读过这一版就把卡整段给出（以前 bootstrap 豁免，
    // 导致新建 / 重置后整场都没有卡，只能赌 AI 会调 qq_get_prompt）。
    const boot = h.buildWakePromptV2(GROUP_KEY, 'bootstrap');
    assert.match(boot, /<persona>\n角色卡已更新：/, '引导唤醒也带卡');
    // 不把读卡工具名写进断言：卡块说什么由它自己决定，这条只验「卡已给出」这件事被说清。
    assert.match(boot, /本次不用再调用[\s\S]{0,40}读卡/, '卡已给出这件事由卡块自己说清，不靠唤醒话术补一句');
    // 模拟 AI 在引导时读过卡
    h.roleRefresh.markSeen(GROUP_KEY, sid, h.currentRoleFingerprintV2());
    assert.ok(!h.buildWakePromptV2(GROUP_KEY, 'atMention').includes('角色卡已更新：'), '读过的卡不重复给');

    // 改当前人格的内容
    fs.writeFileSync(path.join(h.temp, 'roles/测试鱼.md'), CARD_B);
    const prompt = h.buildWakePromptV2(GROUP_KEY, 'atMention');
    assert.match(prompt, /<persona>\n角色卡已更新：/, '新卡放在最前面');
    assert.ok(prompt.includes('说话软软的'), '带的是新内容');
    assert.ok(!prompt.includes('说话很凶'), '不带旧内容');

    // 真正投递一次唤醒：DSH 接受后记下，之后不再给
    await h.deliverPrompt(GROUP_KEY, '', { wakeReason: 'atMention' });
    await settle();
    assert.ok(lastPromptFor(h, sid).includes('角色卡已更新：'), '投递的唤醒里带新卡');
    assert.equal(h.roleRefresh.needsRefresh(GROUP_KEY, sid, h.currentRoleFingerprintV2()), false, '投递后记为已读');
    assert.ok(!h.buildWakePromptV2(GROUP_KEY, 'atMention').includes('角色卡已更新：'), '之后的唤醒不再重复');

    // 换人格
    fs.writeFileSync(path.join(h.temp, 'state/current-role.json'), JSON.stringify({ role: '测试鱼-2', mode: 'active' }));
    assert.match(h.buildWakePromptV2(GROUP_KEY, 'timeout'), /<persona>\n角色卡已更新：[^\n]*当前角色：测试鱼-2/);

    // 清除人格
    fs.writeFileSync(path.join(h.temp, 'state/current-role.json'), JSON.stringify({ role: null, mode: 'active' }));
    assert.match(h.buildWakePromptV2(GROUP_KEY, 'timeout'), /<persona>\n角色卡已更新：管理员清除了当前角色/);
  });
});

test('③「立即」：只唤醒还没读到新卡的会话；主动层暂停时跳过', async () => {
  await withHarness(async (h) => {
    const gsid = await h.ensureSession(GROUP_KEY);
    const osid = await h.ensureSession(OWNER_KEY);
    const fp = h.currentRoleFingerprintV2();
    h.roleRefresh.markSeen(GROUP_KEY, gsid, fp);
    h.roleRefresh.markSeen(OWNER_KEY, osid, fp);
    assert.equal(h.refreshRoleNowV2().woke.length, 0, '都读过了就不唤醒');

    fs.writeFileSync(path.join(h.temp, 'roles/测试鱼.md'), CARD_B);
    h.roleRefresh.markSeen(OWNER_KEY, osid, h.currentRoleFingerprintV2());
    const r = h.refreshRoleNowV2();
    assert.deepEqual([...r.woke], [GROUP_KEY], '只唤醒没读到新卡的群');
    const st = h.getSocialV2State(GROUP_KEY);
    assert.equal(h.wakeScheduler.stateOf(st.key).reason, 'roleRefresh', '计划了一次读卡唤醒');
    // 换卡唤醒来由写进提示词；「别为换卡专门发言」由通用的收尾段兜住（被叫醒不等于必须说话），
    // 「别提换卡」由卡块自己说 —— 不再为某一种原因单独写一段话术。
    const refreshWake = h.buildWakePromptV2(GROUP_KEY, 'roleRefresh');
    assert.match(refreshWake, /唤醒原因：ambient/, '换卡唤醒按语义层报环境唤醒');
    assert.match(refreshWake, /不要在聊天里提起换卡这件事/, '卡块交代了别提换卡');
    assert.match(refreshWake, /被叫醒不等于要说话/, '通用收尾段允许这次不说话');
    h.wakeScheduler.forget(st.key);

    // 「聊天模式每条消息都带卡所以不需要唤醒」随会话模式（chat/reserved/reserved2）一起删除，
    // 覆盖点转移到准入/行为：`refreshRoleNowV2` 只看 socialV2 是否关闭/暂停（src/bridge.js:14856）。
    h.socialV2.paused = true;
    assert.equal(h.refreshRoleNowV2().skipped, 'notV2', '主动层暂停时立即刷新直接跳过');
    h.socialV2.paused = false;
  });
});

// ── 接口：AI 调用 qq_get_prompt 记为已读；控制台 /api/role 的 apply 选项 ────────────────
const CONSOLE = { 'x-console-token': 'fixture-console-token' };
function call(port, pathname, { method = 'GET', headers = {}, body } = {}) {
  const hd = { 'content-type': 'application/json', ...CONSOLE, ...headers };
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers: hd }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(data); } catch {} resolve({ status: res.statusCode, json, body: data }); });
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

test('④ 接口：qq_get_prompt 记为已读；/api/role 下次唤醒 / 立即', async () => {
  await withHarness(async (h) => {
    const gsid = await h.ensureSession(GROUP_KEY);
    const server = h.startConsoleServer();
    if (!server.listening) await new Promise((r) => server.once('listening', r));
    const port = server.address().port;
    try {
      const token = h.getSocialV2State(GROUP_KEY).agentToken;
      const p = await call(port, `/api/socialV2/prompt?key=${encodeURIComponent(GROUP_KEY)}`, { headers: { 'x-agent-token': token } });
      assert.equal(p.status, 200, p.body);
      assert.equal(h.roleRefresh.needsRefresh(GROUP_KEY, gsid, h.currentRoleFingerprintV2()), false, 'AI 读卡后记为已读');

      const next = await call(port, '/api/role', { method: 'POST', body: { role: '测试鱼-2' } });
      assert.equal(next.status, 200, next.body);
      assert.equal(next.json.refresh.apply, 'nextWake', '默认下次唤醒');
      assert.equal(next.json.refresh.pending, 1, '一个会话等下次唤醒读新卡');
      assert.ok(!null, '默认不立即唤醒');

      const now = await call(port, '/api/role', { method: 'POST', body: { role: '测试鱼-2', apply: 'immediate' } });
      assert.equal(now.json.refresh.apply, 'immediate');
      assert.equal(now.json.refresh.woke, 1, '立即唤醒还没读到新卡的会话');
      const st = h.getSocialV2State(GROUP_KEY);
      assert.equal(h.wakeScheduler.stateOf(st.key).reason, 'roleRefresh');
      h.wakeScheduler.forget(st.key);

      const nextSession = await h.ensureSession(GROUP_KEY);
      assert.notEqual(nextSession, gsid, '换角必须隔离旧会话');
      const back = await call(port, '/api/role', { method: 'POST', body: { role: '测试鱼', apply: 'immediate' } });
      assert.equal(back.json.refresh.woke, 1, '切回上一张卡：会话最近收到的还是另一张，仍算没读到');
    } finally { await new Promise((r) => server.close(r)); }
  });
});

// ── 人格卡总开关：注入块页关掉 core-persona 后，人格卡不参与对话侧的注入与读卡 ──
test('⑥ 关掉人格卡：不注入、不发「已清除角色」、不排读卡唤醒；打开后恢复', async () => {
  const h = await bridgeHarness({
    files: {
      'roles/测试鱼.md': CARD_A,
      'state/current-role.json': { role: '测试鱼', mode: 'active' },
    },
    config: { prompt: { nodes: { persona: { enabled: false } } } },
  });
  try {
    h.setMode('reserved2');
    await h.ensureSession(GROUP_KEY);
    h.noteCompaction(GROUP_KEY, 'agent');
    assert.equal(h.currentRoleHint(), '', '一代取卡口不给卡');
    assert.equal(h.currentRoleHintV2(), '', '二代取卡口不给卡');
    assert.equal(h.roleRefreshBlockV2(), '', '不推新卡');
    const wake = h.buildWakePromptV2(GROUP_KEY, 'atMention');
    assert.ok(!wake.includes(CARD_A), '唤醒提示词里没有人格正文');
    assert.ok(!wake.includes('角色卡已更新：'), '也不发「已清除角色」');
    assert.doesNotMatch(wake, /你仍然是|当前会话未设置角色卡/);
    assert.ok(!wake.includes('当前角色：'), '不再提示去读卡');
    assert.equal(h.refreshRoleNowV2().skipped, 'personaOff', '不排读卡唤醒');

    // 重新打开：同一个会话按「还没读到这一版」把卡完整给回。
    const server = h.startConsoleServer();
    if (!server.listening) await new Promise((r) => server.once('listening', r));
    const port = server.address().port;
    try {
      const on = await call(port, '/api/prompt/config', { method: 'PATCH', body: { changes: [{ id: 'persona', enabled: true }] } });
      assert.equal(on.status, 200, on.json?.error ?? on.body);
    } finally { await new Promise((r) => server.close(r)); }
    assert.ok(h.buildWakePromptV2(GROUP_KEY, 'atMention').includes(CARD_A), '打开后卡回到唤醒提示词');
  } finally { await h.close(); }
});

test('⑤ 接口：保存人格内容也能选生效方式；改的不是当前人格就不唤醒', async () => {
  await withHarness(async (h) => {
    const gsid = await h.ensureSession(GROUP_KEY);
    h.roleRefresh.markSeen(GROUP_KEY, gsid, h.currentRoleFingerprintV2());
    const server = h.startConsoleServer();
    if (!server.listening) await new Promise((r) => server.once('listening', r));
    const port = server.address().port;
    try {
      const other = await call(port, '/api/roles/update', { method: 'POST', body: { name: '测试鱼-2', content: CARD_B + '\n补一句。', apply: 'immediate' } });
      assert.equal(other.status, 200, other.body);
      assert.equal(other.json.refresh.notActive, true, '改的不是当前人格');
      assert.ok(!null, '不唤醒任何会话');
      assert.equal(h.roleRefresh.needsRefresh(GROUP_KEY, gsid, h.currentRoleFingerprintV2()), false, '当前卡没变');

      const next = await call(port, '/api/roles/update', { method: 'POST', body: { name: '测试鱼', content: CARD_B } });
      assert.equal(next.json.refresh.apply, 'nextWake', '默认下次唤醒');
      assert.equal(next.json.refresh.pending, 1);
      assert.ok(!null, '默认不立即唤醒');
      assert.match(h.buildWakePromptV2(GROUP_KEY, 'atMention'), /<persona>\n角色卡已更新：/);

      const now = await call(port, '/api/roles/update', { method: 'POST', body: { name: '测试鱼', content: CARD_B + '\n再补一句。', apply: 'immediate' } });
      assert.equal(now.json.refresh.woke, 1, '立即：唤醒还没读到新卡的会话');
      const st = h.getSocialV2State(GROUP_KEY);
      assert.equal(h.wakeScheduler.stateOf(st.key).reason, 'roleRefresh');
      // 紧接着在切换区再点一次「立即」：唤醒还在合并窗口里，不会多叫一次
      const again = await call(port, '/api/role', { method: 'POST', body: { role: '测试鱼', apply: 'immediate' } });
      assert.equal(again.json.refresh.woke, 0, '刚投递过这张卡，不重复叫');
      assert.equal(h.wakeScheduler.stateOf(st.key).reason, 'roleRefresh', '同一个待发唤醒，没有排第二个');
      h.wakeScheduler.forget(st.key);
    } finally { await new Promise((r) => server.close(r)); }
  });
});
