// 内置插件的装载与基本行为：memory 与 slang 必须能从 builtin-plugins 载入、
// 注册各自的能力，并且真的能跑（写一条、渲染一次、读回来）。
//
// 这里走真实内核 + 真实插件代码，不 mock 插件实现；只在 Agent 与网络边界上给桩。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPluginKernel } from '../src/plugins/kernel.mjs';
import { createPromptRegistry } from '../src/runtime/prompt-nodes.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

function makeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'builtin-plugins-'));
  fs.mkdirSync(path.join(root, 'plugins'), { recursive: true });
  fs.mkdirSync(path.join(root, 'state'), { recursive: true });
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ plugins: { enabled: true, plugins: {} } }), 'utf8');
  return root;
}

async function boot() {
  const root = makeRoot();
  const file = path.join(root, 'config.json');
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const promptNodes = createPromptRegistry();
  const kernel = await createPluginKernel({
    rootDir: path.join(root, 'plugins'),
    builtinRoot: path.join(ROOT, 'builtin-plugins'),
    stateDir: path.join(root, 'state'),
    log: () => {},
    config: read().plugins,
    saveConfig: (next) => fs.writeFileSync(file, JSON.stringify({ ...read(), plugins: next }, null, 2), 'utf8'),
    deps: { promptRegistry: promptNodes, askAgent: async () => ({ text: '[]' }) },
  });
  await kernel.init();
  return { kernel, promptNodes };
}

function renderContext(promptNodes, ctx) {
  return promptNodes.list()
    .filter((node) => Array.isArray(node.when?.profiles) && node.when.profiles.includes('context'))
    .map((node) => node.render(ctx))
    .filter((text) => typeof text === 'string' && text.trim())
    .join('\n');
}

test('内置插件：memory 与 slang 都从 builtin-plugins 载入并注册能力', async () => {
  const { kernel } = await boot();
  const list = kernel.status().plugins;
  for (const id of ['memory', 'slang']) {
    const item = list.find((plugin) => plugin.id === id);
    assert.ok(item, `缺少内置插件 ${id}`);
    assert.equal(item.status, 'active', `${id} 没有激活：${item.error}`);
    assert.equal(item.builtin, true, `${id} 应标记为内置`);
  }
  const memory = kernel.detail('memory');
  assert.deepEqual(memory.actions, [], '声明保留身份字段的动作组必须被拒绝');
  assert.deepEqual(memory.blocks, ['memory-notes']);
  assert.deepEqual(memory.manifest.actions.ops.map((op) => op.op), [
    'memory_recall', 'memory_note', 'memory_append', 'memory_query', 'memory_remove', 'memory_clear',
  ]);
  const slang = kernel.detail('slang');
  assert.deepEqual(slang.actions, ['slang_tools']);
  assert.deepEqual(slang.blocks, ['slang']);
  assert.ok(slang.hooks.includes('onEvent'), 'slang 需要 onEvent 才能收集消息');
  assert.deepEqual([...slang.manifest.events], ['message.received']);
  assert.deepEqual(slang.manifest.actions.ops.map((op) => op.op), ['slang_query', 'slang_submit']);
  await kernel.shutdown();
});

test('记忆插件：写入一条话题后能渲染进提示词，状态接口可读', async () => {
  const { kernel, promptNodes } = await boot();
  const key = 'qq:group:1000000007';
  const added = await kernel.handleConsoleRoute('memory', 'POST', '/entries', {
    body: { key, category: 'topic', content: '周四上线新的插件市场' },
  });
  assert.equal(added.status, 200, JSON.stringify(added.json));
  assert.equal(added.json.ok, true);

  const text = renderContext(promptNodes, { key });
  assert.match(text, /插件市场/, '话题应被注入');

  const state = await kernel.handleConsoleRoute('memory', 'GET', '/state', {});
  assert.equal(state.status, 200);
  assert.equal(state.json.ok, true);
  await kernel.shutdown();
});

test('黑话插件：手工新增已确认词条后进入提示词；词条可删', async () => {
  const { kernel, promptNodes } = await boot();
  const created = await kernel.handleConsoleRoute('slang', 'POST', '/entries', {
    body: { content: '赛博菩萨', meaning: '热心帮人调试设备的人', status: 'confirmed' },
  });
  assert.equal(created.status, 200, JSON.stringify(created.json));
  const id = created.json.entry.id;

  const text = renderContext(promptNodes, {});
  assert.match(text, /群聊黑话表/);
  assert.match(text, /赛博菩萨/);

  const removed = await kernel.handleConsoleRoute('slang', 'POST', '/entries/delete', { body: { id } });
  assert.equal(removed.status, 200, JSON.stringify(removed.json));
  assert.equal(renderContext(promptNodes, {}).includes('赛博菩萨'), false);
  await kernel.shutdown();
});

test('黑话插件：候选不会进提示词（只有已确认且有释义才注入）', async () => {
  const { kernel, promptNodes } = await boot();
  await kernel.handleConsoleRoute('slang', 'POST', '/entries', {
    body: { content: '蹲一手', status: 'candidate' },
  });
  assert.equal(renderContext(promptNodes, {}).includes('蹲一手'), false);
  await kernel.shutdown();
});
