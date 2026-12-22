// 唤醒取数阶段（提示词节点的 `prepare`）拿到的「触发消息」：
//   ① 消息驱动的唤醒把这条消息交给节点（含取消信号）；
//   ② 时钟与主动唤醒没有触发消息——给 null，也不碰上一条；
//   ③ 一次唤醒只消费一条：没有新消息的下一枪是 null，新消息才有新值；
//   ④ 取数期间会话退役，取消信号立即生效，不必等满预算；
//   ⑤ 端到端：真内核里的插件节点 `prepare` 收到同一份投影。
//
// ①②③④ 用记录桩内核（测的是桥接有没有把东西递下去），⑤ 用真内核 + 夹具插件。
import test from 'node:test';
import { createPromptHistory } from '../src/runtime/prompt-assemble.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import { createPluginKernel } from '../src/plugins/kernel.mjs';

const KEY = 'qq:group:456';
// 触发面只留「被 @ / 积压」，合批窗口开 1 秒：测试用显式唤醒，不等窗口。
const QUIET = {
  trigger: { events: { atMention: true, keywords: [], backlog: true, probability: 0 } },
  batch: { directMs: 0, quietMs: 1000, maxWaitMs: 1000 },
};

const groupEvent = (messageId, text, user = 123) => ({
  self_id: 999,
  user_id: user,
  group_id: 456,
  message_id: messageId,
  message: [{ type: 'text', data: { text } }],
  raw_message: text,
  sender: { nickname: '测试群友', card: '测试群友' },
});

const atEvent = (messageId, text) => ({
  ...groupEvent(messageId, text),
  message: [{ type: 'at', data: { qq: '999' } }, { type: 'text', data: { text } }],
  raw_message: `[CQ:at,qq=999] ${text}`,
});

async function waitFor(check, { timeout = 4000, label = '条件' } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`等待超时：${label}`);
}

/** 只记 preparePrompt 的入参：其余钩子照抄夹具桩，启动路径上的调用不会落空。 */
function recordingKernel(seen, { gate = null } = {}) {
  return async () => ({
    init: async () => {},
    emitEvent: async () => {},
    dispatchInboundFilter: async () => ({ dropped: false, text: null, changedBy: null }),
    dispatchOutboundTransform: async (payload) => ({ segments: payload.segments, dropped: false, changedBy: null }),
    preparePrompt: async (input) => {
      seen.push(input);
      if (gate) await gate;
      return { prepared: {}, warnings: [], timedOut: false };
    },
    taskTypes: () => [],
    hasTaskType: () => false,
    validateTaskType: () => null,
    runTaskType: async () => ({ status: 'sent' }),
    status: () => ({ enabled: true, plugins: [] }),
    shutdown: async () => {},
  });
}

/** 起一桥、跳过首次引导（它自己有预算与理由，会干扰「这一枪是谁叫的」）。 */
async function withBridge(options, run) {
  const h = await bridgeHarness({ scheduling: QUIET, ...options });
  try {
    h.setMode('reserved2');
    h.getSocialV2State(KEY).bootstrapSent = true;
    await run(h);
  } finally {
    await h.close();
  }
}

test('① 消息驱动的唤醒把触发消息交给取数阶段', async () => {
  const seen = [];
  await withBridge({ globals: { createPluginKernel: recordingKernel(seen) } }, async (h) => {
    // 本用例将直接合批设为 0，单独核对触发消息。
    await h.handleIncoming('group', '456', atEvent(7201, '帮我看下这个'), h.cfg);
    await waitFor(() => seen.length >= 1, { label: '取数阶段被调用' });

    const [input] = seen;
    assert.equal(input.sessionKey, KEY);
    assert.equal(input.reason, 'atMention');
    assert.equal(typeof input.signal?.addEventListener, 'function', '取消信号要递下去');
    assert.equal(input.signal.aborted, false);
    // 正文是平台归一后交给模型的那一串（@ 会留在里面），其余字段逐字对齐 message.received。
    const { text: triggerText, ...triggerRest } = input.trigger;
    assert.match(triggerText, /帮我看下这个$/);
    // 投影在 VM 里构造，原型与测试沙箱不同：转成同一份纯数据再逐字比。
    assert.deepEqual(JSON.parse(JSON.stringify(triggerRest)), {
      kind: 'message',
      seq: 1,
      messageId: '7201',
      occurredAt: triggerRest.occurredAt,
      author: { id: '123', name: '测试群友' },
      directed: true,
      quoteTargetIsSelf: false,
      media: [],
    });
    assert.match(input.trigger.occurredAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, '触发时间按平台时间给 ISO');
    assert.equal(Object.isFrozen(input.trigger), true, '交给插件的对象不能被改');
  });
});

