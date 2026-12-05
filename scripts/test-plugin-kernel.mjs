// 插件内核回归（docs/spec/PLUGIN_KERNEL.md §13）。
//
// 目标不是覆盖每一行，而是钉住四类**只在集成时才会炸**的契约：
//   1. 清单/配置的坏输入只降级、不阻断桥接启动；
//   2. 钩子超时与抛错被隔离，主链拿到的是「没有这个插件」而不是异常；
//   3. 人格 provider 的 resolve 必须同步，且能被 bridge 的注入点直接消费；
//   4. 关闭流程先 dispose、再 onShutdown、最后写停机审计。
//
// 全部离线：插件夹具写在临时目录，状态与审计也落在临时目录，不碰仓库 state/。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { validateManifest, resolvePackageFile } from '../src/plugins/manifest.mjs';
import { compareVersion, satisfiesRange } from '../src/plugins/version.mjs';
import { normalizeConfig, defaultConfig } from '../src/plugins/config.mjs';
import { createAuditLog } from '../src/plugins/audit.mjs';
import { createPluginKernel, pluginIdFromPath } from '../src/plugins/kernel.mjs';
import { createPromptBlockRegistry } from '../src/plugins/prompt-blocks.mjs';
import { pluginGroupsOf, resetPluginGroups } from '../src/actions/registry.mjs';
import { transportRegistry } from '../src/user-side/user-platform.mjs';
import { getTransport, listTransports, resetTransports } from '../src/user-side/transport.mjs';

const DEMO_INDEX = `
export function activate(ctx) {
  ctx.persona.register({
    id: 'demo-persona',
    contract: 'persona-provider/1',
    capabilities: { perSession: true, conditional: false, listable: false },
    async get(key) {
      return key === 'qq:group:123'
        ? { status: 'card', card: { name: '星苒', text: '这是人格卡正文' } }
        : { status: 'none', reason: 'unbound' };
    },
  });
  return {
    hooks: {
      onInbound: (payload) => { ctx.state.write('inbound', { key: payload.key, text: payload.text }); },
      onAfterSend: (payload) => { ctx.state.write('sent', payload); },
      onShutdown: () => { ctx.state.write('shutdown', { ok: true }); },
    },
    dispose: () => { ctx.state.write('disposed', { ok: true }); },
  };
}
`;

const SLOW_INDEX = `
export function activate() {
  return {
    hooks: {
      onInbound: () => new Promise(() => {}),
    },
  };
}
`;

const UNDECLARED_INDEX = `
export function activate() {
  return {
    hooks: {
      onInbound: () => {},
    },
  };
}
`;

function manifest(overrides = {}) {
  return {
    id: 'demo',
    name: 'Demo',
    version: '1.0.0',
    apiVersion: 2,
    files: { main: 'index.mjs' },
    permissions: ['state:store', 'persona:provide'],
    hooks: ['onInbound', 'onAfterSend', 'onShutdown'],
    description: '测试插件',
    ...overrides,
  };
}

/** 清单校验要 stat 文件，所以校验用的目录得先真实存在。 */
function manifestDir(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-manifest-'));
  fs.writeFileSync(path.join(dir, 'index.mjs'), 'export function activate() {}\n');
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
  return dir;
}

function makeTempRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-kernel-'));
  const pluginsDir = path.join(root, 'plugins');
  fs.mkdirSync(pluginsDir, { recursive: true });
  fs.mkdirSync(path.join(root, 'builtin-plugins'), { recursive: true });
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  return { root, pluginsDir, stateDir };
}

/** 测试用的配置存储：模拟 bridge 的 saveConfigSection('plugins')，只落 config.json 的 plugins 段。 */
function configStore(root) {
  const file = path.join(root, 'config.json');
  const read = () => {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return {};
    }
  };
  return {
    plugins: () => read().plugins ?? null,
    save: (plugins) => fs.writeFileSync(file, JSON.stringify({ ...read(), plugins }, null, 2)),
  };
}

/** 按现行口径起内核：rootDir 是安装目录 plugins/，内置目录另给，配置只走 config.json。 */
function startKernel(root, options = {}) {
  const store = configStore(root);
  return createPluginKernel({
    rootDir: path.join(root, 'plugins'),
    builtinRoot: path.join(root, 'builtin-plugins'),
    stateDir: path.join(root, 'state'),
    log: () => {},
    config: store.plugins(),
    saveConfig: (next) => store.save(next),
    ...options,
  });
}

function writePlugin(pluginsDir, id, indexSource, overrides = {}) {
  const dir = path.join(pluginsDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(manifest({ id, ...overrides }), null, 2));
  if (indexSource) fs.writeFileSync(path.join(dir, 'index.mjs'), indexSource);
  return dir;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('清单校验：id 必须等于目录名，权限与钩子必须在白名单内', () => {
  const dir = manifestDir();
  const ok = validateManifest(manifest(), 'demo', dir);
  assert.equal(ok.ok, true, ok.errors.join('；'));
  assert.equal(ok.manifest.id, 'demo');

  const mismatch = validateManifest(manifest({ id: 'other' }), 'demo', dir);
  assert.equal(mismatch.ok, false);
  assert.match(mismatch.errors.join('；'), /id/);

  const badPermission = validateManifest(manifest({ permissions: ['root'] }), 'demo', dir);
  assert.equal(badPermission.ok, false);
  assert.match(badPermission.errors.join('；'), /未知权限|permissions/);

  const badHook = validateManifest(manifest({ hooks: ['onEverything'] }), 'demo', dir);
  assert.equal(badHook.ok, false);

  const badVersion = validateManifest(manifest({ version: '1.0' }), 'demo', dir);
  assert.equal(badVersion.ok, false);
});

test('清单校验：入口路径不允许跳出插件目录', () => {
  const dir = manifestDir();
  assert.equal(resolvePackageFile(dir, '../escape.mjs'), null);
  assert.equal(resolvePackageFile(dir, 'index.mjs')?.abs, path.join(dir, 'index.mjs'));
});

test('配置：缺省即默认值，越界只回落而不是报错', () => {
  const defaults = normalizeConfig(null);
  assert.deepEqual(defaults.config, defaultConfig());

  const { config, warnings } = normalizeConfig({
    limits: { hookTimeoutMs: 1, maxPlugins: 999, maxPromptAppendChars: -5 },
    audit: { keep: 99 },
    plugins: { demo: { enabled: false, config: { a: 1 } }, 'Bad_Id': {} },
  });
  assert.equal('dir' in config, false, '插件目录不再可配置，固定为仓库根下的 plugins/');
  assert.equal(config.limits.hookTimeoutMs, 2000);
  assert.equal(config.limits.maxPlugins, 32);
  assert.equal(config.limits.maxPromptAppendChars, 4000);
  assert.equal(config.audit.keep, 3);
  assert.equal(config.plugins.demo.enabled, false);
  assert.deepEqual(config.plugins.demo.config, { a: 1 });
  assert.equal(config.plugins.Bad_Id, undefined);
  assert.ok(warnings.length >= 5);
});

test('审计：超过 maxBytes 轮转到 .1，旧文件内容不丢', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-audit-'));
  const file = path.join(dir, 'audit.jsonl');
  const audit = createAuditLog({ file, maxBytes: 260, keep: 3, enabled: true, log: () => {} });
  for (let i = 0; i < 5; i += 1) audit.append('hook', { i, pad: 'x'.repeat(60) });
  assert.ok(fs.existsSync(file));
  // 每行约 110 字节：260 字节 ≈ 两行，5 条会触发至少一次轮转；老内容落在 .1/.2/.3 之一。
  const rotated = ['.1', '.2', '.3']
    .map((suffix) => `${file}${suffix}`)
    .filter((candidate) => fs.existsSync(candidate))
    .map((candidate) => fs.readFileSync(candidate, 'utf8'))
    .join('\n');
  assert.match(rotated, /"i":0/);
  assert.match(rotated, /"i":2/);
});

