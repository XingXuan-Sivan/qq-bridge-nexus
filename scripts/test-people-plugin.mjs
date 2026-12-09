import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { validateManifest } from '../src/plugins/manifest.mjs';
import { activate, onInbound, onPlatformEvent } from '../builtin-plugins/people/index.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const pluginDir = path.join(root, 'builtin-plugins', 'people');

function fakeContext({ enabled = true, platforms = ['qq'] } = {}) {
  const files = new Map();
  const prompt = [];
  const commands = [];
  const actions = [];
  const ctx = {
    id: 'people',
    config: enabled ? { enabled: true, inject: { enabled: true, maxPeople: 8, maxChars: 1500 } } : {},
    platforms,
    log: () => {},
    state: {
      read: (name) => files.get(name) ?? null,
      write: (name, value) => files.set(name, structuredClone(value)),
    },
    prompt: { register: (definition) => prompt.push(definition) },
    commands: { register: (definition) => { commands.push(definition); return true; } },
    actions: { register: (definition) => actions.push(definition) },
    files,
  };
  return { ctx, prompt, commands, actions, files };
}

test('清单通过 v3 校验，并带控制台页', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(pluginDir, 'plugin.json'), 'utf8'));
  const result = validateManifest(raw, 'people', pluginDir);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.manifest.files.console, 'console/index.html');
  assert.equal(result.manifest.ui.menus.length, 1);
  assert.equal(result.manifest.configSchema.properties.enabled.default, false);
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
  await onInbound({ key: 'qq:group:123456789', sender: { id: '10001', displayName: '旧名字' } });
  await onPlatformEvent({ type: 'member.updated', member: { id: '10001', displayName: '群名片' } });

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
  assert.equal(actions[0].ops.find((op) => op.op === 'get_person').run({ userId: '10001' }).ok, true);
});

test('平台成员事件写入会话关系并给出流文本', async () => {
  const { ctx, files } = fakeContext();
  await activate(ctx);
  const joined = await onPlatformEvent({
    type: 'member.joined', sessionKey: 'group:123', at: 1000,
    member: { id: '10001', displayName: '小王', card: '小王' },
  });
  assert.match(joined.streamText, /加入/);
  const left = await onPlatformEvent({
    type: 'member.left', sessionKey: 'group:123', at: 2000,
    member: { id: '10001', displayName: '小王' },
  });
  assert.match(left.streamText, /离开/);
  const data = files.get('people');
  assert.equal(data.people['10001'].conversations['group:123'].status, 'left');
  assert.equal(data.people['10001'].conversations['group:123'].card, '小王');
});

test('非 QQ 平台不注册，也不写状态', async () => {
  const { ctx, prompt, commands, files } = fakeContext({ platforms: ['telegram'] });
  await activate(ctx);
  assert.equal(prompt.length, 0);
  assert.equal(commands.length, 0);
  assert.equal(files.size, 0);
});
