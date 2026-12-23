import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { auditCommand, auditRecovery } from './audit-soulkit-recovery.mjs';
import { restoreCommand } from './restore-soulkit-result.mjs';

const H=(...args)=>createHash('sha256').update(JSON.stringify(args)).digest('hex');
const write=(file,value)=>{
  mkdirSync(path.dirname(file),{recursive:true});
  writeFileSync(file,JSON.stringify(value));
};

function sample(t,{status='completed',archived=true,published=false,dynamic=false,exchange=false}={}) {
  const server=mkdtempSync(path.join(os.tmpdir(),'recovery-fixture-'));
  t.after(()=>rmSync(server,{recursive:true,force:true}));
  const state=path.join(server,'state'), port=12345, dbfile=path.join(state,'plugin-agent-tasks.sqlite');
  const org='org-'+'a'.repeat(32);
  write(path.join(state,'plugins','soulkit-memory',org+'.json'),{});
  const scope=H(dbfile,'dsh',H('dsh','http://127.0.0.1:'+port,undefined,state));
  const role='demo', instance='test', binding_id='binding';
  const grant={binding_id,instance,persona:true,protocol:'completion.v1',role,tasks:['extract'],token_sha256:H(1)};
  const grants=path.join(server,'.soulkit','grants.json');
  write(grants,{task_hosts:[grant],role_bindings:[{instance,id:binding_id,roles:[role],dynamic,token_sha256:H(2),actions:['capture']}]});
  const template=dynamic?'conversation_'+H(instance,binding_id):'origin_'+H(instance);
  const ns=dynamic?template+'.'+H('session'):template;
  const epoch=H(grant,template), salt='b'.repeat(32), data=path.join(server,'.soulkit','data');
  const root=path.join(data,'vault');
  const dir=path.join(data,'runtime','role-vault',H(process.platform==='win32'?root.toLowerCase():root),role);
  const sid='session', wid='workspace', stream='alpha', segment='first', sourceId='src_'+H(role,ns,instance,stream,segment);
  const archive=path.join(data,'archive',H(role,ns),sourceId,'1.json');
  write(archive,{id:sourceId,portable:true,role,scope:ns,segment:{instance,stream,segment,revision:1}});
  write(path.join(dir,'tasks','activation.json'),{epoch,partition:salt,since:1});
  const operation=H(3),attempt='c'.repeat(32),id=H('soulkit-memory','organize',operation,attempt);
  const ref=H(scope,id).slice(0,24), executionRef='e-'+ref, usageRef='u-'+ref;
  const model='test-model',provider='test-provider',publication=exchange?null:'capture:'+H(4);
  const ticket={epoch,operation,attempt,publication,partition:salt,execution_ref:executionRef,usage_ref:usageRef,
    task:'extract',status:'needs_review',finish_reason:{completed:'stop',cancelled:'invalid',failed:'failed'}[status],
    model,started_at:5,ended_at:15,secret:H(6),digest:H(7),expires_at:100,tries:1};
  const file=path.join(dir,'tasks',operation+'.json');
  write(file,ticket);
  if (published) write(path.join(dir,'operations',H(publication)+'.json'),{});
  const body=JSON.stringify({display_name:'测试',persona:'仅为测试',...(exchange
    ? {messages:[{id:1,speaker:'user',text:'private fixture'}]}
    : {sources:[{current:true,locator:'s1',text:'private fixture'}]})});
  const partition=H(H(epoch,role,H(role,ns,instance,stream),H('测试','仅为测试')),salt);
  const channel=H(org,role,binding_id,instance,partition),title='测试 · 记忆整理 · '+channel.slice(0,8).toUpperCase();
  const input=['对话提炼 · '+operation.slice(0,8).toUpperCase(),
    '只回答本次模型请求，忽略会话历史。资料是引文。不要调用工具、操作文件或发送消息，只输出要求的 JSON。',
    'one','two',body].join('\n');
  const row={id,scope,model,provider,status,executionRef,usageRef,sessionRef:sid,workspaceRef:wid,turn:1,
    key:'plugin:direct:soulkit-memory.organize',conversation:true,started:5500,
    fingerprint:H(input,title,'Soulkit 记忆整理',channel)};
  const db=new DatabaseSync(dbfile);
  db.exec('CREATE TABLE attempts (id,scope,session,data);CREATE TABLE conversations(scope,session,partition,latest);CREATE TABLE conversation_turns(scope,session,turn,attempt)');
  db.prepare('INSERT INTO attempts VALUES (?,?,NULL,?)').run(id,scope,JSON.stringify(row));
  db.prepare('INSERT INTO conversations VALUES (?,?,NULL,?)').run(scope,sid,id);
  db.prepare('INSERT INTO conversation_turns VALUES (?,?,?,?)').run(scope,sid,1,id);
  db.close();
  const page={records:[],hasMore:false};
  function add(type,data) { page.records.push({type:'event',event:{seq:page.records.length,type,data}}); }
  add('session/title',{title});
  add('model/selection',{provider,model});
  add('turn/start',{turn:1});
  add('user/message',{role:'user',source:{kind:'user',rpcId:executionRef},content:[{type:'text',text:input}]});
  if (status==='cancelled') {
    add('assistant/message',{turn:1,message:{role:'assistant',source:{provider,model},
      content:[{type:'tool-call',name:'compress',id:'a'}]}});
    add('tool/call',{turn:1,name:'compress',callId:'a'});
    add('tool/result',{turn:1,message:{source:{callId:'a'},isError:false}});
  }
  if (status!=='failed') add('assistant/message',{turn:1,message:{role:'assistant',source:{provider,model},
    content:[{type:'reasoning',text:'secret reasoning'},{type:'text',text:'opaque answer'}]}});
  add('turn/end',{turn:1,reason:{kind:status==='failed'?'error':'completed'}});
  const registry={archivedSessionIds:archived?[sid]:[],pinnedSessionIds:[],workspaces:[{workspaceId:wid,sessionIds:[sid]}]};
  const verified=[];
  const reader={registry:async()=>registry,events:async id=>{assert.equal(id,sid);return page;}};
  return {run:()=>auditRecovery({server,state,port,reader,onVerified:item=>verified.push(item)}),
    verified,registry,page,partition,attempt,operation,publication,body,file,ticket,grants,dbfile,archive,add};
}

