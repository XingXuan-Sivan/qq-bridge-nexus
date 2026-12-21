// ctx.agent 的一次性受限任务。共享工作区、端口、订阅和 Token 账本，绝不建立聊天映射。
// SQLite 仅保存幂等索引与状态。候选始终按原请求号从应用读取，不把正文或凭据复制到本地。
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

// 旧记录只有 ask/session 槽位时无法证明用途或实例。保留待核对引用，不复用、也不按标签猜。
export function migrateAgentBindings(store) {
  let changed = false;
  for (const bucket of Object.values(store)) {
    if (!bucket || typeof bucket !== 'object') continue;
    for (const slot of ['ask','session']) {
      const saved = bucket[slot];
      if (!saved?.sessionId) continue;
      const key = saved.key;
      const known = saved.instance && typeof key === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(key);
      if (known && key === slot) continue;
      if (known && !(key in bucket)) bucket[key] = saved;
      else (bucket.$pending ??= {})[slot] = saved;
      delete bucket[slot];
      changed = true;
    }
  }
  return changed;
}

const digest = (...fields) => createHash('sha256').update(JSON.stringify(fields)).digest('hex');
const identity = (plugin, key, {operation,attempt}) => digest(plugin,key,operation,attempt);
const verified = value => ['isolatedContext','noTools','visibleWorkspace','exclusive','acceptance']
  .every(field => value?.[field] === true);
const terminal = new Set(['failed','cancelled','expired']);
const shortRef = id => id.slice(0,24);

