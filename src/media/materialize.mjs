// 在内存中取得原件并校验文件类型和预算。仅调用方显式提供存储时写入工件。
const IMAGE_MAGIC = [
  { mime: 'image/png', bytes: [0x89, 0x50, 0x4e, 0x47] },
  { mime: 'image/jpeg', bytes: [0xff, 0xd8, 0xff] },
  { mime: 'image/gif', bytes: [0x47, 0x49, 0x46, 0x38] },
  { mime: 'image/webp', bytes: [0x52, 0x49, 0x46, 0x46] },
];

export function sniffImageMime(buffer) {
  if (!buffer || buffer.length < 12) return '';
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) !== 'WEBP') return '';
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

export function getImageDimensions(buf) {
  if (!buf || buf.length < 10) return null;
  try {
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    if (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a') {
      return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
    }
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
      let offset = 2;
      while (offset + 9 < buf.length) {
        if (buf[offset] !== 0xff) { offset += 1; continue; }
        const marker = buf[offset + 1];
        if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue; }
        const len = buf.readUInt16BE(offset + 2);
        if (len < 2) return null;
        // SOF0-SOF15（排除 DHT C4、DAC CC、DNL DC、DRI DD）
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
          return { height: buf.readUInt16BE(offset + 5), width: buf.readUInt16BE(offset + 7) };
        }
        offset += 2 + len;
      }
    }
    // WebP：解析 VP8X / VP8L / VP8 三种容器，避免“图片炸弹”绕过像素上限。
    if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
      const fourcc = buf.toString('ascii', 12, 16);
      if (fourcc === 'VP8X' && buf.length >= 30) {
        const width = 1 + buf[24] + (buf[25] << 8) + (buf[26] << 16);
        const height = 1 + buf[27] + (buf[28] << 8) + (buf[29] << 16);
        return { width, height };
      }
      if (fourcc === 'VP8L' && buf.length >= 25) {
        const bits = [buf[21], buf[22], buf[23], buf[24]];
        const width = 1 + (((bits[1] & 0x3f) << 8) | bits[0]);
        const height = 1 + (((bits[3] & 0x0f) << 10) | (bits[2] << 2) | ((bits[1] & 0xc0) >> 6));
        return { width, height };
      }
      if (fourcc === 'VP8 ' && buf.length >= 30) {
        const width = buf.readUInt16LE(26) & 0x3fff;
        const height = buf.readUInt16LE(28) & 0x3fff;
        return { width, height };
      }
    }
  } catch {}
  return null;
}



export function sniffMime(bytes, fallback = '') {
  const image = sniffImageMime(bytes);
  if (image) return image;
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WAVE') return 'audio/wav';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'AVI ') return 'video/x-msvideo';
  if (bytes.toString('ascii', 0, 3) === 'FLV') return 'video/x-flv';
  if (bytes.length >= 4 && bytes.readUInt32BE() === 0x1a45dfa3) {
    if (fallback.startsWith('audio/')) return fallback;
    return bytes.subarray(0, 128).includes('webm') ? 'video/webm' : 'video/x-matroska';
  }
  if (bytes.toString('ascii', 0, 4) === 'fLaC') return 'audio/flac';
  if (bytes.toString('ascii', 0, 4) === 'OggS') return 'audio/ogg';
  if (bytes.toString('ascii', 0, 3) === 'ID3') return 'audio/mpeg';
  if (bytes.toString('ascii', 4, 8) === 'ftyp') {
    const brand = bytes.toString('ascii', 8, 12);
    if (['avif', 'avis', 'heic', 'heix', 'mif1'].includes(brand)) return brand.startsWith('avi') ? 'image/avif' : 'image/heif';
    return fallback.startsWith('audio/') || brand === 'M4A ' ? 'audio/mp4' : 'video/mp4';
  }
  return fallback;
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
  let mime = sniffMime(bytes, String(fetched.mime || mediaRef.mime || ''));
  let dims = null;

  // ④ normalize：大小、像素、以及图片必须是图片。
  if (maxBytes && bytes.length > maxBytes) {
    return empty(`体积超限（${Math.round(bytes.length / 1024)}KB > ${Math.round(maxBytes / 1024)}KB）`);
  }
  if (mime.startsWith('image/') || mediaRef.kind === 'image' || mediaRef.kind === 'sticker' || mediaRef.kind === 'face') {
    const sniffed = sniffImageMime(bytes);
    if (!sniffed) return empty('取到的字节不是可识别的图片格式');
    mime = sniffed;
    dims = getImageDimensions(bytes);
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