test('② 时钟与主动唤醒没有触发消息：给 null，也不碰上一条', async () => {
  const seen = [];
  await withBridge({ globals: { createPluginKernel: recordingKernel(seen) } }, async (h) => {
    await h.handleIncoming('group', '456', groupEvent(7301, '有人吗'), h.cfg);
    await h.deliverWakeV2(KEY, 'timeout');
    assert.equal(seen.length, 1, '一枪只取数一次');
    assert.equal(seen[0].reason, 'timeout');
    assert.equal(seen[0].trigger, null, '到点了不等于有人说了话');

    // 主动冒泡看的是安静时长：上一条消息不是它的触发源。
    // 真机上它常被节奏闸门挡下，这里用 operator 直接投递，只看 prepare 收到什么。
    h.turns.settle(KEY, { terminal: 'silent', via: 'explicit' });
    await h.deliverWakeV2(KEY, 'proactive', { operator: true });
    assert.equal(seen.length, 2, '主动冒泡也要真的投递');
    assert.equal(seen[1].trigger, null, '自己想说话不等于有人说话');

    // 前两枪都没消费，那条消息还在：积压唤醒才该拿到它。
    h.turns.settle(KEY, { terminal: 'silent', via: 'explicit' });
    await h.deliverWakeV2(KEY, 'backlog');
    assert.equal(seen[2].trigger?.messageId, '7301', '没被时钟 / 主动唤醒取走');
    h.turns.settle(KEY, { terminal: 'silent', via: 'explicit' });
    await h.handleIncoming('group', '456', groupEvent(7302, '还有一件事'), h.cfg);
    await h.deliverWakeV2(KEY, 'continuity', { continuity: { lastLine: '在呢', exchanges: 1 } });
    const last = fs.readFileSync(path.join(h.temp, 'state', 'logs', 'traces', 'prompt-budget.jsonl'), 'utf8').trim().split('\n').at(-1);
    assert.equal(JSON.parse(last).k, 'continuity');
  });
});

test('③ 一次唤醒只消费一条：没有新消息的下一枪是 null', async () => {
  const seen = [];
  await withBridge({ globals: { createPluginKernel: recordingKernel(seen) } }, async (h) => {
    await h.handleIncoming('group', '456', groupEvent(7401, '第一句'), h.cfg);
    await h.deliverWakeV2(KEY, 'backlog');
    assert.equal(seen[0].trigger?.messageId, '7401');

    // 回合收尾后再叫一次：期间没人说话，不该把上一条再给一遍。
    h.turns.settle(KEY, { terminal: 'silent', via: 'explicit' });
    await h.deliverWakeV2(KEY, 'backlog');
    assert.equal(seen.length, 2, '第二枪也要真的投递');
    assert.equal(seen[1].trigger, null, '没有新消息就没有触发消息');

    await h.handleIncoming('group', '456', groupEvent(7402, '第二句'), h.cfg);
    h.turns.settle(KEY, { terminal: 'silent', via: 'explicit' });
    await h.deliverWakeV2(KEY, 'backlog');
    assert.equal(seen.length, 3);
    assert.equal(seen[2].trigger?.messageId, '7402', '后到的消息覆盖先到的');
    assert.equal(seen[2].trigger.text, '第二句');
  });
});

