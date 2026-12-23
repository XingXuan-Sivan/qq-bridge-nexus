// 插件市场：索引拉取与缓存、条目校验、链接归一、安装与更新（docs/spec/PLUGIN_MARKET.md）。
//
// 市场没有服务端：索引是一份静态 JSON，格式是公开契约（§2），任何按它写对的 HTTPS JSON 都是一个源。
// 本模块只做四件事：
//   1. 按配置里的源取索引，校验后缓存（内存 10 分钟；磁盘缓存过期时先给旧数据再后台刷新）；
//   2. 把条目整理成控制台直接可用的形状（列表剔除 readme、附已安装版本）；
//   3. 把「链接安装」的四种写法归一成一个下载地址；
//   4. 用内核的安装入口落盘，校验、替换、回滚与审计都复用内核，这里不另写一套。
import fs from 'node:fs';
import { atomicWriteJsonFile } from '../lib/json-store.js';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { extractZip } from './zip.mjs';
import { VERSION_RE, compareVersion, parseRange, satisfiesRange } from './version.mjs';

const INDEX_MAX_BYTES = 1024 * 1024;
const DOWNLOAD_MAX_BYTES = 5 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 10 * 1000;
const DOWNLOAD_TIMEOUT_MS = 60 * 1000;
const MEMORY_TTL_MS = 10 * 60 * 1000;
// 后台刷新失败后别把旧索引钉满十分钟：一分钟后再试，期间继续先给旧数据。
const STALE_RETRY_MS = 60 * 1000;
const MAX_ENTRIES = 2000;
const MAX_TAGS = 8;
const MAX_PLATFORMS = 8;
const MAX_TAG_CHARS = 24;
const MAX_CATEGORY_CHARS = 24;
const MAX_ICON_BYTES = 8 * 1024;
const MAX_README_BYTES = 32 * 1024;
const MAX_UNZIP_ENTRIES = 500;
const NAME_RE = /^[a-z][a-z0-9-]{1,39}$/;
const PLATFORM_RE = /^[a-z][a-z0-9_-]{0,31}$/;

export const MARKET_LIMITS = Object.freeze({
  indexMaxBytes: INDEX_MAX_BYTES,
  downloadMaxBytes: DOWNLOAD_MAX_BYTES,
  fetchTimeoutMs: FETCH_TIMEOUT_MS,
  downloadTimeoutMs: DOWNLOAD_TIMEOUT_MS,
  memoryTtlMs: MEMORY_TTL_MS,
  maxEntries: MAX_ENTRIES,
});

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** 按字符（而非 UTF-16 码元）计长度，中文按一个字算。 */
function charLength(value) {
  return [...value].length;
}

/** 市场错误统一带 code 与 HTTP 状态，控制台直接照抄响应体。 */
function marketError(code, message, status = 400) {
  const error = new Error(message || code);
  error.code = code;
  error.status = status;
  return error;
}

/** 只接受 https；http 只放行回环地址，便于本机起一个静态索引调试。 */
function isAllowedUrl(value) {
  if (typeof value !== 'string' || !value) return false;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol === 'https:') return true;
  return parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost');
}

function normalizeUrl(value) {
  const url = text(value);
  return url && isAllowedUrl(url) ? url : '';
}

/**
 * 把「链接安装」的四种写法归一成下载地址。
 * - `https://host/x.zip`：原样；
 * - `owner/repo` 或 `https://github.com/owner/repo`：仓库默认分支的 codeload zip；
 * - `https://github.com/owner/repo/tree/<ref>/<sub>`：同一份 zip，装后只保留 `<sub>`。
 * @returns {{ downloadUrl: string, directory: string | null }}
 */
