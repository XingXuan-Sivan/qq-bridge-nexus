// 直通运行期：不装预设、提示只走首轮前缀、权限条目建会话时钉一次，
// 以及「会话详情 › 执行体与权限」「会话档案保存」两个端点。
//
// 这里钉的是**直通与注入的边界**：直通只做追加（提示注入、会话编排），不装预设；
// 注入才向执行体装桥接预设。权限条目由执行体自带的目录提供，建会话时钉一次并记基线。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import { FOLD_TEXT } from '../src/runtime/prompt-fold.mjs';

const PRIVATE = 'qq:private:123';
const GROUP = 'qq:group:456';
const CONSOLE = { 'x-console-token': 'fixture-console-token' };
const DIRECT = { agentPreset: 'agent-default' };

// 夹具只抄平台声明，不抄平台档案（那份是给人改的内容）。用到机制说明的用例自己给一份，
// 否则 `platformPromptFor` 读不到文件会退回空串，前缀通道的断言就变成了「断言空串」。
const PROMPT_FILE = {
  'profiles/platforms/qq/mechanics.md': [
    '<resident>',
    '<platform-shape>',
    '这里是一对一私聊。',
    '</platform-shape>',
    '<identity-rule>',
    '只认 QQ 号。',
    '</identity-rule>',
    '<content-shapes>',
    '文字为主。',
    '</content-shapes>',
    '</resident>',
    '<ondemand>',
    '<rare-shapes>',
    '引用、合并转发、表情包。',
    '</rare-shapes>',
    '</ondemand>',
    '',
  ].join('\n'),
};

function call(port, pathname, { method = 'GET', headers = {}, body, token } = {}) {
  const h = { 'content-type': 'application/json', ...CONSOLE, ...headers };
  if (token) h['x-agent-token'] = token;
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, path: pathname, method, headers: h }, (response) => {
      let data = '';
      response.on('data', (chunk) => { data += chunk; });
      response.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch {}
        resolve({ status: response.statusCode, json, body: data });
      });
    });
    request.on('error', reject);
    request.setTimeout(15000, () => request.destroy(new Error('request hung')));
    request.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

async function withServer(h, run) {
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  try { await run(server.address().port); }
  finally { await new Promise((resolve) => server.close(resolve)); }
}

const sessionPath = (suffix) => `/api/sessions/${encodeURIComponent(PRIVATE)}${suffix}`;

test('直通建会话：不挂预设，提示只走首轮前缀', async () => {
  const h = await bridgeHarness({ files: PROMPT_FILE });
  try {
    h.state.profiles[PRIVATE] = { ...DIRECT };
    assert.equal(h.passthroughOf(PRIVATE), true);
    assert.equal(h.modePreset(PRIVATE), undefined, '直通不向执行体要预设');
    await h.ensureSession(PRIVATE);

    const created = h.calls.created.at(-1);
    assert.ok(created, '建了会话');
    assert.equal(created.agentPreset, undefined, '直通不向执行体装预设');
    assert.equal(created.systemPrompt, undefined, '没有 system 通道，不能往 create 里塞');

    // 通道是常量：前缀就是唯一通道，没有可降级的第二态。
    const channel = h.promptChannelOf();
    assert.equal(channel.channel, 'prefix');
    assert.equal(channel.requested, 'prefix');
    assert.equal(channel.degraded, false);
  } finally {
    await h.close();
  }
});

test('注入建会话：向执行体装桥接预设', async () => {
  const h = await bridgeHarness();
  try {
    h.state.profiles[PRIVATE] = { agentPreset: 'injected' };
    assert.equal(h.passthroughOf(PRIVATE), false);
    assert.equal(h.modePreset(PRIVATE), 'bridge');
    await h.ensureSession(PRIVATE);
    assert.equal(h.calls.created.at(-1).agentPreset, 'bridge');
  } finally {
    await h.close();
  }
});

