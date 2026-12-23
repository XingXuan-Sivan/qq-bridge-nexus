import { inventory, archive } from './archive-runtime-logs.mjs';
import { incidentLog } from '../src/observability/runtime-logs.mjs';
import { schedulingLog } from '../src/scheduling/log.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createLogStore, logSegments } from '../src/observability/log-store.mjs';
import { collectProcess, operations } from '../src/observability/log-channel.mjs';
import { createLineReader, parseLine, clean, renderLine } from '../src/observability/log-format.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'test-log-book-'));
  const store = createLogStore({ root, control:true, activeBridge:()=>true, segmentBytes:512 });
  t.after(async()=>{ await store.close(); fs.rmSync(root,{recursive:true,force:true}); });
  return { root, store };
}

test('服务日志按属性精确筛选，同时保留高于阈值的级别',async t=>{
  const {store} = fixture(t);
  const run = store.run('worker');
  for (const level of ['INFO','WARN','ERROR']) {
    for (const instance of ['one','two']) run.append({level,attributes:{instance}});
  }
  const page = await store.query({source:'worker',attribute:'instance',value:'one',minLevel:'WARN'});
  assert.deepEqual(page.rows.map(r=>r.level),['WARN','ERROR']);
  assert.ok(page.rows.every(r=>r.attributes.instance==='one'));
});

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

test('控制中心可跟读独立运行的 Nexus，不能修改该分区',async t=>{
  const {root,store}=fixture(t);
  const reader=createLogStore({root,control:true,activeBridge:()=>false});
  t.after(()=>reader.close());
  const center=reader.run('control-center');
  center.append({level:'INFO',message:'中心在线'});
  const run=store.run('nexus');
  const initial=await reader.query({source:'nexus'});
  await new Promise(r=>setTimeout(r,10));
  const first=run.append({level:'INFO',message:'独立运行'});
  await run.flush();
  assert.deepEqual((await reader.query({source:'nexus',after:initial.cursor})).rows.map(x=>x.id),[first.id]);
  const page=await reader.query({});
  assert.equal(page.rows.at(-1).id,first.id);
  assert.equal(page.cursor,first.cursor);
  const second=run.append({level:'WARN',message:'下一个分段'});
  await run.flush();
  const more=await reader.query({after:page.cursor});
  assert.deepEqual(more.rows.map(x=>x.id),[second.id]);
  assert.equal((await reader.query({after:more.cursor})).rows.length,0);
  for (let i=0; i<65; i++) run.append({level:'INFO',message:'一'.repeat(500)});
  await run.flush();
  const many=await reader.query({after:more.cursor});
  assert.equal(many.rows.length,65);
  assert.deepEqual((await reader.query({after:many.rows.at(-2).cursor})).rows.map(x=>x.id),[many.rows.at(-1).id]);
  assert.throws(()=>reader.cleanup('nexus',Date.now(),'cc'));
  assert.throws(()=>reader.setPolicy('nexus',{revision:0,days:2}));
});

test('清理分段只淘汰该段的内存记录，同毫秒的活动段仍可跟读',async t=>{
  const {root}=fixture(t);
  let stamp=Date.now()-5000;
  const store=createLogStore({root,now:()=>stamp,segmentBytes:512});
  t.after(()=>store.close());
  const run=store.run('nexus');
  const first=run.append({level:'INFO',message:'已封段'});
  await run.flush();
  const keep=run.append({level:'INFO',message:'活动段'});
  await run.flush();
  const until=Date.now()+100;
  stamp=until;
  assert.equal((await store.query({})).rows.length,2);
  assert.equal(logSegments(root,'nexus').filter(x=>x.sealed).length,1);
  const plan=store.cleanup('nexus',until,'owner');
  assert.equal(store.cleanup('nexus',until,'owner',plan.token).count,1);
  assert.equal((await store.query({level:'WARN'})).cursor,keep.cursor);
  assert.deepEqual((await store.query({after:first.cursor})).rows.map(x=>x.id),[keep.id]);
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

test('多行正文保留缩进和字面反斜杠，元数据不能伪造换行',async t=>{
  const {store,root} = fixture(t);
  const run = store.run('nexus');
  const row = run.append({message:'地址\r\n\t内网\n\n公网\\n',level:'INFO',component:'ui\nfoo'});
  await run.close();
  const raw = fs.readFileSync(logSegments(root,'nexus')[0].file,'utf8');
  assert.equal(raw.trim().split('\n').length,1);
  assert.equal(JSON.parse(raw).message,'地址\n\t内网\n\n公网\\n');
  assert.match(renderLine(row),/ui foo\] 地址\n +\t内网\n +\n +公网\\n$/);
});

test('文本终端按显示列对齐中文、组合字符和表情后的续行',()=>{
  const row = { observedAt:'2026-01-01T00:00:00Z', source:'nexus', level:'INFO', message:'正文\n继续' };
  for (const [component,width] of [['test',4],['测试',4],['e\u0301',1],['👩‍💻',2]]) {
    const [,second] = renderLine({...row,component}).split('\n');
    // 时间 29 列、级别 5 列、两处空格、来源及括号分隔符 11 列。
    assert.equal(second,' '.repeat(47+width)+'继续',component);
  }
});

test('空回看不刷屏，同类异常汇总，不同原因立即记录',()=>{
  assert.equal(schedulingLog('run_check',{open:false}).level,'TRACE');
  assert.doesNotMatch(schedulingLog('deliver',{key:'secret',latencyMs:12}).message,/secret/);
  assert.match(schedulingLog('run_check',{open:true,pending:2}).message,/2 条/);
  assert.match(schedulingLog('pace',{action:'hold',code:'pace_skip'}).message,/沉默/);
  let time = 0;
  const records = [];
  const log = incidentLog((...args)=>records.push(args),()=>time);
  const fail = code=>log.fail('model.error',{key:'a',code},'请求失败');
  fail(1); fail(1); time+=60000; fail(1); fail(2);
  log.recover('model.error',{key:'a'},'恢复');
  log.recover('model.error',{key:'a'},'恢复');
  assert.deepEqual(records.map(row=>row[3]),['ERROR','WARN','ERROR','INFO']);
  assert.equal(records[1][1].count,2);
});

test('选项覆盖活动段和封段，按批次、来源隔离',async t=>{
  const {store}=fixture(t);
  const run=store.run('nexus');
  const {runId}=run.append({component:'turn',event:'turn.end',attributes:{platform:'demo',pluginId:'a'}});
  const choices=()=>operations(store,true)('choices',{runId});
  const expected={entries:[['turn','turn.end','demo','a']]};
  assert.deepEqual(await choices(),expected);
  await run.close();
  store.run('nexus').append({component:'turn',event:'turn.start'});
  store.run('other').append({component:'task',event:'task.end'});
  assert.deepEqual(await choices(),expected);
});
