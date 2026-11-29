/**
 * 媒体载体：引用与字节分离。
 *
 * 入站只把「引用 + 元数据」存进消息记录，字节要到投递前才物化（见 `materialize.mjs`）。
 * `kind` 是**开放词表**：核心认识 `image`/`sticker`/`face`/`video`/`audio`/`file`，
 * 但任何平台新增的取值都原样保留，不认识的由注册表兜底，绝不丢弃。
 */

/** 核心直接认识的 kind；其余取值依然合法，只是没有内置解析器。 */
export const KNOWN_MEDIA_KINDS = ['image', 'sticker', 'face', 'video', 'audio', 'file', 'card'];

/** 引用字段：平台各自的取数线索，缺哪个都不影响其它字段。 */
const REF_KEYS = ['url', 'file', 'fileId', 'path', 'faceId', 'stickerId', 'emojiId', 'packageId', 'key', 'id'];

function asText(value) {
  if (value === null || value === undefined) return '';
  return String(value);
}

function asPositiveInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : undefined;
}

/** 取出确实是字符串/数字的引用字段，空值直接不出现（避免下游到处判空）。 */
export function sanitizeRef(ref) {
  const out = {};
  if (!ref || typeof ref !== 'object') return out;
  for (const key of REF_KEYS) {
    const value = ref[key];
    if (value === null || value === undefined || value === '') continue;
    if (typeof value !== 'string' && typeof value !== 'number') continue;
    out[key] = String(value);
  }
  return out;
}

/**
 * 造一个 MediaRef。
 *
 * @param {object} input
 * @param {string} input.kind
 * @param {object} [input.ref]      平台原始引用（url/file/stickerId/…）
 * @param {string} [input.origin]   来源平台 id（`qq`、`mock`…）
 * @param {string} [input.mime]
 * @param {number} [input.bytes]
 * @param {number} [input.width]
 * @param {number} [input.height]
 * @param {number} [input.durationMs]
 * @param {string} [input.name]
 * @param {string} [input.summary]  平台自带的占位文案（例如「[动画表情]」）
 * @param {string} [input.subType]
 * @param {number} [input.expiresAt] 引用失效时刻（毫秒）
 */
export function makeMediaRef(input = {}) {
  const kind = asText(input.kind).trim();
  if (!kind) throw new Error('makeMediaRef: kind 不能为空');
  const mediaRef = { kind, ref: sanitizeRef(input.ref) };
  const origin = asText(input.origin).trim();
  if (origin) mediaRef.origin = origin;
  for (const key of ['mime', 'name', 'summary', 'subType']) {
    const value = asText(input[key]);
    if (value) mediaRef[key] = value;
  }
  for (const key of ['bytes', 'width', 'height', 'durationMs', 'expiresAt']) {
    const value = asPositiveInt(input[key]);
    if (value !== undefined) mediaRef[key] = value;
  }
  return mediaRef;
}

/** 是否有足以取数的引用。没有引用的 MediaRef 只剩元数据，物化时必然失败。 */
export function hasReference(mediaRef) {
  const ref = mediaRef && typeof mediaRef === 'object' ? mediaRef.ref : null;
  if (!ref) return false;
  return Object.keys(ref).length > 0;
}

/**
 * 把 OneBot 段翻成 MediaRef；不是媒体段返回 `null`。
 *
 * OneBot 的「表情」有两种落法：`mface`（市场表情）与 `image` 带 `sub_type`/`emoji_*`
 * （商城表情），后者靠引用字段区分，所以 kind 不能只看段名。
 *
 * @param {{type?: string, data?: object}} seg
 * @param {{origin?: string}} [ctx]
 * @returns {object|null}
 */
export function mediaRefFromSegment(seg, ctx = {}) {
  if (!seg || typeof seg !== 'object') return null;
  const type = asText(seg.type).trim();
  const data = seg.data && typeof seg.data === 'object' ? seg.data : {};
  const origin = asText(ctx.origin).trim() || undefined;

  if (type === 'image') {
    const emojiId = asText(data.emoji_id).trim();
    const stickerLike = !!emojiId || asText(data.sub_type) === '1';
    return makeMediaRef({
      kind: stickerLike ? 'sticker' : 'image',
      origin,
      ref: {
        url: data.url,
        file: data.file,
        stickerId: emojiId || data.sticker_id,
        emojiId,
        packageId: data.emoji_package_id,
        key: data.key,
        id: data.id,
      },
      summary: data.summary,
      subType: data.sub_type,
    });
  }

  if (type === 'sticker') {
    // 出站方向的中立贴纸段（图已在手上）：只描述「这是一张表情」，不认平台字段。
    return makeMediaRef({
      kind: 'sticker',
      origin,
      ref: { url: data.url, file: data.file, stickerId: data.id },
      summary: data.summary,
    });
  }

  if (type === 'mface') {
    return makeMediaRef({
      kind: 'sticker',
      origin,
      ref: { url: data.url, file: data.file, stickerId: data.emoji_id, emojiId: data.emoji_id, packageId: data.emoji_package_id, key: data.key },
      summary: data.summary,
      subType: data.sub_type,
    });
  }

  if (type === 'face') {
    return makeMediaRef({
      kind: 'face',
      origin,
      // 表情也常带一张可直接取的 url（群表情/引用里的表情），留着省一次 get_image。
      ref: { faceId: data.id, url: data.url },
      summary: data.summary,
    });
  }

  if (type === 'video') {
    return makeMediaRef({ kind: 'video', origin, ref: { url: data.url, file: data.file, id: data.file_id }, name: data.file });
  }

  // OneBot 的 `record` 就是语音；中立层只认 `audio`，平台词不进核心。
  if (type === 'record') {
    return makeMediaRef({ kind: 'audio', origin, ref: { url: data.url, file: data.file }, name: data.file });
  }

  if (type === 'file') {
    return makeMediaRef({ kind: 'file', origin, ref: { url: data.url, file: data.file, fileId: data.file_id, path: data.path }, name: data.name || data.file, bytes: data.file_size });
  }

  return null;
}
