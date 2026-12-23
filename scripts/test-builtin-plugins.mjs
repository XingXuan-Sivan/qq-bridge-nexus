// 内置插件的装载与基本行为：记忆、音视频与黑话插件 必须能从 builtin-plugins 载入、
// 注册各自的能力，并且真的能跑（写一条、渲染一次、读回来）。
//
// 这里走真实内核 + 真实插件代码，不 mock 插件实现；只在 Agent 与网络边界上给桩。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMediaRegistry } from '../src/media/registry.mjs';
import { createPluginKernel } from '../src/plugins/kernel.mjs';
import { createPromptRegistry } from '../src/runtime/prompt-nodes.mjs';
import { startOrganization } from '../builtin-plugins/soulkit-memory/organize.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

function makeRoot(plugins = { enabled: true, plugins: {} }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'builtin-plugins-'));
  fs.mkdirSync(path.join(root, 'plugins'), { recursive: true });
  fs.mkdirSync(path.join(root, 'state'), { recursive: true });
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ plugins }), 'utf8');
  return root;
}

async function boot(root = makeRoot(), deps = {}) {
  const file = path.join(root, 'config.json');
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const promptNodes = createPromptRegistry();
  const registry = createMediaRegistry();
  const config = read().plugins;
  config.plugins ??= {};
  const av = config.plugins['media-av'] ??= {};
  av.config = { ...av.config, autoDownload: false };
  const kernel = await createPluginKernel({
    rootDir: path.join(root, 'plugins'),
    builtinRoot: path.join(ROOT, 'builtin-plugins'),
    stateDir: path.join(root, 'state'),
    log: () => {},
    config,
    saveConfig: (next) => fs.writeFileSync(file, JSON.stringify({ ...read(), plugins: next }, null, 2), 'utf8'),
    deps: { mediaRegistry: () => registry, promptRegistry: promptNodes, askAgent: async () => ({ text: '[]' }), ...deps },
  });
  await kernel.init();
  return { kernel, promptNodes, registry };
}

function renderContext(promptNodes, ctx) {
  return promptNodes.list()
    .filter((node) => Array.isArray(node.when?.profiles) && node.when.profiles.includes('context'))
    .map((node) => node.render(ctx))
    .filter((text) => typeof text === 'string' && text.trim())
    .join('\n');
}

test('Soulkit 经真实内核读大图谱，慢于钩子上限仍能返回，普通召回按完整条目遵守字数预算', async t => {
  const id = 'soulkit-memory', role = 'reader', key = 'demo:group:test';
  const root = makeRoot({ enabled:true, limits:{hookTimeoutMs:100}, plugins:{[id]:{enabled:true,config:{
    serviceMode:'外部服务', baseUrl:'http://127.0.0.1:8766', tokenEnv:'TEST_SOULKIT_CONSOLE_TOKEN',
    roleCards:[{role,name:'读者',ref:'local'}], bindings:[{role,key,bindingId:'sample'}],
    contextBudget:100, recallEnabled:true, captureEnabled:false,
  }}} });
  process.env.TEST_SOULKIT_CONSOLE_TOKEN = 'fixture';
  t.after(()=>{delete process.env.TEST_SOULKIT_CONSOLE_TOKEN;fs.rmSync(root,{recursive:true,force:true});});
  const nodes = Array.from({length:1800},(_,i)=>({title:'节点'+i,ref:'a'.repeat(64),type:'memory'}));
  const short = '周五一起看书。', long = '长'.repeat(110)+'不是事实。';
  const {kernel, promptNodes} = await boot(root, {roles:{list:()=>[]}, fetch:async url=>{
    if (url.endsWith('/graph')) {
      await new Promise(resolve=>setTimeout(resolve,175));
      return Response.json({role,nodes,edges:[]});
    }
    assert.ok(url.endsWith('/context'));
    return Response.json({status:'found', text:'回忆，请注意隐私。\n[往事]\n- '+long+'\n- '+short,
      layers:{relevant:[{text:long},{text:short}]}});
  }});
  try {
    assert.equal(kernel.detail(id).status, 'active', kernel.detail(id).error);
    const graph = await kernel.handleConsoleRoute(id,'POST','/graph',{body:{role}});
    assert.equal(graph.status,200,graph.json.error);
    assert.equal(graph.json.nodes.length,nodes.length);
    const result=await promptNodes.list().find(node=>node.id===id).prepare({sessionKey:key,
      role:{enabled:true,ref:'local'},trigger:{kind:'message',text:'周五呢？'},budgetMs:700});
    assert.equal(result,'回忆，请注意隐私。\n[往事]\n- '+short);
  } finally {await kernel.shutdown();}
});

