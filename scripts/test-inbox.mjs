// Inbox 事件流：seq 单调、游标、按天切文件、超限折叠成 digest、重启不回退。
// 纯单元测试，只碰临时目录，不启动桥接。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInbox, INBOX_DEFAULT_LIMIT } from '../src/inbox/index.mjs';

const BASE = Date.parse('2026-11-24T00:00:00Z');

function tmpInbox(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inbox-'));
  let now = BASE;
  const open = () => createInbox({ dir, now: () => now, ...opts });
  return {
    dir,
    open,
    inbox: open(),
    advance: (ms) => { now += ms; },
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

const msg = (text, extra = {}) => ({
  kind: 'message',
  actor: { id: '10086', name: '阿离' },
  body: [{ type: 'text', text }],
  ...extra,
});

test('append 分配会话内单调 seq，脏事件直接丢弃', (t) => {
  const h = tmpInbox();
  t.after(h.cleanup);
  assert.equal(h.inbox.append('qq:group:1', msg('在吗')), 1);
  assert.equal(h.inbox.append('qq:group:1', msg('看一眼')), 2);
  // 另一个会话自己从 1 开始，互不影响。
  assert.equal(h.inbox.append('qq:private:2', msg('私聊')), 1);
  // 缺 actor / 未知 kind 不入库，也不占 seq。
  assert.equal(h.inbox.append('qq:group:1', { kind: 'message', body: [] }), null);
  assert.equal(h.inbox.append('qq:group:1', { kind: 'nope', actor: { id: '1' } }), null);
  assert.equal(h.inbox.append('qq:group:1', msg('还在吗')), 3);
});

test('listSince 钳到 deliveredSeq，超 limit 给截断标记', (t) => {
  const h = tmpInbox();
  t.after(h.cleanup);
  for (let i = 1; i <= 5; i += 1) h.inbox.append('qq:group:1', msg(`第${i}条`));
  h.inbox.advanceTo('qq:group:1', 2, 'delivered');
  const afterCursor = h.inbox.listSince('qq:group:1', 0);
  assert.deepEqual(afterCursor.events.map((row) => row.seq), [3, 4, 5], '已投递的不再重复展示');
  const limited = h.inbox.listSince('qq:group:1', 0, { limit: 2 });
  assert.equal(limited.events.length, 2);
  assert.equal(limited.truncated, true);
  const tail = h.inbox.listSince('qq:group:1', 4);
  assert.deepEqual(tail.events.map((row) => row.seq), [5]);
  assert.equal(tail.truncated, false);
});

test('游标只前进不后退，delivered 与 read 各自独立', (t) => {
  const h = tmpInbox();
  t.after(h.cleanup);
  h.inbox.append('qq:group:1', msg('一'));
  h.inbox.append('qq:group:1', msg('二'));
  h.inbox.advanceTo('qq:group:1', 2, 'delivered');
  h.inbox.advanceTo('qq:group:1', 1, 'delivered');
  assert.equal(h.inbox.cursor('qq:group:1').deliveredSeq, 2, '旧水位不覆盖新水位');
  h.inbox.advanceTo('qq:group:1', 2, 'read');
  assert.equal(h.inbox.cursor('qq:group:1').readThroughSeq, 2);
  assert.equal(h.inbox.cursor('qq:group:1').deliveredSeq, 2);
});

test('超过保留条数就把最老的一段折成 digest，digest 也进 listSince', (t) => {
  const h = tmpInbox({ maxEvents: 4 });
  t.after(h.cleanup);
  for (let i = 1; i <= 7; i += 1) h.inbox.append('qq:group:1', msg(`第${i}条`));
  const rows = h.inbox.listSince('qq:group:1', 0, { limit: INBOX_DEFAULT_LIMIT }).events;
  const digest = rows.find((row) => row.kind === 'digest');
  assert.ok(digest, '折叠后必须留一条 digest');
  assert.equal(digest.fromSeq, 1);
  assert.ok(digest.toSeq >= 2, 'digest 覆盖最老的区间');
  assert.ok(digest.heads.some((line) => line.includes('第1条')), 'digest 带首行摘录');
  // 折叠后未折叠的事件仍在，且 seq 连续
  const rest = rows.filter((row) => row.kind !== 'digest').map((row) => row.seq);
  assert.deepEqual(rest, rest.slice().sort((a, b) => a - b));
  assert.ok(rest.at(-1) === 7);
});

test('单日文件写满就切下一份，重启后 seq 不回退', (t) => {
  const h = tmpInbox({ dayBytes: 200 });
  t.after(h.cleanup);
  for (let i = 1; i <= 4; i += 1) h.inbox.append('qq:group:1', msg(`第${i}条`));
  const files = fs.readdirSync(path.join(h.dir, 'qq', 'group', '1'));
  assert.ok(files.filter((name) => name.endsWith('.jsonl') && name.startsWith('events-')).length >= 2, '同一天写满要顺延文件');
  const reopened = h.open();
  assert.equal(reopened.append('qq:group:1', msg('重启后')), 5, '重启后 seq 接着之前的最大值');
  assert.equal(reopened.listSince('qq:group:1', 0).events.length, 5);
});

test('半行被跳过而不是让整条流读不出来', (t) => {
  const h = tmpInbox();
  t.after(h.cleanup);
  h.inbox.append('qq:group:1', msg('完整'));
  const file = path.join(h.dir, 'qq', 'group', '1', `events-2026-11-24.jsonl`);
  fs.appendFileSync(file, '{"seq":2,"kind":"mess');
  const reopened = h.open();
  const rows = reopened.listSince('qq:group:1', 0).events;
  assert.deepEqual(rows.map((row) => row.seq), [1]);
  assert.equal(reopened.append('qq:group:1', msg('接着写')), 2);
});

test('stats 汇总各会话占用', (t) => {
  const h = tmpInbox();
  t.after(h.cleanup);
  h.inbox.append('qq:group:1', msg('一'));
  h.inbox.append('qq:private:2', msg('二'));
  const rows = h.inbox.stats();
  assert.equal(rows.length, 2);
  assert.ok(rows.every((row) => row.bytes > 0));
  assert.ok(rows.some((row) => row.key === 'qq:group:1'));
  assert.ok(rows.some((row) => row.key === 'qq:private:2'));
});
