// 只替换 DSH 的传输。端口、事件翻译、幂等索引与账本均走实际实现。
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { createRuntimeLogs, incidentLog } from '../src/observability/runtime-logs.mjs';
import { createLogStore } from '../src/observability/log-store.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createAgentPort } from '../src/agent-side/port.mjs';
import { createDshPort, DSH_AGENT_CAPABILITIES } from '../src/agent-side/adapters/dsh/port.mjs';
import { createDshEventPlane } from '../src/agent-side/adapters/dsh/events-plane.mjs';
import { createPluginAgentTasks } from '../src/plugins/agent-tasks.mjs';
import { createTokenLedger } from '../src/token-ledger.js';

const query = {operation:'private-id',attempt:'1'};
const request = {pluginId:'indexer',key:'extract',mode:'conversation',text:'private-input',title:'private-title',
  label:'private-label',...query,channel:'a'.repeat(64),signal:new AbortController().signal};
const ok = (value = {}) => ({result:{ok:true,value}});

test('普通任务不刷常规日志，调试时能按插件和执行号查到阶段，不记录材料',async t=>{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'task-logs-'));
  const printed = [];
  const store = createLogStore({root:dir,output:row=>{printed.push(row.event);return true;}});
  t.after(async()=>{await store.close();fs.rmSync(dir,{recursive:true,force:true});});
  const run = store.run('nexus');
  const host = new EventEmitter();
  host.connected = true;
  host.send = ({event},done)=>{run.append(event);done();};
  const logs = createRuntimeLogs(dir,host);
  const {tasks,client,complete} = fixture(t,{logs});
  client.onPrompt = (body,turn)=>{
    setImmediate(()=>complete(body,turn));
    return ok({accepted:true});
  };
  const filter = {source:'nexus',plugin:'indexer'};
  for (let i=0;i<3;i++) await tasks.ask({...request,operation:'secret-'+i});
  assert.equal((await store.query({...filter,minLevel:'INFO'})).rows.length,0);
  assert.equal((await store.query(filter)).rows.length,0);
  assert.deepEqual(printed,[]);
  store.setPolicy('nexus',{...run.policy,debugComponent:'agent-task'});
  await tasks.ask({...request,operation:'secret-debug'});
  const {rows} = await store.query(filter);
  assert.deepEqual(rows.map(r=>r.event),['sending','accepted','running','completed'].map(s=>'agent-task.'+s));
  assert.ok(rows.every(r=>r.level==='DEBUG' && r.attributes.purpose==='extract' && r.attributes.model==='small'
    && r.attributes.taskRef && r.attributes.elapsedMs>=0));
  assert.deepEqual(printed,rows.map(r=>r.event));
  assert.equal(new Set(rows.map(r=>r.attributes.taskRef)).size,1);
  assert.doesNotMatch(JSON.stringify(rows),/private-|secret-|sessionRef|requestId/);
});

test('任务故障按插件和用途合并，成功只报告一次恢复，回执未知与正常取消分级',async t=>{
  const records = [];
  const record = (event,fields,message,level)=>records.push({event,fields,message,level});
  const logs = {record,...incidentLog(record)};
  const {tasks,client,wire,start} = fixture(t,{logs});
  client.onPrompt = (body,turn)=>{
    start(body,turn);
    wire(body.sessionId,'turn/end',{turn,reason:{kind:'failed'}});
    return ok();
  };
  for (const [i,extra] of [{},{},{key:'other'},{pluginId:'other'}].entries()) {
    await assert.rejects(tasks.ask({...request,...extra,operation:'private-fail-'+i}));
  }
  const visible = ()=>records.filter(r=>r.level!=='DEBUG').map(r=>r.level);
  assert.deepEqual(visible(),['ERROR','ERROR','ERROR']);
  delete client.onPrompt;
  await tasks.ask({...request,operation:'private-ok'});
  await tasks.ask({...request,operation:'private-ok2'});
  assert.deepEqual(visible(),['ERROR','ERROR','ERROR','INFO']);
  assert.equal(records.find(r=>r.event==='agent-task.recovered').fields.count,1);
  for (const name of ['AbortError','TimeoutError']) {
    const controller = new AbortController();
    client.onPrompt = ()=>{
      setImmediate(()=>controller.abort(new DOMException('private-reason',name)));
      return ok();
    };
    await assert.rejects(tasks.ask({...request,operation:name,signal:controller.signal}));
  }
  assert.deepEqual(visible(),['ERROR','ERROR','ERROR','INFO','WARN']);
  assert.equal(records.at(-1).fields.kind,'unknown');
  assert.doesNotMatch(JSON.stringify(records),/private-/);
});

