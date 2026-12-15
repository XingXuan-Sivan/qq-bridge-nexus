// 内置插件的装载与基本行为：memory 与 people 必须能从 retired-plugins 载入、
// 注册各自的能力，并且真的能跑（写一条、渲染一次、读回来）。
//
// 这里走真实内核 + 真实插件代码，不 mock 插件实现；只在 Agent 与网络边界上给桩。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPluginKernel } from '../../src/plugins/kernel.mjs';
import { createPromptRegistry } from '../../src/runtime/prompt-nodes.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));

function makeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retired-plugins-'));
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
    builtinRoot: path.join(ROOT, 'retired-plugins'),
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

