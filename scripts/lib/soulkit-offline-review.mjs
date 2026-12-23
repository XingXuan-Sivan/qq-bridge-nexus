// 仅供操作者主动执行的 CLI。固定调用可信本机 Soulkit 仓库的只读入口，不能转发任意命令或选项。
import { spawn } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';

const outcomes=new Set([
  'ticket_mismatch','non_extract','missing_window','publication_exists','duplicate_window',
  'partition_changed','unverifiable_input','ambiguous_source','source_unavailable','no_current_source',
  'mixed_origins','partition_mismatch','request_mismatch','window_mismatch','source_already_processed',
  'persona_changed','invalid_evidence','known_changed','empty_answer','dialogue_changed','invalid_proposal',
  'unverifiable_snapshot','validated_for_review','no_new_semantic_card','result_changed','payload_changed',
  'expired','coordinates_changed','partial_record','source_changed','recoverable',
  'auxiliary_invalid','auxiliary_unavailable','auxiliary_review',
]);

export function localPaths(server) {
  if (!path.isAbsolute(server) || /^[\\/]{2}/.test(server) ||
      (process.platform==='win32' && !/^[A-Za-z]:[\\/][^:]*$/.test(server))) throw Error();
  const root=path.resolve(server);
  const script=path.join(root,'scripts','review_host_results.py'),storage=path.join(root,'.soulkit');
  for (const file of [root,script,storage]) {
    if (path.relative(file,realpathSync.native(file))) throw Error();
  }
  if (!statSync(script).isFile() || !statSync(storage).isDirectory()) throw Error();
  return {script,storage};
}

function counts(output,verified) {
  const stats=JSON.parse(output);
  if (!stats || Array.isArray(stats) || typeof stats!=='object' ||
      Object.keys(stats).length!==(output.match(/:/g)?.length??0)) throw Error();
  let total=0;
  for (const [name,n] of Object.entries(stats)) {
    if (!outcomes.has(name) || !Number.isSafeInteger(n) || n<0 || n>verified) throw Error();
    total+=n;
  }
  if (total!==verified) throw Error();
  return stats;
}

export async function reviewVerified(server,audit) {
  let child,closed,failed=false,output='';
  try {
    const {script,storage}=localPaths(server);
    function fail() {
      failed=true;
      child.kill();
    }
    function start() {
      child=spawn('python',['-B','-X','utf8','-E','-s',script,'--storage',storage],{
        shell:false,windowsHide:true,stdio:['pipe','pipe','ignore'],timeout:300000,
      });
      closed=new Promise(resolve=>child.once('close',resolve));
      child.once('error',()=>{failed=true});
      child.stdin.once('error',fail);
      child.stdout.once('error',fail);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data',chunk=>{
        if (output.length+chunk.length>16384) fail();
        else if (!failed) output+=chunk;
      });
    }
    const result=await audit(async item=>{
      if (!child) start();
      if (failed || !child.stdin.writable) throw Error();
      await new Promise((resolve,reject)=>{
        child.stdin.write(JSON.stringify(item)+'\n',err=>err?reject(err):resolve());
      });
    });
    if (child) {
      child.stdin.end();
      if (await closed!==0 || failed) throw Error();
    }
    return {...result,review:counts(child?output:'{}',result.verified)};
  } catch {
    child?.kill();
    await closed;
    // 异常可能包含命令参数、源路径、未解析的原回复或服务端堆栈。
    throw Error('review_failed');
  }
}
