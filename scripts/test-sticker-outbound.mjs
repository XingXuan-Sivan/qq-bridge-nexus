// 发表情：模型单独调 sticker（op=send_sticker），当场拿到「发了 / 没配上」。
// 这里钉住四件事：命中就发一条表情消息、没配上就当场回候选不发东西、
// 提醒开关只影响提示词、旧的「正文写 [[表情:…]]」通道已经不存在。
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

const LIB = {
  'state/stickers.json': [
    { id: 's1', resId: 's1', url: 'https://public.invalid/1.png', md5: 's1', desc: '吃瓜' },
    { id: 's2', resId: 's2', url: 'https://public.invalid/2.png', md5: 's2', desc: '摸鱼' },
    { id: 's3', resId: 's3', url: 'https://public.invalid/3.png', md5: 's3', desc: '笑死' },
  ],
};

async function waitFor(check, { timeoutMs = 8000, label = '条件' } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (check()) return;
    await sleep(20);
  }
  throw new Error(`等待超时：${label}`);
}

function readLedger(h) {
  if (!h?.temp) return [];
  const file = path.join(h.temp, 'state', 'stickers.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => {
    try { return JSON.parse(line); } catch { return null; }
  }).filter(Boolean);
}

/** 每个用例一套隔离实例：fetch 桩只回网关成功，图片字节由 safeFetchBuffer 在内联时给出。 */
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
    // 网关回执：表情库同步拿到的就是文件里那三张，动作成功、其它动作给空数据。
    botRequest: async (action) => (action === 'sticker.list'
      ? { status: 'ok', retcode: 0, data: LIB['state/stickers.json'].map((item) => ({ emoji_id: item.id, url: item.url, desc: item.desc })) }
      : { status: 'ok', retcode: 0, data: {} }),
    behavior: opts.behavior ?? { sticker: { enabled: true, nudgeChance: 1 } },
    files: { ...LIB, ...(opts.files ?? {}) },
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
  const act = (op, args = {}) => post('/api/socialV2/act', { key: KEY, group: 'sticker', op, args, token: st.agentToken });
  try {
    assert.equal(h.openTurn(KEY, { operator: true }).ok, true, '先签一张本轮许可');
    await run({ h, post, act, sent, st });
    console.log('PASS', name);
  } catch (error) {
    failures++;
    console.error('FAIL', name, error.stack);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await h.close();
  }
}

await test('发表现：命中就发一条表情消息，台账记 sent', async ({ h, act, sent }) => {
  const res = await act('send_sticker', { ref: '吃瓜' });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.ok, true, JSON.stringify(res.json));
  assert.match(String(res.json.text), /已发送表情/);

  await waitFor(() => sent.some((call) => SEND_ACTION.test(call.url) && call.body.message.some((seg) => seg.type === 'image')), { label: '表情投出去' });
  const imageCall = sent.find((call) => SEND_ACTION.test(call.url) && call.body.message.some((seg) => seg.type === 'image'));
  const image = imageCall.body.message.find((seg) => seg.type === 'image');
  assert.equal(image.data.file, `base64://${IMAGE.toString('base64')}`, '图片走 base64 内联，不把 URL 交给网关');
  assert.equal(image.data.sub_type, 1, '表情要带 sub_type=1，否则客户端当成普通图片');
  assert.equal(imageCall.body.message.some((seg) => seg.type === 'text'), false, '表情单独一条，不和文字同气泡');
  assert.deepEqual(readLedger(h).filter((row) => row.result === 'sent').map((row) => row.entryId), ['s1']);
});

await test('发表现：没配上就当场回候选，不发任何消息', async ({ h, act, sent }) => {
  const res = await act('send_sticker', { ref: '完全不知所云' });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.ok, false);
  assert.equal(res.json.miss, true, '同轮告诉模型没配上');
  assert.match(String(res.json.text), /表情库里没有/);
  await sleep(100);
  assert.equal(sent.filter((call) => SEND_ACTION.test(call.url)).length, 0, '没配上就什么都不发');
  assert.equal(readLedger(h).filter((row) => row.result === 'miss').length, 1, '没配上要落台账');
});

await test('提醒概率 0 也照发：提醒只管说不说，不管许可', { behavior: { sticker: { enabled: true, nudgeChance: 0 } } }, async ({ act, sent }) => {
  const res = await act('send_sticker', { ref: '吃瓜' });
  assert.equal(res.json.ok, true, JSON.stringify(res.json));
  await waitFor(() => sent.some((call) => SEND_ACTION.test(call.url) && call.body.message.some((seg) => seg.type === 'image')), { label: '没有提醒也照发' });
});

await test('旧通道退场：media.type=sticker 与 reactions sticker: 都当场拒绝', async ({ post }) => {
  const media = await post('/api/outbox/say', { key: KEY, media: { type: 'sticker', intent: 'fixture-sticker' } });
  assert.equal(media.status, 400, JSON.stringify(media.json));

  const reaction = await post('/api/outbox/say', { key: KEY, reactions: ['sticker:fixture-sticker'] });
  assert.equal(reaction.status, 400, JSON.stringify(reaction.json));
  assert.match(String(reaction.json.error), /poke/);

  const marked = await post('/api/outbox/say', { key: KEY, messages: ['[[表情:东西]]'] });
  assert.equal(marked.status, 200, '标记不再是协议，按普通文字发');
  assert.deepEqual(marked.json.messages, ['[[表情:东西]]']);
});

await test('提示词：发行指向 sticker（op=send_sticker），提醒行不带标记', { behavior: { sticker: { enabled: true, nudgeChance: 1 } } }, async ({ h }) => {
  const block = h.stickerBlockTextV2(KEY);
  assert.match(block, /- 发：想配一张时，单独调 sticker（op=send_sticker）/);
  assert.equal(block.includes('[[表情:'), false, '正文标记已经不存在');
  const nudge = block.split('\n').find((item) => item.startsWith('- 表情包发送提醒：')) ?? '';
  assert.match(nudge, /就用 sticker（op=send_sticker） 主动发送。按照概率（1）本轮应当发送表情包/);
  assert.equal(nudge.includes('[['), false);
});

await test('提示词里给几张参考：按配置随机抽', { behavior: { sticker: { enabled: true, nudgeChance: 1, samplePerTurn: 2 } } }, async ({ h }) => {
  const block = h.stickerBlockTextV2(KEY);
  assert.match(block, /收藏里有 3 个表情/);
  const line = block.split('\n').find((item) => item.startsWith('- 可用表情：'));
  assert.ok(line, '要列出参考名字');
  assert.equal(line.split('：')[1].split('。')[0].split('、').length, 2, '按 samplePerTurn 抽 2 条');
  for (const label of line.split('：')[1].split('。')[0].split('、')) {
    assert.ok(['吃瓜', '摸鱼', '笑死'].includes(label), `参考名字来自库：${label}`);
  }
});

await test('没配上不再留到下一轮：提示词里没有残留提醒', async ({ h, act }) => {
  await act('send_sticker', { ref: '这个库里没有' });
  const built = h.buildWakePromptV2(KEY, 'message');
  const text = typeof built === 'string' ? built : built?.text ?? '';
  assert.equal(text.includes('上次想配'), false, '错过就错过，不下一轮再念一遍');
});

if (failures) { console.error(`失败 ${failures} 条`); process.exitCode = 1; }