test('prefix 通道：仿真会话首轮带一次平台机制说明，重建会话后重新带', async () => {
  const h = await bridgeHarness({ files: PROMPT_FILE });
  try {
    // 平台机制说明只给仿真会话：Agent 会话（behavior none）自己就是执行体，不需要桥接介绍平台。
    h.setMode('reserved2');
    h.state.profiles[PRIVATE] = { behavior: 'social-v2' };
    const sessionId = await h.ensureSession(PRIVATE);

    // 没有 plan（引导唤醒 / 预览）时给全文，首轮靠它把机制说明带进历史。
    const first = h.platformPromptTextFor(PRIVATE);
    assert.ok(first.length > 0, '首轮要把平台机制说明带进去');

    const plan = h.platformPromptDecide(PRIVATE, sessionId);
    assert.equal(plan.mode, 'full', '没投递过就给全文');
    assert.ok(plan.fp, '有指纹才记台账，不然下次还会重复给');
    assert.equal(h.platformPromptTextFor(PRIVATE, plan), first);

    h.foldLedger.markRendered({ key: PRIVATE, sessionId, plans: [{ nodeId: 'mechanics', mode: plan.mode, fp: plan.fp }] });
    const later = h.platformPromptDecide(PRIVATE, sessionId);
    assert.equal(later.mode, 'ref', 'prefix 通道：首轮已进历史，之后给一行引用');
    assert.equal(h.platformPromptTextFor(PRIVATE, later), FOLD_TEXT);

    // 对端会话换了（重建/自愈）：台账里的记录不适用于新会话，要再带一次。
    h.sessions.bindSession(PRIVATE, 'fixture-rebuilt');
    const again = h.platformPromptDecide(PRIVATE, 'fixture-rebuilt');
    assert.equal(again.mode, 'full');
    assert.equal(h.platformPromptTextFor(PRIVATE, again), first);
  } finally {
    await h.close();
  }
});

test('权限条目：建会话时钉一次并记基线，回执不符就丢弃这条会话', async () => {
  const h = await bridgeHarness();
  try {
    h.state.profiles[PRIVATE] = { permission: 'workspace-write' };
    await h.ensureSession(PRIVATE);
    const mirror = h.state.profiles[PRIVATE].permissionMirror;
    assert.equal(mirror?.preset, 'workspace-write', '钉成功要把实际条目记成基线');
    assert.ok(mirror.at > 0);
    assert.ok(h.calls.commands.some((c) => c.line.trim() === '/permission workspace-write'), '钉的动作就是那条命令');
    assert.ok(h.ext.audit.tail(20).some((e) => e.event === 'permission.pin'));
    assert.equal(h.permissionDrifted(PRIVATE), false);

    // 对端回执说「preset read-only」：与要求不符 ⇒ 失败，且不得把假条目记成基线。
    await h.retireSession(PRIVATE);
    h.api.commands.execute = async () => ({
      result: { ok: true, value: { commandId: 'c', result: { kind: 'success', text: 'preset read-only' } } }
    });
    h.state.profiles[PRIVATE] = { permission: 'workspace-write' };
    await assert.rejects(() => h.ensureSession(PRIVATE), /权限条目设置失败/);
    assert.equal(h.state.profiles[PRIVATE].permissionMirror, undefined, '失败不能记基线');
    assert.ok(!h.sessions.get(PRIVATE), '钉不上的会话必须丢掉');
    assert.ok(h.ext.audit.tail(20).some((e) => e.event === 'permission.pin_failed'));
  } finally {
    await h.close();
  }
});

