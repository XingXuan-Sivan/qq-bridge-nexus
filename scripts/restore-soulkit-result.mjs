// 仅限受信任的本机 Soulkit 仓库和指定的一笔离线提炼。线上实例持锁时服务端拒绝执行。
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { auditRecovery } from './audit-soulkit-recovery.mjs';
import { localPaths } from './lib/soulkit-offline-review.mjs';

export async function restoreCommand(args,audit=auditRecovery) {
  const {values}=parseArgs({args,options:{server:{type:'string'},port:{type:'string'},operation:{type:'string'}}});
  const {server,operation}=values;
  if (!/^[a-f0-9]{64}$/.test(operation)) throw Error('operation_required');
  const {script,storage}=localPaths(server);
  let selected;
  await audit({server,port:Number(values.port),onVerified(item) {
    if (item.operation!==operation) return;
    if (selected || item.sharedPublication!==false) throw Error('ambiguous_publication');
    selected=item;
  }});
  if (!selected) throw Error('unverified_operation');
  const child=spawnSync('python',['-I','-B','-X','utf8',script,'--storage',storage,'--restore-one',operation],{
    shell:false,windowsHide:true,stdio:['pipe','pipe','ignore'],encoding:'utf8',
    input:JSON.stringify(selected)+'\n',maxBuffer:2048,
  });
  if (child.status!==0 || !/^\{\s*"status"\s*:\s*"committed"\s*\}$/.test(child.stdout.trim())) {
    throw Error('restore_not_confirmed');
  }
  return {status:'committed'};
}

if (process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try {
    console.log(JSON.stringify(await restoreCommand(process.argv.slice(2))));
  } catch {
    console.error('单笔恢复未确认。请检查服务是否已停、票据证明、有效期及现有事务回执。');
    process.exitCode=1;
  }
}
