import { randomUUID } from 'node:crypto';
import { deepFreeze } from '../lib/freeze.mjs';
import { projectSegments } from '../plugins/event-envelope.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { safeDirectory } from './log-store.mjs';
import { DatabaseSync } from 'node:sqlite';

const DAY = 86_400_000;
const labels = { image:'图片', video:'视频', audio:'音频', voice:'语音', file:'文件', reply:'引用', forward:'转发', face:'表情' };

function bodyOf(segments) {
  return segments.map(({ type, data = {} }) => {
    if (type === 'text') return data.text ?? '';
    if (type === 'mention') return '@' + (data.id || data.target || '成员');
    return '[' + (Object.hasOwn(labels, type) ? labels[type] : '附件') + ']';
  }).join('').slice(0, 65536);
}


function transaction(db, write) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = write();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function initialize(db) {
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA secure_delete=ON; PRAGMA busy_timeout=1500;');
  const version = db.prepare('PRAGMA user_version').get().user_version;
  if (version > 1) throw Error('无法识别对话库格式');
  if (version) return;
  transaction(db, () => {
    const migrate = db.prepare('PRAGMA table_info(messages)').all().length > 0;
    if (migrate) db.exec('ALTER TABLE messages RENAME TO transfer');
    db.exec(`CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL, platform TEXT NOT NULL,
      kind TEXT NOT NULL, ref TEXT, at INTEGER NOT NULL, eventId TEXT, visible INTEGER NOT NULL,
      payload TEXT NOT NULL, UNIQUE(key,ref)
    )`);
    if (migrate) {
      db.exec(`INSERT INTO messages(id,key,platform,kind,ref,at,visible,payload)
        SELECT id,key,platform,kind,ref,at,text IS NOT NULL,json_object(
          'type',CASE WHEN text IS NULL THEN 'message.revoked' WHEN direction='in' THEN 'message.received' ELSE 'message.delivery' END,
          'role',NULL,'turnId',NULL,'media',json_array(),
          'address',json_object('platform',platform,'account',NULL,'conversation',json_object('type',kind,'id',substr(key,instr(key,':')+length(kind)+2))),
          'data',json_object('messageId',ref,'source',NULL,'occurredAt',NULL,
            'status',CASE WHEN direction='out' THEN 'accepted' END,
            'author',json_object('id',authorId,'name',author),
            'segments',CASE WHEN text IS NULL THEN json_array() ELSE json_array(json_object('type','text','data',json_object('text',text))) END))
          FROM transfer;
        DROP TABLE transfer;`);
    }
    db.exec(`CREATE INDEX conversation_page ON messages(key,id);
      CREATE UNIQUE INDEX stable_event ON messages(key,eventId) WHERE eventId GLOB 'evt-*';
      CREATE INDEX expiry ON messages(at); PRAGMA user_version=1;`);
  });
}

function unpack(row) {
  const { id, key:sessionKey, at, eventId } = row;
  const payload = JSON.parse(row.payload);
  const { type, role, data } = payload;
  const incoming = type === 'message.received';
  const author = data.author ?? role;
  data.text = data.segments.filter(s=>s.type === 'text').map(s=>s.data.text).join('');
  return deepFreeze({ ...payload, version:1, eventId, sessionKey, observedAt:new Date(at).toISOString(),
    id, at, ref:data.messageId, direction:incoming ? 'in' : type === 'message.delivery' ? 'out' : null,
    authorId:author?.id ?? author?.ref ?? '', author:author?.name ?? '', text:bodyOf(data.segments) });
}

function snapshot(event, segments, redact) {
  const { type, data, role, address, media = [], turnId = null } = event;
  const clean = value => typeof value === 'string' ? redact(value).slice(0,65536) : value;
  const parts = projectSegments(segments ?? data.segments);
  if (!parts.length && data.text) parts.push({type:'text',data:{text:data.text}});
  for (const part of parts) {
    for (const field of Object.keys(part.data)) part.data[field] = clean(part.data[field]);
  }
  const fields = type === 'message.received' ? {
    source:data.source, stable:data.stable, occurredAt:data.occurredAt ?? null,
    author:data.author ? {id:data.author.id, name:clean(data.author.name), role:data.author.role} : null,
    atSelf:data.atSelf, quoteTargetIsSelf:data.quoteTargetIsSelf,
  } : {
    status:data.status, origin:data.origin, attemptId:data.attemptId,
    error:data.error ? {code:clean(data.error.code)} : null,
  };
  return { type, address, turnId,
    media:media.map(({mediaId,kind,name,mime,bytes,width,height,durationMs})=>
      ({mediaId,kind,name:clean(name),mime,bytes,width,height,durationMs})),
    role:role ? {enabled:role.enabled, ref:role.ref, name:clean(role.name), revision:role.revision} : null,
    data:{ ...fields, messageId:data.messageId ?? null, segments:parts } };
}

