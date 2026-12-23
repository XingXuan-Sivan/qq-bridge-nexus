// 生成 market/index.json（docs/spec/PLUGIN_MARKET.md §3）。
//
// 唯一手写的是 market/sources.json：一条 = 一个仓库里的一个插件。这里把它翻译成
// 市场索引：拉仓库里的 plugin.json 校验 id 与版本，能拿到 Release 就补下载量与发布时间，
// 最后按 name 排序写盘。单条失败只跳过那一条，全部失败才非零退出。
//
// 网络请求集中在 fetchImpl 上，测试注入假 fetch 就能完全离线。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SOURCES_FILE = path.join(ROOT, 'market', 'sources.json');
const INDEX_FILE = path.join(ROOT, 'market', 'index.json');

const INDEX_TITLE = 'QQ Bridge 插件市场';
const INDEX_DESCRIPTION = 'QQ Bridge 的插件目录：人格、记忆、工具与桥接能力，一次装好就能用。';

import { parseRange } from '../src/plugins/version.mjs';

const NAME_RE = /^[a-z][a-z0-9-]{1,39}$/;
const PLATFORM_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/;
const VERSION_RE = /^\d+\.\d+\.\d+$/;
const REQUEST_TIMEOUT_MS = 30_000;

const text = (value) => (typeof value === 'string' ? value.trim() : '');
const chars = (value) => [...value].length;
const clip = (value, max) => (chars(value) > max ? [...value].slice(0, max).join('') : value);

