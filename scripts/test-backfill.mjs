// 断线期间错过的消息：恢复后补收。全部离线、假数据（夹具里的假号：管理员 123、群 456、机器人 999999）。
//   ① 模块：配置规范化、断档检测（含桥接重启后读回）、消息 ID 去重、命令类消息识别、挑选（时间窗、自己发的、
//      处理过的、命令单独拿出来、太旧、条数上限、按时间排序）、提示文字；
//   ② 端到端：补收的消息进未读（原始时间 + backfill 标记）、有 @ 就排上唤醒、唤醒提示最前面说明是补收的且送达后清掉；
//      不执行补收到的命令（群里 /reset、管理员私聊里的确认码），只私聊提醒管理员；重复补收不重复记；实时收过的不再补；
//      太旧的只记下不唤醒；社交层关闭时不补；
//   ③ 断档触发：上次事件包时间落盘，桥接启动后第一个事件包发现断档，自动补收；
//   ④ 拉历史失败：记下没补上的时间、一分钟后重试、下次断档从更早的时间一起补。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BACKFILL_DEFAULTS, normalizeBackfillConfig, createUpstreamGapTracker, createSeenMessageIds, isCommandLike, plainTextOf,
  selectBackfill, describeDuration, backfillNoticeBlock,
} from '../src/backfill.js';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import { sessionIdOf } from '../src/session/ref.mjs';

const GROUP = 'qq:group:456';
const OWNER = 'qq:private:123';
const SELF = 999999;
const settle = (ms = 40) => new Promise((r) => setTimeout(r, ms));

