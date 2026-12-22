// 出站分链单测：用可控 deliver 验证「会话内保序 / 跨会话不互相阻塞 / 平台级限速 / 失败回灌」。
//
// 这里不打桩时间：分链的正确性恰恰体现在真实调度下，注入一个假时钟会把
// 「一个会话挂住时另一个会话还能不能动」测没。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createOutbox, planOutboundMessages } from '../src/outbox/index.mjs';

const tick = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

function recordingDeliver({ hangKeys = new Set(), failKeys = new Set(), onStart } = {}) {
  const starts = [];
  const deliver = async (job) => {
    starts.push({ key: job.key, at: Date.now(), text: job.step?.segments?.[0]?.data?.text ?? null });
    onStart?.(job);
    if (hangKeys.has(job.key)) await new Promise(() => {});
    if (failKeys.has(job.key)) throw new Error(`模拟失败：${job.key}`);
    return { messageId: starts.length };
  };
  return { deliver, starts };
}

test('句柄同步返回，会话内按顺序投递', async () => {
  const { deliver, starts } = recordingDeliver();
  const outbox = createOutbox({ deliver, minGapMsOf: () => 0 });
  const result = outbox.say('qq:group:1', { messages: ['第一句', '第二句\n第三句'] });
  assert.equal(result.ok, true);
  assert.equal(result.queued, true);
  assert.match(result.handle, /^out_/);
  assert.equal(result.steps, 3);
  // 句柄回来时还没有任何一次平台调用。
  assert.equal(starts.length, 0);
  await outbox.flush();
  assert.deepEqual(starts.map((row) => row.text), ['第一句', '第二句', '第三句']);
  assert.deepEqual(outbox.stats(), {
    queued: 1, inflight: 0, done: 1, failed: 0,
    perKey: { 'qq:group:1': { queued: 1, inflight: 0, done: 1, failed: 0 } },
  });
});

test('whenIdle：队列空时立刻兑现，有方案时等排空，途中新方案一起等', async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const sent = [];
  const outbox = createOutbox({
    deliver: async ({ step }) => { sent.push(step?.text ?? step?.kind ?? 'x'); },
    minGapMsOf: () => 0,
    sleep,
  });
  // ① 空队列：下一个微任务就兑现。
  let idleCount = 0;
  await outbox.whenIdle('k').then(() => { idleCount += 1; });
  assert.equal(idleCount, 1);

  // ② 有方案在跑：不兑现，直到整条方案结束。
  const first = outbox.enqueue('k', [
    { kind: 'text', text: '一', delayMs: 0, run: async () => { await sleep(20); sent.push('一'); } },
    { kind: 'text', text: '二', delayMs: 20, run: async () => { sent.push('二'); } },
  ]);
  let done = false;
  const idle = outbox.whenIdle('k').then(() => { done = true; });
  await sleep(5);
  assert.equal(done, false, '还在投递时不能算空闲');
  await first;
  await idle;
  assert.equal(done, true);
  assert.deepEqual(sent, ['一', '二']);

  // ③ 等的过程中又排了新方案：要等新的链尾，不能提前兑现。
  sent.length = 0;
  const second = outbox.enqueue('k', [{ run: async () => { await sleep(15); sent.push('三'); } }]);
  let done2 = false;
  const idle2 = outbox.whenIdle('k').then(() => { done2 = true; });
  const third = outbox.enqueue('k', [{ run: async () => { await sleep(15); sent.push('四'); } }]);
  await sleep(10);
  assert.equal(done2, false, '新入链的方案也算进来');
  await Promise.all([second, third, idle2]);
  assert.deepEqual(sent, ['三', '四']);
});

test('一个会话挂住时，另一个会话照常发完', async () => {
  const { deliver, starts } = recordingDeliver({ hangKeys: new Set(['qq:group:A']) });
  const outbox = createOutbox({ deliver, minGapMsOf: () => 0 });
  outbox.say('qq:group:A', { messages: ['A1', 'A2'] });
  // A 的第一条永远不返回；B 必须能在它后面插队完成。
  await tick(20);
  const b = outbox.enqueue('qq:group:B', [{ kind: 'text', segments: [{ type: 'text', data: { text: 'B1' } }] }]);
  const done = await Promise.race([b.then(() => 'done'), tick(1000).then(() => 'timeout')]);
  assert.equal(done, 'done');
  assert.deepEqual(starts.map((row) => row.key), ['qq:group:A', 'qq:group:B']);
  const stats = outbox.stats();
  assert.equal(stats.perKey['qq:group:B'].done, 1);
  assert.equal(stats.perKey['qq:group:A'].inflight, 1);
  assert.equal(stats.inflight, 1);
});

test('同一平台两条消息之间保持最小间隔（不同会话也受平台链约束）', async () => {
  const { deliver, starts } = recordingDeliver();
  const outbox = createOutbox({ deliver, minGapMsOf: () => 80 });
  outbox.say('qq:group:A', { messages: ['a'] });
  outbox.say('qq:group:B', { messages: ['b'] });
  await outbox.flush();
  assert.equal(starts.length, 2);
  const gap = starts[1].at - starts[0].at;
  assert.ok(gap >= 70, `平台链间隔应 ≥80ms，实际 ${gap}ms`);
});

