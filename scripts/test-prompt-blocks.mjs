// 不常变的大块只在变化时完整注入（黑话表、表情包策略、平台话术、行为提示词）。全部离线、假数据。
//   ① 模块：指纹、第一次完整、没变只给一行、内容变 / 会话换 / 满 N 次 / 满 M 小时 / forget 后重新完整、持久化 0600 不存内容；
//   ② 端到端：第一次唤醒完整给 → 第二次只给一行 → 改了表情说明重新完整给；引导唤醒总是完整；
//      群规则照样每次都在；没有计划的旧调用方（测试里直接 buildWakePromptV2）照旧完整给。
//   ③ 平台话术按通道投递、行为提示词按台账复用、策略与开关可回滚。
//   ④ 台账：一次唤醒落一行（字数 + 投递方式），读口回 24h 统计，超过阈值只告警不裁。
//   ⑤ 压缩：桥接请求与平台通知（compaction 事件）共用一个失效出口。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { blockFingerprint, createBlockTracker, BLOCK_REFS } from '../src/prompt-blocks.js';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const GROUP = 'qq:group:456';
const promptText = (p) => (Array.isArray(p?.content) ? p.content.map((c) => String(c?.text ?? '')).join('\n') : '');

const CONSOLE = { 'x-console-token': 'fixture-console-token' };
function call(port, pathname, { method = 'GET', body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers: { 'content-type': 'application/json', ...CONSOLE } }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(data); } catch {} resolve({ status: res.statusCode, json, body: data }); });
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

