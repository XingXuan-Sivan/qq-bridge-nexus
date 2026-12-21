// 只替换 DSH 的传输。端口、事件翻译、幂等索引与账本均走实际实现。
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { createAgentPort } from '../src/agent-side/port.mjs';
import { createDshPort, DSH_AGENT_CAPABILITIES } from '../src/agent-side/adapters/dsh/port.mjs';
import { createDshEventPlane } from '../src/agent-side/adapters/dsh/events-plane.mjs';
import { createPluginAgentTasks } from '../src/plugins/agent-tasks.mjs';
import { createTokenLedger } from '../src/token-ledger.js';

const query = {operation:'private-id',attempt:'1'};
const request = {pluginId:'indexer',key:'extract',mode:'conversation',text:'private-input',title:'private-title',
  label:'private-label',...query,channel:'a'.repeat(64),signal:new AbortController().signal};
const ok = (value = {}) => ({result:{ok:true,value}});

function fixture(t, {capabilities = DSH_AGENT_CAPABILITIES} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'agent-conversation-'));
  const file = path.join(dir,'tasks.sqlite');
  const ledger = createTokenLedger({file:path.join(dir,'usage.jsonl')});
  const pick = {instance:'one',ready:true,agentPreset:'verified',provider:'fixture',model:'small',generation:1};
  const creates = [], prompts = [], renames = [], responses = [], subscribed = new Set();
  const turns = new Map(), approvals = new Map();
  let tasks;
  const client = {
    workspace:{
      create:async ({path})=>ok({workspace:{workspaceId:path},created:true}),
      rename:async data=>renames.push(data),
    },
    callUnary:async (method,data)=>{renames.push(data);return ok();},
    sessions:{
      create:async params=>{creates.push(params);return ok({sessionId:'s'+creates.length});},
      selectModel:async params=>ok({selected:params}),
      prompt:async body=>{
        assert.ok(subscribed.has(body.sessionId));
        prompts.push(body);
        const turn = (turns.get(body.sessionId) ?? 0)+1;
        turns.set(body.sessionId,turn);
        if (client.onPrompt) return client.onPrompt(body,turn);
        complete(body,turn);
        // 无 accepted 标志，同步结束早于受理回执。
        return ok();
      },
    },
    respond:async data=>{responses.push(data);return ok();},
  };
  const plane = createDshEventPlane({getClient:()=>client,approvals});
  const impl = createDshPort({client,approvals});
  const port = createAgentPort({id:'fixture',capabilities,impl});
  const events = {
    follow:sid=>{subscribed.add(sid);client.onFollow?.(sid);},
    forget:sid=>subscribed.delete(sid),
  };
  function restart() {
    tasks?.close();
    tasks = createPluginAgentTasks({file,port,events,selection:()=>({...pick}),
      workspace:(id,title)=>({id,title,root:id}),occupied:id=>id==='chat',
      usage:(item,owner)=>ledger.ingestTaskSample(item,owner)});
    return tasks;
  }
  function dispatch(event) {
    assert.equal(tasks.event(event),true,'内部会话事件不得进入聊天或记忆采集');
  }
  function wire(sid,type,data) {
    for (const e of plane.sessionEvents(sid,{type,data})) dispatch(e);
  }
  function start({sessionId:sid,requestId},turn) {
    wire(sid,'turn/start',{turn});
    wire(sid,'user/message',{source:{kind:'user',rpcId:requestId}});
  }
  function message(turn,delta,extra) {
    return {turn,step:1,message:{content:[{type:'text',text:delta}]},usage:{cacheMiss:10,output:2},...extra};
  }
  function complete(body,turn) {
    start(body,turn);
    wire(body.sessionId,'assistant/message',message(turn,'private-answer-'+turn));
    wire(body.sessionId,'turn/end',{turn,reason:{kind:'completed'}});
  }
  t.after(()=>{tasks?.close();fs.rmSync(dir,{recursive:true,force:true});});
  return {tasks:restart(),restart,pick,file,client,impl,plane,wire,dispatch,start,complete,message,
    creates,prompts,renames,responses,ledger};
}

test('DSH 无隔离证明时可查询普通会话能力，缺工作区、模型或预设均拒绝',async t=>{
  const {tasks,pick,file,prompts} = fixture(t);
  const info = tasks.info('indexer','extract');
  assert.equal(info.task,false);
  assert.equal(info.conversation,true);
  assert.equal(info.conversationMaxInput,65536);
  assert.equal(info.maxInput,12000);
  assert.equal(fs.existsSync(file),false);
  await assert.rejects(tasks.ask({...request,mode:'task'}));
  for (const field of ['agentPreset','model','provider','instance','ready']) {
    const old = pick[field];
    pick[field] = field==='ready' ? false : '';
    assert.equal(tasks.info('indexer','extract').conversation,false);
    await assert.rejects(tasks.ask(request));
    pick[field] = old;
  }
  assert.equal(prompts.length,0);
  const acp = fixture(t,{capabilities:[]});
  assert.equal(acp.tasks.info('indexer','extract').conversation,false);
  assert.match(acp.tasks.info('indexer','extract').conversationReason,/工作区/);
});

