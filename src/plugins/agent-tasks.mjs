// ctx.agent 的受限任务和可复用专用会话。共享端口、订阅和 Token 账本，不建立聊天映射。
// SQLite 只记幂等索引与状态。受限回执按请求号核验，普通回合的答复仅在内存短时保留。
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export const CONVERSATION_MAX_INPUT = 65536;
// 仅计算提交给平台的文本码元，额外用轮数限制短请求累积。单次输入上限独立校验。
const SESSION_INPUT_BUDGET = 80000;
const SESSION_TURNS = 24;
const IDLE_MS = 24 * 3600000;
const RELEASE_MS = 120000;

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
// 普通 ID 沿用已有名称。插件 ID 必须以字母开头，用数字前缀隔开长 ID 的摘要空间。
export function pluginWorkspaceId(pluginId) {
  return pluginId.length <= 25 ? 'plugin-' + pluginId : 'plugin-0' + digest(pluginId).slice(0,24);
}

const identity = (plugin, key, {operation,attempt}) => digest(plugin,key,operation,attempt);
const verified = value => ['isolatedContext','noTools','visibleWorkspace','exclusive','acceptance']
  .every(field => value?.[field] === true);
const terminal = new Set(['failed','cancelled','expired']);
const shortRef = id => id.slice(0,24);

const taskStages = {
  sending:'正在发送', accepted:'已受理', running:'运行中', completed:'已完成', cancelled:'已取消',
  failed:'执行失败', unknown:'暂时无法确认执行结果', expired:'回执已失效', violation:'会话状态异常，已取消任务',
};

function taskSource(row) {
  // 用途名不含点，按末尾分隔符拆出插件标识。计费键不作为会话键传给日志。
  const separator = row.key.lastIndexOf('.');
  const pluginId = row.key.slice('plugin:direct:'.length,separator);
  const purpose = row.key.slice(separator+1);
  return {pluginId,purpose};
}

function reportTransition(logs, row) {
  const {pluginId,purpose} = taskSource(row);
  const kind = row.status === 'cancelled' && row.violation ? 'violation' : row.status;
  const fields = { pluginId, purpose, kind, model:row.model, taskRef:row.executionRef.slice(-8),
    elapsedMs:Math.max(0,Date.now()-row.started) };
  const title = `插件 ${pluginId} 的 Agent 任务（${purpose}）`;
  if (['failed','unknown','expired','violation'].includes(kind)) {
    logs.fail('agent-task.error',fields,title+taskStages[kind],kind === 'failed' ? 'ERROR' : 'WARN');
    return;
  }
  logs.record('agent-task.'+kind,fields,title+taskStages[kind],'DEBUG');
  if (kind === 'completed') logs.recover('agent-task.error',fields,title+'已恢复正常');
}