export function resolveDownloadUrl(input) {
  const raw = text(input);
  if (!raw) throw marketError('invalid-url', '请填安装地址');
  if (raw.length > 2048) throw marketError('invalid-url', '安装地址过长');
  if (/^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(raw) && !raw.includes('..')) {
    const [owner, repo] = raw.split('/');
    return { downloadUrl: `https://codeload.github.com/${owner}/${repo}/zip/HEAD`, directory: null };
  }
  if (!/^https?:\/\//i.test(raw)) throw marketError('invalid-url', '安装地址必须是 http(s) 链接或 owner/repo');
  if (!isAllowedUrl(raw)) throw marketError('invalid-url', '安装地址必须是 https（本机调试可用回环 http）');
  const parsed = new URL(raw);
  if (parsed.protocol === 'https:' && parsed.hostname === 'github.com') {
    const parts = parsed.pathname.split('/').filter(Boolean);
    if (parts.length === 2) {
      return { downloadUrl: `https://codeload.github.com/${parts[0]}/${parts[1]}/zip/HEAD`, directory: null };
    }
    if (parts.length > 2 && parts[2] === 'tree' && parts[3]) {
      const sub = parts.slice(4).join('/');
      return {
        downloadUrl: `https://codeload.github.com/${parts[0]}/${parts[1]}/zip/${parts[3]}`,
        directory: sub || null,
      };
    }
  }
  return { downloadUrl: raw, directory: null };
}

/** 单条校验：任何一项不合约束就整条丢弃（返回 null），由调用方计入 dropped。 */
function normalizeEntry(raw) {
  if (!isPlainObject(raw)) return null;
  const name = text(raw.name);
  if (!NAME_RE.test(name)) return null;
  const title = text(raw.title);
  if (!title || charLength(title) > 60) return null;
  const description = text(raw.description);
  if (!description || charLength(description) > 200) return null;
  const version = text(raw.version);
  if (!VERSION_RE.test(version)) return null;
  const download = normalizeUrl(raw.download);
  if (!download) return null;

  const entry = { name, title, description, version, download };

  const author = text(raw.author);
  if (author && charLength(author) <= 40) entry.author = author;
  const category = text(raw.category);
  if (category && charLength(category) <= MAX_CATEGORY_CHARS) entry.category = category;
  const homepage = normalizeUrl(raw.homepage);
  if (homepage) entry.homepage = homepage;
  if (isPlainObject(raw.repository)) {
    const url = normalizeUrl(raw.repository.url);
    const directory = text(raw.repository.directory);
    if (url) entry.repository = directory ? { url, directory } : { url };
  }
  if (Array.isArray(raw.tags)) {
    const tags = [];
    for (const item of raw.tags) {
      const tag = text(item);
      if (!tag || charLength(tag) > MAX_TAG_CHARS) continue;
      if (tags.includes(tag)) continue;
      tags.push(tag);
      if (tags.length >= MAX_TAGS) break;
    }
    if (tags.length) entry.tags = tags;
  }
  const icon = typeof raw.icon === 'string' ? raw.icon.trim() : '';
  if (icon.startsWith('data:image/') && Buffer.byteLength(icon, 'utf8') <= MAX_ICON_BYTES) entry.icon = icon;
  if (typeof raw.readme === 'string' && Buffer.byteLength(raw.readme, 'utf8') <= MAX_README_BYTES) {
    entry.readme = raw.readme;
  }
  const downloads = Number(raw.downloads);
  if (Number.isInteger(downloads) && downloads >= 0) entry.downloads = downloads;
  const publishedAt = text(raw.publishedAt);
  if (publishedAt) {
    const stamp = Date.parse(publishedAt);
    if (Number.isFinite(stamp)) entry.publishedAt = new Date(stamp).toISOString();
  }
  // 桥接版本区间与平台都是清单原话：索引说区间，安装时再按本机版本判断。
  if (text(raw.coreVersion)) {
    const range = parseRange(text(raw.coreVersion));
    if (range.ok) entry.coreVersion = text(raw.coreVersion);
  }
  if (Array.isArray(raw.platforms)) {
    const platforms = [];
    for (const item of raw.platforms) {
      const platform = text(item);
      if (!PLATFORM_RE.test(platform) || platforms.includes(platform)) continue;
      platforms.push(platform);
      if (platforms.length >= MAX_PLATFORMS) break;
    }
    if (platforms.length) entry.platforms = platforms;
  }
  const stars = Number(raw.stars);
  if (Number.isInteger(stars) && stars >= 0) entry.stars = stars;
  return entry;
}

/**
 * 校验并规范化一份索引。
 * 三种情况整份非法：`format` 不是 1、`plugins` 不是数组、体积超限（调用方先判体积）。
 * 其余问题只让那一条消失，并在 `dropped` 里计数。
 */
export function parseIndex(body, { source = '' } = {}) {
  let raw;
  try {
    raw = JSON.parse(body);
  } catch (error) {
    throw marketError('invalid-index', `索引不是合法 JSON：${error?.message ?? error}`, 422);
  }
  if (!isPlainObject(raw)) throw marketError('invalid-index', '索引必须是对象', 422);
  if (raw.format !== 1) throw marketError('invalid-index', `不认识的索引格式：${JSON.stringify(raw.format)}`, 422);
  if (!Array.isArray(raw.plugins)) throw marketError('invalid-index', '索引的 plugins 必须是数组', 422);

  const entries = [];
  const seen = new Set();
  let dropped = 0;
  for (const item of raw.plugins) {
    if (entries.length >= MAX_ENTRIES) {
      dropped += 1;
      continue;
    }
    const entry = normalizeEntry(item);
    if (!entry || seen.has(entry.name)) {
      dropped += 1;
      continue;
    }
    seen.add(entry.name);
    entries.push(entry);
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  return {
    source,
    title: text(raw.title).slice(0, 60),
    description: charLength(text(raw.description)) <= 200 ? text(raw.description) : '',
    updatedAt: text(raw.updatedAt),
    entries,
    dropped,
  };
}

/** 列表不返回 readme：它是详情才需要的大字段。 */
function publicEntry(entry) {
  const { readme, ...rest } = entry;
  return rest;
}

function indexCacheFile(stateDir, url) {
  const digest = createHash('sha1').update(url).digest('hex');
  return path.join(stateDir, 'plugins', 'market', `${digest}.json`);
}

function readDiskCache(stateDir, url) {
  try {
    const raw = JSON.parse(fs.readFileSync(indexCacheFile(stateDir, url), 'utf8'));
    if (raw?.url !== url || !Array.isArray(raw.index?.entries)
        || !raw.index.entries.every(entry => isPlainObject(entry) && typeof entry.name === 'string')) return null;
    return { index: raw.index, at: Date.parse(raw.fetchedAt) || 0, etag: text(raw.etag), modified: text(raw.modified) };
  } catch {
    return null;
  }
}

/**
 * 市场门面。依赖全部由调用方注入，模块自身不读全局配置、不直接上网。
 * @param {object} deps
 * @param {string} deps.stateDir 运行数据根（缓存落 stateDir/plugins/market）
 * @param {() => object} deps.getConfig 取当前插件配置（`plugins.market` 在里面）
 * @param {string} [deps.coreVersion] 桥接版本，用来判条目的 `coreVersion` 区间
 * @param {Function} [deps.fetch] 取网络的实现
 * @param {(id: string) => object | null} [deps.installedOf] 已安装查询：返回 `{version, enabled}` 或 null
 * @param {(id: string) => object | null} [deps.originOf] 安装来源查询
 * @param {Function} deps.install 内核安装入口
 * @param {Function} [deps.uninstall] 内核卸载入口（id 对不上时纠正）
 * @param {Function} [deps.log]
 */
export function createMarket({
  stateDir,
  getConfig,
  coreVersion = '',
  fetch = globalThis.fetch,
  installedOf = () => null,
  originOf = () => null,
  install,
  uninstall = null,
  log = () => {},
}) {
  const memory = new Map();
  const flights = new Map();
  const failures = new Map();
  // 标题探测和多源版本检查共用并发上限，同一个源只占一个位置。
  const waiting = [];
  let running = 0;
  async function scheduled(task) {
    if (running >= 3) await new Promise(resolve => waiting.push(resolve));
    else running++;
    try { return await task(); }
    finally {
      if (waiting.length) waiting.shift()();
      else running--;
    }
  }

  function marketConfig() {
    const config = getConfig?.() ?? {};
    const market = isPlainObject(config.market) ? config.market : {};
    const indexes = Array.isArray(market.indexes) ? market.indexes : [];
    const tools = isPlainObject(market.tools) ? market.tools : { search: true, install: false };
    return { indexes, tools, active: text(market.active) };
  }

  function resolveSource(source) {
    const { indexes, active } = marketConfig();
    if (!indexes.length) throw marketError('invalid-source', '没有配置索引源', 400);
    // 没点名就用已经生效的那个源；生效源被删掉时退回第一条。
    if (!source) return indexes.find((item) => item.url === active) || indexes[0];
    const found = indexes.find((item) => item.url === source);
    if (!found) throw marketError('invalid-source', `未知的索引源：${source}`, 400);
    return found;
  }

  async function fetchText(url, accept, timeoutMs = FETCH_TIMEOUT_MS, headers = {}) {
    if (typeof fetch !== 'function') throw marketError('source-unreachable', '当前环境没有 fetch', 502);
    let response;
    try {
      response = await fetch(url, {
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
        headers: { accept, ...headers },
      });
    } catch (error) {
      throw marketError('source-unreachable', `请求失败：${error?.message ?? error}`, 502);
    }
    if (!response.ok && !(response.status === 304 && Object.keys(headers).length)) throw marketError('source-unreachable', `索引源返回 HTTP ${response.status}`, 502);
    if (!isAllowedUrl(response.url || url)) throw marketError('source-unreachable', '索引被重定向到非 https 地址', 502);
    return response;
  }

  async function fetchIndex(url, cached) {
    const headers = {};
    if (cached?.etag) headers['If-None-Match'] = cached.etag;
    if (cached?.modified) headers['If-Modified-Since'] = cached.modified;
    const response = await fetchText(url, 'application/json', FETCH_TIMEOUT_MS, headers);
    const unchanged = response.status === 304;
    let index = cached?.index;
    if (!unchanged) {
      const body = await response.text();
      if (Buffer.byteLength(body, 'utf8') > INDEX_MAX_BYTES) {
        throw marketError('too-large', '索引超过 ' + Math.round(INDEX_MAX_BYTES / 1024) + 'KB', 422);
      }
      index = parseIndex(body, { source: url });
    }
    const at = Date.now();
    const etag = response.headers?.get('etag') || (unchanged ? cached.etag : '');
    const modified = response.headers?.get('last-modified') || (unchanged ? cached.modified : '');
    const next = { index, at, etag, modified };
    memory.set(url, next);
    failures.delete(url);
    try {
      atomicWriteJsonFile(indexCacheFile(stateDir, url), { url, fetchedAt: new Date(at).toISOString(), index, etag, modified });
    } catch (error) {
      log('[plugins] 索引缓存写入失败：' + error.message);
    }
    return next;
  }

  function revalidate(url, cached) {
    if (flights.has(url)) return flights.get(url);
    const flight = scheduled(() => fetchIndex(url, cached)).catch(error => {
      const delay = Math.min(MEMORY_TTL_MS, (failures.get(url)?.delay || STALE_RETRY_MS / 2) * 2);
      const cause = error?.status ? error : marketError('source-unreachable', error.message, 502);
      failures.set(url, { cause, delay, retryAt: Date.now() + delay });
      log('[plugins] 索引刷新失败：' + cause.message);
      throw cause;
    }).finally(() => flights.delete(url));
    flights.set(url, flight);
    return flight;
  }

  function snapshot(url, cached) {
    const retryAt = failures.get(url)?.retryAt;
    const expires = cached.at + MEMORY_TTL_MS;
    return {
      index: cached.index, fetchedAt: new Date(cached.at).toISOString(),
      stale: Boolean(retryAt) || Date.now() >= expires,
      refreshing: flights.has(url),
      recheckMs: Math.max(0, (retryAt || expires) - Date.now()),
    };
  }

  async function loadIndex(url, { refresh = false, wait = false } = {}) {
    const cached = memory.get(url) ?? readDiskCache(stateDir, url);
    if (cached) memory.set(url, cached);
    const failure = failures.get(url);
    if (!refresh && !flights.has(url)) {
      if (failure && failure.retryAt > Date.now()) {
        if (!cached) throw failure.cause;
        return snapshot(url, cached);
      }
      if (cached && !failure && Date.now() - cached.at < MEMORY_TTL_MS) return snapshot(url, cached);
    }
    const flight = revalidate(url, cached);
    if (cached && !refresh && !wait) {
      // 只在这个后台调用处消费异常。手动刷新等待同一份原始 Promise。
      void flight.catch(() => {});
      return snapshot(url, cached);
    }
    try {
      return snapshot(url, await flight);
    } catch (error) {
      if (!cached) throw error;
      return snapshot(url, cached);
    }
  }

  async function download(url) {
    if (!isAllowedUrl(url)) throw marketError('download-failed', '下载地址必须是 https', 400);
    let response;
    try {
      response = await fetchText(url, 'application/zip,application/octet-stream', DOWNLOAD_TIMEOUT_MS);
    } catch (error) {
      throw marketError('download-failed', error?.message ?? '下载失败', 502);
    }
    let buffer;
    try {
      buffer = Buffer.from(await response.arrayBuffer());
    } catch (error) {
      throw marketError('download-failed', `读取响应失败：${error?.message ?? error}`, 502);
    }
    if (!buffer.length) throw marketError('download-failed', '下载到空文件', 502);
    if (buffer.length > DOWNLOAD_MAX_BYTES) {
      throw marketError('too-large', `安装包超过 ${Math.round(DOWNLOAD_MAX_BYTES / 1024 / 1024)}MB`, 422);
    }
    return buffer;
  }

  /** `github.com/owner/repo/tree/<ref>/<sub>` 的包只保留 `<sub>`，所以先解到临时目录再按目录安装。 */
  function extractSubdirectory(buffer, directory) {
    const staging = fs.mkdtempSync(path.join(stateDir, '_staging', 'market-'));
    const unpacked = path.join(staging, 'unzip');
    try {
      fs.mkdirSync(unpacked, { recursive: true });
      extractZip(buffer, unpacked, { maxBytes: DOWNLOAD_MAX_BYTES, maxEntries: MAX_UNZIP_ENTRIES });
      const roots = [];
      const direct = path.join(unpacked, ...directory.split('/'));
      if (fs.existsSync(path.join(direct, 'plugin.json'))) roots.push(direct);
      else {
        for (const dirent of fs.readdirSync(unpacked, { withFileTypes: true })) {
          if (!dirent.isDirectory()) continue;
          const candidate = path.join(unpacked, dirent.name, ...directory.split('/'));
          if (fs.existsSync(path.join(candidate, 'plugin.json'))) roots.push(candidate);
        }
      }
      if (roots.length !== 1) {
        throw marketError('not-a-plugin', `压缩包里找不到唯一的 ${directory}/plugin.json`, 422);
      }
      return { dir: roots[0], staging };
    } catch (error) {
      fs.rmSync(staging, { recursive: true, force: true });
      if (error?.code) throw error;
      throw marketError('not-a-plugin', error?.message ?? '解压失败', 422);
    }
  }

  /** 内核的失败信息没有错误码，这里按原因归类成契约里的枚举。 */
  function installFailureCode(message) {
    const text = String(message ?? '');
    if (text.includes('超过')) return 'too-large';
    return 'not-a-plugin';
  }

  async function installFromUrl({ url, source = '', name = '' } = {}) {
    const target = resolveDownloadUrl(url);
    let origin = { source: 'zip', ref: text(url) };
    let expectedName = '';
    let coreRange = '';
    if (source) {
      const resolved = resolveSource(source);
      const { index } = await loadIndex(resolved.url);
      expectedName = text(name);
      const entry = expectedName ? index.entries.find((item) => item.name === expectedName) : null;
      if (!entry) throw marketError('not-found', `索引里没有 ${expectedName || '(未指定条目)'}`, 404);
      if (text(url) !== entry.download) {
        // 市场安装只认索引给的地址，避免「卡片说 A、实际装 B」。
        throw marketError('invalid-url', '安装地址与索引条目的下载地址不一致', 400);
      }
      coreRange = entry.coreVersion ?? '';
      origin = { source: 'market', ref: entry.download, remote: resolved.url, market: entry.name };
    }
    if (coreRange && coreVersion && !satisfiesRange(coreVersion, coreRange)) {
      throw marketError('unsupported-version', `需要桥接 ${coreRange}，当前 ${coreVersion}`, 422);
    }

    const buffer = await download(target.downloadUrl);
    let staged = null;
    try {
      const result = target.directory
        ? await (async () => {
          staged = extractSubdirectory(buffer, target.directory);
          return install({ source: staged.dir, origin });
        })()
        : await install({ source: buffer, name: origin.source === 'market' ? expectedName : path.basename(new URL(target.downloadUrl).pathname), origin });
      if (!result?.ok) throw marketError(installFailureCode(result?.error), result?.error ?? '安装失败', 422);
      const installedId = result.plugin?.id ?? '';
      if (expectedName && installedId !== expectedName) {
        try {
          await uninstall?.(installedId);
        } catch {
          // 纠正失败也照实报告，插件留在磁盘上由用户决定。
        }
        throw marketError('id-mismatch', `索引条目 ${expectedName} 与包内 id ${installedId} 不一致`, 422);
      }
      return { ok: true, id: installedId, version: result.plugin?.version ?? '' };
    } finally {
      if (staged?.staging) fs.rmSync(staged.staging, { recursive: true, force: true });
    }
  }

  /** 供列表与详情复用：已安装则带上版本（详情还要 enabled）。 */
  function installedState(name) {
    const found = installedOf?.(name);
    if (!found) return null;
    return { version: found.version ?? null, status: found.enabled === false ? 'disabled' : 'enabled' };
  }

  async function list({ source = '', refresh = false, wait = false } = {}) {
    const resolved = resolveSource(source);
    const { index, ...cache } = await loadIndex(resolved.url, { refresh, wait });
    const entries = index.entries.map((entry) => {
      const installed = installedState(entry.name);
      return {
        ...publicEntry(entry),
        installed,
        // 已装且索引版本更高才算「可更新」：版本比较只有一份实现，客户端不做第二套。
        updateAvailable: Boolean(installed?.version) && compareVersion(entry.version, installed.version) > 0,
      };
    });
    return {
      ok: true,
      source: resolved.url,
      title: resolved.title || index.title,
      description: index.description,
      updatedAt: index.updatedAt,
      total: entries.length,
      dropped: index.dropped,
      entries,
      ...cache,
    };
  }

  async function detail({ source = '', name = '' } = {}) {
    const resolved = resolveSource(source);
    const { index } = await loadIndex(resolved.url);
    const entry = index.entries.find((item) => item.name === text(name));
    if (!entry) throw marketError('not-found', `索引里没有 ${name || '(空)'}`, 404);
    return { ok: true, entry, installed: installedState(entry.name) };
  }

  async function refresh({ source = '' } = {}) {
    const resolved = resolveSource(source);
    const { index, ...cache } = await loadIndex(resolved.url, { refresh: true });
    return { ok: true, source: resolved.url, ...cache };
  }

  /** 只有「从市场装、且源还在配置里」的插件才可能拿到新版本；手工放进 plugins/ 的按 id 认领。 */
  async function resolveUpdate(id) {
    const current = installedState(id);
    if (!current) throw marketError('not-found', `插件 ${id} 未安装`, 404);
    const origin = originOf?.(id);
    if (origin && origin.source !== 'market') {
      return { ok: true, status: 'unavailable', current: current.version, reason: 'no-remote' };
    }
    const { indexes } = marketConfig();
    // 有 origin：只认它记录的那个源；没有 origin（手工复制进来的目录）：按 id 在所有已配置的源里找。
    // 不认领的话，市场列表说「有更新」而详情页说「没有来源」，两处口径打架。
    const sources = origin
      ? (origin.market && indexes.some((item) => item.url === origin.remote)
        ? [{ remote: origin.remote, market: origin.market }]
        : [])
      : indexes.map((item) => ({ remote: item.url, market: id }));
    if (!sources.length) {
      return { ok: true, status: 'unavailable', current: current.version, reason: 'no-remote' };
    }
    // 并发探测，结果仍按配置顺序认领，慢源不能改变安装来源。
    const results = await Promise.allSettled(sources.map(source => loadIndex(source.remote, { wait: true })));
    let unreachable = false;
    for (const [i, result] of results.entries()) {
      if (result.status === 'rejected') { unreachable = true; continue; }
      const { index } = result.value;
      const source = sources[i];
      const entry = index.entries.find((item) => item.name === source.market);
      if (!entry) continue;
      const available = compareVersion(entry.version, current.version) > 0;
      return {
        ok: true,
        status: available ? 'available' : 'latest',
        current: current.version,
        latest: entry.version,
        entry,
        origin: { source: 'market', remote: source.remote, market: entry.name },
      };
    }
    return {
      ok: true,
      status: 'unavailable',
      current: current.version,
      reason: unreachable ? 'upstream-unreachable' : 'not-found',
    };
  }

  async function checkUpdate(id) {
    const result = await resolveUpdate(id);
    const { entry, origin, ...rest } = result;
    // 概览要展示作者与发布时间，重下一次详情请求不值当；readme 是详情页才用的大字段，不往这里带。
    return entry ? { ...rest, entry: publicEntry(entry) } : rest;
  }

  async function update(id) {
    const resolved = await resolveUpdate(id);
    if (resolved.status !== 'available') throw marketError('not-found', '没有可用的新版本', 404);
    const { entry, origin } = resolved;
    const buffer = await download(entry.download);
    const result = await install({
      source: buffer,
      name: entry.name,
      origin: { source: 'market', ref: entry.download, remote: origin.remote, market: entry.name },
    });
    if (!result?.ok) throw marketError(installFailureCode(result?.error), result?.error ?? '更新失败', 422);
    return { ok: true, id: String(id), from: resolved.current, to: entry.version };
  }

  /**
   * 读一个新源的标题：源只填地址，标题由索引自己给出。
   * 读不到就交给调用方决定（保存时不阻塞，标题留空，界面回落到显示地址）。
   */
  async function describeSource(rawUrl) {
    const url = normalizeUrl(rawUrl);
    const { index } = await loadIndex(url, { wait: true });
    return { url, title: text(index.title) };
  }

  return { list, detail, refresh, installFromUrl, checkUpdate, update, describeSource };
}
