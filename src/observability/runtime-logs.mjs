import path from 'node:path';
import fs from 'node:fs';
import { bridgeLogChannel } from './log-channel.mjs';
import { createLogStore, safeDirectory } from './log-store.mjs';
import { createHash } from 'node:crypto';

export const logRef = value => createHash('sha256').update(String(value)).digest('hex').slice(0,12);

export function createRuntimeLogs(state, host = process) {
  const channel = bridgeLogChannel({ host, fallback: () => {
    const store = createLogStore({ root:path.join(state,'logs') });
    const run = store.run('nexus');
    run.append({ level:'WARN', component:'recorder', message:'使用本进程应急日志段' });
    return { store,run };
  } });
  function record(event, fields = {}, message = event, level = 'INFO', echo = false) {
    const attrs = { ...fields };
    if (attrs.key) {
      attrs.platform ??= String(attrs.key).split(':')[0];
      attrs.key = logRef(attrs.key);
    }
    if (attrs.sessionId) attrs.sessionId = logRef(attrs.sessionId);
    if (attrs.error) attrs.error = String(attrs.error).slice(0,160);
    channel.append({ event, level, component:event.split('.')[0], message, attributes:attrs, echo });
  }
  return { ...channel, record };
}

// 停写后迁移专用记录。拒绝合并两条独立审计链。
export function placeRecords(state) {
  const root = safeDirectory(path.join(state,'logs'));
  const trace = safeDirectory(path.join(root,'traces'));
  const audit = safeDirectory(path.join(root,'audit'));
  const entries = [
    ...['turn-log','turn-archive','prompt-budget'].map(name=>[state,trace,name+'.jsonl']),
    ...['admin','plugins'].map(name=>[path.join(state,name),safeDirectory(path.join(audit,name)),'audit.jsonl']),
  ];
  const moves = [];
  for (const [dir,target,name] of entries) {
    if (!fs.existsSync(dir)) continue;
    if (fs.lstatSync(dir).isSymbolicLink()) throw Error('记录目录不能是联接');
    for (const file of fs.readdirSync(dir)) {
      if (file!==name && !(file.startsWith(name+'.') && /^\d+$/.test(file.slice(name.length+1)))) continue;
      const from = path.join(dir,file), to = path.join(target,file);
      if (!fs.lstatSync(from).isFile() || fs.existsSync(to)) throw Error('记录迁移存在冲突，请核对 '+file);
      moves.push({from,to});
    }
  }
  for (const {from,to} of moves) fs.renameSync(from,to);
}
