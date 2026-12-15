// 系统新版本：src/lib/release-feed.mjs 的仓库解析、版本判定与缓存。
// 全部用假 fetch 与假时钟，绝不真的打 GitHub。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createReleaseFeed, parseGithubRepo } from '../src/lib/release-feed.mjs';

function releaseResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function counting(fetchImpl) {
  let calls = 0;
  const spy = async (...args) => { calls += 1; return fetchImpl(...args); };
  return { fetch: spy, count: () => calls };
}

test('parseGithubRepo：认 https / ssh / 带 .git 的写法，非 GitHub 返回 null', () => {
  assert.deepEqual(parseGithubRepo('https://github.com/XingXuan-Sivan/qq-bridge-nexus.git'), { owner: 'XingXuan-Sivan', repo: 'qq-bridge-nexus' });
  assert.deepEqual(parseGithubRepo('https://github.com/o/r'), { owner: 'o', repo: 'r' });
  assert.deepEqual(parseGithubRepo('git@github.com:o/r.git'), { owner: 'o', repo: 'r' });
  assert.deepEqual(parseGithubRepo('https://github.com/o/r/'), { owner: 'o', repo: 'r' });
  assert.equal(parseGithubRepo('https://gitlab.com/o/r.git'), null);
  assert.equal(parseGithubRepo(''), null);
  assert.equal(parseGithubRepo(null), null);
});

test('远端版本更高：hasUpdate=true，正文与发布页一起带回来', async () => {
  const feed = createReleaseFeed({
    repo: 'https://github.com/o/r.git',
    currentVersion: () => '0.5.0',
    fetchImpl: async () => releaseResponse({
      tag_name: 'v0.6.0',
      name: 'v0.6.0',
      body: '## 更新内容\n\n- 一条\n',
      html_url: 'https://github.com/o/r/releases/tag/v0.6.0',
      published_at: '2026-12-01T00:00:00Z',
    }),
  });
  const result = await feed.read();
  assert.equal(result.ok, true);
  assert.equal(result.current, '0.5.0');
  assert.equal(result.latest, '0.6.0');
  assert.equal(result.hasUpdate, true);
  assert.equal(result.notes, '## 更新内容\n\n- 一条\n');
  assert.equal(result.url, 'https://github.com/o/r/releases/tag/v0.6.0');
});

test('版本号相同或滞后：hasUpdate=false（不提示降级）', async () => {
  for (const tag of ['v0.5.0', 'v0.4.9']) {
    const feed = createReleaseFeed({
      repo: 'https://github.com/o/r',
      currentVersion: '0.5.0',
      fetchImpl: async () => releaseResponse({ tag_name: tag, body: '' }),
    });
    const result = await feed.read();
    assert.equal(result.hasUpdate, false, `tag=${tag}`);
  }
});

test('带 v 前缀与分段版本按数值比较（0.10 > 0.9）', async () => {
  const feed = createReleaseFeed({
    repo: 'https://github.com/o/r',
    currentVersion: 'v0.9.0',
    fetchImpl: async () => releaseResponse({ tag_name: 'v0.10.0', body: '' }),
  });
  assert.equal((await feed.read()).hasUpdate, true);
});

test('404（还没发过 Release）算「有响应但读不到」，不让控制台报错', async () => {
  const feed = createReleaseFeed({
    repo: 'https://github.com/o/r',
    currentVersion: '0.5.0',
    fetchImpl: async () => releaseResponse({}, 404),
  });
  const result = await feed.read();
  assert.equal(result.ok, false);
  assert.match(result.error, /Release/);
  assert.equal(result.hasUpdate, false);
});

test('没有仓库地址或网络炸了：ok=false，带一句原因', async () => {
  const none = createReleaseFeed({ repo: null, currentVersion: '0.5.0', fetchImpl: async () => releaseResponse({}) });
  assert.equal((await none.read()).ok, false);
  assert.match((await none.read()).error, /仓库/);

  const broken = createReleaseFeed({
    repo: 'https://github.com/o/r',
    currentVersion: '0.5.0',
    fetchImpl: async () => { throw new Error('getaddrinfo ENOTFOUND'); },
  });
  const result = await broken.read();
  assert.equal(result.ok, false);
  assert.match(result.error, /ENOTFOUND/);
});

test('成功结果按 TTL 缓存：轮询不打 GitHub，refresh 强制重读', async () => {
  let clock = 0;
  let current = '0.5.0';
  const spy = counting(async () => releaseResponse({ tag_name: 'v0.6.0', body: '说明' }));
  const feed = createReleaseFeed({
    repo: 'https://github.com/o/r',
    currentVersion: () => current,
    fetchImpl: spy.fetch,
    ttlMs: 1000,
    now: () => clock,
  });
  await feed.read();
  clock = 500;
  current = '0.6.0';
  assert.equal((await feed.read()).hasUpdate, false, '更新后缓存里的发布说明不能重新点亮标签');
  assert.equal(spy.count(), 1, 'TTL 内不再请求');
  clock = 1001;
  await feed.read();
  assert.equal(spy.count(), 2, '过了 TTL 重新请求');
  await feed.read({ refresh: true });
  assert.equal(spy.count(), 3, 'refresh 跳过缓存');
});

test('失败结果只短暂缓存：抖动一过就能重新读到新版本', async () => {
  let clock = 0;
  let fail = true;
  const spy = counting(async () => (fail ? releaseResponse({}, 500) : releaseResponse({ tag_name: 'v0.6.0', body: '' })));
  const feed = createReleaseFeed({
    repo: 'https://github.com/o/r',
    currentVersion: '0.5.0',
    fetchImpl: spy.fetch,
    ttlMs: 60000,
    failTtlMs: 5000,
    now: () => clock,
  });
  assert.equal((await feed.read()).ok, false);
  fail = false;
  clock = 4999;
  assert.equal((await feed.read()).ok, false, '失败缓存还没过期');
  clock = 5001;
  const result = await feed.read();
  assert.equal(result.ok, true);
  assert.equal(result.hasUpdate, true);
  assert.equal(spy.count(), 2);
});

test('并发读只打一次请求（同一时刻多个调用方共用 inflight）', async () => {
  const spy = counting(async () => releaseResponse({ tag_name: 'v0.6.0', body: '' }));
  const feed = createReleaseFeed({ repo: 'https://github.com/o/r', currentVersion: '0.5.0', fetchImpl: spy.fetch });
  const [a, b, c] = await Promise.all([feed.read(), feed.read(), feed.read()]);
  assert.equal(spy.count(), 1);
  assert.deepEqual(a, b);
  assert.deepEqual(a, c);
});
