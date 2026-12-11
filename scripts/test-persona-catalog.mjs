//   ① 目录 = 注册表 ∪ 缓存副本：插件不在册时仍列出用过的卡（stale + unavailable），默认人格对得上；
//   ② 单卡正文：内部卡读文件；外部卡离线回缓存并标 stale、不可编辑；两张都没有就 404；
//   ③ 默认：只有缓存副本的外部卡也能设为默认（写进 config.json，不等 provider 上线）；
//   ④ 内部改名：卡名只是显示名——文件跟着换，config 默认与会话绑定一起跟随；
//   ⑤ 外部改名：provider 声明 rename 才能改，uid 不变、缓存名字同步；没声明就 501。
import test from 'node:test';
import assert from 'node:assert/strict';
import './fixtures/session-grammar.mjs';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const GROUP = 'qq:group:456';
const OWNER = 'qq:private:123';
const CONSOLE = { 'x-console-token': 'fixture-console-token' };
const CARD_A = '# 角色卡：甲鱼\n你是甲鱼，说话很凶。';
const CARD_B = '# 角色卡：乙鱼\n你是乙鱼，说话软软的。';
const SAREN_CACHE = {
  provider: 'soulkit',
  id: 'saren',
  name: '星苒',
  description: '外部卡',
  text: '星苒的缓存正文 CACHED-SAREN',
  chars: 20,
  updatedAt: null,
  cachedAt: '2026-12-03T00:00:00.000Z',
};

function call(port, pathname, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    // pathname 由调用方编码（含中文的值用 encodeURIComponent）：这里再 encodeURI 一次会把 `%` 再转义一遍。
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers: { 'content-type': 'application/json', ...CONSOLE, ...headers } }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => { let json = null; try { json = JSON.parse(data); } catch {} resolve({ status: res.statusCode, json, body: data }); });
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

/** 一个只有人格 provider 的插件内核：其余钩子照抄夹具桩，避免启动路径上的调用落空。 */
function kernelWith(provider) {
  const entry = {
    id: provider.id,
    plugin: 'fixture',
    contract: 'persona-provider/1',
    capabilities: { ...provider.capabilities },
  };
  return async () => ({
    init: async () => {},
    emitEvent: async () => {},
    dispatchInboundFilter: async () => ({ dropped: false, text: null, changedBy: null }),
    dispatchOutboundTransform: async (payload) => ({ segments: payload.segments, dropped: false, changedBy: null }),
    preparePrompt: async () => ({ prepared: {}, warnings: [], timedOut: false }),
    personaResolve: () => null,
    personaWarm: async () => null,
    taskTypes: () => [],
    hasTaskType: () => false,
    validateTaskType: () => null,
    runTaskType: async () => ({ status: 'sent' }),
    status: () => ({ enabled: true, plugins: [], persona: { id: provider.id } }),
    shutdown: async () => {},
    personaProviders: () => [entry],
    personaProviderById: (id) => (String(id) === provider.id ? provider : null),
    personaProvider: () => provider,
  });
}

/** 外部卡 provider：目录 + 正文 + 编辑 + 改名，调用记在 calls 里。 */
function fakeProvider({ capabilities = {}, cards = [] } = {}) {
  const calls = [];
  const store = new Map(cards.map((card) => [card.id, { ...card }]));
  const provider = {
    id: 'soulkit',
    contract: 'persona-provider/1',
    capabilities: { perSession: true, conditional: false, listable: true, ...capabilities },
    calls,
    store,
    async get() { return { status: 'none' }; },
    async list() {
      return [...store.values()].map((card) => ({ id: card.id, name: card.name, chars: card.text.length }));
    },
    async read(id) {
      const card = store.get(String(id));
      if (!card) throw new Error('角色卡不存在');
      return { ...card };
    },
    async update(id, patch) {
      const card = store.get(String(id));
      if (!card) throw new Error('角色卡不存在');
      card.text = String(patch?.text ?? card.text);
      calls.push(['update', id, card.text]);
      return { ...card };
    },
    async rename(id, nextName) {
      const card = store.get(String(id));
      if (!card) throw new Error('角色卡不存在');
      card.name = String(nextName);
      calls.push(['rename', id, String(nextName)]);
      return { ...card };
    },
  };
  return provider;
}

