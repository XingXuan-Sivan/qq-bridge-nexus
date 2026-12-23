/** 调度只管唤醒。发言按会话范围和回复依据单独判断。 */
import { parseAccessEntry, resolveAccess } from './access.mjs';

/** 直接依据：只有这几种入站算「有人直接找它」 */
export const DIRECT_KINDS = Object.freeze(['private', 'at', 'quote', 'keyword']);

/** 原路返回命令结果的最长等待。 */
export const COMMAND_REPLY_TTL_MS = 20 * 60_000;
/** 「有人找过」的依据有效期：太久以前的入站不再作为开口理由 */
export const BASIS_TTL_MS = 30 * 60_000;

export const DENY_CODES = Object.freeze({
  behavior: 'denied_behavior',
  silent: 'denied_silent',
  both: 'denied_both',
  initiative: 'denied_initiative',
  directed: 'denied_directed',
  invalid: 'denied_invalid_key',
});

let generation = 0;
/** owner 私聊：范围层永久豁免（运维通道） */
let ownerKey = null;

/** 规范 key；非法返回 null */
function canonical(raw) {
  return parseAccessEntry(raw);
}

/**
 * 入站消息的直接依据：私聊 / @ / 引用自己 / 关键词命中。
 * 在入站时标一次，之后判定只读标注，不再重新解释消息内容。
 */
export function classifyDirect({ shape, atSelf, quoteTargetIsSelf, plainContent, triggers } = {}) {
  if (shape === 'direct') return 'private';
  if (atSelf === true) return 'at';
  if (quoteTargetIsSelf === true) return 'quote';
  const keyword = matchKeywordTrigger(triggers, plainContent);
  if (keyword) return 'keyword';
  return null;
}

/**
 * 关键词命中：纯英文数字且长度 ≤4 时用词边界（避免 `ds` 命中 `friends`），
 * 含非 ASCII 的按子串（中文没有词边界）。
 */
export function matchKeywordTrigger(triggers, plainContent) {
  const list = Array.isArray(triggers?.keywords) ? triggers.keywords : [];
  if (list.length === 0) return null;
  const text = String(plainContent ?? '').toLowerCase();
  if (!text) return null;
  for (const raw of list) {
    const word = String(raw ?? '').trim().toLowerCase();
    if (!word) continue;
    if (/^[a-z0-9]+$/.test(word) && word.length <= 4) {
      const re = new RegExp(`\\b${word}\\b`);
      if (re.test(text)) return word;
      continue;
    }
    if (text.includes(word)) return word;
  }
  return null;
}

/**
 * 未回应区间里最早一条带直接标注的入站消息。
 * @returns {null | {seq: number, kind: string}}
 */
export function pendingDirectedBasis(st, readThrough = 0, now = Date.now(), basisTtl = BASIS_TTL_MS) {
  const unread = Array.isArray(st?.unread) ? st.unread : [];
  let best = null;
  for (const item of unread) {
    const seqNo = Number(item?.seq);
    if (!Number.isFinite(seqNo) || seqNo <= Number(readThrough ?? 0)) continue;
    const kind = item?.direct;
    if (!kind || !DIRECT_KINDS.includes(kind)) continue;
    const at = Number(item?.at ?? item?.receivedAt ?? item?.ts ?? 0);
    if (at > 0 && now - at > basisTtl) continue;
    if (!best || seqNo < best.seq) best = { seq: seqNo, kind };
  }
  return best;
}

/** 设置 owner 私聊（范围层豁免对象）；传 null 清除 */
export function setOwnerKey(raw) {
  ownerKey = raw ? canonical(raw) : null;
  return ownerKey;
}

/** 是不是 owner 私聊（范围层豁免的那个会话） */
export function isOwnerKey(key) {
  const session = canonical(key);
  return Boolean(session && ownerKey && session === ownerKey);
}

/** 范围：这个会话归不归桥接管（只读被动名单；owner 私聊恒真） */
export function canEverRun(key, snapshot) {
  const session = canonical(key);
  if (!session) return false;
  if (ownerKey && session === ownerKey) return true;
  return resolveAccess('passive', session, snapshot) === 'allow';
}

