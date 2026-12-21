import { DatabaseSync } from 'node:sqlite';

const RETENTION_MS = 7 * 24 * 60 * 60_000;

// 单桥接进程独占该状态目录。每一步先持久化发送意图，再调用平台，最后落回执。
// 重启后无法判断平台有没有接收 sending，宁可等人核对也不能自动重放。
export function createDeliveryJournal(filename, { now = Date.now } = {}) {
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA busy_timeout = 3000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    PRAGMA secure_delete = ON;
    CREATE TABLE IF NOT EXISTS deliveries (
      id INTEGER PRIMARY KEY, handle TEXT NOT NULL UNIQUE, key TEXT NOT NULL, binding TEXT NOT NULL,
      plan TEXT, total INTEGER NOT NULL, sent INTEGER NOT NULL DEFAULT 0, ids TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'queued', attempts INTEGER NOT NULL DEFAULT 1, updated INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS deliveries_status ON deliveries(status, id);
    CREATE INDEX IF NOT EXISTS deliveries_age ON deliveries(updated);
  `);
  db.prepare("UPDATE deliveries SET status='unknown', plan=NULL, updated=? WHERE status='sending'").run(now());

  let nextPrune = 0;
  function prune() {
    const at = now();
    if (at < nextPrune) return;
    db.prepare("DELETE FROM deliveries WHERE updated < ? AND status NOT IN ('queued','sending')").run(at - RETENTION_MS);
    nextPrune = at + 60 * 60_000;
  }
  prune();

  const insert = db.prepare('INSERT INTO deliveries(handle,key,binding,plan,total,updated) VALUES (?,?,?,?,?,?)');
  const begin = db.prepare("UPDATE deliveries SET status='sending',updated=? WHERE handle=? AND status='queued' AND sent=? AND sent<total");
  const complete = db.prepare(`UPDATE deliveries SET sent=sent+1, updated=?, ids=json_insert(ids,'$[#]',?),
    status=CASE WHEN sent+1=total THEN 'delivered' ELSE 'queued' END,
    plan=CASE WHEN sent+1=total THEN NULL ELSE plan END
    WHERE handle=? AND status='sending' AND sent=?`);
  const reject = db.prepare(`UPDATE deliveries SET status=?, updated=?, plan=CASE WHEN ?='failed' THEN plan ELSE NULL END
    WHERE handle=? AND status IN ('queued','sending')`);
  const resume = db.prepare(`UPDATE deliveries SET status='queued', attempts=attempts+1, updated=?
    WHERE handle=? AND key=? AND binding=? AND status='failed' RETURNING *`);
  const receipt = db.prepare('SELECT handle,status,sent,total,ids,attempts,updated FROM deliveries WHERE handle=? AND key=? AND binding=?');
  const unpack = row => ({...row, plan:JSON.parse(row.plan)});
  function changed(result) {
    if (result.changes !== 1) throw new Error('出站状态已变化，拒绝重复操作');
  }

  return {
    accept({ handle, key, binding, plan, total }) {
      prune();
      if (!binding || !plan || !Number.isSafeInteger(total) || total < 1) throw new Error('出站计划无效');
      insert.run(handle, key, binding, JSON.stringify(plan), total, now());
    },
    start(handle, index) { changed(begin.run(now(), handle, index)); },
    confirm(handle, index, id) { changed(complete.run(now(), id == null ? null : String(id), handle, index)); },
    fail(handle, status) {
      if (!['failed','unknown','cancelled'].includes(status)) throw new Error('无效的出站状态');
      changed(reject.run(status, now(), status, handle));
    },
    pending() {
      return db.prepare("SELECT * FROM deliveries WHERE status='queued' ORDER BY id").all().map(unpack);
    },
    retry(handle, key, binding) {
      prune();
      const row = resume.get(now(), handle, key, binding);
      if (!row) throw new Error('只能续发本会话明确失败的计划');
      return unpack(row);
    },
    lookup(handle, key, binding) {
      prune();
      const row = receipt.get(handle, key, binding);
      if (!row) return null;
      const {ids, ...rest} = row;
      return { ...rest, messageIds:JSON.parse(ids), retryable:row.status === 'failed' };
    },
    close() { db.close(); },
  };
}
