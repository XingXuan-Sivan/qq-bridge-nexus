import { inventory, archive } from './archive-runtime-logs.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createLogStore, logSegments } from '../src/observability/log-store.mjs';
import { collectProcess, operations } from '../src/observability/log-channel.mjs';
import { createLineReader, parseLine, clean } from '../src/observability/log-format.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'test-log-book-'));
  const store = createLogStore({ root, control:true, activeBridge:()=>true, segmentBytes:512 });
  t.after(async()=>{ await store.close(); fs.rmSync(root,{recursive:true,force:true}); });
  return { root, store };
}

test('跨块中文、彩色输出、进度、双流和最后半行', async t => {
  const { store } = fixture(t);
  const proc = spawn(process.execPath, ['-e', `
    const b=Buffer.from('中文\\n');process.stdout.write(b.subarray(0,1));
    setTimeout(()=>{ process.stdout.write(b.subarray(1));process.stderr.write('进度 1%\\r进度 50%\\r进度 100%\\n末行'); },20);
  `], {windowsHide:true});
  await collectProcess(proc,store,'worker').closed;
  const rows = (await store.query({source:'worker'})).rows;
  assert.ok(rows.some(r=>r.raw === '中文'));
  assert.ok(rows.some(r=>r.raw === '末行' && r.channel==='stderr' && r.level==='UNKNOWN'));
  assert.ok(rows.some(r=>r.raw === '进度 100%'));
  assert.equal(clean('\x1b[31mBearer abc123\x1b[0m'),'Bearer ***');
  assert.equal(parseLine('{"level":"info","msg":"ready"}').level,'INFO');
  const chunks = [];
  const reader = createLineReader(x=>chunks.push(x));
  for (const byte of Buffer.from('星星\r\n尾行')) reader.feed(Buffer.from([byte]));
  reader.end();
  assert.deepEqual(chunks,['星星','尾行']);
});

test('分段、跨重启历史、过滤游标和清理权限', async t => {
  const { root,store } = fixture(t);
  const run = store.run('nexus'), service = store.run('other');
  for(let i=0;i<5;i++) {
    run.append({level:'INFO',event:'step',message:'token=abc123',attributes:{args:'secret',count:i}});
    await run.flush();
  }
  service.append({level:'INFO',message:'hello'});
  await service.close();
  await run.close();
  const reader = createLogStore({root});
  t.after(()=>reader.close());
  const page = await reader.query({limit:2});
  assert.deepEqual(page.rows.map(x=>x.seq),[4,5]);
  const prev = await reader.query({before:page.before,limit:2});
  assert.deepEqual(prev.rows.map(x=>x.seq),[2,3]);
  assert.equal(JSON.stringify(page).includes('abc123'),false);
  assert.equal(page.rows[0].attributes.args,undefined);
  assert.equal((await operations(store,true)('query',{source:'other'})).rows.length,5);
  assert.throws(()=>store.cleanup('../audit',Date.now(),'test'));
  assert.ok(logSegments(root,'nexus').length>1);
  const until = Date.now()+1;
  await new Promise(r=>setTimeout(r,10));
  const action = store.cleanup('nexus',until,'admin');
  assert.throws(()=>store.cleanup('nexus',until,'other',action.token));
  assert.equal(store.cleanup('nexus',until,'admin',action.token).count,action.count);
  assert.throws(()=>store.cleanup('nexus',until,'admin',action.token));
  assert.ok(logSegments(root,'other').length);
});

test('强制退出后保留半行、补建索引并提示缺口，仍在运行的段受保护', async t=>{
  const {root,store} = fixture(t);
  const proc = spawn(process.execPath,['-e',''],{windowsHide:true});
  await new Promise(resolve=>proc.once('close',resolve));
  const run = store.run('nexus');
  run.append({level:'INFO',message:'保留的记录'});
  await run.flush();
  const item = logSegments(root,'nexus')[0];
  const next = createLogStore({root});
  t.after(()=>next.close());
  next.run('nexus');
  assert.equal(logSegments(root,'nexus')[0].sealed,false);
  await run.close();
  fs.unlinkSync(item.meta);
  fs.writeFileSync(path.join(path.dirname(item.file),'writer.pid'),String(proc.pid));
  fs.appendFileSync(item.file,'{"partial":');
  const recovered = createLogStore({root});
  t.after(()=>recovered.close());
  recovered.run('nexus');
  assert.equal(logSegments(root,'nexus')[0].sealed,true);
  const page = await recovered.query();
  assert.equal(page.gap,true);
  assert.equal(page.rows[0].message,'保留的记录');
  assert.ok(fs.readFileSync(item.file,'utf8').endsWith('{"partial":'));
});

test('稀疏筛选跨实时游标不丢失，按组件与回合过滤，过期策略不能覆盖新值',async t=>{
  const {store}=fixture(t);
  const run=store.run('nexus');
  const first=run.append({level:'WARN',event:'checkpoint'});
  const q={source:'nexus',after:first.cursor,plugin:'example',turnId:'abc'};
  for(let i=0;i<5;i++) run.append({level:'INFO',attributes:{turnId:'abc',pluginId:'example',platform:'p'}});
  const one=await store.query({...q,limit:2});
  const two=await store.query({...q,after:one.cursor});
  assert.deepEqual([...one.rows,...two.rows].map(x=>x.seq),[2,3,4,5,6]);
  assert.equal((await store.query({...q,platform:'other'})).rows.length,0);
  store.setPolicy('nexus',{revision:0,days:10});
  assert.throws(()=>store.setPolicy('nexus',{revision:0,days:30}),/刷新/);
});

test('离线归档只认明确清单，原件不变，不复制私密工具参数和新分区',async t=>{
  const {root}=fixture(t);
  fs.mkdirSync(path.join(root,'logs','audit'),{recursive:true});
  const source='{"tool":"read","args":"凭据","key":"private"}\n{"partial":';
  fs.writeFileSync(path.join(root,'tool-calls.jsonl'),source);
  fs.writeFileSync(path.join(root,'logs','custom.log'),'unknown');
  fs.writeFileSync(path.join(root,'logs','audit','audit.jsonl'),'audit');
  const plan=inventory(root);
  assert.equal(plan.files.length,1);
  assert.deepEqual(plan.skipped,['logs/custom.log']);
  await assert.rejects(archive(root,'wrong'));
  const result=await archive(root,plan.fingerprint);
  assert.equal(result.files[0].invalid,1);
  assert.equal(result.files[0].lines,2);
  const output=fs.readFileSync(path.join(root,'logs','archive',plan.fingerprint,result.files[0].output),'utf8');
  assert.doesNotMatch(output,/凭据|private/);
  assert.equal(fs.readFileSync(path.join(root,'tool-calls.jsonl'),'utf8'),source);
  await assert.rejects(archive(root,plan.fingerprint));
});
