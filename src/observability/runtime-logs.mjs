import path from 'node:path';
import fs from 'node:fs';
import { bridgeLogChannel } from './log-channel.mjs';
import { createLogStore, safeDirectory } from './log-store.mjs';
import { createHash } from 'node:crypto';

export const logRef = value => createHash('sha256').update(String(value)).digest('hex').slice(0,12);

// 同一对象的连续故障按原因汇总。每次真实失败仍由业务层处理。
export function incidentLog(record, now = Date.now) {
  const active = new Map();
  const incidentKey = (event, fields) => JSON.stringify([event, fields.key, fields.serviceId,
    fields.pluginId, fields.purpose, fields.model]);
  function fail(event, fields, message, level = 'ERROR') {
    const key = incidentKey(event,fields);
    const cause = JSON.stringify([fields.code, fields.kind, message]);
    const previous = active.get(key);
    if (previous?.cause === cause) {
      previous.count++;
      if (now() - previous.at < 60000) return;
      record(event, { ...fields, count: previous.count }, message + '（重复 ' + previous.count + ' 次）', 'WARN', true);
    } else {
      record(event, fields, message, level, true);
    }
    if (active.size >= 1024 && !previous) active.delete(active.keys().next().value);
    active.set(key, { cause, at:now(), count:0 });
  }
  function recover(event, fields, message) {
    const key = incidentKey(event,fields);
    const prior = active.get(key);
    if (!prior) return;
    active.delete(key);
    record(event.split('.')[0]+'.recovered', { ...fields, count:prior.count }, message +
      (prior.count ? '（期间重复失败 ' + prior.count + ' 次）' : ''), 'INFO', true);
  }
  return { fail, recover };
}

export function createRuntimeLogs(state, host = process) {
  const channel = bridgeLogChannel({ host, fallback: () => {
    const store = createLogStore({ root:path.join(state,'logs') });
    const run = store.run('nexus');
    run.append({ level:'WARN', component:'recorder', message:'使用本进程应急日志段' });
    return { store,run };
  } });
  function record(event, fields, message, level = 'INFO', echo = true, retain = false) {
    const attrs = { ...fields };
    if (attrs.key) {
      attrs.platform ??= String(attrs.key).split(/[:@]/)[0];
      attrs.key = logRef(attrs.key);
    }
    if (attrs.sessionId) attrs.sessionId = logRef(attrs.sessionId);
    if (attrs.error) attrs.error = String(attrs.error).slice(0,160);
    channel.append({ event, level, component:event.split('.')[0], message, attributes:attrs, echo, retain });
  }
  return { ...channel, record, ...incidentLog(record) };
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