test('整理核对统计按角色覆盖更新，忽略不可信的字段，解绑后撤销', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const role = 'reader';
  const ctx={agent:{info:()=>({task:true,maxInput:1000}),ask:assert.fail},state:{read:()=>null},now:()=>Date.now()};
  const settings={instance:'test',executorToken:'fixture',organization:{enabled:true,executor:'跟随平台 Agent'},
    bindings:new Map([['a',{instance:'test',address:{role,binding_id:'books'}}]])};
  const org=startOrganization(ctx,settings,async()=>({ok:true,json:{status:'idle',reason:'needs_review',
    review_counts:{host_failed:3,invalid_json:2,unknown:1,partial_candidate:2,secret:9,invalid_schema:-10}}}),()=>true);
  t.after(()=>org.stop());
  t.mock.timers.tick(0);
  await new Promise(resolve=>setImmediate(resolve));
  const view=org.status();
  assert.equal(view.reviewTotal,8);
  assert.match(view.reviewSummary,/部分候选未通过 2/);
  assert.match(view.reviewSummary,/执行失败 3/);
  assert.doesNotMatch(JSON.stringify(view),/secret/);
  org.retire(role);
  assert.equal((await org.preview()).reviewTotal,0);
});

test('角色整理账本异常时停止该角色领取并提示核对',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const ctx={agent:{info:()=>({task:true,maxInput:1000}),ask:assert.fail},state:{read:()=>null},now:Date.now};
  const settings={instance:'fixture',executorToken:'fixture',organization:{enabled:true,executor:'跟随平台 Agent'},
    bindings:new Map([['a',{instance:'fixture',address:{role:'reader',binding_id:'books'}}]])};
  const org=startOrganization(ctx,settings,async()=>({ok:false,status:503,
    json:{reason:'task_journal_unavailable'}}),()=>true);
  t.after(()=>org.stop());
  t.mock.timers.tick(0);
  await new Promise(resolve=>setImmediate(resolve));
  assert.match(org.status().message,/账本/);
});

test('内置插件：发行模板启用记忆、关闭黑话，手动切换后重启保留选择', async (t) => {
  const template = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.example.json'), 'utf8'));
  const root = makeRoot(template.plugins);
  const first = await boot(root);
  try {
    assert.equal(first.kernel.detail('soulkit-memory').status, 'active');
    assert.equal(first.kernel.detail('slang').status, 'disabled');
    assert.equal(first.kernel.detail('media-av').status, 'active', first.kernel.detail('media-av').error);
    assert.equal(first.registry.hasTransformer('media-av.frames'), true);
    const state = await first.kernel.handleConsoleRoute('media-av', 'GET', '/state');
    assert.equal(state.json.ok, true);
    assert.equal(typeof state.json.installed, 'boolean');
    assert.equal(state.json.received, 0);
    assert.equal((await first.kernel.handleConsoleRoute('media-av', 'GET', '/uninstall')).status, 405);
    assert.equal((await first.kernel.handleConsoleRoute('media-av', 'GET', '/install')).status, 405);
    assert.equal((await first.kernel.handleConsoleRoute('media-av', 'GET', '/cancel')).status, 405);
    assert.equal((await first.kernel.disable('media-av')).ok, true);
    assert.equal(first.registry.hasTransformer('media-av.frames'), false);
    assert.equal(first.registry.describeAll().processors.length, 0);
    assert.equal((await first.kernel.enable('slang')).ok, true);
    assert.equal((await first.kernel.disable('soulkit-memory')).ok, true);
  } finally {
    await first.kernel.shutdown();
  }

  const { kernel } = await boot(root);
  t.after(() => kernel.shutdown());
  assert.equal(kernel.detail('soulkit-memory').status, 'disabled');
  assert.equal(kernel.detail('slang').status, 'active');
});

