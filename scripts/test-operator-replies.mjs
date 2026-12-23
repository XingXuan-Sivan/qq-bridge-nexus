import test from 'node:test';
import assert from 'node:assert/strict';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import { createDshEventPlane } from '../src/agent-side/adapters/dsh/events-plane.mjs';
import { createAgentTurnCollector } from '../src/agent-side/collector.mjs';
import { createOperatorReplies, printOperatorReply } from '../src/observability/operator-replies.mjs';
import { writePlatformScheduling } from '../src/platforms/index.mjs';
import { once } from 'node:events';
import { concludeBridgeTurn } from '../artifacts/dsh/qq-agent-presets/plugin-actions.mjs';
import { serializeModelData } from '../src/model-view.js';

const key = 'qq:group:456';
const files = { 'roles/阳.md': '你喜欢看书。', 'state/current-role.json': { role:'阳', mode:'active' } };
const answer = '今天的书单好合我胃口呀。';
const privateText = '隐去的推理测试内容';
async function harness(t, options = {}) {
  const h = await bridgeHarness({ files, schedulingPreset:'social-v2', ...options });
  t.after(() => h.close());
  h.setMode('reserved2');
  await h.ensureSession(key);
  return h;
}

test('工具发送的普通唤醒和独立续谈都交代本地角色回应，会话自定义语感不吞掉它', async t => {
  const h = await harness(t);
  h.state.profiles[key].behavior = { prompt:'<resident>自定义语气</resident>' };
  for (const wakeReason of ['atMention','continuity']) {
    await h.deliverPrompt(key, '', { wakeReason, continuity:wakeReason === 'continuity' ? { lastLine:'' } : undefined });
    const text = h.calls.prompts.at(-1).content[0].text;
    assert.equal(text.split('仅供操作者查看').length, 2);
    assert.ok(text.includes('角色口吻'));
    assert.ok(!text.includes('内心独白'));
    if (wakeReason === 'atMention') assert.ok(text.includes('自定义语气'));
  }
});

test('自动转发不要求额外角色回应，发送和收尾动作关闭时不再要求调用它们', async t => {
  const forward = await harness(t, { scheduling:{delivery:{mode:'forward'}} });
  assert.ok(forward.buildWakePromptV2(key, 'atMention').includes('文本回复会自动转发'));
  assert.ok(!forward.buildWakePromptV2(key, 'atMention').includes('仅供操作者查看'));
  assert.ok(!forward.continuityPromptV2(key).text.includes('仅供操作者查看'));
  const off = await harness(t, { actions:{say:false, turnFinish:false} });
  for (const text of [off.buildWakePromptV2(key, 'atMention'), off.continuityPromptV2(key).text]) {
    assert.ok(text.includes('仅供操作者查看'));
    assert.ok(!/请使用本回合的发送工具|末次发送可带|turn_finish/.test(text));
  }
});

const text = value => ({ type:'text', text:value });
function frames({ reply=answer, interrupted=false, reason='completed', withTool=true, toolName='mcp__snowluma__say' }={}) {
  const event = (type,data={}) => ({type,data:{turn:1,...data}});
  const message = (content, extra={}) => event('assistant/message', {message:{role:'assistant',content},...extra});
  return [
    event('turn/start'),event('assistant/chunk',{content:[text('隐藏的分块')]}),
    ...(withTool ? [
      message([text('操作前说明'),{type:'tool-call',id:'a',name:toolName}]),
      event('tool/call',{name:toolName,callId:'a',arguments:{op:'send'}}),
      event('tool/result',{message:{source:{callId:'a'},isError:false,content:[text('工具返回值')]}}),
    ] : []),
    ...(reply === null ? [] : [message([{type:'reasoning',text:privateText},text(reply)],{interrupted})]),
    event('turn/end',{reason:{kind:reason}}),
  ];
}

test('只采纳正常结束时最后一个完整可见回答，不把推理、工具前文或插断片段拼入回应', () => {
  const plane = createDshEventPlane({getClient:()=>{}, approvals:new Map()});
  for (const options of [{},{reply:null},{reply:''},{interrupted:true},{reason:'error'},{reason:'aborted'}]) {
    const collector = createAgentTurnCollector();
    let result;
    for (const frame of frames(options)) for (const event of plane.sessionEvents('demo',frame)) {
      result = collector.push(event);
    }
    assert.equal(result.visibleReply, Object.keys(options).length ? undefined : answer);
    assert.ok(!result.text.includes(privateText));
  }
});