test('失败走 onFailure 回灌，且不影响其它会话', async () => {
  const failures = [];
  const { deliver } = recordingDeliver({ failKeys: new Set(['qq:group:bad']) });
  const outbox = createOutbox({ deliver, minGapMsOf: () => 0, onFailure: (row) => failures.push(row) });
  outbox.say('qq:group:bad', { messages: ['发不出去'] }, { handle: 'out_fixed', plan: { messages: ['发不出去'] } });
  outbox.say('qq:group:good', { messages: ['正常'] });
  await outbox.flush();
  assert.equal(failures.length, 1);
  assert.equal(failures[0].key, 'qq:group:bad');
  assert.equal(failures[0].handle, 'out_fixed');
  assert.equal(failures[0].error.message, '模拟失败：qq:group:bad');
  assert.deepEqual(failures[0].plan, { messages: ['发不出去'] });
  const stats = outbox.stats();
  assert.equal(stats.failed, 1);
  assert.equal(stats.perKey['qq:group:good'].done, 1);
});

test('未配置失败回调时只打印一次句柄，不回显异常正文', async () => {
  const logs = [];
  const { deliver } = recordingDeliver({ failKeys: new Set(['test:group:bad']) });
  const outbox = createOutbox({ deliver, log: line => logs.push(line) });
  const { handle } = outbox.say('test:group:bad', { messages: ['私密内容'] });
  await outbox.flush();
  assert.equal(logs.length, 1);
  assert.ok(logs[0].includes(handle));
  assert.doesNotMatch(logs[0], /模拟失败|test:group:bad|私密内容/);
});

test('分条规划：换行分条、超长按句读切、半句合并（默认关）、条间按三种节奏计时', () => {
  const policy = { maxMessageChars: 10, gapMs: { min: 100, max: 1100 }, longGapProbability: 0 };
  const plan = planOutboundMessages(['第一行\n第二行'], policy, { random: () => 0 });
  assert.deepEqual(plan.items.map((row) => row.text), ['第一行', '第二行']);
  assert.equal(plan.items[0].delayMs, 0);
  assert.equal(plan.items[1].delayMs, 0, '随机落在连发那侧就不停顿');
  // 0.9 落在普通停顿那侧：100 + 1000 × 0.9。
  const paused = planOutboundMessages(['第一行\n第二行'], policy, { random: () => 0.9 });
  assert.equal(paused.items[1].delayMs, 1000);
  // 长间隔：5–10 秒，随机 0 取到下限。
  const longGap = planOutboundMessages(['第一行\n第二行'], { ...policy, longGapProbability: 1 }, { random: () => 0 });
  assert.equal(longGap.items[1].delayMs, 5000);

  const long = planOutboundMessages(['一'.repeat(25)], policy, { random: () => 0 });
  assert.deepEqual(long.items.map((row) => row.text.length), [10, 10, 5]);

  // 默认不合并：模型换行分条是明确意图，别替它拼回去。
  const defaultSplit = planOutboundMessages(['这是哪个番的', '表情包？'], { ...policy, maxMessageChars: 500 }, { random: () => 0 });
  assert.equal(defaultSplit.items.length, 2);
  assert.deepEqual(defaultSplit.merges, []);

  // 显式开 mergeHalves 才走半句合并。
  const split = planOutboundMessages(['这是哪个番的', '表情包？'], { ...policy, maxMessageChars: 500, mergeHalves: true }, { random: () => 0 });
  assert.equal(split.items.length, 1);
  assert.equal(split.items[0].text, '这是哪个番的表情包？');
  assert.deepEqual(split.merges, [{ prev: '这是哪个番的', next: '表情包？' }]);
});

test('打字提示由能力位决定：平台声明了就先发「正在输入」，没声明就只保留节奏延迟', async () => {
  // QQ 没有「正在输入」这个能力，所以线上它永远不会被调用；这里证明的是
  // 「钩子本身是通的」——将来接入有 typing 的平台，能力位一开就自动生效。
  const typing = [];
  const { deliver, starts } = recordingDeliver();
  const outbox = createOutbox({
    deliver,
    minGapMsOf: () => 0,
    typingOf: () => true,
    sendTyping: async (job) => typing.push({ key: job.key, at: Date.now(), started: starts.length }),
  });
  outbox.say('qq:group:T', { messages: ['第一段', '第二段'] });
  await outbox.flush();
  assert.equal(typing.length, 2, '每条文本各一次「正在输入」');
  assert.deepEqual(typing.map((row) => row.started), [0, 1], '必须在该条真正发出之前');
  assert.equal(starts.length, 2);

  const silentTyping = [];
  const quiet = createOutbox({
    deliver: recordingDeliver().deliver,
    minGapMsOf: () => 0,
    typingOf: () => false,
    sendTyping: async (job) => silentTyping.push(job),
  });
  quiet.say('qq:group:Q', { messages: ['一段'] });
  await quiet.flush();
  assert.equal(silentTyping.length, 0, '平台没声明 typing 就不该调用');
});

test('长文切分：不同上限下都不丢字、不改序、单条不超上限', () => {
  const text = '今天群里好安静啊，不过也正常，下午大家都在忙。晚饭后应该就热闹了！你觉得呢？' +
    '我先去把稿子改完，回来再看你们聊到哪了。要是有人问起调度那件事，就说还在改，别催。';
  // 上限越小，切的刀数越多；但把结果拼回去必须还是原文。
  for (const maxChars of [12, 30, 80, 500]) {
    const plan = planOutboundMessages([text], { maxMessageChars: maxChars, gapMs: { min: 0, max: 0 } });
    assert.ok(plan.items.length >= 1);
    for (const row of plan.items) assert.ok(row.text.length <= maxChars, `单条 ${row.text.length} 超过 ${maxChars}`);
    assert.equal(plan.items.map((row) => row.text).join(''), text, `maxChars=${maxChars} 拼不回原文`);
  }
});
