// 不常变的大块只在变化时完整注入（黑话表、表情包策略、平台机制说明、语感提示词）。全部离线、假数据。
//   ① 模块：指纹、第一次完整、没变只给一行、内容变 / 会话换 / 满 N 次 / 满 M 小时 / forget 后重新完整、持久化 0600 不存内容；
//   ② 端到端：第一次唤醒完整给 → 第二次只给一行 → 改了表情说明重新完整给；引导唤醒总是完整；
//      群规则照样每次都在；没有计划的旧调用方（测试里直接 buildWakePromptV2）照旧完整给。
//   ③ 平台机制说明按通道投递、语感提示词按台账复用、策略与开关可回滚。
//   ④ 台账：一次唤醒落一行（字数 + 投递方式），读口回 24h 统计，超过阈值只告警不裁。
//   ⑤ 压缩：桥接请求与平台通知（compaction 事件）共用一个失效出口。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { blockFingerprint, createBlockTracker, BLOCK_REFS } from '../src/prompt-blocks.js';
import './fixtures/session-grammar.mjs'; // delivered() 用 parseKey 校验会话 key，纯模块测试要自己登记文法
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
    tr.delivered(GROUP, 's1', { mechanics: { track: false, fp: 'x' }, style: null });
    take('sticker', 'X');
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.ok(!fs.readFileSync(file, 'utf8').includes('黑话'), '不存内容');
    assert.equal(createBlockTracker({ file, now: () => t }).decide(GROUP, 's1', 'sticker', 'X').full, false, '重启后读回');
    assert.equal(blockFingerprint('a'), blockFingerprint('a'));
    // 折叠行只说「没变」与「怎么取回」，不写工具参数语法（那是 <actions> 的职责）。
    assert.match(BLOCK_REFS.slang, /需要时用 slang 查/);
    assert.match(BLOCK_REFS.mechanics, /完整内容用 admin 查/);
    assert.match(BLOCK_REFS.style, /完整内容用 admin 查/);
    assert.ok(!/op=|section=/.test(BLOCK_REFS.slang + BLOCK_REFS.mechanics + BLOCK_REFS.style));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('② 端到端：完整 → 一行 → 改了重新完整；引导总完整；群规则每次都在', async () => {
  const stickers = [{ id: 'st1', resId: 'st1', url: 'https://public.invalid/a.png', md5: 'st1', desc: '开心小猫', localNote: '', tags: ['开心'], usage: '' }];
  const h = await bridgeHarness({ files: { 'state/stickers.json': stickers }, config: { socialV2: { sticker: { enabled: true, syncTtlMs: 3600000 } } }, behavior: { sticker: { enabled: true, nudgeChance: 1 } } });
  try {
    h.setMode('reserved2');
    const sid = await h.ensureSession(GROUP);
    h.roleRefresh.markSeen(GROUP, sid, h.currentRoleFingerprintV2());
    h.localMemory.add({ key: GROUP, category: 'rule', content: '本群语气软一点' });
    const last = () => promptText(h.calls.prompts.filter((p) => p.sessionId === sid).at(-1));

    await h.deliverPrompt(GROUP, '', { wakeReason: 'atMention' });
    assert.match(last(), /【表情包】收藏里有 1 个表情/, '首轮给完整机制');
    assert.match(last(), /- 发：想配一张时/, '许可常驻：机制每轮都在');
    assert.match(last(), /- 表情：对方刚发来表情/, 'p=100 每轮都提');
    await h.deliverPrompt(GROUP, '', { wakeReason: 'atMention' });
    assert.ok(last().includes(BLOCK_REFS.sticker), '稳定部分没变就给一行引用');
    assert.equal(last().includes('【表情包】收藏里有'), false, '不再重复整段机制');
    assert.equal(last().includes('- 可用表情：'), false, '参考名字跟着稳定段一起折叠');
    assert.ok(last().includes('本群语气软一点'), '群规则每次都在');

    // 新人收藏进库：稳定部分变了，重新完整给。
    h.getStickerEntries().push({ id: 'st2', resId: 'st2', url: 'https://public.invalid/b.png', md5: 'st2', desc: '无语', localNote: '', tags: [], usage: '' });
    await h.deliverPrompt(GROUP, '', { wakeReason: 'atMention' });
    assert.match(last(), /【表情包】收藏里有 2 个表情/, '库变了，数字跟着变');

    h.promptBlocks.forget(GROUP);
    await h.deliverPrompt(GROUP, '', { wakeReason: 'bootstrap' });
    assert.match(last(), /【表情包】/, '引导唤醒照旧给');

    assert.match(h.buildWakePromptV2(GROUP, 'atMention'), /【表情包】/, '没有计划的调用方照旧给');
  } finally { await h.close(); }
});

