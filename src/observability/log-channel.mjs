import { randomUUID } from 'node:crypto';
import { createLineReader, parseLine } from './log-format.mjs';
import { printOperatorReply } from './operator-replies.mjs';

export function operations(store, nexusOnly = false) {
  return async (op, body = {}) => {
    const source = nexusOnly ? 'nexus' : body.source;
    switch (op) {
      case 'choices': return store.choices({ ...body, source });
      case 'query': return store.query({ ...body, source });
      case 'storage': return { sources: store.storage(source), ...store.space() };
      case 'policy': return { policy: store.setPolicy(source, body.policy) };
      case 'preview': case 'confirm':
        if (op === 'confirm' && !body.token) throw Error('请先预览');
        return store.cleanup(source, body.until, body.owner, op === 'confirm' ? body.token : null);
      default: throw Error('无此日志操作');
    }
  };
}

// stdout/stderr 永远按不可信文本处理。只有启动器创建的专用通道能提交业务事件。
export function collectProcess(proc, store, source, { bridge = false, onDisconnect } = {}) {
  const run = store.run(source);
  const readers = [];
  for (const channel of ['stdout','stderr']) {
    const reader = createLineReader((raw, flags) => {
      if (!run.policy.capture && source !== 'nexus') return;
      const { context, ...line } = parseLine(raw,run.policy.parser);
      run.append({ ...line, component:channel, channel, event:'process.output', attributes:{ ...context, ...flags } });
    }, { encoding: run.policy.encoding });
    readers.push(reader);
    proc[channel].on('data',reader.feed);
  }
  if (bridge) {
    const request = operations(store,true);
    proc.on('message', async packet => {
      // 本地短句只给交互终端，不能进入 run.append、进程输出采集或日志导出。
      if (packet?.kind === 'nexus-operator-reply') return printOperatorReply(packet.row);
      if (!packet || packet.kind !== 'nexus-log') return;
      if (packet.event) { run.append({ ...packet.event, channel:'event' }); return; }
      const result = { kind: 'nexus-log', id: packet.id };
      try {
        result.value = packet.op === 'hello' ? { runId: run.state.runId, revision: run.policy.revision } :
          await request(packet.op, packet.body);
      } catch (err) { result.error = err.message; }
      if (proc.connected) proc.send(result, () => {});
    });
  }
  proc.once('exit', () => {
    const timeout = setTimeout(() => {
      run.append({ level:'WARN', event:'process.gap', message:'等待输出结束超时，尾部可能不完整' });
      proc.stdout.destroy();
      proc.stderr.destroy();
    }, 3000);
    timeout.unref();
    proc.once('close', () => clearTimeout(timeout));
  });
  const closed = new Promise(resolve => proc.once('close', async (code,signal) => {
    for (const reader of readers) reader.end();
    run.append({ level: !code || code === 75 ? 'INFO':'ERROR', event:'process.exit',
      message:'进程已退出', attributes:{ code, signal, dropped:run.state.dropped, missedPrints:run.state.missedPrints } });
    await run.close();
    onDisconnect?.();
    resolve();
  }));
  return { run, closed };
}

export function bridgeLogChannel({ host = process, fallback }) {
  const awaiting = new Map();
  let local, lost = 0, inflight = 0;
  const localStore = () => local ??= fallback();
  function disconnect() {
    for (const {reject} of awaiting.values()) reject(Error('日志进程已离线'));
    awaiting.clear();
  }
  if (host.send) {
    host.on('disconnect', disconnect);
    host.on('message', packet => {
      if (packet?.kind !== 'nexus-log') return;
      const match = awaiting.get(packet.id);
      if (!match) return;
      awaiting.delete(packet.id);
      if (packet.error) match.reject(Error(packet.error));
      else match.resolve(packet.value);
    });
  }
  async function request(op, body) {
    if (!host.connected || !host.send) return operations(localStore().store,true)(op,body);
    const id = randomUUID();
    return new Promise((resolve,reject) => {
      const timeout = setTimeout(() => { awaiting.delete(id); reject(Error('日志读取超时')); }, 12000);
      awaiting.set(id, { resolve: value => { clearTimeout(timeout); resolve(value); },
        reject: err => { clearTimeout(timeout); reject(err); } });
      host.send({ kind:'nexus-log', op, body, id }, err => { if (err) disconnect(); });
    });
  }
  function append(event) {
    if (!host.connected || !host.send) return localStore().run.append(event);
    if (inflight >= 1024) { lost++; return; }
    if (lost && inflight < 1000) {
      const count = lost;
      lost = 0;
      append({ level:'WARN', event:'process.gap', message:'采集通道拥堵', attributes:{ count } });
    }
    inflight++;
    try { host.send({ kind:'nexus-log', event }, err => { inflight--; if (err) lost++; }); }
    catch { inflight--; lost++; }
  }
  return { append, request, ready: async () => {
    if (host.connected && host.send && !(await request('hello')).runId) throw Error('记录进程握手失败');
  }, async close() {
    if (host.connected && host.send && inflight) await request('hello');
    await local?.store.close();
  } };
}
