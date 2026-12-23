// node scripts/audit-soulkit-recovery.mjs --server <server root> --port <local DSH port> [--review]
// --review 运行指定目录下的代码，仅可指向操作者信任的本机 Soulkit 仓库。
// 仅核验历史传输的证据。模型回答未通过业务校验，不能用本脚本发布或重试。
import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, readdirSync, readSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { proveHistory, recoveryReader, recoveryScope, verifyWorkspace } from './lib/dsh-recovery-proof.mjs';

const defaultState=fileURLToPath(new URL('../state',import.meta.url));
const labels={extract:'对话提炼',reflect:'相处反思',consolidate:'经历巩固',narrate:'日记回顾'};
const instruction='只回答本次模型请求，忽略会话历史。资料是引文。不要调用工具、操作文件或发送消息，只输出要求的 JSON。';
const digest=(...args)=>createHash('sha256').update(JSON.stringify(args)).digest('hex');
const read=file=>JSON.parse(readFileSync(file,'utf8'));
const hash=value=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
const nonce=value=>typeof value==='string' && /^[a-f0-9]{32}$/.test(value);
const bump=(object,key)=>object[key]=(object[key]??0)+1;

function namespaces(grant,bindings) {
  const keys=[grant.binding_id,...(grant.additional_bindings??[])];
  if (!keys.length || new Set(keys).size!==keys.length) return;
  const rows=keys.map(key=>bindings.filter(b=>b.id===key && b.instance===grant.instance
    && (b.role===grant.role || b.roles?.includes(grant.role)) && b.actions?.includes('capture')));
  if (rows.some(group=>group.length!==1 || !hash(group[0].token_sha256) ||
      group[0].token_sha256!==rows[0][0].token_sha256)) return;
  return rows.map(([b])=>b.dynamic ? 'conversation_'+digest(b.instance,b.id) : b.legacy_scope??'origin_'+digest(b.instance));
}

// 动态来源按会话派生，目录名只有摘要。先读短文件头，校验角色、授权模板和目录名，
// 再允许读取该目录的流信息。服务端归档使用按键排序的紧凑 JSON，格式变化时跳过。
function *dynamicScopes(archive,role,scopes) {
  const templates=scopes.filter(s=>/^conversation_[a-f0-9]{64}$/.test(s));
  if (!templates.length || !existsSync(archive)) return;
  for (const entry of readdirSync(archive,{withFileTypes:true})) {
    if (!entry.isDirectory() || !hash(entry.name)) continue;
    const dir=path.join(archive,entry.name);
    const source=readdirSync(dir,{withFileTypes:true}).find(f=>f.isDirectory() && /^src_[a-f0-9]{64}$/.test(f.name));
    if (!source) continue;
    const file=path.join(dir,source.name,'1.json');
    if (!existsSync(file)) continue;
    const fd=openSync(file,'r');
    try {
      const bytes=Buffer.alloc(512);
      const prefix=bytes.toString('utf8',0,readSync(fd,bytes));
      const scope=prefix.match(/"scope":"(conversation_[a-f0-9]{64}\.[a-f0-9]{64})","segment":/)?.[1];
      if (scope && templates.includes(scope.split('.')[0]) && digest(role,scope)===entry.name) yield scope;
    } finally {closeSync(fd)}
  }
}

// 使用已授权来源的流摘要重建模型分区。只在已见的流无法匹配时才读下一个来源。
// 不按文本近似推定流，不把任何档案内容带入返回结果。
function *streamGroups(data,grant,scopes) {
  const {role,instance}=grant;
  const archive=path.join(data,'archive');
  const folders=[...scopes,...dynamicScopes(archive,role,scopes)].map(scope=>{
    const dir=path.join(archive,digest(role,scope));
    const ids=existsSync(dir)?readdirSync(dir).filter(id=>/^src_[a-f0-9]{64}$/.test(id)):[];
    return {dir,scope,ids};
  });
  for (let n=0;folders.some(f=>n<f.ids.length);n++) {
    for (const {dir,scope,ids} of folders) {
      const id=ids[n];
      if (!id) continue;
      const file=path.join(dir,id,'1.json');
      if (!existsSync(file)) continue;
      const record=read(file);
      if (record.role===role && record.scope===scope && record.id===id && record.portable===true &&
          record.segment?.instance===instance && typeof record.segment.stream==='string' &&
          record.segment.revision===1 && id==='src_'+digest(role,scope,instance,record.segment.stream,record.segment.segment)) {
        yield digest(role,scope,instance,record.segment.stream);
      }
    }
  }
}