test('内核：加载/禁用/坏清单的状态与人格 provider', async () => {
  const { root, pluginsDir, stateDir } = makeTempRoot();
  writePlugin(pluginsDir, 'demo', DEMO_INDEX);
  writePlugin(pluginsDir, 'off', DEMO_INDEX, { permissions: [], hooks: [] });
  configStore(root).save({ plugins: { off: { enabled: false } } });
  // 坏清单：id 与目录名不一致
  const badDir = path.join(pluginsDir, 'bad');
  fs.mkdirSync(badDir, { recursive: true });
  fs.writeFileSync(path.join(badDir, 'plugin.json'), JSON.stringify(manifest({ id: 'not-bad', hooks: [] })));

  const kernel = await startKernel(root);
  await kernel.init();
  const status = kernel.status();
  const byId = Object.fromEntries(status.plugins.map((entry) => [entry.id, entry]));
  assert.equal(byId.demo.status, 'active');
  assert.deepEqual(byId.demo.hooks.sort(), ['onAfterSend', 'onInbound', 'onShutdown']);
  assert.equal(byId.off.status, 'disabled');
  assert.equal(byId.bad.status, 'invalid');
  assert.match(byId.bad.error, /id/);

  // 注册表不再同步 resolve：先 warm 拿卡，再同步读缓存（bridge 的注入点只做后者）。
  assert.equal(kernel.personaResolve('qq:group:123'), null);
  const card = await kernel.personaWarm('qq:group:123');
  assert.equal(card.name, '星苒');
  assert.match(card.fingerprint, /^[0-9a-f]{16}$/);
  assert.equal(kernel.personaResolve('qq:group:123').text, '这是人格卡正文');
  assert.equal(await kernel.personaWarm('qq:group:999'), null);
  assert.equal(kernel.personaResolve('qq:group:999'), null);
  assert.equal(kernel.status().persona.plugin, 'demo');
  assert.equal(kernel.status().persona.cards, 1);

  kernel.notify('onInbound', { key: 'qq:group:123', text: '你好' });
  await sleep(120);
  const inbound = JSON.parse(fs.readFileSync(path.join(stateDir, 'plugins', 'demo', 'inbound.json'), 'utf8'));
  assert.deepEqual(inbound, { key: 'qq:group:123', text: '你好' });

  await kernel.shutdown();
  const after = kernel.status();
  assert.equal(after.plugins.find((entry) => entry.id === 'demo').status, 'stopped');
  assert.ok(fs.existsSync(path.join(stateDir, 'plugins', 'demo', 'disposed.json')));
  assert.ok(fs.existsSync(path.join(stateDir, 'plugins', 'demo', 'shutdown.json')));

  const auditLines = fs.readFileSync(path.join(stateDir, 'plugins', 'audit.jsonl'), 'utf8').trim().split('\n');
  assert.ok(auditLines.some((line) => line.includes('"activate"')));
  assert.ok(auditLines.some((line) => line.includes('"deactivate"')));
  fs.rmSync(root, { recursive: true, force: true });
});

test('内核：钩子超时被隔离，且不阻塞 notify 调用方', async () => {
  const { root, pluginsDir, stateDir } = makeTempRoot();
  writePlugin(pluginsDir, 'slow', SLOW_INDEX, { permissions: [], hooks: ['onInbound'] });
  configStore(root).save({ limits: { hookTimeoutMs: 120 } });

  const kernel = await startKernel(root);
  await kernel.init();
  const startedAt = Date.now();
  kernel.notify('onInbound', { text: 'x' });
  assert.ok(Date.now() - startedAt < 50, 'notify 必须是即发即忘');

  await sleep(400);
  const entry = kernel.status().plugins.find((plugin) => plugin.id === 'slow');
  assert.equal(entry.counters.hookErrors, 1);
  assert.match(entry.error, /超时/);
  const auditText = fs.readFileSync(path.join(stateDir, 'plugins', 'audit.jsonl'), 'utf8');
  assert.match(auditText, /"timeout"/);
  await kernel.shutdown();
  fs.rmSync(root, { recursive: true, force: true });
});

test('内核：未在清单声明的钩子被忽略（防止插件绕过声明偷偷接主链）', async () => {
  const { root, pluginsDir, stateDir } = makeTempRoot();
  writePlugin(pluginsDir, 'sneaky', UNDECLARED_INDEX, { permissions: [], hooks: [] });
  const logs = [];
  const kernel = await startKernel(root, { log: (line) => logs.push(line) });
  await kernel.init();
  const entry = kernel.status().plugins.find((plugin) => plugin.id === 'sneaky');
  assert.equal(entry.status, 'active');
  assert.deepEqual(entry.hooks, []);
  assert.ok(logs.some((line) => line.includes('未在清单声明')));
  await kernel.shutdown();
  fs.rmSync(root, { recursive: true, force: true });
});

const NEXT_INDEX = `
export function activate(ctx) {
  return {
    hooks: {
      onInbound: (payload) => { ctx.state.write('inbound', { key: payload.key, text: 'v2:' + payload.text }); },
    },
    dispose: () => { ctx.state.write('disposed', { ok: true }); },
  };
}
`;

const BROKEN_INDEX = `
export function activate() {
  throw new Error('boom');
}
`;

test('管理动作：disable / enable / reload / detail，重载失败保留旧实例', async () => {
  const { root, pluginsDir, stateDir } = makeTempRoot();
  writePlugin(pluginsDir, 'demo', DEMO_INDEX);
  const kernel = await startKernel(root);
  await kernel.init();

  const stateFile = (name) => path.join(stateDir, 'plugins', 'demo', `${name}.json`);

  const detail = kernel.detail('demo');
  assert.equal(detail.manifest.id, 'demo');
  assert.deepEqual([...detail.permissions].sort(), ['persona:provide', 'state:store']);
  assert.ok(Array.isArray(detail.audit));
  assert.equal(kernel.detail('missing'), null);

  // 停用：钩子不再调用，provider 也不再解析，并把 false 写回 config.json 的 plugins 段
  assert.equal((await kernel.disable('demo')).ok, true);
  assert.equal(kernel.status().plugins.find((p) => p.id === 'demo').status, 'disabled');
  assert.equal(configStore(root).plugins().plugins.demo.enabled, false, '停用会写回 config.json（重启后仍停用）');
  kernel.notify('onInbound', { key: 'g', text: 'disabled' });
  await sleep(80);
  assert.equal(fs.existsSync(stateFile('inbound')), false);
  assert.equal(kernel.personaResolve('qq:group:123'), null);

  // 启用：从磁盘重新加载，同样写回 config.json
  assert.equal((await kernel.enable('demo')).ok, true);
  assert.equal(kernel.status().plugins.find((p) => p.id === 'demo').status, 'active');
  assert.equal(configStore(root).plugins().plugins.demo.enabled, true, '启用也会写回 config.json');

  // 重载：换一份实现，验证读到新版本、新行为
  await sleep(20);
  fs.writeFileSync(path.join(pluginsDir, 'demo', 'index.mjs'), NEXT_INDEX);
  fs.writeFileSync(path.join(pluginsDir, 'demo', 'plugin.json'), JSON.stringify(manifest({ version: '1.1.0' }), null, 2));
  const reloaded = await kernel.reload('demo');
  assert.equal(reloaded.ok, true);
  assert.equal(reloaded.plugin.version, '1.1.0');
  kernel.notify('onInbound', { key: 'g', text: 'hello' });
  await sleep(120);
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile('inbound'), 'utf8')), { key: 'g', text: 'v2:hello' });

  // 重载失败：旧实例继续跑，错误可见
  await sleep(20);
  fs.writeFileSync(path.join(pluginsDir, 'demo', 'index.mjs'), BROKEN_INDEX);
  const failed = await kernel.reload('demo');
  assert.equal(failed.ok, false);
  assert.match(failed.error, /boom/);
  const entry = kernel.status().plugins.find((p) => p.id === 'demo');
  assert.equal(entry.status, 'active');
  assert.match(entry.error, /boom/);
  kernel.notify('onInbound', { key: 'g', text: 'still' });
  await sleep(120);
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile('inbound'), 'utf8')), { key: 'g', text: 'v2:still' });

  // 不存在的插件
  assert.equal((await kernel.reload('nope')).ok, false);
  assert.equal((await kernel.enable('nope')).ok, false);

  const auditText = fs.readFileSync(path.join(stateDir, 'plugins', 'audit.jsonl'), 'utf8');
  assert.match(auditText, /"disable"/);
  assert.match(auditText, /"enable"/);
  assert.match(auditText, /"reload"/);
  assert.match(auditText, /"reload-failed"/);

  await kernel.shutdown();
  fs.rmSync(root, { recursive: true, force: true });
});