async function withHarness(run, { config, files, globals } = {}) {
  const h = await bridgeHarness({ config, files, globals });
  try {
    h.setMode('reserved2');
    const server = h.startConsoleServer();
    if (!server.listening) await new Promise((r) => server.once('listening', r));
    const port = server.address().port;
    try {
      await run(h, port);
    } finally {
      await new Promise((r) => server.close(r));
    }
  } finally {
    await h.close();
  }
}

const readConfig = (h) => JSON.parse(fs.readFileSync(path.join(h.temp, 'config.json'), 'utf8'));

test('① 插件不在册时仍列出用过的缓存卡，默认人格对得上', async () => {
  await withHarness(async (h, port) => {
    const got = await call(port, '/api/personas');
    assert.equal(got.status, 200, got.body);
    const saren = got.json.items.find((item) => item.uid === 'soulkit:saren');
    assert.ok(saren, '缓存副本要出现在目录里');
    assert.equal(saren.name, '星苒', '显示的是卡名，不是 id');
    assert.equal(saren.id, 'saren', 'id 仍是 provider 侧的标识');
    assert.equal(saren.stale, true);
    assert.equal(saren.unavailable, true, '插件不在册：只剩缓存副本');
    assert.equal(saren.default, true, 'config 里的默认人格要对上这张卡');
    assert.deepEqual(saren.capabilities, {}, '没有 provider，就没有可写能力');
    assert.match(got.json.providerErrors.soulkit, /未注册/);
    assert.equal(got.json.default, 'soulkit:saren');
    const provider = got.json.providers.find((item) => item.id === 'soulkit');
    assert.equal(provider.registered, false, '未注册的 provider 也要出现在 providers 里（页面据此解释状态）');
  }, {
    config: { role: { default: 'soulkit:saren' } },
    files: { 'state/persona-cache/soulkit/saren.json': SAREN_CACHE },
  });
});

test('② 单卡正文：内部读文件；外部离线回缓存副本，可读不可写', async () => {
  await withHarness(async (h, port) => {
    const local = await call(port, '/api/personas/card?uid=' + encodeURIComponent('local:甲鱼'));
    assert.equal(local.status, 200, local.body);
    assert.equal(local.json.source, 'local');
    assert.equal(local.json.editable, true);
    assert.ok(local.json.text.includes('说话很凶'));

    const cached = await call(port, '/api/personas/card?uid=' + encodeURIComponent('soulkit:saren'));
    assert.equal(cached.status, 200, cached.body);
    assert.equal(cached.json.stale, true);
    assert.equal(cached.json.editable, false);
    assert.equal(cached.json.name, '星苒');
    assert.ok(cached.json.text.includes('CACHED-SAREN'));
    assert.match(cached.json.error, /未注册/);

    const missing = await call(port, '/api/personas/card?uid=' + encodeURIComponent('soulkit:ghost'));
    assert.equal(missing.status, 404, '既没有 provider 也没有缓存：明确 404');
  }, {
    files: {
      'roles/甲鱼.md': CARD_A,
      'state/persona-cache/soulkit/saren.json': SAREN_CACHE,
    },
  });
});

test('③ 只有缓存副本的外部卡也能设为默认，写进 config.json', async () => {
  await withHarness(async (h, port) => {
    const got = await call(port, '/api/personas/default', { method: 'POST', body: { uid: 'soulkit:saren' } });
    assert.equal(got.status, 200, got.body);
    assert.equal(got.json.cached, true);
    assert.equal(readConfig(h).role.default, 'soulkit:saren');
    assert.equal(h.readRoleState().role, 'soulkit:saren', '内存里的默认人格要立刻生效');

    const ghost = await call(port, '/api/personas/default', { method: 'POST', body: { uid: 'soulkit:ghost' } });
    assert.equal(ghost.status, 404, '没有缓存副本就不能设成默认（设了也注入不了）');
    assert.equal(readConfig(h).role.default, 'soulkit:saren', '失败不能动已有的默认值');
  }, {
    files: { 'state/persona-cache/soulkit/saren.json': SAREN_CACHE },
  });
});

