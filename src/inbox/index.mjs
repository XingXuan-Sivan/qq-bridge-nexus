// 入站事件真源（SPEC §3.1 / §4.1）。
//
// 现在只有 `state/session-runtime.json` 里的未读缓冲在记「收到过什么」，它同时承担
// 去重、投放、唤醒三件事，于是任何一件要改都得动同一个结构。这个模块把「收到过什么」
// 单独落成 append-only 的事件流：写一次就不再变，读按 seq 切片。
//
// B1 阶段只在入站路径上影子双写（与未读缓冲同源 seq），投递仍然走老路径；
// 对账脚本 `scripts/inbox-parity.mjs` 用同一份 seq 比对新旧两条路的判断。

import fs from 'node:fs';
import path from 'node:path';

/** 单会话保留条数：超过后最早的区间折叠成一条 digest（见 SPEC §3.1）。 */
export const INBOX_MAX_EVENTS = 2000;
/** 单会话保留字节数。 */
export const INBOX_MAX_BYTES = 1024 * 1024;
/** 单日文件超过这个大小就切下一份，避免一天一个巨文件。 */
export const INBOX_DAY_BYTES = 256 * 1024;
/** `listSince` 单次默认条数。 */
export const INBOX_DEFAULT_LIMIT = 50;
/** 事件种类。`edit` / `recall` 是状态变更，不单独唤醒；`notice` 是桥接写给模型看的出站失败回执。 */
export const INBOX_KINDS = ['message', 'edit', 'recall', 'reaction', 'presence', 'member', 'digest', 'notice'];
/** body 段种类（语义段，不是平台消息链）。 */
export const INBOX_SEGMENT_TYPES = ['text', 'image', 'face', 'audio', 'voice', 'video', 'file', 'sticker', 'forward', 'json', 'notice'];

const DIGEST_FILE = 'digests.jsonl';
const CURSOR_FILE = 'cursor.json';
const DAY_FILE_RE = /^events-(\d{4}-\d{2}-\d{2})(?:-(\d+))?\.jsonl$/;

function dirOfKey(rootDir, key) {
  // `qq:group:100000006` → `<root>/qq/group/100000006`：钥匙本身就是天然分片。
  const parts = String(key ?? '').split(':').filter(Boolean);
  if (!parts.length) throw new Error('inbox: key 不能为空');
  const safe = parts.map((part) => part.replace(/[^A-Za-z0-9._-]/g, '_'));
  return path.join(rootDir, ...safe);
}

function dayStamp(at) {
  const date = new Date(at);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

function readLines(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  const rows = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      rows.push(JSON.parse(trimmed));
    } catch {
      // 半行（进程被杀）直接跳过：台账可以丢最后一行，但不能读不出来。
    }
  }
  return rows;
}

