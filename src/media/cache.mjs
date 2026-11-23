/**
 * 媒体物化结果的落盘缓存。
 *
 * 布局：`<dir>/<sha256 前两位>/<sha256>.bin` 存字节，同名 `.json` 存元数据
 * （`mime` / `kind` / `bytes` / `createdAt` / `at`）。键就是 `materialize` 给的
 * `cacheKeyOf(ref)`，这里再哈希一次，避免把 URL 拼进路径。
 *
 * 只存字节与真正的媒体元数据，不存任何消息文本、会话标识或发送者信息。
 */

import { createHash } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';

const DAY_MS = 86_400_000;
export const MEDIA_CACHE_MAX_BYTES = 512 * 1024 * 1024;

function hashKey(key) {
  return createHash('sha256').update(String(key)).digest('hex');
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

async function removeQuietly(files) {
  for (const file of files) {
    try {
      await fsp.rm(file, { force: true });
    } catch {
      // 清理失败不影响调用方，下次扫描会再试。
    }
  }
}

export function createMediaCache({ dir, maxBytes = MEDIA_CACHE_MAX_BYTES, now = () => Date.now() } = {}) {
  if (!dir) throw new Error('createMediaCache: dir 不能为空');

  const binPath = (hash) => path.join(dir, hash.slice(0, 2), `${hash}.bin`);
  const metaPath = (hash) => path.join(dir, hash.slice(0, 2), `${hash}.json`);

  /** 列出所有条目；坏掉的文件顺手删掉，并记住删了几条。 */
  async function scan() {
    let shards;
    try {
      shards = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return { entries: [], dropped: 0 };
    }
    const out = [];
    let dropped = 0;
    for (const shard of shards) {
      if (!shard.isDirectory()) continue;
      const shardDir = path.join(dir, shard.name);
      let files;
      try {
        files = await fsp.readdir(shardDir);
      } catch {
        continue;
      }
      for (const file of files) {
        if (!file.endsWith('.json')) continue;
        const hash = file.slice(0, -'.json'.length);
        const metaFile = path.join(shardDir, file);
        const binFile = path.join(shardDir, `${hash}.bin`);
        const meta = await readJson(metaFile);
        if (!meta || !hash) {
          await removeQuietly([metaFile, binFile]);
          dropped += 1;
          continue;
        }
        out.push({ hash, meta, metaFile, binFile });
      }
    }
    return { entries: out, dropped };
  }

  async function entries() {
    return (await scan()).entries;
  }

  async function get(key) {
    const hash = hashKey(key);
    const meta = await readJson(metaPath(hash));
    if (!meta) return null;
    let bytes;
    try {
      bytes = await fsp.readFile(binPath(hash));
    } catch {
      await removeQuietly([metaPath(hash)]);
      return null;
    }
    if (!bytes.length) {
      await removeQuietly([metaPath(hash), binPath(hash)]);
      return null;
    }
    // 命中就刷新访问时间，淘汰时按它做 LRU。
    const touched = { ...meta, at: now() };
    try {
      await fsp.writeFile(metaPath(hash), JSON.stringify(touched), 'utf8');
    } catch {
      // 时间戳写不进去只影响淘汰顺序。
    }
    return { bytes, mime: touched.mime ?? '', meta: touched.meta ?? { bytes: bytes.length, mime: touched.mime ?? '' } };
  }

  async function set(key, value) {
    const bytes = value?.bytes;
    if (!Buffer.isBuffer(bytes) || bytes.length === 0) return false;
    const hash = hashKey(key);
    const at = now();
    const meta = {
      mime: String(value?.mime ?? ''),
      kind: String(value?.meta?.kind ?? ''),
      bytes: bytes.length,
      createdAt: at,
      at,
    };
    try {
      await fsp.mkdir(path.dirname(binPath(hash)), { recursive: true });
      await fsp.writeFile(binPath(hash), bytes);
      await fsp.writeFile(metaPath(hash), JSON.stringify(meta), 'utf8');
      return true;
    } catch {
      return false;
    }
  }

  /** 过期清理 + 超预算时的 LRU 淘汰；返回删掉的条目数与字节数。 */
  async function sweep({ days = 3 } = {}) {
    const scanned = await scan();
    const current = now();
    const ttl = Math.max(1, Math.min(30, Number(days) || 3)) * DAY_MS;
    let removed = scanned.dropped;
    let freed = 0;
    const alive = [];
    for (const entry of scanned.entries) {
      const stamp = Number(entry.meta.createdAt ?? entry.meta.at ?? 0);
      if (current - stamp > ttl) {
        await removeQuietly([entry.metaFile, entry.binFile]);
        removed += 1;
        freed += Number(entry.meta.bytes) || 0;
      } else {
        alive.push(entry);
      }
    }
    let total = alive.reduce((sum, entry) => sum + (Number(entry.meta.bytes) || 0), 0);
    if (total > maxBytes) {
      alive.sort((a, b) => Number(a.meta.at ?? 0) - Number(b.meta.at ?? 0));
      for (const entry of alive) {
        if (total <= maxBytes) break;
        await removeQuietly([entry.metaFile, entry.binFile]);
        const size = Number(entry.meta.bytes) || 0;
        total -= size;
        removed += 1;
        freed += size;
      }
    }
    return { removed, freed };
  }

  /** 清空缓存；`kind` 限定只清某一类。 */
  async function clear({ kind } = {}) {
    const scanned = await scan();
    let removed = scanned.dropped;
    for (const entry of scanned.entries) {
      if (kind && String(entry.meta.kind ?? '') !== String(kind)) continue;
      await removeQuietly([entry.metaFile, entry.binFile]);
      removed += 1;
    }
    return { removed };
  }

  async function stats() {
    const list = await entries();
    return {
      entries: list.length,
      bytes: list.reduce((sum, entry) => sum + (Number(entry.meta.bytes) || 0), 0),
      oldestAt: list.reduce((min, entry) => Math.min(min, Number(entry.meta.createdAt ?? 0) || min), Number.MAX_SAFE_INTEGER),
    };
  }

  return { dir, get, set, sweep, clear, stats };
}
