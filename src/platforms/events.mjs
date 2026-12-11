// 平台通知 → 中立事实 → 插件事件封套。
//
// 这一层只做名字归一：平台自己的通知词汇（`member.join` / `member.card` …）在这里翻成
// 契约闭集里的成员事件，连接状态翻成 `connection.opened` / `connection.closed`。
// 上层与插件都不需要认识平台词汇 —— 映射表只有这一份。
//
// 封套形状、字段投影与冻结由 `src/plugins/event-envelope.mjs` 负责；这里只提供事实。
import { buildConnectionEvent, buildMemberEvent } from '../plugins/event-envelope.mjs';

const NOTICE_TYPES = Object.freeze({
  'member.join': 'member.joined',
  'member.leave': 'member.left',
  'member.card': 'member.updated',
});

const CONNECTED_STATES = new Set(['open']);
const DISCONNECTED_STATES = new Set(['error', 'close', 'closed', 'offline', 'disconnected']);

/** 通知是实时推来的：平台给的时间就是宿主看到这条事实的时间；没给才用宿主时钟。 */
function observedAtOf(event) {
  const time = Number(event?.time);
  return Number.isFinite(time) && time > 0 ? time : Date.now();
}

/**
 * 成员变化通知 → `member.joined` / `member.left` / `member.updated` 封套。
 *
 * 缺成员 id、缺会话 key、平台没声明这类通知时返回 null —— 拿不到身份就没有可观察的事实。
 * `identity` 决定 `eventId` 能不能稳定：入群/退群用成员 id，改名片还要带上新名片，
 * 否则同一个人改两次名片会得到同一个 id。
 */
export function memberEventOfNotice(event, { address = null, sessionKey = null } = {}) {
  if (!event || event.kind !== 'notice') return null;
  const type = NOTICE_TYPES[String(event.notice?.type ?? '')];
  if (!type) return null;
  const memberId = String(event.notice?.target?.id ?? '').trim();
  if (!memberId || !sessionKey || !address?.platform) return null;
  const conversation = address.conversation ?? null;
  if (!conversation?.type || conversation?.id == null) return null;
  const card = String(event.notice?.detail?.cardNew ?? '').trim();
  return buildMemberEvent({
    type,
    address,
    sessionKey,
    member: {
      id: memberId,
      name: card || String(event.actor?.name ?? ''),
      card,
    },
    actor: event.actor?.id ? { id: String(event.actor.id) } : null,
    identity: type === 'member.updated' ? `${memberId}:${card}` : memberId,
    observedAt: observedAtOf(event),
  });
}

/**
 * 连接状态 → `connection.opened` / `connection.closed` 封套。
 *
 * 连接事件描述的是链路，不是哪个会话：`sessionKey` 为 null，`address` 只保留平台与账号。
 * 中间态（connecting / reconnecting）不产生事件 —— 它不是「通了」也不是「断了」。
 */
export function connectionEventOfStatus(platform, account, state, detail = '') {
  const name = String(state ?? '');
  const type = CONNECTED_STATES.has(name)
    ? 'connection.opened'
    : (DISCONNECTED_STATES.has(name) ? 'connection.closed' : '');
  if (!type || !platform) return null;
  return buildConnectionEvent({
    type,
    platform,
    account: account == null ? '' : String(account),
    reason: String(detail ?? '') || name,
  });
}
