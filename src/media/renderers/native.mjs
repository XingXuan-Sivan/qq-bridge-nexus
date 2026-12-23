const MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];

export function imageRenderer(agent) {
  return {
    agent,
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

export function audioRenderer(agent) {
  return {
    agent, kinds: ['audio'], modalities: ['audio'],
    render(item, material) {
      if (!material.mime?.startsWith('audio/') || !material.base64) return null;
      return { type: 'audio', mediaType: material.mime, data: material.base64 };
    },
  };
}
