import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { cpSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { compactModelMessage, compactModelData, serializeModelData } from '../src/qq-model-view.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const shortMessage = {
  seq: 21, messageId: '-2026', sender: '小明', userId: '10001',
  text: '刚刚那个梗笑死我了', plain: '刚刚那个梗笑死我了', tail: '刚刚那个梗笑死我了',
  quoteTargetIsSelf: false, isOwner: false, ownerLabel: '', isSelf: false,
  media: [], hasMedia: false, forwardIds: [], hasForward: false, time: 1789680000000
};

test('short messages retain identity and text once, including zero-valued timestamps', () => {
  assert.deepEqual(compactModelMessage({ ...shortMessage, time: 0 }), {
    seq: 21, messageId: '-2026', sender: '小明', userId: '10001',
    text: shortMessage.text, time: 0, who: 'member'
  });
});

test('long messages, resolved quotes and whitespace differences are not truncated or deduplicated', () => {
  const message = {
    seq: 22, text: '群友说：' + '很长的正文'.repeat(100),
    plain: '引用[小明]：上一条消息；' + '很长的正文'.repeat(100),
    tail: '最后的约定：明晚八点再聊', replyToMessageId: '-2026',
    quoteTargetIsSelf: true, quote: { sender: '我', text: '等你回复' }
  };
  assert.deepEqual(compactModelMessage(message), message);
  assert.deepEqual(compactModelMessage({ text: '好', plain: '好 ', tail: ' 好' }), {
    text: '好', plain: '好 ', tail: ' 好'
  });
  assert.deepEqual(compactModelMessage({ plain: '只有 plain', tail: '只有 plain' }), { plain: '只有 plain' });
});

test('local media keep only the message handle, kind and caption', () => {
  const message = {
    ...shortMessage, text: '[图片][表情#66][转发消息 id=abc]', plain: '', tail: '',
    media: [
      { kind: 'image', ref: { file: 'private-image-id', url: 'https://example.invalid/image?signature=long' }, summary: '比赛结果' },
      { kind: 'face', ref: { faceId: '66', url: 'https://example.invalid/face' } }
    ],
    hasMedia: true, forwardIds: ['abc'], hasForward: true
  };
  const compact = compactModelMessage(message);
  assert.equal(compact.seq, 21);
  assert.equal(compact.messageId, '-2026');
  // 本地消息用 index 当句柄：传输引用（url/file/faceId）一律不进模型上下文。
  assert.deepEqual(compact.media, [
    { kind: 'image', index: 1, summary: '比赛结果' },
    { kind: 'face', index: 2 }
  ]);
  assert.equal(compact.hasMedia, true);
  assert.deepEqual(compact.forwardIds, ['abc']);
  assert.equal(compact.hasForward, true);
});

test('forwarded nodes keep their otherwise unresolvable references', () => {
  const message = {
    index: 1, messageId: 'forward-node-id', messageSeq: 21,
    text: '转发图片', nestedForwardIds: ['nested-id'],
    media: [
      { kind: 'image', ref: { url: 'https://example.invalid/1', file: 'https://example.invalid/1' } },
      { kind: 'image', ref: { url: 'https://example.invalid/2', file: 'different-file-id' } }
    ]
  };
  const compact = compactModelMessage(message);
  assert.deepEqual(compact.nestedForwardIds, ['nested-id']);
  assert.equal(compact.media[0].ref.url, message.media[0].ref.url);
  assert.deepEqual(compact.media[1], message.media[1]);
});

test('identity projects to who/groupRank; raw flags never reach the model', () => {
  const message = {
    messageId: null, userId: null, text: '我来啦', plain: '我来啦',
    isSelf: true, isOwner: true, ownerLabel: '我', kind: 'poke',
    poke: { targetId: '123', targetIsSelf: false, groupId: null },
    extension: { enabled: false, empty: '', list: [] }, futureFlag: false,
    media: [], forwardIds: [], nestedForwardIds: []
  };
  const compact = compactModelMessage(message);
  assert.deepEqual(compact, {
    text: '我来啦', who: 'self', kind: 'poke',
    poke: message.poke, extension: message.extension, futureFlag: false
  });
  // 群内角色：不认识的值不投影，已知值转成 groupRank。
  assert.equal('groupRank' in compactModelMessage({ text: 'hi', groupRole: null }), false);
  assert.equal('groupRank' in compactModelMessage({ text: 'hi', groupRole: '' }), false);
  assert.equal(compactModelMessage({ text: 'hi', groupRole: 'admin' }).groupRank, 'group-admin');
  assert.deepEqual(compactModelMessage({ text: 'hi', botRole: { role: 'owner' }, groupRole: 'owner' }), {
    text: 'hi', who: 'owner', groupRank: 'group-owner'
  });
  // 原始身份字段一律不透传（模型只看产出的两个字段）。
  const raw = compactModelMessage({ text: 'hi', botRole: 'member', groupRole: 'admin', isOwner: true, ownerLabel: '主人', isAdmin: true });
  assert.deepEqual(raw, { text: 'hi', who: 'member', groupRank: 'group-admin' });
  for (const item of [null, undefined, 'string', 1, false, []]) {
    assert.equal(compactModelMessage(item), item);
  }
});