test('任务策略不可读时普通回合仍可工作，任务继续关闭',async t=>{
  const {tasks,impl} = fixture(t);
  impl.taskPolicy = ()=>{throw Error('隔离策略暂时不可读');};
  const info = tasks.info('indexer','extract');
  assert.equal(info.task,false);
  assert.equal(info.conversation,true);
  assert.equal((await tasks.ask(request)).text,'private-answer-1');
});

test('同步回包按回合归属，同一分区复用，重复请求只查回执，索引不落正文',async t=>{
  const {tasks,creates,prompts,renames,restart,file,ledger,client,dispatch,message,plane} = fixture(t);
  const first = await tasks.ask(request);
  assert.equal(first.status,'completed');
  assert.equal(first.text,'private-answer-1');
  assert.equal(first.finishReason,'stop');
  assert.equal(first.workspaceRef,'plugin-indexer');
  assert.equal(first.model,'small');
  assert.equal(first.sessionRef,'s1');
  assert.ok(first.executionRef && first.usageRef);
  assert.equal(prompts[0].requestId,first.executionRef);
  assert.deepEqual(prompts[0].content,[{type:'text',text:request.text}]);
  assert.equal(prompts[0].task,undefined);
  assert.deepEqual(creates,[{workspaceId:'plugin-indexer',agentPreset:'verified'}]);
  assert.deepEqual(renames.map(r=>r.title),[request.label,request.title]);
  assert.deepEqual(await tasks.ask(request),first);
  await assert.rejects(tasks.ask({...request,text:'changed'}));
  await assert.rejects(tasks.ask({...request,channel:'b'.repeat(64)}));
  await assert.rejects(tasks.ask({...request,mode:'task'}));
  assert.equal(await tasks.info('other','extract',query),null);
  assert.equal(await tasks.info('indexer','other',query),null);
  assert.equal(tasks.event({kind:'turn-end',sessionId:'chat'}),false);
  const old = [{type:'turn/start',data:{turn:1}},
    {type:'assistant/message',data:message(1,'old')},{type:'turn/end',data:{turn:1,reason:{kind:'completed'}}}];
  client.onFollow = sid=>dispatch(plane.snapshotEvent(sid,{records:old}));
  const next = await tasks.ask({...request,attempt:'2'});
  assert.equal(next.text,'private-answer-2');
  assert.equal(next.sessionRef,first.sessionRef);
  assert.notEqual(next.usageRef,first.usageRef);
  assert.deepEqual(await tasks.info('indexer','extract',query),first);
  const loaded = restart();
  assert.equal((await loaded.info('indexer','extract',query)).status,'expired');
  await assert.rejects(loaded.ask(request));
  assert.equal(prompts.length,2);
  const sid = first.sessionRef;
  dispatch(plane.snapshotEvent(sid,{records:old}));
  dispatch({kind:'usage',sessionId:sid,turn:1,seq:12,step:2,usage:{cacheMiss:1}});
  dispatch({kind:'usage',sessionId:sid,turn:1,requestId:'unmapped',seq:16,step:2,usage:{cacheMiss:1}});
  assert.equal(ledger.recent().length,3);
  for (const row of ledger.recent()) {
    assert.equal(row.key,'plugin:direct:indexer.extract');
    assert.equal(row.usageRef,row.turn===1 ? first.usageRef : next.usageRef);
  }
  const third = await loaded.ask({...request,attempt:'3'});
  assert.equal(third.sessionRef,sid);
  assert.equal(third.text,'private-answer-3');
  assert.doesNotMatch(fs.readFileSync(file).toString(),/private-|a{64}/);
});