test('④ 取数期间会话退役，取消信号立即生效', async () => {
  const seen = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  await withBridge({ globals: { createPluginKernel: recordingKernel(seen, { gate }) } }, async (h) => {
    await h.handleIncoming('group', '456', groupEvent(7501, '问个事'), h.cfg);
    const wake = h.deliverWakeV2(KEY, 'backlog');
    await waitFor(() => seen.length === 1, { label: '取数阶段开跑' });
    assert.equal(seen[0].signal.aborted, false, '正常投递时不该提前取消');

    // 退役 = 这个 key 的会话上下文已经不在：即使取到数据也投不出去。
    h.retireSession(KEY);
    assert.equal(seen[0].signal.aborted, true, '会话没了，取数也不该继续');

    release();
    await wake;
  });
});

const PROBE_MANIFEST = {
  id: 'trigprobe',
  name: '触发探针',
  version: '1.0.0',
  apiVersion: 4,
  description: '把取数阶段拿到的触发消息记下来',
  files: { main: 'index.mjs' },
  permissions: ['prompt:provide'],
  prompt: { blocks: [{ id: 'trigprobe', label: '触发探针', when: { profiles: ['wake', 'continuity'] } }] },
};

const PROBE_INDEX = `
export function activate(ctx) {
  ctx.prompt.register({
    id: 'trigprobe',
    label: '触发探针',
    when: { profiles: ['wake', 'continuity'] },
    prepare({ sessionKey, reason, trigger, budgetMs, signal }) {
      globalThis.__NEXUS_TRIGGER_SEEN__ ??= [];
      globalThis.__NEXUS_TRIGGER_SEEN__.push({
        sessionKey,
        reason,
        budgetMs,
        hasSignal: Boolean(signal) && typeof signal.addEventListener === 'function',
        trigger: trigger ? {
          messageId: trigger.messageId,
          text: trigger.text,
          author: trigger.author?.id ?? null,
          directed: trigger.directed,
        } : null,
      });
      return globalThis.__NEXUS_TRIGGER_GATE__ ?? (trigger?.messageId === '7601' ? 'probe-start' : 'probe-data');
    },
    render: (c) => String(c?.prepared?.trigprobe ?? ''),
  });
  return {};
}
`;