test('only messages/newMessages arrays are compacted; envelope fields and input remain intact', () => {
  const outer = {
    ...shortMessage,
    // 合并转发的树形返回：每一层都挂在上一层的 messages[].nested 上，逐层都要压。
    nested: [{ id: 'fw-nested', level: 2, messages: [{ ...shortMessage, seq: 22, text: '嵌套里的话', plain: '嵌套里的话' }] }]
  };
  const original = {
    ok: true, readThroughSeq: 21, timeout: false, note: '',
    config: { disabled: false, names: [] },
    messages: [outer], newMessages: [shortMessage],
    info: shortMessage, recentMessages: [shortMessage]
  };
  const snapshot = structuredClone(original);
  Object.freeze(shortMessage);
  Object.freeze(shortMessage.media);
  Object.freeze(shortMessage.forwardIds);
  const compact = compactModelData(original);
  assert.deepEqual(original, snapshot);
  assert.equal('plain' in compact.messages[0], false);
  assert.equal('plain' in compact.newMessages[0], false);
  assert.equal('plain' in compact.messages[0].nested[0].messages[0], false, '嵌套层同样只留正文一次');
  assert.equal(compact.messages[0].nested[0].id, 'fw-nested');
  assert.deepEqual(compact.info, shortMessage);
  assert.deepEqual(compact.recentMessages, [shortMessage]);
  assert.deepEqual(compact.config, original.config);
  assert.equal(compact.timeout, false);
  assert.equal(compact.note, '');
  assert.equal(compact.readThroughSeq, 21);
  assert.equal(serializeModelData(original), JSON.stringify(compact));
  assert.deepEqual(compactModelData({ messages: ['a', 'b'] }), { messages: ['a', 'b'] });
});

test('synthetic payload size comparison (characters, not measured token usage)', () => {
  const sample = { ok: true, key: 'qq:group:123', readThroughSeq: 40, messages: Array.from({ length: 40 }, (_, i) => ({
    ...shortMessage, seq: i + 1, messageId: String(1000 + i),
    text: `第${i + 1}条：晚上还在群里聊刚刚那个故事`,
    plain: `第${i + 1}条：晚上还在群里聊刚刚那个故事`,
    tail: `第${i + 1}条：晚上还在群里聊刚刚那个故事`
  })) };
  const before = JSON.stringify(sample, null, 2).length;
  const minifiedOnly = JSON.stringify(sample).length;
  const after = serializeModelData(sample).length;
  assert.ok(after < minifiedOnly);
  console.log(`Synthetic 40-message payload: ${before} -> ${after} characters (${(after / before * 100).toFixed(1)}% remaining); minified-only=${minifiedOnly}. This is not a billing/token benchmark.`);
});

