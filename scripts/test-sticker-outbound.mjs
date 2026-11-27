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
    behavior: opts.behavior ?? { sticker: { enabled: true, inviteProbability: 100, maxPerHour: 0 } },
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

await test('没被邀请就不发：标记剥掉、台账记 not_invited', { behavior: { sticker: { enabled: true, inviteProbability: 0, maxPerHour: 0 } } }, async ({ h, post, sent }) => {
  const res = await post('/api/outbox/say', { key: KEY, messages: ['嗯', '[[表情:fixture-sticker]]'] });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.deepEqual(res.json.messages, ['嗯'], '没被邀请也不把标记当正文发出去');
  await waitFor(() => readLedger(h).some((row) => row.result === 'not_invited'), { label: '未受邀落账' });
  assert.equal(readLedger(h).find((row) => row.result === 'not_invited')?.intent, 'fixture-sticker');
  assert.equal(sent.filter((call) => SEND_ACTION.test(call.url) && call.body.message.some((seg) => seg.type === 'image')).length, 0);
});

await test('额度用完就不发：第二张记 quota，不再投递', { behavior: { sticker: { enabled: true, inviteProbability: 100, maxPerHour: 1 } } }, async ({ h, post, sent }) => {
  const first = await post('/api/outbox/say', { key: KEY, messages: ['[[表情:fixture-sticker]]'] });
  assert.equal(first.status, 200, JSON.stringify(first.json));
  await waitFor(() => readLedger(h).some((row) => row.result === 'sent'), { label: '第一张发出' });
  const second = await post('/api/outbox/say', { key: KEY, messages: ['[[表情:fixture-sticker]]'] });
  assert.equal(second.status, 200, JSON.stringify(second.json));
  await waitFor(() => readLedger(h).some((row) => row.result === 'quota'), { label: '第二张落 quota' });
  assert.equal(sent.filter((call) => SEND_ACTION.test(call.url) && call.body.message.some((seg) => seg.type === 'image')).length, 1);
});

if (failures) { console.error(`\n${failures} 个用例失败`); process.exit(1); }
console.log('\n表情出站协议：全部通过');
