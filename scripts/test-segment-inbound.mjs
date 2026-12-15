// 段内普通消息要送到调度器（不再攒到 3 条）。
// 走真实桥接初始化 + 夹具网关，不碰生产进程与凭据。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const GROUP = 456;
const KEY = `qq:group:${GROUP}`;
const SELF = 999999;
let failures = 0;
let tests = 0;

const text = (value) => ({ type: 'text', data: { text: value } });
const groupMsg = (id, body) => ({
  post_type: 'message',
  message_type: 'group',
  group_id: GROUP,
  user_id: 777,
  self_id: SELF,
  message_id: id,
  time: Math.floor(Date.now() / 1000),
  message: [text(body)],
  raw_message: body,
  sender: { user_id: 777, card: '群友', nickname: '群友' },
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check, { timeoutMs = 5000, label = '条件' } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await check()) return;
    await sleep(20);
  }
  throw new Error(`等待超时：${label}`);
}

/** 调度台账（`state/scheduling.jsonl`）里已经落盘的行。 */
function ledgerOf(h) {
  const file = path.join(h.temp, 'state', 'scheduling.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => { try { return JSON.parse(line); } catch { return null; } })
    .filter(Boolean);
}

async function test(name, run) {
  tests += 1;
  try {
    await run();
    console.log(`ok ${tests} - ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`not ok ${tests} - ${name}\n  ${error?.message ?? error}`);
  }
}

await test('段内普通消息直达调度器，不再攒到 3 条', async () => {
  const h = await bridgeHarness();
  try {
    h.setMode('reserved2');
    // 第一条入站会被当成 bootstrap（只叫一次醒），这里先记成已发过，免得吃掉这条消息。
    h.getSocialV2State(KEY).bootstrapSent = true;
    // 造出「刚说完话、还在段里」的现场：开一轮 → 收尾成 replied（调度器起段）。
    assert.equal(h.openTurn(KEY, { operator: true }).ok, true);
    h.turns.open(KEY, { reason: 'direct' });
    h.turns.finish(KEY, { terminal: 'replied' });
    const before = h.wakeScheduler.stateOf(KEY);
    assert.ok(before.runId > 0, '发言之后应该已经在段里');
    assert.equal(before.state, 'observing');

    // 一条既没 @ 也没引用的普通群消息：段外会被 noteBacklogArrivalV2 攒着，段内必须直接进调度器。
    await h.handleIncoming('group', GROUP, groupMsg(5001, '随便聊一句'), h.cfg);
    await waitFor(() => ledgerOf(h).some((row) => row.kind === 'ambient'), { label: 'ambient 台账' });

    const rows = ledgerOf(h);
    const ambient = rows.find((row) => row.kind === 'ambient');
    assert.equal(ambient.key, KEY);
    assert.equal(ambient.runId, before.runId, 'ambient 要记在同一个段里');
    assert.ok(!rows.some((row) => row.kind === 'backlog'), '段内不该再走积压攒批');
    // 段没有因为这条消息被丢掉（要么排队等续，要么已经开了增量回合）。
    const after = h.wakeScheduler.stateOf(KEY);
    assert.equal(after.runId, before.runId);
    assert.notEqual(after.state, 'suspended');
  } finally {
    await h.close();
  }
});

await test('断线期间的同一回合结束才释放占用，旧快照不影响长任务，退役撤销发送许可', async () => {
  const h = await bridgeHarness();
  try {
    h.setMode('reserved2');
    await h.ensureSession(KEY);
    const sessionId = h.sessions.get(KEY);
    const begin = turn => {
      const { grant } = h.openTurn(KEY, { operator: true });
      h.markTurnOpen(KEY, grant.id);
      h.turns.open(KEY, { sessionId, grantId: grant.id });
      h.trackTurnEvent(sessionId, { kind: 'turn-start', sessionId, turn });
      return grant;
    };
    const grant = begin(3);
    const snapshot = turn => h.rebuildInFlightCollector({ sessionId, records: [
      { kind: 'turn-start', turn }, { kind: 'turn-end', turn, reason: { kind: 'completed' } },
    ] });
    snapshot(2);
    assert.equal(h.turns.get(KEY).agentTurn, 3);
    snapshot(3);
    await h.flushOutbox();
    assert.equal(h.turns.get(KEY), null);
    assert.equal(h.checkSend(grant, KEY).ok, false);
    assert.equal(h.calls.outbound.length, 0);
    const current = begin(4);
    h.retireSession(KEY);
    assert.equal(h.turns.get(KEY), null);
    assert.equal(h.checkSend(current, KEY).ok, false);
  } finally { await h.close(); }
});

if (failures > 0) {
  console.error(`\n# fail ${failures} / ${tests}`);
  process.exit(1);
}
console.log(`\n# pass ${tests}`);
