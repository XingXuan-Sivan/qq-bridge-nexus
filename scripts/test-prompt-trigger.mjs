// 唤醒取数阶段（提示词节点的 `prepare`）拿到的「触发消息」：
//   ① 消息驱动的唤醒把这条消息交给节点（含取消信号）；
//   ② 时钟与主动唤醒没有触发消息——给 null，也不碰上一条；
//   ③ 一次唤醒只消费一条：没有新消息的下一枪是 null，新消息才有新值；
//   ④ 取数期间会话退役，取消信号立即生效，不必等满预算；
//   ⑤ 端到端：真内核里的插件节点 `prepare` 收到同一份投影。
//
// ①②③④ 用记录桩内核（测的是桥接有没有把东西递下去），⑤ 用真内核 + 夹具插件。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import { createPluginKernel } from '../src/plugins/kernel.mjs';

const KEY = 'qq:group:456';
// 触发面只留「被 @ / 积压」，合批窗口开 1 秒：测试用显式唤醒，不等窗口。
const QUIET = {
  trigger: { events: { atMention: true, keywords: [], backlog: true } },
  batch: { quietMs: 1000, maxWaitMs: 1000 },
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
    personaResolve: () => null,
    personaWarm: async () => null,
    taskTypes: () => [],
    hasTaskType: () => false,
    validateTaskType: () => null,
    runTaskType: async () => ({ status: 'sent' }),
    status: () => ({ enabled: true, plugins: [] }),
    shutdown: async () => {},
    personaProviders: () => [],
    personaProviderById: () => null,
    personaProvider: () => null,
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
    // 被 @ 是直接档：不攒批，立刻开回合，走的就是生产里那条路。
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
  prompt: { blocks: [{ id: 'trigprobe', label: '触发探针', when: { profiles: ['wake'] } }] },
};

const PROBE_INDEX = `
export function activate(ctx) {
  ctx.prompt.register({
    id: 'trigprobe',
    label: '触发探针',
    when: { profiles: ['wake'] },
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
      return 'probe-data';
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
    });
  } finally {
    delete globalThis.__NEXUS_TRIGGER_SEEN__;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
