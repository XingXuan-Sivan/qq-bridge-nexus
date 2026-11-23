/**
 * DSH 的图片投递：把已物化的字节变成 `{ type: 'image', mediaType, data, name? }`。
 *
 * 能力上限来自部署：`@deepseek-ai/dsh-attachment` 解析 `maxImageBytes / maxImagesPerMessage /
 * maxMessageImageBytes / maxImagePixels / maxImageDimension`。桥接拿不到这些数值，所以这里
 * 只声明保守的一份，真正的硬校验仍在宿主侧（超了会被拒）。
 */

const MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];

export function dshImageRenderer() {
  return {
    agent: 'dsh',
    kinds: ['image', 'sticker', 'face'],
    modalities: ['image'],
    available: () => true,
    limits: {
      maxItems: 20,
      maxBytes: 64 * 1024 * 1024,
      maxPixels: 64_000_000,
    },
    /**
     * @param {object} item  `{ index, kind, ref }`
     * @param {{ mime: string, base64: string }} materialized
     * @returns {{ type: 'image', mediaType: string, data: string, name?: string }|null}
     */
    render(item, materialized) {
      const mediaType = String(materialized?.mime ?? '').toLowerCase();
      const data = String(materialized?.base64 ?? '');
      if (!data || !MEDIA_TYPES.includes(mediaType)) return null;
      const ext = mediaType.split('/')[1];
      const name = `${item?.kind ?? 'image'}-${item?.index ?? 1}.${ext}`;
      return { type: 'image', mediaType, data, name };
    },
  };
}