test('MCP validates/forwards read watermarks and wait purposes against an isolated local API', async () => {
  const requests = [];
  const api = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    requests.push({ url: req.url, body: raw ? JSON.parse(raw) : null, token: req.headers['x-agent-token'] });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, readThroughSeq: 21, messages: [shortMessage], accepted: raw ? JSON.parse(raw) : null }));
  });
  await new Promise((resolve, reject) => {
    api.once('error', reject);
    api.listen(0, '127.0.0.1', resolve);
  });
  let fixture;
  let client;
  try {
    // Descendant modules resolve the project's dependencies; no credentials,
    // live config or user runtime state are copied into this test fixture.
    fixture = await fs.mkdtemp(path.join(ROOT, '.tmp-model-view-test-'));
    // 整棵 src 一起拷：子进程只认相对 import，缺一个模块就 import 失败直接退出，
    // 在客户端表现为「MCP Connection closed」而不是缺文件——按白名单逐个拷会随每次新增
    // 依赖悄悄失效，所以这里不维护清单。
    cpSync(path.join(ROOT, 'src'), path.join(fixture, 'src'), { recursive: true });
    cpSync(path.join(ROOT, 'profiles'), path.join(fixture, 'profiles'), { recursive: true });
    await fs.writeFile(path.join(fixture, 'config.json'), JSON.stringify({ consolePort: api.address().port }));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(fixture, 'src', 'mcp-snowluma-safe.js')], cwd: fixture, stderr: 'pipe'
    });
    client = new Client({ name: 'qq-model-view-test', version: '1.0.0' });
    await client.connect(transport);
    const listed = await client.listTools();
    // 工具面是目录的 8 组：一组一个 MCP 工具，组内动作走 op，宿主名（qq_*）不再出现。
    assert.deepEqual(listed.tools.map((tool) => tool.name).sort(),
      ['act', 'admin', 'conversation_state', 'get_member', 'memory', 'read_messages', 'send', 'slang']);
    const stateSchema = listed.tools.find((tool) => tool.name === 'conversation_state').inputSchema;
    assert.deepEqual(stateSchema.properties.op.enum, ['status', 'social_state', 'mark_read', 'set_wake_config']);
    assert.equal(stateSchema.properties.throughSeq.type, 'integer');
    assert.equal(stateSchema.properties.throughSeq.minimum, 0);
    assert.equal(stateSchema.properties.throughSeq.maximum, Number.MAX_SAFE_INTEGER);
    assert.equal(stateSchema.required.includes('throughSeq'), false);
    const waitSchema = listed.tools.find((tool) => tool.name === 'read_messages').inputSchema;
    assert.deepEqual(waitSchema.properties.purpose.enum, ['messages', 'reply']);
    assert.equal(waitSchema.required.includes('purpose'), false);
    const common = { key: 'qq:group:123', token: 'fixture-token' };
    const call = (group, op, args = {}) => client.callTool({ name: group, arguments: { op, ...args } });
    const read = await call('read_messages', 'get_unread_messages', common);
    const readText = read.content.find((part) => part.type === 'text').text;
    const data = JSON.parse(readText);
    assert.equal(data.readThroughSeq, 21);
    assert.equal('plain' in data.messages[0], false);
    assert.equal(readText, JSON.stringify(data));

    await call('read_messages', 'get_unread_messages', { ...common, afterSeq: 0, limit: 100 });
    assert.equal(new URL(requests.at(-1).url, 'http://fixture').searchParams.get('afterSeq'), '0');
    await call('read_messages', 'get_unread_messages', { ...common, afterSeq: 21 });
    assert.equal(new URL(requests.at(-1).url, 'http://fixture').searchParams.get('afterSeq'), '21');
    for (const afterSeq of [-1, 1.5, '21', Number.MAX_SAFE_INTEGER + 1]) {
      const before = requests.length;
      const invalid = await call('read_messages', 'get_unread_messages', { ...common, afterSeq });
      assert.equal(invalid.isError, true);
      assert.equal(requests.length, before);
    }

    // Omission preserves the old wait contract, while reply explicitly selects
    // the short pre-reply quiet window. Both travel through the real MCP schema.
    await call('read_messages', 'wait_for_messages', common);
    assert.equal(requests.at(-1).url, '/api/socialV2/wait');
    assert.deepEqual(requests.at(-1).body, { key: common.key });
    assert.equal(requests.at(-1).token, common.token);
    for (const purpose of ['messages', 'reply']) {
      await call('read_messages', 'wait_for_messages', {
        ...common, purpose, timeoutMs: 30000, quietMs: 10000, minNewMessages: 1
      });
      assert.deepEqual(requests.at(-1).body, {
        key: common.key, purpose, timeoutMs: 30000, minNewMessages: 1, quietMs: 10000
      });
    }
    for (const purpose of ['sleep', '', 1, null]) {
      const before = requests.length;
      const invalid = await call('read_messages', 'wait_for_messages', { ...common, purpose });
      assert.equal(invalid.isError, true);
      assert.equal(requests.length, before, `invalid wait purpose ${purpose} must not reach the API`);
    }

    await call('conversation_state', 'mark_read', { ...common, throughSeq: 21 });
    assert.equal(requests.at(-1).url, '/api/socialV2/mark-read');
    assert.deepEqual(requests.at(-1).body, { key: common.key, throughSeq: 21 });
    assert.equal(requests.at(-1).token, common.token);

    await call('conversation_state', 'set_wake_config', { ...common, config: { mode: 'diving' }, throughSeq: 0 });
    assert.equal(requests.at(-1).url, '/api/socialV2/wake-config');
    assert.deepEqual(requests.at(-1).body, { key: common.key, config: { mode: 'diving' }, throughSeq: 0 });
    await call('conversation_state', 'set_wake_config', { ...common, config: { mode: 'active' } });
    assert.deepEqual(requests.at(-1).body, { key: common.key, config: { mode: 'active' } });

    for (const value of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, '21']) {
      const before = requests.length;
      for (const [op, extra] of [['mark_read', {}], ['set_wake_config', { config: {} }]]) {
        const invalid = await call('conversation_state', op, { ...common, throughSeq: value, ...extra });
        assert.equal(invalid.isError, true);
      }
      assert.equal(requests.length, before, `invalid throughSeq ${value} must not reach the API`);
    }

    // 组内缺参由 required 表在调用期拦住，不进 HTTP。
    const beforeMissing = requests.length;
    const missing = await call('conversation_state', 'set_wake_config', common);
    assert.equal(missing.isError, true);
    assert.match(missing.content[0].text, /缺少必需参数：config/);
    assert.equal(requests.length, beforeMissing);
  } finally {
    if (client) await client.close();
    api.closeAllConnections();
    await new Promise((resolve) => api.close(resolve));
    if (fixture) {
      const resolved = path.resolve(fixture);
      assert.equal(path.dirname(resolved), ROOT);
      assert.ok(path.basename(resolved).startsWith('.tmp-model-view-test-'));
      await fs.rm(resolved, { recursive: true, force: true });
    }
  }
});