test('短断线、账号离线时仍有心跳、重叠故障均只在实际恢复后回看一次', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-gap-'));
  try {
    const file = path.join(dir, 'seen.json');
    let t = 1_000_000;
    const gap = createUpstreamGapTracker({ file, now: () => t });
    assert.equal(gap.notePacket(), null);
    gap.noteLink('transport', false);
    t += 4000;
    assert.deepEqual(gap.noteLink('transport', true), { since: 1_000_000, gapMs: 4000 });
    assert.equal(gap.noteLink('transport', true), null);
    gap.noteLink('account', false);
    for (let n=0;n<6;n++) {
      t += 30_000;
      assert.equal(gap.notePacket(), null);
    }
    gap.noteLink('transport', false);
    assert.equal(gap.noteLink('account', true), null);
    assert.deepEqual(gap.noteLink('transport', true), { since: 1_004_000, gapMs: 180_000 });
    assert.equal(gap.notePacket(), null);
    t += 9000;
    const restart = createUpstreamGapTracker({ file, now: () => t });
    assert.deepEqual(restart.notePacket(), { since: 1_184_000, gapMs: 9000 });
    assert.equal(restart.notePacket(), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('① 模块', () => {
  assert.deepEqual(normalizeBackfillConfig({}), { ...BACKFILL_DEFAULTS });
  assert.equal(normalizeBackfillConfig({ gapMs: 5 }).gapMs, BACKFILL_DEFAULTS.gapMs, '太小回到默认');
  assert.equal(normalizeBackfillConfig({ enabled: false }).enabled, false);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-backfill-'));
  try {
    const file = path.join(dir, 'state', 'upstream-seen.json');
    let t = 1_000_000;
    const tr = createUpstreamGapTracker({ file, gapMs: 120_000, now: () => t });
    assert.equal(tr.notePacket(), null, '第一次（没有记录）不算断档');
    t += 30_000; assert.equal(tr.notePacket(), null, '30 秒一次心跳：正常');
    t += 60_000; assert.equal(tr.notePacket(), null);
    const since = t;
    t += 37 * 60_000;
    assert.deepEqual(tr.notePacket(), { since, gapMs: 37 * 60_000 }, '隔了 37 分钟：断过');
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const saved = t;
    t += 10 * 60_000;
    const again = createUpstreamGapTracker({ file, gapMs: 120_000, now: () => t });
    assert.deepEqual(again.notePacket(), { since: saved, gapMs: 10 * 60_000 }, '桥接重启后读回上次时间，也能发现断档');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }

  const seen = createSeenMessageIds({ max: 3 });
  seen.add(GROUP, 1); seen.add(GROUP, 2);
  assert.equal(seen.has(GROUP, '1'), true, '数字和字符串一样');
  assert.equal(seen.has('qq:group:789', 1), false, '按会话分开');
  for (const i of [3, 4, 5]) seen.add(GROUP, i);
  assert.equal(seen.has(GROUP, 1), false, '有上限，旧的淘汰');

  for (const t of ['/reset', '/level L3', '123456', '确认', '#2 同意', 'y']) assert.equal(isCommandLike(t), true, t);
  for (const t of ['在吗', '确认一下今晚几点', '12345 是我的幸运数字', '']) assert.equal(isCommandLike(t), false, t);
  // 补收吃的是统一事件（history.get 已经翻译过），纯文本直接取 message.text。
  assert.equal(plainTextOf({ message: { text: ' /reset' } }), ' /reset');
  assert.equal(plainTextOf({}), '');

  const now = 10_000_000_000;
  const msg = (id, minAgo, text, extra = {}) => ({
    id: `evt-${id}`,
    time: now - minAgo * 60_000,
    self: { id: String(SELF) },
    sender: { id: '777' },
    message: { id: String(id), segments: [{ type: 'text', data: { text } }], text },
    ...extra,
  });
  const seen2 = createSeenMessageIds(); seen2.add(GROUP, 3);
  const { items, skippedCommands } = selectBackfill([
    msg(5, 5, '后到的'), msg(1, 20, '先到的'), msg(2, 90, '断线前很久的'), msg(3, 10, '实时收过的'),
    msg(4, 8, '自己发的', { sender: { id: String(SELF) } }), msg(6, 6, '/reset'), msg(1, 20, '先到的'),
  ], { key: GROUP, since: now - 30 * 60_000, now, seen: seen2, config: {} });
  assert.deepEqual(items.map((x) => x.event.message.id), ['1', '5'], '只要断线这段时间的、按时间排序、去掉自己发的 / 收过的 / 重复的');
  assert.deepEqual(skippedCommands.map((x) => x.event.message.id), ['6'], '命令单独拿出来');
  assert.equal(items[0].ageMs, 20 * 60_000);
  const old = selectBackfill([msg(9, 400, '很早')], { key: GROUP, since: now - 500 * 60_000, now, config: {} });
  assert.equal(old.items[0].tooOld, true, '超过 6 小时：太旧');
  const many = selectBackfill(Array.from({ length: 80 }, (_, i) => msg(100 + i, 30 - i * 0.3, `第${i}条`)), { key: GROUP, since: now - 31 * 60_000, now, config: { maxPerConversation: 10 } });
  assert.equal(many.items.length, 10, '条数上限');
  assert.equal(many.items.at(-1).event.message.id, '179', '留的是最近的');

  assert.equal(describeDuration(37 * 60_000), '约 37 分钟');
  assert.equal(describeDuration(125 * 60_000), '约 2 小时 5 分');
  assert.match(backfillNoticeBlock({ gapMs: 37 * 60_000, count: 2, earliestAgeMs: 20 * 60_000 }), /^断线期间补收了 2 条消息.*backfill.*time/);
});

const ago = (min) => Math.floor((Date.now() - min * 60_000) / 1000);
const groupMsg = (id, min, segs, user = 777) => ({ post_type: 'message', message_type: 'group', group_id: 456, user_id: user, self_id: SELF, message_id: id, time: ago(min), message: segs, raw_message: segs.map((s) => s.data?.text ?? '').join(''), sender: { user_id: user, card: '群友', nickname: '群友' } });
const text = (t) => ({ type: 'text', data: { text: t } });
const atSelf = { type: 'at', data: { qq: String(SELF) } };
const ownerMsg = (id, min, t) => ({ post_type: 'message', message_type: 'private', user_id: 123, self_id: SELF, message_id: id, time: ago(min), message: [text(t)], raw_message: t, sender: { user_id: 123, nickname: '管理员' } });

function historyBot(hist) {
  return (action, params) => {
    if (action === 'get_group_msg_history') return { status: 'ok', retcode: 0, data: { messages: hist.group?.[params.group_id] ?? [] } };
    if (action === 'get_friend_msg_history') return { status: 'ok', retcode: 0, data: { messages: hist.private?.[params.user_id] ?? [] } };
    return { status: 'ok', retcode: 0, data: [] };
  };
}

const disconnected = () => ({since:Date.now()-25*60_000, gapMs:25*60_000});
const noRandom = {trigger:{events:{probability:0,backlog:false,keywords:[]}}};
const promptText = h => h.calls.prompts.at(-1)?.content.map(p=>p.text??'').join('') ?? '';

test('历史缺 self_id 时仍认出点名。回看一整批，晚到实时副本不重复，旁人插话不挤掉点名', async () => {
  const first = groupMsg(8871, 12, [atSelf,text(' 电影是几点')]);
  delete first.self_id;
  const lines = [first,...Array.from({length:9},(_,i)=>groupMsg(8872+i,11-i,[text('其他人在聊别的事情'+i)],778))];
  const h=await bridgeHarness({botRequest:historyBot({group:{456:lines}}),scheduling:{...noRandom,
    batch:{directMs:0},messageInjection:{wakeMessageLimit:2,wakeMaxChars:750}}});
  try {
    h.setSelfIdentity('青禾',SELF);
    await h.ensureSession(GROUP);
    const st=h.getSocialV2State(GROUP);
    st.bootstrapSent=true;
    await h.runBackfill(disconnected());
    assert.equal(st.unread[0]?.direct,'at');
    for (let i=0;i<40&&!h.calls.prompts.length;i++) await settle(25);
    assert.equal(h.calls.prompts.length,1);
    const out=promptText(h);
    assert.match(out,/断线期间补收了 10 条/);
    assert.match(out,/电影是几点/);
    assert.match(out,/直接找你|点名找你/);
    assert.ok(st.modelSeenSeqs.has(1));
    assert.ok(st.modelSeenSeqs.size<10);
    await h.handleIncoming('group','456',{...first,self_id:SELF},h.cfg);
    assert.equal(st.unread.filter(m=>m.messageId==='8871').length,1);
  } finally { await h.close(); }
});

test('重连后新鲜闲聊合并回看一次。只回复旁人、已过期和重复消息不再叫醒', async () => {
  const lines=[groupMsg(9211,1,[text('刚到电影院啦')])];
  const h=await bridgeHarness({botRequest:historyBot({group:{456:lines}}),scheduling:noRandom});
  try {
    await h.ensureSession(GROUP);
    const st=h.getSocialV2State(GROUP);
    st.bootstrapSent=true;
    await h.runBackfill(disconnected());
    assert.equal(h.wakeScheduler.stateOf(GROUP).reason,'backfill');
    assert.equal(h.wakeScheduler.stateOf(GROUP).tier,'ambient');
    assert.doesNotMatch(h.buildWakePromptV2(GROUP,'backfill'),/有人直接找你。/);
    h.wakeScheduler.forget(GROUP);
    lines.push(groupMsg(9212,1,[{type:'at',data:{qq:'778'}},text('你的票')]));
    await h.runBackfill(disconnected());
    assert.equal(h.wakeScheduler.stateOf(GROUP).state,'idle');
  } finally { await h.close(); }
});

test('重启恢复已入库但尚未投递的点名，历史副本及已处理消息都不重复入库', async () => {
  const lines=[groupMsg(9311,8,[atSelf,text('先前问题')]), groupMsg(9312,3,[atSelf,text('还没来得及投递')])];
  const saved=lines.map((m,i)=>({seq:i+1,messageId:String(m.message_id),userId:'777',sender:'小夏',direct:'at',
    text:m.raw_message,time:m.time*1000}));
  const h=await bridgeHarness({botRequest:historyBot({group:{456:lines}}),scheduling:noRandom,
    files:{'state/session-runtime.json':{conversations:{[GROUP]:{
      lastUnreadSeq:2,lastReadThroughSeq:1,unread:[saved[1]],recentMessages:saved,bootstrapSent:true,pendingDirectSeqs:[2],
    }}}}});
  try {
    const st=h.getSocialV2State(GROUP);
    await h.runBackfill(disconnected());
    assert.deepEqual(Array.from(st.unread,m=>m.messageId),['9312']);
    assert.equal(h.wakeScheduler.stateOf(GROUP).reason,'atMention');
    await h.deliverPrompt(GROUP,'',{wakeReason:'atMention'});
    assert.match(promptText(h),/还没来得及投递/);
    h.wakeScheduler.forget(GROUP);
    await h.runBackfill(disconnected());
    assert.equal(h.wakeScheduler.stateOf(GROUP).state,'idle');
  } finally {await h.close();}
});

test('空闲私聊、点名和首次引导保留短合批，单句无需等满八秒', async () => {
  for(const bootstrapSent of [false,true]){
    const h=await bridgeHarness();
    try{
      const st=h.getSocialV2State(GROUP);
      st.bootstrapSent=bootstrapSent;
      await h.handleIncoming('group','456',groupMsg(9123,0,[atSelf,text('在吗')]),h.cfg);
      const first=h.wakeScheduler.stateOf(GROUP);
      assert.ok(first.dueAt-Date.now()>1200 && first.dueAt-Date.now()<=4200, '首轮保留短合批且不超过四秒');
      await h.handleIncoming('group','456',groupMsg(9124,0,[text('还有一件事')]),h.cfg);
      assert.ok(h.wakeScheduler.stateOf(GROUP).dueAt<=first.dueAt);
      assert.ok(h.buildWakeSnapshotV2(GROUP).messages.some(m=>m.text.includes('还有一件事')));
      await h.handleIncoming('private','123',ownerMsg(9125,0,'在吗'),h.cfg);
      assert.ok(h.wakeScheduler.stateOf(OWNER).dueAt-Date.now()<=4200);
    }finally{await h.close();}
  }
});

test('明确拒收的首轮或补充不得记为已读，不能消费补收提示',async()=>{
  const h=await bridgeHarness({scheduling:noRandom});
  try{
    await h.ensureSession(GROUP);
    const st=h.getSocialV2State(GROUP);
    st.bootstrapSent=true;
    await h.handleIncoming('group','456',groupMsg(9500,0,[atSelf,text('露天场')]),h.cfg);
    h.backfillNotices.set(GROUP,{gapMs:120000,count:1,earliestAgeMs:60000});
    let ok=false;
    h.api.sessions.prompt=async()=>({result:{ok:true,value:{accepted:ok}}});
    const ans=await h.deliverPrompt(GROUP,'',{wakeReason:'atMention'});
    assert.equal(ans.ok,false);
    assert.equal(st.modelSeenSeqs.size,0);
    assert.equal((await h.logRows('turn.accepted')).length,0);
    assert.ok(h.backfillNotices.has(GROUP));
    assert.ok(!h.foldLedger.get(GROUP));
    ok=true;
    await h.deliverPrompt(GROUP,'',{wakeReason:'atMention'});
    assert.equal(st.modelSeenSeqs.size,1);
    ok=false;
    await h.handleIncoming('group','456',groupMsg(9501,0,[text('补充')]),h.cfg);
    assert.equal(await h.injectMidTurnV2(GROUP,'continuity',st),false);
    assert.equal(st.modelSeenSeqs.size,1);
    assert.equal((await h.logRows('turn.append')).length,0);
  }finally{await h.close();}
});

test('恢复时 Agent 仍离线，恢复后只交一次，保留补收的直接邀请',async()=>{
  const h=await bridgeHarness({scheduling:noRandom});
  try{
    await h.ensureSession(GROUP);
    const st=h.getSocialV2State(GROUP);
    st.bootstrapSent=true;
    h.setReady(false);
    await h.handleIncoming('group','456',groupMsg(9581,0,[atSelf,text('还有票吗')]),h.cfg);
    h.wakeScheduler.forget(GROUP);
    await h.deliverWakeV2(GROUP,'atMention');
    assert.equal(h.calls.prompts.length,0);
    h.setReady(true);
    await h.flushQueue();
    assert.equal(h.calls.prompts.length,1);
    assert.match(promptText(h),/连接已恢复/);
    assert.match(promptText(h),/还有票吗/);
    assert.equal(st.pendingDirectSeqs.size,0);
    await h.flushQueue();
    assert.equal(h.calls.prompts.length,1);
  }finally{await h.close();}
});

test('补收时已有会话在思考，追加和独立续谈都优先保留点名并标明来源',async()=>{
  for (const append of [false,true]){
    const h=await bridgeHarness({scheduling:{...noRandom,messageInjection:{wakeMessageLimit:2}}});
    try{
      const st=h.getSocialV2State(GROUP);
      st.bootstrapSent=true;
      await h.ensureSession(GROUP);
      await h.deliverPrompt(GROUP,'',{wakeReason:'admin'});
      for(let i=0;i<5;i++){
        const raw=groupMsg(9701+i,6-i,[...(i===0?[atSelf]:[]),text(i===0?'还去吗':'闲聊'+i)],777+i);
        await h.handleIncoming('group','456',raw,h.cfg,{backfill:{timeMs:raw.time*1000},batch:[]});
      }
      h.backfillNotices.set(GROUP,{gapMs:7*60000,count:5,directSeq:1,earliestAgeMs:6*60000});
      if(append) assert.equal(await h.injectMidTurnV2(GROUP,'atMention',st),true);
      else await h.deliverPrompt(GROUP,'',{wakeReason:'continuity',continuity:{directed:true}});
      const out=promptText(h);
      assert.ok(out.includes('还去吗')&&out.includes('断线期间补收了 5 条')&&out.includes('有人直接找你'));
      assert.ok(!h.backfillNotices.has(GROUP));
      assert.ok(st.modelSeenSeqs.has(1)&&!st.modelSeenSeqs.has(2));
    }finally{await h.close();}
  }
});

test('不可信的历史时间、缺失的消息号及其他账号的数据不生成补收唤醒',()=>{
  const event={time:Date.now()-1000, self:{id:'42'},sender:{id:'43'},message:{id:'567',text:'在吗'}};
  const list=[{...event,timeSource:'host'}, {...event,message:{text:'无编号'}}, {...event,self:{id:'12'}}, {...event,sender:{id:'42'}}];
  assert.equal(selectBackfill(list,{key:GROUP,since:Date.now()-60000,selfId:'42'}).items.length,0);
});

test('补收超过未读上限，点名仍在；唯一点名撤回后不再触发回复',async()=>{
  const lines=[groupMsg(9831,20,[atSelf,text('还去吗')]),
    ...Array.from({length:7},(_,i)=>groupMsg(9832+i,15-i,[{type:'at',data:{qq:'778'}},text('他人讨论')]))];
  const h=await bridgeHarness({botRequest:historyBot({group:{456:lines}}),scheduling:{...noRandom,
    messageInjection:{wakeMessageLimit:2,unreadLimit:4},batch:{directMs:250}}});
  try{
    const st=h.getSocialV2State(GROUP);
    st.bootstrapSent=true;
    await h.ensureSession(GROUP);
    await h.runBackfill(disconnected());
    assert.equal(st.unread.length,4);
    assert.equal(h.wakeScheduler.stateOf(GROUP).reason,'atMention');
    assert.ok(h.buildWakeSnapshotV2(GROUP).messages.some(m=>m.text.includes('还去吗')));
    await h.handleNoticeEvent({notice:{type:'recall',ref:{messageId:'9831'}},conversation:{type:'group',id:'456'}});
    await settle(400);
    assert.equal(h.calls.prompts.length,0);
    assert.equal(st.pendingDirectSeqs.size,0);
  }finally{await h.close();}
});

test('成员通知不挤掉尚未投递的点名，水位只跨过已确认溢出的空缺',async()=>{
  const h=await bridgeHarness({scheduling:{...noRandom,messageInjection:{wakeMessageLimit:4,wakeRecentLimit:0,unreadLimit:4}}});
  try {
    await h.ensureSession(GROUP);
    const st=h.getSocialV2State(GROUP);
    st.bootstrapSent=true;
    await h.handleIncoming('group','456',groupMsg(9888,0,[atSelf,text('还在吗')]),h.cfg);
    const first=st.unread.at(-1).seq;
    for(let i=0;i<6;i++) h.appendSocialV2Notice(GROUP,{text:'成员变化'+i});
    assert.equal(st.unread[0].seq,first);
    assert.equal(st.wakeOverflow.count,3);
    const snapshot=h.buildWakeSnapshotV2(GROUP);
    assert.equal(snapshot.messages.length,4);
    assert.equal(snapshot.readThroughSeq,first+6);
    st.wakeOverflow=null;
    assert.equal(h.buildWakeSnapshotV2(GROUP).readThroughSeq,first);
  } finally { await h.close(); }
});

test('受理中的第一条被拒，等待中的新点名不被一起清掉',async()=>{
  const h=await bridgeHarness({scheduling:{...noRandom,batch:{directMs:45}}});
  try{
    await h.ensureSession(GROUP);
    const st=h.getSocialV2State(GROUP);
    st.bootstrapSent=true;
    let unblock;
    const held=new Promise(resolve=>{unblock=resolve;});
    let attempts=0;
    h.api.sessions.prompt=async body=>{
      attempts++;
      if(attempts===1) {await held;return {result:{ok:true,value:{accepted:false}}};}
      h.calls.prompts.push(body);
      return {result:{ok:true,value:{accepted:true}}};
    };
    await h.handleIncoming('group','456',groupMsg(9921,0,[atSelf,text('第一条')]),h.cfg);
    for(let i=0;i<80&&!attempts;i++) await settle(25);
    assert.equal(attempts,1);
    await h.handleIncoming('group','456',groupMsg(9922,0,[atSelf,text('第二条')]),h.cfg);
    unblock();
    for(let i=0;i<80&&!h.calls.prompts.length;i++) await settle(25);
    assert.equal(attempts,2);
    assert.ok(promptText(h).includes('第二条')&&promptText(h).includes('第一条'));
    assert.equal(st.pendingDirectSeqs.size,0);
  }finally{await h.close();}
});

test('② 端到端：补收进未读、排唤醒、提示说明、不执行命令、去重、太旧不唤醒、社交层关闭不补', async () => {
  const hist = {
    group: { 456: [
      groupMsg(5001, 20, [atSelf, text(' 鲸鱼在吗')]),
      groupMsg(5002, 18, [text('它好像睡着了')]),
      groupMsg(5003, 15, [text('/reset')], 123),
      groupMsg(5004, 12, [text('我自己发的')], SELF),
      groupMsg(5005, 11, [text('实时收过的')]),
    ] },
    private: { 123: [ownerMsg(6001, 16, '654321'), ownerMsg(6002, 14, '在吗，回我一下')] },
  };
  const h = await bridgeHarness({ botRequest: historyBot(hist) });
  try {
    h.setMode('reserved2');
    const sid = await h.ensureSession(GROUP);
    const st = h.getSocialV2State(GROUP);
    st.bootstrapSent = true;
    h.roleRefresh.markSeen(GROUP, sid, h.currentRoleFingerprintV2());
    await h.handleIncoming('group', 456, groupMsg(5005, 11, [text('实时收过的')]), h.cfg); // 断线前实时收到过
    const unread0 = st.unread.length;

    const r = await h.runBackfill({ since: Date.now() - 25 * 60_000, gapMs: 25 * 60_000 });
    assert.ok(r.summary.some((x) => x.startsWith(GROUP)), JSON.stringify(r));
    const added = st.unread.slice(unread0);
    assert.equal(added.map((m) => m.messageId).join(','), '5001,5002', '只补错过的：不含命令、自己发的、实时收过的');
    assert.ok(added.every((m) => m.backfill === true), '标了 backfill');
    assert.ok(Math.abs(added[0].time - ago(20) * 1000) < 2000, '记原始发送时间');
    assert.equal(sessionIdOf(h.state.sessions[GROUP]), sid, '群里补收到的 /reset 没有执行');
    assert.notEqual(h.wakeScheduler.stateOf(GROUP).state, 'idle', '有 @：排上了唤醒');

    const ownerSt = h.getSocialV2State(OWNER);
    assert.ok(ownerSt.unread.some((m) => m.messageId === '6002' && m.backfill), '管理员私聊的普通消息补收');
    assert.ok(!ownerSt.unread.some((m) => m.messageId === '6001'), '确认码不进未读');
    // 提醒是 void sendOwnerDirect(...) 发出去的：出站入队后要排空队列再看，否则看到的是还没投递的瞬间。
    await h.flushOutbox();
    const warn = h.calls.outbound.find((x) => x.kind === 'private' && String(x.id) === '123' && /没有执行/.test(String(x.text)));
    assert.ok(warn, '私聊提醒管理员命令没执行');
    assert.ok(!String(warn.text).includes('654321'), '提醒里的确认码打码');
    assert.equal(r.ownerCommands, 1);

    // 补收本身会排一次唤醒：如果那一枪已经投递，补收说明就在它的提示词里；否则下一次唤醒给。
    const delivered = h.calls.prompts.at(-1)?.content.map((c) => String(c?.text ?? '')).join('\n') ?? '';
    const prompt = delivered.includes('断线期间补收了') ? delivered : h.buildWakePromptV2(GROUP, 'atMention');
    assert.match(prompt, /断线期间补收了.*2 条/, '唤醒提示里说明是补收的');
    await h.deliverPrompt(GROUP, '', { wakeReason: 'atMention' });
    assert.ok(!h.buildWakePromptV2(GROUP, 'atMention').includes('断线期间补收了'), '送达后清掉');

    const before = st.unread.length;
    await h.runBackfill({ since: Date.now() - 25 * 60_000, gapMs: 25 * 60_000 });
    assert.equal(st.unread.length, before, '重复补收不重复记');

    // 太旧的：只记下不唤醒
    hist.group[456].push(groupMsg(5010, 420, [atSelf, text(' 昨天的事')]));
    h.wakeScheduler.forget(GROUP);
    await h.runBackfill({ since: Date.now() - 500 * 60_000, gapMs: 500 * 60_000 });
    assert.ok(st.unread.some((m) => m.messageId === '5010' && m.backfill), '太旧的也记下');
    assert.equal(h.wakeScheduler.stateOf(GROUP).state, 'idle', '太旧的不唤醒');

    // 旧「非二代模式不补」随模式概念删除（单管道之后没有 chat / reserved 分支）；
    // 补收只对对话环境有意义，现在的开关是社交层整体关闭 ——
    // cfg.socialV2.enabled === false，见 src/bridge.js:5515。
    hist.group[456].push(groupMsg(5020, 3, [atSelf, text(' 现在呢')]));
    const socialEnabled = h.cfg.socialV2?.enabled;
    h.cfg.socialV2 = { ...h.cfg.socialV2, enabled: false };
    const skipped = await h.runBackfill({ since: Date.now() - 10 * 60_000, gapMs: 10 * 60_000 });
    h.cfg.socialV2 = { ...h.cfg.socialV2, enabled: socialEnabled };
    assert.equal(skipped.skipped, 'no-conversation');
    assert.ok(!st.unread.some((m) => m.messageId === '5020'), '社交层关闭时不补');
  } finally { await h.close(); }
});

test('③ 断档触发：桥接启动后第一个事件包发现断档并自动补收', async () => {
  const hist = { group: { 456: [groupMsg(7001, 5, [atSelf, text(' 有人吗')])] } };
  const h = await bridgeHarness({
    botRequest: historyBot(hist),
    config: { platforms: { users: { qq: { options: { backfill: { settleMs: 0 } } } } } },
    files: { 'state/upstream-seen.json': { lastPacketAt: Date.now() - 9 * 60_000 } },
  });
  try {
    h.setMode('reserved2');
    await h.ensureSession(GROUP);
    h.getSocialV2State(GROUP).bootstrapSent = true;
    h.noteUpstreamPacket('meta_event/heartbeat');
    for (let i = 0; i < 100 && !h.getSocialV2State(GROUP).unread.some((m) => m.messageId === '7001'); i += 1) await settle();
    assert.ok(h.getSocialV2State(GROUP).unread.some((m) => m.messageId === '7001' && m.backfill), '自动补收了');
    const n = h.getSocialV2State(GROUP).unread.length;
    h.noteUpstreamPacket('meta_event/heartbeat');
    await settle(80);
    assert.equal(h.getSocialV2State(GROUP).unread.length, n, '紧接着的心跳不再触发');
  } finally { await h.close(); }

  const off = await bridgeHarness({
    botRequest: historyBot(hist),
    config: { platforms: { users: { qq: { options: { backfill: { enabled: false, settleMs: 0 } } } } } },
    files: { 'state/upstream-seen.json': { lastPacketAt: Date.now() - 9 * 60_000 } },
  });
  try {
    off.setMode('reserved2');
    await off.ensureSession(GROUP);
    off.noteUpstreamPacket('meta_event/heartbeat');
    await settle(80);
    assert.ok(!off.getSocialV2State(GROUP).unread.some((m) => m.messageId === '7001'), '关掉后不补');
  } finally { await off.close(); }
});

test('单条私聊未补齐时，定时重试只查失败对象，不重新拉群历史', async () => {
  let groups=0, privates=0;
  const h = await bridgeHarness({botRequest(action) {
    if (action==='get_group_msg_history') groups++;
    if (action==='get_friend_msg_history' && ++privates===1) throw new Error('映射暂不可用');
    return {status:'ok',retcode:0,data:{messages:[]}};
  }});
  try {
    h.setMode('reserved2');
    await h.ensureSession(GROUP);
    const first = await h.runBackfill(disconnected());
    assert.equal(first.failed.length,1);
    assert.equal(groups,1);
    const before=privates;
    const retry=await h.runBackfill({...disconnected(),retryOnly:true});
    assert.equal(retry.failed.length,0);
    assert.equal(groups,1);
    assert.equal(privates,before+1);
  } finally { await h.close(); }
});

test('④ 拉历史失败（Mac 半睡半醒、NapCat 还没起来）：不说「没有错过」，记下没补上的时间，重试时从更早的时间补', async () => {
  // 实测：DarkWake 时连接刚通，接口平台报「实例 napcat-main 不可用」，三个会话全失败，日志却写成「没有错过的消息」，
  // 下一次断档只从新的时间点往后补，中间那段就漏了。
  let down = true;
  const hist = { group: { 456: [groupMsg(8001, 30, [atSelf, text(' 早先 @ 你的')]), groupMsg(8002, 3, [text('后来的')])] } };
  const ok = historyBot(hist);
  const h = await bridgeHarness({ botRequest: (action, params) => { if (down && /msg_history/.test(action)) throw new Error('接口平台：实例 napcat-main 不可用（connect_failed）'); return ok(action, params); } });
  try {
    h.setMode('reserved2');
    await h.ensureSession(GROUP);
    h.getSocialV2State(GROUP).bootstrapSent = true;
    const first = await h.runBackfill({ since: Date.now() - 35 * 60_000, gapMs: 35 * 60_000 });
    assert.ok(first.failed.includes(GROUP), '这个群没拉到');
    assert.equal(first.retryInMs, 60_000, '一分钟后重试');
    assert.ok(h.backfillUnfinished.has(GROUP), '记下了没补上的时间');
    assert.equal(first.summary.length, 0, '什么都没补到，但记成失败而不是「没有错过」');

    // 恢复之后又来一次断档，起点比上次晚：没补上的群仍从更早的时间开始补
    down = false;
    const second = await h.runBackfill({ since: Date.now() - 5 * 60_000, gapMs: 5 * 60_000 });
    assert.equal(second.failed.length, 0);
    const ids = h.getSocialV2State(GROUP).unread.map((m) => m.messageId);
    assert.ok(ids.includes('8001'), '早先那段也补回来了');
    assert.ok(ids.includes('8002'));
    assert.ok(!h.backfillUnfinished.has(GROUP), '补上了就清掉');
    assert.equal(second.retryInMs, 0, '都拉到了不再重试');
  } finally { await h.close(); }
});
