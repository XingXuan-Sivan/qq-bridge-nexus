// 仅按平台最近一分钟的实际发送起点调整间隔。
export const DEFAULT_SEND_DELAY_CAP_MS = 5000;
const MINUTE_MS = 60_000;

// 默认每分钟 8 条时，近一分钟已发 3 条至少隔 1 秒、6 条隔 2 秒。
// 优先利用已经过去的时间。多个会话共享平台的间隔，不累加打字时间。
export function sendGapMs(count, { sendPerMinute = 0, sendDelayCapMs = DEFAULT_SEND_DELAY_CAP_MS } = {}) {
  if (!(sendPerMinute > 0) || !(sendDelayCapMs > 0)) return 0;
  let gap = 0;
  if (count >= sendPerMinute) gap = 3000 + (count - sendPerMinute) * 1000;
  else if (count >= Math.ceil(sendPerMinute * 0.75)) gap = 2000;
  else if (count >= Math.ceil(sendPerMinute * 0.375)) gap = 1000;
  return Math.min(gap, sendDelayCapMs);
}

/** 由出站队列在平台链上串行调用。只记录开始发送的时间，不保存消息内容。 */
export function createSendPacer({ limitsOf, onSlowdown }) {
  const windows = new Map();
  return (platform, key, now) => {
    const entries = (windows.get(platform) ?? []).filter(at => now - at < MINUTE_MS);
    const limits = limitsOf(platform);
    const gap = sendGapMs(entries.length, limits);
    const waitMs = Math.max(0, Math.min(gap, (entries.at(-1) ?? now) + gap - now));
    return {
      waitMs,
      started(at) {
        if (waitMs > 0) onSlowdown?.(key, {
          at, count: entries.length, waitMs, gap,
          code: entries.length >= limits.sendPerMinute ? 'burst' : 'density',
        });
        entries.push(at);
        windows.set(platform, entries);
      },
    };
  };
}
