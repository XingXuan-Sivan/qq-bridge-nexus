/**
 * 通用 HTTP 取数：任何平台只要留下了 http(s) 引用就能用。
 *
 * 抓取函数由调用方注入，因为「允许访问哪些地址」是部署策略，不该写死在媒体层。
 */

/**
 * @param {object} deps
 * @param {(url: string, maxBytes?: number) => Promise<{buffer: Buffer, mime?: string}>} deps.fetchBuffer
 * @param {string[]} [deps.kinds]
 */
export function httpResolver({ fetchBuffer, kinds = ['image', 'sticker', 'video', 'audio', 'file'] } = {}) {
  if (typeof fetchBuffer !== 'function') throw new Error('httpResolver: 需要 fetchBuffer');
  return {
    id: 'http',
    kinds,
    available: () => true,
    async resolve(mediaRef, { config = {} } = {}) {
      const ref = mediaRef?.ref ?? {};
      const url = String(ref.url ?? '').trim();
      if (!/^https?:\/\//i.test(url)) return { reason: '这条媒体没有 http(s) 地址' };
      const maxBytes = Number(config.maxBytes) > 0 ? Number(config.maxBytes) : 8 * 1024 * 1024;
      try {
        const fetched = await fetchBuffer(url, maxBytes);
        if (fetched?.buffer?.length) return { bytes: fetched.buffer, mime: fetched.mime };
        return { reason: '抓取成功但没有字节' };
      } catch (error) {
        return { reason: `抓取失败：${error?.message ?? error}` };
      }
    },
  };
}