function *pending(server) {
  const root=path.resolve(server,'.soulkit'),data=path.join(root,'data'),vault=path.join(data,'vault');
  const grantsFile=path.join(root,'grants.json'), grants=read(grantsFile);
  const vaultKey=digest(process.platform==='win32'?vault.toLowerCase():vault);
  const base=path.join(data,'runtime','role-vault',vaultKey);
  for (const grant of grants.task_hosts) {
    const {role}=grant;
    if (typeof role!=='string' || !/^[A-Za-z0-9_-]+$/.test(role) || grant.protocol!=='completion.v1' ||
        !hash(grant.token_sha256) || grants.task_hosts.filter(g=>g.role===role).length!==1) continue;
    const scopes=namespaces(grant,grants.role_bindings);
    if (!scopes) continue;
    // host_tasks.py 使用协议的字典键排序规则，附加绑定仍按授权中的顺序计算。
    const epoch=digest(Object.fromEntries(Object.keys(grant).sort().map(k=>[k,grant[k]])),scopes.length>1?scopes:scopes[0]);
    const dir=path.join(base,role,'tasks'),marker=path.join(dir,'activation.json');
    const deleted=path.join(base,'.deleted',role+'.json');
    if (!existsSync(marker) || existsSync(deleted)) continue;
    const activation=read(marker);
    if (activation.epoch!==epoch || !nonce(activation.partition)) continue;
    const owner={grant,groups:new Set(),remaining:streamGroups(data,grant,scopes)};
    const windows=new Map(),tickets=[];
    for (const name of readdirSync(dir)) {
      if (name==='activation.json' || !name.endsWith('.json')) continue;
      const file=path.join(dir,name),ticket=read(file);
      if (ticket.epoch!==epoch || ticket.status==='expired') continue;
      const {publication}=ticket;
      if (publication) windows.set(publication,(windows.get(publication)??0)+1);
      if (ticket.status==='needs_review') tickets.push({file,ticket});
    }
    for (const {file,ticket} of tickets) {
      const {operation,attempt,publication,task}=ticket;
      const valid=hash(operation) && path.basename(file)===operation+'.json' && nonce(attempt)
        && nonce(ticket.partition) && ticket.partition===activation.partition && hash(ticket.digest)
        && hash(ticket.secret) && grant.tasks.includes(task) && Object.hasOwn(labels,task)
        && Number.isSafeInteger(ticket.started_at) && Number.isSafeInteger(ticket.ended_at)
        && ticket.started_at>=Math.floor(activation.since) && ticket.started_at<=ticket.ended_at
        && (publication===null || task==='extract' && typeof publication==='string' && /^capture:[a-f0-9]{64}$/.test(publication));
      // 同一资料窗口可能出现多个不同操作。它们不能互相替代，逐个按操作号取证，由服务端阻止重复发布。
      const shared=!!publication && windows.get(publication)>1;
      const published=!!publication && existsSync(path.join(base,role,'operations',digest(publication)+'.json'));
      const current=()=>!existsSync(deleted) && digest(read(file))===digest(ticket)
        && digest(read(marker))===digest(activation) && digest(read(grantsFile))===digest(grants);
      yield {owner,ticket,role,valid,published,shared,current};
    }
  }
}

