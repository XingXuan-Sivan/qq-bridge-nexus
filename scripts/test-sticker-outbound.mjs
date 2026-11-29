// 表情协议（P2）：正文里的 `[[表情:吃瓜]]` 是发送请求，不是一条消息。
// 这里钉住四件事：标记被剥成图片、一轮只认一张、没被邀请就不发（并留痕）、
// 以及旧的两条通道（media.type=sticker、reactions sticker:）已经退场。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const KEY = 'qq:group:456';
const IMAGE = Buffer.from('89504e470d0a1a0a00000000', 'hex');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let failures = 0;

const SEND_ACTION = /\/send_(group|private)_msg$|\/send_msg$/;

async function waitFor(check, { timeoutMs = 8000, label = '条件' } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (check()) return;
    await sleep(20);
  }
  throw new Error(`等待超时：${label}`);
}

function readLedger(h) {
  const file = path.join(h.temp, 'state', 'stickers.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => {
    try { return JSON.parse(line); } catch { return null; }
  }).filter(Boolean);
}

/**
 * 每个用例一套隔离实例：fetch 桩只回网关成功，表情图片由 safeFetchBuffer 在内联时给出。
 */
async function test(name, opts, run) {
  if (typeof opts === 'function') { run = opts; opts = {}; }
  const sent = [];
  const fetchStub = async (url, init = {}) => {
    const body = (() => { try { return JSON.parse(init.body ?? '{}'); } catch { return init.body; } })();
    sent.push({ url: String(url), body });
    return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { message_id: 9001 } }) };
  };
  const h = await bridgeHarness({
    globals: {
      fetch: fetchStub,
      safeFetchBuffer: async () => ({ buffer: IMAGE }),
    },
    // 默认让邀请恒真、不限额：这几条钉的是「解析 → 剥标记 → 交给 provider」，
    // 概率与额度各自有专门的用例（见文件末尾）。
    behavior: opts.behavior ?? { sticker: { enabled: true, nudgeChance: 1 } },
    files: opts.files ?? {},
  });
  h.state.profiles[KEY].agentPreset = 'agent-default';
  const st = h.getSocialV2State(KEY);
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  const post = (route, body) => new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: server.address().port,
      path: route,
      method: 'POST',
      headers: { 'x-console-token': 'fixture-console-token', 'content-type': 'application/json', 'x-agent-token': st.agentToken },
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, json: JSON.parse(data) }); }
        catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('fixture HTTP request timed out')));
    req.end(JSON.stringify(body));
  });
  try {
    // 直发路径（没有进行中的回合）：概率与额度不参与，这里只验证「解析 → 剥标记 → 交给 provider」。
    assert.equal(h.openTurn(KEY, { operator: true }).ok, true, '先签一张本轮许可');
    await run({ h, post, sent });
    console.log('PASS', name);
  } catch (error) {
    failures++;
    console.error('FAIL', name, error.stack);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await h.close();
  }
}

await test('标记不占正文：剥掉之后文字照发，图片作为单独一条投递', async ({ h, post, sent }) => {
  const res = await post('/api/outbox/say', { key: KEY, messages: ['那我发了', '[[表情:fixture-sticker]]'] });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.deepEqual(res.json.messages, ['那我发了'], '标记不能出现在分条正文里');

  await waitFor(() => sent.some((call) => SEND_ACTION.test(call.url) && call.body.message.some((seg) => seg.type === 'image')), { label: '表情图片投出去' });
  const textCall = sent.find((call) => SEND_ACTION.test(call.url) && call.body.message.some((seg) => seg.type === 'text'));
  assert.equal(textCall?.body.message.find((seg) => seg.type === 'text')?.data?.text, '那我发了', '文字照发，标记不占正文');
  const imageCall = sent.find((call) => SEND_ACTION.test(call.url) && call.body.message.some((seg) => seg.type === 'image'));
  assert.equal(imageCall?.body.message.find((seg) => seg.type === 'image')?.data?.file, 'base64://' + IMAGE.toString('base64'), '图片走 base64 内联，不把 URL 交给网关');
  assert.equal(imageCall?.body.message.find((seg) => seg.type === 'text'), undefined, '一条消息只能是一张图，不能和文字同气泡');
  assert.deepEqual(readLedger(h).filter((row) => row.result === 'sent').map((row) => row.intent), ['fixture-sticker']);
});

await test('标记写在句子中间也认：摘掉标记，文字照发', async ({ h, post, sent }) => {
  const res = await post('/api/outbox/say', { key: KEY, messages: ['这价听着心里发毛 [[表情:fixture-sticker]]'] });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.deepEqual(res.json.messages, ['这价听着心里发毛'], '句子保留，标记摘掉');
  await waitFor(() => readLedger(h).some((row) => row.result === 'sent'), { label: '行内标记也要发图' });
  const textCall = sent.find((call) => SEND_ACTION.test(call.url) && call.body.message.some((seg) => seg.type === 'text'));
  assert.equal(textCall?.body.message.find((seg) => seg.type === 'text')?.data?.text, '这价听着心里发毛', '标记不能漏成正文');
  assert.equal(sent.filter((call) => SEND_ACTION.test(call.url) && call.body.message.some((seg) => seg.type === 'image')).length, 1);
});

