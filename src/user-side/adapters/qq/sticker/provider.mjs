// QQ 的表情提供者：按「意思」挑一张、下载、交给桥接投递。
//
// 依赖由核心传入（条目快照、下载成段、投递、记使用次数），本文件不做 IO 决定，
// 也就不必知道队列、限流、会话 key 长什么样。
import { findSticker, resolveStickerIntent } from './library.mjs';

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
    // 收藏动作由平台自己声明：核心只问「怎么收」，不假设工具名与参数。
    collectHint({ opName }) {
      const tool = typeof opName === 'function' ? opName('act', 'collect_sticker') : '';
      return tool ? `收用 ${tool}（note:"什么意思", tags:[…]），messageId 可省。` : '';
    },
  };
}
