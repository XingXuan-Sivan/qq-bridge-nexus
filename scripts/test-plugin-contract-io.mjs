// 契约三件套：清单（apiVersion / events / 钩子配对）、HTTP 出口、提示词取数预算。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { API_VERSION, validateManifest } from '../src/plugins/manifest.mjs';
import { createHostApi } from '../src/plugins/host-api.mjs';
import { preparePrompt } from '../src/runtime/prompt-prepare.mjs';

function makePluginDir(raw) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-manifest-'));
  fs.writeFileSync(path.join(dir, 'index.mjs'), 'export function activate() { return {}; }\n');
  return { dir, check: (patch = {}) => validateManifest({ ...base(raw), ...patch }, patch.id ?? raw.id, dir) };
}

function base(raw) {
  return {
    id: 'demo',
    name: '演示',
    version: '1.0.0',
    apiVersion: API_VERSION,
    description: '',
    files: { main: 'index.mjs' },
    permissions: [],
    hooks: [],
    ...raw,
  };
}

test('清单只认当前 apiVersion，events 与 onEvent 互为条件', () => {
  const { check } = makePluginDir({ id: 'demo' });
  assert.equal(check().ok, true, JSON.stringify(check().errors));

  const noEvents = check({ hooks: ['onEvent'], events: undefined });
  assert.equal(noEvents.ok, false);
  assert.match(noEvents.errors.join(), /至少要列一个类型/);

  // 空数组等于「声明了却没订阅任何类型」：装上了但一辈子收不到事件。
  const emptyEvents = check({ hooks: ['onEvent'], events: [], permissions: ['events:observe'] });
  assert.equal(emptyEvents.ok, false);
  assert.match(emptyEvents.errors.join(), /至少要列一个类型/);

  const noHook = check({ hooks: [], events: ['message.received'], permissions: ['events:observe'] });
  assert.equal(noHook.ok, false);
  assert.match(noHook.errors.join(), /只有配合 onEvent 钩子/);

  const noPermission = check({ hooks: ['onEvent'], events: ['message.received'] });
  assert.equal(noPermission.ok, false);
  assert.match(noPermission.errors.join(), /events:observe/);

  const unknown = check({ hooks: ['onEvent'], events: ['message.edited'], permissions: ['events:observe'] });
  assert.equal(unknown.ok, false);
  assert.match(unknown.errors.join(), /未知事件类型/);

  const ok = check({ hooks: ['onEvent'], events: ['member.joined'], permissions: ['events:observe'] });
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  assert.deepEqual([...ok.manifest.events], ['member.joined']);
});

test('改写钩子各要各的权限', () => {
  const { check } = makePluginDir({ id: 'demo' });
  const inbound = check({ hooks: ['onInboundFilter'] });
  assert.equal(inbound.ok, false);
  assert.match(inbound.errors.join(), /inbound:filter/);

  const outbound = check({ hooks: ['onOutboundTransform'] });
  assert.equal(outbound.ok, false);
  assert.match(outbound.errors.join(), /outbound:transform/);

  const ok = check({ hooks: ['onInboundFilter', 'onOutboundTransform'], permissions: ['inbound:filter', 'outbound:transform'] });
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
});

test('已撤销的钩子名不再被接受', () => {
  const { check } = makePluginDir({ id: 'demo' });
  for (const hook of ['onInbound', 'onPlatformEvent', 'onBeforeWake', 'onReplyDecorate', 'onAfterSend', 'onOutbound']) {
    const result = check({ hooks: [hook], permissions: ['events:observe', 'inbound:filter'] });
    assert.equal(result.ok, false, `${hook} 仍被接受`);
    assert.match(result.errors.join(), /未知钩子/);
  }
});

function hostWith(fetchImpl, { permissions = ['http:request'] } = {}) {
  return createHostApi({
    id: 'demo',
    version: '1.0.0',
    permissions,
    config: {},
    stateDir: os.tmpdir(),
    log: () => {},
    deps: { fetch: fetchImpl },
  });
}

test('HTTP 出口：状态码可解释，非 2xx 不抛、也不是错误', async () => {
  const ctx = hostWith(async () => new Response('{"error":"missing"}', {
    status: 404,
    headers: { 'content-type': 'application/json', etag: 'W/"1"' },
  }));
  const result = await ctx.http.request('https://example.test/api');
  assert.equal(result.status, 404);
  assert.equal(result.ok, false);
  assert.equal(result.error, null);
  assert.equal(result.json.error, 'missing');
  assert.equal(result.headers.etag, 'W/"1"');
  assert.equal(Object.isFrozen(result), true);
  assert.equal(Object.isFrozen(result.headers), true);
});

test('HTTP 出口：默认不跟跳转，location 原样返回', async () => {
  let seenRedirect = null;
  const ctx = hostWith(async (_url, init) => {
    seenRedirect = init.redirect;
    return new Response('', { status: 302, headers: { location: 'https://example.test/next' } });
  });
  const result = await ctx.http.request('https://example.test/api');
  assert.equal(seenRedirect, 'manual');
  assert.equal(result.status, 302);
  assert.equal(result.headers.location, 'https://example.test/next');
});