/** 主动名单：产出方粗筛「值不值得排下一次」，不做授权判断 */
export function canStartUnprompted(key, snapshot) {
  const session = canonical(key);
  if (!session) return false;
  return resolveAccess('proactive', session, snapshot) === 'allow';
}

export function allowsInitiative(key, snapshot) {
  const session = canonical(key);
  return !!session && resolveAccess('passive', session, snapshot) === 'allow' && canStartUnprompted(session, snapshot);
}

/** 只允许基于真实入站补充回复。超出近期范围必须指明仍保留的原始指向。 */
export function speakingAccess({key, snapshot, st, replyTo, now = Date.now()} = {}) {
  if (!canEverRun(key, snapshot)) return {ok:false, code:DENY_CODES.both};
  if (canStartUnprompted(key, snapshot)) return {ok:true, axis:'active'};
  // 由桥接实际受理的定时唤醒、控制台指令、管理员转达也属于明确请求。
  const sinceRequest = now - Number(st?.operatorRequestAt);
  if (sinceRequest >= 0 && sinceRequest <= BASIS_TTL_MS) return {ok:true, axis:'requested'};
  const requested = replyTo != null && String(replyTo) !== '';
  for (const row of [...(st?.recentMessages ?? []), ...(st?.unread ?? [])].reverse()) {
    if (row.isSelf || !DIRECT_KINDS.includes(row.direct)) continue;
    const at = Number(row.time ?? row.at ?? row.receivedAt ?? row.ts);
    const quoted = requested && row.messageId != null && String(row.messageId) === String(replyTo);
    if (quoted || (at > 0 && now >= at && now - at <= BASIS_TTL_MS)) {
      return {ok:true, axis:'directed', basis:{seq:row.seq,kind:row.direct}};
    }
  }
  return {ok:false,code:DENY_CODES.directed};
}

/** 唤醒判断没有副作用。主动机会不能借用历史指向。 */
export function openTurn({
  key,
  st = null,
  snapshot = null,
  readThrough = 0,
  operator = false,
  unprompted = false,
  silent = false,
  blocked = false,
  now = Date.now(),
  basisTtl = BASIS_TTL_MS,
} = {}) {
  const session = canonical(key);
  if (!session) return { ok: false, code: DENY_CODES.invalid };
  if (blocked === true) return { ok: false, code: DENY_CODES.behavior };
  if (silent === true) return { ok: false, code: DENY_CODES.silent };
  if (operator === true && !unprompted) return { ok:true, axis:'operator' };
  const passive = resolveAccess('passive', session, snapshot) === 'allow';
  const proactive = resolveAccess('proactive', session, snapshot) === 'allow';
  // 无来信的机会不能借用遗留的未读指向，且被动关闭时也不接管会话。
  if (unprompted && (!passive || !proactive)) return { ok: false, code: DENY_CODES.initiative };
  if (!passive && !proactive) return { ok: false, code: DENY_CODES.both };
  if (proactive) return { ok: true, axis: 'active' };
  const basis = pendingDirectedBasis(st, readThrough, now, basisTtl);
  if (basis) return { ok: true, axis: 'directed', basis };
  return { ok: false, code: DENY_CODES.directed };
}

export function accessGeneration() { return generation; }

export function commandReceiptGuard(key, authorized, now = Date.now()) {
  const destination = canonical(key);
  const epoch = generation;
  return (target, at = Date.now()) => {
    if (!destination || canonical(target) !== destination || epoch !== generation ||
        at > now + COMMAND_REPLY_TTL_MS || !authorized()) {
      throw new Error('命令回执已取消：目标、权限或会话准入已变化');
    }
  };
}

/** 权限收紧后即使又放开，旧的排队请求也不可复活。 */
export function bumpGeneration() { return ++generation; }

export function resetAdmission() {
  generation = 0;
  ownerKey = null;
}