test('分区、插件、用途、模型、预设和实例不能共用会话，不能提供聊天会话或切换模型',async t=>{
  const {tasks,pick,client,prompts} = fixture(t);
  const sessions = new Set();
  for (const [fields,selection] of [[{},{}],[{channel:'0'.repeat(64)},{}],[{pluginId:'two'},{}],
    [{key:'other'},{}],[{},{model:'large'}],[{},{agentPreset:'new'}],[{},{instance:'two'}]]) {
    Object.assign(pick,selection);
    const result = await tasks.ask({...request,...fields,attempt:String(sessions.size+1)});
    assert.ok(!sessions.has(result.sessionRef));
    sessions.add(result.sessionRef);
  }
  const create = client.sessions.create;
  for (const sid of ['chat',Array.from(sessions).at(-1)]) {
    client.sessions.create = async()=>ok({sessionId:sid});
    await assert.rejects(tasks.ask({...request,key:'new',attempt:sid}));
  }
  client.sessions.create = async()=>ok({sessionId:'bad-preset',agentPreset:'other'});
  await assert.rejects(tasks.ask({...request,key:'new',attempt:'bad-preset'}));
  client.sessions.create = create;
  client.sessions.selectModel = async params=>ok({selected:{...params,model:'other'}});
  await assert.rejects(tasks.ask({...request,attempt:'model'}));
  client.sessions.selectModel = async params=>{pick.generation++;return ok({selected:params});};
  await assert.rejects(tasks.ask({...request,attempt:'generation'}));
  assert.equal(prompts.length,sessions.size);
});

test('旧回合的迟到事件不会重复交付，空闲期手工输入使绑定失效',async t=>{
  const {tasks,client,complete,wire} = fixture(t);
  const first = await tasks.ask(request);
  client.onPrompt = (body,turn)=>{
    complete(body,turn-1);
    setImmediate(()=>complete(body,turn));
    return ok({accepted:true});
  };
  const second = await tasks.ask({...request,attempt:'2'});
  assert.equal(second.sessionRef,first.sessionRef);
  assert.equal(second.text,'private-answer-2');
  wire(second.sessionRef,'turn/start',{turn:3});
  delete client.onPrompt;
  const third = await tasks.ask({...request,attempt:'3'});
  assert.notEqual(third.sessionRef,first.sessionRef);
});

test('打断、手工插入、工具、提问、审批、模型漂移及无效受理均不返回候选或复用会话',async t=>{
  for(const issue of ['aborted','error','max-tokens','interrupted','manual','tool','question','permission',
      'model','answer-model','missing-start','missing-echo','explicit-denial','missing-end-reason','command','rejected','untrusted-snapshot']) {
    const {tasks,client,plane,start,wire,dispatch,message,responses} = fixture(t);
    client.onPrompt = (body,turn)=>{
      const sid=body.sessionId;
      if (issue==='missing-echo') wire(sid,'turn/start',{turn});
      else if (issue!=='missing-start') start(body,turn);
      if (issue==='manual') wire(sid,'user/message',{source:{kind:'user',rpcId:'elsewhere'}});
      if (issue==='tool') wire(sid,'tool/call',{turn,name:'lookup'});
      if (issue==='model') wire(sid,'model/selection',{model:'other',provider:'fixture'});
      if (issue==='answer-model') wire(sid,'assistant/message',{turn,step:1,
        message:{source:{kind:'model',model:'other',provider:'fixture'},content:[{type:'text',text:'wrong'}]}});
      if (issue==='question'||issue==='permission') dispatch(plane.requestEvent({
        type:issue==='question'?'question/requested':'approval/requested',sessionId:sid,eventId:'r',questions:[{id:'q'}]}));
      if (issue==='untrusted-snapshot') dispatch(plane.snapshotEvent(sid,{records:[
        {type:'turn/start',data:{turn}},{type:'assistant/message',data:message(turn,'old')}]}));
      wire(sid,'assistant/message',message(turn,'untrusted',issue==='interrupted'?{interrupted:true}:{}));
      const kind = ['aborted','error','max-tokens'].includes(issue)?issue:'completed';
      wire(sid,'turn/end',{turn,...(issue==='missing-end-reason'?{}:{reason:{kind}})});
      if (issue==='explicit-denial') return ok({accepted:false});
      if (issue==='command') return ok({command:{text:'done'}});
      if (issue==='rejected') return {result:{ok:false,error:'rejected'}};
      return ok();
    };
    await assert.rejects(tasks.ask({...request,signal:AbortSignal.timeout(1000)}),issue);
    const result = await tasks.info('indexer','extract',query);
    assert.ok(result,issue);
    assert.equal(result.text,undefined,issue);
    if (issue==='permission') assert.equal(responses[0].outcome.value,'rejected');
    if (issue==='question') assert.deepEqual(responses[0].outcome.value.answers,[{id:'q',selected:[],custom:''}]);
    delete client.onPrompt;
    const next = await tasks.ask({...request,attempt:'2'});
    assert.notEqual(next.sessionRef,'s1',issue);
  }
});

