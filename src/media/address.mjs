/**
 * 地址：一条媒体**此刻在哪**。
 *
 * 平台引用（`MediaRef.ref`）回答「平台怎么描述它」，地址回答「现在能不能直接拿到」。
 * 顺序固定：已有工件（零下载）→ 平台定位的本地文件（零复制）→ 远端链接（会过期）→ 说不清。
 *
 * 纯判定，不做下载；`exists` 由调用方注入，便于测试与平台层的路径白名单。
 */

import path from 'node:path';

import { refKeyOf } from './materialize.mjs';

/** 地址四型。`none` 也是合法结果：说明「拿不到」比装作拿得到更有用。 */
export const ADDRESS_TYPES = Object.freeze(['local', 'artifact', 'remote', 'none']);

const REMOTE_SCHEMES = new Set(['http:', 'https:']);

function schemeOf(url) {
  try {
    return new URL(url).protocol;
  } catch {
    return '';
  }
}

export function localAddress(filePath, extra = {}) {
  return { type: 'local', path: path.resolve(String(filePath)), ...extra };
}

export function artifactAddress(saved, extra = {}) {
  if (!saved?.id) return null;
  const out = { type: 'artifact', id: saved.id, path: saved.path ? path.resolve(saved.path) : '' };
  if (saved.meta) out.meta = saved.meta;
  return { ...out, ...extra };
}

export function remoteAddress(url, expiresAt = 0) {
  return { type: 'remote', url: String(url), expiresAt: Number(expiresAt) || 0 };
}

export function noAddress(reason) {
  return { type: 'none', reason: String(reason || '没有可定位的地址') };
}

/** 地址能不能落在磁盘上（能读字节、能交给模型自己读）。 */
export function addressPathOf(address) {
  if (!address) return '';
  if (address.type === 'local' || address.type === 'artifact') return String(address.path || '');
  return '';
}

/** 人话描述，进提示行用；`none` 时给出原因。 */
export function describeAddress(address) {
  if (!address) return '没有可定位的地址';
  if (address.type === 'artifact') return `已存为工件 ${address.id}${address.path ? `，路径 ${address.path}` : ''}`;
  if (address.type === 'local') return `本地路径 ${address.path}`;
  if (address.type === 'remote') {
    const left = address.expiresAt ? Math.max(0, Math.round((address.expiresAt - Date.now()) / 60000)) : 0;
    return `链接 ${address.url}${address.expiresAt ? `（约 ${left} 分钟后失效）` : ''}`;
  }
  return `拿不到：${address.reason || '未知原因'}`;
}

/**
 * 解析地址。
 *
 * @param {object} mediaRef  MediaRef
 * @param {object} deps
 * @param {object} [deps.registry]  含 `locatorFor(kind)`
 * @param {object} [deps.store]     `createArtifactStore()` 实例
 * @param {(filePath: string) => Promise<boolean>|boolean} [deps.exists]
 * @param {number} [deps.now]
 * @returns {Promise<object>} 地址对象
 */
export async function resolveAddress(mediaRef, { registry, store, exists, now = Date.now(), signal } = {}) {
  if (!mediaRef || typeof mediaRef !== 'object') return noAddress('这条媒体没有元数据');

  // 由来源对应的定位器校验本地路径。
  const locator = registry?.locatorFor?.(mediaRef.kind, mediaRef.scope?.platform ?? mediaRef.origin) ?? null;
  if (locator) {
    try {
      const found = await locator.locate(mediaRef, { signal });
      const filePath = typeof found === 'string' ? found : found?.path;
      if (filePath && (typeof exists !== 'function' || (await exists(filePath)))) {
        return localAddress(filePath, { via: locator.id });
      }
    } catch {
      // 定位失败按「没有本地文件」继续。
    }
  }

  // ③ 远端链接：能下，但会过期；过期就别再假装能取。
  const url = String(mediaRef?.ref?.url ?? '').trim();
  if (url && REMOTE_SCHEMES.has(schemeOf(url))) {
    const expiresAt = Number(mediaRef.expiresAt) || 0;
    if (!expiresAt || expiresAt > now) return remoteAddress(url, expiresAt);
  }
  if (store?.refGet) {
    try {
      const id = await store.refGet(refKeyOf(mediaRef));
      if (id) {
        const hit = await store.get(id);
        const address = hit ? artifactAddress({ id, path: hit.path, meta: hit.meta }) : null;
        if (address) return address;
      }
    } catch {
      // 引用索引坏了不影响后面两条路径。
    }
  }
  if (url && mediaRef.expiresAt <= now) return noAddress('链接已过期');

  // ④ 引用里有 path/file 但没有 locator（或 locator 说文件不在）：直接说明。
  const hintPath = String(mediaRef?.ref?.path || mediaRef?.ref?.file || '').trim();
  if (hintPath && /^([a-zA-Z]:[\\/]|\/)/.test(hintPath)) {
    return noAddress(`引用的本地路径不可用（${hintPath}）`);
  }
  return noAddress('这条媒体没有留下可定位的引用');
}
