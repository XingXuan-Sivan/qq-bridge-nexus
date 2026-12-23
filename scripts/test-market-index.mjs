// 索引生成器回归（docs/spec/PLUGIN_MARKET.md §3）。
//
// 这个脚本只在「手动 / CI」时跑一次，坏掉的代价是市场页整片空白，所以钉住的都是
// 一旦失手就会静默出错的地方：
//   1. plugin.json 的 id 必须与清单里的 name 一致，否则装上去是另一个插件；
//   2. 拿不到 zip 不是「少一个字段」，而是这一条根本不能出现在索引里；
//   3. 清单里写了 zip 就不再打 Release 接口（避免每次生成都消耗配额）；
//   4. 单条失败只跳过那一条，索引整体格式与排序不受影响。
//
// 全部离线：fetch 用路由表夹具，不触网。
import assert from 'node:assert/strict';
import test from 'node:test';

import { buildIndex } from './market-index.mjs';

const REPO = 'XingXuan-Sivan/qq-bridge-nexus';
const CONTENTS = `https://api.github.com/repos/${REPO}/contents/plugins/soulkit/plugin.json?ref=dev`;
const CONTENTS_ANOTHER = `https://api.github.com/repos/${REPO}/contents/plugins/another/plugin.json?ref=dev`;
const RELEASE = `https://api.github.com/repos/${REPO}/releases/latest`;
const REPO_META = `https://api.github.com/repos/${REPO}`;

/** 把一个 JS 对象包成 Contents API 的响应形状。 */
function contents(manifest) {
  return {
    ok: true,
    status: 200,
    json: async () => ({ content: `${Buffer.from(JSON.stringify(manifest)).toString('base64')}\n`, encoding: 'base64' }),
  };
}

function release(assets, publishedAt = '2026-11-20T08:00:00Z') {
  return { ok: true, status: 200, json: async () => ({ assets, published_at: publishedAt }) };
}

/** 路由表夹具：命中的键就回那个响应，没命中的一律 404，并记下调用过的地址。 */
function fakeFetch(routes) {
  const calls = [];
  const impl = async (url) => {
    const key = String(url);
    calls.push(key);
    if (routes[key]) return routes[key];
    return { ok: false, status: 404, json: async () => ({}) };
  };
  impl.calls = calls;
  return impl;
}

const MANIFEST = {
  id: 'soulkit',
  name: 'soulkit',
  version: '0.3.0',
  description: '人格与记忆的桥接来源。',
  author: 'XingXuan-Sivan',
  tags: ['soulkit', '人格'],
};

const ITEM = { name: 'soulkit', repo: REPO, ref: 'dev', directory: 'plugins/soulkit' };
const FIXED_NOW = new Date('2026-12-04T00:00:00.000Z');

test('索引生成（G1）：清单 + Release 合成一条，带下载量与发布时间', async () => {
  const fetchImpl = fakeFetch({
    [CONTENTS]: contents(MANIFEST),
    [RELEASE]: release([{ name: 'soulkit-v0.3.0.zip', browser_download_url: 'https://example.com/soulkit-v0.3.0.zip', download_count: 42 }]),
  });
  const { index, skipped } = await buildIndex({ plugins: [ITEM], fetch: fetchImpl, now: FIXED_NOW });
  assert.equal(skipped.length, 0);
  assert.equal(index.format, 1);
  assert.equal(index.updatedAt, FIXED_NOW.toISOString());
  assert.deepEqual(index.plugins[0], {
    name: 'soulkit',
    title: 'soulkit',
    description: '人格与记忆的桥接来源。',
    version: '0.3.0',
    download: 'https://example.com/soulkit-v0.3.0.zip',
    author: 'XingXuan-Sivan',
    tags: ['soulkit', '人格'],
    repository: { url: `https://github.com/${REPO}`, directory: 'plugins/soulkit' },
    downloads: 42,
    publishedAt: '2026-11-20T08:00:00.000Z',
  });
});