test('内置插件：只配置黑话参数不会启用插件或丢失设置', async (t) => {
  const root = makeRoot({ plugins: { slang: { config: { injectMax: 12 } } } });
  const { kernel } = await boot(root);
  t.after(() => kernel.shutdown());
  assert.equal(kernel.detail('slang').config.injectMax, 12);
  assert.equal(kernel.detail('slang').enabled, false);
  assert.equal((await kernel.updatePluginConfig('slang', { injectMax: 6 })).ok, true);
  assert.equal(kernel.detail('slang').status, 'disabled');
  assert.equal((await kernel.enable('slang')).ok, true);
  assert.equal(kernel.detail('slang').config.injectMax, 6);
});

test('内置插件：空配置下只启用记忆，手动启用黑话后注册两者能力', async () => {
  const { kernel, promptNodes } = await boot();
  assert.equal(kernel.detail('soulkit-memory').status, 'active');
  const disabled = kernel.detail('slang');
  assert.equal(disabled.status, 'disabled');
  assert.equal(disabled.enabled, false);
  assert.deepEqual(disabled.hooks, []);
  assert.deepEqual(disabled.actions, []);
  assert.deepEqual(disabled.blocks, []);
  assert.ok(!promptNodes.list().some((node) => node.id === 'slang'));
  assert.equal((await kernel.enable('slang')).ok, true);
  const list = kernel.status().plugins;
  for (const id of ['soulkit-memory', 'slang']) {
    const item = list.find((plugin) => plugin.id === id);
    assert.ok(item, `缺少内置插件 ${id}`);
    assert.equal(item.status, 'active', `${id} 没有激活：${item.error}`);
    assert.equal(item.builtin, true, `${id} 应标记为内置`);
  }
  assert.ok(!list.some(({ id }) => ['memory', 'people'].includes(id)));
  const memory = kernel.detail('soulkit-memory');
  assert.equal(memory.manifest.name, 'Soulkit 记忆');
  assert.equal(memory.manifest.ui.menus[0].label, '记忆');
  assert.equal(memory.manifest.ui.menus[0].group, 'chat');
  assert.equal(memory.manifest.ui.menus[0].icon, '◈');
  assert.deepEqual(memory.blocks, ['soulkit-memory']);
  assert.deepEqual(memory.manifest.prompt.blocks[0].when.profiles, ['wake', 'continuity']);
  assert.deepEqual(memory.manifest.actions.ops.map(({ op }) => op), ['memory_search', 'memory_read', 'memory_write']);
  const slang = kernel.detail('slang');
  assert.deepEqual(slang.actions, ['slang_tools']);
  assert.deepEqual(slang.blocks, ['slang']);
  assert.ok(slang.hooks.includes('onEvent'), 'slang 需要 onEvent 才能收集消息');
  assert.deepEqual([...slang.manifest.events], ['message.received']);
  assert.deepEqual(slang.manifest.actions.ops.map((op) => op.op), ['slang_query', 'slang_submit']);
  await kernel.shutdown();
});

test('黑话插件：手工新增已确认词条后进入提示词；词条可删', async () => {
  const { kernel, promptNodes } = await boot();
  assert.equal((await kernel.enable('slang')).ok, true);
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
  assert.equal((await kernel.enable('slang')).ok, true);
  await kernel.handleConsoleRoute('slang', 'POST', '/entries', {
    body: { content: '蹲一手', status: 'candidate' },
  });
  assert.equal(renderContext(promptNodes, {}).includes('蹲一手'), false);
  await kernel.shutdown();
});