test('HTTP 出口：follow 逐跳过地址校验，落在禁访地址就是 redirect 错误', async () => {
  const hops = [];
  const followed = hostWith(async (url) => {
    hops.push(url);
    if (hops.length === 1) return new Response('', { status: 302, headers: { location: '/next' } });
    return new Response('ok', { status: 200 });
  });
  const result = await followed.http.request('https://example.test/api', { redirect: 'follow' });
  assert.equal(result.ok, true);
  assert.equal(result.body, 'ok');
  assert.deepEqual(hops, ['https://example.test/api', 'https://example.test/next']);

  const denied = hostWith(async () => new Response('', { status: 307, headers: { location: 'http://169.254.169.254/latest/meta-data' } }));
  const blocked = await denied.http.request('https://example.test/api', { redirect: 'follow' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error.code, 'redirect');
});

test('HTTP 出口：超出上限是可判定的 too_large', async () => {
  const payload = 'x'.repeat(5000);
  const ctx = hostWith(async () => new Response(payload, { status: 200 }));
  const result = await ctx.http.request('https://example.test/big', { maxBytes: 1024 });
  assert.equal(result.status, 200);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'too_large');
  assert.equal(result.body, '');
});

test('HTTP 出口：传输层失败也给结果对象，带稳定 code', async () => {
  const denied = hostWith(async () => new Response('', { status: 200 }));
  const blocked = await denied.http.request('http://169.254.169.254/latest/meta-data');
  assert.equal(blocked.status, 0);
  assert.equal(blocked.error.code, 'blocked_url');

  const network = hostWith(async () => { throw new Error('ECONNREFUSED'); });
  assert.equal((await network.http.request('https://example.test/api')).error.code, 'network');

  const slow = hostWith((_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => {
      const error = new Error('aborted');
      error.name = 'AbortError';
      reject(error);
    });
  }));
  assert.equal((await slow.http.request('https://example.test/api', { timeoutMs: 200 })).error.code, 'timeout');

  const controller = new AbortController();
  controller.abort();
  const cancelled = await hostWith(async () => new Response('ok')).http.request('https://example.test/api', { signal: controller.signal });
  assert.equal(cancelled.error.code, 'aborted');
});

test('HTTP 出口：只在声明要 JSON 时把解析失败当错误', async () => {
  const ctx = hostWith(async () => new Response('<html>no</html>', { status: 200 }));
  const lenient = await ctx.http.request('https://example.test/page');
  assert.equal(lenient.ok, true);
  assert.equal(lenient.json, null);
  assert.equal(lenient.error, null);

  const strict = await ctx.http.request('https://example.test/page', { json: true });
  assert.equal(strict.ok, false);
  assert.equal(strict.error.code, 'invalid_json');
});

test('提示词取数：并发取数，超预算的节点按无数据处理', async () => {
  const values = {};
  const tree = {
    roots: [
      {
        id: 'people',
        owner: 'plugin:people',
        available: true,
        effectiveEnabled: true,
        prepare: async ({ sessionKey }) => { values.called = sessionKey; return { ok: 1 }; },
        render: () => '',
      },
      { id: 'off', owner: 'core', available: true, effectiveEnabled: false, prepare: async () => ({ nope: true }) },
    ],
  };
  const result = await preparePrompt({ tree, sessionKey: 'qq:group:1', budgetMs: 200 });
  assert.equal(values.called, 'qq:group:1');
  assert.deepEqual(result.prepared, { people: { ok: 1 } });
  assert.equal(result.timedOut, false);
});

test('提示词取数：卡住的节点不拖住整轮，也不影响其它节点', async () => {
  const tree = {
    roots: [
      { id: 'fast', owner: 'plugin:a', available: true, effectiveEnabled: true, prepare: async () => ({ quick: true }) },
      { id: 'slow', owner: 'plugin:b', available: true, effectiveEnabled: true, prepare: () => new Promise(() => {}) },
    ],
  };
  const startedAt = Date.now();
  const result = await preparePrompt({ tree, budgetMs: 150 });
  const elapsed = Date.now() - startedAt;
  assert.equal(elapsed < 1000, true, `应在一个预算内返回，实际 ${elapsed}ms`);
  assert.deepEqual(result.prepared, { fast: { quick: true } });
  assert.equal(result.timedOut, true);
  assert.equal(result.warnings.some((item) => item.id === 'slow' && item.code === 'prepare-timeout'), true);
});

test('提示词取数：超时告警只算真正没跑完的节点', async () => {
  const tree = {
    roots: [
      // 跑完了但没数据：不算超时，否则审计里分不清「被预算砍掉」与「本来就没数据」。
      { id: 'empty', owner: 'plugin:a', available: true, effectiveEnabled: true, prepare: async () => undefined },
      { id: 'slow', owner: 'plugin:b', available: true, effectiveEnabled: true, prepare: () => new Promise(() => {}) },
    ],
  };
  const result = await preparePrompt({ tree, budgetMs: 120 });
  assert.equal(result.timedOut, true);
  assert.deepEqual(result.warnings.map((item) => item.id), ['slow']);
});

test('提示词取数：节点抛错只记告警', async () => {
  const tree = {
    roots: [
      { id: 'boom', owner: 'plugin:a', available: true, effectiveEnabled: true, prepare: async () => { throw new Error('库连不上'); } },
      { id: 'fine', owner: 'plugin:b', available: true, effectiveEnabled: true, prepare: async () => 1 },
    ],
  };
  const result = await preparePrompt({ tree, budgetMs: 200 });
  assert.deepEqual(result.prepared, { fine: 1 });
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0].message, /库连不上/);
  assert.equal(result.warnings[0].code, 'prepare-error');
});
