// QQ 的动作实现：内核的 12 个中立动作在这里落到 OneBot / NapCat 的调用上。
//
// 这一层存在的理由和 onebot.mjs 一样：`group_poke`、`get_group_msg_history`、
// `fetch_custom_face_detail` 是 QQ 后端的词，换平台时它们不该跟着内核走。
// 内核只调 callPrimitive(name, params)，本文件负责「这个名字对应哪个动作、参数怎么摆、
// 回执怎么判定成功」。回执的成功判据也在这里：`status === 'ok' && retcode === 0`
// 是 OneBot 的约定，内核不该知道。
//
// 声明的动作 = 本文件确实实现了的动作。没声明的由内核按 PRIMITIVES 表降级或抛
// capability_unsupported —— 声明了却做不到，比不声明更糟。

import { validateUnifiedEvent } from '../../event.mjs';
import { backendInspectionOf, oneBotClient, rememberBackendInspection } from './connection.mjs';
import { idText, oneBotToUnified } from './inbound.mjs';
import { oneBotBackend } from './transport.mjs';
import {
  findFavByMd5,
  isNapCatVersionInfo,
  looksLikePathOnlyError,
  napcatAddOk,
  stickerTempBase,
  writeTempSticker,
} from './sticker-collect.js';

/** 本平台敢接的动作（顺序即控制台展示顺序）。 */
export const primitives = Object.freeze([
  'message.send',
  'poke.send',
  'message.get',
  'history.get',
  'forward.get',
  'member.list',
  'member.get',
  'sticker.list',
  'sticker.save',
]);

function client() {
  const c = oneBotClient();
  if (!c) throw new Error('QQ 动作不可用：桥接还没有把 WS 客户端交给适配器（configureUserPlatformInbound）');
  return c;
}

// 本文件只服务 QQ 这一个平台：来源在这里写死（与 index.mjs 的 `id` 是同一个值）。
const PLATFORM = 'qq';
// 只为已探明的 SnowLuma 连接记录预热状态。覆盖桥接层同一轮的分钟级重试。
const friendWarmups = new WeakMap();
const FRIEND_WARMUP_COOLDOWN_MS = 5 * 60_000;

/**
 * 动作交回的消息也必须是完整统一事件。
 *
 * 入站那条路的校验在管线里（src/user-side/inbound.mjs）；动作的返回值不经过管线，
 * 所以在这里调用同一道校验器：正文由段拼出、媒体按闭集压平，与实时入站同形。
 * 校验器（src/user-side/event.mjs）是统一事件的唯一定义，这里只调用它，不另写一套。
 */
function adoptMessage(raw) {
  const checked = validateUnifiedEvent(oneBotToUnified(raw), { platform: PLATFORM });
  return checked.ok ? { event: checked.event, reason: '' } : { event: null, reason: checked.errors.join('；') };
}

/** OneBot 的 group_id / user_id 是数字；非数字 id 原样传（老网关偶有非数字账号）。 */
function oneBotId(value) {
  const raw = String(value ?? '').trim();
  const n = Number(raw);
  return /^\d+$/.test(raw) && Number.isSafeInteger(n) ? n : raw;
}

