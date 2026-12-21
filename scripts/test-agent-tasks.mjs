// 全部离线。使用真实端口装配、任务索引和用量账本，替身只负责外部应用的生命周期。
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { createAgentPort } from '../src/agent-side/port.mjs';
import { createTokenLedger } from '../src/token-ledger.js';

const query = { operation:'op:private', attempt:'1' };
const request = { pluginId:'demo', key:'organize', mode:'task', text:'private-input', title:'private-title',
  label:'演示工作区', ...query, signal:new AbortController().signal };
const policy = { isolatedContext:true, noTools:true, visibleWorkspace:true, exclusive:true, acceptance:true, maxInput:8000 };
const selection = { instance:'alpha', provider:'test', model:'small', reasoningEffort:'off',
  agentPreset:'base', generation:1, priced:false };

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'plugin-agent-'));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  return dir;
}

async function fixture(t, overrides = {}) {
  const { createPluginAgentTasks } = await import('../src/plugins/agent-tasks.mjs');
  let tasks;
  t.after(() => tasks?.close());
  const dir = temp(t);
  const file = path.join(dir,'tasks.sqlite');
  const pick = {...selection};
  const requests = [], cancelled = [], follows = new Set();
  const answers = new Map();
  let seq = 0;
  const impl = {
    taskPolicy: () => policy,
    probe: async () => ({ok:true}),
    listSessions: async () => ({sessions:[]}),
    ensureWorkspace: async target => ({workspaceId:target.id}),
    ensureSession: async params => ({sessionId:'s'+(++seq),agentPreset:params.agentPreset}),
    renameSession: async () => ({}),
    listModels: async () => ({catalog:null}),
    selectModel: async (_,params) => ({selected:params}),
    verifyTaskSession: async (sid, params) => ({...params,...policy,sessionId:sid}),
    readTask: async (sid, requestId) => answers.get(requestId) ?? null,
    cancel: async sid => cancelled.push(sid),
    prompt: async (sid, body) => {
      if (!follows.has(sid)) throw Error('投递前没有订阅');
      requests.push({sid,body});
      const result = { requestId:body.requestId, turn:1, model:'small', provider:'test',
        status:'completed', finishReason:'stop', text:'private-answer' };
      if (overrides.send) return overrides.send({sid,body,result,tasks,answers,pick});
      answers.set(body.requestId,result);
      // 同步结束，事件早于受理回执。
      for (const event of [{kind:'turn-start',requestId:body.requestId},{kind:'text',delta:'edited'},
        {kind:'turn-end',reason:{kind:'completed'}}]) tasks.event({...event,sessionId:sid,turn:1});
      return {ok:true,accepted:true,isCommand:false};
    },
    ...overrides.impl,
  };
  const port = createAgentPort({id:'app',capabilities:['models','rename','workspace','task'],impl});
  const opts = {file,port,usage:overrides.usage,selection:()=>({...pick}),workspace:(id,title)=>({id,title,root:dir}),
    occupied: sid => sid==='chat',events:{follow:sid=>follows.add(sid),forget:sid=>follows.delete(sid)}};
  const restart = () => { tasks?.close(); tasks=createPluginAgentTasks(opts); return tasks; };
  restart();
  return {tasks,pick,requests,answers,cancelled,restart,file};
}

test('只有来源、用途和实例明确的旧会话可迁移，不能从中文标签推断用途',async()=>{
  const {migrateAgentBindings} = await import('../src/plugins/agent-tasks.mjs');
  const legacy = {
    demo:{ask:{sessionId:'unbound',preset:'base',label:'学习'}},
    news:{ask:{sessionId:'verified',preset:'base',instance:'app',key:'learn'}},
  };
  assert.equal(migrateAgentBindings(legacy),true);
  assert.equal(legacy.demo.ask,undefined);
  assert.equal(legacy.demo.learn,undefined);
  assert.equal(legacy.demo.$pending.ask.sessionId,'unbound');
  assert.equal(legacy.news.learn.sessionId,'verified');
  assert.equal(legacy.news.ask,undefined);
  assert.equal(migrateAgentBindings(legacy),false);
});