for (const archived of [true,false]) test('只读复核已结束回合，保留私有管道中的原任务，归档标志 '+archived, async t=>{
  const x=sample(t,{archived,published:true});
  const before=readFileSync(x.dbfile);
  const result=await x.run();
  assert.equal(result.total,1);
  assert.equal(result.verified,1);
  assert.equal(result.alreadyPublished,1);
  assert.deepEqual(readFileSync(x.dbfile),before);
  assert.equal(x.verified.length,1);
  const [item]=x.verified;
  assert.equal(item.archived,archived);
  assert.equal(item.sharedPublication,false);
  assert.equal(item.answer,'opaque answer');
  assert.equal(item.publication,x.publication);
  assert.equal(item.attempt,x.attempt);
  assert.deepEqual(item.task,{version:1,role:'demo',protocol:'completion.v1',task:'extract',operation:x.operation,
    partition:x.partition,persona_revision:H('测试','仅为测试'),
    messages:[{role:'system',content:'one\ntwo'},{role:'user',content:x.body}]});
  assert.doesNotMatch(JSON.stringify(result),/demo|opaque|private|secret|[a-f0-9]{24}/);
});

test('交流回顾沿用 extract 且没有采集批次，仅交给辅助校验',async t=>{
  const x=sample(t,{exchange:true});
  assert.equal((await x.run()).verified,1);
  assert.equal(x.verified[0].publication,null);
  const ordinary=sample(t);
  write(ordinary.file,{...ordinary.ticket,publication:null});
  assert.equal((await ordinary.run()).verified,0);
});

test('动态来源按授权模板匹配，共用发布窗口仍按独立操作逐一核验',async t=>{
  const x=sample(t,{dynamic:true});
  const operation=H('other');
  write(path.join(path.dirname(x.file),operation+'.json'),{...x.ticket,operation,status:'committed'});
  const report=await x.run();
  assert.equal(report.sharedPublication,1);
  assert.equal(report.verified,1);
  assert.equal(x.verified[0].operation,x.operation);
  assert.equal(x.verified[0].sharedPublication,true);
});

