/**
 * QQ 的媒体取数与定位：OneBot 的三个入口（`url` 直取、`file` 走 `get_image`、
 * `face` 走表情实体）与「市场表情只能靠 emoji_id 推 CDN」这条兜底。
 *
 * 这里是**平台侧**实现：核心（`src/media/`）只认 `resolver` 与 `locator` 两个契约，
 * 不出现 OneBot 字段名。依赖由调用方注入，模块本身不持有连接。
 *
 * `locate` 回答「这份媒体在这台机器上有没有现成的字节」：QQ 网关把收下的图片
 * 落在自己的缓存目录里，`file` 段有时就是那个文件名。能定位到就不必再走网络，
 * 这是「原处引用」在平台侧的落点；定位不到返回 null，交给核心继续按需取。
 */
import path from 'node:path';

const EMOJI_CDN = (id) => `https://gxh.vip.qq.com/club/item/parcel/item/${id.slice(0, 2)}/${id}/raw300.gif`;

/** 只要简单缓存文件名：拒绝路径、URL、盘符、协议前缀。 */
export function isSafeImageFileRef(file) {
  const s = String(file ?? '').trim();
  if (!s || s.length > 512) return false;
  if (/[\u0000-\u001f\u007f]/.test(s)) return false;
  if (/[\\/]/.test(s)) return false;
  if (/^[a-zA-Z]:/.test(s)) return false;
  if (/^(file|https?|base64|data):/i.test(s)) return false;
  if (s.includes('..')) return false;
  return /^[\w.+=@-]+$/.test(s);
}

/** 市场表情的 emoji_id 是纯十六进制，才允许拼进 CDN 地址。 */
export function emojiCdnCandidates(emojiId) {
  const id = String(emojiId ?? '').trim();
  return /^[0-9a-f]{16,64}$/i.test(id) ? [EMOJI_CDN(id)] : [];
}

/** 有些网关不给 emoji_id，但文件名是「两位前缀-32 位 hex」，前缀就是 id 前两位。 */
export function emojiIdFromFileName(file) {
  const match = /(?:^|[\\/])([0-9a-f]{2})-([0-9a-f]{32})\.(?:gif|png|jpe?g|webp)$/i.exec(String(file ?? '').trim());
  if (!match || match[1].toLowerCase() !== match[2].slice(0, 2).toLowerCase()) return '';
  return match[2];
}

function base64Of(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return '';
  if (raw.startsWith('base64://')) return raw.slice('base64://'.length).replace(/\s/g, '');
  if (raw.startsWith('data:')) {
    const at = raw.indexOf(',');
    return at >= 0 ? raw.slice(at + 1).replace(/\s/g, '') : '';
  }
  return /^[A-Za-z0-9+/=\s]+$/.test(raw) ? raw.replace(/\s/g, '') : '';
}

/**
 * @param {object} deps
 * @param {(args: {file: string}) => Promise<object>} deps.getImage  OneBot `get_image`
 * @param {(url: string, maxBytes?: number) => Promise<{buffer: Buffer}>} deps.fetchBuffer  受控抓取
 * @param {(file: string) => {bytes: Buffer}|null} [deps.readLocalFile]
 */
