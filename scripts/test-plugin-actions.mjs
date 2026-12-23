import { bridgeHarness } from './audit-bridge-harness.mjs';
import { once } from 'node:events';
import { createClient, mount, concludeBridgeTurn } from '../artifacts/dsh/qq-agent-presets/plugin-actions.mjs';
import assert from 'node:assert/strict';
import { z } from '../src/actions/schema.mjs';
import { registerPluginGroup, unregisterPlugin, resolve } from '../src/actions/registry.mjs';
import { pluginCatalog, dispatchPluginAction } from '../src/actions/plugin-tools.mjs';
import { registerTools, toolSpecs } from '../src/actions/project.mjs';

// DSH 的结束信号不能来自失败、被替换的结果、别的会话或子工具。
{
  let ended = 0;
  const key = 'fixture:room:1';
  const receipt = { ok: true, key, terminal: 'replied', finished: true, queued: false };
  const check = (args = {}, data = receipt, decision = { kind: 'accept' }, failed = false) =>
    concludeBridgeTurn({
      name: 'mcp__qq__say', arguments: { op: 'send', finish: true, key },
      concludeTurn() { ended++; }, ...args,
    }, { isError: failed, value: { content: [{ type: 'text', text: JSON.stringify(data) }] } }, async () => decision);
  assert.ok((await check()).value);
  assert.ok((await check({ name: 'mcp__qq__turn_finish', arguments: { key, op: 'finish' } }, { ok: true, key, terminal: 'silent' })).value);
  await check({ parent: {} });
  await check({ name: 'mcp__qq__other' });
  await check({ arguments: { op: 'send', key } });
  await check({}, { ...receipt, key: 'other' });
  await check({}, { ...receipt, finished: false });
  await check({}, { ...receipt, queued: true });
  await check({}, { ...receipt, next: 'operatorReply' });
  await check({}, receipt, { kind: 'block' });
  await check({}, receipt, { kind: 'accept', content: [] });
  await check({}, receipt, undefined, true);
  assert.equal(ended, 2);
}

const declared = { supports: [], defaultOff: new Set(), flags: new Set(), reactions: [] };
const snapshot = () => resolve({ platform: 'journal', declared });
let count = 0;
const op = { op: 'put', requires: [], params: { text: z.string().min(1) },
  run({ text }, context) {
    count++;
    assert.equal(context.sessionKey, count === 1 ? 'journal:page:1' : 'qq:private:123');
    assert.ok(Object.isFrozen(context));
    return { content: [{ type: 'text', text: text + context.callId }] };
  } };
const group = { key: 'notes', ops: [op, { ...op, op: 'other', params: { num: z.number() } }] };
assert.throws(() => registerPluginGroup('bad', { ...group, ops: [{ ...op, params: { key: z.string() } }] }));
registerPluginGroup('notes', group);
const [tool] = pluginCatalog(snapshot());
assert.equal(tool.name, 'nexus__notes');
assert.deepEqual(Object.keys(tool.parameters.properties).sort(), ['num', 'op', 'text']);
registerTools({ registerTool(name) { assert.notEqual(name, 'notes'); } }, toolSpecs(snapshot()));
const input = { op: 'put', text: 'demo' };
const ctx = { sessionKey: 'journal:page:1', callId: 'test', signal: new AbortController().signal };
const call = (args, invocation) => dispatchPluginAction(snapshot(), tool.name, args, invocation);
for (const args of [{ ...input, key: 'forged' }, { ...input, num: 1 }, { ...input, text: '' }, {}, null]) {
  await assert.rejects(call(args, ctx));
}
await assert.rejects(call(input));
await assert.rejects(call(input, { ...ctx, signal: AbortSignal.abort() }));
assert.equal(count, 0);
assert.equal((await call(input, ctx)).content[0].text, 'demotest');
unregisterPlugin('notes');
await assert.rejects(call(input, ctx));
assert.equal(count, 1);
registerPluginGroup('notes', group);
const h = await bridgeHarness();
const server = h.startConsoleServer();
if (!server.listening) await once(server, 'listening');
let cleanup;
const tools = new Map();
try {
  const id = await h.ensureSession('qq:private:123');
  const sessions = new Map([[id, true]]);
  const calls = new Map([['call', tool.name]]);
  h.v2TurnStartAt.set(id, Date.now());
  h.toolCallNames.set(id, calls);
  const base = () => `http://127.0.0.1:${server.address().port}`;
  const signal = AbortSignal.timeout(4000);
  const headers = { 'x-console-token': 'fixture-console-token', 'x-agent-call': '1', 'content-type': 'application/json' };
  for (const extra of [{ 'x-console-token': 'bad' }, { origin: 'https://example.invalid' },
    { 'x-agent-token': 'model' }, { 'x-agent-call': '0' }]) {
    await assert.rejects(createClient(base, () => ({ ...headers, ...extra }))(null, signal));
  }
  const client = createClient(base, () => headers);
  await mount({ effect(fn) { cleanup = fn(); }, sessions,
    tools: { register(def) { tools.set(def.name, def); return () => tools.delete(def.name); } } }, client);
  const def = tools.get(tool.name);
  const exec = { signal, agent: { id }, callId: 'call' };
  const first = await def.execute(input, exec);
  assert.match(first, /^demo[a-f0-9]{64}$/);
  assert.equal(await def.execute(input, exec), first);
  await assert.rejects(def.execute({ ...input, sessionKey: 'other' }, exec));
  await assert.rejects(def.execute(input, { ...exec, agent: { id: 'retired' } }));
  calls.set('call', 'other');
  await assert.rejects(def.execute(input, exec));
  calls.delete('call');
  setTimeout(() => calls.set('call', tool.name), 50);
  assert.equal(await def.execute(input, exec), first);
  h.retireSession('qq:private:123');
  await assert.rejects(def.execute(input, exec));
  unregisterPlugin('notes');
  await assert.rejects(def.execute(input, exec));
  assert.equal(count, 4);
} finally {
  cleanup?.();
  await new Promise((done) => server.close(done));
  await h.close();
}
assert.equal(tools.size, 0);
console.log('plugin actions OK');
