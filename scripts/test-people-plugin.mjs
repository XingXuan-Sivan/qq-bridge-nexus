import { z } from '../src/actions/schema.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { validateManifest } from '../src/plugins/manifest.mjs';
import { buildMemberEvent, buildMessageReceived } from '../src/plugins/event-envelope.mjs';
import { activate, onEvent } from '../builtin-plugins/people/index.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const pluginDir = path.join(root, 'builtin-plugins', 'people');
const ADDRESS = { platform: 'qq', account: 'main', conversation: { type: 'group', id: '123456789' } };
const SESSION = 'qq:group:123456789';

function fakeContext({ enabled = true, platforms = ['qq'], config = {} } = {}) {
  const files = new Map();
  const prompt = [];
  const commands = [];
  const actions = [];
  const wakes = [];
  const ctx = {
    id: 'people',
    config: enabled ? { enabled: true, inject: { enabled: true, maxPeople: 8, maxChars: 1500 }, ...config } : {},
    platforms,
    log: () => {},
    wake: {
      request: (request) => {
        wakes.push(request);
        return Promise.resolve({ ok: true, coalesced: false });
      },
    },
    state: {
      read: (name) => files.get(name) ?? null,
      write: (name, value) => files.set(name, structuredClone(value)),
    },
    prompt: { register: (definition) => prompt.push(definition) },
    commands: { register: (definition) => { commands.push(definition); return true; } },
    actions: { schema: z, register: (definition) => actions.push(definition) },
    files,
  };
  return { ctx, prompt, commands, actions, files, wakes };
}

function messageEvent({ id = '10001', name = '旧名字', text = '在吗', messageId = 'msg-1' } = {}) {
  return buildMessageReceived({
    address: ADDRESS,
    sessionKey: SESSION,
    messageId,
    source: 'live',
    author: { id, name },
    text,
    segments: [{ type: 'text', data: { text } }],
  });
}

function memberEvent(type, member, identity) {
  return buildMemberEvent({ type, address: ADDRESS, sessionKey: SESSION, member, identity });
}

test('清单通过 v4 校验：onEvent 与 events 成对，且不再申请 inbound:filter', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(pluginDir, 'plugin.json'), 'utf8'));
  const result = validateManifest(raw, 'people', pluginDir);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.manifest.files.console, 'console/index.html');
  assert.equal(result.manifest.ui.menus.length, 1);
  assert.equal(result.manifest.configSchema.properties.enabled.default, false);
  assert.deepEqual([...result.manifest.hooks], ['onEvent']);
  assert.deepEqual([...result.manifest.events].sort(), [
    'member.joined', 'member.left', 'member.updated', 'message.received',
  ]);
  assert.equal(result.manifest.permissions.includes('inbound:filter'), false);
});

test('默认关闭：不注册提示词、命令、工具', async () => {
  const { ctx, prompt, commands, actions } = fakeContext({ enabled: false });
  await activate(ctx);
  assert.equal(prompt.length, 0);
  assert.equal(commands.length, 0);
  assert.equal(actions.length, 0);
});

test('启用后：命令写读、提示词节点与工具共用同一份人物数据', async () => {
  const { ctx, prompt, commands, actions } = fakeContext();
  await activate(ctx);
  onEvent(messageEvent({ name: '旧名字' }));
  onEvent(memberEvent('member.updated', { id: '10001', name: '群名片', card: '群名片' }, '10001:群名片'));

  const byPath = (pathParts) => commands.find((command) => command.path.join(' ') === pathParts);
  assert.deepEqual(commands.map((command) => command.path.join(' ')).sort(), [
    'note add', 'note del', 'people', 'person alias', 'person forget', 'person level',
    'person name', 'person prefer', 'review', 'share approve', 'share reject', 'whois',
  ]);
  const person = byPath('person name').handler({ arg: '10001 小王' });
  assert.match(person.text, /小王/);
  const note = byPath('note add').handler({ arg: '10001 喜欢猫' });
  assert.match(note.text, /喜欢猫/);
  assert.match(byPath('whois').handler({ arg: '10001' }).text, /小王/);
  byPath('person prefer').handler({ arg: '10001 王哥' });
  byPath('person alias').handler({ arg: '10001 老王' });
  const after = byPath('whois').handler({ arg: '10001' }).text;
  assert.match(after, /王哥/);

  assert.equal(prompt.length, 2);
  const group = prompt.find((node) => node.id === 'people');
  assert.equal(group.parent, null);
  const presence = prompt.find((node) => node.id === 'people.presence');
  assert.equal(presence.parent, 'people');
  assert.equal(presence.render({ participants: ['10001'] }).includes('王哥'), true);
  assert.equal(presence.render({ participants: ['99999'] }), '');

  assert.equal(actions.length, 1);
  assert.equal(actions[0].key, 'get_member');
  assert.equal(actions[0].ops.find((op) => op.op === 'get_person').run({ userId: '10001' }).isError, false);
});

test('消息事件：作者用封套投影的 author（id + name），不返回任何值', async () => {
  const { ctx, files } = fakeContext();
  await activate(ctx);
  assert.equal(onEvent(messageEvent({ name: '阿青' })), undefined);
  const data = files.get('people');
  assert.equal(data.people['10001'].displayName, '阿青');
  assert.equal(data.people['10001'].conversations[SESSION].lastSeenAt > 0, true);
});

test('成员事件：写进会话关系；唤醒由 joinEvents / leaveEvents 决定', async () => {
  const { ctx, files, wakes } = fakeContext({
    config: { joinEvents: { wake: true, wakeOn: ['stranger', 'knownElsewhere', 'returning'] }, leaveEvents: { wake: false } },
  });
  await activate(ctx);

  assert.equal(onEvent(memberEvent('member.joined', { id: '10001', name: '小王', card: '小王' }, '10001:join')), undefined);
  assert.equal(wakes.length, 1);
  assert.deepEqual(wakes[0], { sessionKey: SESSION, reason: 'memberEvent' });

  onEvent(memberEvent('member.left', { id: '10001', name: '小王' }, '10001:leave'));
  assert.equal(wakes.length, 1, '退群默认不唤醒');

  const data = files.get('people');
  assert.equal(data.people['10001'].conversations[SESSION].status, 'left');
  assert.equal(data.people['10001'].conversations[SESSION].card, '小王');
});

test('入群唤醒按分类过滤：已知成员重复入群、未列入 wakeOn 的分类都不唤醒', async () => {
  const { ctx, wakes } = fakeContext({
    config: { joinEvents: { wake: true, wakeOn: ['stranger'] }, leaveEvents: { wake: true } },
  });
  await activate(ctx);

  onEvent(memberEvent('member.joined', { id: '10001', name: '小王' }, '10001:join-1'));
  assert.equal(wakes.length, 1);

  onEvent(memberEvent('member.joined', { id: '10001', name: '小王' }, '10001:join-2'));
  assert.equal(wakes.length, 1, '重复入群不是陌生人');

  onEvent(memberEvent('member.left', { id: '10001', name: '小王' }, '10001:leave'));
  assert.equal(wakes.length, 2, '退群按配置唤醒');

  onEvent(memberEvent('member.joined', { id: '10001', name: '小王' }, '10001:join-3'));
  assert.equal(wakes.length, 2, '回归不在 wakeOn 里');
});

test('非 QQ 平台不注册，也不写状态', async () => {
  const { ctx, prompt, commands, files } = fakeContext({ platforms: ['telegram'] });
  await activate(ctx);
  assert.equal(prompt.length, 0);
  assert.equal(commands.length, 0);
  assert.equal(files.size, 0);
});
