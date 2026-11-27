// 表情运行时（核心）：把一行 `[[表情:吃瓜]]` 变成「发一张」或「什么都不发」。
//
// 这里不认平台：挑图靠 provider.resolve、发图靠 provider.send、频率上限由调用方算好传进来。
// 每次请求都落一条台账行（调用方决定写哪里）；不向模型回报错误 —— 请求不是命令。
import { readStickerRequests } from './protocol.mjs';

/** 台账里的结果值；写进 `state/stickers.jsonl` 的 `result` 字段。 */
export const STICKER_RESULT = Object.freeze({
  sent: 'sent',
  miss: 'miss',
  quota: 'quota',
  disabled: 'disabled',
  failed: 'failed',
  notInvited: 'not_invited',
  repeated: 'repeated',
});

/**
 * 从一批出站文本里取走表情请求。
 *
 * 一条消息最多一张、一次出站最多一张：第一个请求照办，后面的记 repeated（剥掉、不发）。
 * 返回的 `messages` 已不含标记；只剩标记的消息会被丢弃（文字为空时不发空气泡）。
 */
export function splitStickerMessages(items) {
  const messages = [];
  const requests = [];
  const repeated = [];
  for (const item of Array.isArray(items) ? items : []) {
    const parsed = readStickerRequests(item);
    if (parsed.text) messages.push(parsed.text);
    for (const request of parsed.requests) {
      if (!requests.length) requests.push(request);
      else repeated.push(request);
    }
  }
  return { messages, requests, repeated };
}

/**
 * 按请求逐条执行。
 *
 * @param {object} options
 * @param {Array<{intent: string}>} options.requests
 * @param {boolean} [options.invited] 这一轮是否被邀请（未邀请时一律不发，记 not_invited）
 * @param {number} [options.quota] 还能发几张；Infinity 表示不限
 * @param {{ resolve: Function, send: Function } | null} options.provider
 * @param {(row: object) => void} [options.onRecord] 每处理完一条调一次
 * @returns {Promise<Array<{ intent: string, result: string, entryId: string }>>}
 */
export async function serveStickerRequests({
  requests = [],
  invited = true,
  quota = Infinity,
  provider = null,
  onRecord = () => {},
} = {}) {
  const results = [];
  if (!provider) return results;
  let remaining = Number.isFinite(quota) ? Math.max(0, Math.floor(quota)) : Infinity;
  for (const request of requests) {
    const intent = String(request?.intent ?? '');
    if (!intent) continue;
    let result = STICKER_RESULT.sent;
    let entryId = '';
    if (!invited) {
      result = STICKER_RESULT.notInvited;
    } else if (remaining <= 0) {
      result = STICKER_RESULT.quota;
    } else {
      let entry = null;
      try {
        entry = provider.resolve(intent) ?? null;
      } catch {
        entry = null;
      }
      if (!entry) {
        result = STICKER_RESULT.miss;
      } else {
        try {
          await provider.send(entry);
          entryId = String(entry.id ?? '');
          remaining -= 1;
        } catch {
          result = STICKER_RESULT.failed;
        }
      }
    }
    const row = { intent, result, entryId };
    results.push(row);
    onRecord(row);
  }
  return results;
}