function reportArchive(logs,row,kind) {
  const event='agent-task.archive';
  const fields={...taskSource(row),kind,taskRef:row.executionRef.slice(-8)};
  if (kind==='rejected' || kind==='retry') {
    const rejected=kind==='rejected';
    logs.fail(event,fields,rejected ? '应用拒绝归档专用会话，稍后重试' : '专用会话归档状态待核对，稍后重试',rejected?'ERROR':'WARN');
    return;
  }
  const text={archived:'已归档退役的专用会话',existing:'专用会话已在归档中',protected:'保留需人工核对的专用会话',busy:'应用正使用专用会话，稍后核对'};
  logs.record(event,fields,text[kind],'DEBUG');
  if (kind==='archived') logs.recover(event,fields,'专用会话归档已恢复');
}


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
    // 严格任务的一会话一次尝试约束不变。专用会话的 attempts.session 留空，
    // 独立维护归属与回合索引。退役只清除分区绑定，迟到事件仍能找到原调用。
    db.exec(`CREATE TABLE IF NOT EXISTS conversations(
        scope TEXT NOT NULL, session TEXT NOT NULL, partition TEXT UNIQUE, latest TEXT NOT NULL,
        PRIMARY KEY(scope,session));
      CREATE TABLE IF NOT EXISTS conversation_turns(
        scope TEXT NOT NULL, session TEXT NOT NULL, turn INTEGER NOT NULL, attempt TEXT NOT NULL,
        PRIMARY KEY(scope,session,turn))`);
    // NULL 分区不可复用。归档时钟为负说明已经处理或用户接管，即使手动恢复也不再归档。
    db.exec(`CREATE TABLE IF NOT EXISTS conversation_archives(
      scope TEXT NOT NULL, session TEXT NOT NULL, archive_after INTEGER NOT NULL, PRIMARY KEY(scope,session))`);
    const get = db.prepare('SELECT data FROM attempts WHERE id=?');
    const bySession = db.prepare('SELECT data FROM conversations c JOIN attempts a ON c.latest=a.id WHERE c.scope=? AND c.session=?');
    const byPartition = db.prepare('SELECT data FROM conversations c JOIN attempts a ON c.latest=a.id WHERE c.partition=?');
    const byTurn = db.prepare('SELECT data FROM conversation_turns t JOIN attempts a ON t.attempt=a.id WHERE t.scope=? AND t.session=? AND t.turn=?');
    const newSession = db.prepare('INSERT INTO conversations(scope,session,partition,latest) VALUES (?,?,?,?)');
    const advance = db.prepare('UPDATE conversations SET latest=? WHERE partition=? AND latest=?');
    const retire = db.prepare('UPDATE conversations SET partition=NULL WHERE scope=? AND session=? AND latest=? AND partition IS NOT NULL');
    const recordTurn = db.prepare('INSERT INTO conversation_turns VALUES (?,?,?,?)');
    const idle = db.prepare(`SELECT a.data FROM conversations c JOIN attempts a ON c.latest=a.id
      WHERE c.scope=? AND c.partition IS NOT NULL AND json_extract(a.data,'$.started')<=?
      AND json_extract(a.data,'$.status')='completed' LIMIT 16`);
    // 每个工作区保留最近十个已退役的专用会话。未知状态不参与筛选。
    const nextArchive = db.prepare(`WITH retired AS (
      SELECT a.data,COALESCE(r.archive_after,0) AS archive_after,ROW_NUMBER() OVER (
        PARTITION BY json_extract(a.data,'$.workspaceRef')
        ORDER BY json_extract(a.data,'$.started') DESC,c.rowid DESC) AS n
      FROM conversations c JOIN attempts a ON a.id=c.latest
      LEFT JOIN conversation_archives r ON r.scope=c.scope AND r.session=c.session
      WHERE c.scope=? AND c.partition IS NULL AND COALESCE(r.archive_after,0)>=0
        AND c.scope=a.scope AND c.session=json_extract(a.data,'$.sessionRef')
        AND json_extract(a.data,'$.status') IN ('completed','failed','cancelled')
      ) SELECT data FROM retired WHERE n>10 AND archive_after<=? AND json_extract(data,'$.started')<=?
      ORDER BY archive_after,n DESC LIMIT 1`);
    const postpone = db.prepare(`INSERT INTO conversation_archives(scope,session,archive_after)
      SELECT scope,session,? FROM conversations WHERE scope=? AND session=? AND latest=? AND partition IS NULL
      ON CONFLICT(scope,session) DO UPDATE SET archive_after=excluded.archive_after`);
    const history = db.prepare(`SELECT a.data FROM conversation_turns t JOIN attempts a ON a.id=t.attempt
      WHERE t.scope=? AND t.session=? ORDER BY t.turn`);
    const find = db.prepare('SELECT data FROM attempts WHERE scope=? AND session=?');
    const put = db.prepare('INSERT INTO attempts VALUES (?,?,?,?)');
    const update = db.prepare('UPDATE attempts SET session=?,data=? WHERE id=?');
    const decode = result => result ? JSON.parse(result.data) : null;
    return {
      get:id => decode(get.get(id)),
      find:(scope,sid) => decode(find.get(scope,sid) ?? bySession.get(scope,sid)),
      previous:partition => decode(byPartition.get(partition)),
      bind(row,partition,previous) {
        if (!previous) newSession.run(row.scope,row.sessionRef,partition,row.id);
        else if (!advance.run(row.id,partition,previous.id).changes) throw Error('会话绑定已变更');
      },
      retire:row => retire.run(row.scope,row.sessionRef,row.id),
      idle:(scope,now) => idle.all(scope,now-IDLE_MS).map(decode),
      candidate:(scope,now) => decode(nextArchive.get(scope,now,now-RELEASE_MS)),
      postpone:(row,until) => postpone.run(until,row.scope,row.sessionRef,row.id),
      history:row => history.all(row.scope,row.sessionRef).map(decode),
      recordTurn:row => recordTurn.run(row.scope,row.sessionRef,row.turn,row.id),
      atTurn:(row,turn) => decode(byTurn.get(row.scope,row.sessionRef,turn)),
      insert:row => put.run(row.id,row.scope,null,JSON.stringify(row)),
      save:row => update.run(row.conversation ? null : row.sessionRef ?? null,JSON.stringify(row),row.id),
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
  usage = () => {}, logs}) {
  const waiting = new Map();
  const releasing = new Map();
  const live = new Set();
  const answers = new Map();
  function forgetAnswer(id) {
    clearTimeout(answers.get(id)?.timer);
    answers.delete(id);
  }
  function keepAnswer(id,text) {
    if (answers.size >= 128) forgetAnswer(answers.keys().next().value);
    const timer = setTimeout(()=>forgetAnswer(id),600000).unref();
    answers.set(id,{text,timer});
  }
  let store = fs.existsSync(file) ? openIndex(file) : null;
  const scopeOf = pick => digest(file,port.id,pick.instance);
  const bindingOf = pick => digest(scopeOf(pick),pick.agentPreset,pick.provider,pick.model,
    pick.reasoningEffort,pick.permission);
  // 进程内代次只能比较排队与投递前后的选择，不能写入跨重启的绑定指纹。
  const queueBinding = (pick = selection()) => digest(bindingOf(pick),pick.generation);
  const valid = row => row.binding === bindingOf(selection());
  let maintenance, maintaining = false;
  const lifetime = new AbortController();

  async function maintain() {
    if (maintaining || lifetime.signal.aborted || !store || !port.archiveOwnedSession || !port.supports('session')) return;
    const pick = selection();
    if (!pick.ready || !pick.instance) return;
    const scope = scopeOf(pick), now = Date.now();
    for (const stale of store.idle(scope,now)) {
      if (!live.has(stale.id) && !waiting.has(stale.sessionRef)) store.retire(stale);
    }
    const row = store.candidate(scope,now);
    if (!row) return;
    const sid = row.sessionRef;
    const stillOwned = () => !lifetime.signal.aborted && selection().ready && scopeOf(selection())===scope
      && !occupied(sid) && !live.has(row.id) && !waiting.has(sid) && !releasing.has(sid);
    // 先写下次核验时间，断电或平台拒绝均不会在重启时反复请求。
    store.postpone(row,now+30*60000);
    if (!stillOwned()) return 'retry';
    const turns = store.history(row);
    if (turns.at(-1)?.id!==row.id || !turns.every((a,i)=>a.conversation && a.sessionRef===sid && a.scope===scope
      && a.workspaceRef===row.workspaceRef && a.key===row.key && a.turn===i+1 && a.executionRef
      && (i===turns.length-1 || a.status==='completed'))) {
      store.postpone(row,-1);
      return 'protected';
    }
    maintaining = true;
    try {
      const status = await port.archiveOwnedSession({
        sessionId:sid,workspaceId:row.workspaceRef,stillOwned,
        signal:AbortSignal.any([lifetime.signal,AbortSignal.timeout(15000)]),
        turns:turns.map(a=>({turn:a.turn,requestId:a.executionRef,status:a.status,
          matchesTitle:title=>!a.titleDigest || a.titleDigest===digest(title)})),
      }).catch(()=>'retry');
      if (store && ['archived','existing','protected'].includes(status)) store.postpone(row,-1);
      if (logs && !lifetime.signal.aborted) {
        try { reportArchive(logs,row,status); } catch { /* 记录器不改变归档决策。 */ }
      }
      return status;
    } finally { maintaining = false; }
  }

  function startMaintenance() {
    if (maintenance || lifetime.signal.aborted || !port.archiveOwnedSession) return;
    const tick = async()=>{
      let delay=300000;
      try {
        const result = await maintain();
        if (result) delay=5000;
        else if (store && !selection().ready) delay=30000;
      } catch {
        if (!lifetime.signal.aborted) logs?.fail?.('agent-task.maintenance',{},'无法检查专用会话索引，稍后重试','WARN');
      } finally {
        if (!lifetime.signal.aborted) maintenance=setTimeout(tick,delay).unref();
      }
    };
    maintenance=setTimeout(tick,5000).unref();
  }
  function stopMaintenance() {
    lifetime.abort();
    clearTimeout(maintenance);
  }

  function capability() {
    const pick = selection();
    let policy;
    try { policy = port.taskPolicy?.(); } catch { policy = {reason:'平台隔离策略无法核实'}; }
    const limit = policy?.maxInput ?? 12000;
    const maxInput = Number.isInteger(limit) && limit > 0 ? Math.min(limit,12000) : 0;
    const supported = ['task','models','workspace','rename'].every(c=>port.supports(c)) && verified(policy);
    const reason = !supported ? policy?.reason || '平台无法证明工具、上下文或任务会话隔离'
      : pick.ready === false ? 'Agent 尚未就绪'
      : !pick.instance || !pick.provider || !pick.model || !pick.agentPreset || !maxInput
        ? '平台预设、模型或输入上限无法核实' : '';
    // 专用普通会话不要求 task 能力，也不承诺隔离。提供工作区及回合事件的应用即可使用。
    const conversationReason = !port.supports('workspace') ? '当前平台不支持可见工作区'
      : !port.supports('rename') || !port.supports('models') ? '平台不支持会话命名或模型选择'
      : pick.ready !== true ? 'Agent 尚未就绪'
      : !pick.instance || !pick.provider || !pick.model || !pick.agentPreset ? '平台预设或模型无法核实' : '';
    return {task:!reason,maxInput,model:pick.model,provider:pick.provider,priced:pick.priced === true,
      conversation:!conversationReason,conversationMaxInput:CONVERSATION_MAX_INPUT,
      ...(conversationReason ? {conversationReason} : {}),
      ...(reason ? {reason} : {})};
  }

  function transition(row, status) {
    if (terminal.has(row.status)) return;
    const changed = row.status !== status;
    row.status = status;
    store.save(row);
    if (logs && changed) {
      try { reportTransition(logs,row); } catch { /* 日志通道异常不能使已落盘的任务重试。 */ }
    }
  }

  function sessionRow(sessionId) {
    if (!sessionId || !store) return null;
    return waiting.get(sessionId)?.row ?? store.find(scopeOf(selection()),sessionId);
  }

  function usageOwner(row) {
    return row ? {key:row.key,usageRef:row.usageRef,requestedAt:row.started,turn:row.turn,
      model:row.model,provider:row.provider} : null;
  }

  function owner(sessionId) {
    return usageOwner(sessionRow(sessionId));
  }

  // 专用会话没有强隔离保证。只把可核对的当次输入、文本和正常结束交给调用方。
  // DSH 的人工输入与插件输入共用一条流，只有输入事件带请求号。
  function conversationEvent(item,row,current) {
    const sid = row.sessionRef;
    const floor = current ? current.previousTurn : row.turn;
    const drift = event => (event?.model && event.model !== row.model)
      || (event?.provider && event.provider !== row.provider);
    function invalidate(status = 'cancelled') {
      store.retire(row);
      if (current && row.status !== 'completed') {
        row.violation = true;
        transition(row,status);
        current.resolve();
      }
    }
    function charge(sample) {
      if (!Number.isSafeInteger(sample.turn)) return;
      const attempt = store.atTurn(row,sample.turn);
      if (!attempt || (sample.requestId != null && sample.requestId !== attempt.executionRef)) return;
      usage({...sample,sessionId:sid},usageOwner(attempt));
    }

    if (item.kind === 'snapshot') {
      // 快照只补用量。出现尚未核对的活动回合时，既不从历史取答案也不再复用。
      if (drift(item.model)) invalidate();
      for (const record of item.records ?? []) {
        if (record.kind === 'usage') charge(record);
        if (record.turn != null && (floor == null || record.turn > floor)) invalidate();
      }
      return;
    }
    if (item.kind === 'permission' || item.kind === 'question') {
      invalidate();
      if (!occupied(sid) && port.supports('permission') && item.requestId) {
        const decision = item.kind === 'permission' ? 'rejected'
          : {answers:(item.questions ?? []).map(q=>({id:q.id,selected:[],custom:''}))};
        void Promise.resolve().then(()=>port.respondPermission({sessionId:sid,requestId:item.requestId},decision)).catch(()=>{});
      }
      return;
    }
    if (item.kind === 'usage') charge(item);
    if (floor != null && item.turn != null && item.turn <= floor) return;
    if (item.interrupted || drift(item)) return invalidate();
    if (item.kind==='compaction') {
      if (current?.compressed && item.trigger==='agent' && item.status==='completed'
        && item.compactionId===current.compressed) return;
      return invalidate();
    }
    const input = item.kind === 'notice' && item.notice === 'prompt-input';
    if (!input && !['turn-start','text','turn-end','usage','tool'].includes(item.kind)) return;
    if (!current || row.status === 'preparing' || current.ended || !Number.isSafeInteger(item.turn)
      || item.turn < 0 || (item.requestId != null && item.requestId !== row.executionRef)) return invalidate();
    if (row.violation) return;
    if (item.kind === 'turn-start') {
      if (row.turn != null || (floor != null && item.turn !== floor+1)
        || (item.expectsInput && floor == null && item.turn !== 1)) return invalidate();
      row.turn = item.turn;
      current.awaitInput = item.expectsInput === true;
      if (!current.awaitInput) store.recordTurn(row);
      transition(row,'running');
      return;
    }
    if (row.turn !== item.turn) return invalidate();
    if (input) {
      if (!current.awaitInput || item.requestId !== row.executionRef) return invalidate();
      current.awaitInput = false;
      current.confirmedInput = true;
      store.recordTurn(row);
      return;
    }
    if (current.awaitInput) return invalidate();
    if (item.kind==='tool') {
      // 只允许已核实请求里的单次平台上下文维护。不能把中间输出当作最终答案。
      if (!current.confirmedInput || item.contextMaintenance!==true || !item.callId || current.final || current.text || current.compressed) return invalidate();
      if (item.phase==='start' && !current.maintenance) {
        current.maintenance = item.callId;
      } else if (item.phase==='end' && item.ok===true && item.callId===current.maintenance) {
        current.compressed = item.callId;
        current.maintenance = null;
      } else return invalidate();
      return;
    }
    if (current.maintenance && item.kind!=='usage') return invalidate();
    if (item.kind === 'text') {
      if (current.final || typeof item.delta !== 'string') return invalidate();
      current.text += item.delta;
      current.final = item.final === true;
    }
    if (item.kind === 'turn-end') {
      if (item.unconfirmed || item.reason?.kind !== 'completed' || !current.text.trim()) return invalidate('failed');
      current.ended = true;
      current.resolve();
    }
  }

  // 即使请求回执丢失、等待者已经退出，违规仍使原尝试永久失效。
  // 所有这些事件都在进入聊天、审批与采集分支前截住。
  function event(item) {
    const sid = item?.sessionId;
    const row = sessionRow(sid);
    if (!row) return false;
    if (row.conversation) {
      conversationEvent(item,row,waiting.get(sid));
      return true;
    }
    if (item.kind === 'snapshot') {
      for (const record of item.records ?? []) event({...record,sessionId:sid});
      return true;
    }
    const current = waiting.get(sid);
    // 审批和提问的 requestId 是审批号。对独占会话，任何工具、审批或压缩都违反隔离。
    const forbidden = ['tool','question','permission','compaction'].includes(item.kind);
    if (!forbidden && item.requestId != null && item.requestId !== row.executionRef) return true;
    if (item.kind === 'usage') {
      if (item.turn == null || (row.turn == null ? item.requestId !== row.executionRef : item.turn !== row.turn)) return true;
      usage(item,usageOwner(row));
    }
    if (terminal.has(row.status)) return true;
    if (forbidden || (item.model && item.model !== row.model) || (item.provider && item.provider !== row.provider)) {
      row.violation = true;
      transition(row,'cancelled');
      current?.resolve();
      return true;
    }
    if (!current || row.status === 'completed' || (row.turn != null && item.turn !== row.turn)) return true;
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
    // readTask 等待期间，事件通道或并行查询可能已把另一份行对象置为终态。
    Object.assign(row,store.get(row.id));
    if (terminal.has(row.status) || row.violation) return view(row);
    if (reply && row.turn != null && reply.turn !== row.turn) return view({...row,status:'unknown'});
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
    } else if (row.status === 'completed') {
      // 已审定的回执暂时不可读，保留已确认的指纹和回合，不把终态改回在途。
      return view({...row,status:'unknown'});
    } else if (['running','accepted'].includes(reply?.status)) {
      const learnedTurn = row.turn == null && reply.turn != null;
      if (learnedTurn) row.turn = reply.turn;
      if (learnedTurn || row.status !== reply.status) transition(row,reply.status);
    } else if (row.status !== 'unknown') {
      transition(row,'unknown');
    }
    return view(row);
  }

  function info(pluginId,key,query) {
    if (!query) return capability();
    const row = store?.get(identity(pluginId,key,query));
    if (!row) return null;
    if (!valid(row)) return view({...row,status:'expired'});
    if (live.has(row.id)) return view(row);
    if (row.conversation) {
      if (terminal.has(row.status)) return view(row);
      if (row.status === 'completed') {
        const answer = answers.get(row.id);
        return answer ? view(row,answer.text) : view({...row,status:'expired'});
      }
      // 重启后没有按请求号读取普通回合回执的能力。发送前崩溃可确定未投递。
      return view({...row,status:row.status === 'preparing' ? 'failed' : 'unknown'});
    }
    return reconcile(row);
  }

  async function ask(request) {
    const {pluginId,key,text,title,label,signal} = request;
    const id = identity(pluginId,key,request);
    const conversation = request.mode === 'conversation';
    if (conversation && (typeof request.channel !== 'string' || !/^[a-f0-9]{64}$/.test(request.channel))) {
      throw Error('Agent 会话分区无效');
    }
    const fingerprint = conversation ? digest(text,title,label,request.channel) : digest(text,title,label);
    const old = store?.get(id);
    if (old) {
      if (old.fingerprint !== fingerprint || !valid(old)) throw Error('任务内容或绑定不一致');
      const found = await info(pluginId,key,request);
      if (found.status === 'completed' && found.text) return found;
      throw Error('任务已登记，请核对执行状态');
    }
    const checkCapacity = () => {
      const cap = capability();
      if (conversation ? !cap.conversation : !cap.task) throw Error(conversation ? cap.conversationReason : cap.reason);
      if (text.length > (conversation ? cap.conversationMaxInput : cap.maxInput)) throw Error('输入超过平台限额');
    };
    const pick = selection();
    const frozen = request.taskBinding ?? queueBinding(pick);
    const scope = scopeOf(pick);
    const ref = shortRef(digest(scope,id));
    const row = {id,scope,fingerprint,binding:bindingOf(pick),key:`plugin:direct:${pluginId}.${key}`,
      model:pick.model,provider:pick.provider,executionRef:'e-'+ref,usageRef:'u-'+ref,
      started:Date.now(),status:'preparing',...(conversation ? {conversation:true} : {})};
    const guard = () => {
      signal.throwIfAborted();
      checkCapacity();
      if (row.violation || terminal.has(row.status) || frozen !== queueBinding() || !valid(row)
        || (conversation && row.sessionRef && occupied(row.sessionRef))) throw Error('任务绑定已变更');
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
      const target = workspace(pluginWorkspaceId(pluginId),label);
      const {workspaceId} = await port.ensureWorkspace(target);
      guard();
      if (!workspaceId) throw Error('缺少可见工作区');
      const {agentPreset,provider,model,reasoningEffort} = pick;
      const params = {provider,model,...(reasoningEffort ? {reasoningEffort} : {})};
      const partition = conversation && digest(pluginId,key,row.binding,request.channel);
      let previous = conversation && store.previous(partition);
      if (previous && (previous.status !== 'completed' || previous.workspaceRef !== workspaceId
        || !Number.isSafeInteger(previous.sessionInput) || previous.sessionInput+text.length>SESSION_INPUT_BUDGET
        || previous.turn>=SESSION_TURNS || previous.started<=Date.now()-IDLE_MS
        || occupied(previous.sessionRef))) {
        if (live.has(previous.id)) throw Error('会话仍有在途请求');
        store.retire(previous);
        previous = null;
      }
      let sid = previous?.sessionRef;
      if (!sid) {
        const created = await port.ensureSession({workspaceId,agentPreset,...(conversation ? {} : {task:true})});
        guard();
        sid = created.sessionId;
        if (!sid || occupied(sid) || owner(sid)) throw Error('任务必须使用独立的新会话');
        if (created.agentPreset && created.agentPreset !== agentPreset) throw Error('会话预设未生效');
      }
      row.workspaceRef = workspaceId;
      row.sessionRef = sid;
      if (conversation) {
        row.sessionInput = (previous?.sessionInput ?? 0)+text.length;
        row.titleDigest = digest(title);
        store.bind(row,partition,previous);
      }
      store.save(row);
      clearTimeout(releasing.get(sid));
      releasing.delete(sid);
      const current = {row,previousTurn:previous?.turn,text:''};
      const ended = new Promise(resolve => { current.resolve = resolve; });
      waiting.set(sid,current);
      await port.renameSession(sid,title);
      guard();
      const {selected} = await port.selectModel(sid,params);
      guard();
      if (!sameModel(selected,params)) throw Error('模型选择未生效');
      if (!conversation) {
        const proof = await port.verifyTaskSession(sid,{workspaceId,agentPreset,...params,requestId:row.executionRef});
        guard();
        if (!verified(proof) || proof.sessionId !== sid || proof.workspaceId !== workspaceId
          || proof.agentPreset !== agentPreset || !sameModel(proof,params) || occupied(sid)) throw Error('任务隔离核验失败');
      }
      await events.follow(sid,conversation ? {waitForSnapshot:true,signal} : undefined);
      guard();
      if (row.turn != null) throw Error('会话并非空白');
      transition(row,'sending');
      const result = await port.prompt(sid,{...(conversation ? {} : {task:true}),requestId:row.executionRef,signal,
        content:[{type:'text',text}]});
      guard();
      if (result?.ok !== true || result.isCommand !== false || result.rejected || (!conversation && result.accepted !== true)) {
        if (result?.accepted === false && result?.ok === false) transition(row,'failed');
        throw Error('平台受理未确认');
      }
      if (row.turn == null) transition(row,'accepted');
      await ended;
      guard();
      if (conversation) {
        if (!current.ended || !current.text.trim()) throw Error('未取得正常结束的会话回合');
        if (current.compressed) store.retire(row);
        transition(row,'completed');
        keepAnswer(id,current.text);
        return view(row,current.text);
      }
      const found = await reconcile(row);
      guard();
      if (!found.text) throw Error('未取得匹配的任务回执');
      return found;
    };
    try {
      return await Promise.race([run(),cancelled]);
    } catch (error) {
      if (row.status === 'preparing') transition(row,'failed');
      else if (row.violation || signal.aborted || !valid(row) || frozen !== queueBinding()) {
        const timedOut = signal.reason?.name === 'TimeoutError';
        transition(row,timedOut && !row.violation && valid(row) && frozen === queueBinding() ? 'unknown' : 'cancelled');
        // 普通可见会话无法按请求号取消。禁止误停用户随后在应用发起的回合。
        const reply = conversation ? null : await receipt(row);
        if (['accepted','running'].includes(reply?.status) && !occupied(row.sessionRef)) {
          try { await bounded(port.cancel(row.sessionRef,{requestId:row.executionRef})); } catch {}
        }
      } else if (!terminal.has(row.status) && row.status !== 'completed') transition(row,'unknown');
      throw error;
    } finally {
      signal.removeEventListener('abort',stop);
      live.delete(id);
      const sid = row.sessionRef;
      if (sid && waiting.get(sid)?.row === row) {
        if (conversation && row.status !== 'completed') store.retire(row);
        waiting.get(sid).resolve();
        waiting.delete(sid);
        // 保留短暂订阅以接收迟到用量。索引常驻，重放仍按原用途归属。
        const timer = setTimeout(() => {
          releasing.delete(sid);
          if (!occupied(sid)) events.forget(sid,{close:true});
        },RELEASE_MS);
        releasing.set(sid,timer.unref());
      }
    }
  }

  return {ask,info,event,owner,queueBinding,maintain,startMaintenance,stopMaintenance,close() {
    stopMaintenance();
    for (const [sid,timer] of releasing) { clearTimeout(timer); if (!occupied(sid)) events.forget(sid,{close:true}); }
    releasing.clear();
    for (const id of answers.keys()) forgetAnswer(id);
    store?.close();
    store = null;
  }};
}