test('④ 内部改名：文件跟着换，默认人格与会话绑定一起跟随', async () => {
  await withHarness(async (h, port) => {
    await h.ensureSession(GROUP);
    await h.ensureSession(OWNER);
    h.writeRoleStateFull({ role: '甲鱼', mode: 'active', byKey: { [GROUP]: '乙鱼' } });

    const got = await call(port, '/api/personas/rename', { method: 'POST', body: { uid: 'local:甲鱼', name: '丙鱼' } });
    assert.equal(got.status, 200, got.body);
    assert.equal(got.json.uid, 'local:丙鱼', 'uid 跟着新名字走');
    assert.equal(got.json.currentFollowed, true);
    assert.ok(fs.existsSync(path.join(h.temp, 'roles', '丙鱼.md')), '文件要换名');
    assert.ok(!fs.existsSync(path.join(h.temp, 'roles', '甲鱼.md')));
    assert.equal(readConfig(h).role.default, '丙鱼', 'config 里的默认人格要跟随改名');
    assert.equal(h.readRoleState().byKey[GROUP], '乙鱼', '别的会话不受影响');

    const second = await call(port, '/api/personas/rename', { method: 'POST', body: { uid: 'local:乙鱼', name: '丁鱼' } });
    assert.equal(second.status, 200, second.body);
    assert.deepEqual(second.json.keysFollowed, [GROUP], '单独用它的会话要跟着改');
    assert.equal(h.readRoleState().byKey[GROUP], '丁鱼');

    const builtin = await call(port, '/api/personas/rename', { method: 'POST', body: { uid: 'local:小鲸鱼', name: '鲸鱼' } });
    assert.equal(builtin.status, 400, '内置卡的名字用于「重置」定位原版，不能改');
    assert.match(builtin.json.error, /内置人格/);
  }, {
    config: { role: { default: '甲鱼' } },
    files: {
      'roles/甲鱼.md': CARD_A,
      'roles/乙鱼.md': CARD_B,
    },
  });
});

test('⑤ 外部改名：有 rename 能力才改得动，uid 不变、缓存名字同步', async () => {
  const provider = fakeProvider({
    capabilities: { catalog: true, update: true, rename: true },
    cards: [{ id: 'saren', name: '星苒', text: '在线正文 ONLINE-SAREN' }],
  });
  await withHarness(async (h, port) => {
    const list = await call(port, '/api/personas');
    const saren = list.json.items.find((item) => item.uid === 'soulkit:saren');
    assert.ok(saren, list.body);
    assert.equal(saren.name, '星苒', '在线时以 provider 的目录为准');
    assert.equal(saren.unavailable, false);
    assert.equal(saren.capabilities.rename, true);

    const card = await call(port, '/api/personas/card?uid=' + encodeURIComponent('soulkit:saren'));
    assert.equal(card.status, 200, card.body);
    assert.equal(card.json.stale, false);
    assert.equal(card.json.editable, true);
    assert.ok(card.json.text.includes('ONLINE-SAREN'));

    const got = await call(port, '/api/personas/rename', { method: 'POST', body: { uid: 'soulkit:saren', name: '星苒·改' } });
    assert.equal(got.status, 200, got.body);
    assert.equal(got.json.uid, 'soulkit:saren', '身份是 id，改名不动 uid');
    assert.deepEqual(provider.calls.at(-1), ['rename', 'saren', '星苒·改'], '契约是 rename(id, nextName)');
    const cached = JSON.parse(fs.readFileSync(path.join(h.temp, 'state', 'persona-cache', 'soulkit', 'saren.json'), 'utf8'));
    assert.equal(cached.name, '星苒·改', '缓存副本的名字要同步，否则离线时显示旧名');
    assert.ok(cached.text.includes('ONLINE-SAREN'), '改名不能把缓存正文冲掉');
  }, {
    globals: { createPluginKernel: kernelWith(provider) },
  });
});

test('⑤ 外部改名：provider 没声明 rename 时给出可行出路（501）', async () => {
  const provider = fakeProvider({
    capabilities: { catalog: true, update: true },
    cards: [{ id: 'saren', name: '星苒', text: '正文' }],
  });
  await withHarness(async (h, port) => {
    const got = await call(port, '/api/personas/rename', { method: 'POST', body: { uid: 'soulkit:saren', name: '新名' } });
    assert.equal(got.status, 501, got.body);
    assert.match(got.json.error, /另存为内部人格/);
    assert.equal(provider.calls.length, 0, '不支持就不能静默调用');
  }, {
    globals: { createPluginKernel: kernelWith(provider) },
  });
});
