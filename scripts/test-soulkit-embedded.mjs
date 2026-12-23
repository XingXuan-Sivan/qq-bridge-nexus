import { test } from 'node:test';
import { createAgentPort } from '../src/agent-side/port.mjs';
import { createDshPort, DSH_AGENT_CAPABILITIES } from '../src/agent-side/adapters/dsh/port.mjs';
import { createDshEventPlane } from '../src/agent-side/adapters/dsh/events-plane.mjs';
import { createPluginAgentTasks } from '../src/plugins/agent-tasks.mjs';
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


// 只有应用传输被替换。模型输出沿普通会话事件流交回插件，发布由临时服务完成。
function displayPort(dir) {
  const prompts = [], titles = [], created = [], approvals = new Map();
  const ok = (value={}) => ({result:{ok:true,value}});
  let runtime;
  const client = {
    workspace:{create:async({path})=>ok({workspace:{workspaceId:path},created:true}),
      rename:async data=>titles.push(data.title)},
    callUnary:async (_,data)=>{titles.push(data.title);return ok();},
    sessions:{
      create:async params=>{created.push(params);return ok({sessionId:'visible-'+created.length});},
      selectModel:async params=>ok({selected:params}),
      prompt:async body=>{
        const turn=prompts.push(body);
        const {sessionId:sid,requestId:rpcId}=body;
        function wire(type,data) {
          for (const item of plane.sessionEvents(sid,{type,data})) assert.ok(runtime.event(item));
        }
        wire('turn/start',{turn});
        wire('user/message',{source:{kind:'user',rpcId}});
        const text=JSON.stringify({candidates:[{key:'plan',kind:'memory',
          subject:turn===1?'阅读清单':'糕点口味',title:turn===1?'书单调整':'茶点选择',
          body:turn===1?'本周读山海经':'午后想吃桂花糕',evidence:['s8']}]});
        wire('assistant/message',{turn,step:1,message:{content:[{type:'text',text}]}});
        wire('turn/end',{turn,reason:{kind:'completed'}});
        return ok();
      },
    },
  };
  const plane=createDshEventPlane({getClient:()=>client,approvals});
  const port=createAgentPort({id:'demo',capabilities:DSH_AGENT_CAPABILITIES,impl:createDshPort({client,approvals})});
  runtime=createPluginAgentTasks({file:path.join(dir,'steps.sqlite'),port,
    events:{follow(){},forget(){}},occupied:()=>false,
    workspace:(id,title)=>({id,title,root:id}),
    selection:()=>({ready:true,instance:'test',agentPreset:'fixture',provider:'test',model:'small'})});
  return {runtime,prompts,titles,created};
}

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
  function boot(settings = {}, capable = true, display = null) {
    const config = applyPluginConfig(schema,settings).value;
    const routes = {};
    const ctx = createHostApi({id:manifest.id, permissions:manifest.permissions, config,
      stateDir:dir, log:console.log, deps:{roles,conversations,
        registerConsoleRoute(d){routes[d.path]=d.handler;},
        registerPromptBlock(d){prompt=d;},
        registerPluginActions(d){actions=d;},
        agentInfo:(...args)=>display ? display.info(...args) : {task:capable,maxInput:24000,model:'isolated'},
        askAgent(id,input,options) {
          if (display) return display.ask({...options,pluginId:id,text:input});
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
  const ask = text=>prompt.prepare({sessionKey,role:persona,trigger:{kind:'message',text,author:{id:'u'}},budgetMs:700});
  const ordinary = await ask('周四读书的事呢？');
  assert.match(ordinary,/第三章/);
  const followup = await ask('后来呢？');
  assert.match(followup,/第三章/);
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
  const display=displayPort(dir);
  const visible = boot({organizeEnabled:true,organizeExecutor:'专用整理会话'},false,display.runtime);
  try {
    await ready(visible);
    const cap=display.runtime.info(manifest.id,'organize');
    assert.equal(cap.task,false);
    assert.equal(cap.conversation,true);
    assert.equal(display.created.length,0);
    for(const [turn,title] of [[1,'书单调整'],[2,'茶点选择']]) {
      for (let i=1;i<=8;i++) {
        const text=i===8 ? (turn===1?'本周读山海经':'午后想吃桂花糕') : (turn===1?'商量书单':'下午吃点什么')+i;
        conversations.record({version:1,type:'message.received',sessionKey,
          eventId:'evt-source-'+turn+'-'+i,role:persona,observedAt:new Date().toISOString(),
          address:{platform:'demo',account:'',conversation:{type:'group',id:'fixture'}},
          data:{source:'live',occurredAt:new Date().toISOString(),author:{id:'u',name:'User'},
            messageId:'inc-'+turn+'-'+i,stable:true,text,segments:[{type:'text',data:{text}}]}});
      }
      await until(async()=> (await visible.call('/graph',{role})).json.nodes?.some(n=>n.title===title));
      const input=display.prompts.at(-1).content[0].text;
      const sources=JSON.parse(input.split('\n').at(-1)).sources;
      assert.equal(sources.filter(r=>r.current).length,8);
      assert.equal(display.prompts.length,turn);
      assert.equal(display.created.length,1);
      assert.equal(display.prompts.at(-1).sessionId,'visible-1');
      const canContinue = sources.some(row => !row.current && row.dialogue_title);
      assert.equal(input.includes('没有可续接的历史对话'), !canContinue);
      assert.equal(input.includes('"kind":"dialogue"'), canContinue);
      assert.ok(input.includes('只能复制本次 sources 中的 locator'));
      for(const value of Object.values(visible.ctx.state.read('local-service'))) assert.ok(!input.includes(value));
    }
    assert.equal(display.titles[0],'Soulkit 记忆整理');
    assert.match(display.titles[1],/新芽.*记忆整理/);
    assert.equal(calls.length,1);
  } finally {
    const address=base;
    await visible.plugin.hooks.onShutdown();
    display.runtime.close();
    await until(async()=>fetch(address+'/healthz').then(()=>false,()=>true));
  }
  await wait(300);
  conversations.close();
  fs.rmSync(dir,{recursive:true,force:true,maxRetries:4});
});