export function createConversations(stateDir, { redact, warn, now = Date.now }) {
  const listeners = new Set();
  let db, nextSweep = 0, closed = false;
  function store() {
    if (closed) throw Error('对话记录已关闭');
    if (!db) {
      const root = safeDirectory(path.join(stateDir, 'logs'));
      const file = path.join(safeDirectory(path.join(root, 'conversations')), 'messages.sqlite');
      for (const suffix of ['', '-wal', '-shm', '-journal']) {
        if (fs.lstatSync(file + suffix, {throwIfNoEntry:false})?.isSymbolicLink()) throw Error('对话文件不能使用链接');
      }
      const conn = new DatabaseSync(file);
      try {
        initialize(conn);
        db = conn;
      } catch (error) { conn.close(); throw error; }
    }
    if (now() >= nextSweep) {
      db.prepare('DELETE FROM messages WHERE at < ?').run(now() - 30 * DAY);
      nextSweep = now() + 3_600_000;
    }
    return db;
  }

  function publish(row) {
    if (!row) return;
    const entry = unpack(row);
    for (const handler of listeners) {
      try { Promise.resolve(handler(entry)).catch(warn); } catch (error) { warn(error); }
    }
    return entry;
  }

  function record(event, segments) {
    const {type,sessionKey:key,address,data} = event;
    if (closed || !key || !['message.received','message.delivery'].includes(type)) return;
    try {
      const visible = type === 'message.received' || data.status === 'accepted';
      const payload = snapshot(event,segments,redact);
      if (!payload.data.segments.length && !payload.media.length && visible) return;
      const eventId = event.eventId || 'obs-' + randomUUID();
      const row = store().prepare(`INSERT INTO messages(key,platform,kind,ref,at,eventId,visible,payload)
        VALUES (?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING RETURNING *`).get(
        key,address.platform,address.conversation.type,visible ? data.messageId ?? null : null,
        Date.parse(event.observedAt) || now(),eventId,Number(visible),JSON.stringify(payload));
      return publish(row);
    } catch (error) { warn(error); }
  }

  function revoke(key, ref) {
    if (closed || !ref) return;
    try {
      const conn = store();
      const row = transaction(conn,()=>{
        const prev = conn.prepare('DELETE FROM messages WHERE key=? AND ref=? AND visible=1 RETURNING *').get(key,ref);
        if (!prev) return;
        const {address} = JSON.parse(prev.payload);
        return conn.prepare(`INSERT INTO messages(key,platform,kind,ref,at,eventId,visible,payload)
          VALUES (?,?,?,?,?,?,0,?) RETURNING *`).get(key,prev.platform,prev.kind,ref,now(),'obs-'+randomUUID(),
          JSON.stringify({type:'message.revoked',address,role:null,media:[],data:{messageId:ref,segments:[]}}));
      });
      return publish(row);
    } catch (error) { warn(error); }
  }

  function list() {
    return store().prepare(`SELECT key,platform,kind,COUNT(*) AS count,MIN(at) AS started,MAX(at) AS updated
      FROM messages WHERE visible=1 GROUP BY key ORDER BY updated DESC, key`).all();
  }

  function read(key, { before, after, id, limit, changes = false } = {}) {
    if (typeof key !== 'string' || !key) throw new TypeError('缺少会话标识');
    const cursors = [before,after,id].filter(v=>v!=null);
    if (cursors.length>1 || cursors.some(v=>!Number.isSafeInteger(v) || v<0)) throw new TypeError('无效的对话游标');
    const size = Math.min(100,Math.max(1,Number.isSafeInteger(limit) ? limit : 50));
    const ascending = after != null;
    const op = id != null ? '=' : ascending ? '>' : '<';
    const rows = store().prepare(`SELECT * FROM messages WHERE key=? AND id${op}? ${changes ? '' : 'AND visible=1'}
      ORDER BY id ${ascending ? 'ASC' : 'DESC'} LIMIT ?`).all(key,cursors[0] ?? Number.MAX_SAFE_INTEGER,size+1);
    const more = rows.length>size;
    if (more) rows.pop();
    if (!ascending) rows.reverse();
    return { messages:rows.map(unpack), before:!ascending && more ? rows[0].id : null,
      after:rows.at(-1)?.id ?? after ?? 0, more };
  }

  function subscribe(handler) {
    if (closed || typeof handler !== 'function') throw TypeError('无效的对话订阅');
    listeners.add(handler);
    return () => listeners.delete(handler);
  }

  return { record, revoke, list, read, subscribe, close() { closed = true; listeners.clear(); db?.close(); db = null; } };
}