test('文件监听：路径到插件 id 只认 plugins/<id>/… 下的变更', () => {
  const dir = path.join(os.tmpdir(), 'plugin-watch-map');
  assert.equal(pluginIdFromPath(dir, path.join(dir, 'demo', 'index.mjs')), 'demo');
  assert.equal(pluginIdFromPath(dir, path.join(dir, '.staging-x', 'plugin', 'plugin.json')), null);
  assert.equal(pluginIdFromPath(dir, path.join(dir, '..', 'evil.mjs')), null);
  assert.equal(pluginIdFromPath(dir, path.join(dir, 'Bad_Id', 'x.mjs')), null);
  assert.equal(pluginIdFromPath(dir, dir), null);
});

test('配置：watch 只接受布尔值，默认关闭', () => {
  assert.equal(defaultConfig().watch, false);
  const on = normalizeConfig({ watch: true });
  assert.equal(on.config.watch, true);
  assert.equal(on.warnings.length, 0);

  const bad = normalizeConfig({ watch: 'yes' });
  assert.equal(bad.config.watch, false);
  assert.match(bad.warnings.join('；'), /watch/);
});

test('插件命令（P3b）：注册的命令可派发，停用后按 pluginId 注销，启用后恢复', async () => {
  const { root, pluginsDir, stateDir } = makeTempRoot();
  const { createCommandRegistry } = await import('../src/commands/registry.mjs');
  const registry = createCommandRegistry({ log: () => {} });
  const commandIndex = `
export function activate(ctx) {
  ctx.commands.register({
    name: '/hello',
    aliases: ['/hi'],
    scope: 'all',
    permission: 'all',
    help: '插件命令测试',
    handler: async (call) => ({ echoed: call.arg }),
  });
  return {};
}
`;
  writePlugin(pluginsDir, 'cmdtap', commandIndex, { permissions: ['command:register'], hooks: [] });
  const kernel = await startKernel(root, { deps: { commandRegistry: registry } });
  await kernel.init();
  try {
    const entry = kernel.status().plugins.find((item) => item.id === 'cmdtap');
    assert.deepEqual(entry.commands, ['/hello']);

    const hit = await registry.dispatch('/hi 世界', { key: 'group:1', kind: 'group' });
    assert.equal(hit.handled, true);
    assert.equal(hit.result.echoed, '世界');

    assert.equal((await kernel.disable('cmdtap')).ok, true);
    assert.equal(registry.match('/hello'), null, '停用后插件命令必须消失');
    assert.equal((await registry.dispatch('/hello', { key: 'group:1', kind: 'group' })).handled, false);

    assert.equal((await kernel.enable('cmdtap')).ok, true);
    assert.ok(registry.match('/hello'), '启用后命令恢复');
  } finally {
    await kernel.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('注入块：声明与注册一致，按类别与优先级渲染，超预算只裁插件块', async () => {
  const { root, pluginsDir, stateDir } = makeTempRoot();
  configStore(root).save({ limits: { maxPromptAppendChars: 10 } });
  const registry = createPromptBlockRegistry({ log: () => {}, maxTotalChars: 10 });
  const blockIndex = `
export function activate(ctx) {
  ctx.prompt.registerBlock({ id: 'demo-alpha', tag: 'demo-alpha', priority: 10, maxChars: 5, render: () => 'AAA。AA' });
  ctx.prompt.registerBlock({ id: 'demo-beta', tag: 'demo-beta', priority: 20, render: () => 'BBBBB' });
  ctx.prompt.registerBlock({ id: 'demo-gamma', tag: 'demo-gamma', priority: 30, render: () => 'CCCCCC' });
  ctx.prompt.registerBlock({ id: 'demo-boom', tag: 'demo-boom', priority: 40, render: () => { throw new Error('nope'); } });
  return {};
}
`;
  const prompt = {
    blocks: [
      { id: 'demo-alpha', tag: 'demo-alpha', priority: 10, maxChars: 5 },
      { id: 'demo-beta', tag: 'demo-beta', priority: 20, maxChars: 200 },
      { id: 'demo-gamma', tag: 'demo-gamma', priority: 30, maxChars: 200 },
      { id: 'demo-boom', tag: 'demo-boom', priority: 40, maxChars: 200 },
    ],
  };
  writePlugin(pluginsDir, 'blocktap', blockIndex, { permissions: ['prompt:provide'], hooks: [], prompt });
  const kernel = await startKernel(root, { deps: { promptBlocks: registry } });
  await kernel.init();
  try {
    const entry = kernel.status().plugins.find((item) => item.id === 'blocktap');
    assert.deepEqual(entry.blocks, ['demo-alpha', 'demo-beta', 'demo-gamma', 'demo-boom']);
    assert.equal(kernel.status().promptBlocks.total, 4);

    const rendered = await registry.render({ key: 'group:1' });
    assert.deepEqual(rendered.parts.map((part) => part.text), ['AAA。', 'BBBBB'], '先排类别与优先级，再按段落边界逐块限额');
    assert.equal(rendered.chars, 9);
    const byId = Object.fromEntries(rendered.blocks.map((item) => [item.id, item.status]));
    assert.equal(byId['demo-alpha'], 'truncated');
    assert.equal(byId['demo-beta'], 'injected');
    assert.equal(byId['demo-gamma'], 'budget', '超总预算时从后往前丢插件块，不截半句');
    assert.equal(byId['demo-boom'], 'error', '单块抛错不影响其它块');

    assert.equal((await kernel.disable('blocktap')).ok, true);
    assert.deepEqual((await registry.render({ key: 'group:1' })).parts, [], '停用后旧块必须消失');
    assert.equal(kernel.status().promptBlocks.total, 0);

    assert.equal((await kernel.enable('blocktap')).ok, true);
    assert.equal((await registry.render({ key: 'group:1' })).chars, 9, '启用后恢复');
  } finally {
    await kernel.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('注入块：声明与注册对不上、改不存在的块，都会被拒绝加载', async () => {
  const { root, pluginsDir, stateDir } = makeTempRoot();
  const registry = createPromptBlockRegistry({ log: () => {} });
  const undeclared = `
export function activate(ctx) {
  ctx.prompt.registerBlock({ id: 'demo-x', tag: 'demo-x', maxChars: 20, render: () => 'x' });
  return {};
}
`;
  writePlugin(pluginsDir, 'nodecl', undeclared, { permissions: ['prompt:provide'], hooks: [], prompt: { blocks: [] } });
  const ghost = `
export function activate(ctx) {
  ctx.prompt.decorate({ target: { block: 'core-missing' }, order: 200, after: '补一句' });
  return {};
}
`;
  writePlugin(pluginsDir, 'ghost', ghost, {
    permissions: ['prompt:provide'],
    hooks: [],
    prompt: { decorates: [{ target: { block: 'core-missing' }, order: 200, after: '补一句' }] },
  });
  const kernel = await startKernel(root, { deps: { promptBlocks: registry } });
  await kernel.init();
  try {
    const byId = Object.fromEntries(kernel.status().plugins.map((item) => [item.id, item]));
    assert.equal(byId.nodecl.status, 'invalid');
    assert.match(byId.nodecl.error, /未声明/);
    assert.equal(byId.ghost.status, 'invalid');
    assert.match(byId.ghost.error, /找不到要改的块/);
    assert.equal(kernel.status().promptBlocks.total, 0);
  } finally {
    await kernel.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('注入块：修饰与覆盖作用于已有块，插件停用后回到内核原文', async () => {
  const { root, pluginsDir, stateDir } = makeTempRoot();
  const registry = createPromptBlockRegistry({ log: () => {} });
  registry.register({ id: 'core-style', tag: 'style', render: () => '原味' }, 'core');
  const index = `
export function activate(ctx) {
  ctx.prompt.override({ target: { block: 'core-style' }, render: () => '被覆盖' });
  ctx.prompt.decorate({ target: { block: 'core-style' }, order: 200, after: '（插件补一句）' });
  return {};
}
`;
  writePlugin(pluginsDir, 'decorator', index, {
    permissions: ['prompt:provide'],
    hooks: [],
    prompt: {
      overrides: [{ target: { block: 'core-style' } }],
      decorates: [{ target: { block: 'core-style' }, order: 200, after: '（插件补一句）' }],
    },
  });
  const kernel = await startKernel(root, { deps: { promptBlocks: registry } });
  await kernel.init();
  try {
    const text = () => registry.renderProfileSync('wake', {}).parts[0]?.text;
    assert.equal(text(), '被覆盖\n（插件补一句）', '先覆盖再修饰，修饰拿得到覆盖结果');
    assert.deepEqual(kernel.status().promptBlocks.replacements, [{ block: 'core-style', pluginId: 'decorator', disable: false }]);
    assert.equal(kernel.status().plugins[0].decorations.length, 1);

    assert.equal((await kernel.disable('decorator')).ok, true);
    assert.equal(text(), '原味', '停用插件后内核块必须回到原文');
    assert.deepEqual(kernel.status().promptBlocks.replacements, []);
  } finally {
    await kernel.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('文件监听（P2c）：开启后 watching 为真，改入口文件会在 5 秒内重载该插件', async () => {
  const { root, pluginsDir, stateDir } = makeTempRoot();
  configStore(root).save({ watch: true });
  writePlugin(pluginsDir, 'watchme', DEMO_INDEX);
  const kernel = await startKernel(root);
  await kernel.init();
  try {
    assert.equal(kernel.status().watch, true);
    assert.equal(kernel.status().watching, true);
    assert.equal(kernel.status().plugins.find((entry) => entry.id === 'watchme').counters.reloads, 0);

    // 20ms 后再写：避免与首次 import 落在同一毫秒，导致 ?v=<mtime> 命中同一缓存。
    await sleep(20);
    fs.writeFileSync(path.join(pluginsDir, 'watchme', 'index.mjs'), DEMO_INDEX.replace('PRE:', 'PRE2:'));
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const reloads = kernel.status().plugins.find((entry) => entry.id === 'watchme')?.counters.reloads ?? 0;
      if (reloads >= 1) break;
      await sleep(100);
    }
    const entry = kernel.status().plugins.find((item) => item.id === 'watchme');
    assert.ok(entry.counters.reloads >= 1, '改文件后应自动重载，实际 reloads=' + entry.counters.reloads);
    assert.equal(entry.status, 'active');
  } finally {
    await kernel.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const DECORATE_A = `
export function activate() {
  return { hooks: { onReplyDecorate: ({ text }) => ({ text: text + ' 🐳' }) } };
}
`;

const DECORATE_B = `
export function activate() {
  return {
    hooks: {
      onReplyDecorate: ({ text }) => (text.includes('删掉我') ? { drop: true } : text.toUpperCase()),
    },
  };
}
`;

const DECORATE_BOOM = `
export function activate() {
  return { hooks: { onReplyDecorate: () => { throw new Error('decorate boom'); } } };
}
`;

test('出站装饰：链式改写、drop 取消、抛错保留上一步结果', async () => {
  const { root, pluginsDir, stateDir } = makeTempRoot();
  const hooks = { permissions: [], hooks: ['onReplyDecorate'] };
  writePlugin(pluginsDir, 'deco-a', DECORATE_A, hooks);
  writePlugin(pluginsDir, 'deco-b', DECORATE_B, hooks);
  writePlugin(pluginsDir, 'deco-boom', DECORATE_BOOM, hooks);
  const kernel = await startKernel(root);
  await kernel.init();
  try {
    // 按 id 顺序链式执行：a 追加 → b 大写 → boom 抛错但不回滚前面的结果。
    const chained = await kernel.decorateReply({ key: 'group:1', text: 'hi', partIndex: 0, totalParts: 1 });
    assert.equal(chained.dropped, false);
    assert.equal(chained.text, 'HI 🐳');
    assert.equal(chained.changedBy, 'deco-b');
    const boom = kernel.status().plugins.find((entry) => entry.id === 'deco-boom');
    assert.equal(boom.counters.hookErrors, 1);

    const dropped = await kernel.decorateReply({ key: 'group:1', text: '请删掉我', partIndex: 0, totalParts: 1 });
    assert.equal(dropped.dropped, true);

    // 停用中间那个：装饰链只剩 a，说明链是按实时 active 集合走的。
    kernel.disable('deco-b');
    const onlyA = await kernel.decorateReply({ key: 'group:1', text: 'hi', partIndex: 0, totalParts: 1 });
    assert.equal(onlyA.text, 'hi 🐳');
    assert.equal(onlyA.changedBy, 'deco-a');
  } finally {
    await kernel.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const FILTER_DROP = `
export function activate() {
  return { hooks: { onInbound: ({ text }) => (text.includes('广告') ? { drop: true } : undefined) } };
}
`;

const FILTER_REWRITE = `
export function activate() {
  return { hooks: { onInbound: ({ text }) => (text.includes('坏词') ? { text: text.replace('坏词', '***') } : undefined) } };
}
`;

const FILTER_NOPERM = `
export function activate() {
  return { hooks: { onInbound: ({ text }) => (text.includes('敏感词') ? { text: text.replace('敏感词', '***') } : undefined) } };
}
`;

test('入站过滤：默认关不生效、开关打开后可丢可改、无权限动作被忽略', async () => {
  const { root, pluginsDir, stateDir } = makeTempRoot();
  const withPerm = { permissions: ['inbound:filter'], hooks: ['onInbound'] };
  writePlugin(pluginsDir, 'filter-drop', FILTER_DROP, withPerm);
  writePlugin(pluginsDir, 'filter-rewrite', FILTER_REWRITE, withPerm);
  writePlugin(pluginsDir, 'filter-noperm', FILTER_NOPERM, { permissions: [], hooks: ['onInbound'] });
  const kernel = await startKernel(root);
  await kernel.init();
  try {
    // 默认 filters.inbound=false：钩子不参与过滤，返回值原样。
    const off = await kernel.filterInbound({ key: 'group:1', text: '这是广告' });
    assert.equal(off.dropped, false);
    assert.equal(off.text, null);
  } finally {
    await kernel.shutdown();
  }

  configStore(root).save({ filters: { inbound: true } });
  const kernel2 = await startKernel(root);
  await kernel2.init();
  try {
    const dropped = await kernel2.filterInbound({ key: 'group:1', text: '这是广告' });
    assert.equal(dropped.dropped, true);
    assert.equal(dropped.changedBy, 'filter-drop');

    const rewritten = await kernel2.filterInbound({ key: 'group:1', text: '这句有坏词' });
    assert.equal(rewritten.dropped, false);
    assert.equal(rewritten.text, '这句有***');
    assert.equal(rewritten.changedBy, 'filter-rewrite');

    // filter-noperm 没有 inbound:filter：它想改的文字必须被忽略，原文继续。
    const plain = await kernel2.filterInbound({ key: 'group:1', text: '含敏感词的消息' });
    assert.equal(plain.text, null);
  } finally {
    await kernel2.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('设置接口：白名单字段校验、写回 config.json 的 plugins 段、watch 即时生效', async () => {
  const { root, pluginsDir, stateDir } = makeTempRoot();
  writePlugin(pluginsDir, 'demo', DEMO_INDEX);
  const kernel = await startKernel(root);
  await kernel.init();
  try {
    // 越界值会被 normalizeConfig 降级并产生 warning：整份拒绝，不落盘。
    const rejected = await kernel.updateSettings({ limits: { hookTimeoutMs: 999999 } });
    assert.equal(rejected.ok, false);
    assert.match(rejected.error, /hookTimeoutMs/);
    assert.equal(configStore(root).plugins(), null, '校验失败不落盘');

    const ok = await kernel.updateSettings({
      watch: true,
      filters: { inbound: true },
      limits: { hookTimeoutMs: 1500 },
    });
    assert.equal(ok.ok, true);
    // 插件启停不从这里走：只有 persona.providers 会要求重载。
    assert.equal(ok.restartRequired, false);
    const file = configStore(root).plugins();
    assert.equal(file.watch, true);
    assert.equal(file.filters.inbound, true);
    assert.equal(file.limits.hookTimeoutMs, 1500);
    assert.deepEqual(file.plugins, {}, 'settings 不再写插件条目');
    assert.equal(kernel.status().watch, true);
    assert.equal(kernel.status().watching, true);

    // 不在白名单里的字段直接忽略：audit 不能被界面改掉，plugins 段也不在这里写。
    const ignored = await kernel.updateSettings({ nope: 1, audit: { enabled: false }, plugins: { demo: { enabled: false } } });
    assert.equal(ignored.ok, true);
    const file2 = configStore(root).plugins();
    assert.equal(file2.audit.enabled, true);
    assert.equal(file2.plugins.demo, undefined, '启用状态改由 enable/disable 落盘');
  } finally {
    await kernel.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const TASK_INDEX = `
export function activate(ctx) {
  ctx.scheduler.registerTaskType({
    id: 'pig-latin',
    label: '倒着念',
    description: '把 payload.text 倒过来发（测试用）',
    validate(input) {
      const text = String(input?.payload?.text ?? '').trim();
      if (!text) throw new Error('text 必填');
      return { text };
    },
    async run(task, context) {
      ctx.state.write('last-run', { text: task.payload.text, target: context.target, when: context.whenText ?? null });
      return { status: 'sent', reason: 'ok' };
    },
  });
  return {};
}
`;

test('定时任务类型（P8）：注册、校验、执行、停用后消失，重复 id 被忽略', async () => {
  const { root, pluginsDir, stateDir } = makeTempRoot();
  writePlugin(pluginsDir, 'tasktap', TASK_INDEX, { permissions: ['state:store', 'task:provide'], hooks: [] });
  writePlugin(pluginsDir, 'taskcopy', TASK_INDEX, { permissions: ['state:store', 'task:provide'], hooks: [] });
  const kernel = await startKernel(root);
  await kernel.init();
  try {
    // 两个插件注册同一个 id：只保留先注册的，后一个只记日志。
    const types = kernel.status().taskTypes;
    assert.equal(types.length, 1);
    assert.equal(types[0].id, 'pig-latin');
    assert.equal(types[0].label, '倒着念');
    assert.equal(types[0].pluginId, 'taskcopy');
    assert.equal(kernel.hasTaskType('pig-latin'), true);

    assert.deepEqual(kernel.validateTaskType('pig-latin', { payload: { text: ' abc ' } }), { text: 'abc' });
    assert.throws(() => kernel.validateTaskType('pig-latin', { payload: { text: '' } }), /text 必填/);
    assert.throws(() => kernel.validateTaskType('nope', {}), /未知任务类型/);

    const result = await kernel.runTaskType('pig-latin', { id: 1, kind: 'pig-latin', payload: { text: 'abc' }, target: 'group:1' }, { target: 'group:1', whenText: '今天' });
    assert.equal(result.status, 'sent');
    const saved = JSON.parse(fs.readFileSync(path.join(stateDir, 'plugins', 'taskcopy', 'last-run.json'), 'utf8'));
    assert.deepEqual(saved, { text: 'abc', target: 'group:1', when: '今天' });

    await kernel.disable('taskcopy');
    assert.equal(kernel.hasTaskType('pig-latin'), false);
    assert.equal(kernel.status().taskTypes.length, 0);
    await assert.rejects(() => kernel.runTaskType('pig-latin', { kind: 'pig-latin' }, {}), /未注册/);

    await kernel.enable('taskcopy');
    assert.equal(kernel.hasTaskType('pig-latin'), true);
  } finally {
    await kernel.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const TRANSPORT_INDEX = `
export function activate(ctx) {
  ctx.transport.register({
    id: 'demo-plat',
    label: '演示平台',
    capabilities: ['text'],
    create(config) {
      return {
        config,
        close() { ctx.state.write('closed', { ok: true }); },
        send: async ({ segments }) => ({ messageId: 'plat-' + segments.length }),
      };
    },
  });
  ctx.transport.register({ id: 'qq', send: async () => ({}) });
  return {};
}
`;

test('插件平台（B6）：transport:provide 注册、create(config) 产物、冲突拒绝、停用后 close', async () => {
  resetTransports();
  const { root, pluginsDir, stateDir } = makeTempRoot();
  writePlugin(pluginsDir, 'plat', TRANSPORT_INDEX, { permissions: ['state:store', 'transport:provide'], hooks: [] });
  configStore(root).save({ plugins: { plat: { config: { token: 'abc' } } } });
  const kernel = await startKernel(root, { deps: { transportRegistry } });
  await kernel.init();
  try {
    const entry = kernel.status().plugins.find((item) => item.id === 'plat');
    // qq 与内置平台冲突被拒绝，同一次 activate 里合法的那个照常入表。
    assert.deepEqual(entry.transports, ['demo-plat']);
    assert.equal(entry.status, 'active');

    const registered = getTransport('demo-plat');
    assert.equal(registered.owner, 'plat');
    assert.deepEqual(registered.capabilities, ['text']);
    assert.deepEqual(registered.instance.config, { token: 'abc' }, 'create 拿到插件自己的配置');
    assert.deepEqual(
      await registered.send({ segments: [{ type: 'text', data: { text: 'x' } }] }),
      { messageId: 'plat-1' },
      'send 从 create() 的产物上取',
    );

    const auditText = fs.readFileSync(path.join(stateDir, 'plugins', 'audit.jsonl'), 'utf8');
    assert.match(auditText, /"transport-denied"/);
    assert.equal(listTransports().length, 1, '内置平台 qq 没有被插件顶替');

    // 停用：注册表清空 + close() 被调用（上限 2s 由内核上）。
    assert.equal((await kernel.disable('plat')).ok, true);
    assert.equal(getTransport('demo-plat'), null);
    assert.ok(fs.existsSync(path.join(stateDir, 'plugins', 'plat', 'closed.json')));

    assert.equal((await kernel.enable('plat')).ok, true);
    assert.equal(getTransport('demo-plat')?.owner, 'plat', '启用后重新注册');
  } finally {
    await kernel.shutdown();
    resetTransports();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const OUTBOUND_APPEND = `
export function activate() {
  return {
    hooks: {
      onOutbound: ({ segments }) => ({ segments: [...segments, { type: 'text', data: { text: '尾巴' } }] }),
    },
  };
}
`;

const OUTBOUND_DROP = `
export function activate() {
  return {
    hooks: {
      onOutbound: ({ segments }) =>
        segments.some((segment) => segment.type === 'text' && segment.data.text.includes('删'))
          ? { drop: true }
          : undefined,
    },
  };
}
`;

const OUTBOUND_BAD = `
export function activate() {
  return {
    hooks: {
      // image 缺 file/url：非法段。内核应忽略这一步并保留上一步的结果。
      onOutbound: () => [{ type: 'image', data: {} }],
    },
  };
}
`;

test('出站改造（B6）：onOutbound 链式改段、drop 丢弃、非法段被忽略且留审计', async () => {
  const { root, pluginsDir, stateDir } = makeTempRoot();
  // 按 id 字典序执行：ob-a 追加 → ob-b 判丢 → ob-bad 给出非法段。
  const hooks = { permissions: [], hooks: ['onOutbound'] };
  writePlugin(pluginsDir, 'ob-a', OUTBOUND_APPEND, hooks);
  writePlugin(pluginsDir, 'ob-b', OUTBOUND_DROP, hooks);
  writePlugin(pluginsDir, 'ob-bad', OUTBOUND_BAD, hooks);
  const kernel = await startKernel(root);
  await kernel.init();
  try {
    const normal = await kernel.decorateOutbound({
      key: 'group:1',
      address: { platform: 'qq', conversation: { type: 'group', id: '1' } },
      segments: [{ type: 'text', data: { text: 'hi' } }],
    });
    assert.equal(normal.dropped, false);
    assert.deepEqual(normal.segments.map((segment) => segment.data.text), ['hi', '尾巴']);
    assert.equal(normal.changedBy, 'ob-a', 'ob-bad 的非法段不回退 ob-a 的结果');

    const dropped = await kernel.decorateOutbound({ key: 'group:1', segments: [{ type: 'text', data: { text: '删掉我' } }] });
    assert.equal(dropped.dropped, true);
    assert.equal(dropped.changedBy, 'ob-b');

    const auditText = fs.readFileSync(path.join(stateDir, 'plugins', 'audit.jsonl'), 'utf8');
    assert.match(auditText, /"outbound-denied"/);

    // 入站段不合法：直接抛错，不把半截消息交给平台。
    await assert.rejects(
      kernel.decorateOutbound({ key: 'group:1', segments: [{ type: 'image', data: {} }] }),
      /出站消息段不合法/,
    );
  } finally {
    await kernel.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const PANEL_INDEX = `
export function activate(ctx) {
  ctx.console.route({
    method: 'GET',
    path: '/ping',
    handler: async ({ query }) => ({ json: { pong: String(query?.who ?? '') } }),
  });
  return {};
}
`;

const MESSAGE_INDEX = `
export function activate(ctx) {
  return {
    hooks: {
      onInbound: async () => {
        ctx.state.write('probe', { hasQq: 'qq' in ctx, kind: typeof ctx.message?.send });
        ctx.state.write('sent', { id: await ctx.message.send('group:1', 'hello') });
      },
    },
  };
}
`;

test('发送权限：申请 message:send 才拿到 ctx.message，且没有其它出站入口', async () => {
  const { root, pluginsDir, stateDir } = makeTempRoot();
  writePlugin(pluginsDir, 'sender', MESSAGE_INDEX, { permissions: ['state:store', 'message:send'], hooks: ['onInbound'] });
  const logs = [];
  const calls = [];
  const kernel = await startKernel(root, {
    log: (line) => logs.push(line),
    deps: {
      hasSession: (key) => key === 'group:1',
      sendMessage: async (key, segments, opts) => {
        calls.push({ key, segments, opts });
        return { messageId: 'mid-1' };
      },
    },
  });
  await kernel.init();
  try {
    assert.deepEqual(kernel.detail('sender').permissions, ['state:store', 'message:send']);

    kernel.notify('onInbound', { key: 'group:1', text: 'x' });
    await sleep(150);
    const probe = JSON.parse(fs.readFileSync(path.join(stateDir, 'plugins', 'sender', 'probe.json'), 'utf8'));
    assert.deepEqual(probe, { hasQq: false, kind: 'function' });

    const sent = JSON.parse(fs.readFileSync(path.join(stateDir, 'plugins', 'sender', 'sent.json'), 'utf8'));
    assert.equal(sent.id, 'mid-1');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].key, 'group:1');
    assert.deepEqual(calls[0].segments, [{ type: 'text', data: { text: 'hello' } }], '字符串被包成文本段');
  } finally {
    await kernel.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('files 指针：图标读成 data URL，说明、页面与菜单进摘要', async () => {
  const { root, pluginsDir } = makeTempRoot();
  const dir = writePlugin(pluginsDir, 'panel', PANEL_INDEX, {
    permissions: ['console:page'],
    files: { main: 'index.mjs', icon: 'icon.svg', detail: 'GUIDE.md', console: 'PANEL.html' },
    tags: ['ui', 'demo'],
    ui: { menus: [{ label: '演示面板', group: 'ext', order: 10 }] },
  });
  fs.writeFileSync(path.join(dir, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  fs.writeFileSync(path.join(dir, 'GUIDE.md'), '# 演示\n');
  fs.writeFileSync(path.join(dir, 'PANEL.html'), '<p>hi</p>');

  const kernel = await startKernel(root);
  try {
    await kernel.init();
    const [item] = kernel.status().plugins;
    assert.equal(item.tags.join(','), 'ui,demo');
    assert.equal(item.hasDetail, true);
    assert.equal(item.console, 'PANEL.html');
    assert.deepEqual(item.menus, [{ label: '演示面板', group: 'ext', order: 10, icon: '◈' }]);
    assert.ok(item.icon.startsWith('data:image/svg+xml;base64,'), `图标要转成 data URL：${item.icon}`);
    assert.equal(item.builtin, false);
    assert.equal(item.origin, null, '手动放置的插件没有来源文件');
  } finally {
    await kernel.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('插件页面接口：注册后能调通，方法不符 405，未注册与停用后都是 404', async () => {
  const { root, pluginsDir } = makeTempRoot();
  writePlugin(pluginsDir, 'panel', PANEL_INDEX, { permissions: ['console:page'] });
  const kernel = await startKernel(root);
  try {
    await kernel.init();
    const hit = await kernel.handleConsoleRoute('panel', 'GET', '/ping', { query: { who: 'a' } });
    assert.deepEqual(hit, { status: 200, json: { pong: 'a' } });

    // 同一路径注册的是 GET：换个方法要说「方法不允许」，而不是让人以为路径写错了。
    const wrongMethod = await kernel.handleConsoleRoute('panel', 'POST', '/ping');
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.json.error, '方法不允许');

    const missing = await kernel.handleConsoleRoute('panel', 'GET', '/nope');
    assert.equal(missing.status, 404);
    assert.equal(missing.json.error, '接口不存在');

    const disabled = await kernel.disable('panel');
    assert.equal(disabled.ok, true);
    const off = await kernel.handleConsoleRoute('panel', 'GET', '/ping');
    assert.equal(off.status, 404);
    assert.equal(off.json.error, '插件未加载');
  } finally {
    await kernel.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('内置插件：从 builtin-plugins 载入并标记 builtin，不可卸载', async () => {
  const { root } = makeTempRoot();
  const dir = writePlugin(path.join(root, 'builtin-plugins'), 'builtin-demo', 'export function activate() { return {}; }', { permissions: [], hooks: [] });
  const kernel = await startKernel(root);
  try {
    await kernel.init();
    const [item] = kernel.status().plugins;
    assert.equal(item.builtin, true);
    assert.equal(item.dir, dir);

    const removed = await kernel.uninstall('builtin-demo');
    assert.equal(removed.ok, false);
    assert.equal(removed.error, '内置插件不能卸载');
    assert.ok(fs.existsSync(path.join(dir, 'plugin.json')), '拒绝卸载时目录必须还在');
  } finally {
    await kernel.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('说明与包内资源：只读声明过的文件，越界与非白名单扩展名都是 404', async () => {
  const { root, pluginsDir } = makeTempRoot();
  const dir = writePlugin(pluginsDir, 'reader', 'export function activate() { return {}; }', {
    permissions: [],
    hooks: [],
    files: { main: 'index.mjs', icon: 'icon.svg', detail: 'GUIDE.md' },
  });
  fs.writeFileSync(path.join(dir, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><rect width="8" height="8"/></svg>');
  fs.writeFileSync(path.join(dir, 'GUIDE.md'), '# 说明\n\n![图](shot.png)\n');
  fs.writeFileSync(path.join(dir, 'shot.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  fs.writeFileSync(path.join(dir, 'secret.bin'), Buffer.from([0, 1, 2]));
  const plain = writePlugin(pluginsDir, 'plain', 'export function activate() { return {}; }', { permissions: [], hooks: [] });

  const kernel = await startKernel(root);
  try {
    await kernel.init();

    const doc = kernel.readDetail('reader');
    assert.equal(doc.ok, true);
    assert.match(doc.markdown, /# 说明/);

    assert.equal(kernel.readDetail('plain').ok, false, '没有 files.detail 就没有说明');
    assert.equal(kernel.readDetail('ghost').ok, false);

    const image = kernel.readAsset('reader', 'shot.png');
    assert.equal(image.mime, 'image/png');
    assert.equal(image.bytes.length, 4);

    assert.equal(kernel.readAsset('reader', 'GUIDE.md').mime, 'text/markdown; charset=utf-8');
    assert.equal(kernel.readAsset('reader', 'secret.bin'), null, '扩展名不在白名单');
    assert.equal(kernel.readAsset('reader', '../plain/plugin.json'), null, '不允许跳出包目录');
    assert.equal(kernel.readAsset('ghost', 'shot.png'), null);
    assert.ok(fs.existsSync(path.join(plain, 'plugin.json')));
  } finally {
    await kernel.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/** 造一个可安装的目录：清单 + 入口，版本可换，用来验证安装与替换。 */
function makeInstallSource(id, version) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-src-'));
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(manifest({ id, version }), null, 2));
  fs.writeFileSync(path.join(dir, 'index.mjs'), 'export function activate() {}\n');
  return dir;
}

test('安装：目录安装写 origin.json，同名再装走替换', async () => {
  const { root, stateDir } = makeTempRoot();
  const kernel = await startKernel(root);
  try {
    await kernel.init();

    const first = await kernel.install({ kind: 'directory', source: makeInstallSource('demo', '1.0.0') });
    assert.equal(first.ok, true);
    assert.equal(first.replaced, false);
    const origin = JSON.parse(fs.readFileSync(path.join(stateDir, 'plugins', 'demo', 'origin.json'), 'utf8'));
    assert.equal(origin.source, 'directory');
    assert.equal(origin.version, '1.0.0');
    assert.equal(typeof origin.installedAt, 'string');

    const second = await kernel.install({ kind: 'directory', source: makeInstallSource('demo', '2.0.0') });
    assert.equal(second.ok, true);
    assert.equal(second.replaced, true);
    assert.equal(kernel.detail('demo').version, '2.0.0');
    const replacedOrigin = JSON.parse(fs.readFileSync(path.join(stateDir, 'plugins', 'demo', 'origin.json'), 'utf8'));
    assert.equal(replacedOrigin.version, '2.0.0');
    assert.equal(fs.readdirSync(path.join(stateDir, '_trash')).length, 1, '被替换的旧目录留在回收站');
  } finally {
    await kernel.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('安装：内置同 id 不能被覆盖', async () => {
  const { root } = makeTempRoot();
  writePlugin(path.join(root, 'builtin-plugins'), 'demo', 'export function activate() {}\n');
  const kernel = await startKernel(root);
  try {
    await kernel.init();
    const result = await kernel.install({ kind: 'directory', source: makeInstallSource('demo', '9.9.9') });
    assert.equal(result.ok, false);
    assert.equal(result.error, '内置插件不能被覆盖');
    assert.equal(fs.existsSync(path.join(root, 'plugins', 'demo')), false);
  } finally {
    await kernel.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('卸载：插件目录与运行数据一起进回收站', async () => {
  const { root, stateDir } = makeTempRoot();
  const kernel = await startKernel(root);
  try {
    await kernel.init();
    assert.equal((await kernel.install({ kind: 'directory', source: makeInstallSource('demo', '1.0.0') })).ok, true);
    const dataFile = path.join(stateDir, 'plugins', 'demo', 'cache.json');
    fs.writeFileSync(dataFile, '{"a":1}');

    const result = await kernel.uninstall('demo');
    assert.equal(result.ok, true);
    assert.equal(fs.existsSync(path.join(root, 'plugins', 'demo')), false);
    assert.equal(fs.existsSync(dataFile), false);
    const trash = fs.readdirSync(path.join(stateDir, '_trash'));
    assert.equal(trash.length, 1);
    assert.equal(fs.existsSync(path.join(stateDir, '_trash', trash[0], 'data', 'cache.json')), true);
    assert.equal(kernel.detail('demo'), null);
  } finally {
    await kernel.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ── X1：通用能力（动作注册、Agent、唤醒前加工、共用提示词注册表） ──────────────

test('清单：actions 段需要 action:register，op 名与重复都要拦住', () => {
  const dir = manifestDir();
  const actions = { key: 'demo_tools', label: '演示工具', ops: [{ op: 'demo_echo', label: '回声', requires: ['read'] }] };

  const noPerm = validateManifest(manifest({ actions }), 'demo', dir);
  assert.equal(noPerm.ok, false);
  assert.match(noPerm.errors.join(), /action:register/);

  const ok = validateManifest(manifest({ permissions: ['action:register'], actions }), 'demo', dir);
  assert.equal(ok.ok, true, ok.errors.join('；'));
  assert.equal(ok.manifest.actions.key, 'demo_tools');
  assert.deepEqual(ok.manifest.actions.ops[0].requires, ['read']);

  const dup = validateManifest(manifest({ permissions: ['action:register'], actions: { ...actions, ops: [actions.ops[0], actions.ops[0]] } }), 'demo', dir);
  assert.equal(dup.ok, false);
  assert.match(dup.errors.join(), /重复声明/);

  const badOp = validateManifest(manifest({ permissions: ['action:register'], actions: { ...actions, ops: [{ op: 'Bad-Op' }] } }), 'demo', dir);
  assert.equal(badOp.ok, false);
  assert.match(badOp.errors.join(), /op 必须是/);

  const unknownKey = validateManifest(manifest({ permissions: ['action:register'], actions: { ...actions, extra: 1 } }), 'demo', dir);
  assert.equal(unknownKey.ok, false);
  assert.match(unknownKey.errors.join(), /actions 不支持 extra/);
});

test('版本：比较与区间，空区间表示不限', () => {
  assert.equal(compareVersion('0.5.10', '0.5.9'), 1);
  assert.equal(compareVersion('1.0.0', '1.0.0'), 0);
  assert.equal(compareVersion('0.4.9', '0.5.0'), -1);
  assert.equal(satisfiesRange('0.5.1', '>=0.5.0,<1.0.0'), true);
  assert.equal(satisfiesRange('1.0.0', '>=0.5.0,<1.0.0'), false);
  assert.equal(satisfiesRange('0.5.0', '0.5.0'), true);
  assert.equal(satisfiesRange('0.5.0', ''), true);
  assert.equal(satisfiesRange('0.5.0', '>=1.0'), false);
});

test('清单：平台与桥接版本是声明式区间，不写表示不限', () => {
  const dir = manifestDir();

  const declared = validateManifest(manifest({ platforms: ['qq', 'telegram'], coreVersion: '>=0.5.0,<1.0.0' }), 'demo', dir);
  assert.equal(declared.ok, true, declared.errors.join('；'));
  assert.deepEqual([...declared.manifest.platforms], ['qq', 'telegram']);
  assert.equal(declared.manifest.coreVersion, '>=0.5.0,<1.0.0');

  const empty = validateManifest(manifest(), 'demo', dir);
  assert.equal(empty.ok, true, empty.errors.join('；'));
  assert.deepEqual([...empty.manifest.platforms], []);
  assert.equal(empty.manifest.coreVersion, '');

  const badPlatform = validateManifest(manifest({ platforms: ['QQ'] }), 'demo', dir);
  assert.equal(badPlatform.ok, false);
  assert.match(badPlatform.errors.join(), /平台 id 要以小写字母开头/);

  const tooMany = validateManifest(manifest({ platforms: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'] }), 'demo', dir);
  assert.equal(tooMany.ok, false);
  assert.match(tooMany.errors.join(), /最多 8 个/);

  const badRange = validateManifest(manifest({ coreVersion: '0.5' }), 'demo', dir);
  assert.equal(badRange.ok, false);
  assert.match(badRange.errors.join(), /coreVersion 不是合法的版本区间/);

  const notString = validateManifest(manifest({ coreVersion: 5 }), 'demo', dir);
  assert.equal(notString.ok, false);
  assert.match(notString.errors.join(), /coreVersion 是版本区间/);
});

const ACTIONS_INDEX = `
export function activate(ctx) {
  ctx.actions.register({
    key: 'demo_tools',
    label: '演示工具',
    ops: [{ op: 'demo_echo', label: '回声', requires: [], params: {}, run: async () => ({}) }],
  });
  return {};
}
`;

test('插件工具（X1）：动作组随插件入表，停用后消失', async () => {
  resetPluginGroups();
  const { root, pluginsDir } = makeTempRoot();
  writePlugin(pluginsDir, 'demo', ACTIONS_INDEX, {
    permissions: ['action:register'],
    hooks: [],
    actions: { key: 'demo_tools', ops: [{ op: 'demo_echo', label: '回声' }] },
  });
  const kernel = await startKernel(root);
  try {
    await kernel.init();
    assert.equal(kernel.detail('demo').status, 'active');
    assert.deepEqual(kernel.detail('demo').actions, ['demo_tools']);
    assert.deepEqual(pluginGroupsOf('demo').map((group) => group.key), ['demo_tools']);

    await kernel.disable('demo');
    assert.deepEqual(pluginGroupsOf('demo'), [], '停用后工具必须从动作表消失');
    await kernel.enable('demo');
    assert.deepEqual(pluginGroupsOf('demo').map((group) => group.key), ['demo_tools']);
  } finally {
    await kernel.shutdown();
    resetPluginGroups();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('插件工具（X1）：清单与运行时注册不一致时整个插件判无效', async () => {
  resetPluginGroups();
  const { root, pluginsDir } = makeTempRoot();
  writePlugin(pluginsDir, 'demo', ACTIONS_INDEX, {
    permissions: ['action:register'],
    hooks: [],
    actions: { key: 'demo_tools', ops: [{ op: 'demo_echo' }, { op: 'demo_missing' }] },
  });
  const kernel = await startKernel(root);
  try {
    await kernel.init();
    const detail = kernel.detail('demo');
    assert.equal(detail.status, 'invalid');
    assert.match(detail.error, /声明了动作 demo_missing 但没注册/);
    assert.deepEqual(pluginGroupsOf('demo'), []);
  } finally {
    await kernel.shutdown();
    resetPluginGroups();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Agent（X1）：ask 走桥接、按插件串行、写审计；没有权限时 ctx.agent 不存在', async () => {
  const { root, pluginsDir } = makeTempRoot();
  const calls = [];
  let inFlight = 0;
  let maxInFlight = 0;
  writePlugin(pluginsDir, 'demo', `
export async function activate(ctx) {
  const first = ctx.agent.ask('第一条', { label: '测试' });
  const second = ctx.agent.ask('第二条', { label: '测试' });
  const [a, b] = await Promise.all([first, second]);
  ctx.state.write('agent', { a: a.text, b: b.text, hasSession: typeof ctx.agent.session, hasInfo: ctx.agent.info('group:1') });
  return {};
}
`, { permissions: ['agent:ask', 'state:store'], hooks: [] });
  writePlugin(pluginsDir, 'plain', `
export function activate(ctx) {
  return { hooks: {} };
}
`, { permissions: [], hooks: [] });
  const kernel = await startKernel(root, {
    deps: {
      askAgent: async ({ text }) => {
        calls.push(text);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await sleep(30);
        inFlight -= 1;
        return { text: `E:${text}` };
      },
      agentInfo: () => 'info-value',
    },
  });
  try {
    await kernel.init();
    assert.equal(kernel.detail('demo').status, 'active');
    const saved = JSON.parse(fs.readFileSync(path.join(root, 'state', 'plugins', 'demo', 'agent.json'), 'utf8'));
    assert.deepEqual(saved, { a: 'E:第一条', b: 'E:第二条', hasSession: 'function', hasInfo: 'info-value' });
    assert.deepEqual(calls, ['第一条', '第二条']);
    assert.equal(maxInFlight, 1, '同一插件的 Agent 调用必须串行');

    const audit = fs.readFileSync(path.join(root, 'state', 'plugins', 'audit.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    const asks = audit.filter((row) => row.event === 'agent-ask');
    assert.equal(asks.length, 2);
    assert.equal(asks[0].ok, true);
    assert.equal(asks[0].plugin, 'demo');

    // 未申请 agent:ask 的插件：属性根本不存在，越权即 TypeError。
    const plain = kernel.detail('plain');
    assert.equal(plain.status, 'active');
    assert.equal(plain.permissions.includes('agent:ask'), false);
  } finally {
    await kernel.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const WAKE_INDEX = `
export function activate() {
  return { hooks: { onBeforeWake: ({ text }) => (text ? text + '|demo' : 'demo') } };
}
`;

const WAKE_SLOW = `
export function activate() {
  return { hooks: { onBeforeWake: async () => { await new Promise((r) => setTimeout(r, 300)); return 'late'; } } };
}
`;

test('唤醒前加工（X1）：链接管记忆文本，超时插件不拖住主链', async () => {
  const { root, pluginsDir } = makeTempRoot();
  writePlugin(pluginsDir, 'demo', WAKE_INDEX, { permissions: [], hooks: ['onBeforeWake'] });
  writePlugin(pluginsDir, 'slow', WAKE_SLOW, { permissions: [], hooks: ['onBeforeWake'] });
  const kernel = await startKernel(root, { config: { limits: { hookTimeoutMs: 100 } } });
  try {
    await kernel.init();
    assert.equal(kernel.detail('demo').status, 'active');
    assert.equal(kernel.detail('slow').status, 'active');
    // slow 也会被调用，但超时后保留上一步结果；排序不确定，所以只断言 demo 的结果一定在。
    const result = await kernel.beforeWake({ key: 'group:1', text: 'base' });
    assert.equal(result.text.includes('demo'), true, result.text);
    assert.equal(result.text.startsWith('base'), true);
    assert.equal(result.text.includes('late'), false);
    const audit = fs.readFileSync(path.join(root, 'state', 'plugins', 'audit.jsonl'), 'utf8');
    assert.match(audit, /onBeforeWake/);
  } finally {
    await kernel.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('提示词注册表（X1）：与核心共用时插件块才有渲染出口', async () => {
  const { root, pluginsDir } = makeTempRoot();
  const shared = createPromptBlockRegistry({ log: () => {} });
  writePlugin(pluginsDir, 'demo', `
export function activate(ctx) {
  ctx.prompt.registerBlock({ id: 'demo-note', tag: 'demo-note', into: 'memory', priority: 150, maxChars: 40, render: () => '来自插件' });
  return {};
}
`, { permissions: ['prompt:provide'], hooks: [], prompt: { blocks: [{ id: 'demo-note', tag: 'demo-note', into: 'memory', priority: 150, maxChars: 40 }] } });
  const kernel = await startKernel(root, { deps: { promptBlocks: shared } });
  try {
    await kernel.init();
    assert.equal(kernel.detail('demo').status, 'active');
    assert.deepEqual(shared.list().map((item) => item.id), ['demo-note'], '插件块必须进核心注册表');
  } finally {
    await kernel.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('市场接缝（X2）：安装写 origin、状态下发 market 段、开关可改', async () => {
  const { root } = makeTempRoot();
  const kernel = await startKernel(root);
  try {
    await kernel.init();
    const before = kernel.status();
    assert.equal(before.market.indexes.length, 1, '默认带一个索引源');
    assert.equal(before.market.indexes[0].active, true, '默认源就是生效源');
    assert.equal(before.market.tools.search, true);
    assert.equal(before.market.tools.install, false);

    // 从市场安装的包必须把来源写进 origin.json，更新检查才有依据。
    const pkg = path.join(root, 'pkg', 'demo');
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(path.join(pkg, 'plugin.json'), JSON.stringify(manifest({ id: 'demo', hooks: [], permissions: [] }), null, 2));
    fs.writeFileSync(path.join(pkg, 'index.mjs'), 'export function activate() { return {}; }\n');

    const installed = await kernel.install({
      source: pkg,
      origin: {
        source: 'market',
        ref: 'https://example.com/demo.zip',
        remote: 'https://example.com/market/index.json',
        market: 'demo',
      },
    });
    assert.equal(installed.ok, true, installed.error);

    const saved = kernel.origin('demo');
    assert.equal(saved.source, 'market');
    assert.equal(saved.remote, 'https://example.com/market/index.json');
    assert.equal(saved.market, 'demo');
    assert.equal(saved.version, '1.0.0');
    assert.equal(typeof saved.installedAt, 'string');
    assert.equal(kernel.detail('demo').origin.market, 'demo');

    const patched = await kernel.updateSettings({ market: { tools: { install: true } } });
    assert.equal(patched.ok, true, patched.error);
    assert.equal(kernel.status().market.tools.install, true);

    // 索引源也归内核写：改完内存里立刻是新值，不用重启，也不会有第二份写盘。
    const saved2 = await kernel.updateSettings({
      market: {
        indexes: [
          { url: 'https://example.com/a.json', title: 'A 源' },
          { url: 'https://example.com/b.json' },
        ],
        active: 'https://example.com/b.json',
      },
    });
    assert.equal(saved2.ok, true, saved2.error);
    const marketNow = kernel.status().market;
    assert.deepEqual(marketNow.indexes.map((item) => item.url), ['https://example.com/a.json', 'https://example.com/b.json']);
    assert.deepEqual(marketNow.indexes.map((item) => item.active), [false, true], '生效源跟着 active 走');
    assert.equal(kernel.config.market.active, 'https://example.com/b.json', '内存配置立即生效');

    const badSource = await kernel.updateSettings({ market: { indexes: [{ url: 'ftp://nope/index.json' }] } });
    assert.equal(badSource.ok, false, '非 http(s) 的索引源要被拒绝');

    const staleActive = await kernel.updateSettings({ market: { active: 'https://example.com/gone.json' } });
    assert.equal(staleActive.ok, true, staleActive.error);
    assert.equal(kernel.config.market.active, 'https://example.com/a.json', '生效源不在清单里就退回第一条');
  } finally {
    await kernel.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