/** 防止底层网关把文本里的 `[CQ:` 当作 CQ 码解析：换一个全角冒号。 */
function escapeCqText(value) {
  return String(value ?? '').replace(/\[CQ:/gi, '[CQ：');
}

/** OneBot 回执是否成功。 */
function okOf(res) {
  return Boolean(res) && res.status === 'ok' && Number(res.retcode) === 0;
}

function failOf(res, action) {
  return new Error(`${action} 失败：${res?.wording || res?.message || res?.retcode || '无回执'}`);
}

/**
 * 后端身份探测（连接建立时调用一次）。
 *
 * 这是「日志里怎么称呼后端」与「收藏表情走哪条路」的共同前提：两者都要问
 * get_version_info，而问法只对 OneBot 成立。探测结果记在连接持有处（换连接即失效），
 * 桥接只拿到 { name, version } 用于显示。
 */
export async function probeBackend() {
  const c = oneBotClient();
  if (!c || typeof c.request !== 'function') return null;
  const res = await c.request('get_version_info', {});
  if (okOf(res) && res.data?.app_name === 'SnowLuma') {
    if (!friendWarmups.has(c)) friendWarmups.set(c, new Map());
  } else friendWarmups.delete(c);
  if (!okOf(res) || !res.data) return null;
  rememberBackendInspection({ napCat: isNapCatVersionInfo(res.data) });
  return { name: String(res.data.app_name ?? '').trim() || null, version: String(res.data.app_version ?? '').trim() || null };
}

/** 还没探过就补一次：收藏表情的两条路不能靠配置猜。 */
async function isNapCat() {
  if (!backendInspectionOf()) {
    try { await probeBackend(); } catch { /* 探测失败按非 NapCat 处理 */ }
  }
  return backendInspectionOf()?.napCat === true;
}

// ── 各动作的实现 ────────────────────────────────────────────────────────────

async function sendText({ conversation, text }) {
  const body = escapeCqText(text).trim();
  if (!body) throw new Error('要发送的文本为空');
  const target = oneBotId(conversation.id);
  const res = conversation.type === 'private'
    ? await client().sendPrivateMessage(target, body)
    : await client().sendGroupMessage(target, body);
  const id = res?.message_id ?? res?.messageId ?? null;
  return { messageId: id === null || id === undefined ? null : String(id), raw: res ?? null };
}

async function sendPoke({ conversation, targetId }) {
  if (conversation.type === 'group') {
    await client().raw('group_poke', { group_id: oneBotId(conversation.id), user_id: oneBotId(targetId) });
  } else {
    // 私聊拍一拍：send_poke 自动路由到当前私聊对象。
    await client().raw('send_poke', { user_id: oneBotId(conversation.id) });
  }
  return { targetId: targetId == null ? null : String(targetId) };
}

// 只拆历史接口的 OneBot 字符串消息。先认未转义的段，再对文字反转义一次，
// 否则用户手打的 &#91;CQ:at,...&#93; 也会变成指向。绝不扫描数组内的文字或 raw_message。
function historySegments(message) {
  if (typeof message !== 'string') return message;
  const segments = [];
  const appendText = value => {
    const text = value.replaceAll('&#91;', '[').replaceAll('&#93;', ']').replaceAll('&amp;', '&');
    if (text) segments.push({ type: 'text', data: { text } });
  };
  let offset = 0;
  for (const match of message.matchAll(/\[CQ:(at|reply),([^\[\]\r\n]{1,512})\]/g)) {
    const [, type, params] = match;
    const fields = new Map();
    const valid = params.split(',').every(pair => {
      const at = pair.indexOf('=');
      const name = pair.slice(0, at);
      if (at <= 0 || !/^\w+$/.test(name) || fields.has(name)) return false;
      fields.set(name, pair.slice(at + 1));
      return true;
    });
    const key = type === 'at' ? 'qq' : 'id';
    const id = fields.get(key) ?? '';
    if (!valid || !(type === 'at' ? /^(all|[1-9]\d*)$/ : /^-?[1-9]\d*$/).test(id)) continue;
    appendText(message.slice(offset, match.index));
    segments.push({ type, data: { [key]: id } });
    offset = match.index + match[0].length;
  }
  appendText(message.slice(offset));
  return segments;
}

// 历史页有请求地址，可补缺项，但不能覆盖冲突的归属。按 id 取消息没有这层保证，
// 机器人自己的私聊必须能从回执确定收件人，不能把机器人 id 当成任意私聊的对端。
function addressedMessage(item, selfId, conversation = null) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const account = idText(selfId);
  const self = idText(item.self_id) || account;
  const group = idText(item.group_id);
  const type = String(item.message_type ?? '').trim().toLowerCase() || conversation?.type || (group ? 'group' : 'private');
  const expected = idText(conversation?.id);
  const user = idText(item.user_id);
  const sent = item.post_type === 'message_sent';
  const sender = idText(item.sender?.user_id) || (sent && self ? self : user);
  const target = idText(item.target_id);
  if (account && self !== account) return null;
  if (conversation && (type !== conversation.type || !expected)) return null;
  if (sent && self && sender !== self) return null;
  if (!sender && (account || type === 'private')) return null;
  const row = { ...item, message_type: type, self_id: self, user_id: sender };
  if (sender) row.sender = { ...item.sender, user_id: sender };
  if (type === 'group') {
    if (group && expected && group !== expected) return null;
    if (user && user !== sender) return null;
    row.group_id = group || expected;
  } else if (type === 'private' && !group) {
    if (sent || (self && sender === self)) {
      const peer = user !== sender ? user : '';
      if (target && peer && target !== peer) return null;
      row.user_id = target || peer || expected;
      if (!row.user_id || row.user_id === self) return null;
    } else {
      if (user && user !== sender) return null;
      if (target && self && target !== self) return null;
      row.user_id = sender;
    }
    if (expected && row.user_id !== expected) return null;
  } else return null;
  return row;
}

