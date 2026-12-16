// 插件市场回归（docs/spec/PLUGIN_MARKET.md §2 / §4 / §5 / §5.6）。
//
// 市场是「半个网络功能」，集成时最容易炸的四处：
//   1. 索引里一条脏数据不能带走整份索引，坏的是那一行而不是这一个源；
//   2. 四种安装写法归一后必须与索引条目的下载地址严格一致，否则「卡片说 A、实际装 B」；
//   3. 缓存命中、强制刷新、源不可达时回退磁盘缓存三条路径都要能走通；
//   4. 只有「从市场装、且源还在配置里」的插件才允许检查与执行更新。
//
// 全部离线：fetch 用夹具替换，缓存写在临时目录，不碰仓库 state/。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createMarket, parseIndex, resolveDownloadUrl } from '../src/plugins/market.mjs';
import { compareVersion } from '../src/plugins/version.mjs';

const BRIDGE_SRC = fs.readFileSync(new URL('../src/bridge-runtime.js', import.meta.url), 'utf8');

// 索引源写在 config.json 的 plugins 段里；桥接启动时若没把这一段交给内核，内核会按默认单源起来，
// 下一次写配置还会把用户配的源覆盖掉（重启一次就丢）。
test('bridge hands the raw plugins section to the kernel', () => {
  assert.match(BRIDGE_SRC, /plugins: file\.plugins && typeof file\.plugins === 'object' \? file\.plugins : \{\}/);
});

const SOURCE = 'https://example.com/market/index.json';
const OTHER_SOURCE = 'https://example.com/other/index.json';

/** 一条合法条目；用 overrides 把某一项改坏来构造脏数据。 */
function entry(name, overrides = {}) {
  return {
    name,
    title: `${name} 标题`,
    description: `${name} 的说明`,
    version: '1.0.0',
    download: `https://example.com/${name}.zip`,
    ...overrides,
  };
}

function indexBody(plugins, extra = {}) {
  return JSON.stringify({ format: 1, title: '示例市场', updatedAt: '2026-12-01T00:00:00.000Z', plugins, ...extra });
}

/** 夹具 fetch：把 `body` 当作索引正文返回，同时记下调用次数。 */
function fakeFetch(body, calls) {
  return async (url) => {
    calls?.push(url);
    return {
      ok: true,
      url,
      status: 200,
      text: async () => body,
      arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
    };
  };
}

function makeMarket({ stateDir, body, fetch, coreVersion, installedOf, originOf, installResult } = {}) {
  const calls = [];
  const installs = [];
  const market = createMarket({
    stateDir: stateDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'market-')),
    getConfig: () => ({ market: { indexes: [{ url: SOURCE, title: '示例源' }], tools: { search: true, install: false } } }),
    coreVersion: coreVersion ?? '0.5.0',
    fetch: fetch ?? fakeFetch(body ?? indexBody([entry('alpha'), entry('beta')]), calls),
    installedOf: installedOf ?? (() => null),
    originOf: originOf ?? (() => null),
    install: async (input) => {
      installs.push(input);
      return installResult ?? { ok: true, plugin: { id: input.name ?? 'alpha', version: '1.0.0' } };
    },
    uninstall: async () => ({ ok: true }),
    log: () => {},
  });
  return { market, calls, installs, stateDir };
}

/** 把磁盘缓存改成很旧：用来测过期后先返回旧数据、再后台刷新。 */
function ageDiskCache(stateDir, fetchedAt = '2020-01-01T00:00:00.000Z') {
  const dir = path.join(stateDir, 'plugins', 'market');
  const file = path.join(dir, fs.readdirSync(dir).find((name) => name.endsWith('.json')));
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  raw.fetchedAt = fetchedAt;
  fs.writeFileSync(file, `${JSON.stringify(raw, null, 2)}\n`);
}

test('索引解析（M1）：条目按名排序，readme 保留给详情', () => {
  const parsed = parseIndex(indexBody([
    entry('beta'),
    entry('alpha', { readme: '# 说明', category: '记忆', tags: ['记忆', '检索'] }),
    entry('gamma', { readme: '正文' }),
  ]), { source: SOURCE });
  assert.equal(parsed.title, '示例市场');
  assert.equal(parsed.dropped, 0);
  assert.deepEqual(parsed.entries.map((item) => item.name), ['alpha', 'beta', 'gamma']);
  assert.equal(parsed.entries[0].readme, '# 说明');
  assert.equal(parsed.entries[0].category, '记忆');
  assert.deepEqual(parsed.entries[0].tags, ['记忆', '检索']);
});