test('实际桥接事件循环在工具成功后也保留最终回应，既不发平台也不写日志', async t => {
  const h = await harness(t);
  const sid = await h.ensureSession(key);
  await h.deliverPrompt(key, '', {wakeReason:'atMention'});
  const traffic = h.calls.outbound.length;
  await h.pumpFrames(frames().flatMap(frame=>h.agentEvents.sessionEvents(sid,frame)));
  assert.equal(h.operatorReplies.read().length,1);
  assert.equal(h.operatorReplies.read()[0].text,answer);
  assert.equal(h.calls.outbound.length,traffic);
  assert.ok(!JSON.stringify(await h.logRows()).includes(answer));
  assert.ok(!JSON.stringify(h.operatorReplies.read()).includes(privateText));
});

async function reply(t, mode, { beforeEnd, ...opts } = {}) {
  const h = await harness(t, { scheduling:{delivery:{mode}} });
  const sid = await h.ensureSession(key);
  await h.deliverPrompt(key, '', { wakeReason:'atMention' });
  if (beforeEnd) beforeEnd(h);
  await h.pumpFrames(frames({ withTool:false, ...opts }).flatMap(frame=>h.agentEvents.sessionEvents(sid,frame)));
  return { replies:h.operatorReplies.read(), sent:h.calls.outbound.map(x=>x.text) };
}

test('自动转发会话照常发言，工具已成功时不重复发，不显示本地回应', async t => {
  assert.deepEqual(await reply(t,'forward'), {replies:[],sent:[answer]});
  assert.deepEqual(await reply(t,'forward',{withTool:true}), {replies:[],sent:[]});
  assert.deepEqual(await reply(t,'forward',{withTool:true,toolName:'mcp__qq__say'}), {replies:[],sent:[]});
});

for (const send of [true,false]) test((send ? '发送并收尾' : '静默收尾') + '后 DSH 不会提前结束，等短答时不能重复发送', async t => {
  const h = await harness(t);
  const sid = await h.ensureSession(key);
  const server = h.startConsoleServer();
  if (!server.listening) await once(server,'listening');
  t.after(() => server.close());
  const post = async (path, body) => {
    const res = await fetch('http://127.0.0.1:' + server.address().port + '/api/' + path, {
      method:'POST', headers:{'content-type':'application/json','x-agent-call':'1',
        'x-console-token':'fixture-console-token','x-agent-token':h.getSocialV2State(key).agentToken},
      body:JSON.stringify({key,...body}),
    });
    return res.json();
  };
  await h.deliverPrompt(key,'',{wakeReason:'atMention'});
  const name = send ? 'mcp__qq__say' : 'mcp__qq__turn_finish';
  const events = frames({toolName:name}).flatMap(f=>h.agentEvents.sessionEvents(sid,f));
  const split = events.findIndex(e=>e.kind==='tool' && e.phase==='end');
  let data, repeated;
  let ended = false;
  async function* run() {
    yield* events.slice(0,split);
    data = send ? await post('outbox/say',{messages:'收到啦',finish:true}) : await post('turn/finish',{terminal:'silent'});
    await concludeBridgeTurn({name, arguments:send ? {key,op:'send',finish:true} : {key,op:'finish'},
      concludeTurn(){ ended = true; }}, {value:{content:[text(serializeModelData(data))]}}, async()=>({kind:'accept'}));
    if (!ended) repeated = await post('outbox/say',{messages:answer});
    yield events[split];
    if (!ended) yield* events.slice(split+1,-1);
    yield events.at(-1);
  }
  await h.pumpFrames(run());
  assert.equal(data.ok,true,JSON.stringify(data));
  assert.equal(h.turns.get(key),null);
  assert.equal(ended,false,'工具收尾不能同时结束角色发言');
  assert.equal(data.deliveryTerminal,send?'replied':'silent');
  assert.equal(data.next,'operatorReply');
  assert.equal(data.terminal,undefined,'旧版预设仍按顶层 terminal 停止模型');
  assert.equal(repeated.ok,false);
  assert.match(repeated.error,/已收尾/);
  assert.equal(h.operatorReplies.read()[0]?.text,answer);
  assert.equal(h.calls.outbound.length,send?1:0);
  assert.ok(!JSON.stringify(h.calls.outbound).includes(answer));
});