// SnowLuma 刷新好友列表时会更新内部 UIN → UID 映射。并发补收共享一次预热，
// 不保存名单，也不把名单当历史。无论预热成败，都由桥接层保留时间窗口并重试原请求。
async function warmFriendMapping(c, account) {
  const accounts = friendWarmups.get(c);
  if (!accounts || c !== oneBotClient()) return;
  const now = Date.now();
  for (const [id, state] of accounts) if (state.until <= now) accounts.delete(id);
  if (accounts.has(account)) return accounts.get(account).pending;
  const state = { until: Infinity };
  accounts.set(account, state);
  state.pending = (async () => {
    try { await c.request('get_friend_list', {}, { timeoutMs: 5000 }); }
    catch { /* 连接可能已关闭，保留原历史查询错误。 */ }
    finally { state.until = Date.now() + FRIEND_WARMUP_COOLDOWN_MS; }
  })();
  return state.pending;
}

async function getHistory({ conversation, count, selfId }) {
  const max = Math.min(500, Math.max(1, Number(count) || 100));
  const action = conversation.type === 'private' ? 'get_friend_msg_history' : 'get_group_msg_history';
  const params = conversation.type === 'private'
    ? { user_id: oneBotId(conversation.id), count: max }
    : { group_id: oneBotId(conversation.id), count: max };
  const c = client();
  const account = idText(selfId);
  const res = await c.request(action, params);
  if (!okOf(res)) {
    const error = failOf(res, action);
    if (conversation.type === 'private' && /^[1-9]\d*$/.test(account) && Number.isSafeInteger(Number(account))
        && Number.isSafeInteger(params.user_id) && params.user_id > 0 && String(params.user_id) !== account
        && res?.status === 'failed' && res.wording === `failed to resolve UID for UIN ${params.user_id}`) {
      await warmFriendMapping(c, account);
    }
    throw error;
  }
  const list = res.data?.messages;
  if (!Array.isArray(list)) throw new Error('历史消息回执缺少消息列表');
  // 历史与实时入站走同一个翻译：调用方拿到的每一条都是统一事件，不必再认 OneBot 的键名。
  // 历史条目不一定回带会话 id：按这次请求的地址补齐，否则会话字段会是空的。
  const messages = [];
  let firstError = '';
  for (const item of list) {
    // 只有补收调用才传可信账号。普通历史查询保留双方发言。
    if (account && (idText(item?.self_id) || account) === account
        && (item?.post_type === 'message_sent' || idText(item?.sender?.user_id) === account || idText(item?.user_id) === account)) continue;
    const row = addressedMessage(item, account, conversation);
    if (!row) {
      firstError ||= '无法确认消息归属';
      continue;
    }
    const { event, reason } = adoptMessage({
      ...row, message_id: idText(row.message_id), message: historySegments(row.message),
    });
    if (event) messages.push(event);
    else if (!firstError) firstError = reason;
  }
  // 一条坏记录只跳过它自己；整页都坏说明后端形状变了，说出来比静默返回空更有用。
  if (!messages.length && firstError) throw new Error(`历史消息里没有一条能构成统一事件：${firstError}`);
  return { messages };
}

