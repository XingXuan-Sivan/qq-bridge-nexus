#!/usr/bin/env node
// 一次性离线导出。只扫描约定位置的一层普通文件，不覆盖、不删除原件。
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { clean, parseLine, attributes } from '../src/observability/log-format.mjs';
import { safeDirectory } from '../src/observability/log-store.mjs';
import { logRef } from '../src/observability/runtime-logs.mjs';

const patterns = [
  ['', /^(?:bridge\.log|qq-activity\.log|(?:scheduling|presence|outbound|tool-calls|outbox-failures|split-merges)\.jsonl)(?:\.\d+)?$/],
  ['extensions/logs',/^[a-z][a-z0-9-]{1,39}\.log$/],
  ['logs',/^(bridge|platform|snowluma|napcat|control-center|service-[a-z0-9-]{1,32})-\d{8}\.log$/],
];
const digest = s=>createHash('sha256').update(s).digest('hex');

export function inventory(state) {
  const files = [], skipped = [];
  for (const [relative,pattern] of patterns) {
    let dir = state;
    for (const part of ['',...relative.split('/').filter(Boolean)]) {
      dir = path.join(dir,part);
      if (fs.lstatSync(dir,{throwIfNoEntry:false})?.isSymbolicLink()) throw Error('目录不能是联接');
    }
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir,{withFileTypes:true})) {
      if (!entry.isFile()) continue;
      const name = entry.name, match = pattern.exec(name);
      const stat = fs.lstatSync(path.join(dir,name));
      const file = path.posix.join(relative,name);
      if (!match || stat.nlink!==1 || !stat.isFile()) {
        if (/\.(?:log|jsonl)(\.\d+)?$/.test(file)) skipped.push(file);
        continue;
      }
      const source = match[1] && match[1]!=='bridge' ? match[1] : 'nexus';
      files.push({ file,source,host:relative==='logs'?'control-center':'nexus',
        bytes:stat.size,modified:stat.mtime.toISOString() });
    }
  }
  files.sort((a,b)=>a.file.localeCompare(b.file));
  return { files, skipped, bytes:files.reduce((sum,x)=>sum+x.bytes,0),
    fingerprint:digest(JSON.stringify(files)), destination:'logs/archive' };
}

function convert(line, json, stats) {
  if (json) {
    try {
      const data = JSON.parse(line);
      const details = attributes(data);
      if (details.key) details.key = logRef(details.key);
      if (details.sessionId) details.sessionId = logRef(details.sessionId);
      return { attributes:details };
    } catch {
      stats.invalid++;
      return { invalid:true };
    }
  }
  const {time,level,message} = parseLine(line);
  return { time,level,message:clean(message) };
}

export async function archive(state, fingerprint) {
  const manifest = inventory(state);
  if (manifest.fingerprint!==fingerprint || !manifest.files.length) throw Error('文件为空或清单已经变化，请重新预览');
  const base = safeDirectory(path.join(safeDirectory(path.join(state,'logs')),'archive'));
  const target = path.join(base,fingerprint);
  if (fs.existsSync(target)) throw Error('该批次已归档');
  const work = path.join(base,'partial-'+randomUUID());
  fs.mkdirSync(work,{mode:0o700});
  const seen = new Set();
  for (const [i,item] of manifest.files.entries()) {
    const file = path.join(state,item.file);
    const input = fs.createReadStream(file);
    const original = createHash('sha256');
    input.on('data',buf=>original.update(buf));
    const stream = createInterface({input,crlfDelay:Infinity});
    const output = String(i+1).padStart(5,'0')+'.jsonl';
    const fd = fs.openSync(path.join(work,output),'wx',0o600);
    const stats = {output,lines:0,invalid:0};
    try {
      for await (const line of stream) {
        const record = convert(line,/\.jsonl(?:\.\d+)?$/.test(item.file),stats);
        fs.writeFileSync(fd,JSON.stringify({line:++stats.lines,...record})+'\n');
      }
    } finally { fs.closeSync(fd); }
    const hash = original.digest('hex');
    Object.assign(item,stats,{hash,duplicate:seen.has(hash)});
    seen.add(hash);
  }
  if (inventory(state).fingerprint!==fingerprint) throw Error('转换期间原文件发生变化，结果未发布');
  fs.writeFileSync(path.join(work,'manifest.json'),JSON.stringify(manifest,null,2)+'\n',{mode:0o600,flag:'wx'});
  fs.renameSync(work,target);
  return manifest;
}

if (process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const state = fileURLToPath(new URL('../state/',import.meta.url));
  const [mode,token] = process.argv.slice(2);
  const result = mode==='--export' ? await archive(state,token) : inventory(state);
  console.log(JSON.stringify(result,null,2));
  if (!mode) console.log('请先停止写入并核对范围。需要离线副本时再运行 node scripts/archive-runtime-logs.mjs --export '+result.fingerprint);
}