test('① 模块', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'blocks-'));
  try {
    const file = path.join(dir, 'state', 'prompt-block-state.json');
    let t = 1000;
    const tr = createBlockTracker({ file, refresh: () => ({ every: 3, ms: 10_000 }), now: () => t });
    const A = '【黑话表】甲：乙';
    // 一次「判定 + 记账」：唤醒路径里这两步紧挨着，测试也按同一节奏走。
    const take = (name, text, sessionId = 's1') => {
      const plan = tr.decide(GROUP, sessionId, name, text);
      tr.delivered(GROUP, sessionId, { [name]: plan });
      return plan;
    };
    const d = tr.decide(GROUP, 's1', 'slang', A);
    assert.equal(d.full, true, '第一次完整');
    assert.equal(d.delivery, 'full');
    tr.delivered(GROUP, 's1', { slang: d });
    assert.equal(tr.decide(GROUP, 's1', 'slang', A).full, false, '没变只给一行');
    assert.equal(tr.decide(GROUP, 's1', 'slang', A).delivery, 'ref');
    take('slang', A);
    assert.equal(tr.decide(GROUP, 's1', 'slang', A + '改').full, true, '内容变了');
    assert.equal(tr.decide(GROUP, 's2', 'slang', A).full, true, '会话换了');
    take('slang', A);
    take('slang', A);
    assert.equal(tr.decide(GROUP, 's1', 'slang', A).full, true, '满 3 次强制完整');
    take('slang', A);
    t += 11_000;
    assert.equal(tr.decide(GROUP, 's1', 'slang', A).full, true, '满 10 秒强制完整');
    take('slang', A);
    tr.forget(GROUP);
    assert.equal(tr.decide(GROUP, 's1', 'slang', A).full, true, 'forget 后完整');
    assert.equal(tr.decide(GROUP, 's1', 'slang', '').empty, true, '没有内容');
    // 不归台账管的条目（track=false）与空条目一并跳过，不报错也不记账。
    tr.delivered(GROUP, 's1', { platform: { track: false, fp: 'x' }, behavior: null });
    take('sticker', 'X');
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.ok(!fs.readFileSync(file, 'utf8').includes('黑话'), '不存内容');
    assert.equal(createBlockTracker({ file, now: () => t }).decide(GROUP, 's1', 'sticker', 'X').full, false, '重启后读回');
    assert.equal(blockFingerprint('a'), blockFingerprint('a'));
    assert.match(BLOCK_REFS.slang, /slang（op=slang_query）/);
    assert.match(BLOCK_REFS.sticker, /act（op=list_stickers）/);
    assert.match(BLOCK_REFS.platform, /admin（op=get_prompt）/);
    assert.match(BLOCK_REFS.behavior, /section=behavior/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('② 端到端：完整 → 一行 → 改了重新完整；引导总完整；群规则每次都在', async () => {
  const stickers = [{ id: 'st1', resId: 'st1', url: 'https://public.invalid/a.png', md5: 'st1', desc: '开心小猫', localNote: '', tags: ['开心'], usage: '' }];
  const h = await bridgeHarness({ files: { 'state/stickers.json': stickers }, config: { socialV2: { sticker: { enabled: true, syncTtlMs: 3600000 } } } });
  try {
    h.setMode('reserved2');
    const sid = await h.ensureSession(GROUP);
    h.roleRefresh.markSeen(GROUP, sid, h.currentRoleFingerprintV2());
    h.localMemory.add({ key: GROUP, category: 'rule', content: '本群语气软一点' });
    const last = () => promptText(h.calls.prompts.filter((p) => p.sessionId === sid).at(-1));

    await h.deliverPrompt(GROUP, '', { wakeReason: 'atMention' });
    assert.match(last(), /【表情包策略/, '第一次完整给表情块');
    assert.ok(last().includes('开心小猫'));
    await h.deliverPrompt(GROUP, '', { wakeReason: 'atMention' });
    assert.ok(last().includes(BLOCK_REFS.sticker), '第二次只给一行');
    assert.ok(!last().includes('【表情包策略'), '不再重复整块');
    assert.ok(last().includes('本群语气软一点'), '群规则每次都在');

    h.getStickerEntries()[0].tags = ['开心', '新标签'];
    await h.deliverPrompt(GROUP, '', { wakeReason: 'atMention' });
    assert.match(last(), /【表情包策略/, '表情标签改了：重新完整给');

    h.promptBlocks.forget(GROUP);
    await h.deliverPrompt(GROUP, '', { wakeReason: 'bootstrap' });
    assert.match(last(), /【表情包策略/, '引导唤醒总是完整');

    assert.match(h.buildWakePromptV2(GROUP, 'atMention'), /【表情包策略/, '没有计划的调用方照旧完整给');
  } finally { await h.close(); }
});

test('③ 平台话术按通道投递、行为提示词按台账复用、策略与开关可回滚', async () => {
  const h = await bridgeHarness();
  try {
    h.setMode('reserved2');
    h.state.profiles[GROUP] = { capability: 'chat-v2', behavior: 'social-v2' };
    const sid = await h.ensureSession(GROUP);
    const platformFull = h.platformPromptTextFor(GROUP);
    const behaviorFull = h.behaviorPromptTextFor(GROUP);
    assert.ok(platformFull.length > 0 && behaviorFull.length > 0, '夹具里两段正文都在');
    const last = () => promptText(h.calls.prompts.filter((p) => p.sessionId === sid).at(-1));

    await h.deliverPrompt(GROUP, '', { wakeReason: 'atMention' });
    assert.ok(last().includes(platformFull), '首轮把平台话术带进历史');
    assert.ok(last().includes(behaviorFull), '首轮给完整行为提示词');
    const blocks = h.promptBlocks.get(GROUP)?.blocks ?? {};
    assert.equal(blocks.platform?.fp?.length, 16, '平台话术记了账');
    assert.equal(blocks.behavior?.fp?.length, 16, '行为提示词记了账');

    await h.deliverPrompt(GROUP, '', { wakeReason: 'atMention' });
    assert.ok(!last().includes(platformFull), 'prefix 通道：首轮之后不再重复全文');
    assert.ok(last().includes(BLOCK_REFS.platform), 'prefix 通道给引用行：全文可能已被平台压缩掉');
    assert.ok(last().includes(BLOCK_REFS.behavior), '行为提示词只给一行引用');
    assert.ok(!last().includes(behaviorFull), '不再重复整段');

    // 压缩后：台账清空，两段都要重新完整给一次。
    h.promptBlocks.forget(GROUP);
    await h.deliverPrompt(GROUP, '', { wakeReason: 'atMention' });
    assert.ok(last().includes(platformFull), '台账清空后平台话术重新带');
    assert.ok(last().includes(behaviorFull), '台账清空后行为提示词重新给全文');

    // 回滚到每轮全量：正文每轮都在，且这两段都不再记账。
    h.cfg.promptDelivery = { platform: 'full' };
    h.cfg.behaviorPrompt = { injection: 'full' };
    h.promptBlocks.forget(GROUP);
    await h.deliverPrompt(GROUP, '', { wakeReason: 'atMention' });
    assert.ok(last().includes(platformFull) && last().includes(behaviorFull));
    const rolled = h.promptBlocks.get(GROUP)?.blocks ?? {};
    assert.equal(rolled.platform, undefined, '平台话术全量不记账');
    assert.equal(rolled.behavior, undefined, '行为提示词全量不记账');

    // 行为提示词关掉：模型只按平台话术与调度信息行动。
    h.cfg.behaviorPrompt = { injection: 'off' };
    await h.deliverPrompt(GROUP, '', { wakeReason: 'atMention' });
    assert.ok(!last().includes(behaviorFull));
    assert.ok(!last().includes(BLOCK_REFS.behavior));
  } finally { await h.close(); }
});

test('④ 台账：一次唤醒落一行（字数 + 投递方式），读口回 24h 统计，超阈值只告警不裁', async () => {
  // 阈值压到 1 字：每一轮都必定越线，用来钉住「越线不改文本」。
  const h = await bridgeHarness({ config: { limits: { promptBlocks: { total: 1 } } } });
  try {
    h.setMode('reserved2');
    h.state.profiles[GROUP] = { capability: 'chat-v2', behavior: 'social-v2' };
    const sid = await h.ensureSession(GROUP);
    const behaviorFull = h.behaviorPromptTextFor(GROUP);
    const last = () => promptText(h.calls.prompts.filter((p) => p.sessionId === sid).at(-1));
    const rows = () => fs.readFileSync(path.join(h.temp, 'state', 'prompt-budget.jsonl'), 'utf8')
      .trim().split('\n').map((line) => JSON.parse(line));

    await h.deliverPrompt(GROUP, '', { wakeReason: 'atMention' });
    const first = rows();
    assert.equal(first.length, 1, '一次唤醒只落一行');
    assert.equal(first[0].key, GROUP);
    assert.equal(first[0].sessionId, sid);
    assert.equal(first[0].reason, 'atMention');
    assert.equal(first[0].mode.platform, 'full');
    assert.equal(first[0].mode.behavior, 'full');
    assert.ok(first[0].chars.total > 1, '整段总量记在台账里');
    assert.ok(last().includes(behaviorFull), '越线只告警，文本一个字不少');

    await h.deliverPrompt(GROUP, '', { wakeReason: 'atMention' });
    const second = rows();
    assert.equal(second.length, 2);
    assert.equal(second[1].mode.platform, 'ref', 'prefix 通道第二轮给引用行');
    assert.equal(second[1].mode.behavior, 'ref', '行为提示词第二轮只给引用行');
    assert.equal(second[1].chars.platform, BLOCK_REFS.platform.length, '引用行也是实投字数');
    assert.equal(second[1].chars.behavior, BLOCK_REFS.behavior.length, '引用行的字数就是台账里的实投字数');

    // 读口：投递策略、最近一轮与 24h 统计（含超阈值计数）。
    const server = h.startConsoleServer();
    if (!server.listening) await new Promise((r) => server.once('listening', r));
    const port = server.address().port;
    try {
      const res = await call(port, '/api/prompt-blocks');
      assert.equal(res.status, 200, res.body);
      const data = res.json;
      assert.equal(data.delivery.platform, 'auto');
      assert.equal(data.delivery.behaviorInjection, 'auto');
      assert.equal(data.limits.total, 1, '阈值取自配置');
      assert.equal(data.lastWake.sessionId, sid);
      assert.equal(data.stats.budget.samples, 2);
      assert.equal(data.stats.budget.overThreshold, 2, '两轮都超阈值');
      assert.equal(data.stats.budget.platform.fullRate, 0.5);
      assert.equal(data.stats.budget.behavior.fullRate, 0.5);
    } finally { await new Promise((r) => server.close(r)); }
  } finally { await h.close(); }
});

test('⑤ 压缩：桥接请求与平台通知走同一个出口，都让台账失效', async () => {
  const h = await bridgeHarness();
  try {
    h.setMode('reserved2');
    h.state.profiles[GROUP] = { capability: 'chat-v2', behavior: 'social-v2' };
    const sid = await h.ensureSession(GROUP);
    const platformFull = h.platformPromptTextFor(GROUP);
    const last = () => promptText(h.calls.prompts.filter((p) => p.sessionId === sid).at(-1));

    await h.deliverPrompt(GROUP, '', { wakeReason: 'atMention' });
    assert.ok(h.promptBlocks.get(GROUP)?.blocks?.platform, '首轮记了账');

    // ① 桥接请求的压缩：compactSession 回执成功 → 台账清空。
    const compacted = await h.compactConversation(GROUP, '测试压缩');
    assert.equal(compacted.ok, true, compacted.error);
    assert.equal(h.promptBlocks.get(GROUP), null, '压缩成功后台账必须清空');

    // ② 平台自发的压缩：适配器翻成 compaction 事件，先 in_progress 不清、completed 清。
    await h.deliverPrompt(GROUP, '', { wakeReason: 'atMention' });
    assert.ok(h.promptBlocks.get(GROUP)?.blocks?.platform, '重新记账');
    assert.equal(h.noteAgentCompactionEvent({ kind: 'compaction', sessionId: sid, status: 'in_progress' }), true, '事件被消费');
    assert.ok(h.promptBlocks.get(GROUP)?.blocks?.platform, 'in_progress 不清台账：历史还没被替换');
    h.noteAgentCompactionEvent({ kind: 'compaction', sessionId: sid, status: 'completed', compactionId: 'cmp_1' });
    assert.equal(h.promptBlocks.get(GROUP), null, 'completed 清台账');

    // ③ 清空后下一轮重新完整给，而不是继续拿引用行。
    await h.deliverPrompt(GROUP, '', { wakeReason: 'atMention' });
    assert.ok(last().includes(platformFull), '压缩后重新完整给');

    // ④ 与本轮无关的事件不消费。
    assert.equal(h.noteAgentCompactionEvent({ kind: 'text', sessionId: sid }), false);
  } finally { await h.close(); }
});
