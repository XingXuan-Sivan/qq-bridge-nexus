// soulkit 人格适配器回归（docs/spec/PERSONA_PROVIDER.md）。
//
// 适配器只做协议翻译：端点、参数、三态映射、标题行剥离、ETag 透传。
// 这里用假 ctx，不连 soulkit、不碰磁盘——真实网络行为由 soulkit 自己的测试覆盖。
import assert from 'node:assert/strict';
import test from 'node:test';

import { activate } from '../builtin-plugins/soulkit-persona/index.mjs';

function makeCtx({ requestJson, config = {} } = {}) {
  const registered = [];
  const calls = [];
  const consoleRoutes = [];
  const ctx = {
    id: 'soulkit-persona',
    version: '0.2.0',
    config,
    log: () => {},
    persona: { register: (provider) => registered.push(provider), unregister: () => {} },
    console: { route: (definition) => consoleRoutes.push(definition) },
    http: {
      async requestJson(url, options = {}) {
        calls.push({ url, options });
        return requestJson(url, options);
      },
    },
  };
  return { ctx, registered, calls, consoleRoutes };
}

test('注册：契约、能力与无钩子', async () => {
  const { ctx, registered } = makeCtx({ requestJson: async () => ({ status: 200, etag: null, json: { mode: 'none' } }) });
  const result = await activate(ctx);
  assert.equal(registered.length, 1);
  const provider = registered[0];
  assert.equal(provider.id, 'soulkit');
  assert.equal(provider.contract, 'persona-provider/1');
  assert.deepEqual(provider.capabilities, {
    perSession: true,
    conditional: true,
    listable: true,
    catalog: true,
    create: true,
    update: true,
    rename: false,
    remove: false,
    // 会话级换绑：控制台选了哪张卡就同步到 soulkit 的绑定。
    bind: true,
  });
  assert.equal(typeof provider.get, 'function');
  // 目录能力：soul 列表 / 读一张卡 / 改提示词 / 新建；不实现删除与重命名。
  for (const method of ['list', 'read', 'update', 'create', 'card', 'bind', 'unbind']) {
    assert.equal(typeof provider[method], 'function', `提供 ${method}`);
  }
  assert.equal(provider.rename, undefined, '不实现重命名');
  assert.equal(provider.remove, undefined, '不实现删除');
  // 刷新时机由内核决定，插件不再自己挂在 onInbound 上。
  assert.deepEqual(result, {});
});

test('卡片：platform+key 参数、剥掉标题行、ETag 透传', async () => {
  const seen = [];
  const { ctx, registered, calls } = makeCtx({
    requestJson: async (url, options) => {
      seen.push({ url, options });
      return {
        status: 200,
        etag: 'W/"1"',
        json: { mode: 'card', name: '星苒', sha: '257399a91c', text: '【人格卡：星苒｜257399a91c】\n# 星苒\n\n正文第一段' },
      };
    },
  });
  await activate(ctx);
  const result = await registered[0].get('group:1047096216', { etag: 'W/"0"' });

  assert.equal(result.status, 'card');
  assert.equal(result.card.name, '星苒');
  assert.equal(result.card.text, '# 星苒\n\n正文第一段');
  assert.equal(result.etag, 'W/"1"');
  assert.equal(result.card.fingerprint, undefined, '指纹交给内核算，适配器不透传 soulkit 的 sha');

  assert.equal(calls.length, 1);
  const url = new URL(seen[0].url);
  assert.equal(url.pathname, '/api/persona/card');
  assert.equal(url.searchParams.get('platform'), 'qq');
  assert.equal(url.searchParams.get('key'), 'group:1047096216');
  assert.deepEqual(seen[0].options.headers, { 'if-none-match': 'W/"0"' });
});

test('新形态 key：发给 soulkit 时剥掉平台前缀', async () => {
  const seen = [];
  const { ctx, registered } = makeCtx({
    requestJson: async (url, options) => {
      seen.push({ url, options });
      return { status: 200, etag: 'W/"1"', json: { mode: 'card', name: '魅魔2', text: '# 魅魔2\n\n正文' } };
    },
  });
  await activate(ctx);
  await registered[0].get('qq:private:1000000002');
  await registered[0].get('qq:group:1047096216');
  assert.equal(new URL(seen[0].url).searchParams.get('key'), 'private:1000000002');
  assert.equal(new URL(seen[1].url).searchParams.get('key'), 'group:1047096216');
  assert.equal(new URL(seen[0].url).searchParams.get('platform'), 'qq');
});

test('304：条件请求命中，返回 not-modified 并带新 ETag', async () => {
  const { ctx, registered } = makeCtx({ requestJson: async () => ({ status: 304, etag: 'W/"9"', json: null }) });
  await activate(ctx);
  const result = await registered[0].get('group:1', { etag: 'W/"8"' });
  assert.deepEqual(result, { status: 'not-modified', etag: 'W/"9"' });
});

test('未绑定：none + reason；没有 key 时不发请求', async () => {
  let calls = 0;
  const { ctx, registered } = makeCtx({
    requestJson: async () => { calls += 1; return { status: 200, etag: null, json: { ok: true, mode: 'none', reason: 'unbound' } }; },
  });
  await activate(ctx);
  assert.deepEqual(await registered[0].get('group:999'), { status: 'none', reason: 'unbound' });
  assert.deepEqual(await registered[0].get(''), { status: 'none', reason: 'no-key' });
  assert.equal(calls, 1, '空 key 不应该打到 soulkit');
});