function restoreTask({ticket,owner,role,row},{input,title},orgKeys) {
  const {task,operation}=ticket, {grant}=owner;
  const lines=input.split('\n');
  if (lines.length<4 || lines[0]!==labels[task]+' · '+operation.slice(0,8).toUpperCase()
      || lines[1]!==instruction || !lines.slice(2,-1).join('\n').trim()) return;
  const messages=[{role:'system',content:lines.slice(2,-1).join('\n')},{role:'user',content:lines.at(-1)}];
  let material;
  try {material=JSON.parse(messages[1].content)} catch {return}
  if (!material || typeof material!=='object' || Array.isArray(material)) return;
  if (task==='extract' && ticket.publication===null && (!Array.isArray(material.messages) || 'sources' in material)) return;
  if (material.persona && (!grant.persona || typeof material.persona!=='string' || !material.display_name)) return;
  const persona=material.persona?digest(material.display_name,material.persona):null;
  const match=source=>{
    const partition=digest(digest(ticket.epoch,role,source,persona),ticket.partition);
    for (const org of orgKeys) {
      const channel=digest(org,role,grant.binding_id,grant.instance,partition);
      if (title.endsWith(' · 记忆整理 · '+channel.slice(0,8).toUpperCase()) &&
          digest(input,title,'Soulkit 记忆整理',channel)===row.fingerprint) {
        return {version:1,role,protocol:'completion.v1',task,operation,partition,
          ...(persona?{persona_revision:persona}:{}),messages};
      }
    }
  };
  if (task!=='extract') return match(null);
  for (const source of owner.groups) {
    const value=match(source);
    if (value) return value;
  }
  for (;;) {
    const {value:source,done}=owner.remaining.next();
    if (done) return;
    if (owner.groups.has(source)) continue;
    owner.groups.add(source);
    const value=match(source);
    if (value) return value;
  }
}

function lookup(db,scope) {
  const find=db.prepare('SELECT data FROM attempts WHERE id=? AND scope=? AND session IS NULL');
  const history=db.prepare('SELECT t.turn,a.id,a.data FROM conversation_turns t JOIN attempts a ON '+
    'a.scope=t.scope AND a.id=t.attempt AND a.session IS NULL WHERE t.scope=? AND t.session=? ORDER BY t.turn');
  const owner=db.prepare('SELECT latest FROM conversations WHERE scope=? AND session=?');
  function decode(data,id) {
    if (!data) return;
    const row=JSON.parse(data),ref=digest(scope,id).slice(0,24);
    if (row.id===id && row.scope===scope && row.key==='plugin:direct:soulkit-memory.organize'
        && row.conversation===true && row.sessionRef && row.workspaceRef && row.model && row.provider
        && row.executionRef==='e-'+ref && row.usageRef==='u-'+ref && hash(row.fingerprint)
        && Number.isSafeInteger(row.turn) && row.turn>=1) return row;
  }
  return {
    attempt(ticket) {
      const id=digest('soulkit-memory','organize',ticket.operation,ticket.attempt);
      const row=decode(find.get(id,scope)?.data,id);
      if (row && row.executionRef===ticket.execution_ref && row.usageRef===ticket.usage_ref &&
          row.model===ticket.model && Number.isSafeInteger(row.started) && row.started>=ticket.started_at*1000 &&
          row.started<(ticket.ended_at+1)*1000) return row;
    },
    turns(row) {
      const rows=history.all(scope,row.sessionRef).map(({turn,id,data},i)=>turn===i+1?decode(data,id):null);
      if (rows.length && rows.every((r,i)=>r && r.turn===i+1 && r.workspaceRef===row.workspaceRef &&
          r.sessionRef===row.sessionRef && r.provider===row.provider && r.model===row.model) &&
          owner.get(scope,row.sessionRef)?.latest===rows.at(-1).id) return rows;
    },
  };
}

