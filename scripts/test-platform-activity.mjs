// 「运行事实」的数据源：运行时会话表 → 按用户平台聚合。
// 这些断言锁的是页面里三个数字的口径，不是聚合实现的细节：
//   承载会话 = 当前在管的会话数；近 7 天活跃 = 最近 7 天有入站的会话数；最近活动 = 最大 lastIncomingAt。

import assert from 'node:assert/strict';
import { configureKeys } from '../src/session/key.mjs';
import { summarizePlatformActivity, PLATFORM_ACTIVITY_WINDOW_MS } from '../src/platforms/activity.mjs';

configureKeys({
  platform: 'qq',
  types: { group: 'group', private: 'direct' },
  platforms: { telegram: { group: 'group' } },
});

const now = Date.UTC(2026, 11, 9, 6, 0, 0);
const hour = 60 * 60 * 1000;
const day = 24 * hour;

const conversations = new Map([
  ['qq:group:1', { lastIncomingAt: now - hour }],
  ['qq:private:2', { lastIncomingAt: now - 8 * day }],
  ['qq:group:3', {}],
  ['qq@napcat:group:4', { lastIncomingAt: now - 2 * hour }],
  ['telegram:group:5', { lastIncomingAt: now - 2 * day }],
  ['bad-key', { lastIncomingAt: now }],
]);

const activity = summarizePlatformActivity(conversations, { now });
assert.deepEqual(activity.qq, {
  sessions: 4,
  activeSessions: 2,
  lastActivityAt: now - hour,
}, 'qq 的账号实例应归并到同一用户平台，最近活动取最大值');
assert.deepEqual(activity.telegram, {
  sessions: 1,
  activeSessions: 1,
  lastActivityAt: now - 2 * day,
});
assert.equal(activity['bad-key'], undefined, '解析不了的会话 key 不产生平台');
assert.equal(summarizePlatformActivity(null, { now }).qq, undefined, '没有运行时会话时返回空对象');
assert.equal(PLATFORM_ACTIVITY_WINDOW_MS, 7 * day, '活跃窗口固定 7 天，与页面文案一致');

console.log('platform activity: ok');