test('敏感内容两档都拦，仅本来会转发的会话发送安全提示', async t => {
  const payload = {reply:'token=abcdef1234'};
  assert.deepEqual(await reply(t,'tool',payload), {replies:[],sent:[]});
  const {replies,sent}=await reply(t,'forward',payload);
  assert.deepEqual(replies,[]);
  assert.equal(sent.length,1);
  assert.match(sent[0],/安全策略拦截/);
  assert.ok(!sent[0].includes(payload.reply));
});

test('在途切换、撤回或纯工具结束均不会泄漏或补写角色回应', async t => {
  for (const options of [
    { beforeEnd:h=>writePlatformScheduling({ root:h.temp+'/profiles/platforms', id:'qq', preset:'social-v1', values:{} }) },
    { beforeEnd:h=>{ h.getSocialV2State(key).recallRevision=99; } },
    { reply:null, withTool:true }, { reply:'[SILENT]' },
  ]) assert.deepEqual(await reply(t,'tool',options), {replies:[],sent:[]});
});

test('断线重建只恢复同一在途回合的本地标记，不外发也不回放历史回答', async t => {
  for (const switchMode of [false,true]) {
    const h = await harness(t);
    const sid = await h.ensureSession(key);
    await h.deliverPrompt(key,'',{wakeReason:'atMention'});
    const records = frames({withTool:false}).flatMap(frame=>h.agentEvents.sessionEvents(sid,frame));
    await h.pumpFrames(records.slice(0,1));
    if (switchMode) writePlatformScheduling({ root:h.temp+'/profiles/platforms', id:'qq', preset:'social-v1', values:{} });
    const snapshot = {kind:'snapshot',sessionId:sid,records:records.slice(0,-1)};
    await h.pumpFrames([snapshot, records.at(-1), {...snapshot,records}]);
    assert.deepEqual(h.calls.outbound,[]);
    assert.deepEqual(h.operatorReplies.read().map(row=>row.text),switchMode ? [] : [answer]);
  }
});

test('本地回应只保留 5 分钟的 12 条，凭据、路径和终端转义不回显，重定向时不写输出', () => {
  let at = 0;
  const printed = [];
  const stream = { isTTY:true, write:line=>printed.push(line) };
  const replies = createOperatorReplies({ now:()=>at, host:{stdout:stream} });
  try {
    for (const value of ['credential=demo', '秘密测试串', 'C:\\Users\\demo', 'a'.repeat(48), 'b'.repeat(161),
      '\x1b[2J', '第一行\n伪造日志','<think>隐藏</think>','分析：先读消息']) {
      replies.note({role:'测试角色',text:value,secrets:['秘密测试串']});
    }
    assert.deepEqual(replies.read(),[]);
    assert.deepEqual(printed,[]);
    for (let i=0;i<13;i++) replies.note({role:'测试角色',text:answer+i});
    assert.equal(replies.read().length,12);
    assert.equal(printed.length,13);
    assert.equal(printed.at(-1), '[本地角色回应 · 测试角色] ' + answer + '12\n');
    printOperatorReply(replies.read()[0],{ ...stream, isTTY:false });
    assert.equal(printed.length,13);
    at += 300_000;
    assert.deepEqual(replies.read(),[]);
  } finally { replies.close(); }
});

test('托管模式只走专用消息，短句末尾空行不丢正文，失联不降级写到日志管道', () => {
  const sent = [], printed = [];
  const host = { connected:true, send:packet=>sent.push(packet), stdout:{ isTTY:false, write:text=>printed.push(text) } };
  const replies = createOperatorReplies({host});
  try {
    replies.note({role:'示例角色',text:answer+'\r\n'});
    assert.equal(sent.length,1);
    assert.equal(sent[0].kind,'nexus-operator-reply');
    assert.deepEqual(Object.keys(sent[0].row),['at','role','text']);
    assert.equal(sent[0].row.text,answer);
    host.connected = false;
    replies.note({role:'示例角色',text:answer});
    assert.equal(sent.length,1);
    assert.equal(replies.read().length,2);
    assert.deepEqual(printed,[]);
  } finally { replies.close(); }
});