function fixture(t, {capabilities = DSH_AGENT_CAPABILITIES,maxLines,logs} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'agent-conversation-'));
  const file = path.join(dir,'tasks.sqlite');
  const openLedger = ()=>createTokenLedger({file:path.join(dir,'usage.jsonl'),maxLines});
  let ledger = openLedger();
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
  function restart({reloadLedger=false}={}) {
    tasks?.close();
    if (reloadLedger) ledger=openLedger();
    tasks = createPluginAgentTasks({file,port,events,logs,selection:()=>({...pick}),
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
    creates,prompts,renames,responses,get ledger(){return ledger;}};
}

test('压缩后只交付已核对的同轮回答，再次请求改用新会话；其他工具、错配和中断仍拒绝',async t=>{
  for (const issue of ['none','foreign','mismatch','missing','error','no-status','manual','interrupted','other-turn']) {
    const {tasks,client,wire,start,message,prompts} = fixture(t);
    client.onPrompt = (body,turn)=>{
      start(body,turn);
      const sid = body.sessionId;
      wire(sid,'assistant/message',{turn,step:1,message:{content:[{type:'tool-call'}]},usage:{output:3}});
      wire(sid,'tool/call',{turn,name:issue==='foreign'?'another':'compress',callId:'c'});
      if (issue==='manual') wire(sid,'user/message',{source:{kind:'user',rpcId:'elsewhere'}});
      if (issue!=='missing') wire(sid,'tool/result',{turn:issue==='other-turn'?turn+1:turn,
        message:{source:{callId:issue==='mismatch'?'d':'c'},isError:issue==='no-status'?undefined:issue==='error',content:[{type:'text'}]}});
      wire(sid,'assistant/message',message(turn,'result',{step:2,interrupted:issue==='interrupted'}));
      wire(sid,'turn/end',{turn,reason:{kind:'completed'}});
      return ok();
    };
    if (issue==='none') assert.equal((await tasks.ask(request)).text,'result');
    else await assert.rejects(tasks.ask(request),undefined,issue);
    delete client.onPrompt;
    const next = await tasks.ask({...request,attempt:'2'});
    assert.notEqual(next.sessionRef,prompts[0].sessionId);
    assert.equal(prompts.length,2);
  }
});

test('专用会话按累计输入和轮数换新，跨重启保留预算，不重发旧任务',async t=>{
  const {tasks,restart,prompts} = fixture(t);
  const first = await tasks.ask({...request,text:'x'.repeat(45000)});
  const loaded = restart();
  const second = await loaded.ask({...request,attempt:'2',text:'y'.repeat(45000)});
  assert.notEqual(second.sessionRef,first.sessionRef);
  for (let i=3;i<=25;i++) {
    const result = await loaded.ask({...request,attempt:String(i)});
    assert.equal(result.sessionRef,second.sessionRef);
  }
  const last = await loaded.ask({...request,attempt:'26'});
  assert.notEqual(last.sessionRef,second.sessionRef);
  assert.equal(prompts.length,26);
});

test('跨重启限速归档已轮换的专用会话，完整保留 10 个近期历史、活动与人工干预项',async t=>{
  let clock = Date.now();
  t.mock.method(Date,'now',()=>clock);
  const {tasks,pick,client,prompts,restart} = fixture(t);
  for (let i=1;i<=21;i++) {
    clock+=100;
    await tasks.ask({...request,attempt:String(i),text:'x'.repeat(50000)});
  }
  const existing = new Set(['s7']);
  const archived = [], examined = [];
  client.workspaceRegistry = async()=>({
    workspaces:[{workspaceId:'plugin-indexer',sessionIds:prompts.map(p=>p.sessionId).filter(s=>s!=='s4')}],
    archivedSessionIds:[...existing],pinnedSessionIds:['s3'],
  });
  client.callUnary = async(method,{address:{sessionId:sid}})=>{
    assert.equal(method,'session/events');
    examined.push(sid);
    const {requestId} = prompts.find(p=>p.sessionId===sid);
    const records = [
      ['session/title',{title:'private-title'}],
      ['turn/start',{turn:1}],
      ['user/message',{source:{kind:'user',rpcId:sid==='s2'?'manual':requestId}}],
      ['turn/end',{turn:1,reason:{kind:'completed'}}],
    ];
    if (sid==='s5') records.push(['session/title',{title:'hand-edited'}]);
    if (sid==='s6') records.push(['turn/start',{turn:2}]);
    return ok({hasMore:sid==='s8',records:records.map(([type,data],seq)=>({type:'event',event:{seq,type,data}}))});
  };
  client.workspace.archiveSession = async payload=>{
    const {sessionId} = payload;
    archived.push(payload);
    if (sessionId==='s9' && archived.filter(a=>a.sessionId===sessionId).length===1)
      return {result:{ok:false,error:{code:'workspace/session-active'}}};
    existing.add(sessionId);
    return ok({archivedSessionIds:[...existing]});
  };
  clock+=5*60000;
  const loaded = restart();
  assert.equal(typeof loaded.maintain,'function');
  pick.instance='two';
  await loaded.maintain();
  assert.equal(examined.length,0);
  pick.instance='one';
  await Promise.all([loaded.maintain(),loaded.maintain()]);
  assert.deepEqual(archived,[{sessionId:'s1'}]);
  for (let i=0;i<10;i++) {clock+=60000;await loaded.maintain();}
  assert.deepEqual([...existing].sort(),['s1','s10','s7']);
  assert.equal(archived.filter(a=>a.sessionId==='s9').length,1);
  assert.ok(examined.every(s=>Number(s.slice(1))<=10));
  clock+=2*3600000;
  const reopened = restart();
  for (let i=0;i<10;i++) {clock+=60000;await reopened.maintain();}
  assert.deepEqual([...existing].sort(),['s1','s10','s7','s9']);
  assert.deepEqual(archived.map(a=>a.sessionId),['s1','s9','s10','s9']);
  assert.equal(reopened.owner('s1').key,'plugin:direct:indexer.extract');
});

test('旧索引迁移后仅处理可证明的历史失败与压缩回合，缺帧、人工切换及未知请求保持可见',async t=>{
  let clock=Date.now();
  t.mock.method(Date,'now',()=>clock);
  const logs=[];
  const record=(event,fields,message,level)=>logs.push({event,fields,message,level});
  const {tasks,prompts,restart,file,client} = fixture(t,{logs:{record,...incidentLog(record)}});
  for(let i=1;i<=16;i++) {
    clock+=100;
    await tasks.ask({...request,attempt:String(i),channel:i.toString(16).padStart(64,'0')});
  }
  tasks.close();
  const db=new DatabaseSync(file);
  assert.doesNotThrow(()=>db.prepare('INSERT INTO conversations VALUES (?,?,?,?)'),'保留现有会话索引的写入方式');
  db.exec('DROP TABLE IF EXISTS conversation_archives');
  db.exec("UPDATE attempts SET data=json_remove(data,'$.sessionInput','$.titleDigest')");
  for(const [sid,status] of [['s1','failed'],['s2','cancelled'],['s3','unknown']]) {
    db.prepare("UPDATE attempts SET data=json_set(data,'$.status',?) WHERE json_extract(data,'$.sessionRef')=?").run(status,sid);
    db.prepare("UPDATE conversations SET partition=NULL WHERE session=?").run(sid);
  }
  db.close();
  const sent = [];
  let unavailable = true;
  client.workspaceRegistry=async()=>({
    workspaces:[{workspaceId:'plugin-indexer',sessionIds:prompts.map(p=>p.sessionId)}],archivedSessionIds:[],pinnedSessionIds:[],
  });
  client.callUnary = async(method,{address:{sessionId:sid}})=>{
    const {requestId} = prompts.find(p=>p.sessionId===sid);
    const records=[
      ['session/title',{title:'fixture'}],
      ['turn/start',{turn:1}],
      ['user/message',{source:{kind:'user',rpcId:requestId}}],
      ...(sid==='s2' ? [
        ['tool/call',{turn:1,name:'compress',callId:'a'}],
        ['tool/result',{turn:1,message:{source:{callId:'a'},isError:false}}],
      ]:[]),
      ...(sid==='s5'?[['model/selection',{model:'manual'}]]:[]),
      ...(sid==='s6'?[['user/changed',{turn:1}]]:[]),
      ['turn/end',{turn:1,reason:{kind:sid==='s1'?'error':'completed'}}],
    ];
    return ok({hasMore:false,records:records.map(([type,data],i)=>({type:'event',event:{seq:sid==='s4'&&i===3?4:i,type,data}}))});
  };
  client.workspace.archiveSession=async({sessionId})=>{
    sent.push(sessionId);
    if (unavailable) return {result:{ok:false,error:{code:'denied',message:'private-raw-error'}}};
    return ok({archivedSessionIds:[sessionId]});
  };
  const loaded=restart();
  await loaded.maintain();
  assert.deepEqual(sent,[]);
  clock+=25*3600000;
  for(let i=0;i<6;i++) await loaded.maintain();
  assert.deepEqual(sent,['s1','s2']);
  const visible=()=>logs.filter(l=>l.level!=='DEBUG').map(l=>l.level);
  assert.deepEqual(visible(),['ERROR']);
  unavailable=false;
  clock+=31*60000;
  for(let i=0;i<4;i++) await loaded.maintain();
  assert.deepEqual(visible(),['ERROR','INFO']);
  assert.doesNotMatch(JSON.stringify(logs),/private-/);
  const traces=logs.filter(l=>l.event==='agent-task.archive' && l.fields.kind==='archived');
  assert.equal(traces.length,2);
  assert.ok(traces.every(l=>l.level==='DEBUG'));
  assert.doesNotMatch(JSON.stringify(traces),/private-/);
});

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

test('两轮任务明细淘汰后重放快照和重启都不重复计量，迟到的新步骤各计一次',async t=>{
  const env = fixture(t,{maxLines:1});
  const {tasks,client,plane,start,wire,message,dispatch,restart} = env;
  const records = [];
  const sample = (turn,step,seq)=>({type:'assistant/message',seq,time:seq*100,
    data:message(turn,'answer',{step,usage:{cacheMiss:10}})});
  const charge = event=>{
    for(const item of plane.sessionEvents('s1',event)) dispatch(item);
  };
  client.onPrompt=(body,turn)=>{
    start(body,turn);
    const record=sample(turn,3,turn*10);
    records.push(record);
    charge(record);
    wire('s1','turn/end',{turn,reason:{kind:'completed'}});
    return ok();
  };
  const first = await tasks.ask(request);
  const second = await tasks.ask({...request,attempt:'2'});
  assert.equal(first.sessionRef,second.sessionRef);
  assert.notEqual(first.usageRef,second.usageRef);
  const totals = ()=>env.ledger.coverage().map(row=>row.tokens);
  const replay = ()=>dispatch(plane.snapshotEvent('s1',{records}));
  assert.deepEqual(totals(),[20]);
  replay();
  assert.deepEqual(totals(),[20]);
  replay();
  assert.deepEqual(totals(),[20]);
  restart({reloadLedger:true});
  replay();
  assert.deepEqual(totals(),[20]);
  // 始终按原回合归属。较早的缺失步骤和较晚的新增步骤都不能被误当成重放。
  records.push(sample(1,2,8),sample(1,4,14));
  replay();
  assert.deepEqual(totals(),[40]);
  restart({reloadLedger:true});
  replay();
  assert.deepEqual(totals(),[40]);
  assert.equal(env.ledger.stats().samples,1);
});

test('无事件序号的用量按任务、步骤与重试去重，独立聊天的迟到采样照常入账',t=>{
  const {ledger} = fixture(t,{maxLines:1});
  const owner = {key:'plugin:direct:indexer.extract',usageRef:'u-without-seq',model:'small'};
  const event = {sessionId:'s1',turn:1,step:1,at:1,usage:{output:7}};
  const post = retry=>ledger.ingestTaskSample({...event,retry},owner);
  assert.equal(post(0),true);
  const chat = {sessionId:'s1',turn:1,step:1,seq:100,at:100,model:'small',usage:{output:3}};
  ledger.ingestSample(chat);
  assert.equal(post(0),false);
  assert.equal(post(1),true);
  assert.equal(post(1),false);
  ledger.ingestSample({...chat,turn:2,at:110,seq:120});
  assert.equal(ledger.ingestSample({...chat,step:2,seq:90}),true);
  assert.equal(ledger.coverage()[0].tokens,23);
});

test('旧任务淘汰记录保留最大序号，重放不增加总量，后续步骤仍可接收',t=>{
  const {ledger} = fixture(t,{maxLines:1});
  const key = 'plugin:direct:indexer.extract';
  fs.writeFileSync(ledger.file,JSON.stringify({k:'evict',t:12,sid:'task:u-old',key,dropped:1,maxSeq:9,
    b:{cacheMiss:10},pb:{small:{off:{cacheMiss:10}}}})+'\n');
  const reloaded = createTokenLedger({file:ledger.file,maxLines:1});
  const owner = {key,usageRef:'u-old',model:'small'};
  const event = {turn:1,step:1,seq:9,usage:{cacheMiss:10}};
  assert.equal(reloaded.ingestTaskSample(event,owner),false);
  assert.equal(reloaded.ingestTaskSample({...event,step:2,seq:11},owner),true);
  assert.equal(reloaded.coverage()[0].tokens,20);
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
  assert.ok(!(await bridge.logRows()).some(row=>row.message.includes('Agent 任务')));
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