test('索引解析（M9）：桥接版本区间、平台与星数只在合法时保留', () => {
  const parsed = parseIndex(indexBody([
    entry('alpha', { coreVersion: '>=0.5.0,<1.0.0', platforms: ['qq', 'QQ', 'telegram', 'qq'], stars: 128 }),
  ]), { source: SOURCE });
  assert.equal(parsed.entries[0].coreVersion, '>=0.5.0,<1.0.0');
  assert.deepEqual(parsed.entries[0].platforms, ['qq', 'telegram']);
  assert.equal(parsed.entries[0].stars, 128);

  const badRange = parseIndex(indexBody([entry('alpha', { coreVersion: '0.5' })]), { source: SOURCE });
  assert.equal(badRange.entries[0].coreVersion, undefined, '区间写错就当没写');

  const badStars = parseIndex(indexBody([entry('alpha', { stars: -1 })]), { source: SOURCE });
  assert.equal(badStars.entries[0].stars, undefined, '星数必须是非负整数');
});

test('索引解析（M2）：坏条目只丢自己，坏格式整份拒绝', () => {
  const parsed = parseIndex(indexBody([
    entry('ok-one'),
    entry('ok-two', { title: '' }),
    entry('ok-three', { version: '1.0' }),
    entry('Bad_Name'),
    entry('ok-four', { download: 'http://example.com/x.zip' }),
    entry('ok-five'),
    entry('ok-five'),
  ]));
  assert.deepEqual(parsed.entries.map((item) => item.name), ['ok-five', 'ok-one']);
  assert.equal(parsed.dropped, 5);
  assert.throws(() => parseIndex('{}'), (error) => error.code === 'invalid-index');
  assert.throws(() => parseIndex('{"format":1,"plugins":{}}'), (error) => error.code === 'invalid-index');
  assert.throws(() => parseIndex('<html>'), (error) => error.code === 'invalid-index');
});

test('安装地址归一（M3）：四种写法与非法输入', () => {
  assert.deepEqual(resolveDownloadUrl('owner/repo'), {
    downloadUrl: 'https://codeload.github.com/owner/repo/zip/HEAD',
    directory: null,
  });
  assert.deepEqual(resolveDownloadUrl('https://github.com/owner/repo'), {
    downloadUrl: 'https://codeload.github.com/owner/repo/zip/HEAD',
    directory: null,
  });
  assert.deepEqual(resolveDownloadUrl('https://github.com/owner/repo/tree/dev/plugins/demo'), {
    downloadUrl: 'https://codeload.github.com/owner/repo/zip/dev',
    directory: 'plugins/demo',
  });
  assert.deepEqual(resolveDownloadUrl('https://example.com/x.zip'), {
    downloadUrl: 'https://example.com/x.zip',
    directory: null,
  });
  for (const bad of ['', './local.zip', 'file:///tmp/x.zip', 'ftp://example.com/x.zip', 'javascript:alert(1)']) {
    assert.throws(() => resolveDownloadUrl(bad), (error) => error.code === 'invalid-url', bad);
  }
});

test('版本比较（M4）：按段比数字而不是字典序', () => {
  assert.equal(compareVersion('1.10.0', '1.9.0'), 1);
  assert.equal(compareVersion('0.9.9', '1.0.0'), -1);
  assert.equal(compareVersion('1.0.0', '1.0.0'), 0);
});

test('列表（M5）：带已装版本、不带 readme，内存缓存命中且可强制刷新', async () => {
  const { market, calls } = makeMarket({
    body: indexBody([entry('alpha', { readme: '# 说明' }), entry('beta')]),
    installedOf: (name) => (name === 'alpha' ? { version: '0.9.0', enabled: true } : null),
  });
  const first = await market.list({});
  assert.equal(first.ok, true);
  assert.equal(first.source, SOURCE);
  assert.equal(first.total, 2);
  assert.equal(first.stale, false);
  assert.equal(first.entries[0].installed?.version, '0.9.0');
  assert.equal(first.entries[1].installed, null);
  assert.equal(first.entries[0].readme, undefined);
  assert.equal(calls.length, 1);

  await market.list({});
  assert.equal(calls.length, 1, '第二次读内存缓存，不该再请求索引源');

  await market.list({ refresh: true });
  assert.equal(calls.length, 2, 'refresh 必须跳过缓存');
});

