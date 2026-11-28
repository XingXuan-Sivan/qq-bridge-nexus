// QQ 的表情提供者：按「意思」挑一张、下载、交给桥接投递。
//
// 依赖由核心传入（条目快照、下载成段、投递、记使用次数），本文件不做 IO 决定，
// 也就不必知道队列、限流、会话 key 长什么样。
import { findSticker, pickStickerSamples, rankStickerIntents, resolveStickerIntent, stickerLabel } from './library.mjs';

/**
 * 本平台的表情动作（op 名与目录 flag）。工具面按这份声明裁剪：平台没有的 op
 * 不进 `act`；核心不需要认识 QQ 的 op 叫什么。
 */
export const STICKER_ACTIONS = Object.freeze([
  { op: 'list_stickers', flag: 'listStickers', label: '查看收藏表情' },
  { op: 'get_sticker_image', flag: 'getStickerImage', label: '查看表情图片' },
  { op: 'collect_sticker', flag: 'collectSticker', label: '收藏表情' },
  { op: 'sticker_note', flag: 'stickerNote', label: '记录表情含义' },
  { op: 'set_sticker_remark', flag: 'setStickerRemark', label: '设置表情备注' },
]);

/**
 * @param {object} deps
 * @param {() => Array<object>} deps.entries 当前收藏快照
 * @param {(entry: object) => Promise<object>} deps.imageSegment 下载并组装成图片段（超限/失败会抛）
 * @param {(segment: object) => Promise<object>} deps.deliver 投递一条消息
 * @param {(entry: object, intent: string) => void} [deps.rememberAlias] 命中意图后记下说法
 * @param {(entry: object) => void} [deps.markUsed] 发送成功后累计使用次数
 */
export function createProvider(deps = {}) {
  const entries = () => (typeof deps.entries === 'function' ? deps.entries() ?? [] : []);
  return {
    available: () => entries().length,
    resolve(intent) {
      const pool = entries();
      const exact = findSticker(pool, intent);
      if (exact) return exact;
      const hit = resolveStickerIntent(pool, intent);
      if (!hit?.entry) return null;
      deps.rememberAlias?.(hit.entry, intent);
      return hit.entry;
    },
    async send(entry) {
      const segment = await deps.imageSegment(entry);
      const sent = await deps.deliver(segment);
      deps.markUsed?.(entry);
      return sent ?? {};
    },
    // 提示词里那张「随手抽的」名单：给的是能照着写的名字，不是 id。
    sample({ limit = 8 } = {}) {
      return pickStickerSamples(entries(), { limit }).map(stickerLabel).filter(Boolean);
    },
    // 没配上时返回几个最近的候选，让模型下一轮改口时有方向。
    nearby(intent, { limit = 3 } = {}) {
      return rankStickerIntents(entries(), intent, { limit }).map(({ entry }) => stickerLabel(entry)).filter(Boolean);
    },
    // 收藏动作由平台自己声明：核心只问「怎么收」，不假设工具名与参数。
    collectHint({ opName }) {
      const tool = typeof opName === 'function' ? opName('act', 'collect_sticker') : '';
      return tool ? `用 ${tool} 收进收藏（note:"什么意思", tags:[…]），messageId 可省。` : '';
    },
    actions: () => STICKER_ACTIONS,
  };
}