test('查询只读，能力缺位、实际工具或模型不匹配、会话已被聊天占用时绝不投递',async t=>{
  for(const impl of [
    {taskPolicy:()=>({...policy,noTools:false})},
    {taskPolicy:()=>({...policy,isolatedContext:false})},
    {verifyTaskSession:async(sid,params)=>({...params,...policy,noTools:false,sessionId:sid})},
    {selectModel:async()=>({selected:{provider:'test',model:'other'}})},
    {ensureSession:async()=>({sessionId:'chat',agentPreset:'base'})},
  ]) {
    const {tasks,requests,file} = await fixture(t,{impl});
    const info = tasks.info('demo','organize');
    assert.equal(info.task, !impl.taskPolicy);
    assert.equal(info.maxInput,8000);
    assert.equal(info.priced,false);
    assert.equal(await tasks.info('demo','organize',query),null);
    assert.ok(!fs.existsSync(file));
    await assert.rejects(tasks.ask(request));
    assert.deepEqual(requests,[]);
    assert.equal(tasks.owner('chat'),null);
  }
});

test('单次投递、精确回执、重启对账、旧模型和其他插件不能读取结果，索引不保存材料',async t=>{
  const {tasks,requests,pick,restart,file,answers} = await fixture(t);
  await assert.rejects(tasks.ask({...request,text:'😀'.repeat(4001)}));
  const first = await tasks.ask(request);
  assert.equal(first.status,'completed');
  assert.equal(first.text,'private-answer');
  assert.equal(first.finishReason,'stop');
  assert.equal(first.model,'small');
  assert.equal(first.workspaceRef,'plugin-demo');
  assert.equal(first.sessionRef,'s1');
  assert.equal(requests[0].body.requestId,first.executionRef);
  assert.deepEqual(requests[0].body.content,[{type:'text',text:'private-input'}]);
  assert.equal(requests[0].body.task,true);
  assert.equal(await tasks.info('other','organize',query),null);
  assert.equal(await tasks.info('demo','other',query),null);
  assert.deepEqual(await tasks.ask(request),first);
  await assert.rejects(tasks.ask({...request,text:'changed'}));
  const loaded = restart();
  assert.deepEqual(await loaded.info('demo','organize',query),first);
  assert.equal(loaded.owner('s1').usageRef,first.usageRef);
  assert.equal(loaded.owner('s1').key,'plugin:direct:demo.organize');
  assert.doesNotMatch(fs.readFileSync(file).toString(),/private-input|private-answer|private-title|op:private/);
  pick.model='other';
  assert.equal((await loaded.info('demo','organize',query)).text,undefined);
  await assert.rejects(loaded.ask(request));
  pick.model='small';
  answers.delete(first.executionRef);
  assert.equal((await loaded.info('demo','organize',query)).text,undefined);
  assert.equal(requests.length,1);
  const next = await loaded.ask({...request,attempt:'2'});
  assert.notEqual(first.usageRef,next.usageRef);
  assert.notEqual(first.sessionRef,next.sessionRef);
});

test('受理丢失后只对账，平台手工消息或不匹配的回合不代替原答复',async t=>{
  const {tasks,requests,restart,answers} = await fixture(t,{send:({body,result,answers})=>{
    answers.set(body.requestId,{...result,requestId:'manual'});
    throw Error('连接中断');
  }});
  await assert.rejects(tasks.ask(request));
  const loaded = restart();
  const pending = await loaded.info('demo','organize',query);
  assert.equal(pending.status,'unknown');
  assert.equal(pending.text,undefined);
  const id = pending.executionRef;
  answers.set(id,{...answers.get(id),requestId:id});
  assert.equal((await loaded.info('demo','organize',query)).text,'private-answer');
  assert.equal(requests.length,1);
});

test('在途取消先核对，只取消仍在运行的独占请求，迟到输出无效',async t=>{
  const stop = new AbortController();
  const {tasks,cancelled} = await fixture(t,{send:({body,answers,result})=>{
    answers.set(body.requestId,{...result,status:'running'});
    setImmediate(()=>stop.abort());
    return {ok:true,accepted:true,isCommand:false};
  }});
  await assert.rejects(tasks.ask({...request,signal:stop.signal}));
  assert.deepEqual(cancelled,['s1']);
  assert.equal((await tasks.info('demo','organize',query)).status,'cancelled');
});