test('列表（M6）：源不可达时回退磁盘缓存并标 stale', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'market-'));
  const online = makeMarket({ stateDir, body: indexBody([entry('alpha')]) });
  await online.market.list({});
  ageDiskCache(stateDir);

  const offline = createMarket({
    stateDir,
    getConfig: () => ({ market: { indexes: [{ url: SOURCE, title: '示例源' }], tools: { search: true, install: false } } }),
    coreVersion: '0.5.0',
    fetch: async () => { throw new Error('offline'); },
    installedOf: () => null,
    originOf: () => null,
    install: async () => ({ ok: true }),
    uninstall: async () => ({ ok: true }),
    log: () => {},
  });
  const fallback = await offline.list({});
  assert.equal(fallback.stale, true);
  assert.equal(fallback.total, 1);
});

test('列表（M7）：未配置的索引源判 invalid-source', async () => {
  const { market } = makeMarket({});
  await assert.rejects(() => market.list({ source: OTHER_SOURCE }), (error) => error.code === 'invalid-source');
});

test('安装（M8）：市场安装校验地址与桥接版本区间，成功的来源写 remote + market', async () => {
  const body = indexBody([entry('alpha', { coreVersion: '>=0.6.0' })]);

  const tooOld = makeMarket({ body });
  await assert.rejects(
    () => tooOld.market.installFromUrl({ url: 'https://example.com/alpha.zip', source: SOURCE, name: 'alpha' }),
    (error) => error.code === 'unsupported-version',
  );

  const tooNew = makeMarket({ body: indexBody([entry('alpha', { coreVersion: '>=0.4.0,<0.5.0' })]) });
  await assert.rejects(
    () => tooNew.market.installFromUrl({ url: 'https://example.com/alpha.zip', source: SOURCE, name: 'alpha' }),
    (error) => error.code === 'unsupported-version',
  );

  const inRange = makeMarket({ body: indexBody([entry('alpha', { coreVersion: '>=0.5.0,<1.0.0' })]) });
  const installed = await inRange.market.installFromUrl({ url: 'https://example.com/alpha.zip', source: SOURCE, name: 'alpha' });
  assert.equal(installed.ok, true, '区间内可以装');

  const mismatch = makeMarket({ body: indexBody([entry('alpha')]) });
  await assert.rejects(
    () => mismatch.market.installFromUrl({ url: 'https://example.com/other.zip', source: SOURCE, name: 'alpha' }),
    (error) => error.code === 'invalid-url',
  );

  const ok = makeMarket({ body: indexBody([entry('alpha')]) });
  const result = await ok.market.installFromUrl({ url: 'https://example.com/alpha.zip', source: SOURCE, name: 'alpha' });
  assert.deepEqual(result, { ok: true, id: 'alpha', version: '1.0.0' });
  assert.equal(ok.installs.length, 1);
  assert.ok(Buffer.isBuffer(ok.installs[0].source), '市场安装把 zip 字节交给内核');
  assert.deepEqual(ok.installs[0].origin, {
    source: 'market',
    ref: 'https://example.com/alpha.zip',
    remote: SOURCE,
    market: 'alpha',
  });
});

test('更新检查（M9）：非市场来源、有新版本、已是最新', async () => {
  const body = indexBody([entry('alpha', { version: '1.0.0' })]);

  const local = makeMarket({
    body,
    installedOf: () => ({ version: '0.9.0', enabled: true }),
    originOf: () => ({ source: 'zip', ref: 'demo.zip' }),
  });
  assert.deepEqual(await local.market.checkUpdate('alpha'), {
    ok: true,
    status: 'unavailable',
    current: '0.9.0',
    reason: 'no-remote',
  });

  const origin = { source: 'market', remote: SOURCE, market: 'alpha' };
  const behind = makeMarket({
    body,
    installedOf: () => ({ version: '0.9.0', enabled: true }),
    originOf: () => origin,
  });
  const behindResult = await behind.market.checkUpdate('alpha');
  assert.equal(behindResult.status, 'available');
  assert.equal(behindResult.current, '0.9.0');
  assert.equal(behindResult.latest, '1.0.0');
  assert.equal(behindResult.entry?.name, 'alpha', '检查结果附带市场条目，供详情页取作者与发布时间');

  const ahead = makeMarket({
    body,
    installedOf: () => ({ version: '1.0.0', enabled: true }),
    originOf: () => origin,
  });
  const aheadResult = await ahead.market.checkUpdate('alpha');
  assert.equal(aheadResult.status, 'latest');
  assert.equal(aheadResult.current, '1.0.0');
  assert.equal(aheadResult.latest, '1.0.0');
  assert.equal(aheadResult.entry?.name, 'alpha');
});