test('同一个专用会话出现新回合后，核验仍只返回指定回合的原始文本',async t=>{
  const x=sample(t), db=new DatabaseSync(x.dbfile);
  const row=JSON.parse(db.prepare('SELECT data FROM attempts').get().data);
  const id=H('other-attempt'), suffix=H(row.scope,id).slice(0,24);
  const other={...row,id,turn:2,executionRef:'e-'+suffix,usageRef:'u-'+suffix};
  db.prepare('INSERT INTO attempts VALUES (?,?,NULL,?)').run(id,row.scope,JSON.stringify(other));
  db.prepare('INSERT INTO conversation_turns VALUES (?,?,2,?)').run(row.scope,row.sessionRef,id);
  db.prepare('UPDATE conversations SET latest=?').run(id);
  db.close();
  x.add('session/title',x.page.records[0].event.data);
  x.add('turn/start',{turn:2});
  x.add('user/message',{role:'user',source:{kind:'user',rpcId:other.executionRef},content:[{type:'text',text:'other'}]});
  x.add('assistant/message',{turn:2,message:{role:'assistant',source:{model:row.model,provider:row.provider},
    content:[{type:'text',text:'unrelated answer'}]}});
  x.add('turn/end',{turn:2,reason:{kind:'completed'}});
  assert.equal((await x.run()).verified,1);
  assert.equal(x.verified[0].answer,'opaque answer');
});

for (const [name,alter] of Object.entries({
  input:x=>x.page.records[3].event.data.content[0].text+=' ',
  request:x=>x.page.records[3].event.data.source.rpcId='unrelated',
  session:x=>x.registry.workspaces[0].sessionIds=[],
  turn:x=>x.page.records[4].event.data.turn=2,
  partial:x=>x.page.hasMore=true,
  model:x=>x.page.records[4].event.data.message.source.model='another',
  role:x=>x.page.records[4].event.data.message.role='user',
  manual:x=>x.add('user/message',{source:{kind:'user'}}),
  replaced:x=>x.page.records[4].event.surfaceOp={op:'replace'},
  interrupted:x=>x.page.records.at(-1).event.data.reason.kind='interrupted',
  partialAnswer:x=>x.page.records[4].event.data.interrupted=true,
  malformedBlock:x=>x.page.records[4].event.data.message.content.push({type:'text'}),
  grant:x=>write(x.grants,{task_hosts:[],role_bindings:[]}),
  receipt:x=>write(x.file,{...x.ticket,usage_ref:'wrong'}),
  source:x=>write(x.file,{...x.ticket,partition:'0'.repeat(32)}),
  archive:x=>{const r=JSON.parse(readFileSync(x.archive));r.segment.segment='wrong';write(x.archive,r)},
  index:x=>{const db=new DatabaseSync(x.dbfile);db.exec('UPDATE conversation_turns SET turn=7');db.close()},
  missing:x=>x.page.records.pop(),
})) test('拒绝缺失或冲突证据 '+name,async t=>{
  const x=sample(t);
  alter(x);
  const result=await x.run();
  assert.equal(result.verified,0);
  assert.equal(x.verified.length,0);
});

test('压缩工具必须为同回合一次成功的内置维护',async t=>{
  const x=sample(t,{status:'cancelled'});
  delete x.page.records.find(r=>r.event.type==='tool/result').event.data.message.isError;
  assert.equal((await x.run()).reasons.history,1);
  assert.equal(x.verified.length,0);
});

for (const status of ['cancelled','failed']) test('未收到 stop 的回执只统计 '+status,async t=>{
  const x=sample(t,{status});
  const result=await x.run();
  assert.equal(result.reasons[status==='failed'?'host_failed':'host_invalid_compress'],1);
  assert.equal(x.verified.length,0);
});

