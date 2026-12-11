// 统一入站事件（docs/spec/PLATFORM_DECOUPLING.md §3.3）。
//
// 插件 transport 负责「把厂商报文变成这个形状」，内核负责**校验并补全**：
//   · platform / account 只认内核给的值，插件写什么都覆盖掉 —— 否则一个插件可以
//     把自己的事件伪装成 qq 的，绕过按平台分流的准入与限流；
//   · kind / type / conversation 一律校验，形状不对的事件直接丢弃并审计，
//     不让半成品流进业务代码（半成品比没有更贵：它会让下游在几百行后才炸）。
//
// 这里不读配置、不碰网络、不发日志：纯函数 + 单调序号，单测可直接跑。

import { normalizeSegments, segmentsToText } from './segments.mjs';

/** 内核认识的入站事件大类。 */
export const EVENT_KINDS = Object.freeze(['message', 'notice', 'request', 'meta', 'agent']);

/**
 * 通知类事件的闭集（`notice.type` 的取值域）。
 *
 * 平台特有的通知只有两条出路：折进这里，或者不进统一事件（留在 `ext` 里由适配器
 * 自己处理）。留一个开放字符串等于让每个平台自己发明词汇，下游就得按平台名分支。
 */
export const NOTICE_TYPES = Object.freeze([
  'poke', 'recall', 'reaction', 'member.join', 'member.leave', 'member.card',
]);

/** 必须能回答「谁做的」的通知类型：没有当事人的通知（成员事件）只认 target。 */
const NOTICE_NEEDS_ACTOR = Object.freeze(['poke', 'reaction']);

/**
 * 请求类事件的闭集（`request.type` 的取值域）。
 *
 * 请求和消息不一样：它不发生在会话里（好友申请连会话都还没有），也一定要有人
 * 做决定才有下文。平台把厂商的 request 翻译成这两种之一，核心只按「要不要我决定」处理。
 */
export const REQUEST_TYPES = Object.freeze(['request.friend', 'request.group']);

// `message.group` / `message.private` / `agent.turn`：至少两段，限定字符集。
const TYPE_RE = /^[a-z][a-z0-9_-]{0,31}(\.[a-z0-9_-]{1,32}){1,2}$/;
const CONVERSATION_TYPE_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const ID_TEXT_RE = /^[^\s/\\]{1,128}$/;
const NAME_MAX = 200;

let sequence = 0;

/** 测试用：把序号归零。 */
export function resetEventSequence() {
  sequence = 0;
}

function nextEventId() {
  sequence += 1;
  return `evt_${sequence}`;
}

function text(value, max = NAME_MAX) {
  const raw = value === null || value === undefined ? '' : String(value).trim();
  return raw.slice(0, max);
}

function fail(errors, message) {
  errors.push(message);
  return null;
}

/** 群里的成员角色（闭集）。平台特有的角色名由适配器折进这三个词。 */
export const SENDER_ROLES = Object.freeze(['owner', 'admin', 'member']);

/**
 * 消息发送者：`{ id, name }` 之外再带群名片、昵称与角色。
 *
 * `name` 是适配器挑好的「该叫这个人什么」；`card` / `nickname` 各自保留，因为
 * 平台身份要分别记两项（群名片会改，昵称不会），而下游既有逻辑用的是两者之一。
 */
function senderOf(value, errors) {
  const base = personOf(value, 'sender', errors);
  if (!base) return null;
  const card = text(value.card, 64);
  const nickname = text(value.nickname, 64);
  const role = text(value.role, 16).toLowerCase();
  return {
    ...base,
    ...(card ? { card } : {}),
    ...(nickname ? { nickname } : {}),
    ...(SENDER_ROLES.includes(role) ? { role } : {}),
  };
}

/** 媒体摘要：去控制字符后截断。业务侧不再各自清洗一遍。 */
function summaryText(value) {
  const s = String(value ?? '').replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim();
  return s ? s.slice(0, 60) : '';
}

/** 引用字段的长度上限：`url`/`file` 会被原样交给取数器，长的一律截断。 */
const MEDIA_REF_CAPS = Object.freeze({
  url: 2048, file: 1024, path: 1024, fileId: 256, faceId: 64,
  stickerId: 64, emojiId: 64, packageId: 64, key: 256, id: 128,
});

const MEDIA_SCALAR_CAPS = Object.freeze([['origin', 32], ['mime', 64], ['name', 200], ['subType', 32]]);

const MEDIA_NUMBERS = Object.freeze(['bytes', 'width', 'height', 'durationMs', 'expiresAt']);

/**
 * 校验一条 MediaRef（形状见 `src/media/types.mjs`）。
 *
 * 只校验形状与上限，不校验 `kind` 的取值：`kind` 是开放词表，适配器报上来的新模态
 * 必须能原样进存储，否则「新增一种媒体」就得改核心。
 *
 * 单项形状不对只跳过这一项，不把整条消息判成畸形：入站是事实记录，一条消息里有
 * 一张图的名字看不懂，不该让这句话消失（与「陌生段降成占位文本」同一条理由）。
 * 只有 `media` 整体不是数组时才记错 —— 那是适配器写错了形状，不是不认识的值。
 */