test('更新检查（M10）：没有 origin 的手工插件按 id 在已配置的源里认领', async () => {
  const body = indexBody([entry('alpha', { version: '1.0.0' })]);

  const adopted = makeMarket({ body, installedOf: () => ({ version: '0.9.0', enabled: true }) });
  const adoptedResult = await adopted.market.checkUpdate('alpha');
  assert.equal(adoptedResult.status, 'available');
  assert.equal(adoptedResult.current, '0.9.0');
  assert.equal(adoptedResult.latest, '1.0.0');
  assert.equal(adoptedResult.entry?.name, 'alpha');

  const stranger = makeMarket({
    body: indexBody([entry('beta')]),
    installedOf: () => ({ version: '0.9.0', enabled: true }),
  });
  assert.deepEqual(await stranger.market.checkUpdate('alpha'), {
    ok: true,
    status: 'unavailable',
    current: '0.9.0',
    reason: 'not-found',
  });

  // 认领之后要能真的更新，并把来源补成市场来源——否则下次又得重新认领一次。
  const run = makeMarket({ body, installedOf: () => ({ version: '0.9.0', enabled: true }) });
  assert.deepEqual(await run.market.update('alpha'), { ok: true, id: 'alpha', from: '0.9.0', to: '1.0.0' });
  assert.deepEqual(run.installs[0].origin, {
    source: 'market',
    ref: 'https://example.com/alpha.zip',
    remote: SOURCE,
    market: 'alpha',
  });
});

test('列表（M11）：磁盘缓存还新时进程重启不先打网络', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'market-'));
  await makeMarket({ stateDir }).market.list({});

  let calls = 0;
  const restarted = createMarket({
    stateDir,
    getConfig: () => ({ market: { indexes: [{ url: SOURCE, title: '示例源' }], tools: { search: true, install: false } } }),
    coreVersion: '0.5.0',
    fetch: async () => { calls += 1; throw new Error('不该走网络'); },
    installedOf: () => null,
    originOf: () => null,
    install: async () => ({ ok: true }),
    uninstall: async () => ({ ok: true }),
    log: () => {},
  });
  const data = await restarted.list({});
  assert.equal(calls, 0, '磁盘缓存未过期时直接返回');
  assert.equal(data.stale, false);
  assert.equal(data.total, 2);
});

test('列表（M12）：并发冷启动共用同一次索引请求', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'market-'));
  const calls = [];
  const body = indexBody([entry('alpha')]);
  const market = createMarket({
    stateDir,
    getConfig: () => ({ market: { indexes: [{ url: SOURCE, title: '示例源' }], tools: { search: true, install: false } } }),
    coreVersion: '0.5.0',
    fetch: async (url) => {
      calls.push(url);
      await new Promise((resolve) => setTimeout(resolve, 30));
      return { ok: true, url, status: 200, text: async () => body };
    },
    installedOf: () => null,
    originOf: () => null,
    install: async () => ({ ok: true }),
    uninstall: async () => ({ ok: true }),
    log: () => {},
  });
  const [left, right] = await Promise.all([market.list({}), market.list({})]);
  assert.equal(calls.length, 1, '并发请求只发一次索引');
  assert.equal(left.total, 1);
  assert.equal(right.total, 1);
});

test('列表（M13）：磁盘缓存过期时先返回旧数据，后台刷新后下一次拿到新索引', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'market-'));
  await makeMarket({ stateDir, body: indexBody([entry('alpha')]) }).market.list({});
  ageDiskCache(stateDir);

  const freshBody = indexBody([entry('alpha'), entry('beta')]);
  let calls = 0;
  const market = createMarket({
    stateDir,
    getConfig: () => ({ market: { indexes: [{ url: SOURCE, title: '示例源' }], tools: { search: true, install: false } } }),
    coreVersion: '0.5.0',
    fetch: async (url) => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 80));
      return { ok: true, url, status: 200, text: async () => freshBody };
    },
    installedOf: () => null,
    originOf: () => null,
    install: async () => ({ ok: true }),
    uninstall: async () => ({ ok: true }),
    log: () => {},
  });
  const stale = await market.list({});
  assert.equal(stale.stale, true, '过期缓存先返回');
  assert.equal(stale.total, 1, '旧索引只有一条');
  const stillStale = await market.list({});
  assert.equal(stillStale.stale, true, '后台没补完之前一直标记为 stale');
  await new Promise((resolve) => setTimeout(resolve, 200));
  const updated = await market.list({});
  assert.equal(updated.stale, false);
  assert.equal(updated.total, 2, '后台刷新写回内存后拿到新索引');
  assert.equal(calls, 1, '过期后的追问不重复发起网络请求');
});