async function fetchJson(fetchImpl, url, accept) {
  if (typeof fetchImpl !== 'function') throw new Error('当前环境没有 fetch');
  const response = await fetchImpl(url, {
    headers: { accept, 'user-agent': 'qq-bridge-nexus-market-index' },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`${url} 返回 HTTP ${response.status}`);
  return response.json();
}

/** 读仓库里的 plugin.json：走 Contents API，避免 raw 域名在部分网络下不可达。 */
async function readManifest(fetchImpl, repo, ref, dir) {
  const file = dir ? `${dir}/plugin.json` : 'plugin.json';
  const query = ref ? `?ref=${encodeURIComponent(ref)}` : '';
  const body = await fetchJson(fetchImpl, `https://api.github.com/repos/${repo}/contents/${file}${query}`, 'application/vnd.github+json');
  const encoded = text(body?.content).replace(/\s+/g, '');
  if (!encoded) throw new Error('plugin.json 内容为空');
  try {
    return JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
  } catch (error) {
    throw new Error(`plugin.json 不是合法 JSON：${error?.message ?? error}`);
  }
}

/** 最新 Release 里挑一个 zip；没发过 Release 返回 null（不算错误）。 */
async function latestRelease(fetchImpl, repo, name) {
  const response = await fetchImpl(`https://api.github.com/repos/${repo}/releases/latest`, {
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'qq-bridge-nexus-market-index' },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) return null;
  const body = await response.json();
  const assets = Array.isArray(body?.assets) ? body.assets : [];
  const preferred = new RegExp(`^${name}.*\\.zip$`, 'i');
  const asset = assets.find((item) => preferred.test(item?.name ?? '')) ?? assets.find((item) => /\.zip$/i.test(item?.name ?? ''));
  if (!asset?.browser_download_url) return null;
  return {
    download: asset.browser_download_url,
    downloads: Number.isInteger(asset.download_count) ? asset.download_count : undefined,
    publishedAt: text(body.published_at) || undefined,
  };
}

/** 仓库星数：拿不到就当作没有，索引里不写这一项。 */
async function repoStars(fetchImpl, repo) {
  const response = await fetchImpl(`https://api.github.com/repos/${repo}`, {
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'qq-bridge-nexus-market-index' },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) return null;
  const body = await response.json();
  const stars = Number(body?.stargazers_count);
  return Number.isInteger(stars) && stars >= 0 ? stars : null;
}

/** 把 sources.json 的一条翻译成索引条目；任何一项不合约束就抛错，由调用方计入跳过。 */
async function buildEntry(item, fetchImpl) {
  const name = text(item?.name);
  if (!NAME_RE.test(name)) throw new Error('name 不合法');
  const repo = text(item?.repo);
  if (!REPO_RE.test(repo)) throw new Error('repo 必须是 owner/repo');

  const ref = text(item?.ref);
  const dir = text(item?.directory).replace(/^\/+|\/+$/g, '');
  const manifest = await readManifest(fetchImpl, repo, ref, dir);

  const manifestId = text(manifest?.id);
  if (manifestId !== name) throw new Error(`plugin.json 的 id 是 ${manifestId || '(空)'}，与清单的 ${name} 不一致`);
  const version = text(manifest?.version);
  if (!VERSION_RE.test(version)) throw new Error(`plugin.json 的 version 不是 x.y.z：${version || '(空)'}`);

  const release = text(item?.zip) ? null : await latestRelease(fetchImpl, repo, name);
  const download = text(item?.zip) || release?.download;
  if (!download) throw new Error('没有可用的 zip：未给 zip，最新 Release 里也没有 *.zip');

  const title = clip(text(item?.title) || text(manifest?.name) || name, 60);
  const description = clip(text(item?.description) || text(manifest?.description), 200);
  if (!description) throw new Error('缺少 description（清单与 plugin.json 都没有）');

  const entry = { name, title, description, version, download };
  const author = text(manifest?.author);
  if (author && chars(author) <= 40) entry.author = author;

  const category = clip(text(item?.category), 24);
  if (category) entry.category = category;

  const tags = Array.isArray(item?.tags) ? item.tags : manifest?.tags;
  if (Array.isArray(tags)) {
    const kept = [];
    for (const value of tags) {
      const tag = clip(text(value), 24);
      if (!tag || kept.includes(tag)) continue;
      kept.push(tag);
      if (kept.length >= 8) break;
    }
    if (kept.length) entry.tags = kept;
  }

  const homepage = text(item?.homepage) || text(manifest?.homepage);
  if (/^https?:\/\//i.test(homepage)) entry.homepage = homepage;

  const directory = text(manifest?.directory) || dir;
  entry.repository = directory ? { url: `https://github.com/${repo}`, directory } : { url: `https://github.com/${repo}` };

  // 平台与桥接版本区间都照抄清单：索引只搬运，不解释。
  const platforms = Array.isArray(manifest?.platforms)
    ? manifest.platforms.map((value) => text(value)).filter((value) => PLATFORM_RE.test(value))
    : [];
  if (platforms.length) entry.platforms = [...new Set(platforms)].slice(0, 8);

  const coreVersion = text(manifest?.coreVersion);
  if (coreVersion) {
    const range = parseRange(coreVersion);
    if (!range.ok) throw new Error(`plugin.json 的 coreVersion 不是合法区间：${range.reason}`);
    entry.coreVersion = coreVersion;
  }

  const stars = await repoStars(fetchImpl, repo);
  if (Number.isInteger(stars) && stars >= 0) entry.stars = stars;

  if (release?.downloads !== undefined) entry.downloads = release.downloads;
  if (release?.publishedAt && Number.isFinite(Date.parse(release.publishedAt))) {
    entry.publishedAt = new Date(Date.parse(release.publishedAt)).toISOString();
  }
  return entry;
}

export async function buildIndex({ plugins, fetch: fetchImpl, now = new Date() }) {
  const entries = [];
  const skipped = [];
  for (const item of Array.isArray(plugins) ? plugins : []) {
    try {
      entries.push(await buildEntry(item, fetchImpl));
    } catch (error) {
      skipped.push({ name: text(item?.name) || '(未命名)', reason: error?.message ?? String(error) });
    }
  }
  entries.sort((left, right) => left.name.localeCompare(right.name));
  return {
    index: {
      format: 1,
      title: INDEX_TITLE,
      description: INDEX_DESCRIPTION,
      updatedAt: now.toISOString(),
      plugins: entries,
    },
    skipped,
  };
}

export async function main(argv = process.argv.slice(2)) {
  const dryRun = argv.includes('--dry-run');
  const raw = JSON.parse(fs.readFileSync(SOURCES_FILE, 'utf8'));
  if (raw?.format !== 1 || !Array.isArray(raw?.plugins)) {
    throw new Error('market/sources.json 必须是 {format: 1, plugins: [...]}');
  }
  const { index, skipped } = await buildIndex({ plugins: raw.plugins, fetch: globalThis.fetch });
  for (const item of skipped) process.stderr.write(`跳过 ${item.name}：${item.reason}\n`);
  const body = `${JSON.stringify(index, null, 2)}\n`;
  if (dryRun) {
    process.stdout.write(body);
    return { index, skipped };
  }
  fs.writeFileSync(INDEX_FILE, body);
  process.stdout.write(`market/index.json 已生成：${index.plugins.length} 条，跳过 ${skipped.length} 条\n`);
  return { index, skipped };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { index, skipped } = await main();
    if (index.plugins.length === 0 && skipped.length > 0) process.exitCode = 1;
  } catch (error) {
    process.stderr.write(`${error?.message ?? error}\n`);
    process.exitCode = 1;
  }
}