// 不允许读取旧索引失败后建空索引重新付费。使用独立唯一约束阻断跨插件复用同一对话。
function openIndex(file) {
  for (const suffix of ['', '-journal','-wal','-shm']) {
    if (fs.lstatSync(file+suffix,{throwIfNoEntry:false})?.isSymbolicLink()) throw Error('任务索引不能使用链接');
  }
  const db = new DatabaseSync(file);
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS attempts(
      id TEXT PRIMARY KEY, scope TEXT NOT NULL, session TEXT, data TEXT NOT NULL,
      UNIQUE(scope,session))`);
    const get = db.prepare('SELECT data FROM attempts WHERE id=?');
    const find = db.prepare('SELECT data FROM attempts WHERE scope=? AND session=?');
    const put = db.prepare('INSERT INTO attempts VALUES (?,?,?,?)');
    const update = db.prepare('UPDATE attempts SET session=?,data=? WHERE id=?');
    const decode = result => result ? JSON.parse(result.data) : null;
    return {
      get:id => decode(get.get(id)),
      find:(scope,sid) => decode(find.get(scope,sid)),
      insert:row => put.run(row.id,row.scope,null,JSON.stringify(row)),
      save:row => update.run(row.sessionRef ?? null,JSON.stringify(row),row.id),
      close:() => db.close(),
    };
  } catch (error) { db.close(); throw error; }
}

function view(row, text) {
  const {status,executionRef,usageRef,model,workspaceRef,sessionRef} = row;
  return {status,executionRef,usageRef,model,workspaceRef,sessionRef,
    ...(text !== undefined ? {text,finishReason:'stop'} : {})};
}

function sameModel(actual, expected) {
  return actual?.model === expected.model && actual?.provider === expected.provider
    && (!expected.reasoningEffort || actual.reasoningEffort === expected.reasoningEffort);
}

async function bounded(promise,ms = 3000) {
  let timer;
  try {
    return await Promise.race([promise,new Promise(resolve => { timer=setTimeout(resolve,ms); })]);
  } finally { clearTimeout(timer); }
}

/**
 * selection 仅来自当前 Agent 应用配置，不接收用户会话档案。
 * readTask 必须按 requestId 取原始回执，不能返回会话末条消息。
 */
export function createPluginAgentTasks({file,port,events,selection,workspace,occupied,
  usage = () => {}, log = () => {}}) {
  const waiting = new Map();
  const releasing = new Map();
  const live = new Set();
  let store = fs.existsSync(file) ? openIndex(file) : null;
  const scopeOf = pick => digest(file,port.id,pick.instance);
  const bindingOf = pick => digest(scopeOf(pick),pick.agentPreset,pick.provider,pick.model,
    pick.reasoningEffort,pick.generation,pick.permission);
  const valid = row => row.binding === bindingOf(selection());

  function capability() {
    const pick = selection();
    const policy = port.taskPolicy();
    const limit = policy?.maxInput ?? 12000;
    const maxInput = Number.isInteger(limit) && limit > 0 ? Math.min(limit,12000) : 0;
    const supported = ['task','models','workspace','rename'].every(c=>port.supports(c)) && verified(policy);
    const reason = !supported ? policy?.reason || '平台无法证明工具、上下文或任务会话隔离'
      : pick.ready === false ? 'Agent 尚未就绪'
      : !pick.instance || !pick.provider || !pick.model || !pick.agentPreset || !maxInput
        ? '平台预设、模型或输入上限无法核实' : '';
    return {task:!reason,maxInput,model:pick.model,provider:pick.provider,priced:pick.priced === true,
      ...(reason ? {reason} : {})};
  }

  function transition(row, status) {
    row.status = status;
    store.save(row);
    log(`Agent 任务 ${row.executionRef.slice(-8)} ${status} ${row.model} ${Date.now()-row.started}ms`);
  }

  function owner(sessionId) {
    if (!sessionId || !store) return null;
    const row = waiting.get(sessionId)?.row ?? store.find(scopeOf(selection()),sessionId);
    return row ? {key:row.key,usageRef:row.usageRef,requestedAt:row.started,turn:row.turn,model:row.model,provider:row.provider} : null;
  }

  // 任何正文、审批和事件快照都在进入聊天采集器之前截住。仅允许归属明确的用量进入原账本。
  function event(item) {
    const sid = item?.sessionId;
    const meta = owner(sid);
    if (!meta) return false;
    if (item.kind === 'snapshot') {
      for (const record of item.records ?? []) event({...record,sessionId:sid});
      return true;
    }
    const current = waiting.get(sid);
    const row = current?.row;
    if (item.kind === 'usage' && (meta.turn == null || item.turn === meta.turn)) usage(item,meta);
    if (!current) return true;
    if (['tool','question','permission','compaction'].includes(item.kind)
      || (item.model && item.model !== row.model) || (item.provider && item.provider !== row.provider)) {
      current.violation = true;
      current.resolve();
      return true;
    }
    if ((item.requestId && item.requestId !== row.executionRef)
      || (row.turn != null && item.turn !== row.turn)) return true;
    if (item.kind === 'turn-start' && item.turn != null && row.turn == null) {
      row.turn = item.turn;
      transition(row,'running');
    }
    if (item.kind === 'turn-end') current.resolve();
    return true;
  }

  async function receipt(row) {
    if (!row.sessionRef || !valid(row) || !port.supports('task')) return null;
    try {
      const reply = await bounded(port.readTask(row.sessionRef,row.executionRef));
      if (!valid(row) || reply?.requestId !== row.executionRef
        || (row.turn != null && reply.turn !== row.turn)) return null;
      return reply;
    } catch { return null; }
  }

  async function reconcile(row) {
    if (terminal.has(row.status)) return view(row);
    const reply = await receipt(row);
    if (terminal.has(row.status)) return view(row);
    if (!valid(row)) return view({...row,status:'expired'});
    if (row.status === 'preparing') {
      // 崩溃发生在 sending 落盘前，肯定没有发送。
      transition(row,'failed');
    } else if (reply?.status === 'completed' && reply.turn != null && reply.model === row.model
      && reply.provider === row.provider && reply.finishReason === 'stop' && typeof reply.text === 'string'
      && reply.text.trim()) {
      if (row.answerHash && row.answerHash !== digest(reply.text)) {
        transition(row,'expired');
        return view(row);
      }
      if (row.status !== 'completed') {
        row.answerHash = digest(reply.text);
        row.turn = reply.turn;
        transition(row,'completed');
      }
      return view(row,reply.text);
    } else if (reply && terminal.has(reply.status)) {
      transition(row,reply.status);
    } else if (row.status !== 'unknown') {
      transition(row, ['running','accepted'].includes(reply?.status) ? reply.status : 'unknown');
    }
    return view(row);
  }

  function info(pluginId,key,query) {
    if (!query) return capability();
    const row = store?.get(identity(pluginId,key,query));
    if (!row) return null;
    if (!valid(row)) return view({...row,status:'expired'});
    if (live.has(row.id)) return view(row);
    return reconcile(row);
  }

  async function ask(request) {
    const {pluginId,key,text,title,label,signal} = request;
    const id = identity(pluginId,key,request);
    const fingerprint = digest(text,title,label);
    const old = store?.get(id);
    if (old) {
      if (old.fingerprint !== fingerprint || !valid(old)) throw Error('任务内容或绑定不一致');
      const found = await info(pluginId,key,request);
      if (found.status === 'completed' && found.text) return found;
      throw Error('任务已登记，请核对执行状态');
    }
    const cap = capability();
    if (!cap.task || text.length > cap.maxInput) throw Error(cap.reason || '输入超过平台限额');
    const pick = selection();
    const scope = scopeOf(pick);
    const ref = shortRef(digest(scope,id));
    const row = {id,scope,fingerprint,binding:bindingOf(pick),key:`plugin:direct:${pluginId}.${key}`,
      model:pick.model,provider:pick.provider,executionRef:'e-'+ref,usageRef:'u-'+ref,
      started:Date.now(),status:'preparing'};
    const guard = () => {
      signal.throwIfAborted();
      const current = capability();
      if (!valid(row) || !current.task || text.length > current.maxInput) throw Error('任务绑定已变更');
    };
    guard();
    store ??= openIndex(file);
    store.insert(row);
    live.add(id);
    let stop;
    const cancelled = new Promise((_,reject) => {
      stop = () => reject(signal.reason);
      signal.addEventListener('abort',stop,{once:true});
    });
    const run = async () => {
      const target = workspace(`plugin-${pluginId}`,label);
      const {workspaceId} = await port.ensureWorkspace(target);
      guard();
      if (!workspaceId) throw Error('缺少可见工作区');
      const {agentPreset,provider,model,reasoningEffort} = pick;
      const params = {provider,model,...(reasoningEffort ? {reasoningEffort} : {})};
      const { sessionId:sid } = await port.ensureSession({workspaceId,agentPreset,task:true});
      guard();
      if (!sid || occupied(sid) || owner(sid)) throw Error('任务必须使用独立的新会话');
      row.workspaceRef = workspaceId;
      row.sessionRef = sid;
      store.save(row);
      await port.renameSession(sid,title);
      guard();
      const {selected} = await port.selectModel(sid,params);
      guard();
      if (!sameModel(selected,params)) throw Error('模型选择未生效');
      const proof = await port.verifyTaskSession(sid,{workspaceId,agentPreset,...params,requestId:row.executionRef});
      guard();
      if (!verified(proof) || proof.sessionId !== sid || proof.workspaceId !== workspaceId
        || proof.agentPreset !== agentPreset || !sameModel(proof,params) || occupied(sid)) throw Error('任务隔离核验失败');
      const current = {row};
      const ended = new Promise(resolve => { current.resolve = resolve; });
      waiting.set(sid,current);
      await events.follow(sid);
      guard();
      if (current.violation || row.turn != null) throw Error('会话并非空白');
      transition(row,'sending');
      const result = await port.prompt(sid,{task:true,requestId:row.executionRef,signal,content:[{type:'text',text}]});
      guard();
      if (result?.ok !== true || result.accepted !== true || result.isCommand !== false) {
        if (result?.accepted === false && result?.ok === false) transition(row,'failed');
        throw Error('平台受理未确认');
      }
      if (row.turn == null) transition(row,'accepted');
      await ended;
      guard();
      if (current.violation) throw Error('任务隔离已失效');
      const found = await reconcile(row);
      guard();
      if (!found.text || current.violation) throw Error('未取得匹配的任务回执');
      return found;
    };
    try {
      return await Promise.race([run(),cancelled]);
    } catch (error) {
      const current = waiting.get(row.sessionRef);
      if (row.status === 'preparing') transition(row,'failed');
      else if (current?.violation || signal.aborted || !valid(row)) {
        const timedOut = signal.reason?.name === 'TimeoutError';
        transition(row,timedOut && !current?.violation && valid(row) ? 'unknown' : 'cancelled');
        const reply = await receipt(row);
        if (['accepted','running'].includes(reply?.status) && !occupied(row.sessionRef)) {
          try { await bounded(port.cancel(row.sessionRef,{requestId:row.executionRef})); } catch {}
        }
      } else if (!terminal.has(row.status) && row.status !== 'completed') transition(row,'unknown');
      throw error;
    } finally {
      signal.removeEventListener('abort',stop);
      live.delete(id);
      const sid = row.sessionRef;
      if (sid && waiting.delete(sid)) {
        // 保留短暂订阅以接收迟到用量。索引常驻，重放仍按原用途归属。
        const timer = setTimeout(() => {
          releasing.delete(sid);
          events.forget(sid);
        },120000);
        releasing.set(sid,timer.unref());
      }
    }
  }

  return {ask,info,event,owner,close() {
    for (const [sid,timer] of releasing) { clearTimeout(timer); events.forget(sid); }
    releasing.clear();
    store?.close();
    store = null;
  }};
}