test('过期快照立即返回，后台、跟进和手动刷新共享同一次失败，恢复后可立即重试', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'market-'));
  await makeMarket({ stateDir }).market.list();
  ageDiskCache(stateDir);
  let calls = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { market } = makeMarket({ stateDir, fetch: async () => {
    calls++;
    await gate;
    return new Response(calls === 1 ? 'invalid' : indexBody([entry('gamma')]));
  } });
  const first = await market.list();
  assert.ok(first.stale && first.refreshing);
  assert.equal(first.total, 2);
  const wait = market.list({ wait: true });
  const manual = market.list({ refresh: true });
  release();
  for (const result of await Promise.all([wait, manual, market.list({ wait: true })])) {
    assert.ok(result.stale && !result.refreshing && result.recheckMs > 0);
    assert.deepEqual(result.entries, first.entries);
  }
  assert.equal((await market.list()).refreshing, false);
  assert.equal(calls, 1);
  assert.equal((await market.list({ refresh: true })).entries[0].name, 'gamma');
  assert.equal(calls, 2);
});

test('磁盘快照保存两种条件请求头，304 续期后读内存无额外网络请求', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'market-'));
  const modified = 'Thu, 03 Dec 2026 12:00:00 GMT';
  await makeMarket({ stateDir, fetch: async () => new Response(indexBody([entry('alpha')]), {
    headers: { etag: '"one"', 'last-modified': modified },
  }) }).market.list();
  ageDiskCache(stateDir);
  let count = 0;
  const { market } = makeMarket({ stateDir, fetch: async (_, { headers }) => {
    count++;
    assert.equal(headers['If-None-Match'], '"one"');
    assert.equal(headers['If-Modified-Since'], modified);
    return new Response(null, { status: 304 });
  } });
  assert.equal((await market.list({ wait: true })).stale, false);
  assert.equal((await market.list()).entries[0].name, 'alpha');
  assert.equal(count, 1);
  const fresh = makeMarket({ stateDir });
  assert.equal((await fresh.market.list()).total, 1);
  assert.equal(fresh.calls.length, 0);
});

test('冷启动失败有退避，手动刷新可提前重试', async () => {
  let attempts = 0;
  const { market } = makeMarket({ fetch: async () => {
    if (++attempts === 1) throw new Error('offline');
    return new Response(indexBody([]));
  } });
  await assert.rejects(market.list(), /offline/);
  await assert.rejects(market.list(), /offline/);
  assert.equal(attempts, 1);
  assert.equal((await market.list({ refresh: true })).total, 0);
  assert.equal(attempts, 2);
});

test('并发检查多个来源时限制并行数、按配置顺序选版本', async () => {
  const indexes = Array.from({ length: 6 }, (_, i) => ({ url: `https://example.com/${i}.json` }));
  let busy = 0, peak = 0, count = 0;
  const market = createMarket({
    stateDir: fs.mkdtempSync(path.join(os.tmpdir(), 'market-')),
    getConfig: () => ({ market: { indexes } }),
    installedOf: () => ({ version: '1.0.0' }),
    fetch: async url => {
      count++;
      peak = Math.max(peak, ++busy);
      const first = url === indexes[0].url;
      await new Promise(resolve => setTimeout(resolve, first ? 20 : 1));
      busy--;
      return new Response(indexBody([entry('alpha', { version: first ? '2.0.0' : '3.0.0' })]));
    },
  });
  const checks = await Promise.all([market.checkUpdate('alpha'), market.checkUpdate('alpha')]);
  assert.equal(peak, 3);
  assert.equal(count, indexes.length);
  assert.deepEqual(checks.map(result => result.latest), ['2.0.0', '2.0.0']);
});
