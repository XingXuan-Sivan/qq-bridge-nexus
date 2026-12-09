// 平台通知 → 插件可观察的通用事件（docs/design/PEOPLE_PLUGIN_SPEC.md §2.1）。
// 这里只做字段归一，不判断平台、不查人、不写会话；会话 key 由调用方用核心的 key 规则算好。
const EVENT_TYPES = {
  'member.join': 'member.joined',
  'member.leave': 'member.left',
  'member.card': 'member.updated',
};

export function platformEventOfNotice(event, { platform = '', sessionKey = '' } = {}) {
  if (!event || event.kind !== 'notice') return null;
  const type = EVENT_TYPES[String(event.notice?.type ?? '')];
  if (!type) return null;
  const memberId = String(event.notice?.target?.id ?? '').trim();
  if (!memberId || !platform || !sessionKey) return null;
  const card = String(event.notice?.detail?.cardNew ?? '').trim();
  return {
    type,
    platform: String(platform),
    sessionKey: String(sessionKey),
    at: Number.isFinite(Number(event.time)) ? Number(event.time) : Date.now(),
    ...(event.actor?.id ? {
      actor: { id: String(event.actor.id), displayName: String(event.actor.name ?? '') },
    } : {}),
    member: {
      id: memberId,
      displayName: card || String(event.actor?.name ?? ''),
      card,
      role: 'member',
    },
  };
}

const CONNECTED_STATES = new Set(['open']);
const DISCONNECTED_STATES = new Set(['error', 'close', 'closed', 'offline', 'disconnected']);

// 平台适配件只报告连接状态，不持有会话；这里生成无会话的 session.* 事件。
// 插件据此知道「平台通不通」，会话级在场变化仍归 member.*。
export function sessionEventOfStatus(platform, account, state, detail = '') {
  const name = String(state ?? '');
  const type = CONNECTED_STATES.has(name)
    ? 'session.connected'
    : (DISCONNECTED_STATES.has(name) ? 'session.disconnected' : '');
  if (!type || !platform) return null;
  return {
    type,
    platform: String(platform),
    sessionKey: '',
    account: account == null ? null : String(account),
    at: Date.now(),
    data: { state: name, detail: String(detail ?? '') },
  };
}