test('断联、超时、取消后迟到结果不能交付，重启不自动重发',async t=>{
  for (const cause of ['lost','timeout','abort']) {
    const {tasks,prompts,client,complete,restart} = fixture(t);
    const stop = new AbortController();
    client.onPrompt = ()=>{
      if (cause==='lost') throw Error('transport lost');
      setImmediate(()=>stop.abort(new DOMException('stop',cause==='abort'?'AbortError':'TimeoutError')));
      return ok();
    };
    await assert.rejects(tasks.ask({...request,signal:stop.signal}));
    assert.equal(prompts.length,1);
    complete(prompts[0],1);
    const loaded = restart();
    const result = await loaded.info('indexer','extract',query);
    assert.equal(result.status,cause==='abort'?'cancelled':'unknown');
    assert.equal(result.text,undefined);
    await assert.rejects(loaded.ask(request));
    assert.equal(prompts.length,1);
    delete client.onPrompt;
    assert.notEqual((await loaded.ask({...request,attempt:'2'})).sessionRef,'s1');
  }
});

test('重连时自动重放的开场快照早于下次订阅，复用会话无需等第二份快照',async()=>{
  const client = {events:{follow(){},forget(){}}};
  const plane = createDshEventPlane({getClient:()=>client,approvals:new Map()});
  const stop = new AbortController();
  plane.snapshotEvent('previous',{records:[]});
  const pending = plane.follow('previous',{waitForSnapshot:true,signal:stop.signal});
  setImmediate(()=>stop.abort());
  await pending;
});

test('桥接真实选择与派发使用独立会话，未就绪不提前建工作区',async t=>{
  const {bridgeHarness} = await import('./audit-bridge-harness.mjs');
  let deps, service;
  const bridge = await bridgeHarness({files:{
    'state/plugin-agent-sessions.json':{unrelated:{session:{sessionId:'registered',key:'session',preset:'bridge'}}},
  },globals:{
    createPluginKernel:async options=>{deps=options.deps;return {init:async()=>{},taskTypes:()=>[]};},
    createPluginAgentTasks:options=>(service=createPluginAgentTasks(options)),
  }});
  t.after(async()=>{service?.close();await bridge.close();});
  const info = ()=>deps.agentInfo('indexer','extract');
  bridge.setReady(false);
  assert.equal(info().conversation,false);
  assert.equal(bridge.workspaceStore.get('plugin-indexer') ?? null,null);
  bridge.setReady(true);
  Object.assign(bridge.cfg.agentPlatform,{model:'small',provider:'fixture',reasoningEffort:''});
  await bridge.refreshPresetList();
  assert.equal(info().conversation,true);
  assert.equal(info().task,false);
  let snapshotSeen = false;
  bridge.api.events.follow = sid=>setImmediate(()=>{
    snapshotSeen = true;
    service.event(bridge.agentEvents.snapshotEvent(sid,{records:[]}));
  });
  bridge.api.sessions.prompt=async (body,signal)=>{
    assert.equal(snapshotSeen,true);
    assert.ok(signal instanceof AbortSignal);
    const sid = body.sessionId;
    const emit = (type,data)=>{
      for(const item of bridge.agentEvents.sessionEvents(sid,{type,data})) assert.equal(service.event(item),true);
    };
    emit('turn/start',{turn:1});
    emit('user/message',{source:{kind:'user',rpcId:body.requestId}});
    emit('assistant/message',{turn:1,message:{content:[{type:'text',text:'answer'}]}});
    emit('turn/end',{turn:1,reason:{kind:'completed'}});
    return ok();
  };
  const result = await deps.askAgent({...request,taskBinding:deps.agentTaskBinding(),signal:AbortSignal.timeout(1500)});
  assert.equal(result.text,'answer');
  assert.ok(bridge.workspaceStore.list().some(item=>!item.hidden && item.id==='plugin-indexer' && item.title===request.label));
  assert.equal(info().sessionId,undefined);
  assert.equal(bridge.learnerWaiters.size,0);
  assert.ok(!bridge.sessions.ids().includes(result.sessionRef));
  assert.deepEqual(await deps.agentInfo('indexer','extract',query),result);
  bridge.api.sessions.create = async()=>ok({sessionId:'registered'});
  await assert.rejects(deps.askAgent({...request,key:'new',taskBinding:deps.agentTaskBinding()}));
  bridge.api.sessions.create = async()=>ok({sessionId:result.sessionRef});
  await assert.rejects(bridge.ensureSession('qq:group:456'));
  assert.ok(!bridge.sessions.ids().includes(result.sessionRef));
  bridge.api.agentPresets.list = async()=>ok({presets:[{id:'bridge',broken:true}]});
  await bridge.refreshPresetList();
  assert.equal(info().conversation,false);
});