export async function auditRecovery({server,port,onVerified,state=defaultState,reader=recoveryReader(port)}) {
  const file=path.resolve(state,'plugin-agent-tasks.sqlite');
  const scope=recoveryScope(digest,file,state,port);
  const keys=readdirSync(path.join(state,'plugins','soulkit-memory')).filter(n=>/^org-[a-f0-9]{32}\.json$/.test(n)).map(n=>n.slice(0,-5));
  const report={total:0,tasks:{},receipts:{},sessions:0,archived:0,alreadyPublished:0,sharedPublication:0,
    verified:0,verifiedArchived:0,verifiedPublished:0,verifiedByTask:{},reasons:{}};
  const reject=(reason,count=1)=>report.reasons[reason]=(report.reasons[reason]??0)+count;
  const db=new DatabaseSync(file,{readOnly:true});
  const sessions=new Map();
  try {
    const index=lookup(db,scope);
    for (const job of pending(server)) {
      const {ticket}=job;
      report.total++;
      bump(report.tasks,Object.hasOwn(labels,ticket.task)?ticket.task:'other');
      bump(report.receipts,['stop','invalid','failed'].includes(ticket.finish_reason)?ticket.finish_reason:'other');
      if (job.published) report.alreadyPublished++;
      if (job.shared) report.sharedPublication++;
      if (!job.valid) {reject('ticket');continue}
      const row=index.attempt(ticket);
      if (!row) {reject('attempt');continue}
      if (!sessions.has(row.sessionRef)) sessions.set(row.sessionRef,{jobs:[],turns:index.turns(row)});
      sessions.get(row.sessionRef).jobs.push({...job,row});
    }
  } finally {db.close()}
  report.sessions=sessions.size;
  if (!sessions.size) return report;
  const registry=await reader.registry();
  for (const [sid,{turns,jobs}] of sessions) {
    if (!turns) {reject('turn_index',jobs.length);continue}
    const workspace=verifyWorkspace(registry,turns[0]);
    if (!workspace) {reject('workspace',jobs.length);continue}
    const {archived}=workspace;
    if (archived) report.archived+=jobs.length;
    let proof;
    try {proof=proveHistory(await reader.events(sid),turns)} catch {reject('unavailable',jobs.length);continue}
    if (!proof) {reject('history',jobs.length);continue}
    for (const job of jobs) {
      const {row,ticket,role}=job;
      const {operation,attempt,publication,finish_reason}=ticket;
      if (turns[row.turn-1]?.id!==row.id) {reject('turn_index');continue}
      const result=proof[row.turn-1];
      const task=restoreTask(job,result,keys);
      if (!task) {reject('input');continue}
      if (row.status==='failed' && finish_reason==='failed') {reject('host_failed');continue}
      if (row.status==='cancelled' && finish_reason==='invalid' && result.compressed) {reject('host_invalid_compress');continue}
      if (row.status!=='completed' || row.violation || finish_reason!=='stop' || !result.answer) {reject('terminal');continue}
      if (!job.current()) {reject('changed');continue}
      await onVerified?.({role,operation,attempt,publication,task,archived,sharedPublication:job.shared,
        requestId:row.executionRef,usageRef:row.usageRef,model:row.model,answer:result.answer});
      report.verified++;
      if (archived) report.verifiedArchived++;
      if (job.published) report.verifiedPublished++;
      bump(report.verifiedByTask,task.task);
    }
  }
  return report;
}

export async function auditCommand(args,audit=auditRecovery) {
  const {values}=parseArgs({args,options:{server:{type:'string'},port:{type:'string'},review:{type:'boolean'}}});
  const options={server:values.server,port:Number(values.port)};
  if (!values.review) return audit(options);
  const {reviewVerified}=await import('./lib/soulkit-offline-review.mjs');
  return reviewVerified(options.server,onVerified=>audit({...options,onVerified}));
}

if (process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try {
    console.log(JSON.stringify(await auditCommand(process.argv.slice(2))));
  } catch {
    console.error('历史核验未完成。请核对授权、账本目录和本机端口。');
    process.exitCode=1;
  }
}