export function qqResolver({ getImage, request, fetchBuffer, readLocalFile } = {}) {
  if (typeof getImage !== 'function' || typeof fetchBuffer !== 'function') {
    throw new Error('qqResolver: 需要 getImage 与 fetchBuffer');
  }

  async function fromUrl(urls, maxBytes, signal) {
    const failures = [];
    for (const url of urls) {
      signal?.throwIfAborted();
      try {
        const fetched = await fetchBuffer(url, maxBytes, signal);
        if (fetched?.buffer?.length) return { bytes: fetched.buffer, mime: fetched.mime };
        failures.push(`${url}：没有字节`);
      } catch (error) {
        failures.push(`${url}：${error?.message ?? error}`);
      }
    }
    return { reason: failures.slice(0, 2).join(' | ') };
  }

  async function fromGetImage(file, maxBytes, signal) {
    if (!isSafeImageFileRef(file)) return { reason: '缓存文件名不安全，未交给 get_image' };
    let info;
    try {
      info = await getImage({ file: String(file) });
    } catch (error) {
      return { reason: `get_image：${error?.message ?? error}` };
    }
    const obj = info && typeof info === 'object' ? info : {};
    const base64 = base64Of(obj.data) || base64Of(obj.base64) || (/^(base64:|data:)/.test(obj.file) ? base64Of(obj.file) : '');
    if (base64) {
      if (base64.length * 3 / 4 > maxBytes) return { reason: 'get_image 返回的图片超过大小上限' };
      return { bytes: Buffer.from(base64, 'base64') };
    }
    if (typeof readLocalFile === 'function' && typeof obj.file === 'string' && path.isAbsolute(obj.file)) {
      const local = await readLocalFile(obj.file, maxBytes);
      if (local?.bytes?.length) return local;
    }
    if (obj.url) {
      try {
        const fetched = await fetchBuffer(String(obj.url), maxBytes, signal);
        if (fetched?.buffer?.length) return { bytes: fetched.buffer, mime: fetched.mime };
      } catch (error) {
        return { reason: `get_image 的 url：${error?.message ?? error}` };
      }
    }
    return { reason: 'get_image 没有给出可用内容' };
  }

  return {
    id: 'qq', platform: 'qq',
    kinds: ['image', 'sticker', 'face', 'video', 'audio', 'file'],
    available: () => true,
    async resolve(mediaRef, { config = {}, signal } = {}) {
      const maxBytes = Number(config.maxBytes) > 0 ? Number(config.maxBytes) : 8 * 1024 * 1024;
      const ref = mediaRef?.ref ?? {};
      const emojiId = String(ref.stickerId || ref.emojiId || emojiIdFromFileName(ref.file) || '');
      const isSticker = mediaRef.kind === 'sticker' || !!emojiId || String(mediaRef.subType ?? '') === '1';
      const urls = [];
      const push = (raw) => {
        const s = String(raw ?? '').trim();
        if (/^https?:\/\//i.test(s) && !urls.includes(s)) urls.push(s);
      };
      if (['video', 'audio', 'file'].includes(mediaRef.kind)) {
        const fileId = String(ref.fileId ?? ref.id ?? ref.file ?? '');
        if (request && fileId && fileId.length <= 512 && !/[\\/\x00-\x1f]/.test(fileId)) {
          const group = /^qq:group:(\d+)$/.exec(mediaRef.scope?.conversation ?? '');
          const actions = [['get_file', { file_id: fileId }]];
          if (group) actions.push(['get_group_file_url', { group_id: Number(group[1]), file_id: fileId }]);
          if (mediaRef.kind === 'audio') actions.push(['get_record', { file: fileId, out_format: 'wav' }]);
          for (const [action, params] of actions) {
            signal?.throwIfAborted();
            try {
              const response = await request(action, params);
              const info = response?.data ?? response;
              const data = base64Of(info?.base64);
              if (data && data.length <= Math.ceil(maxBytes / 3) * 4) return { bytes: Buffer.from(data, 'base64') };
              const local = info?.file ?? info?.file_path;
              if (local && path.isAbsolute(String(local))) {
                const result = await readLocalFile?.(local, maxBytes);
                if (result?.bytes?.length) return result;
              }
              push(info?.url);
              if (urls.length) break;
            } catch { /* 继续检查当前附件的其他来源 */ }
          }
        }
        push(ref.url);
        return urls.length ? fromUrl(urls, maxBytes, signal) : { reason: '平台没有可读取的原件' };
      }
      push(ref.url);
      if (isSticker) for (const candidate of emojiCdnCandidates(emojiId)) push(candidate);

      // 表情优先走 URL：市场表情在网关缓存里必然没有，先试直取能省一次失败往返。
      if (isSticker) {
        const viaUrl = urls.length ? await fromUrl(urls, maxBytes, signal) : { reason: '' };
        if (viaUrl.bytes) return viaUrl;
        const viaImage = ref.file ? await fromGetImage(ref.file, maxBytes, signal) : { reason: '没有 file 可交给 get_image' };
        return viaImage.bytes ? viaImage : { reason: [viaUrl.reason, viaImage.reason].filter(Boolean).join(' | ') };
      }
      const viaImage = ref.file ? await fromGetImage(ref.file, maxBytes, signal) : { reason: '' };
      if (viaImage.bytes) return viaImage;
      const viaUrl = urls.length ? await fromUrl(urls, maxBytes, signal) : { reason: '没有可用的 url' };
      return viaUrl.bytes ? viaUrl : { reason: [viaImage.reason, viaUrl.reason].filter(Boolean).join(' | ') };
    },
  };
}

/**
 * 定位：QQ 侧的缓存文件是**绝对路径**时才认（网关与桥接都在本机时才有意义）。
 * 相对文件名（`xxx.image`）属于网关私有目录，桥接不猜路径，交给 `get_image` 去取。
 */
export function qqLocator({ isSafePath, exists } = {}) {
  return {
    id: 'qq-local', platform: 'qq',
    kinds: ['image', 'sticker', 'face', 'video', 'audio', 'file'],
    available: () => true,
    locate(mediaRef) {
      const ref = mediaRef?.ref ?? {};
      for (const candidate of [ref.path, ref.file]) {
        const value = typeof candidate === 'string' ? candidate.trim() : '';
        if (!value || !path.isAbsolute(value)) continue;
        if (typeof isSafePath === 'function' && !isSafePath(value)) continue;
        if (typeof exists === 'function' && !exists(value)) continue;
        return { path: value };
      }
      return null;
    },
  };
}

/** 平台装配点用：一次给出本平台的取数与定位组件。 */
export function qqMediaSeeds({ getImage, request, fetchBuffer, readLocalFile, isSafePath, exists } = {}) {
  return {
    resolvers: [qqResolver({ getImage, request, fetchBuffer, readLocalFile })],
    locators: [qqLocator({ isSafePath, exists })],
  };
}
