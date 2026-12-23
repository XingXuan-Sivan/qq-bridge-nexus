// 从真实入站投影到执行端的请求体。插件、提示词树、投递代码和角色目录均来自产品代码。
// 无用户目录、真实平台或模型连接。仅使用临时状态、模拟服务响应或本机隔离的内置服务。
import assert from 'node:assert/strict';
import { readFileSync, realpathSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { createPluginKernel } from '../src/plugins/kernel.mjs';
import { createInbox } from '../src/inbox/index.mjs';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const key='qq:group:456', plugin='soulkit-memory';
const scheduling={
  trigger:{events:{atMention:true,keywords:[],backlog:true,probability:0}},
  batch:{directMs:0,quietMs:1000,maxWaitMs:1000},
};
const found=text=>Response.json({status:'found',text});
const absent=()=>Response.json({status:'not_found'});
const requestText=prompt=>prompt.content.filter(c=>c.type==='text').map(c=>c.text).join('\n');
const until=async check=>{
  for (let i=0;i<250;i++) {
    const result=await check();
    if (result) return result;
    await wait(40);
  }
  assert.fail('等待测试事件超时');
};

async function fixture(t,respond,botRequest=null) {
  const queries=[];
  let local,registry;
  async function kernel(options) {
    registry=options.deps.promptRegistry;
    const cards=options.deps.roles.list().map(({name,ref})=>({name,ref,role:name==='春芽'?'spring':'winter'}));
    const config=respond?{
      serviceMode:'外部服务',baseUrl:'http://127.0.0.1:8766',tokenFromState:true,roleCards:cards,
      bindings:cards.map(({role})=>({key,role,bindingId:'test-'+role})),timeoutMs:200,
      recallEnabled:true,captureEnabled:false,organizeEnabled:false,contextBudget:200,
    }:{serviceMode:'内置服务',recallEnabled:true,captureEnabled:true,organizeEnabled:false,timeoutMs:1450};
    return createPluginKernel({...options,builtinRoot:path.resolve(import.meta.dirname,'../builtin-plugins'),
      config:{enabled:true,limits:{prepareBudgetMs:1500},plugins:{
        [plugin]:{enabled:true,config},'media-av':{enabled:false},
      }},
      deps:{...options.deps,fetch:async(url,options)=>{
        assert.equal(new URL(url).hostname,'127.0.0.1');
        const endpoint=new URL(url).pathname;
        if (!respond) {
          local=new URL(url).origin;
          return fetch(url,options);
        }
        assert.ok(['/v2/context','/v2/search'].includes(endpoint),endpoint);
        const payload=JSON.parse(options.body);
        queries.push({endpoint,...payload});
        return respond(payload,options);
      }},
    });
  }
  const h=await bridgeHarness({scheduling,botRequest,globals:{createPluginKernel:kernel},files:{
    'roles/春芽.md':'你喜爱看书。','roles/冬雪.md':'你喜爱下棋。',
    'state/current-role.json':{role:'春芽',mode:'active'},
    ...(respond?{
      'state/plugins/soulkit-memory/credentials.json':{token:'fixture-only'},
      'state/plugins/soulkit-memory/capture.json':{version:2,aliasSecret:'test-secret',sequence:0,queue:[]},
    }:{}),
  }});
  t.after(async()=>{
    try {
      await h.plugins.shutdown();
      if (local) await until(()=>fetch(local+'/healthz',{signal:AbortSignal.timeout(500)}).then(()=>false,()=>true));
    } finally {
      try {await h.close()} catch(error) {
        // Windows 上监听已停，Python 仍可能在退出时短暂占用工作目录。仅重试本夹具的临时目录。
        const temp=realpathSync(h.temp);
        if (!local || error.code!=='EBUSY' || path.dirname(temp)!==realpathSync(os.tmpdir())
            || !/^qq-audit-bridge-[A-Za-z0-9]{6}$/.test(path.basename(temp))) throw error;
        await rm(temp,{recursive:true,force:true,maxRetries:15,retryDelay:50});
      }
    }
  });
  assert.equal(h.plugins.detail(plugin).status,'active',h.plugins.detail(plugin).error);
  h.setMode('reserved2');
  const social=h.getSocialV2State(key);
  social.bootstrapSent=true;
  let message=9200;
  async function receive(text,user=123) {
    const id=++message;
    await h.handleIncoming('group','456',{self_id:999,user_id:user,group_id:456,message_id:id,
      message:[{type:'text',data:{text}}],raw_message:text,sender:{nickname:'同名群友',card:'同名群友'}},h.cfg);
    return id;
  }
  async function send(text,user) {
    const active=!!h.turns.get(key),before=h.calls.prompts.length;
    await receive(text,user);
    if (active) assert.equal(await h.injectMidTurnV2(key,'continuity',social),true);
    else await h.deliverWakeV2(key,'backlog');
    assert.equal(h.calls.prompts.length,before+1);
    return requestText(h.calls.prompts.at(-1));
  }
  const role=name=>h.writeRoleStateFull({role:'春芽',mode:'active',byKey:{[key]:name}});
  const report=()=>readFileSync(path.join(h.temp,'state/logs/traces/prompt-budget.jsonl'),'utf8')
    .trim().split('\n').map(line=>JSON.parse(line));
  const recall=id=>h.handleNoticeEvent({conversation:{type:'group',id:'456'},notice:{type:'recall',ref:{messageId:String(id)}}});
  const prepare=text=>h.plugins.preparePrompt({tree:{roots:registry.list().filter(n=>n.id===plugin)},
    sessionKey:key,role:h.roleCatalog.resolve(key),trigger:{kind:'message',text,author:{id:'123'}}});
  return {h,send,receive,queries,role,report,social,recall,prepare};
}

test('同名发言人、短追问与不同角色在实际投递边界分别取数',async t=>{
  const {h,send,queries,role,report}=await fixture(t,({role,recent,query})=>{
    if (role==='winter') return found('冬雪独有围棋谱');
    if (recent) return found('书会改到星期五');
    return query==='读书会怎么安排？'?found('春芽独有计划卡'):absent();
  });
  const initial=await send('读书会怎么安排？');
  assert.match(initial,/<soulkit-memory>[\s\S]*春芽独有计划卡/);
  assert.equal(queries[0].binding_id,'test-spring');
  assert.equal(queries[0].participants.length,1);
  assert.notEqual(queries[0].participants[0],'123');
  const follow=await send('后来呢？');
  assert.match(follow,/书会改到星期五/);
  assert.doesNotMatch(follow,/春芽独有计划卡/);
  assert.deepEqual(queries[1].recent,['读书会怎么安排？']);
  assert.deepEqual(queries[1].participants,queries[0].participants);
  assert.doesNotMatch(await send('后来呢？'),/书会改到星期五|春芽独有计划卡/);
  assert.equal(queries[2].recent,undefined);
  await send('读书会怎么安排？');
  assert.doesNotMatch(await send('后来呢？',456),/春芽独有计划卡|书会改到星期五/);
  assert.notDeepEqual(queries[4].participants,queries[0].participants);
  assert.equal(queries[4].recent,undefined);
  await send('读书会怎么安排？');
  h.turns.settle(key,{terminal:'silent',via:'explicit'});
  role('冬雪');
  const switched=await send('后来呢？');
  assert.equal(queries.at(-1).binding_id,'test-winter');
  assert.equal(queries.at(-1).recent,undefined);
  assert.match(switched,/冬雪独有围棋谱/);
  assert.doesNotMatch(switched,/春芽独有计划卡|书会改到星期五/);
  h.turns.settle(key,{terminal:'silent',via:'explicit'});
  role(null);
  const before=queries.length;
  assert.doesNotMatch(await send('还有别的事情吗？'),/冬雪独有围棋谱|春芽独有计划卡/);
  assert.equal(queries.length,before);
  assert.doesNotMatch(JSON.stringify(report()),/计划卡|围棋谱|读书会怎么安排/);
  assert.equal(h.calls.outbound.length,0);
});

test('显式查询、撤销读取权限、无匹配和超时均按当次请求处理',async t=>{
  const {send,queries,report}=await fixture(t,async({query},options)=>{
    if (query==='散步') return Response.json({status:'found',hits:[
      {title:'约定',body:'约在湖边见面',cross_origin:true},{title:'约定',body:'约在湖边见面'},
    ]});
    if (query==='被拒') return Response.json({status:'found',text:'越权资料'},{status:403});
    if (query==='很慢') {
      await new Promise(resolve=>options.signal.addEventListener('abort',resolve,{once:true}));
      return found('迟到的资料');
    }
    return absent();
  });
  const explicit=await send('请查记忆：散步');
  assert.equal(queries[0].endpoint,'/v2/search');
  assert.equal(queries[0].query,'散步');
  assert.equal((explicit.match(/约在湖边见面/g)??[]).length,1);
  assert.match(explicit,/勿转述私事/);
  for (const query of ['被拒','很慢','没找到']) {
    const text=await send(query);
    assert.ok(text.includes(query));
    assert.doesNotMatch(text,/约在湖边见面|越权资料|迟到的资料/);
  }
  const blocks=report().map(row=>row.blocks.find(b=>b.id===plugin));
  assert.equal(blocks.length,4);
  assert.deepEqual(blocks.slice(1).map(b=>b.status),['unavailable','timeout','no-match']);
});

test('唤醒前撤回的消息不进入插件查询或执行端',async t=>{
  const {h,receive,queries,recall,social}=await fixture(t,()=>absent());
  await receive('仍在场的话');
  const id=await receive('短暂出现的读书密语');
  await recall(id);
  assert.deepEqual([...social.unread].map(msg=>msg.seq),[1,2]);
  assert.equal(h.inboxLog.cursor(key).readThroughSeq,0);
  await h.deliverWakeV2(key,'backlog');
  const queried=JSON.stringify(queries).includes('短暂出现的读书密语');
  const sent=h.calls.prompts.some(prompt=>requestText(prompt).includes('短暂出现的读书密语'));
  assert.deepEqual({queried,sent},{queried:false,sent:false});
  assert.match(requestText(h.calls.prompts.at(-1)),/仍在场的话/);
  const inbox=createInbox({dir:h.inboxLog.dir});
  const window=JSON.stringify(inbox.listSince(key,0,{respectCursor:false}));
  assert.doesNotMatch(window,/短暂出现的读书密语/);
  assert.match(window,/仍在场的话/);
});

test('撤回或读权限失效后，同一人的短追问不重复携带前一句',async t=>{
  const {send,queries,recall,social}=await fixture(t,({query})=>query==='禁止访问'
    ? Response.json({},{status:403}):found('模拟背景'));
  await send('待撤回的话题');
  await recall(social.unread.at(-1).messageId);
  await send('后来呢？');
  assert.equal(queries.at(-1).recent,undefined);
  await send('禁止访问');
  await send('后来呢？');
  assert.equal(queries.at(-1).recent,undefined);
});

test('撤回被引用的原话，只保留引用者自己说的文字',async t=>{
  const {h,queries,recall,social}=await fixture(t,()=>absent(),async(action,params)=>({
    status:'ok',retcode:0,data:action==='get_msg'?{
      message_id:params.message_id,group_id:456,user_id:777,sender:{user_id:777,nickname:'引文作者'},
      message:[{type:'text',data:{text:'引用中不再可用的内容'}}],
    }:{},
  }));
  const text='我也想读书';
  await h.handleIncoming('group','456',{self_id:999,user_id:123,group_id:456,message_id:501,
    message:[{type:'reply',data:{id:'500'}},{type:'text',data:{text}}],raw_message:text,sender:{nickname:'引用者'}},h.cfg);
  assert.match(social.unread.at(-1).text,/引用中不再可用的内容/);
  await recall(500);
  assert.equal(await h.resolveReplyInfo('group','456','500'),null);
  await h.deliverWakeV2(key,'backlog');
  assert.equal(queries.at(-1).query,text);
  assert.equal(requestText(h.calls.prompts.at(-1)).includes('引用中不再可用的内容'),false);
  const window=JSON.stringify(h.inboxLog.listSince(key,0,{respectCursor:false}));
  assert.doesNotMatch(window,/引用中不再可用的内容/);
  assert.ok(window.includes(text));
});

test('取数期间撤回，迟到结果和已生成的消息快照都失效',async t=>{
  const {promise,resolve}=Promise.withResolvers();
  const {h,receive,queries,recall}=await fixture(t,()=>promise);
  const id=await receive('正等待取数的读书密语');
  const pending=h.deliverWakeV2(key,'backlog');
  await until(()=>queries.length===1);
  await recall(id);
  resolve(found('过期的回答'));
  await pending;
  assert.equal(h.calls.prompts.some(prompt=>/过期的回答|读书密语/.test(requestText(prompt))),false);
});

test('取数先后顺序颠倒时，旧请求不能覆盖新话题或写回已撤回话题',async t=>{
  const first=Promise.withResolvers(), second=Promise.withResolvers();
  const {prepare,queries,receive,recall}=await fixture(t,({query})=>{
    if (query==='旧话题') return first.promise;
    if (query==='撤回前的话题') return second.promise;
    return found('当前话题');
  });
  const stale=prepare('旧话题');
  await until(()=>queries.length===1);
  assert.equal((await prepare('新话题')).prepared[plugin],'当前话题');
  first.resolve(found('旧回答'));
  assert.equal((await stale).prepared[plugin],undefined);
  await prepare('后来呢？');
  assert.deepEqual(queries.at(-1).recent,['新话题']);
  const message=await receive('撤回前的话题');
  const pending=prepare('撤回前的话题');
  await until(()=>queries.length===4);
  await recall(message);
  second.resolve(found('旧回答'));
  assert.equal((await pending).prepared[plugin],undefined);
  await prepare('后来呢？');
  assert.equal(queries.at(-1).recent,undefined);
});

test('折叠摘要及工具读取按原消息撤回，重启后保留相邻消息和游标',async t=>{
  const {h}=await fixture(t,()=>absent());
  const dir=path.join(h.temp,'folded-inbox');
  const inbox=createInbox({dir,maxEvents:2});
  for (const [i,text] of ['保留的内容','撤回摘要内容','另一条记录'].entries()) {
    inbox.append(key,{messageId:'source'+i,actor:{id:'fixture'},body:[{type:'text',text}]});
  }
  inbox.revoke(key,'source1');
  const result=createInbox({dir}).listSince(key,0);
  assert.equal(result.lastSeq,3);
  assert.match(JSON.stringify(result),/保留的内容/);
  assert.doesNotMatch(JSON.stringify(result),/撤回摘要内容|source0|source1|source2/);
});

test('隔离的内置服务经真实聊天投递返回新建角色的记忆',async t=>{
  const {h,send,role}=await fixture(t);
  const call=(route,body={})=>h.plugins.handleConsoleRoute(plugin,route==='/roles'?'GET':'POST',route,{body});
  await until(async()=>!(await call('/roles')).json.startup);
  const created=await call('/create',{name:'小树',content:'你喜欢与朋友讨论书目。'});
  assert.equal(created.json.syncStatus,'created',created.json.error);
  role('小树');
  await send('请记住，周四一起读第三章');
  await until(async()=>(await call('/graph',{role:created.json.role})).json.nodes?.some(n=>n.type==='memory'));
  const result=await send('周四读书的事呢？');
  assert.match(result,/<soulkit-memory>[\s\S]*第三章/);
  assert.equal(h.calls.outbound.length,0);
});