test('⑤ 端到端：真内核里的插件节点收到同一份触发消息', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-trigger-'));
  const pluginsDir = path.join(root, 'plugins');
  const builtinDir = path.join(root, 'builtin');
  fs.mkdirSync(path.join(pluginsDir, 'trigprobe'), { recursive: true });
  fs.mkdirSync(builtinDir, { recursive: true });
  fs.writeFileSync(path.join(pluginsDir, 'trigprobe', 'plugin.json'), JSON.stringify(PROBE_MANIFEST, null, 2));
  fs.writeFileSync(path.join(pluginsDir, 'trigprobe', 'index.mjs'), PROBE_INDEX);
  globalThis.__NEXUS_TRIGGER_SEEN__ = [];
  try {
    // 真内核：只把插件目录换成夹具（与真实安装同形），其余参数照桥接给的那份走。
    const kernel = (opts) => createPluginKernel({ ...opts, rootDir: pluginsDir, builtinRoot: builtinDir });
    await withBridge({ globals: { createPluginKernel: kernel } }, async (h) => {
      await h.handleIncoming('group', '456', atEvent(7601, '端到端问一句'), h.cfg);
      await waitFor(() => globalThis.__NEXUS_TRIGGER_SEEN__.length >= 1, { label: '插件节点取数' });

      const [got] = globalThis.__NEXUS_TRIGGER_SEEN__;
      assert.equal(got.sessionKey, KEY);
      assert.equal(got.reason, 'atMention');
      assert.equal(got.hasSignal, true, '节点要能拿到取消信号');
      assert.equal(got.budgetMs > 0, true, '预算照旧给');
      const { text: probeText, ...probeRest } = got.trigger;
      assert.match(probeText, /端到端问一句$/);
      assert.deepEqual(probeRest, { messageId: '7601', author: '123', directed: true });

      // 用独立插件验证在途追加走公共的续谈节点。
      await waitFor(() => h.turns.get(KEY) && h.calls.prompts.length, { label: '在途回合' });
      const state = h.getSocialV2State(KEY);
      await h.handleIncoming('group', '456', groupEvent(7602, '追加一句'), h.cfg);
      const sent = await h.injectMidTurnV2(KEY, 'continuity', state);
      assert.equal(sent, true);
      const [appended] = await h.logRows('turn.append');
      const [accepted] = await h.logRows('turn.accepted');
      assert.ok(accepted.attributes.turnId);
      assert.equal(appended.attributes.turnId, accepted.attributes.turnId);
      assert.equal(appended.attributes.key,h.logRef(KEY));
      assert.ok(![accepted,appended].some(row=>row.message.includes(KEY)));
      const mid = globalThis.__NEXUS_TRIGGER_SEEN__.at(-1);
      assert.equal(mid.trigger?.messageId, '7602');
      assert.equal(mid.reason, 'continuity');
      const text = JSON.stringify(h.calls.prompts.at(-1));
      assert.match(text, /追加一句/);
      assert.match(text, /<trigprobe>/);
      assert.equal(text.match(/<trigprobe>/g).length, 1);
      assert.doesNotMatch(text, /<identity>|<snapshot>/);

      const readRows = () => fs.readFileSync(path.join(h.temp, 'state', 'logs', 'traces', 'prompt-budget.jsonl'), 'utf8')
        .trim().split('\n').map(line => JSON.parse(line));
      const rows = readRows();
      assert.deepEqual(rows.map(row => row.k), ['wake', 'midturn']);
      const injected = rows.at(-1).blocks.find(block => block.id === 'trigprobe');
      assert.equal(injected.owner, 'plugin:trigprobe');
      assert.equal(injected.mode, 'full');
      assert.doesNotMatch(JSON.stringify(rows), /probe-data|追加一句/);

      await h.handleIncoming('group', '456', groupEvent(7610, '同一份资料'), h.cfg);
      assert.equal(await h.injectMidTurnV2(KEY, 'continuity', state), true);
      const delta = JSON.stringify(h.calls.prompts.at(-1));
      assert.match(delta, /同一份资料/);
      assert.doesNotMatch(delta, /<trigprobe>|追加一句|端到端问一句/);
      assert.equal(readRows().at(-1).blocks.find(b => b.id === 'trigprobe').status, 'unchanged');
      assert.equal(await h.injectMidTurnV2(KEY, 'continuity', state), false);
      h.noteCompaction(KEY, 'agent');
      await h.handleIncoming('group', '456', groupEvent(7611, '压缩后再看'), h.cfg);
      assert.equal(await h.injectMidTurnV2(KEY, 'continuity', state), true);
      assert.match(JSON.stringify(h.calls.prompts.at(-1)), /<trigprobe>/);
      await h.handleIncoming('group', '456', groupEvent(7603, '这次取数期间退役'), h.cfg);
      let release;
      globalThis.__NEXUS_TRIGGER_GATE__ = new Promise((resolve) => { release = resolve; });
      const before = h.calls.prompts.length;
      const pending = h.injectMidTurnV2(KEY, 'continuity', state);
      await waitFor(() => globalThis.__NEXUS_TRIGGER_SEEN__.at(-1).trigger?.messageId === '7603');
      assert.equal(await h.injectMidTurnV2(KEY, 'continuity', state), false);
      h.retireSession(KEY);
      release('过期提示');
      assert.equal(await pending, false);
      assert.equal(readRows().length, rows.length + 2);
      assert.equal(h.calls.prompts.length, before, '取数结束后不能向已退役会话追加提示');
    });
  } finally {
    delete globalThis.__NEXUS_TRIGGER_GATE__;
    delete globalThis.__NEXUS_TRIGGER_SEEN__;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('增量投递以受理的作用域和渲染器为准，迟到回执不能恢复旧角色资料', () => {
  const history = createPromptHistory();
  const node = { id: 'probe', render: () => 'same' };
  const begin = scope => history.begin('room', scope, true);
  const first = begin('role-a');
  assert.equal(first.unchanged(node, 'same'), false);
  assert.equal(begin('role-a').unchanged(node, 'same'), false);
  first.commit();
  assert.equal(begin('role-a').unchanged(node, 'same'), true);
  assert.equal(begin('role-a').unchanged(node, 'changed'), false);
  assert.equal(begin('role-a').unchanged({ ...node, render: () => 'same' }, 'same'), false);
  const late = begin('role-a');
  const next = begin('role-b');
  assert.equal(next.unchanged(node, 'same'), false);
  next.commit();
  late.commit();
  assert.equal(begin('role-b').unchanged(node, 'same'), true);
  assert.equal(begin('role-a').unchanged(node, 'same'), false);
});

test('点名合批期间的旁人闲聊不能把插件召回目标换成旁人，沉默不记为发言', async () => {
  const seen = [];
  await withBridge({
    globals: { createPluginKernel: recordingKernel(seen) },
    scheduling: { ...QUIET, batch: { directMs: 500 } },
  }, async h => {
    await h.handleIncoming('group', '456', atEvent(8201, '周末计划有变化吗'), h.cfg);
    await h.handleIncoming('group', '456', groupEvent(8202, '下午还有个会', 456), h.cfg);
    await waitFor(() => h.calls.prompts.length > 0);
    assert.equal(seen[0].trigger.author.id, '123');
    assert.equal(seen[0].trigger.messageId, '8201');
    assert.equal(h.getSocialV2State(KEY).pace?.lastSpokeAt ?? 0, 0);
    h.recordSentMessagesV2(KEY, ['我看看']);
    assert.ok(h.getSocialV2State(KEY).pace.lastSpokeAt > 0);
  });
});

test('群内实际发言后，无点名的同一人补充可触发一次增量，保留原作者', async () => {
  const seen = [];
  await withBridge({
    globals: { createPluginKernel: recordingKernel(seen) },
    scheduling: { ...QUIET, presence: { joinMs: 60, followMs: 60000 } },
  }, async h => {
    const room = h.getSocialV2State(KEY);
    await h.handleIncoming('group', '456', atEvent(8300, '这周末有空吗'), h.cfg);
    await waitFor(() => h.calls.prompts.length === 1 && h.turns.get(KEY));
    assert.equal(room.currentSpeaker, '123');
    h.recordSentMessagesV2(KEY, ['周末可以']);
    h.turns.finish(KEY, { terminal: 'replied' });
    const until = h.wakeScheduler.stateOf(KEY).observeUntil;
    room.lastAmbientAt = Date.now();
    assert.ok(h.wakeScheduler.isReplyFollow(KEY, '123'));
    await h.handleIncoming('group', '456', groupEvent(8301, '那改成周日下午吧'), h.cfg);
    await h.handleIncoming('group', '456', groupEvent(8302, '有人打球吗', 456), h.cfg);
    await waitFor(() => h.calls.prompts.length === 2 && h.turns.get(KEY));
    assert.equal(seen[1].trigger.author.id, '123');
    assert.equal(seen[1].trigger.messageId, '8301');
    assert.equal(h.wakeScheduler.isReplyFollow(KEY, '123'), false);
    h.turns.finish(KEY, { terminal: 'silent' });
    assert.equal(h.wakeScheduler.stateOf(KEY).state, 'observing');
    assert.equal(h.wakeScheduler.stateOf(KEY).observeUntil, until);
    assert.ok(room.lastAmbientAt, '让原发言人接话不能同时放开其他闲聊的回看间隔');
    assert.equal(h.calls.prompts.length, 2);
  });
});