test('GET /api/sessions/:key/agent：给预设轴与权限条目，通道恒为前缀', async () => {
  const h = await bridgeHarness();
  try {
    // 会话行为覆盖：统一会话模型里 override 是四组字段对象，不再是预设名（行为档案层已删除）。
    h.state.profiles[PRIVATE] = { ...DIRECT, behavior: { suppress: { cooldownMs: 60000 } } };
    await h.ensureSession(PRIVATE);

    await withServer(h, async (port) => {
      const res = await call(port, sessionPath('/agent'));
      assert.equal(res.status, 200, res.body);
      const payload = res.json;
      assert.equal(payload.ok, true);
      assert.equal(payload.sessionId, h.sessions.get(PRIVATE));
      assert.equal(payload.instanceForeign, false);
      assert.equal(payload.agentPlatform.id, 'dsh');

      // 预设轴：档案选了直通，取值域是固定的两项。
      assert.equal(payload.agentPreset.mode, 'agent-default');
      assert.equal(payload.agentPreset.value, 'agent-default');
      assert.deepEqual(payload.agentPreset.options.map((item) => item.value), ['injected', 'agent-default']);
      assert.equal(payload.agentPreset.catalogDefault, 'injected');
      // 行为不再下发来源名：会话里没有行为入口，覆盖只在平台页改。
      assert.equal(payload.behavior, undefined);
      assert.deepEqual(payload.promptChannel, { channel: 'prefix', requested: 'prefix', degraded: false });

      // 权限段：条目名原样存盘，生效值来自执行体目录，pin 是钉下的基线。
      const permission = payload.permission;
      assert.equal(permission.value, 'inherit');
      assert.equal(permission.effective, 'workspace-write', '没设条目就跟随执行体目录的默认值');
      assert.equal(permission.fellBack, false);
      assert.deepEqual(permission.options.map((item) => item.value), ['read-only', 'workspace-write', 'danger-full-access']);
      assert.equal(permission.labels['workspace-write'], '工作区写入');
      assert.equal(permission.catalogDefault, 'workspace-write');
      assert.equal(permission.pin?.preset, 'workspace-write', '建会话时钉下的基线');
      assert.equal(typeof permission.peer, 'object', '对端此刻的权限条目单独一栏');

      // 没选预设轴的会话不猜取值：档案是 inherit，取值域与目录默认值照给。
      h.state.profiles[GROUP] = {};
      const chat = await call(port, `/api/sessions/${encodeURIComponent(GROUP)}/agent`);
      assert.equal(chat.status, 200, chat.body);
      assert.equal(chat.json.agentPreset.value, 'inherit');
      assert.equal(chat.json.agentPreset.catalogDefault, 'injected');
      assert.equal(chat.json.permission.value, 'inherit');
      assert.equal(chat.json.behavior, undefined, '行为来源名不再下发');

      // 会话不存在 ⇒ 404；带会话令牌 ⇒ 只允许控制台。
      const missing = await call(port, `/api/sessions/${encodeURIComponent('qq:group:999')}/agent`);
      assert.equal(missing.status, 404);
      const asAgent = await call(port, sessionPath('/agent'), { token: 'fixture-agent-token' });
      assert.equal(asAgent.status, 403, 'AI 不能读会话详情');
    });
  } finally {
    await h.close();
  }
});

test('PATCH /api/sessions/:key/profile：权限条目必须是执行体目录里的名字，预设轴可随时换', async () => {
  const h = await bridgeHarness();
  try {
    h.state.profiles[PRIVATE] = { ...DIRECT };
    await h.ensureSession(PRIVATE);

    await withServer(h, async (port) => {
      const bad = await call(port, sessionPath('/profile'), { method: 'PATCH', body: { permission: 'L2' } });
      assert.equal(bad.status, 400, '目录里没有的名字一律不接');
      assert.match(bad.json.error, /权限条目无效/);

      const ok = await call(port, sessionPath('/profile'), { method: 'PATCH', body: { permission: 'read-only' } });
      assert.equal(ok.status, 200, ok.body);
      assert.equal(ok.json.profile.permission, 'read-only');
      assert.equal(ok.json.permission.value, 'read-only');
      assert.equal(ok.json.permission.effective, 'read-only');
      assert.equal(h.state.profiles[PRIVATE].permissionMirror?.preset, 'workspace-write', '改条目不重钉，基线仍是上次钉下的');

      // 切换预设轴就是换执行体环境：换轴不动权限条目。
      const pinned = await call(port, sessionPath('/profile'), { method: 'PATCH', body: { agentPreset: 'injected' } });
      assert.equal(pinned.status, 200, pinned.body);
      assert.equal(pinned.json.profile.agentPreset, 'injected');
      assert.equal(pinned.json.permission.value, 'read-only', '换预设不动权限条目');

      const bogus = await call(port, sessionPath('/profile'), { method: 'PATCH', body: { agentPreset: 'bogus' } });
      assert.equal(bogus.status, 400);
      assert.match(bogus.json.error, /预设轴取值无效/);

      // 没建档的会话不接 PATCH：先建会话，再谈改什么都没意义。
      const missing = await call(port, `/api/sessions/${encodeURIComponent('qq:private:999')}/profile`, { method: 'PATCH', body: { permission: 'read-only' } });
      assert.equal(missing.status, 404);
    });
  } finally {
    await h.close();
  }
});
