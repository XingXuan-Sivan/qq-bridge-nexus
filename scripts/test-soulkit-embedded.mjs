import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import { createConversations } from '../src/observability/conversations.mjs';
import { createHostApi } from '../src/plugins/host-api.mjs';
import { normalizeConfigSchema, applyPluginConfig } from '../src/plugins/config-schema.mjs';
import { activate } from '../builtin-plugins/soulkit-memory/index.mjs';
const manifest = JSON.parse(fs.readFileSync(new URL('../builtin-plugins/soulkit-memory/plugin.json', import.meta.url)));
const schema = normalizeConfigSchema(manifest.configSchema).schema;

async function until(check) {
  for (let i=0; i<150; i++) {
    const value = await check();
    if (value) return value;
    await wait(100);
  }
  assert.fail('Timed out waiting for local service');
}

test('新装随插件启动，建库、记忆、重载和停服（仅本机临时目录）', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'soulkit-'));
  const conversations = createConversations(dir,{redact:s=>s, warn:assert.fail});
  const calls = [];
  let offline = true;
  const cards = [];
  let base, prompt, actions;
  const roles = {
    list:()=>cards, read:ref=>cards.find(c=>c.ref===ref),
    create(name,content) {
      const row = {name,content,ref:'card'+cards.length, revision:'original'};
      cards.push(row);
      return row;
    },
    update(ref,content) { const card = roles.read(ref); card.content = content; return card; },
  };
  function boot(settings = {}, capable = true) {
    const config = applyPluginConfig(schema,settings).value;
    const routes = {};
    const ctx = createHostApi({id:manifest.id, permissions:manifest.permissions, config,
      stateDir:dir, log:console.log, deps:{roles,conversations,
        registerConsoleRoute(d){routes[d.path]=d.handler;},
        registerPromptBlock(d){prompt=d;},
        registerPluginActions(d){actions=d;},
        agentInfo:()=>({task:capable,maxInput:24000,model:'isolated'}),
        askAgent(id,input,options) {
          calls.push({id,input,options});
          return {status:'completed',finishReason:'stop',model:'isolated',usageRef:'fixture',
            text:JSON.stringify({candidates:[{key:'chapter',kind:'memory',subject:'读书计划',
              title:'共读时间',body:'周五一起读第八章',evidence:['s8']}]})};
        },
        fetch(url,opts) {
          assert.equal(new URL(url).hostname,'127.0.0.1');
          if (offline && url.endsWith('/capture')) return new Response('',{status:503});
          base = new URL(url).origin;
          return fetch(url,opts);
        },
      }});
    const plugin = activate(ctx);
    t.after(()=>plugin.dispose());
    return {plugin,ctx, call:(route,body)=>routes[route]({body})};
  }
  const first = boot();
  const ready = env => until(async()=>!(await env.call('/roles')).json.startup);
  await ready(first);
  const newRole = {name:'新芽',content:'你喜欢读书。'};
  const result = await first.call('/create',newRole);
  assert.equal(result.json.syncStatus,'created',JSON.stringify(result));
  const {role} = result.json;
  assert.equal(cards.length,1);
  assert.equal((await first.call('/create',newRole)).status,409);
  assert.equal((await first.call('/library',{role,action:'persona'})).json.content,newRole.content);
  assert.ok((await first.call('/graph',{role})).json.folder.startsWith(dir));
  const sessionKey='demo:group:fixture';
  const text='请记住，周四一起读第三章';
  const when=new Date().toISOString();
  const persona={...cards[0],enabled:true};
  const delivered = conversations.record({version:1,type:'message.received',sessionKey,eventId:'evt-isolated-01',role:persona,
    address:{platform:'demo',account:'',conversation:{type:'group',id:'fixture'}},observedAt:when,
    data:{source:'live',occurredAt:when,author:{id:'u',name:'User'},messageId:'m',stable:true,text,
      segments:[{type:'text',data:{text}}]}});
  assert.equal((await first.call('/roles')).json.pending,1);
  assert.equal(first.ctx.state.read('capture').queue[0].id,delivered.id);
  assert.ok(!JSON.stringify(first.ctx.state.read('capture')).includes(text));
  assert.equal(delivered.role.content,undefined);
  offline = false;
  await until(async()=> (await first.call('/graph',{role})).json.nodes?.some(n=>n.type==='memory'));
  const recalled = await prompt.prepare({sessionKey,role:persona,trigger:{kind:'message',text:'请查记忆：周四'},budgetMs:1200});
  assert.match(recalled,/第三章/);
  assert.ok(actions.ops.every(op=>op.enabled()));
  const address=base;
  const normal = first.ctx.state.read('local-service').token;
  assert.equal((await fetch(base+'/v2/libraries',{method:'POST',headers:{Authorization:'Bearer '+normal,
    'Content-Type':'application/json'},body:'{}'})).status,403);
  const second=boot();
  first.plugin.dispose();
  assert.equal((await second.call('/roles')).json.mappings.length,1);
  assert.ok((await second.call('/graph',{role})).json.nodes.length);
  assert.equal(base,address);
  await second.plugin.hooks.onShutdown();
  await until(async()=> fetch(address+'/healthz').then(()=>false,()=>true));
  const third=boot();
  await ready(third);
  assert.ok((await third.call('/graph',{role})).json.nodes.length);
  assert.equal(cards.length,1);
  const thirdAddress=base;
  const keys = third.ctx.state.read('local-service');
  third.ctx.state.write('credentials',{token:keys.token});
  third.ctx.state.write('provision',{base:thirdAddress,token:keys.creator});
  const external = boot({serviceMode:'外部服务',baseUrl:thirdAddress,tokenFromState:true});
  const info = (await external.call('/roles')).json;
  assert.equal(info.internal,false);
  assert.equal(info.canCreate,true);
  assert.equal(info.mappings.length,0);
  const extra = await external.call('/create',{name:'旅人',content:'喜欢旅行'});
  assert.equal(extra.json.syncStatus,'created',JSON.stringify(extra));
  assert.notEqual(extra.json.role,role);
  assert.equal((await external.call('/library',{role:extra.json.role,action:'persona'})).json.content,'喜欢旅行');
  await external.plugin.hooks.onShutdown();
  assert.equal((await fetch(thirdAddress+'/healthz')).status,200);
  assert.equal((await third.call('/roles')).json.mappings.length,1);
  await third.plugin.hooks.onShutdown();
  await until(async()=> fetch(thirdAddress+'/healthz').then(()=>false,()=>true));
  const hosted = boot({organizeEnabled:true});
  await ready(hosted);
  for (let i=1; i<=8; i++) {
    const text = i===8 ? '周五一起读第八章' : '讨论共读的时间'+i;
    conversations.record({version:1,type:'message.received',sessionKey,
      eventId:'evt-batch-'+i,role:persona,observedAt:new Date().toISOString(),
      address:{platform:'demo',account:'',conversation:{type:'group',id:'fixture'}},
      data:{source:'live',occurredAt:new Date().toISOString(),author:{id:'u',name:'User'},
        messageId:'batch-'+i,stable:true,text,segments:[{type:'text',data:{text}}]}});
  }
  await until(()=>calls.length);
  const [request]=calls;
  assert.equal(request.id,manifest.id);
  assert.equal(request.options.mode,'task');
  assert.equal(request.options.key,'organize');
  const payload=JSON.parse(request.input.split('\n').at(-1));
  assert.equal(payload.sources.length,8);
  assert.equal(payload.sources.at(-1).text,'周五一起读第八章');
  for(const value of Object.values(hosted.ctx.state.read('local-service'))) assert.ok(!request.input.includes(value));
  await until(async()=> (await hosted.call('/graph',{role})).json.nodes?.some(n=>n.title==='共读时间'));
  assert.equal(calls.length,1);
  const hostedAddress=base;
  await hosted.plugin.hooks.onShutdown();
  await until(async()=>fetch(hostedAddress+'/healthz').then(()=>false,()=>true));
  const paused = boot({organizeEnabled:true},false);
  await ready(paused);
  const localText='请记住，周六一起讨论终章';
  conversations.record({version:1,type:'message.received',sessionKey,
    eventId:'evt-local-remember',role:persona,observedAt:new Date().toISOString(),
    address:{platform:'demo',account:'',conversation:{type:'group',id:'fixture'}},
    data:{source:'live',occurredAt:new Date().toISOString(),author:{id:'u',name:'User'},
      messageId:'remember-when-paused',stable:true,text:localText,segments:[{type:'text',data:{text:localText}}]}});
  await until(async()=> (await paused.call('/graph',{role})).json.nodes?.some(n=>n.title?.includes('终章')));
  assert.equal(calls.length,1);
  const pausedAddress=base;
  await paused.plugin.hooks.onShutdown();
  await until(async()=>fetch(pausedAddress+'/healthz').then(()=>false,()=>true));
  await wait(300);
  conversations.close();
  fs.rmSync(dir,{recursive:true,force:true,maxRetries:4});
});
