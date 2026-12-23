// 插件事件封套：插件能看到的全部「已经发生的事实」都在这里成形。
//
// 三条不变量：
//   · 类型是闭集，新增类型是加法，不做前缀通配；
//   · 只有经过宿主校验的内部对象能投影进来，平台原始报文、本机路径、凭据一律挡在
//     投影白名单外；
//   · 封套深冻结后共享给所有订阅者 —— 共享不是问题，可写才是。
//
// 事件身份分两种：能从平台事实推出稳定 id 的用 `evt-`，否则只给本次观测序号 `obs-`。
// 前缀本身就是「这个 id 能不能跨实时/补收/重启对齐」的答案，不再额外挂布尔标记。
import crypto from 'node:crypto';

import { deepFreeze } from '../lib/freeze.mjs';

export const ENVELOPE_VERSION = 1;

export const EVENT_TYPES = Object.freeze([
  'message.received',
  'message.delivery',
  'member.joined',
  'member.left',
  'member.updated',
  'connection.opened',
  'connection.closed',
]);

const EVENT_TYPE_SET = new Set(EVENT_TYPES);

export const MESSAGE_TYPES = Object.freeze(['message.received', 'message.delivery']);
export const MEMBER_TYPES = Object.freeze(['member.joined', 'member.left', 'member.updated']);
export const CONNECTION_TYPES = Object.freeze(['connection.opened', 'connection.closed']);

export const SOURCES = Object.freeze(['live', 'history']);
export const DELIVERY_STATUSES = Object.freeze(['accepted', 'failed', 'unknown']);
export const DELIVERY_ORIGINS = Object.freeze(['reply', 'notice', 'plugin', 'console', 'task']);

// 段投影白名单：认识哪些字段，其余一律丢掉。
const SEGMENT_TEXT_FIELDS = ['text'];
const SEGMENT_OWN_FIELDS = {
  mention: ['target'],
  reply: ['messageId'],
  forward: ['id'],
  file: ['name'],
};
// 媒体只留「有多大、有多长」这类有界标量，取数另设接口。
const MEDIA_FIELDS = ['duration', 'size', 'width', 'height', 'seconds'];

let observedSequence = 0;

function nextObservedEventId() {
  observedSequence += 1;
  return `obs-${observedSequence}`;
}

function stableEventId(parts) {
  const digest = crypto.createHash('sha1').update(parts.map((part) => String(part ?? '')).join('\u0000')).digest('hex');
  return `evt-${digest.slice(0, 16)}`;
}

function optionalText(value) {
  if (value === null || value === undefined) return null;
  const raw = String(value).trim();
  return raw || null;
}

function isoTimeOf(value) {
  if (value === null || value === undefined) return null;
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return new Date(ms).toISOString();
}

function assertEventType(type) {
  if (!EVENT_TYPE_SET.has(type)) {
    throw new Error(`未知事件类型：${JSON.stringify(type)}（可用：${EVENT_TYPES.join(' / ')}）`);
  }
}

/** 会话地址归一：平台与账号小写，会话类型小写；连接事件没有会话。 */
function normalizeAddress(address) {
  const platform = String(address?.platform ?? '').trim().toLowerCase();
  if (!platform) throw new Error('事件地址缺少 platform');
  const account = String(address?.account ?? '').trim().toLowerCase();
  const conversation = address?.conversation ?? null;
  if (!conversation) return { platform, account, conversation: null };
  const type = String(conversation.type ?? '').trim().toLowerCase();
  const id = String(conversation.id ?? '').trim();
  if (!type || !id) throw new Error('事件地址缺少会话类型或会话 id');
  return { platform, account, conversation: { type, id } };
}

/**
 * 稳定身份的会话坐标：`evt-` 要从会话推出来，没有会话就没有「哪一条」这回事。
 * 缺了就报一句能读的错，而不是让调用方在 `null.type` 上撞成 TypeError。
 */
function requireConversation(addr, type) {
  if (!addr.conversation) throw new Error(`${type} 需要会话地址（事件地址缺 conversation）`);
  return addr.conversation;
}

function segmentData(type, data) {
  const source = data && typeof data === 'object' ? data : {};
  const allowed = type === 'text' ? SEGMENT_TEXT_FIELDS : SEGMENT_OWN_FIELDS[type] ?? MEDIA_FIELDS;
  const out = {};
  for (const key of allowed) {
    const value = source[key];
    if (value === null || value === undefined) continue;
    out[key] = typeof value === 'number' ? value : String(value);
  }
  return out;
}

/**
 * 段投影：按类型只留白名单字段。
 *
 * 传了 `text` 且与原有文本段拼出来的正文不一致时，视为「正文被策略改写」，此时用
 * 一个文本段承载改写后的正文，并放在最前面，其余非文本段保持相对顺序；这样
 * `data.text` 与 `data.segments` 说的是同一件事。
 */
export function projectSegments(segments, options = {}) {
  const list = Array.isArray(segments) ? segments : [];
  const projected = list.map((segment) => {
    const type = String(segment?.type ?? '').trim();
    return { type, data: segmentData(type, segment?.data) };
  });
  const originalText = list
    .filter((segment) => segment?.type === 'text')
    .map((segment) => String(segment?.data?.text ?? ''))
    .join('');
  const effectiveText = typeof options?.text === 'string' ? options.text : originalText;
  if (effectiveText === originalText) return projected;
  return [{ type: 'text', data: { text: effectiveText } }, ...projected.filter((segment) => segment.type !== 'text')];
}