function appendLine(file, row) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(row)}\n`);
}

function normalizeSegment(segment) {
  if (!segment || typeof segment !== 'object') return null;
  const type = String(segment.type ?? '');
  if (!INBOX_SEGMENT_TYPES.includes(type)) return null;
  const out = { type };
  if (typeof segment.text === 'string') out.text = segment.text;
  for (const field of ['mediaId', 'kind', 'name', 'size', 'mime', 'width', 'height', 'durationMs', 'count', 'summary']) {
    if (segment[field] !== undefined && segment[field] !== null) out[field] = segment[field];
  }
  return out;
}

/** 把调用方传进来的事件规整成固定形状：字段缺失就丢，不猜。 */
export function normalizeInboxEvent(raw, { seq, at } = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const kind = String(raw.kind ?? 'message');
  if (!INBOX_KINDS.includes(kind)) return null;
  const actorId = String(raw.actor?.id ?? '').trim();
  if (!actorId) return null;
  const body = Array.isArray(raw.body) ? raw.body.map(normalizeSegment).filter(Boolean) : [];
  const actor = { id: actorId };
  const actorName = String(raw.actor?.name ?? '').trim();
  if (actorName) actor.name = actorName;
  const event = {
    seq: Number(seq ?? raw.seq ?? 0),
    at: Number(at ?? raw.at ?? 0),
    kind,
    actor,
    body,
  };
  if (Number.isFinite(raw.replyTo) && raw.replyTo !== null) event.replyTo = Number(raw.replyTo);
  const mentions = Array.isArray(raw.mentions)
    ? [...new Set(raw.mentions.map((item) => String(item ?? '').trim()).filter(Boolean))]
    : [];
  if (mentions.length) event.mentions = mentions;
  if (raw.directed === true) event.directed = true;
  if (kind === 'digest') {
    event.fromSeq = Number(raw.fromSeq ?? 0);
    event.toSeq = Number(raw.toSeq ?? 0);
    event.count = Number(raw.count ?? 0);
    if (Array.isArray(raw.heads)) event.heads = raw.heads.filter((item) => typeof item === 'string').slice(0, 8);
  }
  return event;
}

/**
 * 入站事件流。同步实现：底下是本地 append-only 文件，异步化只会把错误推到更晚，
 * 且影子双写跑在热路径上，同步写反而更容易保证「先落库再决定」。
 */
export function createInbox({
  dir,
  now = () => Date.now(),
  maxEvents = INBOX_MAX_EVENTS,
  maxBytes = INBOX_MAX_BYTES,
  dayBytes = INBOX_DAY_BYTES,
  onError,
} = {}) {
  if (!dir) throw new Error('createInbox 需要 dir');
  const root = path.resolve(dir);
  const state = new Map();

  const warn = (error) => {
    try {
      onError?.(error);
    } catch {
      // 观测失败不能再抛。
    }
  };

  function dayFiles(keyDir) {
    let names;
    try {
      names = fs.readdirSync(keyDir);
    } catch (error) {
      if (error?.code === 'ENOENT') return [];
      throw error;
    }
    return names
      .filter((name) => DAY_FILE_RE.test(name))
      .sort()
      .map((name) => path.join(keyDir, name));
  }

  function load(key) {
    const cached = state.get(key);
    if (cached) return cached;
    const keyDir = dirOfKey(root, key);
    const entry = { key, dir: keyDir, seq: 0, count: 0, bytes: 0, days: [], digests: [], cursor: null, dirty: false };
    for (const file of dayFiles(keyDir)) {
      const rows = readLines(file);
      if (!rows.length) continue;
      let size = 0;
      try {
        size = fs.statSync(file).size;
      } catch {
        size = 0;
      }
      entry.days.push({ file, count: rows.length, bytes: size, firstSeq: rows[0].seq, lastSeq: rows.at(-1).seq });
      entry.count += rows.length;
      entry.bytes += size;
      entry.seq = Math.max(entry.seq, Number(rows.at(-1).seq) || 0);
    }
    for (const digest of readLines(path.join(keyDir, DIGEST_FILE))) {
      entry.digests.push(digest);
      entry.seq = Math.max(entry.seq, Number(digest.toSeq) || 0);
    }
    try {
      const cursor = JSON.parse(fs.readFileSync(path.join(keyDir, CURSOR_FILE), 'utf8'));
      entry.cursor = cursor && typeof cursor === 'object' ? cursor : null;
    } catch {
      entry.cursor = null;
    }
    const revocations = readLines(path.join(keyDir, 'revoked-media.jsonl'));
    entry.revoked = new Set(revocations.map(item => item.message));
    entry.revokedSeqs = new Set(revocations.map(item => item.seq).filter(Number.isSafeInteger));
    state.set(key, entry);
    return entry;
  }

  function activeDayFile(entry, at) {
    const stamp = dayStamp(at);
    const name = `events-${stamp}.jsonl`;
    const current = entry.days.at(-1);
    if (current && path.basename(current.file) === name && current.bytes < dayBytes) return current.file;
    // 同一天写满就顺延 -1、-2，排序仍按文件名（日期在前，序号补零）。
    const used = entry.days.filter((day) => path.basename(day.file).startsWith(`events-${stamp}`)).length;
    const file = path.join(entry.dir, used ? `events-${stamp}-${used}.jsonl` : name);
    entry.dirty = true;
    return file;
  }

  function foldIfNeeded(entry) {
    if (entry.count <= maxEvents && entry.bytes <= maxBytes) return;
    // 先折叠最老的文件：把它换成一条 digest，条数与字节一起降下来。
    const target = entry.days[0];
    if (!target) return;
    const rows = readLines(target.file);
    if (!rows.length) return;
    const keepLast = rows.at(-1).seq;
    // 折叠后仍需逐条屏蔽被撤回的原话。保留顺序、游标和其余人的摘要。
    const heads = rows.filter(row => row.kind === 'message').map(row => ({
      text: (row.body ?? []).filter(seg => seg.type === 'text').map(seg => seg.text).join(''),
      origin: { ...row.origin, seq:row.seq },
    })).filter(item => item.text).slice(0,8);
    const digest = {
      seq: rows[0].seq,
      at: Number(rows.at(-1).at) || now(),
      kind: 'digest',
      actor: { id: 'inbox' },
      body: [],
      fromSeq: rows[0].seq,
      toSeq: keepLast,
      count: rows.length,
      heads: heads.map(item=>item.text),
      headOrigins: heads.map(item=>item.origin),
    };
    appendLine(path.join(entry.dir, DIGEST_FILE), digest);
    entry.digests.push(digest);
    try {
      fs.unlinkSync(target.file);
    } catch (error) {
      warn(error);
    }
    entry.count -= rows.length;
    entry.bytes -= target.bytes;
    entry.days.shift();
  }

  function append(key, raw) {
    const entry = load(key);
    const at = Number(raw?.at) || now();
    // 影子期沿用未读缓冲的 seq（两条路要能按 seq 对账）；显式 seq 与既有流冲突
    // 说明这条消息已经落过，直接丢弃，避免重放把同一条消息写两遍。
    const requested = Number(raw?.seq);
    const explicit = Number.isFinite(requested) && requested > 0;
    if (explicit && requested <= entry.seq) return null;
    const seq = explicit ? requested : entry.seq + 1;
    const event = normalizeInboxEvent(raw, { seq, at });
    if (!event) return null;
    const file = activeDayFile(entry, at);
    // 私有来源与消息同寿命，读事件时只返回公开元数据。
    const record = { ...event };
    if (raw.sources?.length) record.sources=raw.sources;
    if (raw.messageId!=null || raw.quoteRefs?.length) {
      record.origin = { message:raw.messageId==null ? null : String(raw.messageId),
        ...(raw.quoteRefs?.length ? {quotes:raw.quoteRefs,plain:raw.plain} : {}) };
    }
    appendLine(file, record);
    const bytes = Buffer.byteLength(`${JSON.stringify(record)}\n`);
    entry.seq = event.seq;
    entry.count += 1;
    entry.bytes += bytes;
    const day = entry.days.find((item) => item.file === file);
    if (day) {
      day.count += 1;
      day.bytes += bytes;
      day.lastSeq = event.seq;
    } else {
      entry.days.push({ file, count: 1, bytes, firstSeq: event.seq, lastSeq: event.seq });
    }
    foldIfNeeded(entry);
    return event.seq;
  }

  function replacement(entry, origin, seq) {
    if (origin?.message!=null ? entry.revoked.has(origin.message) : entry.revokedSeqs.has(seq)) return '[消息已撤回]';
    if (origin?.quotes?.some(ref=>entry.revoked.has(ref))) return origin.plain || '[引用已撤回]';
    return null;
  }

  function listSince(key, seq, { limit = INBOX_DEFAULT_LIMIT, respectCursor = true } = {}) {
    const entry = load(key);
    const cursor = cursorOf(entry);
    const floor = respectCursor ? Math.max(Number(seq) || 0, cursor.deliveredSeq || 0) : Math.max(0, Number(seq) || 0);
    const cap = Math.max(1, Number(limit) || INBOX_DEFAULT_LIMIT);
    const out = [];
    for (const digest of entry.digests) {
      if (digest.toSeq <= floor) continue;
      if (out.length >= cap) break;
      const {headOrigins,...visible}=digest;
      if (headOrigins) {
        visible.heads=digest.heads.map((text,i)=>replacement(entry,headOrigins[i],headOrigins[i]?.seq) ?? text);
      }
      out.push(visible);
    }
    for (const day of entry.days) {
      if (day.lastSeq <= floor) continue;
      for (const row of readLines(day.file)) {
        if (row.seq <= floor) continue;
        if (out.length >= cap) break;
        const { sources, origin, ...event } = row;
        const text=replacement(entry,origin,row.seq);
        if (text!=null) event.body=[{type:'text',text}];
        if (sources?.length && entry.revoked.size) {
          const blocked = new Set(sources.filter(ref => revoked(key, ref.scope.message)).map(ref => ref.mediaId));
          event.body = event.body.filter(part => !blocked.has(part.mediaId));
        }
        out.push(event);
      }
      if (out.length >= cap) break;
    }
    out.sort((left, right) => left.seq - right.seq);
    const events = out.slice(0, cap);
    const truncated = out.length > cap || (events.at(-1)?.seq ?? floor) < entry.seq;
    return { events, truncated, lastSeq: entry.seq };
  }

  /** 超过 `maxChars` 时把窗口内的事件压成一段摘要（不逐条展示，但确实唤醒）。 */
  function digest(key, { maxChars = 600 } = {}) {
    const entry = load(key);
    const cursor = cursorOf(entry);
    const window = listSince(key, cursor.deliveredSeq, { limit: maxEvents });
    const events = window.events.filter((row) => row.kind !== 'digest');
    if (!events.length) return null;
    const heads = events
      .slice(-8)
      .map((row) => {
        const name = row.actor?.name || row.actor?.id || '?';
        const text = (row.body ?? []).filter((seg) => seg.type === 'text').map((seg) => seg.text).join(' ');
        return `${name}：${text}`.trim();
      });
    const summary = heads.join(' / ');
    return {
      fromSeq: events[0].seq,
      toSeq: events.at(-1).seq,
      count: events.length,
      heads,
      summary: summary.length > maxChars ? `${summary.slice(0, maxChars)}…` : summary,
    };
  }

  function cursorOf(entry) {
    if (entry.cursor) return entry.cursor;
    const delivered = 0;
    return { deliveredSeq: delivered, readThroughSeq: 0, pendingSince: 0 };
  }

  function cursor(key) {
    return { ...cursorOf(load(key)) };
  }

  function advanceTo(key, seq, field = 'read') {
    const entry = load(key);
    const next = cursorOf(entry);
    const value = Math.max(0, Number(seq) || 0);
    if (field === 'delivered') {
      next.deliveredSeq = Math.max(next.deliveredSeq, value);
      if (!next.pendingSince) next.pendingSince = now();
    } else {
      next.readThroughSeq = Math.max(next.readThroughSeq, value);
    }
    entry.cursor = next;
    fs.mkdirSync(entry.dir, { recursive: true });
    fs.writeFileSync(path.join(entry.dir, CURSOR_FILE), `${JSON.stringify(next)}\n`);
    return { ...next };
  }

  function stats() {
    const rows = [];
    const walk = (base) => {
      let names;
      try {
        names = fs.readdirSync(base, { withFileTypes: true });
      } catch {
        return;
      }
      for (const item of names) {
        const full = path.join(base, item.name);
        if (item.isDirectory()) {
          walk(full);
          continue;
        }
        if (!DAY_FILE_RE.test(item.name)) continue;
        let bytes = 0;
        try {
          bytes = fs.statSync(full).size;
        } catch {
          bytes = 0;
        }
        const rel = path.relative(root, path.dirname(full)).split(path.sep).join(':');
        const hit = rows.find((row) => row.key === rel);
        if (hit) hit.bytes += bytes;
        else rows.push({ key: rel, bytes });
      }
    };
    walk(root);
    for (const row of rows) {
      const entry = state.get(row.key);
      if (entry) row.count = entry.count;
      else row.count = undefined;
    }
    return rows.sort((left, right) => right.bytes - left.bytes);
  }

  function revoked(key, message) {
    return load(key).revoked.has(String(message));
  }

  function revoke(key, message, seq) {
    const entry = load(key);
    if (!message || revoked(key, message)) return;
    entry.revoked.add(String(message));
    // 旧事件没有 origin，只有仍在会话缓冲中可准确定位的序号可用于补证。
    const matched=Number.isSafeInteger(seq) && seq>0;
    if (matched) entry.revokedSeqs.add(seq);
    appendLine(path.join(entry.dir, 'revoked-media.jsonl'), { message: String(message), ...(matched?{seq}:{}) });
  }

  function findMedia(key, mediaId, { messageId, index } = {}) {
    const byId = /^m_[a-f0-9]{32}$/.test(mediaId);
    if (!byId && (mediaId || !messageId || !Number.isSafeInteger(index) || index < 1)) return null;
    for (const day of load(key).days.slice().reverse()) {
      for (const row of readLines(day.file).reverse()) {
        const ref = row.sources?.find(item => item.scope?.conversation === key && (byId
          ? item.mediaId === mediaId
          : item.scope.message === String(messageId) && item.scope.index === index));
        if (ref) return revoked(key, ref.scope.message) ? null : ref;
      }
    }
    return null;
  }

  return { append, revoked, revoke, findMedia, listSince, digest, cursor, advanceTo, stats, dir: root };
}