await test('一轮只认一张：第二个请求被丢，台账记 repeated', async ({ h, post, sent }) => {
  const res = await post('/api/outbox/say', { key: KEY, messages: ['[[表情:fixture-sticker]]', '[[表情:另找一张]]'] });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.deepEqual(res.json.messages, []);

  await waitFor(() => readLedger(h).some((row) => row.result === 'repeated'), { label: '第二个请求落账' });
  const rows = readLedger(h);
  assert.equal(rows.filter((row) => row.result === 'repeated').length, 1);
  assert.equal(rows.find((row) => row.result === 'repeated')?.intent, '另找一张');
  assert.equal(sent.filter((call) => SEND_ACTION.test(call.url) && call.body.message.some((seg) => seg.type === 'image')).length, 1);
});

await test('旧通道退场：media.type=sticker 与 reactions sticker: 都当场拒绝', async ({ post }) => {
  const media = await post('/api/outbox/say', { key: KEY, media: { type: 'sticker', intent: 'fixture-sticker' } });
  assert.equal(media.status, 400, JSON.stringify(media.json));
  assert.match(String(media.json.error), /\[\[表情/);

  const reaction = await post('/api/outbox/say', { key: KEY, reactions: ['sticker:fixture-sticker'] });
  assert.equal(reaction.status, 400, JSON.stringify(reaction.json));
  assert.match(String(reaction.json.error), /poke/);
});

await test('提醒概率 0 也照发：提醒只管说不说，不管许可', { behavior: { sticker: { enabled: true, nudgeChance: 0 } } }, async ({ h, post, sent }) => {
  const res = await post('/api/outbox/say', { key: KEY, messages: ['嗯', '[[表情:fixture-sticker]]'] });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.deepEqual(res.json.messages, ['嗯'], '标记不进正文');
  await waitFor(() => readLedger(h).some((row) => row.result === 'sent'), { label: '没有提醒也照发' });
  assert.equal(readLedger(h).find((row) => row.result === 'sent')?.intent, 'fixture-sticker');
  assert.equal(sent.filter((call) => SEND_ACTION.test(call.url) && call.body.message.some((seg) => seg.type === 'image')).length, 1);
});

const SAMPLE_LIB = {
  'state/stickers.json': [
    { id: 's1', resId: 's1', url: 'https://public.invalid/1.png', md5: 's1', desc: '吃瓜' },
    { id: 's2', resId: 's2', url: 'https://public.invalid/2.png', md5: 's2', desc: '摸鱼' },
    { id: 's3', resId: 's3', url: 'https://public.invalid/3.png', md5: 's3', desc: '笑死' },
  ],
};

await test('提示词里给几张参考：按配置随机抽', {
  behavior: { sticker: { enabled: true, nudgeChance: 1, samplePerTurn: 2 } },
  files: SAMPLE_LIB,
}, async ({ h }) => {
  const block = h.stickerBlockTextV2(KEY);
  assert.match(block, /【表情包】收藏里有 3 个表情/);
  const line = block.split('\n').find((item) => item.startsWith('- 可用表情：'));
  assert.ok(line, '要列出参考名字');
  assert.equal(line.split('：')[1].split('。')[0].split('、').length, 2, '按 samplePerTurn 抽 2 条');
  assert.match(line, /它们是从表情库随机抽的/);
  for (const label of line.split('：')[1].split('。')[0].split('、')) {
    assert.ok(['吃瓜', '摸鱼', '笑死'].includes(label), `参考名字来自库：${label}`);
  }
  const nudge = block.split('\n').find((item) => item.startsWith('- 提醒：'));
  assert.match(nudge ?? '', /这一轮可以配一张表情，比如 \[\[表情:(吃瓜|摸鱼|笑死)\]\]。/, '提醒行带一个当轮参考当例子');
});

await test('参考上限 0 就不列名字：只留协议', {
  behavior: { sticker: { enabled: true, nudgeChance: 1, samplePerTurn: 0 } },
  files: SAMPLE_LIB,
}, async ({ h }) => {
  const block = h.stickerBlockTextV2(KEY);
  assert.equal(block.includes('- 可用表情：'), false);
  assert.match(block, /- 发：/, '协议本身还在');
});

await test('参考名单按轮滚动：同一轮不重抽，过了 N 轮换一批', {
  behavior: { sticker: { enabled: true, nudgeChance: 1, samplePerTurn: 2, sampleEveryWakes: 2 } },
  files: SAMPLE_LIB,
}, async ({ h }) => {
  const first = h.stickerBlockTextV2(KEY);
  assert.equal(h.stickerBlockTextV2(KEY), first, '同一轮里指纹与渲染取的是同一批');
  const state = h.getSocialV2State(KEY);
  state.stickerWakes = 2;
  h.stickerBlockTextV2(KEY);
  assert.equal(state.stickerSample.wake, 2, '到点重抽，缓存记下新一轮的起点');
  assert.equal(state.stickerSample.values.length, 2, '换批也照 samplePerTurn 抽');
});

await test('没配上：留痕，并在下一轮唤醒提醒一次', async ({ h }) => {
  const rows = await h.serveStickerTextV2(KEY, [{ intent: '这个库里没有' }]);
  assert.equal(rows[0].result, 'miss');
  assert.equal(readLedger(h).filter((row) => row.result === 'miss').length, 1, '没配上要落台账');
  assert.ok(h.getSocialV2State(KEY).stickerMissPending, '记下待提醒的意图');
  const first = h.buildWakePromptV2(KEY, 'message');
  const text = typeof first === 'string' ? first : first?.text ?? '';
  assert.match(text, /上次想配「这个库里没有」没配上/);
  const second = h.buildWakePromptV2(KEY, 'message');
  const again = typeof second === 'string' ? second : second?.text ?? '';
  assert.equal(again.includes('上次想配'), false, '只提醒一次，不反复念');
});

if (failures) { console.error(`\n${failures} 个用例失败`); process.exit(1); }
console.log('\n表情出站协议：全部通过');