function finish({ type, eventId, sessionKey, address, observedAt, data }) {
  return deepFreeze({
    version: ENVELOPE_VERSION,
    type,
    eventId,
    sessionKey: sessionKey ?? null,
    address: deepFreeze(address),
    observedAt: isoTimeOf(observedAt ?? Date.now()),
    data: deepFreeze(data),
  });
}

/**
 * 一条被记进会话流的消息。
 *
 * `messageId` 是平台消息 id；有它就能把实时、补收、重试对齐到同一个 `eventId`。
 * `occurredAt` 只认平台给的时间，没有就是 null —— 宿主补的时间不冒充平台时间。
 */
export function buildMessageReceived({
  address,
  sessionKey = null,
  messageId = null,
  source = 'live',
  occurredAt = null,
  author = null,
  text = '',
  atSelf = false,
  quoteTargetIsSelf = false,
  segments = [],
  observedAt = Date.now(),
} = {}) {
  const type = 'message.received';
  assertEventType(type);
  if (!SOURCES.includes(source)) throw new Error(`未知消息来源：${JSON.stringify(source)}`);
  const addr = normalizeAddress(address);
  const pid = optionalText(messageId);
  const stable = Boolean(pid);
  const conversation = stable ? requireConversation(addr, type) : null;
  const eventId = stable
    ? stableEventId([type, addr.platform, addr.account, conversation.type, conversation.id, pid])
    : nextObservedEventId();
  const body = typeof text === 'string' ? text : String(text ?? '');
  return finish({
    type,
    eventId,
    sessionKey,
    address: addr,
    observedAt,
    data: {
      source,
      stable,
      messageId: pid,
      occurredAt: isoTimeOf(occurredAt),
      author: author
        ? { id: String(author.id ?? ''), name: String(author.name ?? ''), role: optionalText(author.role) }
        : null,
      text: body,
      atSelf: atSelf === true,
      quoteTargetIsSelf: quoteTargetIsSelf === true,
      segments: projectSegments(segments, { text: body }),
    },
  });
}

/**
 * 一次物理发送尝试的回执。
 *
 * `accepted` 是「平台网关收下了」，不是「对方读了」。超时这类无法确认结果的失败是
 * `unknown`；排队中、被策略丢弃、方案里没尝试的步骤不产生回执。
 */
export function buildMessageDelivery({
  address,
  sessionKey = null,
  attemptId,
  status,
  origin = 'reply',
  messageId = null,
  segments = [],
  error = null,
  observedAt = Date.now(),
} = {}) {
  const type = 'message.delivery';
  assertEventType(type);
  if (!DELIVERY_STATUSES.includes(status)) throw new Error(`未知投递状态：${JSON.stringify(status)}`);
  if (!DELIVERY_ORIGINS.includes(origin)) throw new Error(`未知投递来源：${JSON.stringify(origin)}`);
  const attempt = optionalText(attemptId);
  if (!attempt) throw new Error('投递回执必须带 attemptId');
  const addr = normalizeAddress(address);
  const fail = error && typeof error === 'object'
    ? { code: String(error.code ?? 'outbound_failed'), message: String(error.message ?? '') }
    : null;
  return finish({
    type,
    eventId: stableEventId([type, addr.platform, addr.account, addr.conversation?.type ?? '', addr.conversation?.id ?? '', attempt]),
    sessionKey,
    address: addr,
    observedAt,
    data: {
      attemptId: attempt,
      status,
      origin,
      messageId: optionalText(messageId),
      segments: projectSegments(segments),
      error: fail,
    },
  });
}

/** 成员变化：沿用中立业务语义，不掺会话生命周期。 */
export function buildMemberEvent({
  type,
  address,
  sessionKey = null,
  member = null,
  actor = null,
  identity = null,
  observedAt = Date.now(),
} = {}) {
  assertEventType(type);
  if (!MEMBER_TYPES.includes(type)) throw new Error(`不是成员事件类型：${JSON.stringify(type)}`);
  const addr = normalizeAddress(address);
  const memberId = optionalText(member?.id);
  const conversation = identity ? requireConversation(addr, type) : null;
  const eventId = identity
    ? stableEventId([type, addr.platform, addr.account, conversation.type, conversation.id, identity])
    : nextObservedEventId();
  return finish({
    type,
    eventId,
    sessionKey,
    address: addr,
    observedAt,
    data: {
      member: member
        ? {
          id: String(member.id ?? ''),
          name: String(member.name ?? member.displayName ?? ''),
          card: String(member.card ?? ''),
        }
        : null,
      actor: actor ? { id: String(actor.id ?? '') } : null,
      memberId,
    },
  });
}

/** 连接状态：没有会话，`sessionKey` 为 null —— 它描述的是链路，不是哪个会话。 */
export function buildConnectionEvent({
  type,
  platform,
  account = '',
  reason = null,
  observedAt = Date.now(),
} = {}) {
  assertEventType(type);
  if (!CONNECTION_TYPES.includes(type)) throw new Error(`不是连接事件类型：${JSON.stringify(type)}`);
  const addr = normalizeAddress({ platform, account, conversation: null });
  return finish({
    type,
    eventId: nextObservedEventId(),
    sessionKey: null,
    address: addr,
    observedAt,
    data: { reason: optionalText(reason) },
  });
}
