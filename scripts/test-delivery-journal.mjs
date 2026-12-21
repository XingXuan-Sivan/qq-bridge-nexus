import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { createOutbox } from '../src/outbox/index.mjs';
import { createDeliveryJournal } from '../src/outbox/journal.mjs';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-journal-'));
  const open = () => createDeliveryJournal(path.join(dir, 'delivery.sqlite'));
  t.after(() => fs.rmSync(dir, {recursive:true,force:true}));
  return open;
}
const key = 'demo@work:room:thread';
const binding = 'agent-a';
const plan = {kind:'say',items:['one','two']};
const request = {key,binding,plan,total:2};
test('重启续传仅恢复未开始步骤，已开始但无回执的步骤待核对', async t => {
  const open=fixture(t);
  let db=open();
  for(const handle of ['first','second','third']) db.accept({...request,handle});
  db.start('first',0);
  db.confirm('first',0,'a');
  db.start('second',0);
  db.close();
  db=open();
  try {
    assert.deepEqual(db.pending().map(r=>r.handle),['first','third']);
    assert.equal(db.lookup('second',key,binding).status,'unknown');
    assert.equal(db.lookup('first','demo@work:room:else',binding),null);
    assert.equal(db.lookup('first',key,'agent-b'),null);
    assert.throws(()=>db.retry('second',key,binding));
    const sent=[];
    const box=createOutbox({journal:db,deliver:async job=>{sent.push(job.step.value);return {messageId:'ok'}}});
    const row=db.pending()[0];
    await box.enqueue(key,plan.items.map(value=>({value})),{handle:row.handle,resume:row});
    assert.deepEqual(sent,['two']);
    assert.equal(db.lookup('first',key,binding).status,'delivered');
    assert.equal(db.lookup('first',key,binding).sent,2);
    assert.throws(()=>db.retry('first',key,binding));
  }finally{db.close()}
});
test('分条失败允许显式续传，不能重复重试或跨会话取回正文',async t=>{
  const db=fixture(t)();
  try {
    const calls=[];
    const box=createOutbox({journal:db,deliver:async ({step})=>{
      calls.push(step.value);
      if(calls.length===2) throw Object.assign(new Error('refused'),{code:'outbound_failed'});
      return {messageId:'sent'};
    }});
    const steps=plan.items.map(value=>({value}));
    const {handle}=box.say(key,{steps},{delivery:{binding,plan}});
    assert.equal(db.lookup(handle,key,binding).status,'queued');
    await box.flush();
    const receipt=db.lookup(handle,key,binding);
    assert.equal(receipt.status,'failed');
    assert.equal(receipt.sent,1);
    assert.equal(receipt.plan,undefined);
    assert.throws(()=>db.retry(handle,key,'other'));
    const resume=db.retry(handle,key,binding);
    assert.throws(()=>db.retry(handle,key,binding));
    await box.enqueue(key,steps,{handle,resume});
    assert.deepEqual(calls,['one','two','two']);
  }finally{db.close()}
});
test('超时保持未知，撤权保持取消，均禁止重放',async t=>{
  const db=fixture(t)();
  try {
    const box=createOutbox({journal:db,deliver:async()=>{throw Object.assign(new Error('timeout'),{code:'ETIMEDOUT'})}});
    for(const status of ['unknown','cancelled']){
      const guard=()=>{if(status==='cancelled')throw new Error('revoked')};
      const {handle}=box.say(key,{messages:'hello'},{guard,delivery:{binding,plan}});
      await box.flush();
      assert.equal(db.lookup(handle,key,binding).status,status);
      assert.throws(()=>db.retry(handle,key,binding));
    }
  }finally{db.close()}
});