test('完成后事件与快照只给相符回合记账，失效回包永不交给聊天',async t=>{
  const billed = [];
  const {tasks,restart} = await fixture(t,{usage:(item,meta)=>billed.push([item.step,meta.usageRef])});
  const {usageRef} = await tasks.ask(request);
  const loaded = restart();
  assert.equal(loaded.event({kind:'text',sessionId:'s1',turn:2,delta:'聊天不可见'}),true);
  assert.equal(loaded.event({kind:'text',sessionId:'chat',turn:1,delta:'正常聊天'}),false);
  assert.equal(loaded.event({kind:'snapshot',sessionId:'s1',records:[
    {kind:'usage',turn:1,step:2},{kind:'usage',turn:2,step:3}]}),true);
  assert.deepEqual(billed,[[2,usageRef]]);
});

test('运行时工具事件、模型漂移、被篡改的候选均不能当作完成',async t=>{
  for (const issue of [{kind:'tool'},{kind:'notice',model:'other'}]) {
    const {tasks} = await fixture(t,{send:({sid,body,tasks,answers,result})=>{
      answers.set(body.requestId,result);
      tasks.event({...issue,sessionId:sid});
      return {ok:true,accepted:true,isCommand:false};
    }});
    await assert.rejects(tasks.ask(request));
    assert.equal((await tasks.info('demo','organize',query)).text,undefined);
  }
  const {tasks,answers} = await fixture(t);
  const result = await tasks.ask(request);
  answers.get(result.executionRef).text='altered';
  assert.equal((await tasks.info('demo','organize',query)).text,undefined);
});

test('用量接收器隔离实例和聊天同名会话，保留模型、时间和跨步骤归属',async t=>{
  const file = path.join(temp(t),'usage.jsonl');
  const ledger = createTokenLedger({file,resolveKey:()=> 'platform:direct:chat'});
  ledger.ingestSample({sessionId:'s1',turn:1,step:1,seq:1,usage:{cacheMiss:1}});
  const {tasks} = await fixture(t,{usage:(item,meta)=>ledger.ingestTaskSample(item,meta)});
  const result = await tasks.ask(request);
  tasks.event({kind:'usage',sessionId:'s1',model:'small',turn:1,step:1,seq:2,at:777,usage:{cacheMiss:3}});
  const loaded = createTokenLedger({file});
  const rows = loaded.recent();
  assert.equal(rows.length,2);
  const sample = rows.find(row=>row.usageRef===result.usageRef);
  assert.equal(sample.time,777);
  assert.equal(sample.model,'small');
  assert.ok(loaded.conversation(sample.key).turns[0].requestedAt > 0);
  assert.equal(sample.key,'plugin:direct:demo.organize');
});

test('取消核对中迟到的回合不能覆盖终态，重启后仍禁止交付',async t=>{
  const stop = new AbortController();
  let release, querying;
  const started = new Promise(resolve => { querying=resolve; });
  const {tasks,restart,requests} = await fixture(t,{
    impl:{readTask:async()=>new Promise(resolve=>{ release=resolve;querying(); })},
    send:()=>{setImmediate(()=>stop.abort());return {ok:true,accepted:true,isCommand:false};},
  });
  const rejected=assert.rejects(tasks.ask({...request,signal:stop.signal}));
  await started;
  const id=requests[0].body.requestId;
  tasks.event({kind:'turn-start',sessionId:'s1',requestId:id,turn:1});
  release({status:'running',requestId:id,turn:1});
  await rejected;
  const loaded=restart();
  assert.equal((await loaded.info('demo','organize',query)).status,'cancelled');
});

test('受理回执丢失后，迟到违规事件在对账和重启后都不能复活',async t=>{
  for (const pending of [false,true]) {
    let release;
    const {tasks,requests,restart}=await fixture(t,{
      impl:{readTask:(_sid,id)=>new Promise(resolve=>{
        release=()=>resolve({requestId:id,status:'completed',turn:1,model:'small',provider:'test',
          finishReason:'stop',text:'must not deliver'});
        if (!pending) release();
      })},
      send:()=>{throw Error('断线');},
    });
    await assert.rejects(tasks.ask(request));
    const reading = pending && tasks.info('demo','organize',query);
    assert.equal(tasks.event({kind:'tool',sessionId:'s1',turn:1,requestId:requests[0].body.requestId}),true);
    if (pending) {
      release();
      assert.equal((await reading).text,undefined);
    }
    const loaded=restart();
    const result=await loaded.info('demo','organize',query);
    assert.equal(result.status,'cancelled');
    assert.equal(result.text,undefined);
    await assert.rejects(loaded.ask(request));
    assert.equal(requests.length,1);
  }
});