async function getMessage({ messageId, timeoutMs, selfId }) {
  const id = String(messageId ?? '').trim();
  if (!id) throw new Error('message.get 需要 messageId');
  const opts = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? { timeoutMs: Number(timeoutMs) } : undefined;
  const res = await client().request('get_msg', { message_id: oneBotId(id) }, opts);
  if (!okOf(res)) throw failOf(res, 'get_msg');
  const data = res.data;
  const row = addressedMessage(data, selfId);
  if (!row || (row.message_id != null && String(row.message_id) !== id)) return { event: null };
  const { event, reason } = adoptMessage(row);
  if (!event) throw new Error(`get_msg 返回的消息不是合法的统一事件：${reason}`);
  return { event };
}

async function getForward({ id, timeoutMs }) {
  const res = await client().raw('get_forward_msg', { id: String(id ?? '') }, { timeoutMs });
  return { raw: res ?? null };
}

/** OneBot 成员对象 → 中立成员（id / 群名片 / 昵称）。 */
function memberOf(raw) {
  return {
    id: String(raw?.user_id ?? ''),
    card: String(raw?.card ?? ''),
    nickname: String(raw?.nickname ?? ''),
  };
}

async function listMembers({ conversation }) {
  const res = await client().getGroupMemberList(oneBotId(conversation.id), { noCache: true });
  const list = Array.isArray(res) ? res : (Array.isArray(res?.data) ? res.data : []);
  return { members: list.map(memberOf).filter((m) => m.id) };
}

async function getMember({ conversation, userId }) {
  const c = client();
  if (typeof c.getGroupMemberInfo !== 'function') return { member: null };
  const res = await c.getGroupMemberInfo(oneBotId(conversation.id), oneBotId(userId), { noCache: true });
  const member = memberOf(res);
  // SnowLuma 找不到成员时返回 ok + 空字段（不是错误），空串按「没有这个名字」处理。
  return { member: member.id ? member : { id: String(userId ?? ''), card: '', nickname: '' } };
}

/** 收藏表情的原始条目 → 中立条目。字段名是 QQ 的，只在这一层出现。 */
function stickerOf(raw) {
  const id = String(raw?.emoji_id ?? raw?.resId ?? raw?.emoId ?? '').trim();
  if (!id) return null;
  return {
    id,
    resId: String(raw?.resId ?? raw?.emo_id ?? raw?.emoji_id ?? id).trim(),
    url: String(raw?.url ?? '').trim(),
    md5: String(raw?.md5 ?? '').trim(),
    desc: String(raw?.desc ?? '').trim(),
  };
}

async function listStickers({ count }) {
  const max = Math.min(500, Math.max(1, Number(count) || 100));
  const res = await client().request('fetch_custom_face_detail', { count: max });
  if (!okOf(res)) throw failOf(res, 'fetch_custom_face_detail');
  if (!Array.isArray(res.data)) throw new Error('fetch_custom_face_detail 返回 data 不是数组，已放弃同步');
  const entries = res.data.map(stickerOf).filter(Boolean);
  // complete：拿到的比要的少，说明这就是全部 —— 调用方据此决定能不能清理「已删除」的条目。
  return { entries, complete: res.data.length < max };
}

/**
 * 收藏一张表情，或改一张已有表情的备注。
 *
 * 传入 `stickerId` 时只改备注；传入 `bytes` 时收藏新表情（可选同时写备注）。
 * 两条路径在 NapCat 与 SnowLuma 上不同，差异全部收在 sticker-collect.js。
 */
