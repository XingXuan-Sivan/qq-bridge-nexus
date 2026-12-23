/**
 * 媒体工件：入站字节的唯一落点。
 *
 * 一条媒体（图片、视频、语音、文件）在进入桥接后就被落成「工件」：内容寻址的 id、
 * 一份元数据、以及可选的派生件目录。投递层只认工件 id，不再各写一套缓存。
 *
 * 布局：
 *   <dir>/inbound/<id[2:4]>/<id>.bin     字节
 *   <dir>/inbound/<id[2:4]>/<id>.json    元数据
 *   <dir>/derived/<id>/<name>            派生件（帧、封面、转写文本）
 *   <dir>/tmp/                           下载中间态，启动时清空
 *   <dir>/index.json                     统计快照，缺失或损坏时按目录重建
 *
 * id 由会话作用域和内容摘要生成（`m_` + 16 位十六进制），同一份字节重复写入是幂等的。
 * 这里只存媒体本身与其来源标识，不存消息正文。
 */

import { createHash } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';

const DAY_MS = 86_400_000;
const ID_RE = /^m_[0-9a-f]{16}$/;
const SAFE_NAME_RE = /^[\w.\-\u4e00-\u9fa5 ]{1,80}$/;
const META_VERSION = 1;

export const MEDIA_STORE_MAX_BYTES = 512 * 1024 * 1024;

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function validId(id) {
  return typeof id === 'string' && ID_RE.test(id);
}

function safeName(name, fallback = 'file.bin') {
  const base = path.basename(String(name ?? '')).trim();
  if (!base || !SAFE_NAME_RE.test(base) || base === '.' || base === '..') return fallback;
  return base;
}

async function readJson(file) {
  try {
    const text = await fsp.readFile(file, 'utf8');
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

async function writeJsonAtomic(file, value) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(value, null, 2), 'utf8');
  await fsp.rename(tmp, file);
}

async function writeBytesAtomic(file, bytes) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, bytes);
  await fsp.rename(tmp, file);
}

async function removeQuietly(targets) {
  for (const target of targets) {
    try {
      await fsp.rm(target, { force: true, recursive: true });
    } catch {
      // 下次扫描会再试。
    }
  }
}

/** 建好三类目录；`tmp/` 每次启动都清空。 */
export async function ensureMediaRoots(dir) {
  if (!dir) throw new Error('ensureMediaRoots: dir 不能为空');
  const inbound = path.join(dir, 'inbound');
  const derived = path.join(dir, 'derived');
  const tmp = path.join(dir, 'tmp');
  await fsp.mkdir(inbound, { recursive: true });
  await fsp.mkdir(derived, { recursive: true });
  await fsp.rm(tmp, { recursive: true, force: true });
  await fsp.mkdir(tmp, { recursive: true });
  return { dir, inbound, derived, tmp };
}

/**
 * @param {{ dir: string, maxBytes?: number, now?: () => number }} options
 */