test('对账能从未知恢复到已受理和运行中，计量先校验请求号及回合归属',async t=>{
  const billed=[];
  const {tasks,requests,answers}=await fixture(t,{usage:item=>billed.push(item.step),send:()=>{throw Error('断线');}});
  await assert.rejects(tasks.ask(request));
  const id=requests[0].body.requestId;
  const sample=(step,turn,requestId)=>tasks.event({kind:'usage',sessionId:'s1',turn,requestId,step});
  sample(1,1);
  sample(2,1,'elsewhere');
  assert.deepEqual(billed,[]);
  answers.set(id,{requestId:id,status:'accepted'});
  assert.equal((await tasks.info('demo','organize',query)).status,'accepted');
  answers.set(id,{requestId:id,turn:1,status:'running'});
  assert.equal((await tasks.info('demo','organize',query)).status,'running');
  sample(3,1,'elsewhere');
  sample(4,2,id);
  sample(5,1);
  sample(6,1,id);
  assert.deepEqual(billed,[5,6]);
});

test('进程重启后相同绑定可恢复，执行中切换后即使切回原模型也不能投递',async t=>{
  const {tasks,pick,restart}=await fixture(t);
  const first=await tasks.ask(request);
  pick.generation=0;
  assert.deepEqual(await restart().info('demo','organize',query),first);
  let runtime;
  runtime=await fixture(t,{impl:{selectModel:async(_sid,selected)=>{runtime.pick.generation++;return {selected};}}});
  await assert.rejects(runtime.tasks.ask(request));
  assert.equal(runtime.requests.length,0);
});

test('长插件 ID 的工作区稳定且不撞前缀，清单满时明确拒绝继续',async t=>{
  const {tasks}=await fixture(t);
  const long='p'.repeat(39);
  const first=await tasks.ask({...request,pluginId:long+'a'});
  const second=await tasks.ask({...request,pluginId:long+'b'});
  const third=await tasks.ask({...request,pluginId:long+'a',attempt:'2'});
  assert.match(first.workspaceRef,/^plugin-[a-z0-9-]{1,25}$/);
  assert.notEqual(first.workspaceRef,second.workspaceRef);
  assert.equal(first.workspaceRef,third.workspaceRef);
  const {bridgeHarness}=await import('./audit-bridge-harness.mjs');
  const bridge=await bridgeHarness();
  try {
    assert.equal(bridge.internalWorkspace(first.workspaceRef,'测试',{hidden:false}).id,first.workspaceRef);
    for (let i=0;bridge.workspaceStore.list().length<20;i++) bridge.internalWorkspace('fixture-'+i,'测试');
    assert.throws(()=>bridge.internalWorkspace('full','测试'),/工作区.*(失败|上限|最多)/);
  } finally { await bridge.close(); }
});

test('任务用量按计量引用归属到步骤与重试，重放与账本重载不重复扣费',t=>{
  const file = path.join(temp(t),'usage.jsonl');
  const key = 'plugin:direct:demo.organize';
  const ledger = createTokenLedger({file,resolveKey:()=>key});
  const event = {sessionId:'s1',turn:1,step:1,seq:7,usageRef:'u-abc',model:'small',usage:{cacheMiss:10,output:2}};
  ledger.ingestSample(event);
  ledger.ingestSample({...event,retry:1,seq:8});
  ledger.ingestSample(event);
  const loaded = createTokenLedger({file});
  assert.equal(loaded.recent()[0].usageRef,'u-abc');
  const detail = loaded.conversation(key);
  assert.equal(detail.turns[0].usageRef,'u-abc');
  assert.equal(detail.turns[0].steps,2);
  assert.equal(detail.turns[0].attempts,1);
  assert.equal(detail.unpricedTokens,24);
  assert.equal(loaded.recent()[0].cost,null);
});

test('核验期间的工具事件使会话永久失效且不投递材料',async t=>{
  const env = await fixture(t,{impl:{
    async verifyTaskSession(sid,params) {
      env.tasks.event({kind:'tool',sessionId:sid});
      return {...params,...policy,sessionId:sid};
    },
  }});
  await assert.rejects(env.tasks.ask(request));
  assert.equal(env.requests.length,0);
  assert.equal((await env.restart().info('demo','organize',query)).status,'cancelled');
});
