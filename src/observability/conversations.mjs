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

// 只保存消息投影。正文不进入运行日志、终端或导出文件。
export function createConversations(stateDir, { redact, warn, now = Date.now }) {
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
        conn.exec(`
          PRAGMA journal_mode=WAL;
          PRAGMA synchronous=NORMAL;
          PRAGMA secure_delete=ON;
          CREATE TABLE IF NOT EXISTS messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL, platform TEXT NOT NULL,
            kind TEXT NOT NULL, ref TEXT, at INTEGER NOT NULL, direction TEXT NOT NULL,
            authorId TEXT, author TEXT, text TEXT, UNIQUE(key,ref)
          );
          CREATE INDEX IF NOT EXISTS conversation_page ON messages(key,id);
          CREATE INDEX IF NOT EXISTS expiry ON messages(at);
        `);
        db = conn;
      } catch (error) { conn.close(); throw error; }
    }
    if (now() >= nextSweep) {
      db.prepare('DELETE FROM messages WHERE at < ?').run(now() - 30 * DAY);
      nextSweep = now() + 3_600_000;
    }
    return db;
  }

  function record({ type, sessionKey:key, address, data, role }, segments) {
    const incoming = type === 'message.received';
    if (closed || !key || !(incoming ? data.source === 'live' : type === 'message.delivery' && data.status === 'accepted')) return;
    try {
      const author = incoming ? data.author : role;
      const text = redact(bodyOf(segments ?? data.segments) || data.text || '');
      if (!text) return;
      store().prepare(`INSERT INTO messages(key,platform,kind,ref,at,direction,authorId,author,text)
        VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(key,ref) DO NOTHING`).run(
        key, address.platform, address.conversation.type, data.messageId, now(),
        incoming ? 'in' : 'out', String(author?.id ?? ''), redact(author?.name || ''), text);
    } catch { warn(); }
  }

  function revoke(key, ref) {
    if (closed) return;
    try {
      store().prepare('UPDATE messages SET text=NULL, author=NULL, authorId=NULL WHERE key=? AND ref=?').run(key, ref);
    } catch { warn(); }
  }

  function list() {
    return store().prepare(`SELECT key,platform,kind,COUNT(*) AS count,MIN(at) AS started,MAX(at) AS updated
      FROM messages WHERE text IS NOT NULL GROUP BY key ORDER BY updated DESC, key`).all();
  }

  function read(key, { before, limit } = {}) {
    if (typeof key !== 'string' || !key) throw new TypeError('缺少会话标识');
    const size = Math.min(100, Math.max(1, Number.isSafeInteger(limit) ? limit : 50));
    const rows = store().prepare(`SELECT id,ref,at,direction,authorId,author,text FROM messages
      WHERE key=? AND id<? AND text IS NOT NULL ORDER BY id DESC LIMIT ?`)
      .all(key, Number.isSafeInteger(before) ? before : Number.MAX_SAFE_INTEGER, size + 1);
    const more = rows.length > size;
    if (more) rows.pop();
    return { messages:rows.reverse(), before:more ? rows[0].id : null };
  }

  return { record, revoke, list, read, close() { closed = true; db?.close(); db = null; } };
}