test('坏响应：未知 mode / 缺 name / 缺正文都抛错（由注册表降级，不在这里吞）', async () => {
  const { ctx, registered } = makeCtx({ requestJson: async () => ({ status: 200, etag: null, json: { mode: 'weird' } }) });
  await activate(ctx);
  await assert.rejects(() => registered[0].get('group:1'), /未知 mode/);

  const missing = makeCtx({ requestJson: async () => ({ status: 200, etag: null, json: { mode: 'card', name: '', text: 'x' } }) });
  await activate(missing.ctx);
  await assert.rejects(() => missing.registered[0].get('group:1'), /缺少 name/);

  const emptyText = makeCtx({ requestJson: async () => ({ status: 200, etag: null, json: { mode: 'card', name: '星苒', text: '【人格卡：星苒｜abc】' } }) });
  await activate(emptyText.ctx);
  await assert.rejects(() => emptyText.registered[0].get('group:1'), /正文/);
});

test('换绑：按 soul 反查角色再 switch，没有角色就现建，没有这张卡就报错', async () => {
  const seen = [];
  const characters = [{ id: 'ce7f390a1c49b', slug: '星苒', soul: 'saren' }];
  const souls = [{ id: 'saren', name: '星苒' }, { id: 'succubus', name: '魅魔' }];
  const { ctx, registered } = makeCtx({
    requestJson: async (url, options = {}) => {
      const path = String(url).replace(/^https?:\/\/[^/]+/, '');
      const body = typeof options.body === 'string' ? JSON.parse(options.body) : options.body;
      seen.push({ path, body });
      if (path.startsWith('/api/characters/create')) {
        const created = { id: 'new7c1', slug: body.name, soul: body.soul, name: body.name };
        characters.push(created);
        return { status: 200, etag: null, json: { ok: true, character: created } };
      }
      if (path.startsWith('/api/characters')) return { status: 200, etag: null, json: { characters } };
      if (path.startsWith('/api/souls')) return { status: 200, etag: null, json: { souls } };
      if (path.startsWith('/api/bindings')) {
        if (body?.action === 'unbind') throw new Error('会话 private:1 没有 active 绑定');
        return { status: 200, etag: null, json: { ok: true } };
      }
      throw new Error(`unexpected ${url}`);
    },
  });
  await activate(ctx);
  const provider = registered[0];

  await provider.bind('private:1', { id: 'saren' });
  const first = seen.at(-1);
  assert.match(first.path, /\/api\/bindings$/);
  assert.equal(first.body.action, 'switch');
  assert.equal(first.body.platform, 'qq');
  assert.equal(first.body.chat, 'private:1');
  // 控制台存的是 soul id，绑定要 character 引用：必须按 soul 命中角色的 id。
  assert.equal(first.body.characterId, 'ce7f390a1c49b');

  // 选了还没有角色的卡：现建一个角色再绑，而不是直接失败。
  await provider.bind('private:1', { id: 'succubus' });
  const created = seen.find((item) => item.path === '/api/characters/create');
  assert.equal(created.body.soul, 'succubus');
  assert.equal(created.body.name, '魅魔', '角色名用人格卡的名字');
  assert.equal(seen.at(-1).body.characterId, 'new7c1');

  await assert.rejects(() => provider.bind('private:1', { id: 'nope' }), /没有人格卡/);
  assert.equal(await provider.unbind('private:1'), null, '本来没绑：返回 null，不算错误');
});

test('配置：baseUrl 末尾斜杠与协议、timeoutMs 边界', async () => {
  const seen = [];
  const { ctx, registered } = makeCtx({
    config: { baseUrl: 'http://127.0.0.1:3110/', timeoutMs: 99 },
    requestJson: async (url, options) => { seen.push({ url, options }); return { status: 200, etag: null, json: { mode: 'none' } }; },
  });
  await activate(ctx);
  await registered[0].get('private:1');
  assert.match(seen[0].url, /^http:\/\/127\.0\.0\.1:3110\/api\/persona\/card\?/);
  assert.equal(seen[0].options.timeoutMs, 200);

  const badBase = makeCtx({
    config: { baseUrl: 'ftp://example.com' },
    requestJson: async (url) => { seen.push({ url }); return { status: 200, etag: null, json: { mode: 'none' } }; },
  });
  await activate(badBase.ctx);
  await badBase.registered[0].get('group:1');
  assert.match(seen[1].url, /^http:\/\/127\.0\.0\.1:3110\//);
});

test('页面接口：注册 GET /ping 供控制台验证链路', async () => {
  const { ctx, consoleRoutes } = makeCtx({ requestJson: async () => ({ status: 200, etag: null, json: { mode: 'none' } }) });
  await activate(ctx);
  assert.equal(consoleRoutes.length, 1);
  assert.equal(consoleRoutes[0].method, 'GET');
  assert.equal(consoleRoutes[0].path, '/ping');
  const result = consoleRoutes[0].handler({});
  assert.equal(result.json.ok, true);
  assert.equal(result.json.plugin, 'soulkit-persona');
  assert.equal(result.json.version, '0.2.0');
});
