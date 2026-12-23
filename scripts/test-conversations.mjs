import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createConversations } from '../src/observability/conversations.mjs';
import { createHostApi } from '../src/plugins/host-api.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-test-'));
let at = 1800000000000;
const createStore = () => createConversations(dir, { now:()=>at, warn:()=>assert.fail('存储失败'), redact:s=>s.replaceAll('secret','***') });
let store = createStore();
const key = 'fixture:room:1';
function emit(messageId, status, sessionKey=key, source='live') {
  store.record({sessionKey, role:{ref:'a',name:'示例',enabled:true,revision:'r',content:'hidden'},
    media:[{kind:'image',mediaId:'m_01',ref:'hidden'}], address:{platform:'fixture',conversation:{type:'room'}},
    type:status ? 'message.delivery' : 'message.received',
    data:{ messageId, status, source, segments:[{type:'text',data:{text:'你好secret'}},{type:'image',data:{url:'hidden'}}] }});
}
try {
  emit('1'); emit('1'); emit('2','failed'); emit('3','unknown'); emit('4','accepted');
  emit('5',null,key,'history'); emit('1',null,'fixture:room:2');
  assert.equal(store.list().length,2);
  const ctx = permissions => createHostApi({ id:'viewer', stateDir:dir, permissions, deps:{conversations:store,allowConversation:k=>k===key} });
  assert.equal(ctx([]).conversations,undefined);
  const access = ctx(['conversations:read']).conversations;
  assert.throws(()=>access.read('fixture:room:2'),/无权/);
  const updates = [];
  const cancel = access.subscribe(entry=>updates.push(entry));
  emit('4',null,key,'history');
  emit('6',null,'fixture:room:2');
  assert.equal(updates.length,0);
  assert.throws(()=>access.read(key,{before:3,after:1}),/游标/);
  const changes = access.read(key,{changes:true,after:0});
  assert.deepEqual(changes.messages.map(row=>row.data.status),[undefined,'failed','unknown','accepted',undefined]);
  assert.doesNotMatch(JSON.stringify(changes),/hidden|secret/);
  assert.equal(changes.messages[0].media[0].mediaId,'m_01');
  assert.equal(changes.messages[0].role.revision,'r');
  const page = access.read(key,{limit:2});
  assert.equal(page.messages[0].direction,'out');
  assert.equal(page.messages[0].text,'你好***[图片]');
  assert.equal(access.read(key,{before:page.before}).messages[0].ref,'1');
  assert.equal(access.read(key).messages.length,3);
  assert.equal(page.messages[1].data.source,'history');
  store.revoke(key,'1');
  emit('7');
  cancel();
  const delta=access.read(key,{after:changes.after,changes:true});
  assert.deepEqual(delta.messages,updates);
  assert.deepEqual(updates.map(r=>r.type),['message.revoked','message.received']);
  assert.equal(updates[0].text,'');
  assert.equal(access.read(key,{id:changes.messages[0].id}).messages.length,0);
  store.close();
  assert.throws(()=>store.read(key),/已关闭/);
  store = createStore();
  emit('1');
  assert.equal(store.read(key).messages.length,3);
  assert.equal(store.read('fixture:room:2').messages.length,2);
  at += 31 * 86400000;
  assert.deepEqual(store.list(),[]);
  console.log('PASS 对话记录、跨会话隔离、回执、撤回、权限、过期');
} finally {
  store.close();
  fs.rmSync(dir,{recursive:true,force:true,maxRetries:4});
}

const base=fs.mkdtempSync(path.join(os.tmpdir(),'migration-test-'));
try {
  const folder=path.join(base,'logs','conversations');
  fs.mkdirSync(folder,{recursive:true});
  const db=new DatabaseSync(path.join(folder,'messages.sqlite'));
  db.exec(`CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT, platform TEXT,kind TEXT,ref TEXT,at INTEGER,direction TEXT,authorId TEXT,author TEXT,text TEXT,UNIQUE(key,ref));
    CREATE INDEX expiry ON messages(at);
    CREATE INDEX conversation_page ON messages(key,id);
    INSERT INTO messages VALUES(20,'fixture:room:1','fixture','room','a',${at},'in','user','测试','内容');
    INSERT INTO messages VALUES(21,'fixture:room:1','fixture','room','b',${at},'in',NULL,NULL,NULL);`);
  db.close();
  store=createConversations(base,{now:()=>at,warn:assert.fail,redact:s=>s});
  const page=store.read(key);
  assert.equal(page.messages.length,1);
  assert.equal(page.messages[0].text,'内容');
  assert.equal(page.messages[0].id,20);
  assert.equal(page.messages[0].role,null);
  assert.equal(page.messages[0].address.conversation.id,'1');
  emit('b'); emit('c');
  assert.equal(store.read(key,{after:20}).messages.length,1);
  console.log('PASS 对话迁移保留序号、正文及撤回状态');
} finally {
  store.close();
  fs.rmSync(base,{recursive:true,force:true,maxRetries:4});
}