function mediaOf(value, errors) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    fail(errors, 'message.media 必须是数组');
    return [];
  }
  const out = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const kind = text(item.kind, 32).toLowerCase();
    if (!kind) continue;
    const entry = { kind, ref: {} };
    const rawRef = item.ref && typeof item.ref === 'object' && !Array.isArray(item.ref) ? item.ref : {};
    for (const [key, max] of Object.entries(MEDIA_REF_CAPS)) {
      const v = text(rawRef[key], max);
      if (v) entry.ref[key] = v;
    }
    for (const [key, max] of MEDIA_SCALAR_CAPS) {
      const v = text(item[key], max);
      if (v) entry[key] = v;
    }
    const summary = summaryText(item.summary);
    if (summary) entry.summary = summary;
    for (const key of MEDIA_NUMBERS) {
      const n = Number(item[key]);
      if (Number.isFinite(n) && n > 0) entry[key] = Math.round(n);
    }
    out.push(entry);
  }
  return out;
}

/** `{ id, name }` 形状的人（sender / actor）：id 必填，name 截断。 */
function personOf(value, label, errors) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) {
    fail(errors, `${label} 必须是对象`);
    return null;
  }
  const id = value.id === null || value.id === undefined ? '' : String(value.id).trim();
  if (!ID_TEXT_RE.test(id)) {
    fail(errors, `${label}.id 不合法：${id || '(空)'}`);
    return null;
  }
  return { id, name: text(value.name, 64) };
}

/** 可选的单值 id（`notice.target.id` / `notice.ref.messageId` / `message.seq`）。 */
function optionalId(value, label, errors) {
  if (value === undefined || value === null) return null;
  const id = String(value).trim();
  if (!ID_TEXT_RE.test(id)) {
    fail(errors, `${label} 不合法：${id || '(空)'}`);
    return null;
  }
  return id;
}

/**
 * 校验并补全一条统一事件。
 *
 * @param {unknown} raw 插件 transport 产出的事件
 * @param {{platform: string, account?: string}} origin 内核认定的来源（必填）
 * @returns {{ok: boolean, errors: string[], event: object|null}}
 */
