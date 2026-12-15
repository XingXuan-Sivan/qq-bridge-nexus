/**
 * 发言许可（admission）：一次唤醒要不要开回合、这一轮能不能发出去。
 *
 * 这里只看两类事实：
 *   1. 会话本身的状态（范围名单、主动名单、手动静默、AI 会话的行为限制）；
 *   2. 有没有「有人直接找过它、还没回应」的入站消息。
 *
 * 唤醒原因（`reason`）不参与判定：原因描述的是「谁触发了这次思考」，不是「该不该冒泡」。
 * 把原因当准入依据，结果是每加一条新的唤醒路径就要重新登记一次，漏一次就复发。
 *
 * 许可只活在内存里：一轮一个，回合结束且该会话的出站队列排空后作废（分条投递在后台跑）；
 * 投递未开始就失败则立即作废；名单一改就整批作废。
 */
import { parseAccessEntry, resolveAccess } from './access.mjs';

/** 直接依据：只有这几种入站算「有人直接找它」 */
export const DIRECT_KINDS = Object.freeze(['private', 'at', 'quote', 'keyword']);

/** 尚未被执行体受理的临时许可有效期 */
export const GRANT_TTL_MS = 20 * 60_000;
/** 「有人找过」的依据有效期：太久以前的入站不再作为开口理由 */
export const BASIS_TTL_MS = 30 * 60_000;

export const DENY_CODES = Object.freeze({
  behavior: 'denied_behavior',
  silent: 'denied_silent',
  both: 'denied_both',
  initiative: 'denied_initiative',
  directed: 'denied_directed',
  invalid: 'denied_invalid_key',
  noGrant: 'no_grant',
  expired: 'expired',
  superseded: 'superseded',
  target: 'denied_target',
});

/** 会话 key → 当前这一轮的许可 */
const grants = new Map();
let generation = 0;
let seq = 0;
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

function issue(session, axis, basis, now, ttl) {
  const grant = {
    id: (seq += 1),
    key: session,
    axis,
    basis: basis ?? null,
    issuedAt: now,
    ttl,
    generation,
    turnOpen: false,
  };
  grants.set(session, grant);
  return grant;
}

/**
 * 开一轮：唯一签发点。
 *
 * 判定顺序不可调换（先命中先返回）：AI 会话限制 → 手动静默 → 操作者通道 →
 * 两轴皆拒 → 主动名单 → 有人直接找过 → 拒绝（回合不启动）。
 */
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
  ttl = GRANT_TTL_MS,
  basisTtl = BASIS_TTL_MS,
} = {}) {
  const session = canonical(key);
  if (!session) return { ok: false, code: DENY_CODES.invalid };
  if (blocked === true) return { ok: false, code: DENY_CODES.behavior };
  if (silent === true) return { ok: false, code: DENY_CODES.silent };
  if (operator === true && !unprompted) {
    const activeGrant = grants.get(session);
    if (activeGrant && activeGrant.generation === generation && (activeGrant.turnOpen || now <= activeGrant.issuedAt + activeGrant.ttl)) {
      return { ok: true, grant: activeGrant, reused: true };
    }
    return { ok: true, grant: issue(session, 'operator', null, now, ttl) };
  }
  const passive = resolveAccess('passive', session, snapshot) === 'allow';
  const proactive = resolveAccess('proactive', session, snapshot) === 'allow';
  // 无来信的机会不能借用遗留的未读指向，且被动关闭时也不接管会话。
  if (unprompted && (!passive || !proactive)) return { ok: false, code: DENY_CODES.initiative };
  if (!passive && !proactive) return { ok: false, code: DENY_CODES.both };
  if (proactive) return { ok: true, grant: issue(session, 'active', null, now, ttl) };
  const basis = pendingDirectedBasis(st, readThrough, now, basisTtl);
  if (basis) return { ok: true, grant: issue(session, 'directed', basis, now, ttl) };
  return { ok: false, code: DENY_CODES.directed };
}

/** 标记这一轮正在进行：许可随回合收尾、换代或会话重置失效 */
export function markTurnOpen(key, grantId) {
  const session = canonical(key);
  const activeGrant = session ? grants.get(session) : null;
  if (!activeGrant) return false;
  if (grantId != null && activeGrant.id !== grantId) return false;
  activeGrant.turnOpen = true;
  return true;
}

/** 出站校验：唯一校验点 */
export function checkSend(grant, target, now = Date.now()) {
  if (!grant) return { ok: false, code: DENY_CODES.noGrant };
  const destination = target === undefined || target === null || target === '' ? null : canonical(target);
  if (target !== undefined && target !== null && target !== '' && !destination) {
    return { ok: false, code: DENY_CODES.invalid };
  }
  if (grant.generation !== generation) return { ok: false, code: DENY_CODES.superseded };
  const activeGrant = grants.get(grant.key);
  if (!activeGrant || activeGrant.id !== grant.id) return { ok: false, code: DENY_CODES.superseded };
  if (!grant.turnOpen && now > grant.issuedAt + grant.ttl) {
    return { ok: false, code: DENY_CODES.expired };
  }
  if (destination && destination !== grant.key) return { ok: false, code: DENY_CODES.target };
  return { ok: true, grant };
}

// 仅允许将已处理命令的结果原路返回，不能借用、签发或替换模型回合的许可。
// 保留准入代际、有效期及调用方提供的实时权限检查，凭据只存在于本次回执闭包。
export function commandReceiptGuard(key, authorized, now = Date.now()) {
  const destination = canonical(key);
  const epoch = generation;
  return (target, at = Date.now()) => {
    if (!destination || canonical(target) !== destination || epoch !== generation ||
        at > now + GRANT_TTL_MS || !authorized()) {
      throw new Error('命令回执已取消：目标、权限或会话准入已变化');
    }
  };
}

/** 当前这一轮的许可（没有返回 null） */
export function currentGrant(key) {
  const session = canonical(key);
  return session ? grants.get(session) ?? null : null;
}

/** 作废一轮的许可；`grantId` 给了就只作废那一张 */
export function releaseTurn(key, grantId) {
  const session = canonical(key) ?? (typeof key === 'string' ? key : null);
  if (!session) return false;
  const activeGrant = grants.get(session);
  if (!activeGrant) return false;
  if (grantId != null && activeGrant.id !== grantId) return false;
  grants.delete(session);
  return true;
}

/** 名单变了：作废全部在途许可（本轮剩下的出站一律拒绝，不中途换判据） */
export function bumpGeneration() {
  generation += 1;
  grants.clear();
  return generation;
}

/** 日志用的一句话 */
export function describeGrant(grant) {
  if (!grant) return 'grant=none';
  const basis = grant.basis ? `${grant.basis.kind}@${grant.basis.seq}` : 'any';
  return `axis=${grant.axis} basis=${basis} gen=${grant.generation}${grant.turnOpen ? ' open' : ''}`;
}

/** 测试用：清空内存状态 */
export function resetAdmission() {
  grants.clear();
  generation = 0;
  seq = 0;
  ownerKey = null;
}
