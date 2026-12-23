import { makeMediaRef } from '../../../media/types.mjs';

const asText = value => String(value ?? '');

/** 合并转发的字段可能用别名，先统一再复用普通消息的媒体解析。 */
export function forwardSegmentMedia(seg) {
  if (!seg || typeof seg !== 'object') return null;
  const d = seg.data && typeof seg.data === 'object' ? seg.data : {};
  return mediaRefFromSegment({
    type: seg.type,
    data: {
      ...d,
      file: d.file ?? d.file_id ?? d.filename,
      url: d.url ?? d.src,
      id: d.id ?? d.face_id,
    },
  });
}

export function mediaRefFromSegment(seg, ctx = {}) {
  if (!seg || typeof seg !== 'object') return null;
  const type = asText(seg.type).trim();
  const data = seg.data && typeof seg.data === 'object' ? seg.data : {};
  const origin = asText(ctx.origin).trim() || 'qq';
  const meta = {
    origin, name: data.name || data.filename, bytes: data.file_size ?? data.size,
    mime: data.mime ?? data.mime_type, width: data.width, height: data.height,
    durationMs: data.duration_ms ?? Number(data.duration) * 1000, expiresAt: data.expires_at,
  };
  const source = { url: data.url, file: data.file, path: data.path, fileId: data.file_id };

  if (type === 'image') {
    const emojiId = asText(data.emoji_id).trim();
    const stickerLike = !!emojiId || asText(data.sub_type) === '1';
    return makeMediaRef({
      kind: stickerLike ? 'sticker' : 'image',
      ...meta,
      ref: {
        ...source,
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
      ...meta,
      ref: { ...source, stickerId: data.id },
      summary: data.summary,
    });
  }

  if (type === 'mface') {
    return makeMediaRef({
      kind: 'sticker',
      ...meta,
      ref: { ...source, stickerId: data.emoji_id, emojiId: data.emoji_id, packageId: data.emoji_package_id, key: data.key },
      summary: data.summary,
      subType: data.sub_type,
    });
  }

  if (type === 'face') {
    return makeMediaRef({
      kind: 'face',
      ...meta,
      // 表情也常带一张可直接取的 url（群表情/引用里的表情），留着省一次 get_image。
      ref: { faceId: data.id, url: data.url },
      summary: data.summary,
    });
  }

  const kind = { video: 'video', record: 'audio', audio: 'audio', file: 'file' }[type];
  if (typeof kind === 'string') {
    const file = asText(meta.name || data.file).split(/[\\/]/).pop();
    return makeMediaRef({ ...meta, kind, ref: source, name: file });
  }
  return null;
}