export function validateUnifiedEvent(raw, origin = {}) {
  const errors = [];
  const platform = text(origin.platform, 64).toLowerCase();
  const account = text(origin.account, 64).toLowerCase();
  // 来源必须由内核给：插件自己声明 platform 等于「谁都能声称自己是 qq」。
  if (!platform) {
    return { ok: false, errors: ['内核未提供 platform，拒绝接收事件'], event: null };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['事件必须是对象'], event: null };
  }

  const kind = text(raw.kind, 16).toLowerCase();
  if (!EVENT_KINDS.includes(kind)) {
    fail(errors, `未知事件类型：${kind || '(空)'}`);
  }

  const type = text(raw.type, 64).toLowerCase();
  if (!type) fail(errors, 'type 不能为空');
  else if (!TYPE_RE.test(type)) fail(errors, `type 格式不合法：${type}`);
  else if (kind && !type.startsWith(`${kind}.`)) fail(errors, `type 必须以 ${kind}. 开头：${type}`);

  const conversationRaw = raw.conversation;
  let conversation = null;
  if (conversationRaw === undefined || conversationRaw === null) {
    // 平台请求不一定是「某个会话里发生的事」：好友申请来自一个还不存在的会话。
    if (kind !== 'request') fail(errors, 'conversation 必须是 { type, id }');
  } else if (typeof conversationRaw !== 'object' || Array.isArray(conversationRaw)) {
    fail(errors, 'conversation 必须是 { type, id }');
  } else {
    const convType = text(conversationRaw.type, 32).toLowerCase();
    const convId = conversationRaw.id === null || conversationRaw.id === undefined ? '' : String(conversationRaw.id).trim();
    if (!CONVERSATION_TYPE_RE.test(convType)) fail(errors, `conversation.type 不合法：${convType || '(空)'}`);
    else if (!ID_TEXT_RE.test(convId)) fail(errors, `conversation.id 不合法：${convId || '(空)'}`);
    else conversation = { type: convType, id: convId };
  }

  // sender 是消息的发送者；actor 是通知的当事人/操作者。同一件事在两个 kind 里
  // 各有自己的名字，读代码时不必猜「这条事件的 sender 到底是谁」。
  // sender / self 是「谁在说话」与「我是谁」：前者要群名片与角色，后者只要 id。
  // self 没有它时内核回答不了「这条是不是在对我说话」（@ 与引用自己都要比它）。
  const sender = senderOf(raw.sender, errors);
  const self = personOf(raw.self, 'self', errors);
  const actor = personOf(raw.actor, 'actor', errors);

  let message = null;
  if (kind === 'message') {
    const messageRaw = raw.message;
    if (!messageRaw || typeof messageRaw !== 'object' || Array.isArray(messageRaw)) {
      fail(errors, '消息事件必须带 message');
    } else {
      let segments;
      try {
        segments = normalizeSegments(messageRaw.segments ?? []);
      } catch (error) {
        fail(errors, `message.segments 不合法：${error?.message ?? error}`);
      }
      if (segments) {
        const messageId = messageRaw.id === null || messageRaw.id === undefined ? '' : String(messageRaw.id).trim();
        const seq = optionalId(messageRaw.seq, 'message.seq', errors);
        // text 由内核从段里推导，插件写的不采用：两处不一致时，日志与记忆用的是段。
        message = {
          ...(ID_TEXT_RE.test(messageId) ? { id: messageId } : {}),
          ...(seq ? { seq } : {}),
          segments,
          text: segmentsToText(segments),
          media: mediaOf(messageRaw.media, errors),
        };
      }
    }
  }

  let notice = null;
  if (kind === 'notice') {
    const noticeRaw = raw.notice;
    if (!noticeRaw || typeof noticeRaw !== 'object' || Array.isArray(noticeRaw)) {
      fail(errors, '通知事件必须带 notice');
    } else {
      const noticeType = text(noticeRaw.type, 32).toLowerCase();
      if (!NOTICE_TYPES.includes(noticeType)) {
        fail(errors, `未知通知类型：${noticeType || '(空)'}`);
      } else if (type && type !== `notice.${noticeType}`) {
        // type 与 notice.type 是同一件事的两种写法，对不上说明适配器自己没想清楚。
        fail(errors, `type 必须等于 notice.${noticeType}：${type}`);
      } else {
        const targetId = optionalId(noticeRaw.target?.id, 'notice.target.id', errors);
        const refMessageId = optionalId(noticeRaw.ref?.messageId, 'notice.ref.messageId', errors);
        notice = {
          type: noticeType,
          ...(targetId ? { target: { id: targetId } } : {}),
          ...(refMessageId ? { ref: { messageId: refMessageId } } : {}),
          // detail 是归一后的细节包（子类型、操作者附加信息）。内核不解释里面
          // 的具体键，只保证它是对象 —— 解释权在各自的业务动作里。
          detail: noticeRaw.detail && typeof noticeRaw.detail === 'object' && !Array.isArray(noticeRaw.detail)
            ? { ...noticeRaw.detail }
            : {},
        };
      }
    }
    if ((raw.actor === undefined || raw.actor === null) && NOTICE_NEEDS_ACTOR.includes(notice?.type ?? text(raw.notice?.type, 32).toLowerCase())) {
      fail(errors, `${notice?.type ?? '该通知'} 必须带 actor（谁做的）`);
    }
  }

  let request = null;
  if (kind === 'request') {
    const requestRaw = raw.request && typeof raw.request === 'object' && !Array.isArray(raw.request) ? raw.request : null;
    if (!REQUEST_TYPES.includes(type)) {
      fail(errors, `未知请求类型：${type || '(空)'}`);
    } else if (!requestRaw) {
      fail(errors, '请求事件必须带 request');
    } else {
      // flag 是平台回执用的凭据（OneBot 的 flag）；没有它就没法把决定交回平台。
      const flag = text(requestRaw.flag, 256);
      if (!flag) fail(errors, 'request.flag 不能为空（平台要靠它回执决定）');
      else {
        request = {
          type: type.slice('request.'.length),
          flag,
          ...(text(requestRaw.subType, 32) ? { subType: text(requestRaw.subType, 32) } : {}),
          ...(text(requestRaw.comment, 200) ? { comment: text(requestRaw.comment, 200) } : {}),
          ...(text(requestRaw.groupName, 100) ? { groupName: text(requestRaw.groupName, 100) } : {}),
        };
      }
    }
  }

  const ext = raw.ext && typeof raw.ext === 'object' && !Array.isArray(raw.ext) ? raw.ext : {};

  if (errors.length) return { ok: false, errors, event: null };

  // 平台给了发生时间就用它，否则取内核时钟。下游要区分这两种来源：
  // 「平台说这条发生在 X」和「我们在 X 才看到它」对补收、去重、排序是不同的意思。
  const platformTime = Number(raw.time);
  const hasPlatformTime = Number.isFinite(platformTime) && platformTime > 0;

  return {
    ok: true,
    errors: [],
    event: {
      v: 1,
      id: text(raw.id, 64) || nextEventId(),
      time: hasPlatformTime ? platformTime : Date.now(),
      timeSource: hasPlatformTime ? 'platform' : 'host',
      // 来源一律取内核的判定：插件写的 platform/account 到这里已被丢弃。
      platform,
      account,
      kind,
      type,
      conversation,
      sender,
      self,
      actor,
      message,
      notice,
      request,
      ext,
    },
  };
}
