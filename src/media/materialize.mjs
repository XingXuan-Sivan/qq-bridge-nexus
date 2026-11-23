/**
 * 物化：把一条 MediaRef 变成可以投递的字节。
 *
 * 顺序固定 `probe → cache → resolve → normalize → encode`，任一步失败都返回带原因的
 * `reason`。**不允许静默丢弃**：失败也要能让上游生成占位文案。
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

/** 引用里能定位这条媒体的最小信息，用于缓存键。 */
export function cacheKeyOf(mediaRef) {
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
 * @param {object} deps.registry   `createMediaRegistry()` 的实例
 * @param {object} [deps.cache]    `{ get(key), set(key, value) }`
 * @param {object} [deps.config]   `{ maxBytes, maxPixels }`，来自 `config.media`
 * @param {AbortSignal} [deps.signal]
 * @returns {Promise<{ bytes: Buffer|null, mime: string, base64: string, meta: object, reason: string }>}
 */
export async function materialize(mediaRef, { registry, cache, config = {}, signal } = {}) {
  const empty = (reason, meta = {}) => ({ bytes: null, mime: '', base64: '', meta, reason });
  if (!mediaRef || typeof mediaRef !== 'object') return empty('没有可物化的媒体');

  // ① probe：连引用都没有就没得取。
  const ref = mediaRef.ref ?? {};
  if (Object.keys(ref).length === 0) return empty('这条媒体没有留下任何可取数的引用');

  const maxBytes = Number(config.maxBytes) > 0 ? Number(config.maxBytes) : 0;
  const maxPixels = Number(config.maxPixels) > 0 ? Number(config.maxPixels) : 0;
  const key = cacheKeyOf(mediaRef);

  // ② cache：命中就直接用，但过期/坏数据要当作没命中。
  if (cache && typeof cache.get === 'function') {
    try {
      const hit = await cache.get(key);
      if (hit && Buffer.isBuffer(hit.bytes) && hit.bytes.length) {
        return { bytes: hit.bytes, mime: hit.mime || '', base64: hit.bytes.toString('base64'), meta: { ...(hit.meta || {}), cached: true }, reason: '' };
      }
    } catch {
      // 缓存读失败不影响取数。
    }
  }

  // ③ resolve：交给注册表里能处理这个 kind 的 resolver。
  const resolver = registry?.resolverFor?.(mediaRef.kind) ?? null;
  if (!resolver) return empty(`没有能取「${mediaRef.kind}」的解析器`);

  let fetched;
  try {
    fetched = await resolver.resolve(mediaRef, { config, signal });
  } catch (error) {
    return empty(`取 ${mediaRef.kind} 失败：${error?.message ?? error}`);
  }
  if (!fetched || !Buffer.isBuffer(fetched.bytes) || fetched.bytes.length === 0) {
    return empty(fetched?.reason ? `取 ${mediaRef.kind} 失败：${fetched.reason}` : `取 ${mediaRef.kind} 失败：解析器没有给出字节`);
  }

  let bytes = fetched.bytes;
  let mime = String(fetched.mime ?? '');

  // ④ normalize：大小、像素、以及图片必须是图片。
  if (maxBytes && bytes.length > maxBytes) {
    return empty(`体积超限（${Math.round(bytes.length / 1024)}KB > ${Math.round(maxBytes / 1024)}KB）`);
  }
  if (mime.startsWith('image/') || mediaRef.kind === 'image' || mediaRef.kind === 'sticker' || mediaRef.kind === 'face') {
    const sniffed = sniffImageMime(bytes);
    if (!sniffed) return empty('取到的字节不是可识别的图片格式');
    mime = mime || sniffed;
    const dims = readDims(bytes);
    if (dims && maxPixels && dims.width * dims.height > maxPixels) {
      return empty(`像素超限（${dims.width}x${dims.height}）`);
    }
    if (dims) {
      mediaRef.width = dims.width;
      mediaRef.height = dims.height;
    }
  }

  // ⑤ encode：图片统一带 base64，投递层不必再转一次。
  const base64 = bytes.toString('base64');
  const meta = { bytes: bytes.length, mime };
  if (cache && typeof cache.set === 'function') {
    try {
      await cache.set(key, { bytes, mime, meta });
    } catch {
      // 缓存写失败不影响本次投递。
    }
  }
  return { bytes, mime, base64, meta, reason: '' };
}