test('索引生成（G2）：id 不一致、版本不合规、拿不到 zip 的条目各自跳过', async () => {
  const fetchImpl = fakeFetch({
    [CONTENTS]: contents({ ...MANIFEST, id: 'other' }),
    [RELEASE]: release([]),
  });
  const { index, skipped } = await buildIndex({ plugins: [ITEM], fetch: fetchImpl, now: FIXED_NOW });
  assert.equal(index.plugins.length, 0);
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].name, 'soulkit');
  assert.match(skipped[0].reason, /不一致/);

  const badVersion = fakeFetch({
    [CONTENTS]: contents({ ...MANIFEST, version: '0.3' }),
    [RELEASE]: release([]),
  });
  const second = await buildIndex({ plugins: [ITEM], fetch: badVersion, now: FIXED_NOW });
  assert.match(second.skipped[0].reason, /x\.y\.z/);

  const noZip = fakeFetch({
    [CONTENTS]: contents(MANIFEST),
    [RELEASE]: release([]),
  });
  const third = await buildIndex({ plugins: [ITEM], fetch: noZip, now: FIXED_NOW });
  assert.match(third.skipped[0].reason, /没有可用的 zip/);
});

test('索引生成（G3）：清单给了 zip 就不打 Release 接口，且按 name 排序', async () => {
  const fetchImpl = fakeFetch({
    [CONTENTS]: contents(MANIFEST),
    [CONTENTS_ANOTHER]: contents({ ...MANIFEST, id: 'another' }),
    [RELEASE]: release([{ name: 'soulkit.zip', browser_download_url: 'https://example.com/from-release.zip' }]),
  });
  const { index } = await buildIndex({
    plugins: [
      { ...ITEM, zip: 'https://example.com/from-sources.zip' },
      { name: 'another', repo: REPO, ref: 'dev', directory: 'plugins/another', zip: 'https://example.com/another.zip' },
    ],
    fetch: fetchImpl,
    now: FIXED_NOW,
  });
  assert.equal(fetchImpl.calls.some((url) => url === RELEASE), false, '给了 zip 就不该请求 Release');
  assert.deepEqual(index.plugins.map((item) => item.name), ['another', 'soulkit']);
  assert.equal(index.plugins[1].download, 'https://example.com/from-sources.zip');
  assert.equal(index.plugins[1].downloads, undefined);
});

test('索引生成（G4）：标题与描述按契约截断，短的 tags 去重', async () => {
  const long = '描'.repeat(260);
  const fetchImpl = fakeFetch({
    [CONTENTS]: contents({ ...MANIFEST, description: long, tags: ['甲', '甲', '乙'] }),
    [RELEASE]: release([{ name: 'soulkit.zip', browser_download_url: 'https://example.com/soulkit.zip' }]),
  });
  const { index } = await buildIndex({ plugins: [ITEM], fetch: fetchImpl, now: FIXED_NOW });
  assert.equal([...index.plugins[0].description].length, 200);
  assert.deepEqual(index.plugins[0].tags, ['甲', '乙']);
});

test('索引生成（G5）：仓库路径拼装正确，directory 为空时落到仓库根', async () => {
  const rootContents = `https://api.github.com/repos/${REPO}/contents/plugin.json`;
  const fetchImpl = fakeFetch({ [rootContents]: contents(MANIFEST) });
  const { skipped } = await buildIndex({
    plugins: [{ name: 'soulkit', repo: REPO, zip: 'https://example.com/soulkit.zip' }],
    fetch: fetchImpl,
    now: FIXED_NOW,
  });
  assert.equal(skipped.length, 0);
  assert.equal(fetchImpl.calls[0], rootContents);
});

test('索引生成（G6）：平台、桥接版本区间与星数照抄清单，区间不合法就跳过', async () => {
  const fetchImpl = fakeFetch({
    [CONTENTS]: contents({ ...MANIFEST, platforms: ['qq', 'telegram', 'qq'], coreVersion: '>=0.5.0,<1.0.0' }),
    [RELEASE]: release([{ name: 'soulkit.zip', browser_download_url: 'https://example.com/soulkit.zip' }]),
    [REPO_META]: { ok: true, status: 200, json: async () => ({ stargazers_count: 128 }) },
  });
  const { index, skipped } = await buildIndex({ plugins: [ITEM], fetch: fetchImpl, now: FIXED_NOW });
  assert.equal(skipped.length, 0);
  assert.deepEqual(index.plugins[0].platforms, ['qq', 'telegram']);
  assert.equal(index.plugins[0].coreVersion, '>=0.5.0,<1.0.0');
  assert.equal(index.plugins[0].stars, 128);

  const badRange = fakeFetch({
    [CONTENTS]: contents({ ...MANIFEST, coreVersion: '0.5' }),
    [RELEASE]: release([{ name: 'soulkit.zip', browser_download_url: 'https://example.com/soulkit.zip' }]),
  });
  const second = await buildIndex({ plugins: [ITEM], fetch: badRange, now: FIXED_NOW });
  assert.equal(second.index.plugins.length, 0);
  assert.match(second.skipped[0].reason, /coreVersion/);
});
