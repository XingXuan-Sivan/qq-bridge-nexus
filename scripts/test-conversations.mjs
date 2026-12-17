import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createConversations } from '../src/observability/conversations.mjs';
import { createHostApi } from '../src/plugins/host-api.mjs';
import { matches } from '../src/observability/log-store.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-test-'));
let at = 1800000000000;
const createStore = () => createConversations(dir, { now:()=>at, warn:()=>assert.fail('存储失败'), redact:s=>s.replaceAll('secret','***') });
let store = createStore();
const key = 'fixture:room:1';
function emit(messageId, status, sessionKey=key, source='live') {
  store.record({sessionKey, address:{platform:'fixture',conversation:{type:'room'}},
    type:status ? 'message.delivery' : 'message.received',
    data:{ messageId, status, source, segments:[{type:'text',data:{text:'你好secret'}},{type:'image',data:{url:'hidden'}}] }});
}
try {
  emit('1'); emit('1'); emit('2','failed'); emit('3','unknown'); emit('4','accepted');
  emit('5',null,key,'history'); emit('1',null,'fixture:room:2');
  assert.equal(store.list().length,2);
  const ctx = permissions => createHostApi({ id:'viewer', stateDir:dir, permissions, deps:{conversations:store} });
  assert.equal(ctx([]).conversations,undefined);
  const access = ctx(['conversations:read']).conversations;
  assert.deepEqual(Object.keys(access),['read']);
  const page = access.read(key,{limit:1});
  assert.equal(page.messages[0].direction,'out');
  assert.equal(page.messages[0].text,'你好***[图片]');
  assert.equal(access.read(key,{before:page.before}).messages[0].ref,'1');
  assert.equal(access.read(key).messages.length,2);
  store.revoke(key,'1');
  store.close();
  assert.throws(()=>store.read(key),/已关闭/);
  store = createStore();
  emit('1');
  assert.equal(store.read(key).messages.length,1);
  assert.equal(store.read('fixture:room:2').messages.length,1);
  at += 31 * 86400000;
  assert.deepEqual(store.list(),[]);
  assert.equal(matches({event:'presence'},{}),false);
  assert.equal(matches({event:'presence'},{event:'presence'}),true);
  console.log('PASS 对话记录、跨会话隔离、回执、撤回、权限、过期及在场采样');
} finally {
  store.close();
  fs.rmSync(dir,{recursive:true,force:true,maxRetries:4});
}