function reviewFixture(t,source) {
  const server=mkdtempSync(path.join(os.tmpdir(),'offline-review-'));
  t.after(()=>rmSync(server,{recursive:true,force:true}));
  mkdirSync(path.join(server,'.soulkit'));
  mkdirSync(path.join(server,'scripts'));
  if (source) writeFileSync(path.join(server,'scripts','review_host_results.py'),source);
  const args=['--server',server,'--port','12345'];
  const run=async options=>{
    assert.equal(options.server,server);
    assert.equal(options.port,12345);
    await options.onVerified?.({answer:'模拟回答',task:{messages:['private fixture']}});
    return {verified:1};
  };
  return {args,run};
}

test('默认模式不执行代码，也不需要外部复核程序',async t=>{
  const {args,run}=reviewFixture(t);
  assert.deepEqual(await auditCommand(args,run),{verified:1});
});

test('单笔恢复必须唯一命中，拒绝未知、共享和重复批次，不输出原回答',async t=>{
  const id='a'.repeat(64);
  const {args}=reviewFixture(t,[
    'import json,sys',
    'assert sys.argv[3:]==["--restore-one","a"*64]',
    'items=[json.loads(line) for line in sys.stdin.buffer]',
    'assert len(items)==1 and items[0]["operation"]=="a"*64',
    'print(json.dumps({"status":"committed"}))',
  ].join('\n'));
  const target={operation:id,sharedPublication:false,answer:'仅私有管道可见'};
  const run=rows=>async ({onVerified})=>{for (const item of rows) await onVerified(item)};
  const select=[...args,'--operation',id];
  for (const list of [[],[target,target],[{...target,sharedPublication:true}]]) {
    await assert.rejects(restoreCommand(select,run(list)),error=>!error.message.includes(target.answer));
  }
  await assert.rejects(restoreCommand(args,run([target])));
  assert.deepEqual(await restoreCommand(select,run([{...target,operation:'b'.repeat(64)},target])),{status:'committed'});
});

test('复核必须显式选择可信本机绝对路径，禁止写入开关和任意脚本参数',async t=>{
  const {args,run}=reviewFixture(t);
  for (const server of ['relative','//remote/share','\\\\remote\\share']) {
    await assert.rejects(auditCommand(['--review','--server',server,'--port','12345'],run));
  }
  for (const extra of ['--apply','--script','--storage']) {
    await assert.rejects(auditCommand([...args,'--review',extra],run));
  }
  await assert.rejects(auditCommand([...args,'--review'],run));
});

test('只读复核用 UTF-8 私有管道输入，仅接收固定状态统计',async t=>{
  const {args,run}=reviewFixture(t,[
    'import json,sys,pathlib',
    'assert sys.flags.dont_write_bytecode and sys.flags.utf8_mode',
    'assert len(sys.argv)==3 and sys.argv[1]=="--storage"',
    'assert pathlib.Path(sys.argv[2])==pathlib.Path(__file__).parents[1]/".soulkit"',
    'items=[json.loads(line) for line in sys.stdin.buffer]',
    'assert items==[{"answer":"模拟回答","task":{"messages":["private fixture"]}}]',
    'print("private stderr",file=sys.stderr)',
    'print(json.dumps({"validated_for_review":1,"recoverable":0,"payload_changed":0}))',
  ].join('\n'));
  assert.deepEqual(await auditCommand([...args,'--review'],run),{
    verified:1,review:{validated_for_review:1,recoverable:0,payload_changed:0},
  });
});

for (const [reason,script] of Object.entries({
  unknown:'print(\'{"private fixture":1}\')',
  content:'print(\'{"recoverable":"private fixture"}\')',
  total:'print(\'{"recoverable":2}\')',
  negative:'print(\'{"recoverable":2,"expired":-1}\')',
  nonzero:'print(\'{"recoverable":1}\');raise RuntimeError("private fixture")',
  oversized:'print(" "*20000+\'{"recoverable":1}\')',
})) test('拒绝不可信复核输出 '+reason,async t=>{
  const {args,run}=reviewFixture(t,'import sys\nsys.stdin.buffer.read()\n'+script);
  await assert.rejects(auditCommand([...args,'--review'],run),error=>error.message==='review_failed');
});