export function createArtifactStore({ dir, maxBytes = MEDIA_STORE_MAX_BYTES, now = () => Date.now() } = {}) {
  if (!dir) throw new Error('createArtifactStore: dir 不能为空');

  const inboundDir = path.join(dir, 'inbound');
  const derivedRoot = path.join(dir, 'derived');
  const tmpDir = path.join(dir, 'tmp');
  const indexFile = path.join(dir, 'index.json');
  const refsFile = path.join(dir, 'refs.json');

  const binPath = (id) => path.join(inboundDir, id.slice(2, 4), `${id}.bin`);
  const metaPath = (id) => path.join(inboundDir, id.slice(2, 4), `${id}.json`);

  function requireId(id) {
    if (!validId(id)) throw new Error(`工件 id 不合法：${id}`);
    return id;
  }

  /** 列出全部元数据；坏条目顺手删掉。 */
  async function scan() {
    let shards;
    try {
      shards = await fsp.readdir(inboundDir, { withFileTypes: true });
    } catch {
      return { entries: [], dropped: 0 };
    }
    const entries = [];
    let dropped = 0;
    for (const shard of shards) {
      if (!shard.isDirectory()) continue;
      const shardDir = path.join(inboundDir, shard.name);
      let files;
      try {
        files = await fsp.readdir(shardDir);
      } catch {
        continue;
      }
      for (const file of files) {
        if (!file.endsWith('.json')) continue;
        const id = file.slice(0, -'.json'.length);
        const meta = await readJson(path.join(shardDir, file));
        if (!validId(id) || !meta) {
          await removeQuietly([path.join(shardDir, file), path.join(shardDir, `${id}.bin`), path.join(derivedRoot, id)]);
          dropped += 1;
          continue;
        }
        entries.push({ id, meta });
      }
    }
    return { entries, dropped };
  }

  async function put({ kind, mime = '', bytes, name = '', origin = {}, width, height, durationMs } = {}) {
    if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw new Error('工件必须有字节');
    if (!kind) throw new Error('工件必须有 kind');
    const sha256 = sha256Hex(bytes);
    const identity = origin.conversation
      ? sha256Hex(Buffer.from(JSON.stringify([origin.platform, origin.account, origin.conversation, kind, sha256])))
      : sha256;
    const id = 'm_' + identity.slice(0, 16);
    const existing = await get(id);
    if (existing) return { id, path: existing.path, meta: existing.meta };

    const meta = {
      version: META_VERSION,
      id,
      kind: String(kind),
      mime: String(mime ?? ''),
      bytes: bytes.length,
      name: String(name ?? ''),
      sha256,
      origin: {
        platform: String(origin.platform ?? ''),
        account: String(origin.account ?? ''),
        conversation: String(origin.conversation ?? ''),
        messageId: String(origin.messageId ?? ''),
      },
      at: now(),
      derived: [],
    };
    if (Number.isFinite(Number(width)) && Number(width) > 0) meta.width = Number(width);
    if (Number.isFinite(Number(height)) && Number(height) > 0) meta.height = Number(height);
    if (Number.isFinite(Number(durationMs)) && Number(durationMs) > 0) meta.durationMs = Number(durationMs);

    await writeBytesAtomic(binPath(id), bytes);
    await writeJsonAtomic(metaPath(id), meta);
    return { id, path: binPath(id), meta };
  }

  async function get(id) {
    if (!validId(id)) return null;
    const meta = await readJson(metaPath(id));
    if (!meta) return null;
    let bytes;
    try {
      bytes = await fsp.readFile(binPath(id));
    } catch {
      await removeQuietly([metaPath(id), path.join(derivedRoot, id)]);
      return null;
    }
    return { id, meta, path: binPath(id), bytes };
  }

  async function has(id) {
    if (!validId(id)) return false;
    try {
      await fsp.access(metaPath(id));
      return true;
    } catch {
      return false;
    }
  }

  /** 引用键 → 工件 id：同一个远程引用不必每次重新下载。 */
  async function readRefs() {
    const value = await readJson(refsFile);
    return value && typeof value.refs === 'object' && value.refs ? value.refs : {};
  }

  async function refGet(key) {
    const refs = await readRefs();
    const id = refs[String(key ?? '')];
    if (!validId(id)) return '';
    return (await has(id)) ? id : '';
  }

  async function refSet(key, id) {
    if (!key || !validId(id)) return false;
    const refs = await readRefs();
    refs[String(key)] = id;
    await writeJsonAtomic(refsFile, { version: 1, refs });
    return true;
  }

  async function refForget(key) {
    const refs = await readRefs();
    if (!Object.hasOwn(refs, String(key ?? ''))) return false;
    delete refs[String(key ?? '')];
    await writeJsonAtomic(refsFile, { version: 1, refs });
    return true;
  }

  async function purgeRefs(ids) {
    const gone = new Set(ids.filter(validId));
    if (gone.size === 0) return;
    const refs = await readRefs();
    let changed = false;
    for (const [key, id] of Object.entries(refs)) {
      if (gone.has(id)) {
        delete refs[key];
        changed = true;
      }
    }
    if (changed) await writeJsonAtomic(refsFile, { version: 1, refs });
  }

  async function list({ kind = '', limit = 0 } = {}) {
    const { entries } = await scan();
    const filtered = entries
      .filter((entry) => !kind || entry.meta.kind === kind)
      .sort((a, b) => Number(b.meta.at ?? 0) - Number(a.meta.at ?? 0));
    const sliced = limit > 0 ? filtered.slice(0, limit) : filtered;
    return sliced.map((entry) => entry.meta);
  }

  async function remove(id) {
    if (!validId(id)) return false;
    if (!(await has(id))) return false;
    await removeQuietly([binPath(id), metaPath(id), path.join(derivedRoot, id)]);
    await purgeRefs([id]);
    return true;
  }

  async function sweep({ days = 3, maxBytes: budget = maxBytes } = {}) {
    const { entries, dropped } = await scan();
    const current = now();
    const ttl = Math.max(1, Math.min(30, Number(days) || 3)) * DAY_MS;
    const gone = [];
    let removed = dropped;
    let freed = 0;
    const alive = [];
    for (const entry of entries) {
      const at = Number(entry.meta.at ?? 0);
      if (current - at > ttl) {
        await removeQuietly([binPath(entry.id), metaPath(entry.id), path.join(derivedRoot, entry.id)]);
        gone.push(entry.id);
        removed += 1;
        freed += Number(entry.meta.bytes) || 0;
      } else {
        alive.push(entry);
      }
    }
    let total = alive.reduce((sum, entry) => sum + (Number(entry.meta.bytes) || 0), 0);
    if (Number(budget) > 0 && total > Number(budget)) {
      alive.sort((a, b) => Number(a.meta.at ?? 0) - Number(b.meta.at ?? 0));
      for (const entry of alive) {
        if (total <= Number(budget)) break;
        await removeQuietly([binPath(entry.id), metaPath(entry.id), path.join(derivedRoot, entry.id)]);
        gone.push(entry.id);
        const size = Number(entry.meta.bytes) || 0;
        total -= size;
        removed += 1;
        freed += size;
      }
    }
    await purgeRefs(gone);
    return { removed, freed };
  }

  async function stats() {
    const { entries } = await scan();
    const byKind = {};
    let bytes = 0;
    for (const { meta } of entries) {
      const size = Number(meta.bytes) || 0;
      bytes += size;
      const kind = String(meta.kind ?? 'unknown');
      const bucket = byKind[kind] ?? { count: 0, bytes: 0 };
      bucket.count += 1;
      bucket.bytes += size;
      byKind[kind] = bucket;
    }
    const snapshot = { version: 1, at: now(), count: entries.length, bytes, byKind };
    await writeJsonAtomic(indexFile, snapshot).catch(() => {});
    return snapshot;
  }

  function derivedDir(id) {
    return path.join(derivedRoot, requireId(id));
  }

  async function putDerived(id, { name, bytes, mime = '' } = {}) {
    requireId(id);
    if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw new Error('派生件必须有字节');
    const meta = await readJson(metaPath(id));
    if (!meta) throw new Error(`工件不存在：${id}`);
    const safe = safeName(name);
    const target = path.join(derivedRoot, id, safe);
    await writeBytesAtomic(target, bytes);
    const entry = { name: safe, mime: String(mime ?? ''), bytes: bytes.length, at: now() };
    const derived = Array.isArray(meta.derived) ? meta.derived.filter((item) => item?.name !== safe) : [];
    derived.push(entry);
    await writeJsonAtomic(metaPath(id), { ...meta, derived });
    return { name: safe, path: target, bytes: bytes.length, mime: entry.mime, at: entry.at };
  }

  /** 派生件清单（含是否真的存在）。 */
  async function listDerived(id) {
    if (!validId(id)) return [];
    const meta = await readJson(metaPath(id));
    const items = Array.isArray(meta?.derived) ? meta.derived : [];
    const out = [];
    for (const item of items) {
      const target = path.join(derivedRoot, id, safeName(item?.name));
      try {
        await fsp.access(target);
        out.push({ ...item, path: target });
      } catch {
        // 文件丢了就不列出来。
      }
    }
    return out;
  }

  function tmpPath(name = 'download.bin') {
    return path.join(tmpDir, safeName(name, 'download.bin'));
  }

  return {
    dir, put, get, has, list, remove, sweep, stats,
    refGet, refSet, refForget,
    putDerived, listDerived, derivedDir, tmpPath, indexFile,
  };
}
