// 表情库的中立门面：内核只经这里拿条目、匹配与提示文本。
//
// 「表情」在内核里是一种**媒体种类**（`src/media/types.mjs` 的 `sticker`），
// 但「这个账号收藏了哪些图、每张叫什么、用过几次」是平台事实。于是：
//   · 内核不 import adapters/，只调本文件的函数；
//   · 平台适配器导出 `sticker.library` / `sticker.describe` 两个纯函数命名空间；
//   · 当前平台没有这份实现时直接抛错，不静默退化成「没有表情」。
import { activeUserPlatformId, requireUserPlatform } from './runtime-registry.mjs';
import { stickerProviderFor } from '../stickers/provider.mjs';

function stickerOf() {
  const platform = activeUserPlatformId();
  const impl = requireUserPlatform(platform);
  const sticker = impl?.sticker;
  if (!sticker) throw new Error(`用户平台 ${platform} 没有表情库实现`);
  return sticker;
}

const lib = (name, ...args) => stickerOf().library[name](...args);
const desc = (name, ...args) => stickerOf().describe[name](...args);

export const loadStickerStore = (...args) => lib('loadStickerStore', ...args);
export const saveStickerStore = (...args) => lib('saveStickerStore', ...args);
export const mergeStickerLibrary = (...args) => lib('mergeStickerLibrary', ...args);
export const findSticker = (...args) => lib('findSticker', ...args);
export const formatStickerList = (...args) => lib('formatStickerList', ...args);
export const buildStickerContext = (...args) => lib('buildStickerContext', ...args);
export const resolveStickerIntent = (...args) => lib('resolveStickerIntent', ...args);
export const rememberStickerAlias = (...args) => lib('rememberStickerAlias', ...args);
export const buildStickerStrategyHint = (...args) => lib('buildStickerStrategyHint', ...args);
export const applyStickerNote = (...args) => lib('applyStickerNote', ...args);
export const markStickerUsed = (...args) => lib('markStickerUsed', ...args);
export const sanitizeStickerText = (...args) => lib('sanitizeStickerText', ...args);
export const normalizeStickerEntry = (...args) => lib('normalizeStickerEntry', ...args);
/** 收藏护栏（能不能收、多快、多大多长的备注）也由平台给。 */
export const collectPolicyOf = (...args) => lib('collectPolicyOf', ...args);

/**
 * 当前平台的表情提供者（挑图 / 下载 / 发送）。平台没注册时返回 null ——
 * 整个表情协议静默关闭，提示词不出现、解析器不发任何东西。
 */
export function createStickerProvider(deps = {}) {
  return stickerProviderFor(activeUserPlatformId(), deps);
}

export const isUndescribed = (...args) => desc('isUndescribed', ...args);
export const pickUndescribed = (...args) => desc('pickUndescribed', ...args);
export const chunk = (...args) => desc('chunk', ...args);
export const buildDescribePrompt = (...args) => desc('buildDescribePrompt', ...args);
export const parseDescribeOutput = (...args) => desc('parseDescribeOutput', ...args);
export const describeSummary = (...args) => desc('describeSummary', ...args);

/** 一次补说明的批量与上限（平台库的常量，调用时取，避免 import 期依赖注册表）。 */
export function describeLimits() {
  const describe = stickerOf().describe;
  return { batch: describe.DESCRIBE_BATCH, max: describe.DESCRIBE_MAX };
}