async function saveSticker({ bytes, mimeType, remark, stickerId }) {
  const desc = String(remark ?? '').trim();
  const c = client();

  if (stickerId != null && stickerId !== '') {
    const id = String(stickerId);
    const res = await c.request('modify_custom_face', { emoji_id: id, desc });
    if (!okOf(res)) throw failOf(res, 'modify_custom_face');
    return { id, remark: desc };
  }

  if (!Buffer.isBuffer(bytes) || !bytes.length) throw new Error('收藏表情需要图片字节');
  const res = await c.request('add_custom_face', { file: `base64://${bytes.toString('base64')}` });
  if (okOf(res)) {
    const id = String(res.data?.emoji_id ?? '');
    if (!id) throw new Error('add_custom_face 未返回 emoji_id');
    if (desc) {
      const modRes = await c.request('modify_custom_face', { emoji_id: id, desc });
      // 收藏已经成功，备注只是附加信息：被平台拒绝时回给调用方，不把整次收藏判为失败。
      if (!okOf(modRes)) return { id, remark: '', remarkError: String(failOf(modRes, 'modify_custom_face')?.message ?? '备注没有被平台接受') };
    }
    return { id, remark: desc };
  }

  // 走到这里说明 base64 那条路不通。只有「把 base64:// 当成本地路径」这一类失败
  // 才换 NapCat 的路径重试；其它失败（禁言、额度、格式）原样抛，不要拿临时文件乱试。
  if (!looksLikePathOnlyError(res)) throw failOf(res, 'add_custom_face');
  if (!await isNapCat()) throw failOf(res, 'add_custom_face');

  const tmp = writeTempSticker(bytes, mimeType, stickerTempBase({ configured: oneBotBackend().stickerTempDir }));
  try {
    const addRes = await c.request('add_custom_face', {
      file: tmp.file,
      md5: tmp.md5,
      file_size: String(tmp.size),
      file_name: tmp.name,
      is_origin: true,
    });
    if (!napcatAddOk(addRes)) throw new Error(`add_custom_face 失败（NapCat）：${addRes?.wording || addRes?.data?.errMsg || addRes?.retcode || 'unknown'}`);
    // NapCat 的回执不含 emoji_id：按 MD5 在收藏列表里找回刚收藏的那张。
    const listRes = await c.request('fetch_custom_face_detail', { count: 100 });
    const fav = findFavByMd5(Array.isArray(listRes?.data) ? listRes.data : [], tmp.md5);
    if (!fav) throw new Error('已提交收藏，但在收藏列表里还没找到它（QQ 可能仍在处理）');
    const id = String(fav.resId || fav.emoId || '');
    if (desc) {
      const descRes = await c.request('set_custom_face_desc', { emoji_id: fav.emoId, res_id: fav.resId, md5: fav.md5, desc });
      if (!okOf(descRes)) return { id, remark: '', remarkError: String(failOf(descRes, 'set_custom_face_desc')?.message ?? '备注没有被平台接受') };
    }
    return { id, remark: desc };
  } finally {
    tmp.cleanup();
  }
}

/**
 * 动作分发。`params` 已由内核校验过会话形状，这里只管平台侧。
 *
 * @param {{name: string, params: object}} call
 */
/**
 * 回执一条平台请求（加好友 / 入群）。
 *
 * 这是「决定已生效」的最后一步：审批系统做出结论后由平台自己把结论交回去。
 * 失败必须抛出去，桥接会把条目退回待处理 —— 静默失败等于告诉审批人「已处理」
 * 而平台上什么都没变。
 */
export async function respondRequest({ type, flag, subType = '', approve, remark = '' }) {
  const c = client();
  const byGroup = type === 'group';
  const action = byGroup ? 'set_group_add_request' : 'set_friend_add_request';
  const params = byGroup
    ? { flag, sub_type: subType || 'add', approve: Boolean(approve), ...(remark ? { reason: remark } : {}) }
    : { flag, approve: Boolean(approve), ...(remark ? { remark } : {}) };
  const res = await c.request(action, params);
  if (!okOf(res)) throw failOf(res, action);
  return { ok: true, raw: res ?? null };
}

export async function primitiveHandler({ name, params = {} } = {}) {
  switch (name) {
    case 'message.send': return sendText(params);
    case 'poke.send': return sendPoke(params);
    case 'message.get': return getMessage(params);
    case 'history.get': return getHistory(params);
    case 'forward.get': return getForward(params);
    case 'member.list': return listMembers(params);
    case 'member.get': return getMember(params);
    case 'sticker.list': return listStickers(params);
    case 'sticker.save': return saveSticker(params);
    default: throw new Error(`QQ 适配器没有实现动作 ${name}`);
  }
}
