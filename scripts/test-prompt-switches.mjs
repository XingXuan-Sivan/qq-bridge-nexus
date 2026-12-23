// 使用临时配置、本机随机端口与捕获投递的模拟执行体。没有真实会话或网络平台。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { once } from 'node:events';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import { atomicWriteJsonFile } from '../src/lib/json-store.js';

const key = 'qq:group:456';
const children = ['actions.turn', 'actions.list', 'actions.outbox'];
const row = (doc, id) => doc.nodes.find(item => item.id === id);
const toggle = (id, enabled) => ({ id, enabled });

async function start(t, options = {}) {
  const h = await bridgeHarness(options);
  h.setMode('reserved2');
  const sid = await h.ensureSession(key);
  const server = h.startConsoleServer();
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await h.close();
  });
  if (!server.listening) await once(server, 'listening');
  async function call(path, { status = 200, changes, post, agent = false } = {}) {
    const headers = { 'content-type': 'application/json', 'x-console-token': 'fixture-console-token' };
    if (agent) {
      headers['x-agent-call'] = '1';
      headers['x-agent-token'] = h.getSocialV2State(key).agentToken;
    }
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/${path}`, {
      method: changes ? 'PATCH' : post ? 'POST' : 'GET', headers,
      body: JSON.stringify(changes ? { changes } : post),
    });
    const doc = await response.json();
    assert.equal(response.status, status, doc.error ?? path);
    return doc;
  }
  const patch = (...changes) => call('prompt/config', { changes });
  const config = () => JSON.parse(readFileSync(join(h.temp, 'config.json'), 'utf8')).prompt;
  async function delivered() {
    const before = h.calls.prompts.length;
    await h.deliverPrompt(key, '', { wakeReason: 'atMention' });
    assert.equal(h.calls.prompts.length, before + 1);
    const prompt = h.calls.prompts.at(-1);
    assert.equal(prompt.sessionId, sid);
    return prompt.content.map(part => part.text || '').join('\n');
  }
  const preview = () => call('prompt/preview?key=' + encodeURIComponent(key));
  return { h, call, patch, config, preview, delivered };
}

test('能力边界和动作默认开启，单独关闭、恢复和重新读盘均与投递一致', async t => {
  const { h, call, patch, config, preview, delivered } = await start(t);
  const defaults = await call('prompt/tree');
  for (const id of ['safety', 'actions', ...children]) {
    const item = row(defaults, id);
    assert.equal(item.enabled, true, id);
    assert.equal(item.required, false, id);
    assert.equal(item.switchable, true, id);
  }
  for (const text of [(await preview()).text, await delivered()]) {
    assert.match(text, /<safety>/);
    assert.match(text, /<actions mode=/);
  }
  const permission = h.permissionResolvedOf(key).name;
  await patch(toggle('safety', false), toggle('actions.turn', false));
  for (const text of [(await preview()).text, await delivered()]) {
    assert.doesNotMatch(text, /<safety>/);
    assert.match(text, /<actions mode=/);
  }
  const off = await patch(toggle('actions', false));
  for (const id of children) {
    assert.equal(row(off, id).effectiveEnabled, false);
    assert.equal(row(off, id).enabled, id !== 'actions.turn');
  }
  const saved = config();
  assert.equal(saved.nodes.safety.enabled, false);
  assert.equal(saved.nodes.actions.enabled, false);
  assert.equal(saved.nodes['actions.turn'].enabled, false);
  const restarted = await start(t, { config: { prompt: saved } });
  for (const text of [(await preview()).text, await delivered(), (await restarted.preview()).text, await restarted.delivered()]) {
    assert.doesNotMatch(text, /<(?:safety|actions)\b/);
    assert.match(text, /<identity>/);
  }
  assert.equal(h.permissionResolvedOf(key).name, permission);
  await call('prompt/config', { agent: true, changes: [toggle('actions', true)], status: 403 });
  assert.equal(row(await call('prompt/tree'), 'actions').enabled, false);
  const restored = await patch(toggle('actions', true), toggle('safety', true));
  assert.equal(row(restored, 'actions.turn').effectiveEnabled, false);
  assert.equal(row(restored, 'actions.list').effectiveEnabled, true);
  const partial = await preview();
  assert.equal(partial.blocks.find(n => n.id === 'actions.turn').status, 'off');
  assert.equal(partial.blocks.find(n => n.id === 'actions.list').status, 'full');
  await patch(...children.map(id => toggle(id, false)));
  for (const text of [(await preview()).text, await delivered()]) {
    assert.match(text, /<safety>/);
    assert.doesNotMatch(text, /<actions\b/);
  }
  await patch(...children.map(id => toggle(id, true)));
  assert.match(await delivered(), /<actions mode=/);
});

test('父节点关闭时插件状态与预览列明子节点停用，跳过子节点正文', async t => {
  const { call, preview } = await start(t, { config: { prompt: { nodes: { actions: { enabled: false } } } } });
  const blocks = (await call('plugins')).promptBlocks.blocks;
  const report = (await preview()).blocks;
  for (const id of ['actions', ...children]) {
    assert.equal(blocks.find(n => n.id === id).enabled, false, id);
    const node = report.find(n => n.id === id);
    assert.equal(node.status, 'off', id);
    assert.equal(node.chars, 0);
    assert.equal(node.reason, id === 'actions' ? 'disabled' : 'ancestor');
  }
});

test('能力边界和动作提示关闭时，工具仍按实际能力位允许和拒绝', async t => {
  for (const inbox of [true, false]) {
    const { call, patch } = await start(t, { actions: { inbox } });
    const snapshot = () => call('inbox/snapshot', { post: { key }, agent: true, status: inbox ? 200 : 403 });
    await snapshot();
    await patch(toggle('safety', false), toggle('actions', false));
    const result = await snapshot();
    if (inbox) assert.deepEqual(result.messages, []);
    else assert.match(result.error, /inbox_snapshot/);
  }
});

test('未知开关与写盘失败均不会把未保存的草稿用于下一次投递', async t => {
  let fail = false;
  const { call, config, delivered } = await start(t, { globals: {
    atomicWriteJson(file, value) {
      if (fail && file.endsWith('config.json')) throw new Error('模拟保存失败');
      atomicWriteJsonFile(file, value);
    },
  } });
  const before = config();
  await call('prompt/config', { changes: [toggle('actions.list', false), toggle('actions.lits', false)], status: 422 });
  fail = true;
  const error = await call('prompt/config', { changes: [toggle('actions.list', false)], status: 422 });
  assert.match(error.error, /模拟保存失败/);
  fail = false;
  assert.deepEqual(config(), before);
  assert.equal(row(await call('prompt/tree'), 'actions.list').enabled, true);
  assert.match(await delivered(), /<actions mode=/);
});