test('③ 语感提示词按台账复用、策略与开关可回滚', async () => {
  const h = await bridgeHarness({});
  try {
    h.setMode('reserved2');
    h.state.profiles[GROUP] = { behavior: 'social-v2' };
    const sid = await h.ensureSession(GROUP);
    const full = h.stylePromptTextFor(GROUP);
    assert.ok(full.length > 0, '平台目录里有语感提示词正文');
    const last = () => promptText(h.calls.prompts.filter((p) => p.sessionId === sid).at(-1));

    await h.deliverPrompt(GROUP, '', { wakeReason: 'atMention' });
    assert.ok(last().includes(full), '首轮给完整语感提示词');
    assert.equal(h.promptBlocks.get(GROUP)?.blocks?.style?.fp?.length, 16, '语感提示词记了账');

    await h.deliverPrompt(GROUP, '', { wakeReason: 'atMention' });
    assert.ok(last().includes(BLOCK_REFS.style), '第二轮只给一行引用');
    assert.ok(!last().includes(full), '不再重复整段');

    // 压缩后：台账清空，下一轮重新完整给。
    h.promptBlocks.forget(GROUP);
    await h.deliverPrompt(GROUP, '', { wakeReason: 'atMention' });
    assert.ok(last().includes(full), '台账清空后重新给全文');

    // 回滚到每轮全量：正文每轮都在，且不再记账。
    h.cfg.behaviorPrompt = { injection: 'full' };
    h.promptBlocks.forget(GROUP);
    await h.deliverPrompt(GROUP, '', { wakeReason: 'atMention' });
    assert.ok(last().includes(full));
    assert.equal(h.promptBlocks.get(GROUP)?.blocks?.style, undefined, '全量注入不记账');

    // 关掉：正文与引用行都不再出现。
    h.cfg.behaviorPrompt = { injection: 'off' };
    await h.deliverPrompt(GROUP, '', { wakeReason: 'atMention' });
    assert.ok(!last().includes(full));
    assert.ok(!last().includes(BLOCK_REFS.style));
  } finally { await h.close(); }
});

test('④ 台账：一次唤醒落一行（字数 + 投递方式），读口回 24h 统计，超阈值只告警不裁', async () => {
  // 阈值压到 1 字：每一轮都必定越线，用来钉住「越线不改文本」。
  const h = await bridgeHarness({ config: { limits: { promptBlocks: { total: 1 } } } });
  try {
    h.setMode('reserved2');
    h.state.profiles[GROUP] = { behavior: 'social-v2' };
    const sid = await h.ensureSession(GROUP);
    const styleFull = h.stylePromptTextFor(GROUP);
    const last = () => promptText(h.calls.prompts.filter((p) => p.sessionId === sid).at(-1));
    const rows = () => fs.readFileSync(path.join(h.temp, 'state', 'prompt-budget.jsonl'), 'utf8')
      .trim().split('\n').map((line) => JSON.parse(line));

    await h.deliverPrompt(GROUP, '', { wakeReason: 'atMention' });
    const blockOf = (row, id) => row.blocks.find((block) => block.id === id);
    const first = rows();
    assert.equal(first.length, 1, '一次唤醒只落一行');
    assert.equal(first[0].key, GROUP);
    assert.equal(first[0].sessionId, sid);
    assert.equal(first[0].reason, 'atMention');
    assert.equal(blockOf(first[0], 'core-style').mode, 'full');
    assert.ok(first[0].total > 1, '整段总量记在台账里');
    assert.ok(last().includes(styleFull), '越线只告警，文本一个字不少');

    await h.deliverPrompt(GROUP, '', { wakeReason: 'atMention' });
    const second = rows();
    assert.equal(second.length, 2);
    assert.equal(blockOf(second[1], 'core-style').mode, 'ref', '语感提示词第二轮只给引用行');
    assert.equal(blockOf(second[1], 'core-style').chars, BLOCK_REFS.style.length, '引用行的字数就是台账里的实投字数');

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
      const styleStat = data.stats.budget.blocks.find((block) => block.id === 'core-style');
      assert.equal(styleStat.fullRate, 0.5);
    } finally { await new Promise((r) => server.close(r)); }
  } finally { await h.close(); }
});

test('⑤ 压缩：桥接请求与平台通知走同一个出口，都让台账失效', async () => {
  const h = await bridgeHarness({});
  try {
    h.setMode('reserved2');
    h.state.profiles[GROUP] = { behavior: 'social-v2' };
    const sid = await h.ensureSession(GROUP);
    const last = () => promptText(h.calls.prompts.filter((p) => p.sessionId === sid).at(-1));

    await h.deliverPrompt(GROUP, '', { wakeReason: 'atMention' });
    assert.ok(h.promptBlocks.get(GROUP)?.blocks?.style, '首轮记了账');
    // 真机上压缩发生在回合之间：先把这一轮收掉，否则「回合在飞」会（正确地）挡住压缩。
    h.turns.settle(GROUP, { terminal: 'replied', via: 'explicit' });

    // ① 桥接请求的压缩：compactSession 回执成功 → 台账清空。
    const compacted = await h.compactConversation(GROUP, '测试压缩');
    assert.equal(compacted.ok, true, compacted.error);
    assert.equal(h.promptBlocks.get(GROUP), null, '压缩成功后台账必须清空');

    // ② 平台自发的压缩：适配器翻成 compaction 事件，先 in_progress 不清、completed 清。
    await h.deliverPrompt(GROUP, '', { wakeReason: 'atMention' });
    assert.ok(h.promptBlocks.get(GROUP)?.blocks?.style, '重新记账');
    assert.equal(h.noteAgentCompactionEvent({ kind: 'compaction', sessionId: sid, status: 'in_progress' }), true, '事件被消费');
    assert.ok(h.promptBlocks.get(GROUP)?.blocks?.style, 'in_progress 不清台账：历史还没被替换');
    h.noteAgentCompactionEvent({ kind: 'compaction', sessionId: sid, status: 'completed', compactionId: 'cmp_1' });
    assert.equal(h.promptBlocks.get(GROUP), null, 'completed 清台账');

    // ③ 清空后下一轮重新完整给，而不是继续拿引用行。
    await h.deliverPrompt(GROUP, '', { wakeReason: 'atMention' });
    assert.ok(last().includes(h.stylePromptTextFor(GROUP)), '压缩后重新完整给');

    // ④ 与本轮无关的事件不消费。
    assert.equal(h.noteAgentCompactionEvent({ kind: 'text', sessionId: sid }), false);
  } finally { await h.close(); }
});

