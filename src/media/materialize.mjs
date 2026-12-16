/**
 * 物化：把一条 MediaRef 变成可以投递的工件。
 *
 * 顺序固定 `probe → refs → resolve → normalize → store → encode`，任一步失败都返回带原因的
 * `reason`。**不允许静默丢弃**：失败也要能让上游生成占位文案。
 *
 * 字节只落一次：`store.put()` 之后，同一份内容（sha256 相同）永远复用同一个工件 id；
 * 同一个远程引用（`refKeyOf`）也记在 `refs.json` 里，第二次直接命中，不再重新下载。
 */

const IMAGE_MAGIC = [
  { mime: 'image/png', bytes: [0x89, 0x50, 0x4e, 0x47] },
  { mime: 'image/jpeg', bytes: [0xff, 0xd8, 0xff] },
  { mime: 'image/gif', bytes: [0x47, 0x49, 0x46, 0x38] },
  { mime: 'image/webp', bytes: [0x52, 0x49, 0x46, 0x46] },
];

function sniffImageMime(buffer) {
  if (!buffer || buffer.length < 12) return '';
  for (const entry of IMAGE_MAGIC) {
    if (entry.bytes.every((byte, index) => buffer[index] === byte)) return entry.mime;
  }
  return '';
}

/** 引用里能定位这条媒体的最小信息，用于「同一引用只下载一次」。 */
export function refKeyOf(mediaRef) {
  if (mediaRef?.mediaId) return mediaRef.mediaId;
  const ref = mediaRef?.ref ?? {};
  const parts = ['kind', mediaRef?.kind ?? ''];
  for (const key of ['id', 'fileId', 'path', 'file', 'url', 'stickerId', 'faceId', 'emojiId']) {
    if (ref[key]) {
      parts.push(key, String(ref[key]));
      break;
    }
  }
  return parts.join(':');
}

function readDims(buffer) {
  // 只认 PNG / GIF 的头部尺寸；其它格式交给调用方的上限判断。
  if (buffer.length >= 24 && buffer[0] === 0x89 && buffer[1] === 0x50) {
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  }
  if (buffer.length >= 10 && buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46) {
    return { width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) };
  }
  return null;
}

/**
 * @param {object} mediaRef
 * @param {object} deps
 * @param {object} deps.registry  `createMediaRegistry()` 的实例
 * @param {object} [deps.store]   `createArtifactStore()` 的实例
 * @param {object} [deps.config]  `{ maxBytes, maxPixels }`，来自 `config.media`
 * @param {object} [deps.origin]  `{ platform, account, conversation, messageId }`
 * @param {AbortSignal} [deps.signal]
 * @param {object} [deps.address] 已解析的地址：命中工件或本地文件时不走网络
 * @param {(filePath: string) => Promise<Buffer>} [deps.readFile] 读本地文件（地址为 local 时用）
 * @returns {Promise<{ artifact: object|null, bytes: Buffer|null, mime: string, base64: string, reason: string }>}
 */
export async function materialize(mediaRef, { registry, store, config = {}, origin = {}, signal, address = null, readFile = null } = {}) {
  const empty = (reason) => ({ artifact: null, bytes: null, mime: '', base64: '', reason });
  if (!mediaRef || typeof mediaRef !== 'object') return empty('没有可物化的媒体');

  // ① probe：连引用都没有就没得取。
  const ref = mediaRef.ref ?? {};
  if (Object.keys(ref).length === 0) return empty('这条媒体没有留下任何可取数的引用');

  const maxBytes = Number(config.maxBytes) > 0 ? Number(config.maxBytes) : 0;
  const maxPixels = Number(config.maxPixels) > 0 ? Number(config.maxPixels) : 0;
  const refKey = refKeyOf(mediaRef);

  // ② refs：同一个引用命中已有工件就不再下载。
  if (!address && store?.refGet) {
    try {
      const id = await store.refGet(refKey);
      if (id) {
        const hit = await store.get(id);
        if (hit) {
          return {
            artifact: { id, meta: hit.meta },
            bytes: hit.bytes,
            mime: hit.meta.mime ?? '',
            base64: hit.bytes.toString('base64'),
            reason: '',
          };
        }
      }
    } catch {
      // 引用索引坏了不影响取数。
    }
  }

  // ③ resolve：先看地址能不能直接给字节（工件零下载、本地文件零网络），再交给解析器。
  let fetched = null;
  if (address?.type === 'artifact' && store?.get) {
    try {
      const hit = await store.get(address.id);
      if (hit?.bytes?.length) {
        return {
          artifact: { id: address.id, meta: hit.meta },
          bytes: hit.bytes,
          mime: hit.meta?.mime ?? '',
          base64: hit.bytes.toString('base64'),
          reason: '',
        };
      }
    } catch {
      // 工件读不出来就退回解析器。
    }
  }
  if (address?.type === 'local' && address.path && typeof readFile === 'function') {
    try {
      const local = await readFile(address.path);
      if (Buffer.isBuffer(local) && local.length) fetched = { bytes: local, mime: mediaRef.mime ?? '' };
    } catch (error) {
      signal?.throwIfAborted();
    }
  }
  if (!fetched) {
    const resolver = registry?.resolverFor?.(mediaRef.kind, mediaRef.scope?.platform ?? mediaRef.origin) ?? null;
    if (!resolver) return empty(`没有能取「${mediaRef.kind}」的解析器`);
    try {
      fetched = await resolver.resolve(mediaRef, { config, signal });
    } catch (error) {
      return empty(`取 ${mediaRef.kind} 失败：${error?.message ?? error}`);
    }
  }
  if (!fetched || !Buffer.isBuffer(fetched.bytes) || fetched.bytes.length === 0) {
    return empty(fetched?.reason ? `取 ${mediaRef.kind} 失败：${fetched.reason}` : `取 ${mediaRef.kind} 失败：解析器没有给出字节`);
  }

  const bytes = fetched.bytes;
  let mime = String(fetched.mime ?? mediaRef.mime ?? '');
  let dims = null;

  // ④ normalize：大小、像素、以及图片必须是图片。
  if (maxBytes && bytes.length > maxBytes) {
    return empty(`体积超限（${Math.round(bytes.length / 1024)}KB > ${Math.round(maxBytes / 1024)}KB）`);
  }
  if (mime.startsWith('image/') || mediaRef.kind === 'image' || mediaRef.kind === 'sticker' || mediaRef.kind === 'face') {
    const sniffed = sniffImageMime(bytes);
    if (!sniffed) return empty('取到的字节不是可识别的图片格式');
    mime = sniffed;
    dims = readDims(bytes);
    if (dims && maxPixels && dims.width * dims.height > maxPixels) {
      return empty(`像素超限（${dims.width}x${dims.height}）`);
    }
  }

  // ⑤ store：字节只落一次，内容相同就是同一个工件。存储不可用不该挡住本次投递。
  const width = dims?.width ?? mediaRef.width;
  const height = dims?.height ?? mediaRef.height;
  let saved = null;
  if (store?.put && address?.type !== 'local') {
    try {
      saved = await store.put({
        kind: mediaRef.kind,
        mime,
        bytes,
        name: mediaRef.name ?? '',
        origin,
        width,
        height,
        durationMs: mediaRef.durationMs,
      });
      await store.refSet?.(refKey, saved.id);
    } catch {
      saved = null;
    }
  }

  // ⑥ encode：图片统一带 base64，投递层不必再转一次。
  return {
    artifact: saved ? { id: saved.id, meta: saved.meta } : null,
    bytes,
    mime,
    base64: config.binaryOnly ? '' : bytes.toString('base64'),
    reason: '',
  };
}
